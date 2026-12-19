import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { TestContext } from "node:test";
import { isDeepStrictEqual } from "node:util";

import pg from "pg";
import { installSelectedSandboxDrivers } from "../../apps/controller/src/composition/sandbox-drivers.ts";
import { installTokenServiceDriver } from "../../apps/controller/src/composition/token-service.ts";
import {
  credentialSourceDeliveryBinding,
  installationControllerOptions,
} from "../../apps/controller/src/composition/installation-config.ts";
import { kubernetesNamespaceName } from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import { OCCPluginDriver } from "../../apps/controller/src/drivers/plugin/index.ts";
import {
  bundledReleases,
  managedMcpInstalls,
} from "../../apps/controller/src/drivers/plugin/managed-catalog.ts";
import { openShellCredentialProviderName } from "../../apps/controller/src/drivers/sandbox/openshell/credential-policy.ts";
import { openShellEndpointAddresses } from "../../apps/controller/src/drivers/sandbox/openshell/endpoint-addresses.ts";
import { GrpcOpenShellGatewayClient } from "../../apps/controller/src/backends/openshell/gateway-client.ts";
import { VaultHTTP } from "../../apps/controller/src/drivers/secret/vault-http.ts";
import { readTestVaultConfiguration } from "./vault-configuration.ts";
import { createControllerWorker } from "../../apps/controller/src/worker.ts";
import { OpenClawController } from "../../packages/occ/src/index.ts";
import { asRecord } from "../../packages/utils/src/index.ts";
import { normalizeOpenShellModelId } from "../../scripts/ci/openshell-model-inputs.ts";
import { createEnvoyWorkspaceGatewayPlan } from "./envoy-workspace-gateway.mjs";
import { createHarnessConfiguration, nativeAdminGatewayAuth } from "./harness-configuration.ts";
import { kubernetesHash, realClusterExclusions } from "./kubernetes-real.ts";
import { installedGatewayRpc } from "./installed-gateway-rpc.ts";
import { createNativePluginAssertions } from "./native-plugin-assertions.ts";
import { loadInstallationFile } from "./installation-file.ts";
import { importedPluginPackage } from "./imported-plugin-package.mjs";
import { importedMcpProbeScript, startImportedMcpEndpoint } from "./imported-mcp-endpoint.mjs";
import {
  performImportedTurn,
  verifyImportedSkill,
  verifyNativeMcpTurn,
} from "./imported-skill-evidence.ts";
import { fixtureOAuthIssuer } from "./oauth-issuer.ts";
import {
  createOpenShellTokenServiceInstallationConfiguration,
  createOpenShellKubernetesFixture,
} from "./openshell-kubernetes-real.mjs";
import { observeOptionalActivation } from "./openshell-optional-activation.ts";
import { createPostgresAgentApp } from "./postgres-agent-app.mjs";
import { protectedText } from "./qa-secrets.ts";
import { databaseUrl } from "./postgres-database.mjs";
import { temporaryDirectory } from "./temporary-directory.ts";
import { waitFor } from "./wait-for.ts";
import { startWorkspaceGatewayHostRelay } from "./workspace-gateway-host-relay.ts";

function networkEntries(policy: unknown) {
  return Object.values(asRecord(asRecord(policy)?.network_policies) ?? {}).flatMap((value) => {
    const rule = asRecord(value);
    return Array.isArray(rule?.endpoints)
      ? rule.endpoints
          .map(asRecord)
          .filter((entry) => entry !== undefined)
          .map((endpoint) => ({
            binaries: rule.binaries,
            endpoint,
            provider: asRecord(endpoint.credential_binding)?.provider,
          }))
      : [];
  });
}

export async function verifyOpenShellOptionalPluginWithdrawal(
  t: TestContext,
  reportAt: "read" | "cleanup" = "read",
): Promise<void> {
  assert.ok(
    databaseUrl,
    "The native withdrawal scenario requires a migrated disposable PostgreSQL database.",
  );
  const slackTokenFile = process.env.OCC_TEST_SLACK_MCP_TOKEN_FILE;
  const slackChannelId = process.env.OCC_TEST_SLACK_CHANNEL_ID;
  const vaultConfigurationFile = process.env.OCC_TEST_VAULT_CONFIGURATION_FILE;
  if (slackTokenFile !== undefined) {
    assert.ok(vaultConfigurationFile, "The live Slack proof requires Vault custody before setup.");
    assert.ok(
      slackChannelId && /^C[A-Z0-9]+$/.test(slackChannelId),
      "Select an approved Slack test channel.",
    );
  }
  const kubeconfigPath = process.env.OCC_TEST_KUBERNETES_KUBECONFIG;
  const kubernetesContext = process.env.OCC_TEST_KUBERNETES_CONTEXT;
  const gatewayImage = process.env.OCC_TEST_KUBERNETES_GATEWAY_IMAGE;
  const codexImage = process.env.OCC_TEST_KUBERNETES_AGENT_IMAGE;
  assert.ok(kubeconfigPath && kubernetesContext && gatewayImage && codexImage);
  const fixture = createOpenShellKubernetesFixture({
    kubeconfigPath,
    kubernetesContext,
    gatewayImage,
    codexImage,
    databaseUrl,
    openShellGatewayImage: process.env.OCC_TEST_OPENSHELL_GATEWAY_IMAGE,
    openShellSandboxImage: process.env.OCC_TEST_OPENSHELL_SANDBOX_IMAGE,
    openShellSupervisorImage: process.env.OCC_TEST_OPENSHELL_SUPERVISOR_IMAGE,
    openShellHelmPath: process.env.OCC_TEST_OPENSHELL_HELM,
    openShellHelmChart: process.env.OCC_TEST_OPENSHELL_HELM_CHART,
    openShellChartVersion: process.env.OCC_TEST_OPENSHELL_CHART_VERSION,
    signal: t.signal,
  });
  assert.equal(process.env.OCC_TEST_OPENSHELL_HARNESS, "openclaw");
  await fixture.validateOpenShellPrerequisites();
  const excludedCidrs = await realClusterExclusions(fixture.kubectl);
  const modelKey = process.env.OPENAI_API_KEY;
  const modelName = normalizeOpenShellModelId(process.env.OCC_TEST_OPENAI_MODEL ?? "");
  assert.ok(modelKey, "The real OpenClaw startup requires an authorized model credential.");
  assert.ok(modelName.trim(), "The real OpenClaw startup requires an authorized model.");
  let slackToken: string | undefined;
  if (slackTokenFile !== undefined) {
    slackToken = await protectedText(slackTokenFile, "Slack MCP token");
  }
  const platformNamespace = `oce-optional-${randomUUID().slice(0, 8)}`;
  const resources: {
    tenantNamespace?: string;
    managedGatewayStarted?: boolean;
    worker?: ReturnType<typeof createControllerWorker>;
    finishActivation?: () => void;
  } = {};
  t.after(async () => {
    await resources.worker?.stop();
    try {
      if (resources.tenantNamespace && resources.managedGatewayStarted) {
        await fixture.removeManagedOpenShellGateway(resources.tenantNamespace);
      }
    } finally {
      for (const namespace of [resources.tenantNamespace, platformNamespace]) {
        if (namespace) {
          await fixture.kubectl(
            "delete",
            "namespace",
            namespace,
            "--ignore-not-found=true",
            "--wait=false",
          );
        }
      }
    }
    if (!t.signal.aborted) {
      resources.finishActivation?.();
    }
  });
  await fixture.kubectl("create", "namespace", platformNamespace);
  const gateway = await createEnvoyWorkspaceGatewayPlan(t, { platformNamespace }, fixture);
  Object.assign(gateway.routing, {
    endpointPort: await startWorkspaceGatewayHostRelay(t, gateway, { ...fixture, gatewayImage }),
  });
  const directory = await temporaryDirectory(t, "oce-optional-plugin-");
  const apiKeyPath = join(directory, "gateway-api-key");
  await writeFile(apiKeyPath, gateway.apiKey, { mode: 0o600 });
  const environment = {
    OCC_ISOLATED_FIXTURE: "1",
    OCC_INSTALLATION_SECRET_NAMESPACE: platformNamespace,
    OCC_GATEWAY_API_KEY_PATH: apiKeyPath,
    OCC_GATEWAY_CA_PATH: process.env.OCC_TEST_GATEWAY_CA_CERT_PATH,
  };
  // Route only the synthetic MCP provider through an isolated CONNECT receiver. No
  // external service should ever receive this package's fabricated account or calls.
  const peer = await startImportedMcpEndpoint(t, fixture.kubectl, gatewayImage);
  const peerUrl = new URL(peer.url);
  const graph = bundledReleases.find(({ id }) => id === "occ-plugin:microsoft-graph@1.0.1");
  assert.ok(graph);
  const slack = managedMcpInstalls.find(({ id }) => id === "occ-plugin:slack@1.0.1");
  assert.ok(slack);
  const ports = [{ from: 443, to: 443 }];
  const modelGrant = {
    id: "model",
    binary: "/usr/local/bin/node",
    host: "api.openai.com",
    ports,
  };
  const independent = {
    id: "independent",
    binary: modelGrant.binary,
    host: "storage.googleapis.com",
    ports,
  };
  // The first controller seeds the saved ceiling. Later startup cannot replace it.
  const sandboxNetworkPolicyCeiling = [
    modelGrant,
    independent,
    { id: "graph", binary: "/**", host: "graph.microsoft.com", ports },
    { id: "slack", binary: slack.binaryPath, host: slack.endpoint.host, ports },
    { id: "imported", binary: slack.binaryPath, host: peerUrl.hostname, ports },
  ];
  const { controller, createApp, inject, state, principal, pool } = await createPostgresAgentApp(
    t,
    {
      label: "native-optional-plugin",
      authSecret: "native-optional-plugin-postgres-session-secret",
      controllerOptions: { sandboxNetworkPolicyCeiling },
      appOptions: { nativeAdminGatewayApiKey: async () => gateway.apiKey },
    },
  );
  const configuration = createOpenShellTokenServiceInstallationConfiguration({
    mode: "oauth",
    oauthMetadata: { mode: "kubeconfig", kubeconfigPath, context: kubernetesContext },
    excludedCidrs,
    platformNamespace,
    gatewayImage,
    codexImage,
    cluster: kubernetesContext.replace(/^k3d-/, ""),
  });
  const vaultConfiguration =
    vaultConfigurationFile === undefined
      ? undefined
      : await readTestVaultConfiguration(vaultConfigurationFile);
  if (vaultConfiguration) {
    Reflect.set(configuration.drivers, "secret", {
      id: "vault-kv-v2",
      configuration: vaultConfiguration,
    });
  }
  const startup = asRecord(configuration)!;
  const drivers = asRecord(startup.drivers)!;
  const backend = asRecord((startup.backend as unknown[])[0])!;
  const sandbox = asRecord(asRecord(drivers.sandbox)?.configuration)!;
  const sandboxKubernetes = asRecord(sandbox.kubernetes)!;
  // The MCP and skill turns share a node with retained session workers. The second
  // turn can OOM-kill the Harness at 2 GiB. OpenShell copies its budget from Compute.
  const computeResources = configuration.drivers.compute.configuration.resources;
  computeResources.agent.limits.memory = "6Gi";
  const agentResources = asRecord(sandboxKubernetes.agentResources)!;
  asRecord(agentResources.limits)!.memory = computeResources.agent.limits.memory;
  // Allow 6 GiB for the Harness, 4 GiB for the Agent Gateway, 2 GiB for the
  // OpenShell Gateway and 1 GiB for the supervisor.
  Object.assign(computeResources.namespace.quota, { "limits.memory": "13Gi" });
  Object.assign(drivers, {
    plugin: [{ id: "occ-plugin", configuration: {} }],
  });
  configuration.drivers.compute.id = controller.selectedDriver("compute").id;
  Reflect.set(configuration.drivers.compute.configuration, "servicePrincipalCredentials", {
    mode: "disabled",
  });
  configuration.drivers.iam.id = controller.selectedDriver("iam").id;
  configuration.drivers.configuration.id = controller.selectedDriver("configuration").id;
  Object.assign(startup, {
    runtime: { nativeWorkerSupport: "custom-image" },
    sandboxNetworkPolicyCeiling,
  });
  Reflect.deleteProperty(configuration.drivers.compute.configuration.network, "gatewayClients");
  Object.assign(configuration.drivers.compute.configuration, { gatewayRouting: gateway.routing });
  configuration.drivers.compute.configuration.network.gatewayTrustedProxyCidrs =
    gateway.nativeOptions.gatewayAuth.trustedProxies;
  sandbox.gateway = {};
  sandboxKubernetes.serviceAccount = { mode: "gatewayConfigured" };
  const initial = await loadInstallationFile(t, configuration, { environment });
  assert.ok(initial);
  assert.ok(initial.secretDriver);
  controller.registerDriver(initial.secretDriver);
  controller.selectDriver("secret", initial.secretDriver.id);
  await installTokenServiceDriver(controller, initial, state);
  const owner = controller.selectedDriver("token_service");
  const instanceId = controller.currentTokenServiceInstanceId();
  assert.ok(instanceId);
  const createdNamespace = await inject("POST", "/namespaces", {
    name: `Optional Plugin ${randomUUID()}`,
  });
  assert.equal(createdNamespace.statusCode, 201, "Could not create the test Namespace.");
  const namespace = createdNamespace.json().data;
  const tenantNamespace = kubernetesNamespaceName(namespace.id);
  resources.tenantNamespace = tenantNamespace;
  assert.equal((await initial.computeDriver.ensureNamespace(namespace)).namespaceReady, true);
  resources.managedGatewayStarted = true;
  await fixture.installOpenShellGateway(tenantNamespace, {
    upstreamProxy: {
      ...peer.upstreamProxy,
      noProxy: [
        "api.openai.com",
        ...(slackToken ? ["mcp.slack.com"] : []),
        ".svc.cluster.local",
        "localhost",
        "127.0.0.1",
      ].join(","),
    },
  });
  const removeSupervisorRoute = await fixture.allowManagedSupervisorRoute(
    tenantNamespace,
    gateway.routing,
  );
  t.after(removeSupervisorRoute);
  let forward = await fixture.startOpenShellGatewayPortForward(tenantNamespace);
  const managementPort = new URL(forward.url).port;
  t.after(() => forward.stop());
  backend.configuration = {
    endpoint: forward.url,
    insecureTransport: "network-policy",
  };
  const runtime = await loadInstallationFile(t, configuration, {
    environment,
    processRole: "worker",
  });
  assert.ok(runtime?.sandboxDriver);
  assert.ok(runtime.secretDriver);
  assert.ok(
    runtime.computeDriver.resolveSandboxNamespaceContext && runtime.sandboxDriver.ensureNamespace,
  );
  const sandboxContext = await runtime.computeDriver.resolveSandboxNamespaceContext(
    namespace,
    t.signal,
  );
  await runtime.sandboxDriver.ensureNamespace(sandboxContext);
  await controller.handleNamespaceLifecycle(principal.id, namespace.id, "ready");
  const delivery = credentialSourceDeliveryBinding(runtime);
  assert.ok(delivery);
  const native = new OpenClawController(controller.installation, {
    state,
    ...installationControllerOptions(runtime),
    // Pin issuer metadata independently of the request. The controlled response
    // supports the public test client used with the synthetic grant below.
    oauthIssuer: fixtureOAuthIssuer(
      {
        issuer: "https://login.microsoftonline.com/consumers/v2.0",
        authorizationUrl: "https://login.microsoftonline.com/consumers/oauth2/v2.0/authorize",
        tokenUrl: "https://login.microsoftonline.com/consumers/oauth2/v2.0/token",
      },
      ["none"],
    ),
    credentialSourceDelivery: delivery,
    namespaceLifecycleBindings: runtime.namespaceLifecycleBindings,
    backends: runtime.installation.backend,
    recordOperations: true,
  });
  for (const capability of ["iam", "configuration", "secret"] as const) {
    const driver = controller.selectedDriver(capability);
    native.registerDriver(driver);
    native.selectDriver(capability, driver.id);
  }
  native.registerDriver(runtime.computeDriver);
  native.selectDriver("compute", runtime.computeDriver.id);
  // The API and Worker use separate Secret Drivers with their own process roles.
  await installTokenServiceDriver(
    native,
    { ...runtime, secretDriver: initial.secretDriver },
    state,
  );
  installSelectedSandboxDrivers(native, runtime);
  native.installPluginDrivers([new OCCPluginDriver()]);
  const app = createApp(native);
  const request = async (method: string, path: string, body?: unknown, expected = 200) => {
    const response = await inject(method, path, body, app);
    // Never print an API response body. Credential Source and plugin requests can carry secrets.
    assert.equal(response.statusCode, expected, `${method} ${path} returned an unexpected status`);
    return response.json().data;
  };
  const base = `/namespaces/${namespace.id}`;
  const model = await request(
    "POST",
    `${base}/credential-sources`,
    {
      name: "Model",
      type: "static",
      config: { provider_preset: "openai" },
      secret: modelKey,
    },
    201,
  );
  // Use the ordinary upload and Credential Source APIs. Only the hosted receiver and
  // the Graph account's exchange are fixtures. The new package is absent from the image.
  const skillMarker = `IMPORTED_SKILL_${randomUUID()}`;
  const archiveBase64 = await importedPluginPackage(t, skillMarker, { mcpUrl: peer.url });
  const preview = await request("POST", `${base}/plugin-releases/preview`, { archiveBase64 });
  const release = await request("POST", `${base}/plugin-releases`, {
    archiveBase64,
    digest: preview.digest,
    archiveSha256: preview.archiveSha256,
  });
  const customPluginId = "occ-plugin:import-probe@1.0.0";
  const customTemplate = await request(
    "POST",
    "/connection-templates",
    {
      namespaceId: namespace.id,
      displayName: "Imported fixture server",
      mode: "static",
      destinations: [
        { methods: ["POST"], host: peerUrl.hostname, port: 443, path: peerUrl.pathname },
      ],
    },
    201,
  );
  const customSource = await request(
    "POST",
    `${base}/credential-sources`,
    {
      name: "Imported MCP",
      type: "static",
      connectionTemplateId: customTemplate.id,
      secret: peer.token,
    },
    201,
  );
  const slackTemplate = await request(
    "POST",
    "/connection-templates",
    {
      namespaceId: namespace.id,
      displayName: "Slack MCP",
      mode: "static",
      destinations: [
        {
          methods: ["POST"],
          host: slack.endpoint.host,
          port: slack.endpoint.port,
          path: slack.endpoint.path,
        },
      ],
    },
    201,
  );
  const slackSource = await request(
    "POST",
    `${base}/credential-sources`,
    {
      name: "Slack",
      type: "static",
      connectionTemplateId: slackTemplate.id,
      secret: slackToken ?? randomUUID(),
    },
    201,
  );
  const scopes = ["https://graph.microsoft.com/Mail.Read"];
  const inbox = {
    host: "graph.microsoft.com",
    port: 443,
    path: "/v1.0/me/mailFolders/inbox/messages",
    methods: ["GET"],
  };
  const templateSettings = {
    displayName: "Graph account",
    mode: "oauth",
    oauthMetadata: {
      grantType: "authorization_code",
      setup: "manual",
      issuer: "https://login.microsoftonline.com/consumers/v2.0",
      authorizationUrl: "https://login.microsoftonline.com/consumers/oauth2/v2.0/authorize",
      tokenUrl: "https://login.microsoftonline.com/consumers/oauth2/v2.0/token",
      scopes,
    },
    destinations: [inbox],
  };
  const graphTemplate = await request(
    "POST",
    "/connection-templates",
    {
      ...templateSettings,
      namespaceId: namespace.id,
    },
    201,
  );
  const client = await request(
    "POST",
    "/credential-clients",
    {
      kind: "oauth2",
      namespaceId: namespace.id,
      issuer: templateSettings.oauthMetadata.issuer,
      displayName: "Graph fixture client",
      clientId: randomUUID(),
      allowedTokenUrls: [templateSettings.oauthMetadata.tokenUrl],
      tokenEndpointAuthMethod: "none",
    },
    201,
  );
  const graphSource = await owner.createSource(
    {
      type: "oauth2-refresh-token",
      namespaceId: namespace.id,
      name: "Graph",
      connectionTemplateId: graphTemplate.id,
      credentialClientId: client.id,
      consent: {
        kind: "connection_template",
        ownerPrincipalId: principal.id,
        version: graphTemplate.current.version,
      },
      grant: {
        accessToken: randomUUID(),
        refreshToken: randomUUID(),
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        requestedScopes: scopes,
        grantedScopes: scopes,
      },
    },
    t.signal,
  );
  const values = createHarnessConfiguration("openclaw", modelName);
  Object.assign(values.gateway, {
    auth: { ...nativeAdminGatewayAuth(), password: values.gateway.auth.password },
    allowRealIpFallback: true,
    trustedProxies: gateway.nativeOptions.gatewayAuth.trustedProxies,
  });
  const agentConfig = await request(
    "POST",
    `${base}/configurations`,
    { kind: "agent", values },
    201,
  );
  const agent = await request(
    "POST",
    `${base}/agents`,
    {
      name: "Optional Plugin",
      executionMode: "dedicated",
      configurationId: agentConfig.id,
      harnessAuth: { method: "credential_source", sourceId: model.id },
      credentialSources: [{ sourceId: model.id }],
    },
    201,
  );
  const agentPath = `${base}/agents/${agent.id}`;
  await request("PATCH", agentPath, {
    configurationId: agentConfig.id,
    plugins: {
      [customPluginId]: {
        enabled: true,
        releaseSha256: release.digest,
        driverPolicy: {
          servers: { probe: { sourceId: customSource.id, tools: { get_allowed: {} } } },
        },
      },
      [graph.id]: {
        enabled: true,
        releaseSha256: graph.digest,
        driverPolicy: { credentials: { account: graphSource.id } },
      },
      [slack.id]: {
        enabled: true,
        releaseSha256: slack.digest,
        driverPolicy: {
          servers: {
            [slack.slotId]: {
              sourceId: slackSource.id,
              tools: { [slackToken ? "slack_read_channel" : "slack_search_public"]: {} },
            },
          },
        },
      },
    },
  });
  await request("PATCH", `${agentPath}/sandbox-policy/networking/editing`, { enabled: true });
  await request("PUT", `${agentPath}/sandbox-policy/networking`, {
    expectedVersion: 1,
    additions: [modelGrant, independent],
  });
  const revision = await request("POST", `${agentPath}/deploy`, {}, 202);
  const admitted = await state.read((view) =>
    view.revisions.findRevision(namespace.id, agent.id, revision.id),
  );
  assert.ok(admitted?.credentialDeployment);
  const bindings = admitted.credentialDeployment.bindings;
  assert.equal(bindings.length, 4);
  const providersBySource = new Map(
    bindings.map((binding) => [binding.sourceRef.id, openShellCredentialProviderName(binding)]),
  );
  const slackProvider = providersBySource.get(slackSource.id);
  assert.ok(slackProvider);
  assert.ok(providersBySource.has(model.id) && providersBySource.has(graphSource.id));
  const customBinding = bindings.find((binding) => binding.sourceRef.id === customSource.id);
  assert.ok(customBinding);
  const credentialEnvironment = customBinding.projection.environment;
  assert.ok(
    credentialEnvironment,
    "expected an admitted bearer placeholder for the imported server",
  );
  const custody = await owner.resolveCredential(
    {
      sourceRef: { kind: "credential_source", namespaceId: namespace.id, id: slackSource.id },
      tokenServiceInstanceId: instanceId,
    },
    t.signal,
  );
  const service = new GrpcOpenShellGatewayClient({
    endpoint: forward.url,
    sandboxAddresses: openShellEndpointAddresses(excludedCidrs),
  });
  t.after(() => service.close());
  // Keep the existing five attempts and bind the observation to this Worker's budget.
  const maxAttempts = 5;
  const activation = observeOptionalActivation({
    namespaceId: admitted.namespaceId,
    agentId: admitted.agentId,
    revisionId: admitted.id,
    maxAttempts,
  });
  const worker = createControllerWorker({
    pool: new pg.Pool({ connectionString: databaseUrl }),
    drivers: runtime,
    pollIntervalMs: 100,
    maxAttempts,
    emit: activation.emit,
  });
  resources.worker = worker;
  await worker.start();
  await activation.wait(
    (description, read) => waitFor(description, read, { timeoutMs: 180_000, intervalMs: 500 }),
    {
      request: async (method, path) => {
        try {
          const response = await inject(method, path, undefined, app);
          const status = response.statusCode;
          if (status !== 200) {
            return { status, data: undefined };
          }
          const data = asRecord(asRecord(response.json())?.data);
          assert.ok(data);
          return { status, data };
        } catch {
          throw new Error("OpenShell activation status read failed.");
        }
      },
      agentPath,
      revisionId: revision.id,
      // The Worker publishes the active ID before creating the credential-backed chat route.
      requireDeploymentSuccess: true,
      reportDeploymentStatusOnTimeout: true,
    },
    reportAt === "cleanup"
      ? (report) => {
          resources.finishActivation = report;
        }
      : undefined,
  );
  assert.ok(runtime.sandboxDriver.harnessResource);
  // Gateway and logical Workspace stay in the tenant's scope. Only OpenShell
  // places the Harness and its claim in the separate managed namespace.
  const harnessNamespace = fixture.managedHarnessNamespace(tenantNamespace);
  const harness = await fixture.waitForManagedHarnessPod(harnessNamespace, admitted);
  const managedSandbox = await fixture.waitForManagedSandbox(tenantNamespace, agent.id);
  fixture.assertManagedHarnessBinding(harnessNamespace, admitted, managedSandbox, harness);
  await fixture.requireManagedWorkspaceClaim(harnessNamespace, harness);
  const target = runtime.sandboxDriver.harnessResource({
    namespace: sandboxContext.namespace,
    revision: admitted,
  });
  // Activation can precede Envoy's observation of the revision-scoped chat route.
  await fixture.waitFor("accepted revision chat route", async () => {
    const routes = (await fixture.resources("httproutes", tenantNamespace)) ?? [];
    return routes.map(asRecord).find((route) => {
      const metadata = asRecord(route?.metadata);
      const status = asRecord(route?.status);
      return (
        typeof metadata?.name === "string" &&
        metadata.name.startsWith("chat-") &&
        asRecord(metadata.annotations)?.["openclaw.dev/agent-revision-id"] === revision.id &&
        Array.isArray(status?.parents) &&
        status.parents.some((entry) => {
          const parent = asRecord(entry);
          const reference = asRecord(parent?.parentRef);
          return (
            reference?.name === gateway.routing.gatewayName &&
            reference.namespace === gateway.routing.gatewayNamespace &&
            Array.isArray(parent?.conditions) &&
            parent.conditions.some(
              (condition) =>
                asRecord(condition)?.type === "Accepted" && asRecord(condition)?.status === "True",
            )
          );
        })
      );
    });
  });
  const submit = (method: string, path: string, body: unknown) => inject(method, path, body, app);
  // Observe the real Source keys without reading the stored credentials.
  const vault = vaultConfiguration && (await VaultHTTP.create(vaultConfiguration));
  const vaultSource = async (sourceId: string) => {
    assert.ok(vault && vaultConfiguration);
    const privateId = JSON.stringify([
      "token_service",
      instanceId,
      "credential_source",
      namespace.id,
      sourceId,
    ]);
    const ownerId = createHash("sha256")
      .update(JSON.stringify([controller.installation.id, privateId]))
      .digest("hex");
    const metadata = await vault.call(
      "GET",
      `${vaultConfiguration.mount}/metadata/${vaultConfiguration.prefix}/${ownerId}`,
    );
    const version = metadata.current_version;
    assert.ok(typeof version === "number" && Number.isSafeInteger(version) && version > 0);
    return { ownerId, version };
  };
  if (slackToken !== undefined) {
    await t.test("Vault-backed Slack MCP read succeeds in a native OpenClaw turn", async () => {
      let stage = "custody";
      try {
        for (const source of [model, slackSource]) {
          const { ownerId, version } = await vaultSource(source.id);
          assert.equal(version, 1, "Each new static Source must have exactly one Vault version.");
          assert.equal(
            await fixture.maybeResource(
              "secret",
              `occ-private-${ownerId.slice(0, 40)}`,
              platformNamespace,
            ),
            undefined,
            "Vault Source custody must not create a private Kubernetes Secret.",
          );
        }
        stage = "Gateway setup";
        const gatewayTarget = `deployment/gateway-${kubernetesHash(agent.id)}`;
        const execGateway = async (_agent: unknown, args: readonly string[]) => ({
          label: "dedicated Gateway",
          stdout: await fixture.kubectl(
            "exec",
            "-n",
            tenantNamespace,
            gatewayTarget,
            "-c",
            "gateway",
            "--",
            ...args,
          ),
        });
        const rpc = installedGatewayRpc(
          async (script) => (await execGateway(agent, ["node", "-e", script])).stdout,
          30_000,
        );
        const native = createNativePluginAssertions({
          execGateway,
          waitFor,
          proofMode: "openclaw",
        });
        const sessionKey = `agent:main:slack-vault-${randomUUID()}`;
        const turnMarker = `SLACK_VAULT_${randomUUID()}`;
        const argumentsJson = JSON.stringify({
          channel_id: slackChannelId,
          oldest: "4102444800",
          limit: 1,
        });
        const escapedSlackChannelId = String(slackChannelId).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const emptyHeaderPattern =
          "^" + "Channel: #[a-z0-9_-]+ \\(" + escapedSlackChannelId + "\\)\\n\\n" + "$";
        const code = [
          "try {",
          `const raw = await MCP.oceMcpSlack.slackReadChannel(${argumentsJson});`,
          'if (!raw || typeof raw !== "object" || raw.isError === true || raw.ok === false) throw new Error();',
          "let payload = raw;",
          'if (Array.isArray(raw.content)) { const block = raw.content.find(x => x?.type === "text" && typeof x.text === "string"); if (!block) throw new Error(); payload = JSON.parse(block.text); }',
          'if (!payload || typeof payload !== "object" || payload.ok === false || typeof payload.messages !== "string" || typeof payload.pagination_info !== "string") throw new Error();',
          `const match = payload.messages.match(new RegExp(${JSON.stringify(emptyHeaderPattern)})); if (!match || match[0] !== payload.messages) throw new Error();`,
          'return {proof:"SLACK_VAULT_READ_OK_ZERO_MESSAGES"};',
          '} catch { throw new Error("Slack qualification failed"); }',
        ].join(" ");
        const codeModeCall = {
          title: "Read approved Slack test channel",
          code,
          awaitResults: true,
        } as const;
        stage = "native turn";
        const sent = asRecord(
          await rpc.call("chat.send", {
            sessionKey,
            idempotencyKey: randomUUID(),
            message: `Call exec exactly once with ${JSON.stringify(codeModeCall)}. Do not call another tool. End your reply with exactly ${turnMarker}.`,
          }),
        );
        assert.equal(typeof sent?.runId, "string", "The Gateway must accept the native turn.");
        await waitFor(
          "the native Slack read turn to finish",
          async () => {
            const outcome = asRecord(
              await rpc.call("agent.wait", { runId: sent!.runId, timeoutMs: 3_000 }, 10_000),
            );
            assert.equal(outcome?.runId, sent!.runId);
            if (
              ["pending", "timeout"].includes(String(outcome?.status)) &&
              outcome?.endedAt === undefined &&
              outcome?.stopReason === undefined
            ) {
              return undefined;
            }
            assert.equal(outcome?.status, "ok", "The native Slack turn must succeed.");
            return true;
          },
          { timeoutMs: 600_000, intervalMs: 500 },
        );
        stage = "marked history";
        await waitFor(
          "the marked Slack turn to persist",
          async () => {
            const history = asRecord(await rpc.readAvailableHistory(sessionKey, 30));
            return Array.isArray(history?.messages) &&
              history.messages.some((item: unknown) => {
                const message = asRecord(item);
                if (
                  message?.role !== "assistant" ||
                  message.stopReason === "error" ||
                  message.stopReason === "toolUse"
                ) {
                  return false;
                }
                const text =
                  typeof message.content === "string"
                    ? message.content
                    : Array.isArray(message.content)
                      ? message.content
                          .map((part: unknown) => asRecord(part)?.text ?? "")
                          .join("\n")
                      : "";
                return text.includes(turnMarker);
              })
              ? true
              : undefined;
          },
          { timeoutMs: 30_000, intervalMs: 500 },
        );
        stage = "transcript";
        await native.assertSessionToolCallEvidence(agent, {
          sessionKey,
          turnMarker,
          toolName: "exec",
          codeModeCall,
          resultPattern: "SLACK_VAULT_READ_OK_ZERO_MESSAGES",
        });
        await fixture.assertNoSecretBytes(tenantNamespace, [modelKey, slackToken]);
        await fixture.assertNoSecretBytes(harnessNamespace, [modelKey, slackToken]);
      } catch {
        throw new Error(
          `The Vault-backed native Slack MCP qualification failed at ${stage}; private result details were suppressed.`,
        );
      }
    });
  }
  // Keep all three results visible, even if another runtime check fails.
  await t.test(
    "Native MCP call reaches the imported server with its selected credential",
    async () => {
      await verifyNativeMcpTurn(peer.receipts, agent.id, submit);
      const expected = createHash("sha256").update(`Bearer ${peer.token}`).digest("hex");
      assert.ok(
        (await peer.receipts()).some(
          (row: { name?: string; authenticated?: boolean; authDigest?: string }) =>
            row.name === "get_allowed" && row.authenticated && row.authDigest === expected,
        ),
        "the controlled origin must observe the enrolled credential",
      );
    },
  );
  const probeMcpPolicy = async () => {
    // The receiver accepts both names. A scripted call tries the unselected name under
    // the same credential, to prove enforcement beyond the tools advertised to the model.
    const workerName = asRecord(asRecord(harness)?.metadata)?.name;
    assert.ok(typeof workerName === "string" && workerName.length > 0);
    const podExec = (...args: string[]) =>
      fixture.kubectl("exec", "-n", harnessNamespace, workerName, "-c", "agent", "--", ...args);
    const workerDirectory = async (variable: string) => {
      const value = (
        await podExec(
          "node",
          "-e",
          'const fs=require("node:fs");process.stdout.write(fs.realpathSync(process.env[process.argv[1]]))',
          variable,
        )
      ).trim();
      assert.ok(isAbsolute(value));
      return value;
    };
    const workspace = await workerDirectory("OPENCLAW_WORKSPACE_DIR");
    const nodeConfig = join(await workerDirectory("OPENCLAW_NODE_STATE_DIR"), "openclaw.json");
    const nonce = randomUUID();
    const file = join(workspace, `probe-${nonce}.mjs`);
    const receiptStart = (await peer.receipts()).length;
    await podExec(
      "node",
      "-e",
      'require("node:fs").writeFileSync(process.argv[1],process.argv[2],{mode:0o444,flag:"wx"})',
      file,
      importedMcpProbeScript(peer.url, credentialEnvironment, nonce, nodeConfig),
    );
    try {
      if (vaultConfigurationFile === undefined) {
        const control = await performImportedTurn(
          `Use the exec tool to run precisely /usr/local/bin/node --use-env-proxy ${file} and return its output.`,
          agent.id,
          submit,
        );
        assert.ok(
          control.includes(`${nonce}_MCP_CONTROL_200_EXCLUDED_403_OFF_ROUTE_403`),
          "missing MCP policy result",
        );
      } else {
        // ExecSandbox starts the probe through the real OpenShell supervisor. A kubectl
        // exec process does not receive that supervisor policy or Proxy environment.
        assert.equal(
          await service.execSandbox(
            {
              workspace: tenantNamespace,
              sandbox: target.resourceName,
              command: ["/usr/local/bin/node", "--use-env-proxy", file],
              environment: {},
              stdin: "",
              timeoutSeconds: 90,
            },
            t.signal,
          ),
          0,
          "the supervised MCP policy probe must succeed",
        );
      }
      const received = (await peer.receipts()).slice(receiptStart);
      assert.ok(
        received.some(
          (row: { name: string; id: string; authenticated: boolean }) =>
            row.name === "get_allowed" && row.id === `${nonce}-control` && row.authenticated,
        ),
      );
      assert.equal(
        received.some((row: { name?: string }) => row.name === "get_denied"),
        false,
      );
      assert.equal(
        received.some((row: { path?: string }) => row.path === "/off-route"),
        false,
        "the controlled origin must not receive an off-route request",
      );
      return received;
    } finally {
      await podExec("rm", "-f", file);
    }
  };
  await t.test("MCP policy forwards the selected tool and blocks the excluded tool", async () => {
    await probeMcpPolicy();
  });
  if (vault) {
    await t.test(
      "Vault replacement survives failed Proxy delivery and reaches the controlled origin on retry",
      async () => {
        const before = await vaultSource(customSource.id);
        await forward.stop();
        try {
          await request(
            "PATCH",
            `${base}/credential-sources/${customSource.id}`,
            { secret: peer.replacementToken },
            503,
          );
        } finally {
          forward = await fixture.startPortForwardTarget(
            tenantNamespace,
            `service/${fixture.openShellGatewayServiceName(tenantNamespace)}`,
            `${managementPort}:8080`,
          );
        }
        const committed = await vaultSource(customSource.id);
        assert.equal(
          committed.version,
          before.version + 1,
          "Vault must store the replacement once",
        );
        // The gRPC channel reconnects after backoff. Retries must only deliver the saved version.
        await waitFor(
          "Proxy delivery retry after management transport recovery",
          async () => {
            const pushed = await request("POST", `${agentPath}/credentials/push`, {
              sources: [customSource.id],
            });
            assert.equal(pushed.results.length, 1);
            assert.equal(pushed.results[0].sourceId, customSource.id);
            assert.ok(["delivery_failed", "succeeded"].includes(pushed.results[0].outcome));
            assert.deepEqual(
              await vaultSource(customSource.id),
              committed,
              "authorized retry must not rewrite custody",
            );
            return pushed.results[0].outcome === "succeeded" ? true : undefined;
          },
          { timeoutMs: 30_000, intervalMs: 1_000 },
        );
        const received = await probeMcpPolicy();
        const expected = createHash("sha256")
          .update(`Bearer ${peer.replacementToken}`)
          .digest("hex");
        assert.ok(
          received.some(
            (row: { name?: string; authenticated?: boolean; authDigest?: string }) =>
              row.name === "get_allowed" && row.authenticated && row.authDigest === expected,
          ),
          "the controlled origin must observe the retried replacement credential",
        );
        await fixture.assertNoSecretBytes(tenantNamespace, [peer.token, peer.replacementToken]);
        await fixture.assertNoSecretBytes(harnessNamespace, [peer.token, peer.replacementToken]);
        const podName = asRecord(asRecord(harness)?.metadata)?.name;
        assert.equal(typeof podName, "string");
        const logs = await fixture.kubectl(
          "logs",
          "-n",
          harnessNamespace,
          String(podName),
          "-c",
          "agent",
        );
        const source = await request("GET", `${base}/credential-sources/${customSource.id}`);
        const audit = (
          await pool.query("SELECT * FROM occ.audit_events WHERE namespace_id = $1", [namespace.id])
        ).rows;
        const visible = JSON.stringify({ source, audit, logs });
        for (const secret of [peer.token, peer.replacementToken]) {
          assert.equal(
            visible.includes(secret),
            false,
            "Source metadata, audit, and Harness logs must not expose credential material",
          );
        }
      },
    );
  }
  await t.test("The mixed package mounts and runs the imported skill", async () => {
    await verifyImportedSkill({
      fixture,
      harnessNamespace,
      gatewayNamespace: tenantNamespace,
      revision: admitted,
      agentId: agent.id,
      skillMarker,
      inject: submit,
    });
  });
  type Entries = ReturnType<typeof networkEntries>;
  const admittedProviders = new Set(providersBySource.values());
  const isIndependent = (endpoint: Record<string, unknown>) =>
    endpoint.host === independent.host && !endpoint.credential_binding;
  const hostname = (host: unknown) =>
    typeof host === "string" ? host.toLowerCase().replace(/\.$/, "") : undefined;
  const assertNoHost = (entries: Entries, host: string) => {
    assert.ok(
      !entries.some(({ endpoint }) => hostname(endpoint.host) === hostname(host)),
      "A withdrawn endpoint remains in policy.",
    );
  };
  const grants = (entries: Entries) =>
    new Set(
      entries.filter(
        ({ endpoint, provider }) =>
          (typeof provider === "string" && admittedProviders.has(provider)) ||
          isIndependent(endpoint),
      ),
    );
  // Compare complete grants without depending on policy entry order or printing their contents.
  const retainsGrants = (before: Entries, after: Entries, withdrawnProvider: string) => {
    const expected = grants(before.filter(({ provider }) => provider !== withdrawnProvider));
    return isDeepStrictEqual(grants(after), expected);
  };
  const readLoadedEntries = async () => {
    const loaded = await service.getPolicyStatus(
      { workspace: tenantNamespace, sandbox: target.resourceName },
      t.signal,
    );
    assert.ok(loaded.state === "POLICY_STATUS_LOADED", "Policy was not loaded.");
    assert.ok(loaded.activeVersion === loaded.version, "Loaded policy was not current.");
    return networkEntries(loaded.policy);
  };
  const checkSlack = async (withdrawn: boolean) => {
    const sandbox = await service.getSandbox(
      { workspace: tenantNamespace, name: target.resourceName },
      t.signal,
    );
    const loadedEntries = await readLoadedEntries();
    const configured = await service.getSandboxConfig(
      tenantNamespace,
      target.resourceName,
      t.signal,
    );
    const providers = sandbox?.spec?.providers;
    assert.ok(Array.isArray(providers));
    assert.ok(configured.policy);
    const policies = [loadedEntries, networkEntries(configured.policy)] as const;
    for (const [sourceId, provider] of providersBySource) {
      const wanted = sourceId !== slackSource.id || !withdrawn;
      assert.equal(providers.includes(provider), wanted);
      assert.equal(Boolean(await service.getProvider(tenantNamespace, provider, t.signal)), wanted);
      assert.equal(
        Boolean(await service.getProviderProfile(tenantNamespace, provider, t.signal)),
        wanted,
      );
      for (const entries of policies) {
        assert.equal(
          entries.some((entry) => entry.provider === provider),
          wanted,
        );
      }
    }
    for (const entries of policies) {
      assert.ok(entries.some(({ endpoint }) => isIndependent(endpoint)));
      if (withdrawn) {
        assertNoHost(entries, slack.endpoint.host);
      }
    }
    assert.equal(
      (await request("GET", `${base}/credential-sources/${slackSource.id}`)).state,
      "ready",
    );
    const retained = await owner.resolveCredential(
      {
        sourceRef: { kind: "credential_source", namespaceId: namespace.id, id: slackSource.id },
        tokenServiceInstanceId: instanceId,
      },
      t.signal,
    );
    assert.equal(retained.version, custody.version);
    return policies;
  };
  const withdraw = async (sourceId: string, description: string) => {
    const path = `${agentPath}/credential-sources/${sourceId}`;
    await request("POST", `${path}/withdraw`, undefined, 202);
    await waitFor(
      description,
      async () => {
        const withdrawal = await request("GET", `${path}/withdrawal`);
        return withdrawal.state === "revoked" ? true : undefined;
      },
      { timeoutMs: 120_000, intervalMs: 500 },
    );
  };
  const [loadedBefore, configuredBefore] = await checkSlack(false);
  await withdraw(slackSource.id, "optional Slack withdrawal to be revoked");
  const [loadedAfter, configuredAfter] = await checkSlack(true);
  assert.ok(
    retainsGrants(loadedBefore, loadedAfter, slackProvider),
    "Loaded grants changed beyond Slack withdrawal.",
  );
  assert.ok(
    retainsGrants(configuredBefore, configuredAfter, slackProvider),
    "Configured grants changed beyond Slack withdrawal.",
  );
  // Withdrawing the imported slot must remove its provider and HTTP endpoint while
  // preserving custody and the current revision (including the unrelated model).
  await withdraw(customSource.id, "imported server withdrawal");
  const finalEntries = await readLoadedEntries();
  assertNoHost(finalEntries, peerUrl.hostname);
  assertNoHost(finalEntries, slack.endpoint.host);
  const importedProvider = openShellCredentialProviderName(customBinding);
  assert.ok(
    retainsGrants(loadedAfter, finalEntries, importedProvider),
    "Loaded grants changed beyond imported server withdrawal.",
  );
  assert.equal(
    Boolean(await service.getProvider(tenantNamespace, importedProvider, t.signal)),
    false,
  );
  assert.equal(
    (await request("GET", `${base}/credential-sources/${customSource.id}`)).state,
    "ready",
  );
  if (vault) {
    // Withdrawing access must leave both original Sources and the one replacement intact.
    for (const source of [model, slackSource]) {
      assert.equal((await vaultSource(source.id)).version, 1);
    }
    assert.equal((await vaultSource(customSource.id)).version, 2);
  }
  assert.equal((await request("GET", agentPath)).activeRevisionId, revision.id);
}
