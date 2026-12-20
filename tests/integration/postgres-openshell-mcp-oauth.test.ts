import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";

import {
  openShellProviderName,
  openShellSourceCredentialEnvironment,
} from "../../apps/controller/src/backends/openshell/backend.ts";
import { GrpcOpenShellGatewayClient } from "../../apps/controller/src/backends/openshell/gateway-client.ts";
import {
  discoverMcpAuthorization,
  type OAuthTransportOptions,
} from "../../apps/controller/src/connections/mcp-discovery.ts";
import { OCCPluginDriver } from "../../apps/controller/src/drivers/plugin/index.ts";
import { managedMcpInstalls } from "../../apps/controller/src/drivers/plugin/managed-catalog.ts";
import { oauthIssuerWithTransport } from "../helpers/oauth-issuer.ts";
import {
  connectPostgresOpenShellTokenService,
  createPostgresOpenShellTokenService,
} from "../helpers/postgres-openshell-token-service.ts";

const publicOrigin = "https://console.example.test";
const tokenUrl = "https://issuer.example.test/token";
const scope = "channels:read";

// Simulate Slack's issuer and MCP server. OCC performs discovery, checks
// consent and drives the MCP session against these controlled responses.
function peers(server: string, issuer: string, resource: string) {
  const metadata = resource + "/.well-known/oauth-protected-resource";
  const secret = randomUUID();
  const requests: string[] = [];
  let authorization: URLSearchParams;
  let token: string;
  const fetch: NonNullable<OAuthTransportOptions["fetchMetadata"]> = async (url, init) => {
    if (String(url) === metadata) {
      return Response.json({
        resource,
        authorization_servers: [issuer],
        scopes_supported: [scope],
      });
    }
    if (String(url) === issuer + "/.well-known/oauth-authorization-server") {
      return Response.json({
        issuer,
        authorization_endpoint: issuer + "/authorize",
        token_endpoint: tokenUrl,
        response_types_supported: ["code"],
        scopes_supported: [scope],
        token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
      });
    }
    if (String(url) === tokenUrl) {
      const form = new URLSearchParams(String(init?.body));
      assert.equal(form.get("resource"), resource);
      assert.equal(form.get("client_id"), authorization.get("client_id"));
      assert.ok(
        form.get("client_secret") ===
          (authorization.get("client_id") === "private" ? secret : null),
      );
      const challenge = createHash("sha256").update(form.get("code_verifier")!).digest("base64url");
      assert.equal(challenge, authorization.get("code_challenge"));
      token = randomUUID();
      return Response.json({
        access_token: token,
        refresh_token: randomUUID(),
        token_type: "Bearer",
        expires_in: 3600,
        scope,
      });
    }
    assert.equal(String(url), server);
    const bearer = new Headers(init?.headers).get("authorization");
    if (!bearer) {
      return new Response(null, {
        status: 401,
        headers: { "WWW-Authenticate": `Bearer resource_metadata="${metadata}", scope="${scope}"` },
      });
    }
    assert.ok(bearer === "Bearer " + token);
    if (init?.method !== "POST") {
      requests.push(init?.method ?? "GET");
      return new Response(null, { status: 405 });
    }
    const { id, method } = JSON.parse(String(init.body));
    requests.push(method);
    if (method === "notifications/initialized") {
      return new Response(null, { status: 202 });
    }
    assert.ok(method === "initialize" || method === "tools/list");
    const result =
      method === "initialize"
        ? {
            protocolVersion: "2025-11-25",
            capabilities: { tools: {} },
            serverInfo: { name: "test", version: "1" },
          }
        : { tools: [{ name: "slack_search_public", inputSchema: { type: "object" } }] };
    return Response.json({ jsonrpc: "2.0", id, result });
  };
  const resolveHost = async () => [{ address: "1.1.1.1", family: 4 }];
  const transport = { resolveHost, fetchMetadata: fetch };
  return {
    secret,
    requests,
    callback(url: string, clientId: string) {
      authorization = new URL(url).searchParams;
      assert.equal(authorization.get("client_id"), clientId);
      assert.equal(authorization.get("resource"), resource);
      const callback = new URL(authorization.get("redirect_uri")!);
      callback.search = new URLSearchParams({
        code: randomUUID(),
        state: authorization.get("state")!,
        iss: issuer,
      }).toString();
      return callback.pathname + callback.search;
    },
    options: {
      publicOrigin,
      oauthIssuer: oauthIssuerWithTransport(transport),
      mcp: {
        discoverMcpAuthorization: (url: string, choice?: string, signal?: AbortSignal) =>
          discoverMcpAuthorization(url, choice, signal, transport),
        managedMcpDiscoveryTransport: { resolveHost, fetch },
      },
    },
  };
}

test(
  "OpenShell enrolls public and confidential MCP accounts and limits authenticated tool discovery to operator reads",
  {
    skip:
      process.env.OCC_TEST_OPENSHELL_TOKEN_SERVICE_RENEWABLE === "1"
        ? false
        : "requires disposable PostgreSQL and a loopback OpenShell Gateway",
    timeout: 90_000,
  },
  async (t) => {
    const slack = managedMcpInstalls.find(({ id }) => id === "occ-plugin:slack@1.0.1")!;
    const {
      issuer,
      mcp: { resource },
    } = slack.credentials[slack.slotId]!;
    const peer = peers(slack.url, issuer, resource);
    const operator = await createPostgresOpenShellTokenService(t, {
      ...peer.options,
      operatorTls: true,
    });
    const { inject, namespaceId, workspace, client } = operator;
    const management = await connectPostgresOpenShellTokenService(t, peer.options);
    t.after(() => management.backend.client.close());
    management.occSecretStorage.addNamespace(namespaceId);
    for (const current of [operator, management]) {
      current.controller.selectDriver("compute", current.computeId);
      current.controller.installPluginDrivers([new OCCPluginDriver()]);
    }
    const base = "/namespaces/" + namespaceId;
    const template = await inject("POST", "/connection-templates", {
      namespaceId,
      displayName: "MCP",
      mode: "oauth",
      oauthMetadata: {
        grantType: "authorization_code",
        setup: "mcp_discovery",
        serverUrl: slack.url,
        issuer,
        scopes: [scope],
      },
    });
    assert.equal(template.statusCode, 201, template.body);
    const connectionTemplateId = template.json().data.id;
    const register = async (clientId: string, allowed: string) => {
      const registered = await inject("POST", "/credential-clients", {
        kind: "oauth2",
        issuer,
        displayName: clientId,
        clientId,
        allowedTokenUrls: [allowed],
        ...(clientId === "private"
          ? {
              namespaceId,
              tokenEndpointAuthMethod: "client_secret_post",
              clientSecret: peer.secret,
            }
          : { tokenEndpointAuthMethod: "none" }),
      });
      assert.equal(registered.statusCode, 201, registered.body);
      return registered.json().data.id as string;
    };
    const start = (oauthClientId: string) =>
      inject("POST", base + "/connections", {
        connectionTemplateId,
        oauthClientId,
        selectedScopes: [scope],
      });
    const wrong = await register("wrong", tokenUrl + "/other");
    assert.equal((await start(wrong)).statusCode, 409);
    assert.equal((await inject("DELETE", "/credential-clients/" + wrong)).statusCode, 204);

    // The Gateway omits renewal inputs from status. Observe the accepted public
    // parameters on the real call without replacing it or forcing a network refresh.
    assert.ok(client instanceof GrpcOpenShellGatewayClient);
    const configure = t.mock.method(client, "configureProviderRefresh");
    const clients = {
      public: await register("public", tokenUrl),
      private: await register("private", tokenUrl),
    };
    for (const [clientId, id] of Object.entries(clients)) {
      const started = await start(id);
      assert.equal(started.statusCode, 201, started.body);
      const callback = await inject(
        "GET",
        peer.callback(started.json().data.authorizationUrl, clientId),
      );
      assert.equal(callback.statusCode, 303);
      const result = new URL(String(callback.headers.location), publicOrigin);
      assert.equal(result.searchParams.get("connection"), "connected", result.search);
      const sourceId = result.searchParams.get("sourceId");
      assert.ok(sourceId);
      const provider = openShellProviderName(sourceId);
      const method = clientId === "private" ? "client_secret_post" : "none";
      const request = configure.mock.calls.at(-1)!.arguments[0];
      assert.equal(request.provider, provider);
      assert.deepEqual(request.inputs.parameters, {
        client_id: clientId,
        token_endpoint_auth_method: method,
        resource,
      });
      const profile = await client.getProviderProfile(workspace, provider, t.signal);
      assert.partialDeepStrictEqual(profile?.definition, {
        credentials: [{ refresh: { token_url: tokenUrl } }],
      });
      const status = await client.getProviderRefreshStatus(
        workspace,
        provider,
        openShellSourceCredentialEnvironment(sourceId),
        t.signal,
      );
      assert.ok(status);
      assert.equal(!!status.workspaceSecretNames.client_secret, clientId === "private");

      // The same authorized user needs operator access to read the Provider for tools/list.
      const path = base + "/agents/plugins/details";
      const input = {
        harnessId: "openclaw",
        pluginId: slack.id,
        managedConnection: { slot: slack.slotId, sourceId },
      };
      peer.requests.length = 0;
      assert.equal((await management.inject("POST", path, input)).statusCode, 503);
      assert.equal(peer.requests.length, 0);
      const tools = await inject("POST", path, input);
      assert.equal(tools.statusCode, 200, tools.body);
      assert.ok(peer.requests.includes("tools/list"));
      assert.equal(tools.json().data.tools[0].name, "slack_search_public");
      assert.equal(
        (await inject("DELETE", base + "/credential-sources/" + sourceId)).statusCode,
        204,
      );
      assert.equal((await inject("DELETE", "/credential-clients/" + id)).statusCode, 204);
    }
    assert.deepEqual(await operator.controller.cleanupCredentialClients(), []);
    assert.equal(
      (await inject("DELETE", "/connection-templates/" + connectionTemplateId)).statusCode,
      204,
    );
  },
);
