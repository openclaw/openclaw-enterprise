import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { once } from "node:events";
import { createServer } from "node:http";
import type { OAuthConnectionClient } from "../../packages/contracts/src/index.ts";
import { resolveApprovedHarness as resolveApprovedDevelopmentHarness } from "../../apps/controller/src/composition/production-harness.ts";
import {
  OAuthAccountTokens,
  OAuthGrantStore,
} from "../../apps/controller/src/backends/token-service/oauth-connection.ts";
import { createControllerApp } from "../../apps/controller/src/index.ts";
import { InMemoryAuditSink } from "../../packages/audit/src/index.ts";
import { NativeIAMDriver, type NativeIAMState } from "../../packages/iam/src/index.ts";
import {
  startBrowserAuthorization,
  exchangeAuthorizationCode,
} from "../../packages/occ/src/browser-authorization.ts";
import {
  InMemoryPlatformState,
  OpenClawController,
  refreshPinnedOAuthGrant,
} from "../../packages/occ/src/index.ts";
import {
  authenticatedHeaders,
  createTestAuthPrincipal,
  signInToControllerApp,
} from "../helpers/auth-session.ts";
import { createTestConfigurationDriver } from "../helpers/configuration-driver.ts";
import { installDeviceTokenService } from "../helpers/device-token-service.ts";
import { createReadyComputeDriver } from "../helpers/development.ts";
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
  assert.ok(unreported.refreshToken);
  const renewed = await refreshPinnedOAuthGrant(
    { ...request, ...unreported, refreshToken: unreported.refreshToken },
    t.signal,
    undefined,
  );
  assert.deepEqual(renewed.grantedScopes, []);
  responseScope = "later.addition";
  await assert.rejects(
    refreshPinnedOAuthGrant(
      { ...request, ...unreported, refreshToken: unreported.refreshToken },
      t.signal,
      undefined,
    ),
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
    assert.ok(schedule);
    assert.equal(Date.parse(schedule.nextRefreshAt), Date.parse(expiresAt) - leadMs);
  }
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
        { mode: "manual", tokenUrl: provider.tokenUrl },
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
    conflict: "The projected OAuth credential does not match its Source.",
  });
  assert.deepEqual(schedule, {
    version: accepted.version,
    nextRefreshAt: accepted.nextRefreshAt,
    grantedScopes: accepted.grantedScopes,
  });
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
  const renewing = service.renew(custody, t.signal, resolveClient);
  await renewalSent.promise;
  // The renewal claim has its own deadline. The projected token still has its issued expiry.
  assert.deepEqual(await verify(accepted.version, first), firstProjection);
  t.mock.timers.tick(12_000);
  assert.equal((await worker.renew(custody, t.signal, resolveClient)).state, "pending");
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
  assert.equal(
    (await worker.renew(custody, t.signal, resolveClient, accepted.version)).state,
    "ready",
  );
  const successor = (await worker.observe(custody, t.signal, 0)).token;
  assert.ok(successor);
  assert.equal(successor.version, renewed.version);
  assert.equal(requests.length, 2);

  // A grant rotation persists across service instances. The issuer tries to add write back on the next refresh.
  t.mock.timers.tick(60_000);
  assert.equal((await worker.observe(custody, t.signal, 0)).token, undefined);
  assert.equal(
    (await worker.renew(custody, t.signal, resolveClient)).failureCode,
    "grant_scope_mismatch",
  );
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
  await worker.renew(custody, t.signal, resolveClient, renewed.version);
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
  const { driver, custody, service, worker, client, issuer } = await rotatingGrant(t);
  const received = Promise.withResolvers<void>();
  const respond = Promise.withResolvers<void>();
  t.after(() => respond.resolve());
  issuer.setTokenHandler(async () => {
    received.resolve();
    await respond.promise;
    return rotatedTokens();
  });
  const resolveClient = async () => client;
  assert.equal((await worker.observe(custody, t.signal)).status.state, "ready");
  const accepted = (await worker.observe(custody, t.signal, 0)).token;
  assert.ok(accepted);
  const refreshing = worker.renew(custody, t.signal, resolveClient, accepted.version);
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

test("access-token-only grants deliver usable tokens, omit renewal schedules, and guide reconnect on expiry", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-01-01T00:00:00Z") });
  const requests: URLSearchParams[] = [];
  const accessToken = randomUUID();
  const server = createServer(async (req, res) => {
    const body: Buffer[] = [];
    for await (const chunk of req) {
      body.push(chunk as Buffer);
    }
    requests.push(new URLSearchParams(Buffer.concat(body).toString()));
    res.writeHead(200, { "Content-Type": "application/json" });
    // Issuer returns an access token without a refresh token.
    res.end(
      JSON.stringify({
        access_token: accessToken,
        token_type: "Bearer",
        expires_in: 120,
        scope: "read",
      }),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());

  const address = server.address();
  assert.ok(address && typeof address === "object");
  const issuerUrl = "http://127.0.0.1:" + address.port;
  const request = {
    issuer: issuerUrl,
    tokenEndpointAuthMethod: "none" as const,
    clientId: "test-client",
    scopes: ["read"],
    resource: "https://mcp.example.test/mcp",
    tokenUrl: issuerUrl + "/token",
    redirectUri: "https://oce.example.test/callback",
    authorizationUrl: issuerUrl + "/authorize",
    authorizationParameters: {},
  };

  const grant = await exchangeAuthorizationCode(
    request,
    "test-verifier",
    "test-code",
    undefined,
    t.signal,
  );
  assert.equal(grant.accessToken, accessToken);
  assert.equal(grant.refreshToken, undefined);
  assert.deepEqual(grant.grantedScopes, ["read"]);

  const controlled = await controlledOAuthIssuer(t);
  const { driver, custody, schedule, service, worker, client } = await oauthCustody(
    t,
    controlled,
    {
      issuer: issuerUrl,
      tokenUrl: issuerUrl + "/token",
      clientId: "test-client",
      tokenEndpointAuthMethod: "none",
    },
    grant,
  );
  assert.equal(schedule, undefined);
  const resolveClient = async (): Promise<OAuthConnectionClient> => client;

  const stored = JSON.parse(
    await driver.withValue(custody.secret, async (value) => value),
  ) as Record<string, unknown>;
  assert.equal(Object.hasOwn(stored, "refreshToken"), false);
  assert.equal(Object.hasOwn(stored, "renewAt"), false);

  const initial = await worker.observe(custody, t.signal, 0);
  assert.equal(initial.status.state, "ready");
  assert.equal(initial.status.schedule, undefined);
  assert.equal(initial.token?.accessToken, accessToken);
  assert.equal(initial.token?.nextRefreshAt, undefined);
  assert.deepEqual(Object.keys(initial.token!).sort(), [
    "accessToken",
    "expiresAt",
    "grantedScopes",
    "version",
  ]);

  // Before expiry, renewal attempts make no issuer requests and preserve the ready status.
  const beforeExpiry = await worker.renew(custody, t.signal, resolveClient);
  assert.equal(beforeExpiry.state, "ready");
  assert.equal(beforeExpiry.schedule, undefined);
  assert.equal(requests.length, 1);

  // Fast-forward past expiry: the token is no longer delivered and guides reconnect.
  t.mock.timers.tick(130_000);
  const expiredObservation = await worker.observe(custody, t.signal, 0);
  assert.equal(expiredObservation.token, undefined);
  assert.equal(expiredObservation.status.state, "failed");
  assert.equal(expiredObservation.status.failureCode, "access_token_expired");
  assert.equal(expiredObservation.status.recoveryAction, "reauthorize");

  // Renewal after expiry records the failure in custody without sending upstream requests.
  const expiredRenew = await service.renew(custody, t.signal, resolveClient);
  assert.equal(expiredRenew.state, "failed");
  assert.equal(expiredRenew.failureCode, "access_token_expired");
  assert.equal(expiredRenew.recoveryAction, "reauthorize");
  assert.equal(requests.length, 1, "no renewal request must be sent for non-renewable grants");

  const postRenewObservation = await worker.observe(custody, t.signal, 0);
  assert.equal(postRenewObservation.token, undefined);
  assert.equal(postRenewObservation.status.state, "failed");
  assert.equal(postRenewObservation.status.failureCode, "access_token_expired");
  assert.equal(postRenewObservation.status.recoveryAction, "reauthorize");
});

test("pre-upgrade renewable OAuth custody JSON remains readable, resolvable, and renewable", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-01-01T00:00:00Z") });
  const refreshedToken = randomUUID();
  const rotatedGrant = randomUUID();
  let upstreamCalls = 0;
  const issuer = await controlledOAuthIssuer(t);
  issuer.setTokenHandler(() => {
    upstreamCalls++;
    return Response.json({
      access_token: refreshedToken,
      token_type: "Bearer",
      expires_in: 300,
      refresh_token: rotatedGrant,
      scope: "read",
    });
  });

  const driver = createTestSecretDriver();
  const store = new OAuthGrantStore(driver);
  const custody = {
    sourceId: "src_legacy",
    secret: {
      installationId: "ins_legacy",
      id: JSON.stringify(["token_service", "instance", "credential_source", "ns_legacy", "src_legacy"]),
    },
  };
  const resolveClient = async (): Promise<OAuthConnectionClient> => ({
    registration: {
      issuer: issuer.issuer,
      tokenUrl: issuer.tokenUrl,
      tokenEndpointAuthMethod: "none",
      clientId: "legacy-client",
    },
    fetchToken: (request) =>
      issuer.operations.fetchToken({ mode: "manual", tokenUrl: issuer.tokenUrl }, request),
  });

  // Seed pre-upgrade renewable ready custody JSON directly to verify schema compatibility.
  const preUpgradeReady = {
    issuer: issuer.issuer,
    oauthClientId: "oac_legacy",
    clientId: "legacy-client",
    tokenUrl: issuer.tokenUrl,
    tokenEndpointAuthMethod: "none",
    requestedScopes: ["read"],
    grantedScopes: ["read"],
    accessToken: "legacy-access-token",
    refreshToken: "legacy-refresh-token",
    renewAt: new Date(Date.now() + 60_000).toISOString(),
    expiresAt: new Date(Date.now() + 120_000).toISOString(),
    phase: "ready",
    sourceId: custody.sourceId,
    namespaceId: "ns_legacy",
    version: "legacy-version-1",
  };
  await driver.create(custody.secret, JSON.stringify(preUpgradeReady));

  const readyObs = await store.observe(custody, t.signal, 30_000);
  assert.equal(readyObs.renewable, true);
  assert.equal(readyObs.status.state, "ready");
  assert.equal(readyObs.status.schedule?.version, "legacy-version-1");
  assert.equal(readyObs.token?.accessToken, "legacy-access-token");

  // Pre-upgrade renewing JSON stays pending without clearing schedule or replaying the grant.
  await driver.update(
    custody.secret,
    JSON.stringify({
      ...preUpgradeReady,
      phase: "renewing",
      renewalDeadline: new Date(Date.now() + 30_000).toISOString(),
    }),
  );
  const renewingObs = await store.observe(custody, t.signal, 0);
  assert.equal(renewingObs.renewable, true);
  assert.equal(renewingObs.status.state, "pending");
  // An in-flight renewal keeps delivering the unexpired access token until terminal commit.
  assert.equal(renewingObs.token?.accessToken, "legacy-access-token");

  // Pre-upgrade client retry and terminal failed phases preserve their recovery semantics.
  await driver.update(
    custody.secret,
    JSON.stringify({
      ...preUpgradeReady,
      phase: "client_unavailable",
      renewAt: new Date(Date.now() + 10_000).toISOString(),
    }),
  );
  const retryObs = await store.observe(custody, t.signal, 0);
  assert.equal(retryObs.renewable, true);
  assert.deepEqual(retryObs.status, {
    state: "failed",
    failureCode: "client_unavailable",
    recoveryAction: "retry",
    nextRefreshAt: retryObs.status.nextRefreshAt,
    schedule: {
      version: "legacy-version-1",
      nextRefreshAt: retryObs.status.nextRefreshAt!,
      grantedScopes: ["read"],
    },
    expiresAt: preUpgradeReady.expiresAt,
  });

  // Restore ready state inside the renewal window and confirm pre-upgrade grants still renew cleanly.
  await driver.update(
    custody.secret,
    JSON.stringify({
      ...preUpgradeReady,
      renewAt: new Date(Date.now() - 1_000).toISOString(),
    }),
  );
  const renewed = await store.renew(custody, t.signal, resolveClient);
  assert.equal(renewed.state, "ready");
  assert.equal(upstreamCalls, 1);
  assert.equal((await store.observe(custody, t.signal, 0)).token?.accessToken, refreshedToken);

  await driver.update(
    custody.secret,
    JSON.stringify({
      phase: "failed",
      namespaceId: "ns_legacy",
      sourceId: custody.sourceId,
      failureCode: "grant_refused",
    }),
  );
  const failedObs = await store.observe(custody, t.signal, 0);
  assert.equal(failedObs.renewable, false);
  assert.deepEqual(failedObs.status, {
    state: "failed",
    failureCode: "grant_refused",
    recoveryAction: "reauthorize",
  });
});

test("OAuthAccountTokens stops resolution immediately for short non-renewable lifetimes and clears due schedules", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-01-01T00:00:00Z") });
  const secretDriver = createTestSecretDriver({ id: "secret-oauth-direct" });
  const adminId = "principal-nonrenewable-admin";
  const adminPrincipal = {
    kind: "principal" as const,
    id: adminId,
    subject: adminId,
    issuer: "https://console.oce.localhost",
    displayName: "Non-renewable Test Admin",
  };
  const iamState: NativeIAMState = {
    identities: [adminPrincipal],
    groups: [],
    memberships: [],
    roles: [
      {
        id: "role-admin",
        name: "Administrator",
        permissions: [
          { resourceKind: "installation" as const, action: "administer" as const },
          { resourceKind: "namespace" as const, action: "create" as const },
          { resourceKind: "namespace" as const, action: "read" as const },
          { resourceKind: "credential_source" as const, action: "create" as const },
          { resourceKind: "credential_source" as const, action: "read" as const },
          { resourceKind: "credential_source" as const, action: "operate" as const },
          { resourceKind: "credential_source" as const, action: "update" as const },
        ],
      },
    ],
    bindings: [
      {
        id: "binding-admin",
        subjectKind: "identity" as const,
        subjectId: adminId,
        roleId: "role-admin",
      },
    ],
    restrictions: [],
  };
  const iamDriver = new NativeIAMDriver(
    { loadNativeIAMState: async () => iamState },
    { id: "iam-oauth-direct-test" },
  );
  const state = new InMemoryPlatformState({ iamIdentities: [adminPrincipal] });
  const installation = {
    id: "ins_" + randomUUID(),
    name: "Non-renewable maintenance test",
    createdAt: new Date().toISOString(),
  };
  const oauthIssuer = await controlledOAuthIssuer(t);
  oauthIssuer.setTokenHandler(() =>
    Response.json({
      access_token: "short-lived-access",
      token_type: "Bearer",
      expires_in: 120,
      scope: "read",
    }),
  );
  const controller = new OpenClawController(installation, {
    state,
    oauthIssuer: oauthIssuer.operations,
  });
  controller.registerDriver(iamDriver);
  controller.selectDriver("iam", iamDriver.id);
  controller.registerDriver(secretDriver);
  controller.selectDriver("secret", secretDriver.id);
  controller.registerDriver(createTestConfigurationDriver({ id: "cfg-direct-oauth" }));
  controller.selectDriver("configuration", "cfg-direct-oauth");
  controller.registerDriver(createReadyComputeDriver("compute-direct-oauth"));
  controller.selectDriver("compute", "compute-direct-oauth");

  await state.transact((unit) => unit.installations.createInstallation(installation));
  const { owner, instanceId } = await installDeviceTokenService(
    controller,
    state,
    secretDriver,
    "token-service-direct",
  );
  const namespace = await controller.createNamespace(adminId, { name: "Tokens" });
  await controller.handleNamespaceLifecycle(adminId, namespace.id, "ready");
  const namespaceId = namespace.id;

  const client = await controller.createCredentialClient(adminId, {
    kind: "oauth2",
    namespaceId,
    issuer: oauthIssuer.issuer,
    allowedTokenUrls: [oauthIssuer.tokenUrl],
    displayName: "Public Client",
    clientId: "test-client",
    tokenEndpointAuthMethod: "none",
  });
  const template = await controller.createConnectionTemplate(
    adminId,
    {
      namespaceId,
      displayName: "Short-lived OAuth",
      mode: "manual",
      issuer: oauthIssuer.issuer,
      authorizationUrl: oauthIssuer.authorizationUrl,
      tokenUrl: oauthIssuer.tokenUrl,
      destinations: [{ host: "api.issuer.example.test", port: 443, path: "/v1/**" }],
      scopes: ["read"],
    },
    async () => {
      throw new Error("unexpected MCP discovery");
    },
  );

  const sessionId = "sess-" + randomUUID();
  const started = await controller.startNamespaceConnection(adminId, {
    namespaceId,
    connectionTemplateId: template.id,
    oauthClientId: client.id,
    publicOrigin: "https://console.oce.localhost",
    sessionId,
  });
  const stateParam = new URL(started.authorizationUrl).searchParams.get("state");
  const redirectUri = new URL(started.authorizationUrl).searchParams.get("redirect_uri");
  assert.ok(stateParam);
  assert.ok(redirectUri);
  const connected = await controller.completeNamespaceConnection(adminId, {
    state: stateParam,
    sessionId,
    redirectUri,
    code: "code-1",
  });
  const sourceId = connected.id;
  const custody = await state.read((view) =>
    view.oauthCredentials.findTokenCustody(namespaceId, sourceId),
  );
  assert.ok(custody);
  const tokens = new OAuthAccountTokens(
    state,
    secretDriver,
    controller.resolveConnectionClient.bind(controller),
  );

  // Move to 20s remaining while caller requests 30s minimum validity: must return undefined
  // in a single pass with zero maintenance transactions or renewal loop iterations.
  t.mock.timers.tick(100_000);
  const withValueSpy = t.mock.method(secretDriver, "withValue");
  const transactSpy = t.mock.method(state, "transact");
  const insufficient = await tokens.resolve(
    { kind: "oauth_refresh_token", namespaceId, sourceId, secret: custody.secret },
    {
      signal: t.signal,
      deadlineAt: new Date(Date.now() + 10_000).toISOString(),
      minimumValidityMs: 30_000,
    },
  );
  assert.equal(insufficient, undefined);
  assert.equal(withValueSpy.mock.callCount(), 1);
  assert.equal(transactSpy.mock.callCount(), 0);
  withValueSpy.mock.restore();
  transactSpy.mock.restore();

  // Marking a non-renewable grant due must be cleared by maintenance so workers do not re-poll it.
  await state.transact((unit) =>
    unit.oauthCredentials.recordTokenSchedule(namespaceId, sourceId, "due"),
  );
  const beforeMaintain = await state.read((view) =>
    view.oauthCredentials.listDueOAuthSources(instanceId, 10),
  );
  assert.equal(beforeMaintain.length, 1);

  const maintained = await owner.maintainOAuthSources(10);
  assert.equal(maintained.failed, false);
  const afterMaintain = await state.read((view) =>
    view.oauthCredentials.listDueOAuthSources(instanceId, 10),
  );
  assert.deepEqual(afterMaintain, []);
});

test("shipped OCC HTTP routes enforce callback session custody, non-renewable lifecycle, rotation refusal, expiry reconnect, and disconnect fencing", async (t) => {
  const origin = "https://console.oce.localhost";
  const now = new Date("2026-01-01T00:00:00Z");
  t.mock.timers.enable({ apis: ["Date"], now });

  const installationId = `ins_${randomUUID()}`;
  const adminAuth = await createTestAuthPrincipal({
    installationId,
    baseURL: origin,
    email: `admin-${randomUUID()}@example.com`,
    password: `generated-password-${randomUUID()}`,
    name: "OAuth Test Administrator",
  });
  const intruderEmail = `intruder-${randomUUID()}@example.com`;
  const intruderPassword = `generated-password-${randomUUID()}`;
  const intruderAccount = await adminAuth.auth.createAccount({
    email: intruderEmail,
    password: intruderPassword,
    name: "Wrong Session User",
  });
  const intruderSeed = adminAuth.auth.principalSeed(intruderAccount, { grant: "none" });
  const adminRole = adminAuth.seed.roles[0];
  assert.ok(adminRole);
  const iamState: NativeIAMState = {
    identities: [adminAuth.seed.principal, intruderSeed.principal],
    groups: [],
    memberships: [],
    roles: adminAuth.seed.roles.map((role) => ({ ...role, permissions: [...role.permissions] })),
    bindings: [
      {
        id: "binding-admin",
        subjectKind: "identity",
        subjectId: adminAuth.seed.principal.id,
        roleId: adminRole.id,
      },
    ],
    restrictions: [],
  };
  const iamDriver = new NativeIAMDriver(
    { loadNativeIAMState: async () => iamState },
    { id: "iam-oauth-http-test" },
  );
  const auditSink = new InMemoryAuditSink();
  const secretDriver = createTestSecretDriver({ id: "secret-oauth-http" });
  const state = new InMemoryPlatformState({
    auditSink,
    iamIdentities: [adminAuth.seed.principal, intruderSeed.principal],
  });
  const oauthIssuer = await controlledOAuthIssuer(t);
  let controller!: OpenClawController;

  const app = createControllerApp({
    createController(installation) {
      controller = new OpenClawController(installation, {
        state,
        oauthIssuer: oauthIssuer.operations,
        recordOperations: false,
      });
      return controller;
    },
    iamDriver,
    computeDriver: createReadyComputeDriver("compute-oauth-http"),
    configurationDriver: createTestConfigurationDriver({ id: "config-oauth-http" }),
    secretDriver,
    resolveHarness: resolveApprovedDevelopmentHarness,
    auditSink,
    publicOrigin: origin,
    development: {
      enabled: true,
      installationId,
      browserOrigin: origin,
    },
    auth: adminAuth.auth,
  });
  const adminSession = await signInToControllerApp(app, adminAuth, { origin });
  const intruderSession = await signInToControllerApp(
    app,
    { email: intruderEmail, password: intruderPassword },
    { origin },
  );

  const callAs =
    (session: Awaited<ReturnType<typeof signInToControllerApp>>) =>
    async (
      method: string,
      url: string,
      payload?: unknown,
      extraHeaders: Record<string, string> = {},
    ) => {
      const hasBody = payload !== undefined;
      const response = await app.fetch(
        new Request(`${origin}${url}`, {
          method,
          headers: {
            ...authenticatedHeaders(session),
            ...(hasBody ? { "content-type": "application/json" } : {}),
            ...extraHeaders,
          },
          ...(hasBody ? { body: JSON.stringify(payload) } : {}),
        }),
      );
      const body = response.status === 204 ? "" : await response.text();
      return {
        statusCode: response.status,
        headers: Object.fromEntries(response.headers.entries()),
        body,
        json() {
          return JSON.parse(body);
        },
      };
    };
  const admin = callAs(adminSession);
  const intruder = callAs(intruderSession);

  // Bootstrap installation, install TokenService, create a ready namespace, template, and OAuth client.
  const bootstrapRes = await admin("POST", "/installation/bootstrap", {
    name: "Non-renewable OAuth Installation",
  });
  assert.equal(bootstrapRes.statusCode, 201, bootstrapRes.body);
  const { owner, instanceId } = await installDeviceTokenService(
    controller,
    state,
    secretDriver,
    "token-service-http",
  );
  const nsRes = await admin("POST", "/namespaces", { name: "Non-renewable OAuth" });
  assert.equal(nsRes.statusCode, 201, nsRes.body);
  const namespaceId = nsRes.json().data.id as string;
  await controller.handleNamespaceLifecycle(adminAuth.seed.principal.id, namespaceId, "ready");

  const clientRes = await admin("POST", "/credential-clients", {
    kind: "oauth2",
    namespaceId,
    issuer: oauthIssuer.issuer,
    allowedTokenUrls: [oauthIssuer.tokenUrl],
    displayName: "Public client",
    clientId: "public-client-1",
    tokenEndpointAuthMethod: "none",
  });
  assert.equal(clientRes.statusCode, 201, clientRes.body);
  const oauthClientId = clientRes.json().data.id as string;

  const tplRes = await admin("POST", "/connection-templates", {
    namespaceId,
    displayName: "Access-token-only provider",
    mode: "manual",
    issuer: oauthIssuer.issuer,
    authorizationUrl: oauthIssuer.authorizationUrl,
    tokenUrl: oauthIssuer.tokenUrl,
    destinations: [{ host: "api.provider.example.test", port: 443, path: "/v1/**" }],
    scopes: ["read"],
  });
  assert.equal(tplRes.statusCode, 201, tplRes.body);
  const templateId = tplRes.json().data.id as string;
  const callbackPath = new URL(tplRes.json().data.current.redirectUri as string).pathname;

  // External OAuth token endpoint issues access-token-only grants (no refresh_token).
  let nextToken = "access-token-initial-" + randomUUID();
  oauthIssuer.setTokenHandler(() =>
    Response.json({
      access_token: nextToken,
      token_type: "Bearer",
      expires_in: 120,
      scope: "read",
    }),
  );

  // 1) Wrong-session callback must be rejected without redeeming the code or creating custody.
  const firstAttempt = await admin("POST", `/namespaces/${namespaceId}/connections`, {
    connectionTemplateId: templateId,
    oauthClientId,
  });
  assert.equal(firstAttempt.statusCode, 201, firstAttempt.body);
  const firstState = new URL(firstAttempt.json().data.authorizationUrl).searchParams.get("state");
  assert.ok(firstState);

  const hijackedCallback = await intruder(
    "GET",
    `${callbackPath}?state=${encodeURIComponent(firstState)}&code=auth-code-1`,
  );
  assert.equal(hijackedCallback.statusCode, 303);
  assert.match(String(hijackedCallback.headers.location), /reason=unknown_session/);
  assert.equal(
    oauthIssuer.requests.length,
    0,
    "wrong session callback must not redeem authorization code",
  );
  assert.deepEqual(
    (await admin("GET", `/namespaces/${namespaceId}/credential-sources`)).json().data,
    [],
  );

  // 2) Legitimate owner consent stores the access-token-only grant without a due schedule.
  const firstCallback = await admin(
    "GET",
    `${callbackPath}?state=${encodeURIComponent(firstState)}&code=auth-code-1`,
  );
  assert.equal(firstCallback.statusCode, 303);
  const firstLocation = new URL(String(firstCallback.headers.location), origin);
  assert.equal(firstLocation.searchParams.get("connection"), "connected");
  const sourceId = firstLocation.searchParams.get("sourceId");
  assert.ok(sourceId);
  assert.equal(oauthIssuer.requests.length, 1);

  const sourceDetail = (
    await admin("GET", `/namespaces/${namespaceId}/credential-sources/${sourceId}`)
  ).json().data;
  assert.equal(sourceDetail.type, "oauth2-refresh-token");
  assert.equal(sourceDetail.state, "ready");
  assert.equal(sourceDetail.status.state, "ready");
  assert.equal(sourceDetail.status.refresh.state, "ready");
  assert.equal(sourceDetail.status.refresh.nextRefreshAt, undefined);
  assert.deepEqual(
    await state.read((view) => view.oauthCredentials.listDueOAuthSources(instanceId, 10)),
    [],
  );

  // 3) TokenService resolves the non-renewable bearer while remaining lifetime suffices,
  // and immediately refuses without contacting upstream when remaining lifetime is shorter.
  const sourceInstance = {
    sourceRef: { kind: "credential_source" as const, namespaceId, id: sourceId },
    tokenServiceInstanceId: instanceId,
  };
  const resolvedInitial = await owner.resolveCredential(sourceInstance, t.signal);
  assert.equal(resolvedInitial.credential, nextToken);

  const custodyForSource = await state.read((view) =>
    view.oauthCredentials.findTokenCustody(namespaceId, sourceId),
  );
  assert.ok(custodyForSource);
  const tokens = new OAuthAccountTokens(
    state,
    secretDriver,
    controller.resolveConnectionClient.bind(controller),
  );
  const unrefreshableShort = await tokens.resolve(
    { kind: "oauth_refresh_token", namespaceId, sourceId, secret: custodyForSource.secret },
    {
      signal: t.signal,
      deadlineAt: new Date(Date.now() + 10_000).toISOString(),
      minimumValidityMs: 150_000,
    },
  );
  assert.equal(unrefreshableShort, undefined);
  assert.equal(oauthIssuer.requests.length, 1);

  // 4) Manual rotation on an unexpired non-renewable account retires any due schedule, rejects
  // with 409 reconnect guidance, and logs a failure audit rather than falsely reporting 200 OK.
  const auditCountBeforeRotate = auditSink.events.length;
  const rotateRes = await admin(
    "POST",
    `/namespaces/${namespaceId}/credential-sources/${sourceId}/rotate`,
  );
  assert.equal(rotateRes.statusCode, 409, rotateRes.body);
  assert.match(rotateRes.body, /no refresh grant.*reconnect/i);
  assert.equal(
    auditSink.events
      .slice(auditCountBeforeRotate)
      .some(
        (entry) =>
          entry.resource.id === sourceId &&
          entry.outcome === "failure" &&
          entry.reasonCode === "CREDENTIAL_REFRESH_ROTATION_FAILED",
      ),
    true,
  );
  assert.equal(JSON.stringify(auditSink.events).includes(nextToken), false);
  assert.deepEqual(
    await state.read((view) => view.oauthCredentials.listDueOAuthSources(instanceId, 10)),
    [],
  );

  // 5) After access token expiry, status reports access_token_expired/reauthorize, rotation still
  // rejects 409 with cleared schedule, and reconnecting replaces the grant cleanly.
  t.mock.timers.tick(130_000);
  const expiredDetail = (
    await admin("GET", `/namespaces/${namespaceId}/credential-sources/${sourceId}`)
  ).json().data;
  assert.equal(expiredDetail.status.state, "failed");
  assert.equal(expiredDetail.status.refresh.failureCode, "access_token_expired");
  assert.equal(expiredDetail.status.refresh.recoveryAction, "reauthorize");
  await assert.rejects(owner.resolveCredential(sourceInstance, t.signal), {
    message: "The OAuth credential is unavailable.",
  });
  const expiredRotate = await admin(
    "POST",
    `/namespaces/${namespaceId}/credential-sources/${sourceId}/rotate`,
  );
  assert.equal(expiredRotate.statusCode, 409, expiredRotate.body);
  assert.deepEqual(
    await state.read((view) => view.oauthCredentials.listDueOAuthSources(instanceId, 10)),
    [],
  );

  // Reconnect produces a fresh access-token-only account that resolves the replacement bearer.
  nextToken = "access-token-reconnected-" + randomUUID();
  const reconnectAttempt = await admin("POST", `/namespaces/${namespaceId}/connections`, {
    connectionTemplateId: templateId,
    oauthClientId,
  });
  assert.equal(reconnectAttempt.statusCode, 201, reconnectAttempt.body);
  const reconnectState = new URL(reconnectAttempt.json().data.authorizationUrl).searchParams.get(
    "state",
  );
  assert.ok(reconnectState);
  const reconnectCallback = await admin(
    "GET",
    `${callbackPath}?state=${encodeURIComponent(reconnectState)}&code=auth-code-2`,
  );
  assert.equal(reconnectCallback.statusCode, 303);
  const reconnectLocation = new URL(String(reconnectCallback.headers.location), origin);
  assert.equal(reconnectLocation.searchParams.get("connection"), "connected");
  const freshId = reconnectLocation.searchParams.get("sourceId");
  assert.ok(freshId && freshId !== sourceId);
  const freshInstance = {
    sourceRef: { kind: "credential_source" as const, namespaceId, id: freshId },
    tokenServiceInstanceId: instanceId,
  };
  assert.equal(
    (await owner.resolveCredential(freshInstance, t.signal)).credential,
    nextToken,
  );

  // 6) Disconnect commits mid-read must withhold releasing the already-read access token.
  const custodyBeforeDisconnect = await state.read((view) =>
    view.oauthCredentials.findTokenCustody(namespaceId, freshId),
  );
  assert.ok(custodyBeforeDisconnect);
  assert.ok(await secretDriver.withValue(custodyBeforeDisconnect.secret, async (v) => v));

  const readStarted = Promise.withResolvers<void>();
  const releaseRead = Promise.withResolvers<void>();
  const originalWithValue = secretDriver.withValue.bind(secretDriver);
  t.mock.method(
    secretDriver,
    "withValue",
    async (...args: Parameters<typeof originalWithValue>) => {
      const value = await originalWithValue(...args);
      readStarted.resolve();
      await releaseRead.promise;
      return value;
    },
    { times: 1 },
  );

  const inFlightResolve = owner.resolveCredential(freshInstance, t.signal);
  await readStarted.promise;

  const disconnected = await admin(
    "DELETE",
    `/namespaces/${namespaceId}/credential-sources/${freshId}`,
  );
  assert.equal(disconnected.statusCode, 204, disconnected.body);
  releaseRead.resolve();

  await assert.rejects(
    inFlightResolve,
    { message: "The OAuth credential is unavailable." },
    "concurrent disconnect must fence an in-flight resolve before bearer release",
  );
  await assert.rejects(
    secretDriver.withValue(custodyBeforeDisconnect.secret, async (v) => v),
    /Secret does not exist/,
  );
});

test("OAuth callback preserves scheduled renewal when a short-lived bearer expires during handoff and rejects expired schedule-less grants", async (t) => {
  const origin = "https://console.oce.localhost";
  const now = new Date("2026-01-01T00:00:00Z");
  t.mock.timers.enable({ apis: ["Date"], now });

  const installationId = `ins_${randomUUID()}`;
  const adminAuth = await createTestAuthPrincipal({
    installationId,
    baseURL: origin,
    email: `admin-handoff-${randomUUID()}@example.com`,
    password: `generated-password-${randomUUID()}`,
    name: "OAuth Handoff Administrator",
  });
  const handoffAdminRole = adminAuth.seed.roles[0];
  assert.ok(handoffAdminRole);
  const iamState: NativeIAMState = {
    identities: [adminAuth.seed.principal],
    groups: [],
    memberships: [],
    roles: adminAuth.seed.roles.map((role) => ({ ...role, permissions: [...role.permissions] })),
    bindings: [
      {
        id: "binding-admin",
        subjectKind: "identity",
        subjectId: adminAuth.seed.principal.id,
        roleId: handoffAdminRole.id,
      },
    ],
    restrictions: [],
  };
  const iamDriver = new NativeIAMDriver(
    { loadNativeIAMState: async () => iamState },
    { id: "iam-oauth-handoff-test" },
  );
  const auditSink = new InMemoryAuditSink();
  const secretDriver = createTestSecretDriver({ id: "secret-oauth-handoff" });
  const state = new InMemoryPlatformState({
    auditSink,
    iamIdentities: [adminAuth.seed.principal],
  });
  const oauthIssuer = await controlledOAuthIssuer(t);
  let controller!: OpenClawController;

  const app = createControllerApp({
    createController(installation) {
      controller = new OpenClawController(installation, {
        state,
        oauthIssuer: oauthIssuer.operations,
        recordOperations: false,
      });
      return controller;
    },
    iamDriver,
    computeDriver: createReadyComputeDriver("compute-oauth-handoff"),
    configurationDriver: createTestConfigurationDriver({ id: "config-oauth-handoff" }),
    secretDriver,
    resolveHarness: resolveApprovedDevelopmentHarness,
    auditSink,
    publicOrigin: origin,
    development: {
      enabled: true,
      installationId,
      browserOrigin: origin,
    },
    auth: adminAuth.auth,
  });
  const adminSession = await signInToControllerApp(app, adminAuth, { origin });

  const admin = async (method: string, url: string, payload?: unknown) => {
    const hasBody = payload !== undefined;
    const response = await app.fetch(
      new Request(`${origin}${url}`, {
        method,
        headers: {
          ...authenticatedHeaders(adminSession),
          ...(hasBody ? { "content-type": "application/json" } : {}),
        },
        ...(hasBody ? { body: JSON.stringify(payload) } : {}),
      }),
    );
    const body = response.status === 204 ? "" : await response.text();
    return {
      statusCode: response.status,
      headers: Object.fromEntries(response.headers.entries()),
      body,
      json() {
        return JSON.parse(body);
      },
    };
  };

  await admin("POST", "/installation/bootstrap", { name: "OAuth Handoff Test" });
  const { instanceId } = await installDeviceTokenService(
    controller,
    state,
    secretDriver,
    "token-service-handoff",
  );
  const nsRes = await admin("POST", "/namespaces", { name: "Handoff" });
  const namespaceId = nsRes.json().data.id as string;
  await controller.handleNamespaceLifecycle(adminAuth.seed.principal.id, namespaceId, "ready");

  const clientRes = await admin("POST", "/credential-clients", {
    kind: "oauth2",
    namespaceId,
    issuer: oauthIssuer.issuer,
    allowedTokenUrls: [oauthIssuer.tokenUrl],
    displayName: "Public client",
    clientId: "public-client-handoff",
    tokenEndpointAuthMethod: "none",
  });
  const oauthClientId = clientRes.json().data.id as string;

  const tplRes = await admin("POST", "/connection-templates", {
    namespaceId,
    displayName: "Handoff Template",
    mode: "manual",
    issuer: oauthIssuer.issuer,
    authorizationUrl: oauthIssuer.authorizationUrl,
    tokenUrl: oauthIssuer.tokenUrl,
    destinations: [{ host: "api.provider.example.test", port: 443, path: "/v1/**" }],
    scopes: ["read"],
  });
  const templateId = tplRes.json().data.id as string;
  const callbackPath = new URL(tplRes.json().data.current.redirectUri as string).pathname;

  // 1) Renewable grant (access_token + refresh_token) where initial bearer expires between Secret write and status read.
  let tokenResponse: Record<string, unknown> = {
    access_token: "short-lived-renewable-" + randomUUID(),
    refresh_token: "refresh-token-" + randomUUID(),
    token_type: "Bearer",
    expires_in: 5,
    scope: "read",
  };
  oauthIssuer.setTokenHandler(() => Response.json(tokenResponse));

  // Advance clock by 10s right after the Secret write commits the initial grant material.
  const originalCreate = secretDriver.create.bind(secretDriver);
  t.mock.method(
    secretDriver,
    "create",
    async (...args: Parameters<typeof originalCreate>) => {
      await originalCreate(...args);
      t.mock.timers.tick(10_000);
    },
  );

  const renewableAttempt = await admin("POST", `/namespaces/${namespaceId}/connections`, {
    connectionTemplateId: templateId,
    oauthClientId,
  });
  const renewableState = new URL(renewableAttempt.json().data.authorizationUrl).searchParams.get(
    "state",
  );
  assert.ok(renewableState);

  const renewableCallback = await admin(
    "GET",
    `${callbackPath}?state=${encodeURIComponent(renewableState)}&code=auth-code-renewable`,
  );
  assert.equal(renewableCallback.statusCode, 303);
  const renewableLocation = new URL(String(renewableCallback.headers.location), origin);
  assert.equal(renewableLocation.searchParams.get("connection"), "connected");
  const renewableSourceId = renewableLocation.searchParams.get("sourceId");
  assert.ok(renewableSourceId);

  // The account was enrolled and scheduled for worker renewal despite the initial bearer expiring during handoff.
  const renewableSource = (
    await admin("GET", `/namespaces/${namespaceId}/credential-sources/${renewableSourceId}`)
  ).json().data;
  assert.equal(renewableSource.state, "ready");
  assert.equal(renewableSource.status.refresh.state, "pending");
  assert.ok(renewableSource.status.refresh.nextRefreshAt);

  const due = await state.read((view) =>
    view.oauthCredentials.listDueOAuthSources(instanceId, 10),
  );
  assert.equal(due.length, 1);
  assert.equal(due[0]?.id, renewableSourceId);

  // 2) Schedule-less grant (access token only, no refresh token) whose bearer is already expired on handoff:
  // Must reject the callback because no schedule exists to renew it.
  tokenResponse = {
    access_token: "short-lived-scheduleless-" + randomUUID(),
    token_type: "Bearer",
    expires_in: 0,
    scope: "read",
  };
  const schedulelessAttempt = await admin("POST", `/namespaces/${namespaceId}/connections`, {
    connectionTemplateId: templateId,
    oauthClientId,
  });
  const schedulelessState = new URL(
    schedulelessAttempt.json().data.authorizationUrl,
  ).searchParams.get("state");
  assert.ok(schedulelessState);

  const schedulelessCallback = await admin(
    "GET",
    `${callbackPath}?state=${encodeURIComponent(schedulelessState)}&code=auth-code-scheduleless`,
  );
  assert.equal(schedulelessCallback.statusCode, 303);
  assert.match(String(schedulelessCallback.headers.location), /reason=invalid_access_token/);

  // No new credential source was created for the expired schedule-less grant.
  const finalSources = (await admin("GET", `/namespaces/${namespaceId}/credential-sources`)).json()
    .data;
  assert.equal(finalSources.length, 1);
  assert.equal(finalSources[0].id, renewableSourceId);
});
