import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import googleExample from "../../apps/controller/plugins/oce-google-workspace/ai.openclaw.oce/connection-templates/google-workspace.json" with { type: "json" };

import { createPostgresAuthAccountProvisioner } from "../../apps/controller/src/auth/index.ts";
import type { ControllerAppOptions } from "../../apps/controller/src/index.ts";
import { authenticatedHeaders, signInToControllerApp } from "../helpers/auth-session.ts";
import { installationRoles } from "../helpers/postgres-sign-in-installation.ts";
import { createOpenShellBackend } from "../../apps/controller/src/backends/openshell/backend.ts";
import { RenewableAccessTokens } from "../../apps/controller/src/backends/token-service/oauth-connection.ts";
import { discoverMcpAuthorization } from "../../apps/controller/src/connections/mcp-discovery.ts";
import {
  credentialSourceDeliveryBinding,
  installationControllerOptions,
} from "../../apps/controller/src/composition/installation-config.ts";
import { installSelectedSandboxDrivers } from "../../apps/controller/src/composition/sandbox-drivers.ts";
import { readGoogleIdentity } from "../../apps/controller/src/composition/token-service.ts";
import type {
  AgentPluginCredentialSlot,
  ConnectionTemplate,
  DeploymentRequestPolicy,
} from "../../packages/contracts/src/index.ts";
import {
  OpenClawController,
  pluginNetworkAuthorityRetained,
  type UpdateAgentInput,
} from "../../packages/occ/src/index.ts";
import { unconfiguredGateway } from "../helpers/openshell-gateway-client.ts";
import { loadInstallationFile } from "../helpers/installation-file.ts";
import { buildSandboxInstallation } from "./sandbox-driver-installation-fixture.ts";
import { OCCPluginDriver } from "../../apps/controller/src/drivers/plugin/index.ts";
import { OPEN_SHELL_CODEX_BINARIES } from "../../apps/controller/src/drivers/sandbox/openshell/codex-artifacts.ts";
import { compileOpenShellCredentialPolicy } from "../../apps/controller/src/drivers/sandbox/openshell/credential-policy.ts";
import {
  bundledReleases,
  managedMcpInstalls,
} from "../../apps/controller/src/drivers/plugin/managed-catalog.ts";
import { OCCTokenServiceDriver } from "../../apps/controller/src/drivers/token-service/occ/driver.ts";
import { useInstallationSecretDriver } from "../helpers/kubernetes-secret-core.ts";
import { googleWorkloadIdentity } from "../helpers/google-workload-identity.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";
import { waitFor, waitUntil } from "../helpers/wait-for.ts";
import { deferred } from "../helpers/deferred.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import { importedPluginPackage } from "../helpers/imported-plugin-package.mjs";
import { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { requiresPostgres } from "../helpers/postgres-database.mjs";
import {
  sharedRsaKeyPair,
  sharedRsaPrivateKeyPem,
} from "../fixtures/repository-credentials/shared-keys.ts";
import {
  loopbackOAuthIssuer,
  oauthIssuerWithTransport,
  verifiedJwtClaims,
} from "../helpers/oauth-issuer.ts";

test(
  "saved Agent catalog discovery releases the database connection while reading Configuration",
  requiresPostgres,
  async (t) => {
    const { controller, inject, pool, principal, state } = await createPostgresAgentApp(t, {
      label: "plugin-discovery",
      authSecret: "plugin-discovery-postgres-auth-secret-minimum-32",
      poolOptions: { max: 1 },
    });
    controller.installPluginDrivers([new OCCPluginDriver()]);
    const namespace = await inject("POST", "/namespaces", { name: `Plugins ${randomUUID()}` });
    assert.equal(namespace.statusCode, 201, namespace.body);
    const namespaceId = namespace.json().data.id;
    const path = `/namespaces/${namespaceId}`;
    await controller.handleNamespaceLifecycle(principal.id, namespaceId, "ready");
    const config = await inject("POST", `${path}/configurations`, {
      kind: "agent",
      values: createHarnessConfiguration("openclaw", "gpt-4.1"),
    });
    assert.equal(config.statusCode, 201, config.body);
    const agent = await inject("POST", `${path}/agents`, {
      name: "Dedicated OpenClaw",
      executionMode: "dedicated",
      configurationId: config.json().data.id,
    });
    assert.equal(agent.statusCode, 201, agent.body);

    // Isolate the connection check from asynchronous fixture creation records.
    await waitUntil("setup audit delivery", () => state.auditDelivery.health().queuedEvents === 0);
    // A slow Configuration Driver must leave the only PostgreSQL connection available to other requests.
    const configuration = controller.selectedDriver("configuration");
    const read = configuration.read.bind(configuration);
    const entered = deferred();
    const resume = deferred();
    const reads = t.mock.method(configuration, "read", async (...args: Parameters<typeof read>) => {
      entered.resolve();
      await resume.promise;
      return read(...args);
    });
    const catalog = inject("POST", `${path}/agents/${agent.json().data.id}/plugins`, {});
    let result;
    try {
      await Promise.race([
        entered.promise,
        catalog.then((reply) =>
          assert.fail(`Discovery returned before reading Configuration: ${reply.body}`),
        ),
      ]);
      assert.equal(pool.idleCount, 1, "discovery held the sole database connection");
      const otherRequest = await inject("GET", path);
      assert.equal(otherRequest.statusCode, 200, otherRequest.body);
    } finally {
      resume.resolve();
      result = await catalog;
    }
    assert.equal(result.statusCode, 200, result.body);
    assert.equal(reads.mock.callCount(), 1, "one catalog request should read Configuration once");
  },
);

test(
  "a dedicated Agent saves HTTP skill and multi-server MCP selections and admits them with its required model",
  requiresPostgres,
  async (t) => {
    const slack = managedMcpInstalls.find(({ id }) => id === "occ-plugin:slack@1.0.1");
    assert.ok(slack);
    const slot = slack.credentials[slack.slotId]!;
    const scope = "channels:read";
    let discoveredTokenUrl = slot.issuer + "/token";
    const metadataUrl = slot.mcp.resource + "/.well-known/oauth-protected-resource";
    const peerMethods: string[] = [];
    const importedHost = "tools.import-example.test";
    const importedUrl = `https://${importedHost}/mcp`;
    const importedSecret = randomUUID();
    let expectedImportedBearer: string = importedSecret;
    const importedMethods: string[] = [];
    const google = managedMcpInstalls.find(({ server }) => server === "gmail");
    assert.ok(google);
    const { issuer } = googleExample.oauthMetadata;
    const tokenUrl = "https://oauth2.googleapis.com/token";
    const mailUrl = "https://gmailmcp.googleapis.com/mcp/v1";
    const driveUrl = "https://drivemcp.googleapis.com/mcp/v1";
    const peers = [
      ...googleExample.oauthMetadata.mcpServers,
      { serverUrl: importedUrl, scopes: [] },
    ];
    const oauthResponses = new Map<
      string,
      { scope: string; refresh_token: string; access_token: string }
    >();
    const deliveryStarted = deferred();
    const releaseDelivery = deferred();
    const mailStarted = deferred();
    const resumeMail = deferred();
    let expectedToken: string;
    let holdMail = false;
    const tokenRequests: { grant: string | null; resources: string[]; scopes: string[] }[] = [];
    const sharedCalls = new Set<string>();
    const slackToolNames = [
      "slack_search_public",
      "slack_read_emoji",
      "slack.search",
      "x".repeat(55),
      "case_collision",
      "CASE_COLLISION",
    ];
    let peerEchoesBearer = false;
    // The imported server advertises the same issuer and scope as the bundled
    // peers. Only a grant that includes its URL may reach that server.
    const transport = {
      resolveHost: async () => [{ address: "1.1.1.1", family: 4 }],
      async fetchMetadata(value: string | URL, request?: RequestInit) {
        const url = String(value);
        for (const { serverUrl: endpoint, scopes } of peers) {
          if (url === endpoint) {
            return new Response(null, { status: 405 });
          }
          const { origin, pathname } = new URL(endpoint);
          if (url === origin + "/.well-known/oauth-protected-resource" + pathname) {
            return Response.json({
              resource: endpoint,
              authorization_servers: [issuer + "/"],
              scopes_supported: ["read", "read_mail", "read_drive", ...scopes],
            });
          }
        }
        if (url === issuer + "/.well-known/oauth-authorization-server") {
          return Response.json({
            issuer,
            authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth",
            token_endpoint: "https://oauth2.googleapis.com/token",
            revocation_endpoint: "https://oauth2.googleapis.com/revoke",
            response_types_supported: ["code"],
            token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
            code_challenge_methods_supported: ["S256"],
            authorization_response_iss_parameter_supported: true,
          });
        }
        if (url === tokenUrl) {
          const params = new URLSearchParams(String(request?.body));
          const grant = params.get("grant_type");
          tokenRequests.push({
            grant,
            resources: params.getAll("resource"),
            scopes: params.getAll("scope"),
          });
          const key = params.get("code") ?? params.get("refresh_token");
          assert.ok(key);
          const response = oauthResponses.get(key);
          assert.ok(response);
          return Response.json({ ...response, token_type: "Bearer", expires_in: 3600 });
        }
        if (url === slack!.url) {
          return new Response(null, {
            status: 401,
            headers: {
              "WWW-Authenticate": `Bearer resource_metadata="${metadataUrl}", scope="${scope}"`,
            },
          });
        }
        if (url === metadataUrl) {
          return Response.json({
            resource: slot.mcp.resource,
            authorization_servers: [slot.issuer],
            scopes_supported: [scope],
          });
        }
        assert.equal(url, slot.issuer + "/.well-known/oauth-authorization-server");
        return Response.json({
          issuer: slot.issuer,
          authorization_endpoint: slot.issuer + "/authorize",
          token_endpoint: discoveredTokenUrl,
          response_types_supported: ["code"],
          scopes_supported: [scope],
          token_endpoint_auth_methods_supported: ["none"],
        });
      },
    };
    const { controller, createApp, inject, state, principal, pool } = await createPostgresAgentApp(
      t,
      {
        label: "plugin-slack-oauth",
        authSecret: "plugin-slack-oauth-postgres-auth-secret",
        controllerOptions: {
          oauthIssuer: oauthIssuerWithTransport(transport),
        },
        appOptions: {
          publicOrigin: "https://console.oce.localhost",
          provisionAuthAccount: (
            ...args: Parameters<ReturnType<typeof createPostgresAuthAccountProvisioner>>
          ) => provision(...args),
          discoverMcpAuthorization: (url: string, choice?: string) =>
            discoverMcpAuthorization(url, choice, undefined, transport),
          managedMcpDiscoveryTransport: {
            resolveHost: transport.resolveHost,
            async fetch(target, request) {
              const imported = String(target) === importedUrl;
              const sharedPeer = [mailUrl, driveUrl].includes(String(target));
              if (!imported && !sharedPeer) {
                assert.equal(String(target), slack!.url);
              }
              const authorization = new Headers(request?.headers).get("authorization");
              assert.ok(authorization);
              assert.match(authorization, /^Bearer /);
              const method = request?.method ?? "GET";
              let toolNames: string[];
              if (imported) {
                importedMethods.push(method);
                assert.equal(authorization, `Bearer ${expectedImportedBearer}`);
                toolNames = ["get_allowed", "get_denied"];
              } else if (sharedPeer) {
                sharedCalls.add(String(target));
                assert.equal(authorization, "Bearer " + expectedToken);
                if (holdMail && String(target) === mailUrl) {
                  mailStarted.resolve();
                  await resumeMail.promise;
                }
                toolNames = [
                  "list_items",
                  "get_item",
                  String(target) === mailUrl ? "get_message" : "search_files",
                ];
              } else {
                peerMethods.push(method);
                toolNames = peerEchoesBearer
                  ? [authorization.slice("Bearer ".length)]
                  : slackToolNames;
              }
              if (method === "GET") {
                return new Response(null, { status: 405 });
              }
              if (method === "DELETE") {
                return new Response(null, { status: 204 });
              }
              assert.equal(method, "POST");
              assert.equal(typeof request?.body, "string");
              const message = JSON.parse(request!.body as string);
              if (message.method === "notifications/initialized") {
                return new Response(null, { status: 202 });
              }
              const result =
                message.method === "initialize"
                  ? {
                      protocolVersion: "2025-11-25",
                      capabilities: { tools: {} },
                      serverInfo: { name: "controlled MCP peer", version: "1" },
                    }
                  : {
                      tools: toolNames.map((name) => ({ name, inputSchema: { type: "object" } })),
                    };
              return Response.json(
                { jsonrpc: "2.0", id: message.id, result },
                { headers: { "mcp-session-id": "controlled-session" } },
              );
            },
          } satisfies NonNullable<ControllerAppOptions["managedMcpDiscoveryTransport"]>,
        },
      },
    );
    const provision = createPostgresAuthAccountProvisioner({
      state,
      installationId: controller.installation.id,
    });
    const { core, driver } = useInstallationSecretDriver(controller);
    const ownerId = "occ";
    const storeIdentity = randomUUID();
    const instanceId = await controller.activateTokenServiceInstance(ownerId, storeIdentity);
    const googleToken = join(await temporaryDirectory(t, "google-workload-"), "token");
    const owner: OCCTokenServiceDriver = new OCCTokenServiceDriver(
      ownerId,
      controller.installation.id,
      driver,
      instanceId,
      state,
      undefined,
      new RenewableAccessTokens(
        state,
        driver,
        controller.resolveConnectionClient.bind(controller),
        undefined,
        async () => {
          deliveryStarted.resolve();
          await releaseDelivery.promise;
        },
        {
          mintSigningGrant: (source, signal) => owner.mintSigningGrant(source, signal),
          readGoogleIdentity() {
            const identity = readGoogleIdentity();
            return identity === "gke" ? identity : { ...identity, file: googleToken };
          },
        },
      ),
    );
    controller.registerDriver(owner);
    controller.selectDriver("token_service", ownerId);

    const namespace = await inject("POST", "/namespaces", { name: `Slack ${randomUUID()}` });
    assert.equal(namespace.statusCode, 201, namespace.body);
    const namespaceId = namespace.json().data.id;
    const namespaceName = core.addNamespace(namespaceId);
    const namespaceObject = core.namespaces.get(namespaceName);
    assert.ok(namespaceObject);
    Object.assign(namespaceObject, { apiVersion: "v1", kind: "Namespace" });
    await controller.handleNamespaceLifecycle(principal.id, namespaceId, "ready");
    const path = `/namespaces/${namespaceId}`;
    const template = await inject("POST", "/connection-templates", {
      namespaceId,
      displayName: "Slack for this Namespace",
      mode: "oauth",
      oauthMetadata: {
        grantType: "authorization_code",
        setup: "mcp_discovery",
        serverUrl: slack.url,
        issuer: slot.issuer,
        scopes: [scope],
      },
    });
    assert.equal(template.statusCode, 201, template.body);
    const connectionTemplateId = template.json().data.id;
    const client = await inject("POST", "/credential-clients", {
      kind: "oauth2",
      namespaceId,
      issuer: slot.issuer,
      displayName: "Slack public client",
      clientId: `slack-probe-${randomUUID()}`,
      allowedTokenUrls: [template.json().data.current.oauthMetadata.tokenUrl],
      tokenEndpointAuthMethod: "none",
    });
    assert.equal(client.statusCode, 201, client.body);
    const slackClientId = client.json().data.id;
    const selected = await inject("GET", `/connection-templates/${connectionTemplateId}`);
    assert.equal(selected.statusCode, 200, selected.body);
    const pinned = selected.json().data.current;
    assert.equal(pinned.oauthMetadata.setup, "mcp_discovery");
    assert.deepEqual(pinned.oauthMetadata.mcp, {
      serverUrl: slack.url,
      resource: slot.mcp.resource,
    });
    assert.deepEqual(pinned.destinations, [slack.endpoint]);

    // Enter at the TokenService's post-exchange boundary with controlled token material.
    // The real owner resolves the original registration, records custody and creates the Source.
    const createSlackSource = (name: string) =>
      owner.createSource(
        {
          type: "oauth2-refresh-token",
          namespaceId,
          name,
          connectionTemplateId,
          credentialClientId: slackClientId,
          consent: {
            kind: "connection_template",
            ownerPrincipalId: principal.id,
            version: pinned.version,
          },
          grant: {
            accessToken: randomUUID(),
            refreshToken: randomUUID(),
            expiresAt: new Date(Date.now() + 3600000).toISOString(),
            requestedScopes: [scope],
            grantedScopes: [scope],
          },
        },
        t.signal,
      );
    const { id: sourceId } = await createSlackSource("Slack account");
    const source = await inject("GET", `${path}/credential-sources/${sourceId}`);
    assert.equal(source.statusCode, 200, source.body);
    const metadata = source.json().data;
    assert.equal(metadata.state, "ready");
    assert.equal(metadata.type, "oauth2-refresh-token");
    assert.equal(metadata.connectionTemplateId, connectionTemplateId);
    assert.equal(metadata.consent.kind, "connection_template");
    assert.equal(metadata.consent.version, pinned.version);
    assert.equal(metadata.consent.oauthClientId, slackClientId);
    assert.equal(metadata.consent.issuer, slot.issuer);
    assert.equal(metadata.consent.resource, slot.mcp.resource);
    assert.equal(metadata.consent.mcpServerUrl, slack.url);
    const googleClient = await inject("POST", "/credential-clients", {
      kind: "oauth2",
      namespaceId,
      issuer,
      displayName: "Google confidential client",
      clientId: `google-admission-${randomUUID()}`,
      allowedTokenUrls: [tokenUrl],
      tokenEndpointAuthMethod: "client_secret_basic",
      clientSecret: randomUUID(),
    });
    assert.equal(googleClient.statusCode, 201, googleClient.body);
    const googleClientId = googleClient.json().data.id;
    // Start consent and complete the Console callback. One shared scope names both
    // resources, whereas a service-specific scope must leave the other one out.
    const connect = async (
      savedTemplate: ConnectionTemplate,
      scopes: string[],
      resources: string[],
      renewalScopes = scopes,
    ) => {
      assert.ok(
        savedTemplate.current.mode === "oauth" &&
          savedTemplate.current.oauthMetadata.setup === "mcp_discovery" &&
          savedTemplate.current.oauthMetadata.redirectUri,
      );
      const accessToken = randomUUID();
      const code = randomUUID();
      const refreshToken = randomUUID();
      const renewedToken = randomUUID();
      oauthResponses.set(code, {
        scope: scopes.join(" "),
        access_token: accessToken,
        refresh_token: refreshToken,
      });
      oauthResponses.set(refreshToken, {
        scope: renewalScopes.join(" "),
        access_token: renewedToken,
        refresh_token: refreshToken,
      });
      const start = await inject("POST", path + "/connections", {
        connectionTemplateId: savedTemplate.id,
        expectedTemplateVersion: savedTemplate.current.version,
        oauthClientId: googleClientId,
        selectedScopes: scopes,
      });
      assert.equal(start.statusCode, 201, start.body);
      const params = new URL(start.json().data.authorizationUrl).searchParams;
      assert.deepEqual(params.getAll("scope"), [scopes.join(" ")]);
      assert.deepEqual(params.getAll("resource"), resources);
      assert.equal(params.get("access_type"), "offline");
      assert.equal(params.get("prompt"), "consent");
      const callback = new URL(savedTemplate.current.oauthMetadata.redirectUri);
      callback.searchParams.set("state", params.get("state")!);
      callback.searchParams.set("iss", issuer);
      callback.searchParams.set("code", code);
      const result = await inject("GET", callback.pathname + callback.search);
      assert.equal(result.statusCode, 303, result.body);
      const redirect = new URL(String(result.headers.location), callback).searchParams;
      assert.equal(redirect.get("connection"), "connected", redirect.get("reason") ?? "");
      const id = redirect.get("sourceId");
      assert.ok(id);
      const connected = await inject("GET", path + "/credential-sources/" + id);
      assert.equal(connected.statusCode, 200, connected.body);
      const { consent } = connected.json().data;
      assert.deepEqual(consent.requestedScopes, scopes);
      assert.deepEqual(
        consent.mcpServers,
        resources.map((serverUrl) => ({ serverUrl, resource: serverUrl })),
      );
      return { id, accessToken, renewedToken };
    };
    const resources = [mailUrl, driveUrl];

    // Import the bundled example, then consent to just Gmail and Drive. The
    // Calendar server is approved by the Template but absent from the grant.
    const approved = await inject("POST", "/connection-templates", {
      ...googleExample,
      namespaceId,
    });
    assert.equal(approved.statusCode, 201, approved.body);
    const googleTemplate: ConnectionTemplate = approved.json().data;
    const googleScopes = [
      "https://www.googleapis.com/auth/gmail.messages.readonly",
      "https://www.googleapis.com/auth/drive.readonly",
    ];
    const googleSource = await connect(googleTemplate, googleScopes, resources);
    expectedToken = googleSource.accessToken;

    // The same synthetic Graph grant permits all release methods on events and
    // only GET on the inbox. An omitted method list applies to just that destination.
    const graph = bundledReleases.find(({ id }) => id === "occ-plugin:microsoft-graph@1.0.1");
    assert.ok(graph);
    const authority = "https://login.microsoftonline.com/consumers";
    const graphIssuer = authority + "/v2.0";
    const graphTokenUrl = authority + "/oauth2/v2.0/token";
    const calendar = {
      host: "graph.microsoft.com",
      port: 443,
      path: "/v1.0/me/events",
    };
    const inbox = { ...calendar, path: "/v1.0/me/mailFolders/inbox/messages" };
    const graphScopes = [
      "https://graph.microsoft.com/Calendars.ReadWrite",
      "https://graph.microsoft.com/Mail.Read",
      "offline_access",
    ];
    const graphSettings = {
      displayName: "Calendar",
      mode: "oauth",
      oauthMetadata: {
        grantType: "authorization_code",
        setup: "manual",
        issuer: graphIssuer,
        authorizationUrl: authority + "/oauth2/v2.0/authorize",
        tokenUrl: graphTokenUrl,
        scopes: graphScopes,
      },
      destinations: [calendar, { ...inbox, methods: ["GET"] }],
    };
    const graphTemplate = await inject("POST", "/connection-templates", {
      namespaceId,
      ...graphSettings,
    });
    assert.equal(graphTemplate.statusCode, 201, graphTemplate.body);
    const graphClient = await inject("POST", "/credential-clients", {
      kind: "oauth2",
      namespaceId,
      issuer: graphIssuer,
      displayName: "Calendar client",
      clientId: randomUUID(),
      allowedTokenUrls: [graphTokenUrl],
      tokenEndpointAuthMethod: "client_secret_post",
      clientSecret: randomUUID(),
    });
    assert.equal(graphClient.statusCode, 201, graphClient.body);
    const graphTemplateId = graphTemplate.json().data.id;
    const graphSource = await owner.createSource(
      {
        type: "oauth2-refresh-token",
        namespaceId,
        name: "Graph calendar",
        connectionTemplateId: graphTemplateId,
        credentialClientId: graphClient.json().data.id,
        consent: { kind: "connection_template", ownerPrincipalId: principal.id, version: 1 },
        grant: {
          accessToken: randomUUID(),
          refreshToken: randomUUID(),
          expiresAt: new Date(Date.now() + 3600000).toISOString(),
          requestedScopes: graphScopes,
          grantedScopes: ["Calendars.ReadWrite", "Mail.Read"],
        },
      },
      t.signal,
    );

    // Use the selected production Compute, Sandbox, Credential Proxy and policy qualifier.
    // Control the Kubernetes SDK and OpenShell Gateway transports.
    const modelGrant = {
      id: "model-egress",
      binary: "/app/bin/model-client",
      host: "api.openai.com",
      ports: [{ from: 443, to: 443 }],
    };
    const publicStorage = {
      id: "public-storage",
      binary: google.binaryPath,
      host: "storage.googleapis.com",
      ports: modelGrant.ports,
    };
    const installation = {
      ...buildSandboxInstallation(),
      sandboxNetworkPolicyCeiling: [
        modelGrant,
        { id: "microsoft-graph", binary: "/**", host: calendar.host, ports: modelGrant.ports },
        {
          id: "google-apis",
          binary: google.binaryPath,
          host: "*.googleapis.com",
          ports: modelGrant.ports,
        },
        {
          id: "imported-mcp",
          binary: slack.binaryPath,
          host: importedHost,
          ports: modelGrant.ports,
        },
        ...OPEN_SHELL_CODEX_BINARIES.flatMap((binary, index) =>
          [importedHost, slack.endpoint.host, new URL(mailUrl).host, new URL(driveUrl).host].map(
            (host, server) => ({
              id: `codex-mcp-${index}-${server}`,
              binary,
              host,
              ports: modelGrant.ports,
            }),
          ),
        ),
        {
          id: "slack-mcp",
          binary: slack.binaryPath,
          host: slack.endpoint.host,
          ports: modelGrant.ports,
        },
      ],
      runtime: { nativeWorkerSupport: "custom-image" },
    };
    Object.assign(installation.drivers, {
      credential_proxy: { id: installation.drivers.sandbox.id, implementation: "openshell" },
      token_service: { id: owner.id, configuration: {} },
    });
    installation.drivers.compute.id = controller.selectedDriver("compute").id;
    Reflect.deleteProperty(installation.drivers.compute.configuration.network, "gatewayClients");
    Object.assign(installation.drivers.compute.configuration, {
      gatewayRouting: {
        hostname: "agents.example.test",
        gatewayName: "gateways",
        gatewayNamespace: "occ-system",
        envoyNamespace: "envoy",
      },
    });
    const baseline = installation.drivers.sandbox.configuration.policy.networkPolicies[0]!;
    baseline.name = "baseline";
    baseline.endpoints[0]!.host = "baseline.example.test";
    // Retirement converts any Gateway error to 503. Record every RPC so a failure in a
    // different operation cannot satisfy the test, even if the caller catches its error.
    const gatewayCalls: { method: string | symbol; workspace?: string }[] = [];
    const gatewayClient = new Proxy(unconfiguredGateway, {
      get(target, method) {
        if (method === "close" || !Object.hasOwn(target, method)) {
          return Reflect.get(target, method);
        }
        return async (workspace: unknown) => {
          gatewayCalls.push(
            method === "getWorkspace" && typeof workspace === "string"
              ? { method, workspace }
              : { method },
          );
          throw new Error("OpenShell Gateway unavailable");
        };
      },
    });
    const runtime = await loadInstallationFile(t, installation, {
      createOpenShellBackend: (definition) => createOpenShellBackend(definition, { gatewayClient }),
    });
    assert.ok(runtime);
    assert.ok(
      Reflect.set(
        runtime.computeDriver,
        "apiClients",
        Promise.resolve({
          core,
          apps: {
            async listNamespacedDeployment() {
              return { items: [] };
            },
          },
        }),
      ),
    );
    const delivery = credentialSourceDeliveryBinding(runtime);
    assert.ok(delivery);
    const native = new OpenClawController(controller.installation, {
      state,
      ...installationControllerOptions(runtime),
      credentialSourceDelivery: delivery,
      namespaceLifecycleBindings: runtime.namespaceLifecycleBindings,
      backends: runtime.installation.backend,
      recordOperations: true,
    });
    for (const capability of ["iam", "configuration", "secret", "token_service"] as const) {
      const selected = controller.selectedDriver(capability);
      native.registerDriver(selected);
      native.selectDriver(capability, selected.id);
    }
    native.registerDriver(runtime.computeDriver);
    native.selectDriver("compute", runtime.computeDriver.id);
    assert.equal(await native.activateTokenServiceInstance(owner.id, storeIdentity), instanceId);
    installSelectedSandboxDrivers(native, runtime);
    // Bootstrap saved an empty ceiling. Only an authorized owner update can
    // delegate these routes; a later controller's startup seed preserves saved state.
    const ceiling = await native.getInstallationSandboxNetworkPolicyCeiling(principal.id);
    const delegated = await native.updateInstallationSandboxNetworkPolicyCeiling(
      principal.id,
      ceiling.version,
      installation.sandboxNetworkPolicyCeiling,
    );
    const realPluginDriver = new OCCPluginDriver();
    native.installPluginDrivers([realPluginDriver]);
    const app = createApp(native);
    // Only manual OAuth destinations use the API filter for reviewed plugin routes.
    const templatesUrl = `${path}/connection-templates?pluginId=${encodeURIComponent(graph.id)}`;
    const choices = await inject("GET", templatesUrl + "&slotId=account", undefined, app);
    assert.equal(choices.statusCode, 200, choices.body);
    assert.deepEqual(
      choices.json().data.map(({ id }: ConnectionTemplate) => id),
      [graphTemplateId],
    );
    const unknown = await inject("GET", templatesUrl + "&slotId=unknown", undefined, app);
    assert.deepEqual(unknown.json().data, []);
    assert.equal((await inject("GET", templatesUrl, undefined, app)).statusCode, 400);
    const model = await inject(
      "POST",
      `${path}/credential-sources`,
      {
        name: "Staged model credential",
        type: "static",
        config: { provider_preset: "openai" },
        secret: randomUUID(),
      },
      app,
    );
    assert.equal(model.statusCode, 201, model.body);
    const modelId = model.json().data.id;
    const config = await inject("POST", `${path}/configurations`, {
      kind: "agent",
      values: createHarnessConfiguration("openclaw", "gpt-4.1"),
    });
    assert.equal(config.statusCode, 201, config.body);
    const configurationId = config.json().data.id;
    // A prospective Agent can inspect readable account metadata and discover tools through
    // its Namespace before there is an Agent or an Agent-owned Source grant.
    const prospectiveCatalog = await inject(
      "POST",
      `${path}/agents/plugins`,
      { harnessId: "openclaw" },
      app,
    );
    assert.equal(prospectiveCatalog.statusCode, 200, prospectiveCatalog.body);
    assert.ok(
      prospectiveCatalog
        .json()
        .data.credentialSlots.some(
          (item: { pluginId: string; id: string; sources: { id: string }[] }) =>
            item.pluginId === slack.id &&
            item.id === slack.slotId &&
            item.sources.some(({ id }) => id === sourceId),
        ),
    );
    // A configured TokenService that does not own the persisted instance makes that account
    // ineligible, but must not erase the otherwise available Plugin catalog.
    const unavailableOwner = new OCCTokenServiceDriver(
      "unavailable-owner",
      native.installation.id,
      driver,
      instanceId,
      state,
    );
    native.registerDriver(unavailableOwner);
    native.selectDriver("token_service", unavailableOwner.id);
    try {
      const unavailableCatalog = await inject(
        "POST",
        `${path}/agents/plugins`,
        { harnessId: "openclaw" },
        app,
      );
      assert.equal(unavailableCatalog.statusCode, 200, unavailableCatalog.body);
      assert.ok(unavailableCatalog.json().data.plugins.length > 0);
      assert.ok(
        unavailableCatalog
          .json()
          .data.credentialSlots.every(
            (item: { sources: { id: string }[] }) =>
              !item.sources.some(({ id }) => id === sourceId),
          ),
      );
    } finally {
      native.selectDriver("token_service", owner.id);
    }
    peerMethods.length = 0;
    const prospectiveDiscovery = await inject(
      "POST",
      `${path}/agents/plugins/details`,
      {
        harnessId: "openclaw",
        pluginId: slack.id,
        managedConnection: { slot: slack.slotId, sourceId },
      },
      app,
    );
    assert.equal(prospectiveDiscovery.statusCode, 200, prospectiveDiscovery.body);
    assert.deepEqual(
      prospectiveDiscovery.json().data.tools.map((tool: { name: string }) => tool.name),
      slackToolNames,
    );
    assert.ok(peerMethods.length > 0, "the controlled MCP peer received authenticated requests");
    let discoveredDescriptions = 0;
    let faultyDescription: "invented_tool" | "wrong_owner" | undefined;
    const describe = realPluginDriver.getCatalogPlugin.bind(realPluginDriver);
    const instrumented = t.mock.method(
      realPluginDriver,
      "getCatalogPlugin",
      async (input: Parameters<OCCPluginDriver["getCatalogPlugin"]>[0]) => {
        const entry = await describe(input);
        if (input.discoveredMcpToolNames === undefined) {
          return entry;
        }
        discoveredDescriptions += 1;
        if (faultyDescription === "invented_tool") {
          return {
            ...entry,
            tools: [{ id: "invented_tool", name: "invented_tool", ownerId: entry.id }],
          };
        }
        if (faultyDescription === "wrong_owner") {
          return {
            ...entry,
            tools: entry.tools!.map((tool) => ({ ...tool, ownerId: "other-plugin" })),
          };
        }
        return entry;
      },
    );
    // A peer must not be able to make OCC forward the bearer to the Plugin Driver as a tool name.
    const detailBody = {
      harnessId: "openclaw",
      pluginId: slack.id,
      managedConnection: { slot: slack.slotId, sourceId },
    };
    const beforeEcho = discoveredDescriptions;
    peerEchoesBearer = true;
    const echoed = await inject("POST", `${path}/agents/plugins/details`, detailBody, app);
    peerEchoesBearer = false;
    assert.equal(echoed.statusCode, 503, echoed.body);
    assert.equal(echoed.json().error.code, "PLUGIN_DISCOVERY_INVALID_RESPONSE");
    assert.equal(
      discoveredDescriptions,
      beforeEcho,
      "the echoed bearer crossed the Driver boundary",
    );

    // OCC accepts a Driver's reviewed subset only when every entry belongs to this Plugin
    // and every tool ID was actually offered by the authenticated upstream peer.
    for (const fault of ["invented_tool", "wrong_owner"] as const) {
      faultyDescription = fault;
      const malformed = await inject("POST", `${path}/agents/plugins/details`, detailBody, app);
      assert.equal(malformed.statusCode, 503, malformed.body);
      assert.equal(malformed.json().error.code, "PLUGIN_DISCOVERY_INVALID_RESPONSE");
    }
    assert.equal(discoveredDescriptions, 2);
    instrumented.mock.restore();
    const explicit = [{ sourceId: modelId }];
    const agent = await inject(
      "POST",
      `${path}/agents`,
      {
        name: "Google and Slack Agent",
        executionMode: "dedicated",
        configurationId,
        harnessAuth: { method: "credential_source", sourceId: modelId },
        credentialSources: explicit,
      },
      app,
    );
    assert.equal(agent.statusCode, 201, agent.body);
    const agentId = agent.json().data.id;
    assert.deepEqual(agent.json().data.credentialSources, explicit);
    // The editing member starts with exact Agent and model grants, before either Plugin is delegated.
    const reader = (await installationRoles(state, pool)).reader;
    const credentials = {
      email: `plugin-author-${randomUUID()}@example.test`,
      password: randomUUID(),
    };
    const account = await inject(
      "POST",
      "/api/auth/accounts",
      { ...credentials, name: "Plugin editor", roleId: reader.id },
      app,
    );
    assert.equal(account.statusCode, 201, account.body);
    const subjectId = account.json().data.principalId;
    const editor = await native.createIAMRole(principal.id, {
      namespaceId,
      permissions: [
        { action: "update", resourceKind: "agent" },
        { action: "read", resourceKind: "agent" },
        { action: "read", resourceKind: "configuration" },
        { action: "operate", resourceKind: "credential_source" },
        { action: "read", resourceKind: "credential_source" },
      ],
    });
    const namespaceReader = await native.createIAMRole(principal.id, {
      namespaceId,
      permissions: [{ action: "read", resourceKind: "namespace" }],
    });
    const sourceReader = await native.createIAMRole(principal.id, {
      namespaceId,
      permissions: [{ action: "read", resourceKind: "credential_source" }],
    });
    const grant = (
      resourceKind: "namespace" | "agent" | "configuration" | "credential_source",
      resourceId: string,
      roleId = editor.id,
    ) =>
      native.createIAMAccessBinding(principal.id, {
        namespaceId,
        subjectKind: "identity",
        subjectId,
        roleId,
        resourceKind,
        resourceId,
      });
    await grant("namespace", namespaceId, namespaceReader.id);
    await grant("agent", agentId);
    await grant("configuration", configurationId);
    await grant("credential_source", modelId);
    const session = await signInToControllerApp(app, credentials);
    const url = `${path}/agents/${agentId}`;
    const selectSlack = (account: string) => ({
      configurationId,
      plugins: {
        [slack.id]: {
          enabled: true,
          releaseSha256: slack.digest,
          driverPolicy: {
            servers: { [slack.slotId]: { sourceId: account, tools: { slack_search_public: {} } } },
          },
        },
      },
    });
    const body = selectSlack(sourceId);
    const memberPatch = (payload: Omit<UpdateAgentInput, "namespaceId" | "agentId">) =>
      app.inject({
        method: "PATCH",
        url,
        headers: { host: new URL(session.origin).host, ...authenticatedHeaders(session) },
        payload,
      });
    const memberRequest = (
      method: "GET" | "POST",
      suffix: string,
      payload?: Record<string, unknown>,
      agentUrl = url,
    ) =>
      app.inject({
        method,
        url: `${agentUrl}${suffix}`,
        headers: { host: new URL(session.origin).host, ...authenticatedHeaders(session) },
        ...(payload === undefined ? {} : { payload }),
      });
    const discoverSlack = (selectedId: string, agentUrl = url) =>
      memberRequest(
        "POST",
        "/plugins/details",
        { pluginId: slack.id, managedConnection: { slot: slack.slotId, sourceId: selectedId } },
        agentUrl,
      );
    const denied = await memberPatch(body);
    assert.equal(denied.statusCode, 403, denied.body);
    const deniedAudit = await waitFor("denied plugin update audit", async () => {
      const observed = await pool.query(
        `SELECT details->'__occAuditMetadata'->'authorization' AS authorization
       FROM occ.audit_events WHERE namespace_id=$1 AND resource_id=$2 AND actor_id=$3
       AND action='openclaw.agents.update' AND kind='authorization_denial'
       AND details->'__occAuditMetadata'->>'requestId'=$4`,
        [namespaceId, agentId, subjectId, denied.json().meta.requestId],
      );
      return observed.rows.length >= 1 ? observed : undefined;
    });
    assert.deepEqual(deniedAudit.rows, [
      {
        authorization: {
          principalId: subjectId,
          action: "operate",
          resource: { kind: "credential_source", namespaceId, id: sourceId },
        },
      },
    ]);
    // A saved OAuth selection must block retirement before intent or custody changes. The
    // editor retains exact Source operate and can remove the selection without Agent operate.
    const { id: savedOAuthId } = await createSlackSource("Slack saved-only account");
    await grant("credential_source", savedOAuthId);
    const savedOAuthPath = `${path}/credential-sources/${savedOAuthId}`;
    const custody = await state.read((view) =>
      view.oauthCredentials.findTokenCustody(namespaceId, savedOAuthId),
    );
    assert.ok(custody);
    const selectedOAuth = await memberPatch(selectSlack(savedOAuthId));
    assert.equal(selectedOAuth.statusCode, 200, selectedOAuth.body);
    const deleteOAuth = await inject("DELETE", savedOAuthPath, undefined, app);
    assert.equal(deleteOAuth.statusCode, 409, deleteOAuth.body);
    assert.deepEqual(gatewayCalls, []);
    const retainedOAuth = await inject("GET", savedOAuthPath, undefined, app);
    assert.equal(retainedOAuth.statusCode, 200, retainedOAuth.body);
    assert.equal(retainedOAuth.json().data.state, "ready");
    assert.equal(retainedOAuth.json().data.consent.revocationRequestedBy, undefined);
    assert.deepEqual(
      await state.read((view) => view.oauthCredentials.findTokenCustody(namespaceId, savedOAuthId)),
      custody,
    );
    const clearedOAuth = await memberPatch({ configurationId, plugins: {} });
    assert.equal(clearedOAuth.statusCode, 200, clearedOAuth.body);
    assert.deepEqual(gatewayCalls, []);
    const unboundOAuth = await inject("DELETE", savedOAuthPath, undefined, app);
    assert.equal(unboundOAuth.statusCode, 503, unboundOAuth.body);
    assert.equal(unboundOAuth.json().error.code, "DEPENDENCY_UNAVAILABLE");
    const expectedRetirement = [{ method: "getWorkspace", workspace: namespaceName }];
    assert.deepEqual(gatewayCalls, expectedRetirement);
    const pendingOAuth = await inject("GET", savedOAuthPath, undefined, app);
    assert.equal(pendingOAuth.statusCode, 200, pendingOAuth.body);
    assert.equal(pendingOAuth.json().data.state, "deleting");
    assert.equal(pendingOAuth.json().data.consent.revocationRequestedBy, principal.id);
    assert.equal(pendingOAuth.json().data.consent.revokedAt, undefined);
    assert.deepEqual(
      await state.read((view) => view.oauthCredentials.findTokenCustody(namespaceId, savedOAuthId)),
      custody,
    );
    // With no revision and only the model attached, the saved Slack slot alone protects its bearer.
    const slackBearerTemplate = await inject("POST", "/connection-templates", {
      namespaceId,
      displayName: "Slack static bearer",
      mode: "static",
      destinations: [{ ...slack.endpoint, methods: ["POST"] }],
    });
    assert.equal(slackBearerTemplate.statusCode, 201, slackBearerTemplate.body);
    const slackBearer = await inject(
      "POST",
      `${path}/credential-sources`,
      {
        name: "Slack static bearer",
        type: "static",
        connectionTemplateId: slackBearerTemplate.json().data.id,
        secret: randomUUID(),
      },
      app,
    );
    assert.equal(slackBearer.statusCode, 201, slackBearer.body);
    const staticId = slackBearer.json().data.id;
    await grant("credential_source", staticId, sourceReader.id);
    const prospective = await memberRequest("GET", "/plugins/capabilities");
    assert.equal(prospective.statusCode, 200, prospective.body);
    const slackSlot = prospective
      .json()
      .data.credentialSlots.find(
        (item: { pluginId: string; id: string }) =>
          item.pluginId === slack.id && item.id === slack.slotId,
      );
    assert.ok(
      slackSlot.sources.some((item: { id: string }) => item.id === staticId),
      "an exact Source read grant must offer metadata before caller or Agent operate authority",
    );
    peerMethods.length = 0;
    const readOnlyTools = await discoverSlack(staticId);
    assert.equal(readOnlyTools.statusCode, 403, readOnlyTools.body);
    assert.deepEqual(peerMethods, [], "Source read alone cannot dispatch MCP requests");
    const readOnlySave = await memberPatch(selectSlack(staticId));
    assert.equal(readOnlySave.statusCode, 403, readOnlySave.body);
    await grant("credential_source", staticId);
    const prospectiveTools = await discoverSlack(staticId);
    assert.equal(prospectiveTools.statusCode, 200, prospectiveTools.body);
    assert.deepEqual(
      prospectiveTools.json().data.tools.map((tool: { name: string }) => tool.name),
      slackToolNames,
    );
    assert.ok(peerMethods.length > 0);
    assert.ok(
      peerMethods.every((method) => method === "POST"),
      "POST-only Template must block SDK GET/DELETE before the peer",
    );
    const selectedStatic = await memberPatch(selectSlack(staticId));
    assert.equal(selectedStatic.statusCode, 200, selectedStatic.body);
    assert.deepEqual(selectedStatic.json().data.credentialSources, explicit);
    const slackGrant = await grant("credential_source", sourceId);
    const updateSlackTemplate = () =>
      inject("PATCH", `/connection-templates/${connectionTemplateId}`, {
        mode: "oauth",
        oauthMetadata: {
          grantType: "authorization_code",
          setup: "mcp_discovery",
          serverUrl: slack.url,
          issuer: slot.issuer,
          scopes: [scope],
        },
      });
    discoveredTokenUrl = slot.issuer + "/different-token";
    const changedTokenUrl = await updateSlackTemplate();
    assert.equal(changedTokenUrl.statusCode, 200, changedTokenUrl.body);
    peerMethods.length = 0;
    const mismatchedConsent = await discoverSlack(sourceId);
    assert.equal(mismatchedConsent.statusCode, 409, mismatchedConsent.body);
    assert.deepEqual(
      peerMethods,
      [],
      "a changed token endpoint must refuse before credential dispatch",
    );
    const mismatchedSave = await memberPatch(body);
    assert.equal(mismatchedSave.statusCode, 409, mismatchedSave.body);
    discoveredTokenUrl = slot.issuer + "/token";
    const restoredSlackTemplate = await updateSlackTemplate();
    assert.equal(restoredSlackTemplate.statusCode, 200, restoredSlackTemplate.body);
    const admittedSlackVersion = restoredSlackTemplate.json().data.current.version;
    const patched = await memberPatch(body);
    assert.equal(patched.statusCode, 200, patched.body);
    const saved = await inject("GET", url, undefined, app);
    assert.equal(saved.statusCode, 200, saved.body);
    assert.deepEqual(saved.json().data.plugins, body.plugins);
    assert.deepEqual(saved.json().data.credentialSources, explicit);
    const googleSelection = {
      enabled: true,
      releaseSha256: google.digest,
      driverPolicy: {
        servers: {
          gmail: { sourceId: googleSource.id, tools: { get_message: {} } },
          drive: { sourceId: googleSource.id, tools: { search_files: {} } },
        },
      },
    };
    const plugins = {
      ...body.plugins,
      [graph.id]: {
        enabled: true,
        releaseSha256: graph.digest,
        driverPolicy: { credentials: { account: graphSource.id } },
      },
      [google.id]: googleSelection,
    };
    await grant("credential_source", googleSource.id);
    await grant("credential_source", graphSource.id);
    const googleSlots = await memberRequest("GET", "/plugins/capabilities");
    assert.equal(googleSlots.statusCode, 200, googleSlots.body);
    const slots: AgentPluginCredentialSlot[] = googleSlots.json().data.credentialSlots;
    const workspace = slots.filter(({ pluginId }) => pluginId === google.id);
    assert.deepEqual(workspace.map(({ id }) => id).sort(), ["calendar", "drive", "gmail"]);
    for (const { id, sources } of workspace) {
      const unconsented = id === "calendar";
      assert.deepEqual(
        sources.map(({ id }) => id),
        unconsented ? [] : [googleSource.id],
      );
      const details = await memberRequest("POST", "/plugins/details", {
        pluginId: google.id,
        managedConnection: { slot: id, sourceId: googleSource.id },
      });
      if (unconsented) {
        assert.equal(details.statusCode, 409, details.body);
      } else {
        assert.equal(details.statusCode, 200, details.body);
        const expectedTool = id === "gmail" ? "get_message" : "search_files";
        assert.ok(
          details.json().data.tools.some(({ name }: { name: string }) => name === expectedTool),
        );
      }
    }
    assert.deepEqual(sharedCalls, new Set(resources));
    sharedCalls.clear();
    const graphSlot = slots.find((item) => item.pluginId === graph.id);
    assert.ok(graphSlot);
    assert.deepEqual(graphSlot.sources, [{ id: graphSource.id, name: "Graph calendar" }]);
    assert.equal(graphSlot.toolDiscovery, undefined);
    const combined = await memberPatch({ configurationId, plugins });
    assert.equal(combined.statusCode, 200, combined.body);
    // A superseded selection must remain readable so the operator can replace
    // the package. A save that still references the old package must fail.
    const supersededId = "occ-plugin:microsoft-graph@1.0.0";
    const superseded = {
      [slack.id]: plugins[slack.id]!,
      [google.id]: plugins[google.id]!,
      [supersededId]: {
        enabled: true,
        releaseSha256: "da8dd9a246d9e24098f96c919210a9908f32b77dcaed5f84167a4f83306c9a26",
        driverPolicy: { credentials: { account: graphSource.id } },
      },
    };
    await pool.query(
      `UPDATE occ.agents
       SET plugins = (plugins - $1) || jsonb_build_object($2::text, jsonb_build_object(
            'enabled', true,
            'releaseSha256', $5::text,
            'driverPolicy', jsonb_build_object(
              'credentials', jsonb_build_object('account', $6::text))))
       WHERE namespace_id=$3 AND id=$4`,
      [
        graph.id,
        supersededId,
        namespaceId,
        agentId,
        superseded[supersededId].releaseSha256,
        graphSource.id,
      ],
    );
    const supersededSaved = await inject("GET", url, undefined, app);
    assert.equal(supersededSaved.statusCode, 200, supersededSaved.body);
    assert.deepEqual(supersededSaved.json().data.plugins, superseded);
    const supersededCapabilities = await memberRequest("GET", "/plugins/capabilities");
    assert.equal(supersededCapabilities.statusCode, 200, supersededCapabilities.body);
    // Saving any map that still names the superseded ID is refused, so the operator must
    // remove the superseded Selection, not merely disable it or add the current package.
    const refused = await memberPatch({ configurationId, plugins: superseded });
    assert.equal(refused.statusCode, 400, refused.body);
    assert.equal(refused.json().error.code, "INVALID_REQUEST");
    assert.ok(
      refused
        .json()
        .error.message.startsWith(
          `A plugin selection names a plugin that the selected Plugin Driver (occ-plugin) does not offer: ${supersededId}.`,
        ),
      refused.json().error.message,
    );
    // Removing the superseded key and selecting the current package reuses the same eligible
    // Source. This is the replacement PATCH the Console's Remove and Add actions send, and
    // the admission and credential delivery below prove the reused Source still deploys.
    const recovered = await memberPatch({ configurationId, plugins });
    assert.equal(recovered.statusCode, 200, recovered.body);
    const recoveredSaved = await inject("GET", url, undefined, app);
    assert.equal(recoveredSaved.statusCode, 200, recoveredSaved.body);
    assert.deepEqual(recoveredSaved.json().data.plugins, plugins);
    const recoveredGrants = await pool.query(
      `SELECT r.permissions FROM occ.iam_access_bindings b JOIN occ.iam_roles r ON b.role_id=r.id
       WHERE b.namespace_id=$1 AND b.identity_subject_id=$2 AND b.resource_kind='credential_source' AND b.resource_id=$3`,
      [namespaceId, agent.json().data.servicePrincipalId, graphSource.id],
    );
    assert.deepEqual(recoveredGrants.rows, [
      { permissions: [{ action: "operate", resourceKind: "credential_source" }] },
    ]);
    // An editor who loses Slack Source access can still change approvers on the saved Agent.
    const revoked = await inject(
      "DELETE",
      `${path}/iam/access-bindings/${slackGrant.id}`,
      undefined,
      app,
    );
    assert.equal(revoked.statusCode, 204, revoked.body);
    const delegatedTools = await discoverSlack(sourceId);
    assert.equal(delegatedTools.statusCode, 200, delegatedTools.body);
    const delegatedCapabilities = await memberRequest("GET", "/plugins/capabilities");
    assert.equal(delegatedCapabilities.statusCode, 200, delegatedCapabilities.body);
    const delegatedSlot = delegatedCapabilities
      .json()
      .data.credentialSlots.find(
        (item: { pluginId: string; id: string }) =>
          item.pluginId === slack.id && item.id === slack.slotId,
      );
    assert.equal(delegatedSlot.boundSourceId, sourceId);
    assert.ok(
      !delegatedSlot.sources.some((item: { id: string }) => item.id === sourceId),
      "a verified saved binding does not make its Source caller-selectable",
    );
    // A saved selection may become stale when its Driver release changes. Simulate that
    // persisted prior release and require capabilities to stop claiming a verified binding.
    const setSavedRelease = (release: string) =>
      pool.query(
        `UPDATE occ.agents SET plugins=jsonb_set(plugins, ARRAY[$1, 'releaseSha256'], to_jsonb($2::text), false)
       WHERE namespace_id=$3 AND id=$4`,
        [slack.id, release, namespaceId, agentId],
      );
    await setSavedRelease("0".repeat(64));
    const staleCapabilities = await memberRequest("GET", "/plugins/capabilities");
    assert.equal(staleCapabilities.statusCode, 200, staleCapabilities.body);
    assert.equal(
      staleCapabilities
        .json()
        .data.credentialSlots.find(
          (item: { pluginId: string; id: string }) =>
            item.pluginId === slack.id && item.id === slack.slotId,
        ).boundSourceId,
      undefined,
    );
    // A stale saved release cannot delegate the Agent's Source grant for authenticated discovery.
    peerMethods.length = 0;
    const staleTools = await discoverSlack(sourceId);
    assert.equal(staleTools.statusCode, 403);
    assert.deepEqual(peerMethods, [], "a stale saved binding cannot reach the MCP peer");
    await setSavedRelease(slack.digest);
    assert.deepEqual(
      delegatedTools.json().data.tools.map((tool: { name: string }) => tool.name),
      slackToolNames,
    );
    const updated = await memberPatch({ configurationId, pluginApprovers: [] });
    assert.equal(updated.statusCode, 200, updated.body);
    const savedBoth = await inject("GET", url, undefined, app);
    assert.equal(savedBoth.statusCode, 200, savedBoth.body);
    assert.deepEqual(savedBoth.json().data.pluginApprovers, []);
    assert.deepEqual(savedBoth.json().data.plugins, plugins);
    assert.deepEqual(savedBoth.json().data.credentialSources, explicit);
    for (const selectedId of [googleSource.id, graphSource.id, sourceId]) {
      const grants = await pool.query(
        `SELECT r.permissions FROM occ.iam_access_bindings b JOIN occ.iam_roles r ON b.role_id=r.id
         WHERE b.namespace_id=$1 AND b.identity_subject_id=$2 AND b.resource_kind='credential_source' AND b.resource_id=$3`,
        [namespaceId, agent.json().data.servicePrincipalId, selectedId],
      );
      assert.deepEqual(grants.rows, [
        { permissions: [{ action: "operate", resourceKind: "credential_source" }] },
      ]);
    }
    const networking = `${url}/sandbox-policy/networking`;
    const editing = await inject("PATCH", `${networking}/editing`, { enabled: true }, app);
    assert.equal(editing.statusCode, 200, editing.body);
    const network = await inject(
      "PUT",
      networking,
      { expectedVersion: 1, additions: [modelGrant, publicStorage] },
      app,
    );
    assert.equal(network.statusCode, 200, network.body);

    // The wildcard delegates public storage access. The exact Plugin routes
    // need independent authority because their names can resolve privately.
    const wildcardOnly = await inject("POST", `${url}/deploy`, {}, app);
    assert.equal(wildcardOnly.statusCode, 409, wildcardOnly.body);
    assert.match(wildcardOnly.json().error.message, /exact Plugin destination/);
    const discovery = { host: "www.googleapis.com", port: 443, path: "/discovery/v1/apis" };
    await native.updateInstallationSandboxNetworkPolicyCeiling(principal.id, delegated.version, [
      ...delegated.rules,
      ...[new URL(mailUrl).host, new URL(driveUrl).host, discovery.host].map((host, index) => ({
        id: `google-plugin-${index}`,
        binary: google.binaryPath,
        host,
        ports: modelGrant.ports,
      })),
    ]);

    // Exercise the same API and admission path with alternative declarations from
    // the trusted Plugin Driver. The caller cannot choose a different header.
    const override = await inject(
      "POST",
      `${url}/deploy`,
      { presentation: { header: "x-api-key" } },
      app,
    );
    assert.equal(override.statusCode, 400, override.body);
    const describeDeployment = realPluginDriver.describeDeployment.bind(realPluginDriver);
    let header: string | undefined;
    const mock = t.mock.method(
      realPluginDriver,
      "describeDeployment",
      async (input: Parameters<typeof describeDeployment>[0]) => {
        const description = structuredClone(await describeDeployment(input));
        for (const account of Object.values(description.credentials.account ?? {})) {
          for (const rule of account.requests) {
            Reflect.set(rule, "presentation", header === undefined ? undefined : { header });
          }
        }
        return description;
      },
    );
    for (header of [undefined, "invalid header", "x-api-key"]) {
      const rejected = await inject("POST", `${url}/deploy`, {}, app);
      assert.equal(rejected.statusCode, 409, rejected.body);
    }
    header = "Authorization";
    const deployed = await inject("POST", `${url}/deploy`, {}, app);
    assert.equal(deployed.statusCode, 202, deployed.body);
    mock.mock.restore();
    const revisionId = deployed.json().data.id;
    const readRevision = (id: string) =>
      state.read((view) => view.revisions.findRevision(namespaceId, agentId, id));
    const revision = await readRevision(revisionId);
    assert.ok(revision?.credentialDeployment);
    const deployment = revision.credentialDeployment;
    assert.deepEqual(
      new Set(revision.credentialSources),
      new Set([
        { sourceId: modelId, sourceType: "static", tokenServiceInstanceId: instanceId },
        {
          sourceId: graphSource.id,
          sourceType: "oauth2-refresh-token",
          tokenServiceInstanceId: instanceId,
          connectionTemplate: { id: graphTemplateId, version: 1 },
        },
        {
          sourceId: googleSource.id,
          sourceType: "oauth2-refresh-token",
          tokenServiceInstanceId: instanceId,
          connectionTemplate: { id: googleTemplate.id, version: googleTemplate.current.version },
        },
        {
          sourceId,
          sourceType: "oauth2-refresh-token",
          tokenServiceInstanceId: instanceId,
          connectionTemplate: { id: connectionTemplateId, version: admittedSlackVersion },
        },
      ]),
    );
    assert.deepEqual(revision.plugins?.plugins, plugins);
    assert.equal(deployment.bindings.length, 5);
    const graphPolicies: DeploymentRequestPolicy[] = [
      ...["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"].map(
        (method): DeploymentRequestPolicy => ({ type: "http", method, path: calendar.path }),
      ),
      { type: "http", method: "GET", path: inbox.path },
    ];
    for (const [selectedId, plugin, requirement, environment, endpoint, binary, toolName] of [
      [
        sourceId,
        slack,
        "account",
        "SLACK_MCP_TOKEN",
        slack.endpoint,
        slack.binaryPath,
        "slack_search_public",
      ],
      [
        googleSource.id,
        google,
        "gmail",
        "GMAIL_MCP_TOKEN",
        { host: "gmailmcp.googleapis.com", path: "/mcp/v1" },
        "/usr/local/bin/node",
        "get_message",
      ],
      [
        googleSource.id,
        google,
        "drive",
        "DRIVE_MCP_TOKEN",
        { host: "drivemcp.googleapis.com", path: "/mcp/v1" },
        "/usr/local/bin/node",
        "search_files",
      ],
      [graphSource.id, graph, "account", "MICROSOFT_GRAPH_TOKEN", calendar, "/**", undefined],
    ] as const) {
      const binding = deployment.bindings.find(
        ({ sourceRef, consumer }) =>
          sourceRef.id === selectedId &&
          consumer.kind === "plugin" &&
          consumer.requirement === requirement,
      );
      assert.ok(binding);
      assert.deepEqual(binding.consumer, {
        kind: "plugin",
        pluginId: plugin.id,
        requirement,
        connection: "default",
      });
      assert.deepEqual(binding.projection, { environment });
      const injection = binding.injectionPolicy;
      // Separate bindings for the same Source must retain their own endpoints and tools.
      let policies: DeploymentRequestPolicy[];
      if (toolName !== undefined) {
        policies = [
          ...["ping", "initialize", "notifications/initialized", "tools/list"].map(
            (method): DeploymentRequestPolicy => ({ type: "mcp", method, path: endpoint.path }),
          ),
          {
            type: "mcp",
            method: "tools/call",
            toolName,
            path: endpoint.path,
          },
        ];
      } else {
        policies = graphPolicies;
      }
      assert.deepEqual(
        new Set(injection.allowedRequests),
        new Set(
          policies.map((requestPolicy) => ({
            presentation: { header: "authorization" },
            binary,
            host: endpoint.host,
            ports: modelGrant.ports,
            requestPolicy,
          })),
        ),
      );
    }
    // The network and credential policies must agree. An unrestricted calendar
    // destination must not enable inbox writes or access to other Graph paths.
    assert.deepEqual(
      new Set(deployment.networkAccessPolicy.allowed.filter(({ host }) => host === calendar.host)),
      new Set(
        graphPolicies.map((requestPolicy) => ({
          binary: "/**",
          host: calendar.host,
          ports: modelGrant.ports,
          requestPolicy,
        })),
      ),
    );
    const graphRoutes = compileOpenShellCredentialPolicy(deployment).credentialRoutes.filter(
      ({ host }) => host === calendar.host,
    );
    assert.deepEqual(
      new Set(graphRoutes.flatMap((route) => route.rules.map(({ allow }) => allow))),
      new Set(graphPolicies.map(({ method, path }) => ({ method, path }))),
    );
    const modelBinding = deployment.bindings.find(({ sourceRef }) => sourceRef.id === modelId);
    assert.deepEqual(modelBinding?.consumer, { kind: "model", providerId: "openai" });
    assert.ok(
      deployment.networkAccessPolicy.allowed.some(
        ({ host, requestPolicy }) => host === publicStorage.host && requestPolicy === undefined,
      ),
    );
    assert.ok(
      deployment.bindings.every(({ injectionPolicy }) =>
        injectionPolicy.allowedRequests.every(({ host }) => host !== publicStorage.host),
      ),
    );

    // The revision includes Slack, but the Worker has not selected it as active yet.
    const prematureWithdrawal = await inject(
      "POST",
      `${url}/credential-sources/${sourceId}/withdraw`,
      undefined,
      app,
    );
    assert.equal(prematureWithdrawal.statusCode, 409, prematureWithdrawal.body);
    assert.deepEqual(gatewayCalls, expectedRetirement);
    assert.match(prematureWithdrawal.json().error.message, /no active revision to withdraw/i);
    assert.equal(
      await state.read((view) =>
        view.credentialSources.findCredentialWithdrawal(namespaceId, revisionId, sourceId),
      ),
      undefined,
    );

    // Changing the manual Template affects only the next revision. The same
    // Graph grant can now read the inbox subtree but cannot modify calendar events.
    const narrowed = await inject("PATCH", "/connection-templates/" + graphTemplateId, {
      ...graphSettings,
      destinations: [{ ...inbox, path: inbox.path + "/**", methods: ["GET"] }],
    });
    assert.equal(narrowed.statusCode, 200, narrowed.body);
    const redeployed = await inject("POST", `${url}/deploy`, {}, app);
    assert.equal(redeployed.statusCode, 202, redeployed.body);
    const next = await readRevision(redeployed.json().data.id);
    assert.ok(next?.credentialDeployment);
    assert.notEqual(next.id, revisionId);
    assert.deepEqual(
      next.credentialSources?.find(({ sourceId }) => sourceId === graphSource.id)
        ?.connectionTemplate,
      { id: graphTemplateId, version: 2 },
    );
    assert.deepEqual(
      next.credentialDeployment.bindings
        .flatMap(({ injectionPolicy }) => injectionPolicy.allowedRequests)
        .filter(({ host }) => host === calendar.host)
        .map(({ requestPolicy }) => requestPolicy),
      [{ type: "http", method: "GET", path: inbox.path + "/**" }],
    );
    const googleSourcePath = `${path}/credential-sources/${googleSource.id}`;
    const readGoogle = await inject("GET", googleSourcePath);
    assert.equal(readGoogle.statusCode, 200, readGoogle.body);
    const consent = readGoogle.json().data.consent;
    assert.equal(consent.version, 1);
    assert.equal(consent.issuer, issuer);
    assert.equal(consent.oauthClientId, googleClientId);
    assert.deepEqual(consent.grantedScopes, googleScopes);
    const frozen = await readRevision(revisionId);
    assert.deepEqual(frozen?.credentialSources, revision.credentialSources);
    assert.deepEqual(frozen?.credentialDeployment, deployment);

    // A different server is absent from the bundled catalog. Publish its descriptor and
    // skill, then resolve a real TokenService Source for just this endpoint through the API.
    const publishImport = async (
      version: string,
      options: Parameters<typeof importedPluginPackage>[2],
    ) => {
      const archiveBase64 = await importedPluginPackage(t, "marker-only-in-the-archive", {
        ...options,
        version,
      });
      const releases = `${path}/plugin-releases`;
      const preview = await inject("POST", `${releases}/preview`, { archiveBase64 }, app);
      assert.equal(preview.statusCode, 200, preview.body);
      const { digest, archiveSha256 } = preview.json().data;
      const body = { archiveBase64, digest, archiveSha256 };
      const published = await inject("POST", releases, body, app);
      assert.equal(published.statusCode, 200, published.body);
      return { digest, id: `occ-plugin:import-probe@${version}`, body };
    };
    const custom = await publishImport("1.0.0", { mcpUrl: importedUrl });
    const customTemplate = await inject(
      "POST",
      "/connection-templates",
      {
        namespaceId,
        displayName: "Custom hosted server",
        mode: "static",
        destinations: [{ methods: ["POST"], host: importedHost, port: 443, path: "/mcp" }],
      },
      app,
    );
    assert.equal(customTemplate.statusCode, 201, customTemplate.body);
    const registered = await inject(
      "POST",
      `${path}/credential-sources`,
      {
        name: "Imported MCP account",
        type: "static",
        connectionTemplateId: customTemplate.json().data.id,
        secret: importedSecret,
      },
      app,
    );
    assert.equal(registered.statusCode, 201, registered.body);
    const importedSourceId = registered.json().data.id;
    const customAgent = await inject(
      "POST",
      `${path}/agents`,
      {
        name: "Imported package",
        executionMode: "dedicated",
        configurationId,
        harnessAuth: { method: "credential_source", sourceId: modelId },
        credentialSources: explicit,
      },
      app,
    );
    assert.equal(customAgent.statusCode, 201, customAgent.body);
    const customId = customAgent.json().data.id;
    const customPath = `${path}/agents/${customId}`;
    const capabilities = await inject("GET", `${customPath}/plugins/capabilities`, undefined, app);
    assert.equal(capabilities.statusCode, 200, capabilities.body);
    const importedSlot = capabilities
      .json()
      .data.credentialSlots.find(
        (item: { pluginId: string; id: string }) =>
          item.pluginId === custom.id && item.id === "probe",
      );
    assert.ok(importedSlot);
    assert.deepEqual(
      importedSlot.sources.map((value: { id: string }) => value.id),
      [importedSourceId],
    );
    const readImported = (id: string, selectedSource: string, slot = "probe") =>
      inject(
        "POST",
        `${customPath}/plugins/details`,
        {
          pluginId: id,
          managedConnection: { slot, sourceId: selectedSource },
        },
        app,
      );
    const wrongAccount = await readImported(custom.id, sourceId);
    assert.equal(wrongAccount.statusCode, 409, wrongAccount.body);
    assert.equal(importedMethods.length, 0, "a mismatched account cannot reach the imported host");
    const discovered = await readImported(custom.id, importedSourceId);
    assert.equal(discovered.statusCode, 200, discovered.body);
    assert.deepEqual(
      discovered.json().data.tools.map((tool: { name: string }) => tool.name),
      ["get_allowed", "get_denied"],
    );
    assert.ok(importedMethods.includes("POST"));
    assert.equal(discovered.body.includes(importedSecret), false);
    const selectedImport = (digest: string, selectedSource: string, name: string) => ({
      enabled: true,
      releaseSha256: digest,
      driverPolicy: { servers: { probe: { sourceId: selectedSource, tools: { [name]: {} } } } },
    });
    const saveImport = (pluginId: string, digest: string, source: string, name: string) =>
      inject(
        "PATCH",
        customPath,
        {
          configurationId,
          plugins: { [pluginId]: selectedImport(digest, source, name) },
        },
        app,
      );
    const badDigest = await saveImport(custom.id, "0".repeat(64), importedSourceId, "get_allowed");
    assert.equal(badDigest.statusCode, 400, badDigest.body);
    const wrongDestination = await saveImport(custom.id, custom.digest, sourceId, "get_allowed");
    assert.equal(wrongDestination.statusCode, 400, wrongDestination.body);
    const bound = await saveImport(custom.id, custom.digest, importedSourceId, "get_allowed");
    assert.equal(bound.statusCode, 200, bound.body);
    assert.equal(bound.body.includes(importedSecret), false);
    const customNetworking = `${customPath}/sandbox-policy/networking`;
    const enable = await inject("PATCH", `${customNetworking}/editing`, { enabled: true }, app);
    assert.equal(enable.statusCode, 200, enable.body);
    const managedNetwork = await inject(
      "PUT",
      customNetworking,
      {
        expectedVersion: 1,
        additions: [modelGrant],
      },
      app,
    );
    assert.equal(managedNetwork.statusCode, 200, managedNetwork.body);
    const deployImport = async (agentId = customId) => {
      const accepted = await inject("POST", `${path}/agents/${agentId}/deploy`, {}, app);
      assert.equal(accepted.statusCode, 202, accepted.body);
      const persisted = await state.read((view) =>
        view.revisions.findRevision(namespaceId, agentId, accepted.json().data.id),
      );
      assert.ok(persisted?.credentialDeployment);
      return persisted;
    };
    const selectedRevision = await deployImport();
    assert.equal(selectedRevision.plugins?.importedReleases?.[custom.id]?.digest, custom.digest);
    assert.equal(JSON.stringify(selectedRevision).includes("contentBase64"), false);
    assert.equal(JSON.stringify(selectedRevision).includes(importedSecret), false);
    const managedBinding = selectedRevision.credentialDeployment!.bindings.find(
      (binding) => binding.sourceRef.id === importedSourceId,
    );
    assert.ok(managedBinding);
    assert.equal(managedBinding.consumer.kind, "plugin");
    const importRules = managedBinding.injectionPolicy.allowedRequests;
    assert.ok(importRules?.length);
    const admittedCalls = importRules.filter(
      (rule) => rule.requestPolicy?.type === "mcp" && rule.requestPolicy.method === "tools/call",
    );
    assert.equal(admittedCalls.length, 1);
    assert.equal(admittedCalls[0]!.host, importedHost);
    const expectedCall = {
      type: "mcp",
      path: "/mcp",
      method: "tools/call",
      toolName: "get_allowed",
    };
    assert.deepEqual(admittedCalls[0]!.requestPolicy, expectedCall);

    const endpoint = { host: importedHost, port: 443, path: "/mcp" };
    const assertMcpRefused = async (id: string) => {
      const before = importedMethods.length;
      const denied = await readImported(custom.id, id);
      assert.equal(denied.statusCode, 409, denied.body);
      assert.equal(importedMethods.length, before);
    };
    const assertPostOnlyMcp = async (id: string, bearer: string) => {
      const before = importedMethods.length;
      expectedImportedBearer = bearer;
      const tools = await readImported(custom.id, id);
      expectedImportedBearer = importedSecret;
      assert.equal(tools.statusCode, 200, tools.body);
      assert.deepEqual(new Set(importedMethods.slice(before)), new Set(["POST"]));
      const saved = await saveImport(custom.id, custom.digest, id, "get_allowed");
      assert.equal(saved.statusCode, 200, saved.body);
      const revision = await deployImport();
      const binding = revision.credentialDeployment!.bindings.find(
        ({ sourceRef }) => sourceRef.id === id,
      );
      assert.deepEqual(binding?.injectionPolicy.allowedRequests, importRules);
      assert.equal(JSON.stringify(revision).includes(bearer), false);
    };
    await t.test(
      "JWT Bearer discovery and deployment require MCP POST on both approved Template versions",
      async (scenario) => {
        const signer = await loopbackOAuthIssuer(scenario);
        const bearer = randomUUID();
        signer.setTokenHandler(({ parameters }) =>
          verifiedJwtClaims(parameters, sharedRsaKeyPair("mcp").publicKey)
            ? Response.json({ access_token: bearer, token_type: "Bearer", expires_in: 3600 })
            : Response.json({ error: "invalid_grant" }, { status: 400 }),
        );
        const create = async (url: string, body: object) => {
          const response = await inject("POST", url, body, app);
          assert.equal(response.statusCode, 201, response.body);
          return response.json().data;
        };
        const settings = (methods?: string[]) => ({
          mode: "oauth",
          oauthMetadata: {
            setup: "manual",
            grantType: "jwt_bearer",
            tokenUrl: signer.tokenUrl,
            audience: signer.tokenUrl,
            subjectMode: "omit",
            scopePlacement: "jwt",
            scopes: ["tools.read"],
          },
          destinations: [{ ...endpoint, methods }],
        });
        const approved = await create("/connection-templates", {
          namespaceId,
          displayName: "Signed MCP requests",
          ...settings(["POST"]),
        });
        const enroll = async (version: number) => {
          const client = await create("/credential-clients", {
            kind: "oauth2-signing",
            namespaceId,
            displayName: "MCP signing account " + version,
            issuer: "tools",
            privateKey: sharedRsaPrivateKeyPem("mcp").toString(),
            connectionTemplateId: approved.id,
            connectionTemplateVersion: version,
          });
          return create(`${path}/credential-sources`, {
            type: "oauth2-jwt-bearer",
            name: "Signed MCP account " + version,
            connectionTemplateId: approved.id,
            clientId: client.id,
          });
        };
        const changeMethods = async (methods?: string[]) => {
          const changed = await inject(
            "PATCH",
            "/connection-templates/" + approved.id,
            settings(methods),
            app,
          );
          assert.equal(changed.statusCode, 200, changed.body);
          return changed.json().data.current.version;
        };
        // Editing the Template cannot add session reads or deletion to the signing grant.
        const account = await enroll(approved.current.version);
        await changeMethods(["POST", "GET", "DELETE"]);
        await assertPostOnlyMcp(account.id, bearer);
        // Omission on either side permits Plugin-declared HTTP operations, never MCP.
        const omitted = await changeMethods();
        await assertMcpRefused(account.id);
        const httpOnly = await enroll(omitted);
        await changeMethods(["POST"]);
        await assertMcpRefused(httpOnly.id);
      },
    );

    await t.test(
      "WIF must allow POST to the MCP server before discovery and deployment",
      async (scenario) => {
        const serviceAccountEmail = "tools@project.iam.gserviceaccount.com";
        const federation = await googleWorkloadIdentity(scenario, serviceAccountEmail, googleToken);
        await federation.projectToken();
        const mode = "gcp-workload-identity";
        const template = await inject(
          "POST",
          "/connection-templates",
          {
            namespaceId,
            displayName: "Hosted MCP service account",
            mode,
            // Neither GET on the right path nor POST on a sibling grants discovery.
            destinations: [
              { ...endpoint, methods: ["GET"] },
              { ...endpoint, path: "/other", methods: ["POST"] },
            ],
          },
          app,
        );
        assert.equal(template.statusCode, 201, template.body);
        const connectionTemplateId = template.json().data.id;
        const enrolled = await inject(
          "POST",
          `${path}/credential-sources`,
          {
            type: mode,
            name: "MCP service account",
            connectionTemplateId,
            serviceAccountEmail,
          },
          app,
        );
        assert.equal(enrolled.statusCode, 201, enrolled.body);
        const wifId = enrolled.json().data.id;
        await assertMcpRefused(wifId);

        const allowed = await inject(
          "PATCH",
          "/connection-templates/" + connectionTemplateId,
          {
            mode,
            destinations: [{ ...endpoint, methods: ["POST"] }],
          },
          app,
        );
        assert.equal(allowed.statusCode, 200, allowed.body);
        await assertPostOnlyMcp(wifId, federation.tokens[0]!);
      },
    );

    // MCP-only release bound to an OAuth Source also passes through the imported catalog.
    // Using a known provider URL here checks OAuth binding, while the earlier static case
    // ensures that a server absent from every bundled plugin is deployable.
    const oauthImport = await publishImport("1.0.1", { mcpUrl: slack.url, skillName: null });
    const oauthTools = await readImported(oauthImport.id, sourceId);
    assert.equal(oauthTools.statusCode, 200, oauthTools.body);
    assert.equal(oauthTools.json().data.selectableWithoutTools, false);
    assert.ok(
      oauthTools
        .json()
        .data.tools.some((tool: { name: string }) => tool.name === "slack_search_public"),
    );
    const switched = await saveImport(
      oauthImport.id,
      oauthImport.digest,
      sourceId,
      "slack_search_public",
    );
    assert.equal(switched.statusCode, 200, switched.body);
    const updatedImport = await deployImport();
    assert.ok(
      updatedImport.credentialDeployment!.bindings.some(
        (binding) => binding.sourceRef.id === sourceId,
      ),
    );
    assert.ok(
      !updatedImport.credentialDeployment!.bindings.some(
        (binding) => binding.sourceRef.id === importedSourceId,
      ),
    );
    const prior = await state.read((view) =>
      view.revisions.findRevision(namespaceId, customId, selectedRevision.id),
    );
    assert.deepEqual(prior?.credentialDeployment, selectedRevision.credentialDeployment);

    // The editor has no personal operate grant for either Source. Revoking the
    // Agent's grant for one server must not also hide or revoke the other.
    const pair = await publishImport("1.0.2", {
      mcpUrl: importedUrl,
      skillName: null,
      secondMcpUrl: slack.url,
    });
    const paired = await inject(
      "PATCH",
      customPath,
      {
        configurationId,
        plugins: {
          [pair.id]: {
            enabled: true,
            releaseSha256: pair.digest,
            driverPolicy: {
              servers: {
                probe: { sourceId: importedSourceId, tools: { get_allowed: {} } },
                secondary: { sourceId, tools: { slack_search_public: {} } },
              },
            },
          },
        },
      },
      app,
    );
    assert.equal(paired.statusCode, 200, paired.body);
    await grant("agent", customId);
    const discoverPair = (slot: string, source: string) =>
      memberRequest(
        "POST",
        "/plugins/details",
        { pluginId: pair.id, managedConnection: { slot, sourceId: source } },
        customPath,
      );
    const savedPair = async () => {
      const response = await memberRequest("GET", "/plugins/capabilities", undefined, customPath);
      assert.equal(response.statusCode, 200, response.body);
      const slots: { pluginId: string; id: string; boundSourceId?: string }[] =
        response.json().data.credentialSlots;
      return Object.fromEntries(
        slots
          .filter((item) => item.pluginId === pair.id)
          .map((item) => [item.id, item.boundSourceId]),
      );
    };
    assert.deepEqual(await savedPair(), { probe: importedSourceId, secondary: sourceId });
    const beforeRevocation = await discoverPair("secondary", sourceId);
    assert.equal(beforeRevocation.statusCode, 200, beforeRevocation.body);
    const secondaryGrant = await pool.query(
      `SELECT id FROM occ.iam_access_bindings
       WHERE namespace_id=$1 AND identity_subject_id=$2
         AND resource_kind='credential_source' AND resource_id=$3`,
      [namespaceId, customAgent.json().data.servicePrincipalId, sourceId],
    );
    assert.equal(secondaryGrant.rowCount, 1);
    const revokedSecondary = await inject(
      "DELETE",
      `${path}/iam/access-bindings/${secondaryGrant.rows[0]!.id}`,
      undefined,
      app,
    );
    assert.equal(revokedSecondary.statusCode, 204, revokedSecondary.body);
    assert.deepEqual(await savedPair(), { probe: importedSourceId, secondary: undefined });
    const stillAuthorized = await discoverPair("probe", importedSourceId);
    assert.equal(stillAuthorized.statusCode, 200, stillAuthorized.body);
    assert.deepEqual(
      stillAuthorized.json().data.tools.map((tool: { name: string }) => tool.name),
      ["get_allowed", "get_denied"],
    );
    const callsBeforeDenial = peerMethods.length;
    const lostAccess = await discoverPair("secondary", sourceId);
    assert.equal(lostAccess.statusCode, 403, lostAccess.body);
    assert.equal(
      peerMethods.length,
      callsBeforeDenial,
      "revoked discovery must not reach the peer",
    );
    const callsBeforeUnselected = importedMethods.length;
    const unselectedRelease = await memberRequest(
      "POST",
      "/plugins/details",
      { pluginId: custom.id, managedConnection: { slot: "probe", sourceId: importedSourceId } },
      customPath,
    );
    assert.equal(unselectedRelease.statusCode, 403, unselectedRelease.body);
    assert.equal(
      importedMethods.length,
      callsBeforeUnselected,
      "an old release cannot reuse a saved grant",
    );

    await t.test(
      "Codex filters releases and routes only selected tools for bundled and imported MCPs",
      async () => {
        // Native Codex reads the published skill directly, outside the Gateway read limit.
        const mixed = await publishImport("1.0.4", {
          mcpUrl: importedUrl,
          executable: false,
          referencePages: ["x".repeat(256 * 1024 + 1)],
        });
        await publishImport("1.0.5", {
          mcpUrl: importedUrl,
          executable: false,
          referencePages: ["binary\0companion"],
        });
        const configuration = await inject("POST", `${path}/configurations`, {
          kind: "agent",
          values: createHarnessConfiguration("codex", "gpt-5.1"),
        });
        assert.equal(configuration.statusCode, 201, configuration.body);
        const plugins = {
          ...selectSlack(sourceId).plugins,
          [google.id]: googleSelection,
          [mixed.id]: selectedImport(mixed.digest, importedSourceId, "get_allowed"),
        };
        const created = await inject(
          "POST",
          `${path}/agents`,
          {
            name: "Codex report reader",
            executionMode: "dedicated",
            configurationId: configuration.json().data.id,
            harnessAuth: { method: "credential_source", sourceId: modelId },
            credentialSources: explicit,
            plugins,
          },
          app,
        );
        assert.equal(created.statusCode, 201, created.body);
        const id = created.json().data.id;
        // The editor has no personal Slack grant. Discovery must use the saved Agent binding.
        await grant("agent", id);
        const details = await discoverSlack(sourceId, `${path}/agents/${id}`);
        assert.equal(details.statusCode, 200, details.body);
        assert.deepEqual(details.json().data.tools, delegatedTools.json().data.tools);
        assert.equal(details.json().data.selectableWithoutTools, false);
        // Publishing different components under the same ID would conflict with the Namespace.
        const subset = {
          archiveBase64: mixed.body.archiveBase64,
          components: { skills: [], mcpServers: ["probe"] },
        };
        const preview = await inject("POST", "/plugin-releases/preview", subset, app);
        assert.equal(preview.statusCode, 200, preview.body);
        const { id: pluginId, digest, archiveSha256 } = preview.json().data;
        assert.equal(pluginId, mixed.id);
        assert.notEqual(digest, mixed.digest);
        const publishSubset = () =>
          inject("POST", "/plugin-releases", { ...subset, digest, archiveSha256 }, app);
        assert.equal((await publishSubset()).statusCode, 409);

        // The same digest in both scopes appears once. Removing the local copy
        // before deployment forces admission to load the Installation release.
        const presentation = {
          displayName: "Probe",
          logoDark: "data:image/png;base64,AA==",
          sourceUrl: "https://github.com/example/plugins/tree/" + "a".repeat(40),
        };
        await state.transact(async ({ pluginReleases }) => {
          const local = await pluginReleases.findPublished(namespaceId, mixed.id);
          assert.ok(local);
          await pluginReleases.publish(null, principal.id, { ...local, presentation });
        });
        const publishShared = () => inject("POST", "/plugin-releases", mixed.body, app);
        assert.equal((await publishShared()).statusCode, 200);
        const listed = await inject(
          "POST",
          `${path}/agents/${id}/plugins`,
          { catalog: "namespace" },
          app,
        );
        assert.equal(listed.statusCode, 200, listed.body);
        const entries = listed.json().data.plugins;
        assert.deepEqual(
          entries.map(({ id }: { id: string }) => id).sort(),
          [mixed.id, oauthImport.id, pair.id].sort(),
        );
        for (const entry of entries) {
          assert.equal(entry.selectableWithoutTools, entry.id === mixed.id);
        }

        const removed = await inject(
          "DELETE",
          `${path}/plugin-releases/${mixed.digest}`,
          undefined,
          app,
        );
        assert.equal(removed.statusCode, 204, removed.body);
        const material = await state.read(async ({ pluginReleases }) => {
          assert.equal(await pluginReleases.findPublished(namespaceId, mixed.id), undefined);
          const shared = await pluginReleases.findPublished(null, mixed.id);
          assert.deepEqual(shared?.presentation, presentation);
          const catalog = await pluginReleases.list(namespaceId, undefined, true);
          const summary = catalog.find(({ digest }) => digest === mixed.digest);
          assert.ok(summary?.skills.length);
          assert.equal(summary.sourceLabel, "example/plugins");
          assert.equal(summary.logo, undefined);
          const delivery = await pluginReleases.findPinned(namespaceId, mixed.digest);
          assert.ok(delivery);
          assert.equal(delivery.presentation, undefined);
          // A Namespace without a local pin must read the Installation copy, too.
          assert.deepEqual(await pluginReleases.findPinned(randomUUID(), mixed.digest), delivery);
          return delivery;
        });
        // Earlier controllers retained full Namespace packages without a catalog summary.
        const other = await inject("POST", "/namespaces", { name: `Retained ${randomUUID()}` });
        assert.equal(other.statusCode, 201, other.body);
        const retained = other.json().data.id;
        await pool.query(
          `INSERT INTO occ.plugin_releases (namespace_id, digest, actor_id, document, published)
           VALUES ($1, $2, $3, $4, false)`,
          [retained, mixed.digest, principal.id, material],
        );
        const pin = await state.read(({ pluginReleases }) =>
          pluginReleases.findPinned(retained, mixed.digest),
        );
        assert.deepEqual(pin, material);
        const revision = await deployImport(id);
        assert.equal(revision.plugins?.driver.id, "occ-plugin");
        assert.deepEqual(revision.plugins?.plugins, plugins);
        const { bindings } = revision.credentialDeployment!;
        const pluginBindings = bindings.filter(({ consumer }) => consumer.kind === "plugin");
        assert.equal(pluginBindings.length, 4);
        for (const [account, requirement, host, policy] of [
          [importedSourceId, "probe", importedHost, expectedCall],
          [
            googleSource.id,
            "gmail",
            "gmailmcp.googleapis.com",
            { ...expectedCall, path: "/mcp/v1", toolName: "get_message" },
          ],
          [
            googleSource.id,
            "drive",
            "drivemcp.googleapis.com",
            { ...expectedCall, path: "/mcp/v1", toolName: "search_files" },
          ],
          [
            sourceId,
            slack.slotId,
            slack.endpoint.host,
            { ...expectedCall, path: slack.endpoint.path, toolName: "slack_search_public" },
          ],
        ] as const) {
          const binding = pluginBindings.find(
            ({ sourceRef, consumer }) =>
              sourceRef.id === account &&
              consumer.kind === "plugin" &&
              consumer.requirement === requirement,
          );
          assert.ok(binding);
          const rules = binding.injectionPolicy.allowedRequests;
          const calls = rules?.filter(
            ({ requestPolicy }) => requestPolicy?.method === "tools/call",
          );
          assert.ok(calls);
          assert.deepEqual(
            calls.map(({ binary }) => binary).sort(),
            [...OPEN_SHELL_CODEX_BINARIES].sort(),
          );
          for (const call of calls) {
            assert.equal(call.host, host);
            assert.deepEqual(call.requestPolicy, policy);
          }
        }
        assert.equal(JSON.stringify(revision).includes(importedSecret), false);

        // Turning off the last tool leaves the saved account available for editing.
        // The new revision must not project the account or discard the skill.
        const off = selectedImport(mixed.digest, importedSourceId, "get_allowed");
        off.driverPolicy.servers.probe.tools = {};
        const edited = await inject(
          "PATCH",
          `${path}/agents/${id}`,
          {
            configurationId: configuration.json().data.id,
            plugins: { ...plugins, [mixed.id]: off },
          },
          app,
        );
        assert.equal(edited.statusCode, 200, edited.body);
        assert.deepEqual(edited.json().data.plugins[mixed.id], off);
        const withoutTools = await deployImport(id);
        assert.deepEqual(withoutTools.plugins?.plugins, {
          ...plugins,
          [mixed.id]: { enabled: true, releaseSha256: mixed.digest },
        });
        assert.equal(withoutTools.plugins?.importedReleases?.[mixed.id]?.digest, mixed.digest);
        assert.ok(
          withoutTools.credentialDeployment?.bindings.some(
            ({ consumer, sourceRef }) => consumer.kind === "plugin" && sourceRef.id === sourceId,
          ),
        );
        assert.ok(!JSON.stringify(withoutTools).includes(importedSourceId));

        // An existing revision can still load its pin after both publications disappear.
        const hidden = await inject("DELETE", "/plugin-releases/" + mixed.digest, undefined, app);
        assert.equal(hidden.statusCode, 204, hidden.body);
        await state.read(async ({ pluginReleases }) => {
          assert.equal(await pluginReleases.findPublished(null, mixed.id), undefined);
          const pinned = await pluginReleases.findPinned(namespaceId, mixed.digest);
          assert.equal(pinned?.archiveSha256, mixed.body.archiveSha256);
        });
        assert.equal((await publishSubset()).statusCode, 409);
        assert.equal((await publishShared()).statusCode, 200);
        // The application role can restore publication, but cannot replace the pinned package.
        await assert.rejects(
          pool.query("UPDATE occ.plugin_releases SET document = document WHERE digest = $1", [
            mixed.digest,
          ]),
          { code: "42501" },
        );
        const restored = await state.read(({ pluginReleases }) => pluginReleases.listScope(null));
        assert.equal(restored.length, 1);
        const [entry] = restored;
        assert.ok(entry);
        assert.equal(entry.digest, mixed.digest);
        assert.equal(entry.logo, presentation.logoDark);
        assert.equal(entry.sourceLabel, "example/plugins");
        assert.deepEqual(
          entry.skills.map(({ name }) => name),
          ["import-probe"],
        );
        assert.equal("presentation" in entry, false);

        // The later retirement check must see only queued revisions, with no saved selections.
        const cleared = await inject(
          "PATCH",
          `${path}/agents/${id}`,
          {
            configurationId: configuration.json().data.id,
            plugins: {},
          },
          app,
        );
        assert.equal(cleared.statusCode, 200, cleared.body);
      },
    );

    // An imported release can use one account for two approved servers.
    const sharedRelease = await publishImport("1.0.3", {
      mcpUrl: mailUrl,
      skillName: null,
      secondMcpUrl: driveUrl,
    });
    const mailRow = { serverUrl: mailUrl, scopes: ["read", "read_mail"] };
    const driveRow = { serverUrl: driveUrl, scopes: ["read", "read_drive"] };
    const settings = {
      namespaceId,
      displayName: "Shared account",
      mode: "oauth",
      oauthMetadata: {
        issuer,
        grantType: "authorization_code",
        setup: "mcp_discovery",
        authorizationParameters: googleExample.oauthMetadata.authorizationParameters,
      },
    };
    // Each server must advertise the chosen issuer and its requested scopes.
    for (const [incompatible, path] of [
      [{ serverUrl: slack.url, scopes: [scope] }, "/oauthMetadata/issuer"],
      [{ serverUrl: importedUrl, scopes: ["unadvertised"] }, "/oauthMetadata/mcpServers/1/scopes"],
    ] as const) {
      const invalid = await inject("POST", "/connection-templates", {
        ...settings,
        oauthMetadata: { ...settings.oauthMetadata, mcpServers: [mailRow, incompatible] },
      });
      assert.equal(invalid.statusCode, 400, invalid.body);
      assert.deepEqual(invalid.json().error.details, [{ path, code: "INVALID_VALUE" }]);
    }
    const sharedTemplate = await inject("POST", "/connection-templates", {
      ...settings,
      oauthMetadata: { ...settings.oauthMetadata, mcpServers: [mailRow, driveRow] },
    });
    assert.equal(sharedTemplate.statusCode, 201, sharedTemplate.body);
    const sharedPath = "/connection-templates/" + sharedTemplate.json().data.id;
    const savedTemplate = (await inject("GET", sharedPath)).json().data;
    assert.deepEqual(savedTemplate.current.oauthMetadata.scopes, [
      "read",
      "read_mail",
      "read_drive",
    ]);
    assert.deepEqual(
      savedTemplate.current.oauthMetadata.mcpServers.map(
        ({ scopes }: { scopes: string[] }) => scopes,
      ),
      [mailRow.scopes, driveRow.scopes],
    );

    const refresh = (id: string) =>
      owner.forceRefresh(
        {
          sourceRef: { kind: "credential_source", namespaceId, id },
          tokenServiceInstanceId: instanceId,
        },
        t.signal,
      );

    // Hold delivery after the issuer drops Drive. Start Mail discovery while
    // both peers are still listed, then finish it after delivery catches up.
    const narrowing = await connect(savedTemplate, ["read_mail", "read_drive"], resources, [
      "read_mail",
    ]);
    holdMail = true;
    expectedToken = narrowing.renewedToken;
    const scheduledVersion = () =>
      state.read(
        async (view) =>
          (await view.oauthCredentials.findTokenCustody(namespaceId, narrowing.id))
            ?.scheduledVersion,
      );
    const originalVersion = await scheduledVersion();
    assert.ok(originalVersion);
    const pendingRenewal = refresh(narrowing.id);
    try {
      await Promise.race([
        deliveryStarted.promise,
        pendingRenewal.then(() => assert.fail("renewal did not wait for delivery")),
      ]);
      const listing = readImported(sharedRelease.id, narrowing.id, "probe");
      await Promise.race([
        mailStarted.promise,
        listing.then((reply) => assert.fail("Mail discovery ended early: " + reply.statusCode)),
      ]);
      // The same renewed token must never reach Drive, even before delivery completes.
      const drive = await readImported(sharedRelease.id, narrowing.id, "secondary");
      // Rejecting Drive must not acknowledge delivery or cancel the retry.
      assert.equal(await scheduledVersion(), originalVersion);
      releaseDelivery.resolve();
      await pendingRenewal;
      assert.notEqual(await scheduledVersion(), originalVersion);
      resumeMail.resolve();
      const mail = await listing;
      assert.deepEqual(
        { drive: drive.statusCode, mail: mail.statusCode, contacted: [...sharedCalls] },
        { drive: 409, mail: 200, contacted: [mailUrl] },
      );
    } finally {
      releaseDelivery.resolve();
      resumeMail.resolve();
      await pendingRenewal;
      holdMail = false;
    }
    sharedCalls.clear();
    tokenRequests.length = 0;

    const { id: shared, renewedToken } = await connect(savedTemplate, ["read"], resources);
    const { id: driveOnly } = await connect(savedTemplate, ["read_drive"], [driveUrl]);
    expectedToken = renewedToken;

    // Adding a third recipient of the shared scope or giving Mail the Drive
    // scope must not extend either existing grant.
    const expand = () =>
      inject("PATCH", sharedPath, {
        expectedVersion: savedTemplate.current.version,
        mode: "oauth",
        oauthMetadata: {
          ...settings.oauthMetadata,
          mcpServers: [
            { ...mailRow, scopes: [...mailRow.scopes, "read_drive"] },
            driveRow,
            { serverUrl: importedUrl, scopes: ["read"] },
          ],
        },
      });
    const expanded = await expand();
    assert.equal(expanded.statusCode, 200, expanded.body);
    const stale = await expand();
    assert.equal(stale.statusCode, 409, stale.body);
    // A stale or unversioned consent request must not silently include Mail.
    for (const expectedTemplateVersion of [savedTemplate.current.version, undefined]) {
      const unreviewed = await inject("POST", path + "/connections", {
        connectionTemplateId: savedTemplate.id,
        expectedTemplateVersion,
        oauthClientId: googleClientId,
        selectedScopes: ["read_drive"],
      });
      assert.equal(unreviewed.statusCode, 409, unreviewed.body);
    }
    const refusedMail = await readImported(sharedRelease.id, driveOnly);
    assert.equal(refusedMail.statusCode, 409, refusedMail.body);
    assert.equal(sharedCalls.size, 0);
    const importedCallsBeforeDenial = importedMethods.length;
    const assertImportDenied = async () => {
      const refusedImport = await readImported(custom.id, shared);
      assert.equal(refusedImport.statusCode, 409, refusedImport.body);
      assert.equal(importedMethods.length, importedCallsBeforeDenial);
    };
    await assertImportDenied();
    // Renewal must use the original recipients, even after the Template change.
    for (const id of [shared, driveOnly]) {
      await refresh(id);
    }
    assert.deepEqual(tokenRequests, [
      { grant: "authorization_code", resources, scopes: [] },
      { grant: "authorization_code", resources: [driveUrl], scopes: [] },
      { grant: "refresh_token", resources, scopes: ["read"] },
      { grant: "refresh_token", resources: [driveUrl], scopes: ["read_drive"] },
    ]);
    for (const slot of ["probe", "secondary"]) {
      const tools = await readImported(sharedRelease.id, shared, slot);
      assert.equal(tools.statusCode, 200, tools.body);
    }
    assert.deepEqual(sharedCalls, new Set(resources));
    await assertImportDenied();

    // The imported server receives the renewed token only with fresh consent.
    const allResources = [...resources, importedUrl];
    const fresh = await connect(expanded.json().data, ["read"], allResources);
    await refresh(fresh.id);
    assert.deepEqual(tokenRequests.at(-1), {
      grant: "refresh_token",
      resources: allResources,
      scopes: ["read"],
    });
    expectedImportedBearer = fresh.renewedToken;
    const newPeer = await readImported(custom.id, fresh.id);
    assert.equal(newPeer.statusCode, 200, newPeer.body);
    assert.ok(importedMethods.length > importedCallsBeforeDenial);

    // Both MCP peers advertise both tools. The Agent selects a different one for
    // each server, even though both slots use the same renewed credential.
    const selectedPair = await inject(
      "PATCH",
      customPath,
      {
        configurationId,
        plugins: {
          [sharedRelease.id]: {
            enabled: true,
            releaseSha256: sharedRelease.digest,
            driverPolicy: {
              servers: {
                probe: { sourceId: shared, tools: { list_items: {} } },
                secondary: { sourceId: shared, tools: { get_item: {} } },
              },
            },
          },
        },
      },
      app,
    );
    assert.equal(selectedPair.statusCode, 200, selectedPair.body);
    const sharedRevision = await deployImport();
    const allowedTools = sharedRevision
      .credentialDeployment!.bindings.flatMap(
        ({ injectionPolicy }) => injectionPolicy.allowedRequests,
      )
      .flatMap(({ host, requestPolicy }) =>
        requestPolicy?.type === "mcp" && requestPolicy.method === "tools/call"
          ? [[host, requestPolicy.toolName]]
          : [],
      );
    assert.deepEqual(
      new Set(allowedTools),
      new Set([
        ["gmailmcp.googleapis.com", "list_items"],
        ["drivemcp.googleapis.com", "get_item"],
      ]),
    );

    // Once the Agent clears its saved selections, its queued revisions still protect
    // the Google Source from revocation and preserve the original token custody.
    const clearedPlugins = await inject("PATCH", url, { configurationId, plugins: {} }, app);
    assert.equal(clearedPlugins.statusCode, 200, clearedPlugins.body);
    assert.deepEqual(clearedPlugins.json().data.plugins, {});
    const googleCustody = await state.read((view) =>
      view.oauthCredentials.findTokenCustody(namespaceId, googleSource.id),
    );
    assert.ok(googleCustody);
    const referencedGoogle = await inject("DELETE", googleSourcePath, undefined, app);
    assert.equal(referencedGoogle.statusCode, 409, referencedGoogle.body);
    assert.deepEqual(gatewayCalls, expectedRetirement);
    const retainedGoogle = await inject("GET", googleSourcePath);
    assert.equal(retainedGoogle.statusCode, 200, retainedGoogle.body);
    assert.equal(retainedGoogle.json().data.state, "ready");
    assert.equal(retainedGoogle.json().data.consent.revocationRequestedBy, undefined);
    assert.deepEqual(
      await state.read((view) =>
        view.oauthCredentials.findTokenCustody(namespaceId, googleSource.id),
      ),
      googleCustody,
    );

    // The Plugin Driver declares the same public discovery request for two Plugins.
    // Direct credentials must never be injected into this route.
    const discoveryRequest = {
      host: discovery.host,
      binary: google.binaryPath,
      ports: modelGrant.ports,
      requestPolicy: { type: "http", method: "GET", path: discovery.path },
    } as const;
    t.mock.method(
      realPluginDriver,
      "describeDeployment",
      async (input: Parameters<typeof describeDeployment>[0]) => {
        const description = await describeDeployment(input);
        if (input.plugin.pluginId !== google.id && input.plugin.pluginId !== graph.id) {
          return description;
        }
        const tool = description.tools.find(({ role }) => role === "harness");
        assert.ok(tool);
        return {
          ...description,
          networkRequirements: [
            ...description.networkRequirements,
            {
              id: "public-discovery",
              toolId: tool.id,
              purpose: "invocation",
              match: discoveryRequest,
            },
          ],
        };
      },
    );
    const directTemplate = await inject(
      "POST",
      "/connection-templates",
      {
        namespaceId,
        displayName: "Direct Google API",
        mode: "static",
        destinations: [{ ...discovery, methods: ["GET"] }],
      },
      app,
    );
    assert.equal(directTemplate.statusCode, 201, directTemplate.body);
    const directTemplateId = directTemplate.json().data.id;
    const directSource = await inject(
      "POST",
      `${path}/credential-sources`,
      {
        name: "Direct Google account",
        type: "static",
        connectionTemplateId: directTemplateId,
        secret: randomUUID(),
      },
      app,
    );
    assert.equal(directSource.statusCode, 201, directSource.body);
    const directId = directSource.json().data.id;
    const directAgent = await inject(
      "POST",
      `${path}/agents`,
      {
        name: "Public discovery and direct API",
        executionMode: "dedicated",
        configurationId,
        harnessAuth: { method: "credential_source", sourceId: modelId },
        credentialSources: [...explicit, { sourceId: directId, environment: "DIRECT_API_TOKEN" }],
        plugins: { [google.id]: plugins[google.id], [graph.id]: plugins[graph.id] },
      },
      app,
    );
    assert.equal(directAgent.statusCode, 201, directAgent.body);
    const directAgentId = directAgent.json().data.id;
    const directUrl = `${path}/agents/${directAgentId}`;
    const directNetwork = `${directUrl}/sandbox-policy/networking`;
    const enableDirect = await inject("PATCH", `${directNetwork}/editing`, { enabled: true }, app);
    assert.equal(enableDirect.statusCode, 200, enableDirect.body);
    const grants = await inject(
      "PUT",
      directNetwork,
      {
        expectedVersion: 1,
        additions: [
          modelGrant,
          {
            id: "direct-google",
            binary: google.binaryPath,
            host: discovery.host,
            ports: modelGrant.ports,
          },
        ],
      },
      app,
    );
    assert.equal(grants.statusCode, 200, grants.body);
    const collision = await inject("POST", `${directUrl}/deploy`, {}, app);
    assert.equal(collision.statusCode, 409, collision.body);
    assert.equal(collision.json().error.code, "RESOURCE_CONFLICT");
    assert.match(collision.json().error.message, /public Plugin request/u);
    const written = await pool.query(
      `SELECT
         (SELECT count(*)::int FROM occ.agent_revisions WHERE namespace_id=$1 AND agent_id=$2) AS revisions,
         (SELECT count(*)::int FROM occ.controller_work WHERE namespace_id=$1 AND agent_id=$2 AND revision_id IS NOT NULL) AS work`,
      [namespaceId, directAgentId],
    );
    assert.deepEqual(written.rows, [{ revisions: 0, work: 0 }]);

    // Changing only the direct path must admit both routes with distinct credential behavior.
    const directPath = "/independent";
    const disjoint = await inject(
      "PATCH",
      `/connection-templates/${directTemplateId}`,
      {
        mode: "static",
        destinations: [{ ...discovery, methods: ["GET"], path: directPath }],
      },
      app,
    );
    assert.equal(disjoint.statusCode, 200, disjoint.body);
    const admitted = await inject("POST", `${directUrl}/deploy`, {}, app);
    assert.equal(admitted.statusCode, 202, admitted.body);
    const directRevision = await state.read((view) =>
      view.revisions.findRevision(namespaceId, directAgentId, admitted.json().data.id),
    );
    assert.ok(directRevision?.credentialDeployment);
    // The Sandbox receives one rule. Both approvals survive the database round trip
    // without exposing internal network authority in the revision API.
    assert.deepEqual(Object.keys(admitted.json().data.plugins).sort(), ["driver", "plugins"]);
    assert.ok(directRevision.plugins);
    const { publicNetworkRequests, ...legacyPlugins } = directRevision.plugins;
    assert.deepEqual(
      new Set(publicNetworkRequests?.filter(({ request }) => request.host === discovery.host)),
      new Set([google.id, graph.id].map((pluginId) => ({ pluginId, request: discoveryRequest }))),
    );
    assert.deepEqual(
      directRevision.credentialDeployment.networkAccessPolicy.allowed.filter(
        ({ host, requestPolicy }) =>
          host === discovery.host && requestPolicy?.path === discovery.path,
      ),
      [discoveryRequest],
    );
    const approvedCeiling = await native.getInstallationSandboxNetworkPolicyCeiling(principal.id);
    assert.equal(pluginNetworkAuthorityRetained(directRevision, approvedCeiling.rules), true);
    // A malformed snapshot cannot keep an unbound HTTP route while dropping
    // both Plugin approvals for it. Even a permissive ceiling grants no access.
    const missingApproval = {
      ...directRevision,
      plugins: {
        ...directRevision.plugins,
        publicNetworkRequests: publicNetworkRequests!.filter(
          ({ request }) => request.host !== discovery.host,
        ),
      },
    };
    assert.equal(pluginNetworkAuthorityRetained(missingApproval, approvedCeiling.rules), false);
    assert.equal(
      pluginNetworkAuthorityRetained(
        directRevision,
        approvedCeiling.rules.filter(({ host }) => host !== discovery.host),
      ),
      false,
      "the wildcard cannot replace the revoked exact Plugin approval",
    );
    assert.equal(
      pluginNetworkAuthorityRetained(
        { ...directRevision, plugins: legacyPlugins },
        approvedCeiling.rules,
      ),
      false,
      "a historical revision with no recorded Plugin authority cannot go live",
    );
    const { publicRoutes, credentialRoutes } = compileOpenShellCredentialPolicy(
      directRevision.credentialDeployment,
    );
    assert.ok(
      publicRoutes.some(
        (route) =>
          route.binary === google.binaryPath &&
          route.host === discovery.host &&
          route.port === discovery.port &&
          route.path === discovery.path &&
          route.rules.some(({ allow }) => allow.method === "GET"),
      ),
    );
    assert.ok(
      !credentialRoutes.some(
        (route) => route.host === discovery.host && route.path === discovery.path,
      ),
    );
    assert.ok(
      credentialRoutes.some(
        (route) =>
          route.binding.sourceRef.id === directId &&
          route.host === discovery.host &&
          route.path === directPath &&
          route.rules.some(({ allow }) => allow.method === "GET"),
      ),
    );
  },
);
