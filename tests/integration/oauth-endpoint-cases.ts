import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import type { OAuthTransportOptions } from "../../apps/controller/src/connections/mcp-discovery.ts";
import { consentFixture, publicOrigin } from "../helpers/oauth-consent.ts";
import { controlledOAuthIssuer, oauthIssuerWithTransport } from "../helpers/oauth-issuer.ts";

function tokenResponse(refreshToken = randomUUID()) {
  return Response.json({
    access_token: randomUUID(),
    token_type: "Bearer",
    expires_in: 120,
    refresh_token: refreshToken,
    scope: "read",
  });
}

function manualSettings(issuer: Awaited<ReturnType<typeof controlledOAuthIssuer>>) {
  return {
    mode: "manual",
    issuer: issuer.issuer,
    authorizationUrl: issuer.authorizationUrl,
    tokenUrl: issuer.tokenUrl,
    destinations: [{ host: "api.example.org", path: "/api" }],
  };
}

export async function manualTokenUrls(t: TestContext) {
  const issuer = await controlledOAuthIssuer(t);
  const f = await consentFixture(t, issuer.operations);
  issuer.setTokenHandler(() => tokenResponse());
  const first = issuer.tokenUrl + "?team=a";
  const second = issuer.tokenUrl + "?team=b";
  const allowed = [first, second];
  const secret = randomUUID();
  const confidential = await f.register(issuer.issuer, allowed, secret);
  const publicClient = await f.register(issuer.issuer, [second]);
  const settings = manualSettings(issuer);
  const a = await f.save({ ...settings, displayName: "Team A", tokenUrl: first });
  const b = await f.save({ ...settings, displayName: "Team B", tokenUrl: second });
  const pending = await f.start(a, confidential.id);
  const edited = await f.inject("PATCH", "/connection-templates/" + a.id, {
    ...settings,
    tokenUrl: second,
    scopes: ["read"],
  });
  assert.equal(edited.statusCode, 200, edited.body);
  assert.equal(edited.json().data.current.redirectUri, b.current.redirectUri);

  const teamA = await f.connect(pending);
  const teamB = await f.connect(await f.start(b, confidential.id));
  const publicGrant = await f.connect(await f.start(b, publicClient.id));
  const basic = (value: string) =>
    "Basic " + Buffer.from(confidential.clientId + ":" + value).toString("base64");
  assert.deepEqual(
    issuer.requests.map(({ url, authorization, parameters }) => [
      url,
      authorization,
      parameters.get("redirect_uri"),
    ]),
    [
      [first, basic(secret), a.current.redirectUri],
      [second, basic(secret), b.current.redirectUri],
      [second, undefined, b.current.redirectUri],
    ],
  );

  issuer.requests.length = 0;
  const rotated = randomUUID();
  const rotation = await f.inject("POST", "/credential-clients/" + confidential.id + "/rotate", {
    kind: "oauth2",
    clientSecret: rotated,
  });
  assert.equal(rotation.statusCode, 200, rotation.body);
  assert.deepEqual(rotation.json().data.allowedTokenUrls, allowed);
  for (const [source, client] of [
    [teamA, confidential],
    [teamB, confidential],
    [publicGrant, publicClient],
  ] as const) {
    const result = await f.renew(source);
    assert.equal(result.statusCode, 200, result.body);
    const { consent } = result.json().data;
    assert.equal(consent.oauthClientId, client.id);
    assert.equal(consent.clientId, client.clientId);
  }
  // The public Client has no secret, but its Source still needs the registration for renewal.
  const inUse = await f.inject("DELETE", "/credential-clients/" + publicClient.id);
  assert.equal(inUse.statusCode, 409, inUse.body);
  assert.deepEqual(issuer.discoveryRequests, []);
  assert.deepEqual(
    issuer.requests.map(({ url, authorization }) => [url, authorization]),
    [
      [first, basic(rotated)],
      [second, basic(rotated)],
      [second, undefined],
    ],
  );

  // These are real HTTPS requests. Even a same-host redirect must not receive a grant.
  issuer.requests.length = 0;
  issuer.setTokenHandler(() => Response.redirect(issuer.tokenUrl + "/redirect-target", 307));
  assert.equal((await f.renew(teamA)).statusCode, 503);
  assert.deepEqual(
    issuer.requests.map((request) => request.url),
    [first],
  );

  issuer.requests.length = 0;
  issuer.setTokenHandler(() => tokenResponse());
  issuer.trustCertificate(false);
  assert.equal((await f.renew(teamB)).statusCode, 503);
  assert.equal(issuer.requests.length, 0);
  assert.equal((await f.refreshStatus(teamB)).recoveryAction, "retry");
  issuer.trustCertificate(true);
  assert.equal((await f.renew(teamB)).statusCode, 200);
  assert.deepEqual(
    issuer.requests.map((request) => request.url),
    [second],
  );
  await f.cleanup();
}

async function renewalFixture(t: TestContext, beforeLookup: (host: string) => Promise<void>) {
  const issuer = await controlledOAuthIssuer(t);
  const operations = oauthIssuerWithTransport({
    async resolveHost(host) {
      await beforeLookup(host);
      return [{ address: "127.0.0.1", family: 4 }];
    },
  });
  const f = await consentFixture(t, operations);
  const client = await f.register(issuer.issuer, [issuer.tokenUrl], randomUUID());
  const template = await f.save({ ...manualSettings(issuer), displayName: "Renewal recovery" });
  const original = randomUUID();
  issuer.setTokenHandler(() => tokenResponse(original));
  const source = await f.connect(await f.start(template, client.id));

  return { f, issuer, source, original };
}

export async function renewalRetry(t: TestContext) {
  const lookups: string[] = [];
  let offline = false;
  const { f, issuer, source, original } = await renewalFixture(t, async (host) => {
    lookups.push(host);
    if (offline) {
      throw new Error("DNS temporarily unavailable");
    }
  });

  // No POST could reach the issuer. Keep this grant and defer the next attempt.
  offline = true;
  assert.equal((await f.renew(source)).statusCode, 503);
  assert.equal(issuer.requests.length, 1);
  const retry = await f.refreshStatus(source);
  assert.equal(retry.recoveryAction, "retry");
  assert.equal(retry.failureCode, "client_unavailable");
  const next = await f.nextRefresh(source);
  assert.ok(next && next.getTime() > Date.now() && next.getTime() <= Date.now() + 60_000);

  // Bring the retry due without sleeping. The actual HTTPS exchange uses one pinned lookup.
  offline = false;
  lookups.length = 0;
  const rotated = randomUUID();
  issuer.setTokenHandler(() => tokenResponse(rotated));
  await f.runDue(source);
  assert.equal((await f.refreshStatus(source)).state, "ready");
  assert.deepEqual(lookups, [new URL(issuer.tokenUrl).hostname]);
  assert.equal(issuer.requests.length, 2);
  assert.equal(issuer.requests[1]!.parameters.get("refresh_token"), original);

  // Once a POST reached the issuer the rotated grant may be spent. Even a stale
  // maintenance wake or another explicit rotation must not present it again.
  issuer.setTokenHandler(() => "disconnect");
  assert.equal((await f.renew(source)).statusCode, 503);
  assert.equal(issuer.requests[2]!.parameters.get("refresh_token"), rotated);
  const lost = await f.refreshStatus(source);
  assert.equal(lost.failureCode, "refresh_outcome_unknown");
  assert.equal(lost.recoveryAction, "reauthorize");
  assert.equal(await f.nextRefresh(source), null);
  await f.runDue(source);
  assert.equal((await f.renew(source)).statusCode, 503);
  assert.equal(issuer.requests.length, 3);
  assert.equal(await f.nextRefresh(source), null);
  await f.cleanup();
}

export async function competingRenewals(t: TestContext) {
  const paused = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let pauseNextLookup = false;
  const { f, issuer, source, original } = await renewalFixture(t, async () => {
    if (pauseNextLookup) {
      pauseNextLookup = false;
      paused.resolve();
      await resume.promise;
    }
  });

  // Some HTTP clients transparently replay a 421 on a new connection. Neither
  // that retry nor the slower owner may spend this single-use grant again.
  issuer.setTokenHandler(() => new Response(null, { status: 421 }));
  pauseNextLookup = true;
  const slow = f.renew(source);
  await Promise.race([paused.promise, slow]);
  assert.equal(pauseNextLookup, false, "the first caller reached DNS");
  const winner = await f.renewOnReplica(source).finally(() => resume.resolve());
  assert.equal((await slow).statusCode, 503);
  assert.equal((await f.renew(source)).statusCode, 503);
  assert.equal(issuer.requests.length, 2, "one code exchange and one refresh POST");
  assert.equal(winner?.state, "failed", "the second API owner completed the exchange");
  assert.equal(issuer.requests[1]!.parameters.get("refresh_token"), original);
  await f.cleanup();
}

export async function manualCallbacks(t: TestContext) {
  const issuer = await controlledOAuthIssuer(t);
  issuer.setTokenHandler(() => tokenResponse());
  const f = await consentFixture(t, issuer.operations);
  const client = await f.register(issuer.issuer, [issuer.tokenUrl], randomUUID());
  const settings = manualSettings(issuer);
  const shared = await f.save({
    ...settings,
    displayName: "Manual callbacks",
    useSharedCallback: true,
  });
  assert.equal(shared.current.useSharedCallback, true);
  assert.equal(shared.current.redirectUri, publicOrigin + "/oauth/callback");
  const update = async (useSharedCallback: boolean) => {
    const result = await f.inject("PATCH", "/connection-templates/" + shared.id, {
      ...settings,
      scopes: ["read"],
      useSharedCallback,
    });
    assert.equal(result.statusCode, 200, result.body);
    return result.json().data;
  };
  function denial(callback: URL) {
    callback.searchParams.delete("code");
    callback.searchParams.set("error", "access_denied");
    return callback;
  }

  // Even a provider denial must identify the right issuer on the shared callback.
  const read = t.mock.method(f.secrets, "withValue");
  const mismatch = issuer.issuer + "/";
  for (const [iss, reason] of [
    [undefined, "issuer_required"],
    [mismatch, "issuer_mismatch"],
    [issuer.issuer, "consent_denied"],
  ] as const) {
    const result = await f.complete(denial(await f.start(shared, client.id)), iss);
    assert.equal(result.get("reason"), reason);
  }
  const wrongIssuer = await f.complete(await f.start(shared, client.id), mismatch);
  assert.equal(wrongIssuer.get("reason"), "issuer_mismatch");

  // Changing just the callback creates a version. Each pending login keeps its own rule.
  const missingIssuer = await f.start(shared, client.id);
  const wrongRoute = await f.start(shared, client.id);
  const distinct = await update(false);
  assert.equal(distinct.current.version, shared.current.version + 1);
  assert.equal(distinct.current.useSharedCallback, false);
  assert.match(distinct.current.redirectUri, /\/oauth\/callback\/[A-Za-z0-9_-]{22}$/);
  assert.equal((await f.complete(missingIssuer)).get("reason"), "issuer_required");
  wrongRoute.pathname = new URL(distinct.current.redirectUri).pathname;
  assert.equal((await f.complete(wrongRoute)).get("reason"), "callback_mismatch");
  const wrongDenial = await f.complete(denial(await f.start(distinct, client.id)), mismatch);
  assert.equal(wrongDenial.get("reason"), "issuer_mismatch");
  assert.equal(read.mock.calls.length, 0);
  assert.equal(issuer.requests.length, 0);
  read.mock.restore();

  const pendingDistinct = await f.start(distinct, client.id);
  await f.connect(await f.start(distinct, client.id), issuer.issuer);
  const restored = await update(true);
  assert.equal(restored.current.version, distinct.current.version + 1);
  assert.equal(restored.current.useSharedCallback, true);
  assert.equal(restored.current.redirectUri, shared.current.redirectUri);
  await f.connect(pendingDistinct);
  await f.connect(await f.start(restored, client.id), issuer.issuer);
  assert.deepEqual(
    issuer.requests.map((request) => request.parameters.get("redirect_uri")),
    [distinct.current.redirectUri, distinct.current.redirectUri, shared.current.redirectUri],
  );
  assert.deepEqual(issuer.discoveryRequests, []);
  await f.cleanup();
}

export async function mcpTokenUrls(t: TestContext) {
  const issuer = "https://issuer.example.org";
  const resource = "https://resource.example.org";
  const serverUrl = resource + "/mcp";
  const audience = serverUrl + "?tenant=acme";
  const tokenUrl = issuer + "/token?region=west";
  const metadata = {
    issuer,
    registration_endpoint: issuer + "/register",
    grant_types_supported: undefined as string[] | undefined,
    authorization_endpoint: issuer + "/authorize",
    token_endpoint: tokenUrl,
    token_endpoint_auth_methods_supported: ["client_secret_basic", "none"],
    response_types_supported: ["code"],
    authorization_response_iss_parameter_supported: true as boolean | string,
    code_challenge_methods_supported: ["S256"],
  };
  let offline = false;
  let privateAddress = false;
  let redirect = false;
  const discovery: string[] = [];
  const tokens: string[] = [];
  const registrations: unknown[] = [];
  const clientSecret = randomUUID();
  const clientId = randomUUID();
  let denied = true;
  const transport: OAuthTransportOptions = {
    resolveHost: async () => [{ address: privateAddress ? "127.0.0.1" : "1.1.1.1", family: 4 }],
    async fetchMetadata(value, request) {
      const url = String(value);
      if (url === serverUrl) {
        return new Response(null, {
          status: 401,
          headers: {
            "WWW-Authenticate":
              'Bearer resource_metadata="https://resource.example.org/metadata", scope="read"',
          },
        });
      }
      if (url === resource + "/metadata") {
        return Response.json({
          resource: audience,
          authorization_servers: [issuer + "/"],
          scopes_supported: ["read"],
        });
      }
      if (url === issuer + "/register" && request?.method === "POST") {
        const registration = JSON.parse(String(request.body));
        registrations.push(registration);
        if (denied) {
          return Response.json(
            { error: "invalid_client_metadata", error_description: clientSecret },
            { status: 400 },
          );
        }
        return Response.json(
          { ...registration, client_id: clientId, client_secret: clientSecret },
          { status: 201 },
        );
      }
      if (request?.method === "POST") {
        tokens.push(url);
        if (new Headers(request.headers).has("Authorization")) {
          assert.equal(
            new Headers(request.headers).get("Authorization"),
            "Basic " + Buffer.from(clientId + ":" + clientSecret).toString("base64"),
          );
        }
        // Exchange and refresh must retain the complete resource identifier.
        assert.equal(new URLSearchParams(String(request.body)).get("resource"), audience);
        assert.equal(request.redirect, "manual");
        return redirect ? Response.redirect(issuer + "/forbidden", 307) : tokenResponse();
      }
      discovery.push(url);
      return offline ? new Response(null, { status: 404 }) : Response.json(metadata);
    },
  };
  const f = await consentFixture(t, oauthIssuerWithTransport(transport), { transport });
  const config = { mode: "mcp_discovery", displayName: "Discovered", issuer, serverUrl };
  const publicClient = await f.register(issuer, [tokenUrl]);
  const refuseSave = async () => {
    const result = await f.inject("POST", "/connection-templates", { ...config, scopes: ["read"] });
    assert.ok(result.statusCode >= 400, result.body);
  };
  privateAddress = true;
  await refuseSave();
  privateAddress = false;
  offline = true;
  await refuseSave();
  offline = false;
  // The resource adds a root slash. The authorization server owns the issuer spelling.
  const preview = await f.inject("POST", "/connection-templates/discover", { serverUrl });
  assert.equal(preview.statusCode, 200, preview.body);
  const observed = preview.json().data;
  assert.equal(observed.issuer, issuer);
  assert.deepEqual(observed.issuers, [issuer]);
  const shared = await f.save({ ...config, issuer: observed.issuer });
  assert.equal(shared.current.issuer, issuer);
  assert.equal(shared.current.mcp.resource, audience);
  assert.equal(shared.current.useSharedCallback, true);
  assert.equal(shared.current.redirectUri, publicOrigin + "/oauth/callback");
  const registration = {
    kind: "oauth2",
    namespaceId: f.namespaceId,
    displayName: "Team client",
    tokenEndpointAuthMethod: "client_secret_basic",
    connectionTemplateId: shared.id,
    connectionTemplateVersion: shared.current.version,
  };
  // Neither widening the scope nor changing the reviewed registration endpoint can send a POST.
  const register = (changes: object = {}) =>
    f.inject("POST", "/credential-clients", { ...registration, ...changes });
  assert.equal((await register({ namespaceId: undefined })).statusCode, 409);
  assert.equal((await register({ connectionTemplateVersion: 2 })).statusCode, 409);
  metadata.registration_endpoint = issuer + "/other";
  assert.equal((await register()).statusCode, 400);
  metadata.registration_endpoint = issuer + "/register";
  metadata.grant_types_supported = ["authorization_code"];
  assert.equal((await register()).statusCode, 400);
  metadata.grant_types_supported = undefined;
  assert.deepEqual(registrations, []);
  const rejection = await register();
  assert.equal(rejection.statusCode, 400);
  assert.ok(!rejection.body.includes(clientSecret));
  denied = false;
  const registered = await register();
  assert.equal(registered.statusCode, 201, registered.body);
  assert.ok(!registered.body.includes(clientSecret));
  const confidential = registered.json().data;
  assert.equal(confidential.clientId, clientId);
  assert.deepEqual(confidential.allowedTokenUrls, [tokenUrl]);
  assert.equal(registrations.length, 2);
  assert.partialDeepStrictEqual(registrations[1], {
    redirect_uris: [shared.current.redirectUri],
    grant_types: ["authorization_code", "refresh_token"],
    token_endpoint_auth_method: "client_secret_basic",
    scope: "read",
  });
  const read = t.mock.method(f.secrets, "withValue");
  for (const [iss, reason] of [
    [undefined, "issuer_required"],
    [issuer + "/wrong", "issuer_mismatch"],
    [issuer + "/", "issuer_mismatch"],
  ]) {
    const result = await f.complete(await f.start(shared, confidential.id), iss);
    assert.equal(result.get("reason"), reason);
  }
  const refuse = async () => {
    const result = await f.complete(await f.start(shared, confidential.id), issuer);
    assert.equal(result.get("connection"), "failed");
  };
  offline = true;
  await refuse();
  offline = false;
  privateAddress = true;
  await refuse();
  privateAddress = false;
  // A saved issuer must still match fresh metadata exactly before code exchange.
  metadata.issuer = issuer + "/";
  await refuse();
  metadata.issuer = issuer;
  metadata.token_endpoint = issuer + "/other";
  await refuse();
  metadata.token_endpoint = tokenUrl;
  metadata.code_challenge_methods_supported = ["plain"];
  await refuse();
  metadata.code_challenge_methods_supported = ["S256"];
  metadata.authorization_response_iss_parameter_supported = false;
  await refuse();
  metadata.authorization_response_iss_parameter_supported = true;
  metadata.token_endpoint_auth_methods_supported = ["none"];
  await refuse();
  metadata.token_endpoint_auth_methods_supported.push("client_secret_basic");
  assert.equal(read.mock.calls.length, 0);
  read.mock.restore();
  assert.deepEqual(tokens, []);
  const secretGrant = await f.connect(await f.start(shared, confidential.id), issuer);
  // The SDK treats a malformed optional boolean as absent. Both checks must agree.
  metadata.authorization_response_iss_parameter_supported = "true";
  const derived = await f.save({ ...config, displayName: "Distinct callback" });
  assert.equal(derived.current.useSharedCallback, false);
  assert.match(derived.current.redirectUri, /\/oauth\/callback\/[A-Za-z0-9_-]{22}$/);
  // Another usable issuer cannot change the callback contract on an existing version.
  const other = "https://other.example.org";
  await f.register(other, [other + "/token"]);
  await f.save({
    mode: "manual",
    displayName: "Other issuer",
    issuer: other,
    authorizationUrl: other + "/authorize",
    tokenUrl: other + "/token",
    destinations: [{ host: "api.example.org", path: "/api" }],
  });
  const publicGrant = await f.connect(await f.start(derived, publicClient.id));

  metadata.token_endpoint = issuer + "/other";
  const changed = await f.save({ ...config, displayName: "Changed endpoint" });
  assert.deepEqual(await f.eligibleClients(changed.id), []);
  assert.deepEqual(tokens, [tokenUrl, tokenUrl]);
  const discoveries = discovery.length;
  async function expectRenewal(source: string, status: number, expectedRequests: string[]) {
    tokens.length = 0;
    const result = await f.renew(source);
    assert.equal(result.statusCode, status, result.body);
    assert.deepEqual(tokens, expectedRequests);
  }
  // Neither changed nor unavailable metadata moves a saved grant to the new endpoint.
  for (offline of [false, true]) {
    await expectRenewal(secretGrant, 200, [tokenUrl]);
    await expectRenewal(publicGrant, 200, [tokenUrl]);
  }
  privateAddress = true;
  await expectRenewal(publicGrant, 503, []);
  privateAddress = false;
  await expectRenewal(publicGrant, 200, [tokenUrl]);
  redirect = true;
  await expectRenewal(secretGrant, 503, [tokenUrl]);
  assert.equal(discovery.length, discoveries);
  await f.cleanup([confidential.id]);
}
