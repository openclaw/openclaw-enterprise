import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import type {
  OAuthConnectionClient,
  OAuthCredentialSource,
} from "../../packages/contracts/src/index.ts";
import {
  AccessTokenGrantStore,
  RenewableAccessTokens,
} from "../../apps/controller/src/backends/token-service/oauth-connection.ts";
import { StrandsBoxCredentialProxyDriver } from "../../apps/controller/src/drivers/credential-proxy/strands-box/driver.ts";
import type { StrandsBoxSandboxDriver } from "../../apps/controller/src/drivers/sandbox/strands-box/driver.ts";
import {
  startBrowserAuthorization,
  exchangeAuthorizationCode,
} from "../../packages/occ/src/browser-authorization.ts";
import {
  CredentialDeliveryFailedError,
  InMemoryPlatformState,
  refreshPinnedOAuthGrant,
} from "../../packages/occ/src/index.ts";
import { controlledOAuthIssuer } from "../helpers/oauth-issuer.ts";
import { createTestSecretDriver } from "../helpers/secret-driver.ts";
import { oauthCustody, rotatingGrant, rotatedTokens } from "./oauth-connection-fixtures.ts";
import { registerOAuthRenewalClaimCases } from "./oauth-renewal-claim-cases.ts";
import { registerOAuthRenewalRefusalCases } from "./oauth-renewal-refusal-cases.ts";

test("the browser code exchange passes only granted scopes to refresh", async (t) => {
  const request: Parameters<typeof exchangeAuthorizationCode>[0] = {
    issuer: "https://issuer.example.test",
    scopes: ["read", "write"],
    resource: "https://mcp.example.test/mcp",
    tokenUrl: "https://issuer.example.test/token",
    tokenEndpointAuthMethod: "none",
    clientId: "test-client",
    redirectUri: "https://oce.example.test/callback",
    authorizationUrl: "https://issuer.example.test/auth",
    authorizationParameters: {},
  };
  const started = startBrowserAuthorization(request);
  assert.equal(new URL(started.authorizationUrl).searchParams.get("resource"), request.resource);
  let responseScope: unknown;
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: Parameters<typeof fetch>[0], init?: RequestInit) => {
      assert.ok(init?.headers instanceof Headers);
      assert.ok(init.body instanceof URLSearchParams);
      assert.equal(init.headers.has("authorization"), false);
      assert.equal(init.body.get("client_id"), request.clientId);
      assert.equal(init.body.has("client_secret"), false);
      assert.equal(init.body.get("resource"), request.resource);
      if (init.body.get("grant_type") === "refresh_token") {
        assert.equal(init.body.has("scope"), false);
      }
      return Response.json({
        access_token: randomUUID(),
        token_type: "Bearer",
        expires_in: 120,
        refresh_token: "test-refresh",
        scope: responseScope,
      });
    },
  );
  const exchange = (scopes: readonly string[] = request.scopes) =>
    exchangeAuthorizationCode(
      { ...request, scopes },
      "test-verifier",
      "test-code",
      undefined,
      t.signal,
    );

  assert.deepEqual((await exchange()).grantedScopes, ["read", "write"]);
  responseScope = "read";
  assert.deepEqual((await exchange()).grantedScopes, ["read"]);
  responseScope = "read admin";
  const expanded = await exchange();
  assert.deepEqual(expanded.requestedScopes, ["read", "write"]);
  assert.deepEqual(expanded.grantedScopes, ["read", "admin"]);
  for (responseScope of [["read"], ""]) {
    await assert.rejects(exchange(), {
      name: "BrowserAuthorizationError",
      code: "grant_scope_mismatch",
      recoveryAction: "fix_configuration",
    });
  }
  // An initial grant reflects the issuer's response, including provider defaults.
  responseScope = "provider.default";
  const defaults = await exchange([]);
  assert.deepEqual(defaults.grantedScopes, ["provider.default"]);
  responseScope = undefined;
  const unreported = await exchange([]);
  assert.deepEqual(unreported.grantedScopes, []);
  const renewed = await refreshPinnedOAuthGrant({ ...request, ...unreported }, t.signal, undefined);
  assert.deepEqual(renewed.grantedScopes, []);
  responseScope = "later.addition";
  await assert.rejects(
    refreshPinnedOAuthGrant({ ...request, ...unreported }, t.signal, undefined),
    {
      code: "grant_scope_mismatch",
    },
  );
});

test("OAuth renewal starts ten minutes before expiry, or halfway through a shorter lifetime", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-01-01T00:00:00Z") });
  const provider = await controlledOAuthIssuer(t);
  for (const [lifetimeMs, leadMs] of [
    [3_600_000, 600_000],
    [90_000, 45_000],
  ] as const) {
    const expiresAt = new Date(Date.now() + lifetimeMs).toISOString();
    const { schedule } = await oauthCustody(
      t,
      provider,
      {
        issuer: provider.issuer,
        tokenUrl: provider.tokenUrl,
        clientId: "test-client",
        tokenEndpointAuthMethod: "none",
      },
      {
        accessToken: randomUUID(),
        refreshToken: randomUUID(),
        expiresAt,
        requestedScopes: ["read"],
        grantedScopes: ["read"],
      },
    );
    assert.equal(Date.parse(schedule.nextRefreshAt), Date.parse(expiresAt) - leadMs);
  }
});

test("the Source determines whether a grant must contain a refresh token", async (t) => {
  const store = new AccessTokenGrantStore(createTestSecretDriver());
  const ref = { sourceId: "source", secret: { installationId: "ins_test", id: randomUUID() } };
  const oauth = { ...ref, sourceType: "oauth2-refresh-token" as const };
  const workload = { ...ref, sourceType: "gcp-workload-identity" as const };
  const grant = {
    accessToken: randomUUID(),
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    grantedScopes: ["read"],
  };
  await assert.rejects(
    store.create(workload, { ...grant, refreshToken: randomUUID() }, t.signal),
    /Invalid access token custody/,
  );
  await store.create(workload, grant, t.signal);
  assert.equal((await store.observe(workload, t.signal, 0)).token?.accessToken, grant.accessToken);

  // If a restore puts the wrong Secret under an OAuth Source, refuse to deliver or renew it.
  await assert.rejects(store.observe(oauth, t.signal, 0), /Invalid access token custody/);
  await assert.rejects(
    store.renew({ ...oauth, resolveClient: async () => assert.fail() }, t.signal),
    /Invalid access token custody/,
  );
  await store.delete(oauth, t.signal);
  await assert.rejects(store.create(oauth, grant, t.signal), /Invalid access token custody/);
});

test("the Token Service keeps the first access token in custody and serializes rotation", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-01-01T00:00:00Z") });
  const provider = await controlledOAuthIssuer(t);
  const { requests } = provider;
  const first = randomUUID();
  const second = randomUUID();
  const originalGrant = randomUUID();
  const rotatedGrant = randomUUID();
  const issuerResponses = [
    { access_token: first, refresh_token: originalGrant, scope: "read write" },
    { access_token: second, refresh_token: rotatedGrant, scope: "read" },
    { access_token: randomUUID(), scope: "read write" },
  ];
  const renewalSent = Promise.withResolvers<void>();
  const respond = Promise.withResolvers<void>();
  t.after(() => respond.resolve());
  const nonce = randomUUID();
  const clientSecret = "test :+" + nonce;
  const rotatedClientSecret = randomUUID();
  provider.setTokenHandler(async ({ parameters, authorization }) => {
    assert.equal(parameters.get("resource"), "https://mcp.example.test/mcp");
    const expected = Buffer.from(
      requests.length === 1
        ? "test%3Aclient:test+%3A%2B" + nonce
        : "test%3Aclient:" + rotatedClientSecret,
    ).toString("base64");
    assert.ok(authorization === "Basic " + expected, "OAuth Basic encodes both client credentials");
    assert.equal(parameters.has("client_secret"), false);
    if (requests.length === 2) {
      renewalSent.resolve();
      await respond.promise;
    }
    const result = issuerResponses[requests.length - 1];
    return Response.json({ ...result, token_type: "Bearer", expires_in: 120 });
  });
  const request: Parameters<typeof exchangeAuthorizationCode>[0] = {
    issuer: provider.issuer,
    tokenEndpointAuthMethod: "client_secret_basic",
    clientId: "test:client",
    scopes: ["read", "write"],
    resource: "https://mcp.example.test/mcp",
    tokenUrl: provider.tokenUrl,
    redirectUri: "https://oce.example.test/callback",
    authorizationUrl: provider.authorizationUrl,
    authorizationParameters: {},
  };
  const grant = await exchangeAuthorizationCode(
    request,
    "test-verifier",
    "test-code",
    clientSecret,
    t.signal,
    (init) =>
      provider.operations.fetchToken(
        { setup: "manual", tokenUrl: provider.tokenUrl },
        { init, attempt: undefined },
      ),
  );
  const { driver, custody, schedule, service, worker, client } = await oauthCustody(
    t,
    provider,
    request,
    grant,
  );
  const resolveClient = async (): Promise<OAuthConnectionClient> => ({
    ...client,
    readSecret: async () => rotatedClientSecret,
  });
  const renewal = { ...custody, resolveClient };
  const stored = await driver.withValue(custody.secret, async (value) => value);
  assert.ok(!stored.includes(clientSecret));
  assert.equal(Object.hasOwn(JSON.parse(stored), "clientSecret"), false);
  const accepted = (await worker.observe(custody, t.signal, 0)).token;
  assert.ok(accepted);
  assert.equal(accepted.accessToken, first);
  const verify = (version: string, credential: string) =>
    worker.verifyProjection(custody, { version, credential }, (a, b) => a === b, t.signal);
  const firstProjection = { version: "current", expiresAt: grant.expiresAt };
  assert.deepEqual(await verify(accepted.version, first), firstProjection);
  assert.deepEqual(await verify(accepted.version, second), {
    conflict: "The projected access token does not match its Source.",
  });
  assert.deepEqual(schedule, {
    version: accepted.version,
    nextRefreshAt: accepted.nextRefreshAt,
  });
  assert.deepEqual(accepted.grantedScopes, grant.grantedScopes);
  assert.deepEqual(Object.keys(accepted).sort(), [
    "accessToken",
    "expiresAt",
    "grantedScopes",
    "nextRefreshAt",
    "version",
  ]);
  assert.equal(
    requests.length,
    1,
    "publishing and reading the first token must not consume the refresh grant",
  );

  // The custody CAS takes four seconds, then the issuer takes twelve. A second worker must
  // neither replay the grant nor fence its owner at the shorter issuer-only timeout.
  t.mock.timers.tick(65_000);
  const compareAndSwap = driver.compareAndSwap.bind(driver);
  t.mock.method(
    driver,
    "compareAndSwap",
    (...args: Parameters<typeof compareAndSwap>) => {
      t.mock.timers.tick(4_000);
      return compareAndSwap(...args);
    },
    { times: 1 },
  );
  const renewing = service.renew(renewal, t.signal);
  await renewalSent.promise;
  // The renewal claim has its own deadline. The projected token still has its issued expiry.
  assert.deepEqual(await verify(accepted.version, first), firstProjection);
  t.mock.timers.tick(12_000);
  assert.equal((await worker.renew(renewal, t.signal)).state, "pending");
  respond.resolve();
  assert.equal((await renewing).state, "ready");
  assert.equal(requests.length, 2);
  const renewalRequest = requests[1]?.parameters;
  assert.ok(renewalRequest);
  assert.equal(renewalRequest.get("refresh_token"), originalGrant);
  assert.equal(renewalRequest.get("scope"), "read write");
  const renewed = (await service.observe(custody, t.signal, 0)).token;
  assert.ok(renewed);
  assert.equal(renewed.accessToken, second);
  assert.notEqual(renewed.version, accepted.version);
  assert.deepEqual(await verify(accepted.version, first), { version: "changed" });
  assert.deepEqual(await verify(renewed.version, second), {
    version: "current",
    expiresAt: renewed.expiresAt,
  });

  // The sender recovers after the successor's scheduled renewal time. Its earlier published
  // version still identifies a delivery retry, so the worker can project the unexpired successor.
  t.mock.timers.tick(65_000);
  assert.equal((await worker.renew(renewal, t.signal, accepted.version)).state, "ready");
  const successor = (await worker.observe(custody, t.signal, 0)).token;
  assert.ok(successor);
  assert.equal(successor.version, renewed.version);
  assert.equal(requests.length, 2);

  // A grant rotation persists across service instances. The issuer tries to add write back on the next refresh.
  t.mock.timers.tick(60_000);
  assert.equal((await worker.observe(custody, t.signal, 0)).token, undefined);
  assert.equal((await worker.renew(renewal, t.signal)).failureCode, "grant_scope_mismatch");
  const refusedRequest = requests[2]?.parameters;
  assert.ok(refusedRequest);
  assert.equal(refusedRequest.get("refresh_token"), rotatedGrant);
  assert.equal(refusedRequest.get("scope"), "read");
  assert.equal((await service.observe(custody, t.signal, 0)).token, undefined);
  assert.deepEqual((await service.observe(custody, t.signal)).status, {
    state: "failed",
    failureCode: "grant_scope_mismatch",
    recoveryAction: "reauthorize",
  });
  await worker.renew(renewal, t.signal, renewed.version);
  assert.equal(requests.length, 3, "even an operator rotation cannot replay a refused grant");
  await service.delete(custody, t.signal);
  await assert.rejects(
    driver.withValue(custody.secret, async () => true),
    {
      message: /Secret does not exist\./u,
    },
  );
});

registerOAuthRenewalClaimCases();
registerOAuthRenewalRefusalCases();

test("disconnect fences an in-flight OAuth refresh response", async (t) => {
  const { driver, custody, service, worker, issuer } = await rotatingGrant(t);
  const received = Promise.withResolvers<void>();
  const respond = Promise.withResolvers<void>();
  t.after(() => respond.resolve());
  issuer.setTokenHandler(async () => {
    received.resolve();
    await respond.promise;
    return rotatedTokens();
  });
  assert.equal((await worker.observe(custody, t.signal)).status.state, "ready");
  const accepted = (await worker.observe(custody, t.signal, 0)).token;
  assert.ok(accepted);
  const refreshing = worker.renew(custody, t.signal, accepted.version);
  await received.promise;
  // Retire the exact custody identity after the issuer consumed the old refresh token and before its reply.
  await service.delete(custody, t.signal);
  respond.resolve();
  await assert.rejects(refreshing, /Secret does not exist/u);
  await assert.rejects(
    driver.withValue(custody.secret, async () => true),
    {
      message: /Secret does not exist\./u,
    },
  );
});

test("a stalled OAuth delivery notification aborts at the bounded delivery timeout instead of the renewal budget", async (t) => {
  const issuer = await controlledOAuthIssuer(t);
  issuer.setTokenHandler(rotatedTokens);
  const state = new InMemoryPlatformState();
  const driver = createTestSecretDriver();
  const now = new Date().toISOString();
  const namespaceId = "ns_" + randomUUID();
  const sourceId = "cs_" + randomUUID();
  const clientId = "ccr_" + randomUUID();
  const templateId = "ct_" + randomUUID();
  const instanceId = randomUUID();
  await state.transact(async (unit) => {
    await unit.installations.createInstallation({
      id: "ins_test",
      name: "oauth-delivery-timeout",
      createdAt: now,
    });
    await unit.installations.selectTokenServiceInstance({
      id: instanceId,
      driverId: "occ-token-service",
      storeIdentity: "test-store",
    });
    await unit.namespaces.createNamespace({
      id: namespaceId,
      name: "oauth-delivery-timeout",
      status: "ready",
      createdAt: now,
    });
    await unit.credentialClients.create({
      id: clientId,
      namespaceId,
      kind: "oauth2",
      displayName: "Test OAuth Client",
      issuer: issuer.issuer,
      allowedTokenUrls: [issuer.tokenUrl],
      clientId: "test-client",
      tokenEndpointAuthMethod: "none",
      createdAt: now,
    });
    await unit.connectionTemplates.createConnectionTemplate({
      id: templateId,
      namespaceId,
      displayName: "Test OAuth",
      createdAt: now,
      current: {
        templateId,
        version: 1,
        mode: "oauth",
        oauthMetadata: {
          grantType: "authorization_code",
          setup: "manual",
          issuer: issuer.issuer,
          authorizationUrl: `${issuer.issuer}/authorize`,
          tokenUrl: issuer.tokenUrl,
          scopes: ["read"],
          authorizationParameters: {},
          configured: true,
          useSharedCallback: false,
        },
        destinations: [{ host: "api.example.test", port: 443, path: "/v1", methods: ["GET"] }],
        createdAt: now,
      },
    });
  });

  const client: OAuthConnectionClient = {
    registration: {
      issuer: issuer.issuer,
      tokenUrl: issuer.tokenUrl,
      clientId: "test-client",
      tokenEndpointAuthMethod: "none",
    },
    fetchToken: (request) =>
      issuer.operations.fetchToken({ setup: "manual", tokenUrl: issuer.tokenUrl }, request),
  };

  let observedAbortReason: unknown;
  const tokens = new RenewableAccessTokens(
    state,
    driver,
    async () => client,
    undefined,
    async (_ref, _version, signal) => {
      await new Promise<void>((_, reject) => {
        const onAbort = () => {
          observedAbortReason = signal.reason;
          reject(new CredentialDeliveryFailedError(false));
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      });
    },
    { independentRecipients: true, deliveryTimeoutMs: 50 },
  );

  const ref = {
    namespaceId,
    sourceId,
    secret: {
      installationId: "ins_test",
      id: JSON.stringify(["token_service", instanceId, "credential_source", namespaceId, sourceId]),
    },
  };
  const source: OAuthCredentialSource = {
    id: sourceId,
    namespaceId,
    name: "OAuth Source",
    tokenServiceInstanceId: instanceId,
    state: "ready",
    type: "oauth2-refresh-token",
    credentialClientId: clientId,
    connectionTemplateId: templateId,
    consent: {
      kind: "connection_template",
      version: 1,
      ownerPrincipalId: "prn_" + randomUUID(),
      requestedScopes: ["read"],
      grantedScopes: ["read"],
    },
    createdAt: now,
  };
  await tokens.registerSource(
    ref,
    source,
    {
      requestedScopes: ["read"],
      grantedScopes: ["read"],
      refreshToken: randomUUID(),
      accessToken: randomUUID(),
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    },
    t.signal,
  );
  const before = await state.read((view) =>
    view.oauthCredentials.findTokenCustody(namespaceId, sourceId),
  );
  assert.ok(before?.scheduledVersion);

  const startedAt = performance.now();
  await assert.rejects(tokens.refresh(ref, t.signal), (error: unknown) => {
    assert.ok(error instanceof CredentialDeliveryFailedError);
    assert.equal(error.credentialUpdated, true);
    return true;
  });
  const elapsedMs = performance.now() - startedAt;
  assert.ok(elapsedMs < 5_000, `expected bounded delivery timeout, took ${elapsedMs}ms`);
  assert.equal((observedAbortReason as Error | undefined)?.name, "TimeoutError");

  // Custody keeps the newly rotated grant, and the schedule remains due for redelivery.
  const after = await state.read((view) =>
    view.oauthCredentials.findTokenCustody(namespaceId, sourceId),
  );
  assert.equal(after?.due, true);
  assert.equal(after?.scheduledVersion, before.scheduledVersion);
  const current = await tokens.status(ref, t.signal);
  assert.equal(current.state, "ready");
  assert.notEqual(current.schedule?.version, before.scheduledVersion);
});

test("RenewableAccessTokens bounds non-cooperative Box renewalAuthorizer, fences late writes, and unblocks subsequent renewals", async (t) => {
  const issuer = await controlledOAuthIssuer(t);
  issuer.setTokenHandler(rotatedTokens);
  const state = new InMemoryPlatformState();
  const driver = createTestSecretDriver();
  const installationId = "ins_" + randomUUID();
  const namespaceId = "ns_" + randomUUID();
  const clientId = "ccr_" + randomUUID();
  const templateId = "ctp_" + randomUUID();
  const sourceId = "cs_" + randomUUID();
  const instanceId = randomUUID();
  const now = new Date().toISOString();

  await state.transact(async (unit) => {
    await unit.installations.createInstallation({
      id: installationId,
      name: "OAuth non-cooperative Box delivery test",
      createdAt: now,
    });
    await unit.installations.selectTokenServiceInstance({
      id: instanceId,
      driverId: "occ-token-service",
      storeIdentity: "test-store",
    });
    await unit.namespaces.createNamespace({
      id: namespaceId,
      name: "oauth-non-cooperative-box",
      status: "ready",
      createdAt: now,
    });
    await unit.credentialClients.create({
      id: clientId,
      namespaceId,
      kind: "oauth2",
      displayName: "Controlled OAuth Client",
      issuer: issuer.issuer,
      allowedTokenUrls: [issuer.tokenUrl],
      clientId: "test-client",
      tokenEndpointAuthMethod: "none",
      createdAt: now,
    });
    await unit.connectionTemplates.createConnectionTemplate({
      id: templateId,
      namespaceId,
      displayName: "Controlled OAuth Template",
      createdAt: now,
      current: {
        templateId,
        version: 1,
        mode: "oauth",
        oauthMetadata: {
          grantType: "authorization_code",
          setup: "manual",
          issuer: issuer.issuer,
          authorizationUrl: `${issuer.issuer}/authorize`,
          tokenUrl: issuer.tokenUrl,
          scopes: ["read"],
          authorizationParameters: {},
          configured: true,
          useSharedCallback: false,
        },
        destinations: [{ host: "api.example.test", port: 443, path: "/v1", methods: ["GET"] }],
        createdAt: now,
      },
    });
  });

  const client: OAuthConnectionClient = {
    registration: {
      issuer: issuer.issuer,
      tokenUrl: issuer.tokenUrl,
      clientId: "test-client",
      tokenEndpointAuthMethod: "none",
    },
    fetchToken: (request) =>
      issuer.operations.fetchToken({ setup: "manual", tokenUrl: issuer.tokenUrl }, request),
  };

  const agentA = "agt_" + randomUUID();
  const revA = "rev_" + randomUUID();
  const agentB = "agt_" + randomUUID();
  const revB = "rev_" + randomUUID();
  const podA = { podName: "box-a-pod", podUid: randomUUID() };
  const podB = { podName: "box-b-pod", podUid: randomUUID() };
  const k8sNamespace = "oce-box-test";
  const secrets = new Map<string, Record<string, unknown>>();
  let secretVersion = 0;

  const copies = [
    {
      apiVersion: "v1",
      kind: "ConfigMap",
      metadata: {
        name: "box-a",
        namespace: k8sNamespace,
        labels: {
          "openclaw.dev/agent": agentA,
          "openclaw.dev/revision": revA,
        },
      },
      data: {
        "workload.json": JSON.stringify({
          stockStaged: { sources: [{ sourceId, rotating: true }] },
        }),
      },
    },
    {
      apiVersion: "v1",
      kind: "ConfigMap",
      metadata: {
        name: "box-b",
        namespace: k8sNamespace,
        labels: {
          "openclaw.dev/agent": agentB,
          "openclaw.dev/revision": revB,
        },
      },
      data: {
        "workload.json": JSON.stringify({
          stockStaged: { sources: [{ sourceId, rotating: true }] },
        }),
      },
    },
  ];

  const k8sClient = {
    async list() {
      return { items: copies, metadata: {} };
    },
    async read(ref: { metadata?: { name?: string } }) {
      const found = ref.metadata?.name ? secrets.get(ref.metadata.name) : undefined;
      if (!found) {
        throw Object.assign(new Error("not found"), { code: 404 });
      }
      return found;
    },
    async create(obj: { metadata?: { name?: string }; [key: string]: unknown }) {
      secretVersion += 1;
      const stored = {
        ...obj,
        metadata: {
          ...obj.metadata,
          uid: randomUUID(),
          resourceVersion: String(secretVersion),
        },
      };
      secrets.set(obj.metadata!.name!, stored);
      return stored;
    },
    async patch(obj: { metadata?: { name?: string }; data?: Record<string, string> }) {
      const existing = secrets.get(obj.metadata!.name!) as
        | {
            metadata: Record<string, unknown>;
            data?: Record<string, string>;
            [key: string]: unknown;
          }
        | undefined;
      if (!existing) {
        throw Object.assign(new Error("not found"), { code: 404 });
      }
      secretVersion += 1;
      const updated = {
        ...existing,
        metadata: { ...existing.metadata, resourceVersion: String(secretVersion) },
        data: obj.data,
      };
      secrets.set(obj.metadata!.name!, updated);
      return updated;
    },
  };

  const sandboxStub = {
    id: "strands-box",
    implementation: "strands-box",
    managedNamespace: k8sNamespace,
    bindMaterialObserver: () => () => true,
    stagedScope: async () => ({
      namespace: k8sNamespace,
      labels: { "openclaw.dev/managed": "true" },
      client: k8sClient,
      isStockNamespace: false,
      verifyNamespace: async () => {},
    }),
    renewalPod: async (_ns: string, copy: { metadata?: { name?: string } }) =>
      copy.metadata?.name === "box-a" ? podA : podB,
  } as unknown as StrandsBoxSandboxDriver;

  const proxy = new StrandsBoxCredentialProxyDriver(sandboxStub);
  const stalledAuthA = Promise.withResolvers<boolean>();
  let boxAMode: "stall" | "deny" = "stall";
  proxy.bindRenewalAuthorizer(async (_sourceRef, agentId) => {
    if (agentId === agentA) {
      if (boxAMode === "stall") {
        // Non-cooperative hang: intentionally ignores AbortSignal.
        return stalledAuthA.promise;
      }
      return false;
    }
    return true;
  });

  const deliveredVersion = (secretName: string): string | undefined => {
    const stored = secrets.get(secretName) as { data?: Record<string, string> } | undefined;
    const encoded = stored?.data?.["tokens.json"];
    if (!encoded) {
      return undefined;
    }
    return JSON.parse(Buffer.from(encoded, "base64").toString("utf8")).tokens[sourceId]?.version;
  };

  let resolveCount = 0;
  const ref = {
    namespaceId,
    sourceId,
    secret: {
      installationId,
      id: JSON.stringify(["token_service", instanceId, "credential_source", namespaceId, sourceId]),
    },
  };

  const tokens = new RenewableAccessTokens(
    state,
    driver,
    async () => client,
    undefined,
    async (notifyRef, version, deliverySignal) => {
      try {
        await proxy.notifyCredentialUpdated(
          {
            sourceRef: {
              kind: "credential_source",
              namespaceId: notifyRef.namespaceId,
              id: notifyRef.sourceId,
            },
            version,
          },
          async () => {
            resolveCount += 1;
            const resolved = await tokens.resolve(
              ref,
              {
                deadlineAt: new Date(Date.now() + 5_000).toISOString(),
                minimumValidityMs: 0,
                signal: deliverySignal,
              },
              "delivery",
            );
            assert.ok(resolved);
            return {
              credential: resolved.accessToken,
              version: resolved.version,
              expiresAt: resolved.expiresAt,
            };
          },
          deliverySignal,
        );
      } catch {
        throw new CredentialDeliveryFailedError(false);
      }
    },
    { independentRecipients: true, deliveryTimeoutMs: 40 },
  );

  const source: OAuthCredentialSource = {
    id: sourceId,
    namespaceId,
    name: "Shared OAuth Source",
    tokenServiceInstanceId: instanceId,
    state: "ready",
    type: "oauth2-refresh-token",
    credentialClientId: clientId,
    connectionTemplateId: templateId,
    consent: {
      kind: "connection_template",
      version: 1,
      ownerPrincipalId: "prn_" + randomUUID(),
      requestedScopes: ["read"],
      grantedScopes: ["read"],
    },
    createdAt: now,
  };
  await tokens.registerSource(
    ref,
    source,
    {
      requestedScopes: ["read"],
      grantedScopes: ["read"],
      refreshToken: randomUUID(),
      accessToken: "initial-access-token-1234567890",
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    },
    t.signal,
  );
  const before = await state.read((view) =>
    view.oauthCredentials.findTokenCustody(namespaceId, sourceId),
  );
  assert.ok(before?.scheduledVersion);

  // Renewal 1: Box B receives v1, Box A stalls non-cooperatively and aborts promptly at ~40ms.
  const startedAt = performance.now();
  await assert.rejects(tokens.refresh(ref, t.signal), (error: unknown) => {
    assert.ok(error instanceof CredentialDeliveryFailedError);
    assert.equal(error.credentialUpdated, true);
    return true;
  });
  const elapsedMs = performance.now() - startedAt;
  assert.ok(elapsedMs < 5_000, `expected bounded delivery timeout, took ${elapsedMs}ms`);

  const statusAfterV1 = await tokens.status(ref, t.signal);
  assert.equal(statusAfterV1.state, "ready");
  const v1 = statusAfterV1.schedule?.version;
  assert.ok(v1 && v1 !== before.scheduledVersion);
  assert.equal(deliveredVersion("box-b-refresh"), v1);
  assert.equal(deliveredVersion("box-a-refresh"), undefined);

  const custodyAfterV1 = await state.read((view) =>
    view.oauthCredentials.findTokenCustody(namespaceId, sourceId),
  );
  assert.equal(custodyAfterV1?.due, true);
  assert.equal(custodyAfterV1?.scheduledVersion, before.scheduledVersion);

  // Resolving Box A's stalled authorizer after timeout must remain fenced (no late resolve/write).
  const resolvesAfterV1 = resolveCount;
  stalledAuthA.resolve(true);
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(resolveCount, resolvesAfterV1);
  assert.equal(deliveredVersion("box-a-refresh"), undefined);

  // Renewal 2 is NOT wedged behind Renewal 1: an immediate due retry reuses v1 without re-exchanging,
  // and once the next renewal lead arrives it rotates to v2 and advances Box B cleanly.
  boxAMode = "deny";
  await assert.rejects(tokens.refresh(ref, t.signal, "due"), (error: unknown) => {
    assert.ok(error instanceof CredentialDeliveryFailedError);
    assert.equal(error.credentialUpdated, false);
    return true;
  });
  assert.equal(deliveredVersion("box-b-refresh"), v1);
  assert.equal(deliveredVersion("box-a-refresh"), undefined);

  const nextRefreshMs = Date.parse(statusAfterV1.schedule!.nextRefreshAt);
  const clock = t.mock.method(Date, "now", () => nextRefreshMs + 1_000);
  try {
    await assert.rejects(tokens.refresh(ref, t.signal, "due"), (error: unknown) => {
      assert.ok(error instanceof CredentialDeliveryFailedError);
      assert.equal(error.credentialUpdated, true);
      return true;
    });
  } finally {
    clock.mock.restore();
  }
  const statusAfterV2 = await tokens.status(ref, t.signal);
  assert.equal(statusAfterV2.state, "ready");
  const v2 = statusAfterV2.schedule?.version;
  assert.ok(v2 && v2 !== v1);
  assert.equal(deliveredVersion("box-b-refresh"), v2);
  assert.equal(deliveredVersion("box-a-refresh"), undefined);
});
