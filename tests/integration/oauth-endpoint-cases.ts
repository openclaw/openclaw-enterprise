import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import {
  discoverMcpAuthorization,
  type OAuthTransportOptions,
} from "../../apps/controller/src/connections/mcp-discovery.ts";
import { installDeviceTokenService } from "../helpers/device-token-service.ts";
import { controlledOAuthIssuer, oauthIssuerWithTransport } from "../helpers/oauth-issuer.ts";
import { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { createTestSecretDriver } from "../helpers/secret-driver.ts";

const publicOrigin = "https://console.oce.localhost";

function tokenResponse() {
  return Response.json({
    access_token: randomUUID(),
    token_type: "Bearer",
    expires_in: 120,
    refresh_token: randomUUID(),
    scope: "read",
  });
}

async function consentFixture(
  t: TestContext,
  oauthIssuer: ReturnType<typeof oauthIssuerWithTransport>,
  transport?: OAuthTransportOptions,
) {
  const secrets = createTestSecretDriver({ id: "endpoint-pg-secret" });
  const { controller, state, principal, inject } = await createPostgresAgentApp(t, {
    label: "endpoint",
    authSecret: "scope-grant-test-auth-secret-minimum-32-bytes",
    secretDriver: secrets,
    appOptions: {
      publicOrigin,
      discoverMcpAuthorization: (url: string, choice?: string) =>
        discoverMcpAuthorization(url, choice, undefined, transport),
    },
    controllerOptions: { oauthIssuer },
  });
  await installDeviceTokenService(controller, state, secrets, "endpoint-tokens", async () => {});
  async function post(path: string, body: object) {
    const reply = await inject("POST", path, body);
    assert.equal(reply.statusCode, 201, reply.body);
    return reply.json().data;
  }
  const namespaceId: string = (await post("/namespaces", { name: "Endpoints " + randomUUID() })).id;
  await controller.handleNamespaceLifecycle(principal.id, namespaceId, "ready");
  const base = "/namespaces/" + namespaceId;
  const sources = base + "/credential-sources";
  const clients: string[] = [];
  const templates: string[] = [];
  const grants: string[] = [];
  async function register(issuer: string, allowedTokenUrls: string[], clientSecret?: string) {
    const result = await post("/credential-clients", {
      kind: "oauth2",
      namespaceId,
      issuer,
      allowedTokenUrls,
      clientId: randomUUID(),
      displayName: "Endpoint client",
      tokenEndpointAuthMethod: clientSecret ? "client_secret_basic" : "none",
      clientSecret,
    });
    clients.push(result.id);
    return result;
  }
  async function save(input: object) {
    const template = await post("/connection-templates", {
      ...input,
      namespaceId,
      scopes: ["read"],
    });
    templates.push(template.id);
    return template;
  }
  async function start(
    template: { id: string; current: { redirectUri: string; mode: string } },
    oauthClientId: string,
  ) {
    const result = await post(base + "/connections", {
      connectionTemplateId: template.id,
      oauthClientId,
      ...(template.current.mode === "mcp_discovery" && { selectedScopes: ["read"] }),
    });
    const params = new URL(result.authorizationUrl).searchParams;
    assert.equal(params.get("redirect_uri"), template.current.redirectUri);
    assert.equal(params.get("code_challenge_method"), "S256");
    const callback = new URL(template.current.redirectUri);
    callback.searchParams.set("state", params.get("state")!);
    callback.searchParams.set("code", randomUUID());
    return callback;
  }
  async function complete(callback: URL, iss?: string) {
    if (iss !== undefined) {
      callback.searchParams.set("iss", iss);
    }
    const result = await inject("GET", callback.pathname + callback.search);
    assert.equal(result.statusCode, 303, result.body);
    return new URL(String(result.headers.location), publicOrigin).searchParams;
  }
  async function connect(callback: URL, iss?: string) {
    const result = await complete(callback, iss);
    assert.equal(result.get("connection"), "connected", result.toString());
    const source = result.get("sourceId");
    assert.ok(source);
    grants.push(source);
    return source;
  }
  const renew = (source: string) => inject("POST", sources + "/" + source + "/rotate");
  async function cleanup() {
    for (const path of [
      ...grants.map((id) => sources + "/" + id),
      ...templates.map((id) => "/connection-templates/" + id),
      ...clients.map((id) => "/credential-clients/" + id),
    ]) {
      const result = await inject("DELETE", path);
      assert.equal(result.statusCode, 204, result.body);
    }
    await controller.cleanupCredentialClients();
  }
  return { inject, secrets, base, register, save, start, complete, connect, renew, cleanup };
}

export async function manualTokenUrls(t: TestContext) {
  const issuer = await controlledOAuthIssuer(t);
  const f = await consentFixture(t, issuer.operations);
  issuer.setTokenHandler(tokenResponse);
  const first = issuer.tokenUrl + "?team=a";
  const second = issuer.tokenUrl + "?team=b";
  const allowed = [first, second];
  const secret = randomUUID();
  const confidential = await f.register(issuer.issuer, allowed, secret);
  const publicClient = await f.register(issuer.issuer, [second]);
  const settings = {
    mode: "manual",
    issuer: issuer.issuer,
    authorizationUrl: issuer.authorizationUrl,
    destinations: [{ host: "api.example.org", path: "/api" }],
  };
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

  const grants = [
    await f.connect(pending),
    await f.connect(await f.start(b, confidential.id)),
    await f.connect(await f.start(b, publicClient.id)),
  ];
  const rotated = randomUUID();
  const rotation = await f.inject("POST", "/credential-clients/" + confidential.id + "/rotate", {
    kind: "oauth2",
    clientSecret: rotated,
  });
  assert.equal(rotation.statusCode, 200, rotation.body);
  assert.deepEqual(rotation.json().data.allowedTokenUrls, allowed);
  for (const source of grants) {
    const result = await f.renew(source);
    assert.equal(result.statusCode, 200, result.body);
  }
  const basic = (value: string) =>
    "Basic " + Buffer.from(confidential.clientId + ":" + value).toString("base64");
  assert.deepEqual(issuer.discoveryRequests, []);
  assert.deepEqual(
    issuer.requests.map((request) => request.url),
    [first, second, second, first, second, second],
  );
  assert.deepEqual(
    issuer.requests.map((request) => request.authorization),
    [basic(secret), basic(secret), undefined, basic(rotated), basic(rotated), undefined],
  );
  assert.deepEqual(
    issuer.requests.slice(0, 3).map((request) => request.parameters.get("redirect_uri")),
    [a.current.redirectUri, b.current.redirectUri, b.current.redirectUri],
  );
  // These are real HTTPS requests. Even a same-host redirect must not receive a grant.
  issuer.setTokenHandler(() => Response.redirect(issuer.tokenUrl + "/redirect-target", 307));
  assert.equal((await f.renew(grants[0]!)).statusCode, 503);
  assert.deepEqual(
    issuer.requests.slice(6).map((request) => request.url),
    [first],
  );
  issuer.distrustCertificate();
  assert.equal((await f.renew(grants[1]!)).statusCode, 503);
  assert.equal(issuer.requests.length, 7);
  await f.cleanup();
}

export async function manualCallbacks(t: TestContext) {
  const issuer = await controlledOAuthIssuer(t);
  issuer.setTokenHandler(tokenResponse);
  const f = await consentFixture(t, issuer.operations);
  const client = await f.register(issuer.issuer, [issuer.tokenUrl], randomUUID());
  const settings = {
    mode: "manual",
    issuer: issuer.issuer,
    authorizationUrl: issuer.authorizationUrl,
    tokenUrl: issuer.tokenUrl,
    destinations: [{ host: "api.example.org", path: "/api" }],
  };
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
  const read = t.mock.method(f.secrets.privateSecrets, "withValue");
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
  const tokenUrl = issuer + "/token";
  const metadata = {
    issuer,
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
          resource,
          authorization_servers: [issuer],
          scopes_supported: ["read"],
        });
      }
      if (request?.method === "POST") {
        tokens.push(url);
        assert.equal(request.redirect, "manual");
        return redirect ? Response.redirect(issuer + "/forbidden", 307) : tokenResponse();
      }
      discovery.push(url);
      return offline ? new Response(null, { status: 404 }) : Response.json(metadata);
    },
  };
  const f = await consentFixture(t, oauthIssuerWithTransport(transport), transport);
  const config = { mode: "mcp_discovery", displayName: "Discovered", issuer, serverUrl };
  const confidential = await f.register(issuer, [tokenUrl], randomUUID());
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
  const shared = await f.save(config);
  assert.equal(shared.current.useSharedCallback, true);
  assert.equal(shared.current.redirectUri, publicOrigin + "/oauth/callback");
  const read = t.mock.method(f.secrets.privateSecrets, "withValue");
  for (const [iss, reason] of [
    [undefined, "issuer_required"],
    [issuer + "/wrong", "issuer_mismatch"],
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
  const eligible = await f.inject(
    "GET",
    f.base + "/connections/oauth-clients?connectionTemplateId=" + changed.id,
  );
  assert.deepEqual(eligible.json().data, []);
  const discoveries = discovery.length;
  for (offline of [false, true]) {
    for (const grant of [secretGrant, publicGrant]) {
      const result = await f.renew(grant);
      assert.equal(result.statusCode, 200, result.body);
    }
  }
  assert.deepEqual(tokens, Array(6).fill(tokenUrl));
  privateAddress = true;
  assert.equal((await f.renew(publicGrant)).statusCode, 503);
  assert.equal(tokens.length, 6);
  privateAddress = false;
  redirect = true;
  assert.equal((await f.renew(secretGrant)).statusCode, 503);
  assert.deepEqual(tokens, Array(7).fill(tokenUrl));
  assert.equal(discovery.length, discoveries);
  await f.cleanup();
}
