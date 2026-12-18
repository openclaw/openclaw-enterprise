import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import type { OAuthAccountRef } from "../../packages/contracts/src/index.ts";
import { OAuthAccountTokens } from "../../apps/controller/src/backends/token-service/oauth-connection.ts";
import {
  discoverMcpAuthorization,
  type OAuthTransportOptions,
} from "../../apps/controller/src/connections/mcp-discovery.ts";
import { installDeviceTokenService } from "./device-token-service.ts";
import type { oauthIssuerWithTransport } from "./oauth-issuer.ts";
import { createPostgresAgentApp } from "./postgres-agent-app.mjs";
import { createTestSecretDriver } from "./secret-driver.ts";

export const publicOrigin = "https://console.oce.localhost";

export async function consentFixture(
  t: TestContext,
  oauthIssuer: ReturnType<typeof oauthIssuerWithTransport>,
  options: {
    transport?: OAuthTransportOptions;
    notifyRenewed?: (ref: OAuthAccountRef, version: string) => Promise<void>;
  } = {},
) {
  const secrets = createTestSecretDriver({ id: "endpoint-pg-secret" });
  const context = await createPostgresAgentApp(t, {
    label: "endpoint",
    authSecret: "scope-grant-test-auth-secret-minimum-32-bytes",
    secretDriver: secrets,
    appOptions: {
      publicOrigin,
      discoverMcpAuthorization: (url: string, choice?: string) =>
        discoverMcpAuthorization(url, choice, undefined, options.transport),
    },
    controllerOptions: { oauthIssuer },
  });
  const { controller, state, principal, inject, pool } = context;
  const { owner, instanceId } = await installDeviceTokenService(
    controller,
    state,
    secrets,
    "endpoint-tokens",
    options.notifyRenewed,
  );
  async function post(path: string, body: object) {
    const reply = await inject("POST", path, body);
    assert.equal(reply.statusCode, 201, reply.body);
    return reply.json().data;
  }
  const namespaceId: string = (await post("/namespaces", { name: "Endpoints " + randomUUID() })).id;
  await controller.handleNamespaceLifecycle(principal.id, namespaceId, "ready");
  const base = "/namespaces/" + namespaceId;
  const connections = base + "/connections";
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
  async function save({ displayName, destinations, ...metadata }: Record<string, unknown>) {
    const template = await post("/connection-templates", {
      displayName,
      destinations,
      namespaceId,
      mode: "oauth",
      oauthMetadata: { ...metadata, scopes: ["read"] },
    });
    templates.push(template.id);
    return template;
  }
  async function eligibleClients(templateId: string) {
    const result = await inject(
      "GET",
      connections + "/oauth-clients?connectionTemplateId=" + templateId,
    );
    assert.equal(result.statusCode, 200, result.body);
    return result.json().data;
  }
  async function start(
    template: { id: string; current: { oauthMetadata: { redirectUri: string; setup: string } } },
    oauthClientId: string,
  ) {
    const result = await post(connections, {
      connectionTemplateId: template.id,
      oauthClientId,
      ...(template.current.oauthMetadata.setup === "mcp_discovery" && { selectedScopes: ["read"] }),
    });
    const params = new URL(result.authorizationUrl).searchParams;
    assert.equal(params.get("redirect_uri"), template.current.oauthMetadata.redirectUri);
    assert.equal(params.get("code_challenge_method"), "S256");
    const callback = new URL(template.current.oauthMetadata.redirectUri);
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
  async function refreshStatus(source: string) {
    const reply = await inject("GET", sources + "/" + source);
    assert.equal(reply.statusCode, 200, reply.body);
    return reply.json().data.status.refresh;
  }
  async function nextRefresh(source: string): Promise<Date | null> {
    const result = await pool.query(
      "SELECT next_refresh_at FROM occ.connection_token_custody WHERE namespace_id=$1 AND credential_source_id=$2",
      [namespaceId, source],
    );
    return result.rows[0].next_refresh_at;
  }
  async function runDue(source: string) {
    await state.transact(({ oauthCredentials }) =>
      oauthCredentials.recordTokenSchedule(namespaceId, source, "due"),
    );
    await owner.maintainOAuthSources(10);
  }
  async function renewOnReplica(source: string) {
    // Share durable state and custody, but not the first API process's in-flight promises.
    const replica = new OAuthAccountTokens(
      state,
      secrets,
      controller.resolveConnectionClient.bind(controller),
    );
    const custody = await state.read(({ oauthCredentials }) =>
      oauthCredentials.findTokenCustody(namespaceId, source),
    );
    assert.ok(custody);
    return replica.refresh({ ...custody, kind: "oauth_refresh_token" }, t.signal);
  }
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
  return {
    context,
    owner,
    instanceId,
    inject,
    secrets,
    namespaceId,
    connections,
    sources,
    eligibleClients,
    register,
    save,
    start,
    complete,
    connect,
    renew,
    refreshStatus,
    nextRefresh,
    runDue,
    renewOnReplica,
    cleanup,
  };
}
