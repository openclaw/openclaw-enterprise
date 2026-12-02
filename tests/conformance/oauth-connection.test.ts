import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import test from "node:test";

import type {
  OAuthConnectionClient,
  OAuthConnectionGrant,
  OAuthConnectionRegistration,
} from "../../packages/contracts/src/index.ts";
import {
  startBrowserAuthorization,
  exchangeAuthorizationCode,
} from "../../packages/occ/src/browser-authorization.ts";
import { OAuthGrantStore } from "../../apps/controller/src/backends/token-service/oauth-connection.ts";
import { refreshPinnedOAuthGrant } from "../../packages/occ/src/index.ts";
import { listen } from "../helpers/listen.ts";
import { createTestSecretDriver } from "../helpers/secret-driver.ts";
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

async function oauthCustody(grant: OAuthConnectionGrant, signal: AbortSignal) {
  const driver = createTestSecretDriver();
  const store = driver.privateSecrets;
  const service = new OAuthGrantStore(store, refreshPinnedOAuthGrant);
  const worker = new OAuthGrantStore(store, refreshPinnedOAuthGrant);
  const { custody, schedule } = await service.create(
    {
      sourceId: "source",
      secret: {
        installationId: "ins_test",
        id: JSON.stringify(["token_service", "instance", "credential_source", "ns_test", "source"]),
      },
    },
    grant,
    signal,
  );
  return { driver, custody, schedule, service, worker };
}

test("OAuth renewal starts ten minutes before expiry, or halfway through a shorter lifetime", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-01-01T00:00:00Z") });
  for (const [lifetimeMs, leadMs] of [
    [3_600_000, 600_000],
    [90_000, 45_000],
  ] as const) {
    const expiresAt = new Date(Date.now() + lifetimeMs).toISOString();
    const { schedule } = await oauthCustody(
      {
        accessToken: randomUUID(),
        refreshToken: randomUUID(),
        expiresAt,
        requestedScopes: ["read"],
        grantedScopes: ["read"],
      },
      t.signal,
    );
    assert.equal(Date.parse(schedule.nextRefreshAt), Date.parse(expiresAt) - leadMs);
  }
});

test("the Token Service keeps the first access token in custody and serializes rotation", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-01-01T00:00:00Z") });
  const requests: URLSearchParams[] = [];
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
  const server = createServer(async (req, res) => {
    const body: Buffer[] = [];
    const chunks: AsyncIterable<unknown> = req;
    for await (const chunk of chunks) {
      assert.ok(Buffer.isBuffer(chunk), "Expected raw issuer request bytes");
      body.push(chunk);
    }
    const parameters = new URLSearchParams(Buffer.concat(body).toString());
    assert.equal(parameters.get("resource"), "https://mcp.example.test/mcp");
    const expected = Buffer.from(
      requests.length === 0
        ? "test%3Aclient:test+%3A%2B" + nonce
        : "test%3Aclient:" + rotatedClientSecret,
    ).toString("base64");
    assert.ok(
      req.headers.authorization === "Basic " + expected,
      "OAuth Basic encodes both client credentials",
    );
    assert.equal(parameters.has("client_secret"), false);
    requests.push(parameters);
    if (requests.length === 2) {
      renewalSent.resolve();
      await respond.promise;
    }
    const result = issuerResponses[requests.length - 1];
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ...result, token_type: "Bearer", expires_in: 120 }));
  });
  const port = await listen(t, server);
  const issuer = "http://127.0.0.1:" + port;
  const request: Parameters<typeof exchangeAuthorizationCode>[0] = {
    issuer,
    tokenEndpointAuthMethod: "client_secret_basic",
    clientId: "test:client",
    scopes: ["read", "write"],
    resource: "https://mcp.example.test/mcp",
    tokenUrl: issuer + "/token",
    redirectUri: "https://oce.example.test/callback",
    authorizationUrl: issuer + "/auth",
    authorizationParameters: {},
  };
  const grant = await exchangeAuthorizationCode(
    request,
    "test-verifier",
    "test-code",
    clientSecret,
    t.signal,
  );
  const { driver, custody, schedule, service, worker } = await oauthCustody(grant, t.signal);
  const resolveClient = async (): Promise<OAuthConnectionClient> => ({
    registration: request,
    readSecret: async () => rotatedClientSecret,
  });
  const stored = await driver.privateSecrets.withValue(custody.secret, async (value) => value);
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
  const compareAndSwap = driver.privateSecrets.compareAndSwap.bind(driver.privateSecrets);
  t.mock.method(
    driver.privateSecrets,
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
  const renewalRequest = requests[1];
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
  const refusedRequest = requests[2];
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
    driver.privateSecrets.withValue(custody.secret, async () => true),
    {
      message: /Secret does not exist\./u,
    },
  );
});

function connectionGrant(issuer: string): OAuthConnectionRegistration & OAuthConnectionGrant {
  return {
    issuer,
    tokenUrl: issuer + "/token",
    clientId: "test-client",
    requestedScopes: ["read", "write"],
    tokenEndpointAuthMethod: "none",
    refreshToken: randomUUID(),
    accessToken: randomUUID(),
    grantedScopes: ["read"],
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  };
}

registerOAuthRenewalRefusalCases({ oauthCustody, connectionGrant });

test("disconnect fences an in-flight OAuth refresh response", async (t) => {
  const received = Promise.withResolvers<void>();
  const respond = Promise.withResolvers<void>();
  t.after(() => respond.resolve());
  const server = createServer(async (_req, res) => {
    received.resolve();
    await respond.promise;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        access_token: randomUUID(),
        refresh_token: randomUUID(),
        token_type: "Bearer",
        expires_in: 120,
      }),
    );
  });
  const port = await listen(t, server);
  const issuer = "http://127.0.0.1:" + port;
  const grant = connectionGrant(issuer);
  const { driver, custody, service, worker } = await oauthCustody(grant, t.signal);
  const resolveClient = async (): Promise<OAuthConnectionClient> => ({ registration: grant });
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
    driver.privateSecrets.withValue(custody.secret, async () => true),
    {
      message: /Secret does not exist\./u,
    },
  );
});
