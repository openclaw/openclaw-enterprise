import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { createPostgresAuthAccountProvisioner } from "../../apps/controller/src/auth/index.ts";
import type { ControllerAppOptions } from "../../apps/controller/src/index.ts";
import { authenticatedHeaders, signInToControllerApp } from "../helpers/auth-session.ts";
import { installationRoles } from "../helpers/postgres-sign-in-installation.ts";
import { createOpenShellBackend } from "../../apps/controller/src/backends/openshell/backend.ts";
import { OAuthAccountTokens } from "../../apps/controller/src/backends/token-service/oauth-connection.ts";
import { discoverMcpAuthorization } from "../../apps/controller/src/connections/mcp-discovery.ts";
import {
  credentialSourceDeliveryBinding,
  installationControllerOptions,
} from "../../apps/controller/src/composition/installation-config.ts";
import { installSelectedSandboxDrivers } from "../../apps/controller/src/composition/sandbox-drivers.ts";
import type {
  ConnectionEndpoint,
  ConnectionTemplate,
  DeploymentRequestPolicy,
} from "../../packages/contracts/src/index.ts";
import { OpenClawController, type UpdateAgentInput } from "../../packages/occ/src/index.ts";
import { unconfiguredGateway } from "../helpers/openshell-gateway-client.ts";
import { loadInstallationFile } from "../helpers/installation-file.ts";
import { buildSandboxInstallation } from "./sandbox-driver-installation-fixture.ts";
import { OCCPluginDriver } from "../../apps/controller/src/drivers/plugin/index.ts";
import { OPEN_SHELL_CODEX_BINARIES } from "../../apps/controller/src/drivers/sandbox/openshell/codex-artifacts.ts";
import { compileOpenShellCredentialPolicy } from "../../apps/controller/src/drivers/sandbox/openshell/credential-policy.ts";
import {
  managedCliInstalls,
  managedMcpInstalls,
} from "../../apps/controller/src/drivers/plugin/managed-catalog.ts";
import { OCCTokenServiceDriver } from "../../apps/controller/src/drivers/token-service/occ/driver.ts";
import { useInstallationSecretDriver } from "../helpers/kubernetes-secret-core.ts";
import { waitFor, waitUntil } from "../helpers/wait-for.ts";
import { deferred } from "../helpers/deferred.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import { importedPluginPackage } from "../helpers/imported-plugin-package.mjs";
import { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { requiresPostgres } from "../helpers/postgres-database.mjs";
import { oauthIssuerWithTransport } from "../helpers/oauth-issuer.ts";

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
    t.mock.method(configuration, "read", async (...args: Parameters<typeof read>) => {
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
  },
);

test(
  "a dedicated Agent saves Google and Slack OAuth selections and admits them with its required model",
  requiresPostgres,
  async (t) => {
    const cleanup: { restoreStarter?: () => Promise<void> } = {};
    // Test cleanup runs in registration order. Restore the shared starter before closing Fastify.
    t.after(async () => {
      await cleanup.restoreStarter?.();
    });
    const google = managedCliInstalls.find(
      ({ packageName }) => packageName === "oce-google-workspace",
    );
    assert.ok(google);
    const slack = managedMcpInstalls.find(({ id }) => id === "occ-plugin:slack@1.0.0");
    assert.ok(slack);
    const slot = slack.credentials[slack.slotId]!;
    const scope = "channels:read";
    let discoveredTokenUrl = slot.issuer + "/token";
    const metadataUrl = slot.mcp.resource + "/.well-known/oauth-protected-resource";
    const peerMethods: string[] = [];
    const importedHost = "tools.import-example.test";
    const importedUrl = `https://${importedHost}/mcp`;
    const importedSecret = randomUUID();
    const importedMethods: string[] = [];
    let peerEchoesBearer = false;
    // Only the external discovery transport is controlled. The catalog supplies Slack's
    // reviewed server, protected resource and issuer; the API discovers and persists them.
    const transport = {
      resolveHost: async () => [{ address: "1.1.1.1", family: 4 }],
      async fetchMetadata(value: string | URL) {
        const url = String(value);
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
          oauthIssuer: oauthIssuerWithTransport({
            resolveHost: transport.resolveHost,
            async fetchMetadata(value) {
              if (
                String(value) ===
                "https://accounts.google.com/.well-known/oauth-authorization-server"
              ) {
                return Response.json({
                  issuer: "https://accounts.google.com",
                  authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth",
                  token_endpoint: "https://oauth2.googleapis.com/token",
                  revocation_endpoint: "https://oauth2.googleapis.com/revoke",
                  response_types_supported: ["code"],
                  token_endpoint_auth_methods_supported: [
                    "client_secret_basic",
                    "client_secret_post",
                  ],
                });
              }
              return transport.fetchMetadata(value);
            },
          }),
        },
        appOptions: {
          provisionAuthAccount: (
            ...args: Parameters<ReturnType<typeof createPostgresAuthAccountProvisioner>>
          ) => provision(...args),
          discoverMcpAuthorization: (url: string, choice?: string) =>
            discoverMcpAuthorization(url, choice, undefined, transport),
          managedMcpDiscoveryTransport: {
            resolveHost: transport.resolveHost,
            async fetch(target, request) {
              const imported = String(target) === importedUrl;
              if (!imported) {
                assert.equal(String(target), slack!.url);
              }
              const authorization = new Headers(request?.headers).get("authorization");
              assert.ok(authorization);
              assert.match(authorization, /^Bearer /);
              const method = request?.method ?? "GET";
              if (imported) {
                assert.equal(authorization, `Bearer ${importedSecret}`);
                importedMethods.push(method);
              } else {
                peerMethods.push(method);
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
                      tools: (imported
                        ? ["get_allowed", "get_denied"]
                        : peerEchoesBearer
                          ? [authorization.slice("Bearer ".length)]
                          : [
                              "slack_search_public",
                              "slack_read_emoji",
                              "slack.search",
                              "x".repeat(55),
                              "case_collision",
                              "CASE_COLLISION",
                            ]
                      ).map((name) => ({ name, inputSchema: { type: "object" } })),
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
    const owner = new OCCTokenServiceDriver(
      ownerId,
      controller.installation.id,
      driver,
      instanceId,
      state,
      undefined,
      new OAuthAccountTokens(state, driver, controller.resolveConnectionClient.bind(controller)),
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
      mode: "mcp_discovery",
      serverUrl: slack.url,
      issuer: slot.issuer,
      scopes: [scope],
    });
    assert.equal(template.statusCode, 201, template.body);
    const connectionTemplateId = template.json().data.id;
    const client = await inject("POST", "/credential-clients", {
      kind: "oauth2",
      namespaceId,
      issuer: slot.issuer,
      displayName: "Slack public client",
      clientId: `slack-probe-${randomUUID()}`,
      allowedTokenUrls: [template.json().data.current.tokenUrl],
      tokenEndpointAuthMethod: "none",
    });
    assert.equal(client.statusCode, 201, client.body);
    const slackClientId = client.json().data.id;
    const selected = await inject("GET", `/connection-templates/${connectionTemplateId}`);
    assert.equal(selected.statusCode, 200, selected.body);
    const pinned = selected.json().data.current;
    assert.equal(pinned.mode, "mcp_discovery");
    assert.deepEqual(pinned.mcp, { serverUrl: slack.url, resource: slot.mcp.resource });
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
    const googleTemplates = await inject("GET", "/connection-templates");
    assert.equal(googleTemplates.statusCode, 200, googleTemplates.body);
    const starter = (googleTemplates.json().data as ConnectionTemplate[]).find(
      ({ namespaceId, displayName }) => namespaceId === undefined && displayName === "Google OAuth",
    );
    assert.ok(starter && starter.current.mode === "manual");
    const {
      issuer,
      authorizationUrl,
      tokenUrl,
      revocationUrl,
      authorizationParameters,
      scopes,
      destinations,
    } = starter.current;
    const original = {
      mode: "manual",
      issuer,
      authorizationUrl,
      tokenUrl,
      revocationUrl,
      authorizationParameters,
      scopes,
      destinations,
    };
    const starterPath = `/connection-templates/${starter.id}`;
    cleanup.restoreStarter = async () => {
      const restored = await inject("PATCH", starterPath, original);
      assert.equal(restored.statusCode, 200, restored.body);
    };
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
    const gmailScopes = ["https://www.googleapis.com/auth/gmail.modify"];
    const gmail = { host: "gmail.googleapis.com", port: 443, path: "/gmail/v1/users/me/messages" };
    const googleSettings = {
      ...original,
      scopes: gmailScopes,
    };
    const approved = await inject("PATCH", starterPath, {
      ...googleSettings,
      destinations: [gmail],
    });
    assert.equal(approved.statusCode, 200, approved.body);
    const gmailConsent = approved.json().data.current;
    const googleSource = await owner.createSource(
      {
        type: "oauth2-refresh-token",
        namespaceId,
        name: "Google Workspace account",
        connectionTemplateId: starter.id,
        credentialClientId: googleClientId,
        consent: {
          kind: "connection_template",
          ownerPrincipalId: principal.id,
          version: gmailConsent.version,
        },
        grant: {
          accessToken: randomUUID(),
          refreshToken: randomUUID(),
          expiresAt: new Date(Date.now() + 3600000).toISOString(),
          requestedScopes: gmailScopes,
          grantedScopes: gmailScopes,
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
        ...OPEN_SHELL_CODEX_BINARIES.map((binary, index) => ({
          id: `codex-mcp-${index}`,
          binary,
          host: importedHost,
          ports: modelGrant.ports,
        })),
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
    const realPluginDriver = new OCCPluginDriver();
    native.installPluginDrivers([realPluginDriver]);
    const app = createApp(native);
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
      ["slack_search_public", "slack_read_emoji"],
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
          driverPolicy: {
            releaseSha256: slack.releaseSha256,
            credentials: { [slack.slotId]: account },
            toolNames: ["slack_search_public"],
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
    const discoverSlack = (selectedId: string) =>
      memberRequest("POST", "/plugins/details", {
        pluginId: slack.id,
        managedConnection: { slot: slack.slotId, sourceId: selectedId },
      });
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
      destinations: [{ ...slack.endpoint, method: "POST" }],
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
      ["slack_search_public", "slack_read_emoji"],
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
        mode: "mcp_discovery",
        serverUrl: slack.url,
        issuer: slot.issuer,
        scopes: [scope],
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
    const plugins = {
      ...body.plugins,
      [google.id]: {
        enabled: true,
        driverPolicy: {
          releaseSha256: google.releaseSha256,
          credentials: { account: googleSource.id },
        },
      },
    };
    await grant("credential_source", googleSource.id);
    const googleSlots = await memberRequest("GET", "/plugins/capabilities");
    assert.equal(googleSlots.statusCode, 200, googleSlots.body);
    assert.ok(
      googleSlots
        .json()
        .data.credentialSlots.find((item: { pluginId: string }) => item.pluginId === google.id)
        ?.sources.some((item: { id: string }) => item.id === googleSource.id),
    );
    const combined = await memberPatch({ configurationId, plugins });
    assert.equal(combined.statusCode, 200, combined.body);
    // A package version bump supersedes the saved versioned ID. Simulate the persisted
    // pre-upgrade Selection exactly as the previous controller saved it: the same eligible
    // Source under the retired occ-plugin:google@1.0.0 key with the superseded release digest
    // (the gog 0.46.0 release manifest SHA-256, replaced by this catalog's 0.48.3 manifest).
    // Reads must still load it so an operator can open the draft and recover; only writes
    // revalidate the plugin map.
    const supersededId = "occ-plugin:google@1.0.0";
    const superseded = {
      [slack.id]: plugins[slack.id]!,
      [supersededId]: {
        enabled: true,
        driverPolicy: {
          releaseSha256: "54609a14162c4770b62dbcd0d0f88091c1765e23d6b7db4c189fd82cd3826638",
          credentials: { account: googleSource.id },
        },
      },
    };
    await pool.query(
      `UPDATE occ.agents
       SET plugins = (plugins - $1) || jsonb_build_object($2::text, jsonb_build_object(
            'enabled', true,
            'driverPolicy', jsonb_build_object(
              'releaseSha256', $5::text,
              'credentials', jsonb_build_object('account', $6::text))))
       WHERE namespace_id=$3 AND id=$4`,
      [
        google.id,
        supersededId,
        namespaceId,
        agentId,
        superseded[supersededId].driverPolicy.releaseSha256,
        googleSource.id,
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
      [namespaceId, agent.json().data.servicePrincipalId, googleSource.id],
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
        `UPDATE occ.agents SET plugins=jsonb_set(plugins, ARRAY[$1, 'driverPolicy', 'releaseSha256'], to_jsonb($2::text), false)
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
    await setSavedRelease(slack.releaseSha256);
    assert.deepEqual(
      delegatedTools.json().data.tools.map((tool: { name: string }) => tool.name),
      ["slack_search_public", "slack_read_emoji"],
    );
    const updated = await memberPatch({ configurationId, pluginApprovers: [] });
    assert.equal(updated.statusCode, 200, updated.body);
    const savedBoth = await inject("GET", url, undefined, app);
    assert.equal(savedBoth.statusCode, 200, savedBoth.body);
    assert.deepEqual(savedBoth.json().data.pluginApprovers, []);
    assert.deepEqual(savedBoth.json().data.plugins, plugins);
    assert.deepEqual(savedBoth.json().data.credentialSources, explicit);
    for (const selectedId of [googleSource.id, sourceId]) {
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
          sourceId: googleSource.id,
          sourceType: "oauth2-refresh-token",
          tokenServiceInstanceId: instanceId,
          connectionTemplate: { id: starter.id, version: gmailConsent.version },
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
    assert.equal(deployment.bindings.length, 3);
    for (const [selectedId, plugin, environment] of [
      [sourceId, slack, "SLACK_MCP_TOKEN"],
      [googleSource.id, google, "GOG_ACCESS_TOKEN"],
    ] as const) {
      const binding = deployment.bindings.find(({ sourceRef }) => sourceRef.id === selectedId);
      assert.ok(binding);
      assert.deepEqual(binding.consumer, {
        kind: "plugin",
        pluginId: plugin.id,
        requirement: "account",
        connection: "default",
      });
      assert.deepEqual(binding.projection, { environment });
      const injection = deployment.injectionPolicies.find(
        ({ bindingRef }) => bindingRef === binding.bindingRef,
      );
      assert.ok(injection);
      const endpoint: ConnectionEndpoint = selectedId === sourceId ? slack.endpoint : gmail;
      // Emoji was discovered but left unselected; the exact policy must authorize only search.
      const policies: DeploymentRequestPolicy[] =
        selectedId === sourceId
          ? [
              ...["ping", "initialize", "notifications/initialized", "tools/list"].map(
                (method): DeploymentRequestPolicy => ({ type: "mcp", method, path: endpoint.path }),
              ),
              {
                type: "mcp",
                method: "tools/call",
                toolName: "slack_search_public",
                path: endpoint.path,
              },
            ]
          : [{ type: "http", method: "GET", path: endpoint.path }];
      assert.deepEqual(
        new Set(injection.allowedRequests),
        new Set(
          policies.map((requestPolicy) => ({
            presentation: { header: "authorization" },
            binary: plugin.binaryPath,
            host: endpoint.host,
            ports: modelGrant.ports,
            requestPolicy,
          })),
        ),
      );
    }
    const modelBinding = deployment.bindings.find(({ sourceRef }) => sourceRef.id === modelId);
    assert.deepEqual(modelBinding?.consumer, { kind: "model", providerId: "openai" });
    assert.ok(
      deployment.networkAccessPolicy.allowed.some(
        ({ host, requestPolicy }) => host === publicStorage.host && requestPolicy === undefined,
      ),
    );
    assert.ok(
      deployment.injectionPolicies.every(({ allowedRequests }) =>
        allowedRequests.every(({ host }) => host !== publicStorage.host),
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

    // The earlier exact Template admitted only list. A GET subtree also admits
    // message and attachment reads, without adding HEAD or the separate send POST.
    const getOnly = await inject("PATCH", starterPath, {
      ...googleSettings,
      destinations: [{ ...gmail, path: gmail.path + "/**", methods: ["GET"] }],
    });
    assert.equal(getOnly.statusCode, 200, getOnly.body);
    const allowed = await inject("POST", `${url}/deploy`, {}, app);
    assert.equal(allowed.statusCode, 202, allowed.body);
    const readOnly = await readRevision(allowed.json().data.id);
    const gmailRequests = readOnly?.credentialDeployment?.injectionPolicies
      .flatMap(({ allowedRequests }) => allowedRequests)
      .filter(({ host }) => host === gmail.host);
    assert.deepEqual(
      gmailRequests?.map(({ requestPolicy }) => requestPolicy),
      [{ type: "http", method: "GET", path: gmail.path + "/**" }],
    );

    // Restore the starter destinations and also approve Google's public discovery endpoint.
    // The admin changes only destinations. The existing account keeps its original grant.
    const discovery = { host: "www.googleapis.com", port: 443, path: "/discovery/v1/apis" };
    const broadened = await inject("PATCH", starterPath, {
      ...googleSettings,
      destinations: [...destinations, discovery],
    });
    assert.equal(broadened.statusCode, 200, broadened.body);
    const nextVersion = broadened.json().data.current.version;
    assert.equal(nextVersion, getOnly.json().data.current.version + 1);
    const redeployed = await inject("POST", `${url}/deploy`, {}, app);
    assert.equal(redeployed.statusCode, 202, redeployed.body);
    const next = await readRevision(redeployed.json().data.id);
    assert.ok(next?.credentialDeployment);
    assert.notEqual(next.id, revisionId);
    assert.deepEqual(
      next.credentialSources?.find(({ sourceId }) => sourceId === googleSource.id)
        ?.connectionTemplate,
      { id: starter.id, version: nextVersion },
    );
    const googleBinding = next.credentialDeployment.bindings.find(
      ({ sourceRef }) => sourceRef.id === googleSource.id,
    );
    assert.ok(googleBinding);
    const googleInjection = next.credentialDeployment.injectionPolicies.find(
      ({ bindingRef }) => bindingRef === googleBinding.bindingRef,
    );
    assert.ok(googleInjection);
    assert.deepEqual(
      googleInjection.allowedRequests.filter(
        ({ host, requestPolicy }) =>
          host === gmail.host && requestPolicy?.path === gmail.path + "/send",
      ),
      [
        {
          presentation: { header: "authorization" },
          binary: google.binaryPath,
          host: gmail.host,
          ports: modelGrant.ports,
          requestPolicy: { type: "http", method: "POST", path: gmail.path + "/send" },
        },
      ],
    );
    assert.ok(
      next.credentialDeployment.networkAccessPolicy.allowed.some(
        ({ binary, host, requestPolicy }) =>
          binary === google.binaryPath &&
          host === discovery.host &&
          requestPolicy?.type === "http" &&
          requestPolicy.method === "GET" &&
          requestPolicy.path === discovery.path,
      ),
    );
    assert.ok(
      googleInjection.allowedRequests.every(
        ({ host, requestPolicy }) =>
          requestPolicy?.type === "http" &&
          (requestPolicy.path === gmail.path + "/**" || !requestPolicy.path.includes("*")) &&
          !(host === discovery.host && requestPolicy.path === discovery.path),
      ),
    );
    const googleSourcePath = `${path}/credential-sources/${googleSource.id}`;
    const readGoogle = await inject("GET", googleSourcePath);
    assert.equal(readGoogle.statusCode, 200, readGoogle.body);
    const consent = readGoogle.json().data.consent;
    assert.equal(consent.version, gmailConsent.version);
    assert.equal(consent.issuer, issuer);
    assert.equal(consent.oauthClientId, googleClientId);
    assert.deepEqual(consent.grantedScopes, gmailScopes);
    const frozen = await readRevision(revisionId);
    assert.deepEqual(frozen?.credentialSources, revision.credentialSources);
    assert.deepEqual(frozen?.credentialDeployment, deployment);

    // A different server is absent from the bundled catalog. Publish its descriptor and
    // skill, then resolve a real TokenService Source for just this endpoint through the API.
    const publishImport = async (options: Parameters<typeof importedPluginPackage>[2]) => {
      const archiveBase64 = await importedPluginPackage(t, "marker-only-in-the-archive", options);
      const releases = `${path}/plugin-releases`;
      const preview = await inject("POST", `${releases}/preview`, { archiveBase64 }, app);
      assert.equal(preview.statusCode, 200, preview.body);
      const { digest, archiveSha256 } = preview.json().data;
      const published = await inject(
        "POST",
        releases,
        { archiveBase64, digest, archiveSha256 },
        app,
      );
      assert.equal(published.statusCode, 200, published.body);
      return { digest, id: `occ-import:${digest}` };
    };
    const custom = await publishImport({ mcpUrl: importedUrl });
    const customTemplate = await inject(
      "POST",
      "/connection-templates",
      {
        mode: "static",
        namespaceId,
        displayName: "Custom hosted server",
        destinations: [{ method: "POST", host: importedHost, port: 443, path: "/mcp" }],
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
    const readImported = (id: string, selectedSource: string) =>
      inject(
        "POST",
        `${customPath}/plugins/details`,
        {
          pluginId: id,
          managedConnection: { slot: "probe", sourceId: selectedSource },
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
      driverPolicy: {
        releaseSha256: digest,
        servers: { probe: { sourceId: selectedSource, toolNames: [name] } },
      },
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
    const deployImport = async () => {
      const accepted = await inject("POST", `${customPath}/deploy`, {}, app);
      assert.equal(accepted.statusCode, 202, accepted.body);
      const persisted = await state.read((view) =>
        view.revisions.findRevision(namespaceId, customId, accepted.json().data.id),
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
    const importRules = selectedRevision.credentialDeployment!.injectionPolicies.find(
      (policy) => policy.bindingRef === managedBinding.bindingRef,
    )?.allowedRequests;
    assert.ok(importRules?.length);
    const admittedCalls = importRules.filter(
      (rule) => rule.requestPolicy?.type === "mcp" && rule.requestPolicy.method === "tools/call",
    );
    assert.equal(admittedCalls.length, 1);
    assert.equal(admittedCalls[0]!.host, importedHost);
    assert.deepEqual(admittedCalls[0]!.requestPolicy, {
      type: "mcp",
      path: "/mcp",
      method: "tools/call",
      toolName: "get_allowed",
    });
    // MCP-only release bound to an OAuth Source also passes through the imported catalog.
    // Using a known provider URL here checks OAuth binding, while the earlier static case
    // ensures that a server absent from every bundled plugin is deployable.
    const oauthImport = await publishImport({ mcpUrl: slack.url, skillName: null });
    const oauthTools = await readImported(oauthImport.id, sourceId);
    assert.equal(oauthTools.statusCode, 200, oauthTools.body);
    assert.equal(
      oauthTools.json().data.selectableWithoutTools,
      true,
      "OpenClaw allows an unbound server",
    );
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
    const pair = await publishImport({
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
            driverPolicy: {
              releaseSha256: pair.digest,
              servers: {
                probe: { sourceId: importedSourceId, toolNames: ["get_allowed"] },
                secondary: { sourceId, toolNames: ["slack_search_public"] },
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
      "a Codex Agent with an API key discovers and deploys only selected OCC MCP tools",
      async () => {
        // The same Namespace already has executable and MCP-only releases. PostgreSQL
        // must also distinguish a binary companion from text with the same file mode.
        const mixed = await publishImport({ mcpUrl: importedUrl, executable: false });
        const skillsOnly = await publishImport({ executable: false });
        await publishImport({
          mcpUrl: importedUrl,
          executable: false,
          referencePages: ["binary\0companion"],
        });
        const codex = await inject("POST", `${path}/configurations`, {
          kind: "agent",
          values: createHarnessConfiguration("codex", "gpt-5.1"),
        });
        assert.equal(codex.statusCode, 201, codex.body);
        const created = await inject(
          "POST",
          `${path}/agents`,
          {
            name: "Local skills",
            executionMode: "dedicated",
            configurationId: codex.json().data.id,
            harnessAuth: { method: "credential_source", sourceId: modelId },
            credentialSources: explicit,
          },
          app,
        );
        assert.equal(created.statusCode, 201, created.body);
        const catalog = `${path}/agents/${created.json().data.id}/plugins`;
        const calls = importedMethods.length;
        // Before deployment the Agent has no delegation to use its model Source.
        // Namespace discovery must be independent of that Source and refuse it as input.
        const denied = await inject(
          "POST",
          catalog,
          {
            catalog: "namespace",
            credentialSource: { kind: "credential_source", namespaceId, id: modelId },
          },
          app,
        );
        assert.equal(denied.statusCode, 400, denied.body);
        const listed = await inject("POST", catalog, { catalog: "namespace" }, app);
        assert.equal(listed.statusCode, 200, listed.body);
        const entries = listed.json().data.plugins;
        assert.deepEqual(
          Object.fromEntries(
            entries.map(
              ({ id, selectableWithoutTools }: { id: string; selectableWithoutTools: boolean }) => [
                id,
                selectableWithoutTools,
              ],
            ),
          ),
          { [skillsOnly.id]: true, [mixed.id]: true, [oauthImport.id]: false, [pair.id]: false },
        );
        for (const entry of entries) {
          const details = await inject("POST", catalog + "/details", { pluginId: entry.id }, app);
          assert.equal(details.statusCode, 200, details.body);
          assert.deepEqual(details.json().data, entry);
          assert.deepEqual(entry.tools, []);
        }
        assert.equal(
          importedMethods.length,
          calls,
          "skill discovery must not contact the MCP server",
        );

        const codexPath = `${path}/agents/${created.json().data.id}`;
        const discover = (pluginId: string, selectedSource: string, saved = true) =>
          inject(
            "POST",
            saved ? catalog + "/details" : `${path}/agents/plugins/details`,
            {
              ...(!saved && { harnessId: "codex" }),
              pluginId,
              managedConnection: { slot: "probe", sourceId: selectedSource },
            },
            app,
          );
        // An executable sibling and a wrong Source must fail before resolving a token or contacting the peer.
        const unsafe = await discover(custom.id, importedSourceId);
        assert.equal(unsafe.statusCode, 400, unsafe.body);
        const mismatch = await discover(mixed.id, sourceId, false);
        assert.equal(mismatch.statusCode, 409, mismatch.body);
        assert.equal(importedMethods.length, calls);
        for (const { release, saved, selectable } of [
          { release: mixed, saved: false, selectable: true },
          { release: pair, saved: true, selectable: false },
        ]) {
          const result = await discover(release.id, importedSourceId, saved);
          assert.equal(result.statusCode, 200, result.body);
          assert.equal(result.json().data.selectableWithoutTools, selectable);
          assert.deepEqual(
            result.json().data.tools.map(({ name }: { name: string }) => name),
            ["get_allowed", "get_denied"],
          );
        }
        assert.ok(importedMethods.length > calls);
        const select = (id: string, selection: unknown) =>
          inject(
            "PATCH",
            codexPath,
            {
              configurationId: codex.json().data.id,
              plugins: { [id]: selection },
            },
            app,
          );
        const wrongSource = await select(
          mixed.id,
          selectedImport(mixed.digest, sourceId, "get_allowed"),
        );
        assert.equal(wrongSource.statusCode, 400, wrongSource.body);
        for (const binding of [
          { toolNames: [] },
          { toolNames: ["get_allowed"], tools: { get_allowed: { approval: "all_actions" } } },
        ]) {
          const invalid = await select(mixed.id, {
            enabled: true,
            driverPolicy: {
              releaseSha256: mixed.digest,
              servers: { probe: { sourceId: importedSourceId, ...binding } },
            },
          });
          assert.equal(invalid.statusCode, 400, invalid.body);
        }
        // The MCP-only package declares a second server. Neither it nor an unselected
        // tool may receive a route or enter the revision's projected credentials.
        for (const item of [mixed, pair]) {
          const selection = selectedImport(item.digest, importedSourceId, "get_allowed");
          const saved = await select(item.id, selection);
          assert.equal(saved.statusCode, 200, saved.body);
          const deployed = await inject("POST", codexPath + "/deploy", {}, app);
          assert.equal(deployed.statusCode, 202, deployed.body);
          const admitted = await state.read((view) =>
            view.revisions.findRevision(
              namespaceId,
              created.json().data.id,
              deployed.json().data.id,
            ),
          );
          assert.ok(admitted?.credentialDeployment);
          assert.deepEqual(admitted.plugins?.driver, {
            id: "occ-plugin",
            implementation: "occ/openclaw-plugin",
          });
          assert.deepEqual(admitted.plugins.plugins, { [item.id]: selection });
          assert.deepEqual(
            admitted.credentialDeployment.bindings
              .map(({ consumer, sourceRef }) => [consumer.kind, sourceRef.id])
              .sort(),
            [
              ["model", modelId],
              ["plugin", importedSourceId],
            ],
          );

          const bindings = admitted.credentialDeployment.bindings.filter(
            ({ consumer }) => consumer.kind === "plugin",
          );
          assert.deepEqual(
            bindings.map(({ sourceRef }) => sourceRef.id),
            [importedSourceId],
          );
          const rules = admitted.credentialDeployment.injectionPolicies.find(
            ({ bindingRef }) => bindingRef === bindings[0]!.bindingRef,
          )?.allowedRequests;
          assert.ok(rules?.length);
          assert.ok(
            rules.every(
              ({ host, binary, requestPolicy }) =>
                host === importedHost &&
                OPEN_SHELL_CODEX_BINARIES.some((path) => path === binary) &&
                requestPolicy?.type === "mcp" &&
                requestPolicy.path === "/mcp",
            ),
          );
          const calls = rules.filter(({ requestPolicy }) => requestPolicy?.method === "tools/call");
          assert.deepEqual(
            calls.map(({ binary }) => binary).sort(),
            [...OPEN_SHELL_CODEX_BINARIES].sort(),
          );
          assert.ok(
            calls.every(
              ({ requestPolicy }) =>
                requestPolicy?.type === "mcp" && requestPolicy.toolName === "get_allowed",
            ),
          );
          assert.equal(JSON.stringify(admitted).includes(importedSecret), false);
        }

        // Pre-upgrade releases stored without hasTextOnlySkills must still filter accurately,
        // and reads must never expose the internal metadata flag.
        const loaded = await state.read((view) =>
          view.pluginReleases.find(namespaceId, mixed.digest),
        );
        assert.ok(loaded);
        assert.equal(Object.hasOwn(loaded, "hasTextOnlySkills"), false);
        const legacyTextDigest = "1".repeat(64);
        const legacyBinaryDigest = "2".repeat(64);
        const legacyText = { ...loaded, name: "Legacy text", digest: legacyTextDigest };
        const legacyBinary = {
          ...loaded,
          name: "Legacy binary",
          digest: legacyBinaryDigest,
          skills: [
            {
              name: "legacy-binary",
              files: [
                ...loaded.skills[0]!.files,
                {
                  path: "references/bin.dat",
                  contentBase64: Buffer.from("bin\0dat").toString("base64"),
                  executable: false,
                },
              ],
            },
          ],
        };
        for (const legacy of [legacyText, legacyBinary]) {
          await pool.query(
            `INSERT INTO occ.plugin_releases (namespace_id, digest, actor_id, document)
             VALUES ($1, $2, $3, $4::jsonb)`,
            [namespaceId, legacy.digest, principal.id, JSON.stringify(legacy)],
          );
        }
        const legacyListed = await inject("POST", catalog, { catalog: "namespace" }, app);
        assert.equal(legacyListed.statusCode, 200, legacyListed.body);
        assert.deepEqual(
          legacyListed
            .json()
            .data.plugins.map(({ id }: { id: string }) => id)
            .sort(),
          [
            skillsOnly.id,
            mixed.id,
            oauthImport.id,
            pair.id,
            `occ-import:${legacyTextDigest}`,
          ].sort(),
        );
        const legacyLoaded = await state.read((view) =>
          view.pluginReleases.find(namespaceId, legacyTextDigest),
        );
        assert.deepEqual(legacyLoaded, legacyText);
      },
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

    // A second Agent binds a direct credential for the same executable and host as
    // Google's public discovery. Admission must keep the public route credential-free.
    const directTemplate = await inject(
      "POST",
      "/connection-templates",
      {
        namespaceId,
        displayName: "Direct Google API",
        mode: "static",
        destinations: [{ ...discovery, method: "GET" }],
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
        plugins: { [google.id]: plugins[google.id] },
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
        destinations: [{ ...discovery, method: "GET", path: directPath }],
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
