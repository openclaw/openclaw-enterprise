import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { TestContext } from "node:test";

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
  managedCliInstalls,
  managedMcpInstalls,
} from "../../apps/controller/src/drivers/plugin/managed-catalog.ts";
import { openShellCredentialProviderName } from "../../apps/controller/src/drivers/sandbox/openshell/credential-policy.ts";
import { GrpcOpenShellGatewayClient } from "../../apps/controller/src/backends/openshell/gateway-client.ts";
import { createControllerWorker } from "../../apps/controller/src/worker.ts";
import { OpenClawController } from "../../packages/occ/src/index.ts";
import { asRecord } from "../../packages/utils/src/index.ts";
import { normalizeOpenShellModelId } from "../../scripts/ci/openshell-model-inputs.ts";
import { createEnvoyWorkspaceGatewayPlan } from "./envoy-workspace-gateway.mjs";
import { createHarnessConfiguration, nativeAdminGatewayAuth } from "./harness-configuration.ts";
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
  waitForOpenShellRevisionActivation,
} from "./openshell-kubernetes-real.mjs";
import { createPostgresAgentApp } from "./postgres-agent-app.mjs";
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
          .map((endpoint) => ({ binaries: rule.binaries, endpoint }))
      : [];
  });
}

function endpoints(policy: unknown) {
  return networkEntries(policy).map(({ endpoint }) => endpoint);
}

// kubectl exec starts outside the native worker's environment. Read the
// prepared worker configuration, proxy settings, and issued placeholder from
// the real Pod so direct CLI checks exercise the installed package and Sandbox
// request policy.
const jiraCliProbe = String.raw`
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const [site, binary, ...args] = process.argv.slice(1);
const vars = JSON.parse(process.env.OPENCLAW_NATIVE_INFERENCE_CONFIG ?? "{}").env?.vars ?? {};
for (const name of ["JIRA_SERVER", "JIRA_LOGIN", "JIRA_AUTH_TYPE", "JIRA_CONFIG_FILE"]) {
  if (typeof vars[name] !== "string" || vars[name].trim() === "") {
    throw new Error("The native worker lacks a required Jira setting.");
  }
}
const workers = [];
const proxyNames = new Set(["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy", "SSL_CERT_FILE", "SSL_CERT_DIR"]);
for (const pid of fs.readdirSync("/proc").filter((name) => /^[0-9]+$/.test(name))) {
  try {
    const entries = fs.readFileSync("/proc/" + pid + "/environ", "utf8").split("\0");
    const marker = entries.find((entry) => entry.startsWith("JIRA_API_TOKEN="))?.slice(15);
    if (/^openshell:resolve:env:s[0-9a-f]{64}_JIRA_API_TOKEN$/.test(marker ?? "")) {
      const proxy = Object.fromEntries(entries.filter((entry) => proxyNames.has(entry.split("=", 1)[0])).map((entry) => [entry.slice(0, entry.indexOf("=")), entry.slice(entry.indexOf("=") + 1)]));
      workers.push({ marker, proxy });
    }
  } catch (error) {
    if (error.code !== "ENOENT" && error.code !== "EACCES") throw error;
  }
}
const markers = new Set(workers.map(({ marker }) => marker));
if (markers.size !== 1) throw new Error("The native worker lacks one issued Jira placeholder.");
// OpenShell can enforce either explicit proxy egress or transparent egress. Only
// copy proxy settings when this worker has them; the Sandbox still enforces the
// selected Jira host and request rules in either mode.
const network = workers.find(({ proxy }) => proxy.HTTPS_PROXY || proxy.https_proxy)?.proxy ?? {};
const result = spawnSync(binary, args, {
  env: { ...process.env, ...vars, ...network, ...(site && { JIRA_SERVER: site }), JIRA_API_TOKEN: [...markers][0] },
  encoding: "utf8",
  timeout: 20_000,
});
if (result.error || result.status !== 0) {
  const detail = String(result.stderr || result.stdout || result.error?.message || "")
    .replace(/openshell:resolve:env:s[0-9a-f]{64}_JIRA_API_TOKEN/g, "[Jira placeholder]")
    .replace(/(Bearer|Basic)\s+[^\s]+/gi, "$1 [redacted]")
    .replace(/[A-Za-z0-9+/=]{80,}/g, "[long value]");
  process.stderr.write("Jira CLI request failed: " + detail.trim().slice(-500) + "\n");
  process.exit(13);
}
process.stdout.write(result.stdout);
`;

export async function verifyOpenShellOptionalPluginWithdrawal(t: TestContext): Promise<void> {
  assert.ok(
    databaseUrl,
    "The native withdrawal scenario requires a migrated disposable PostgreSQL database.",
  );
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
    openShellWorkspaceHelmChart: process.env.OCC_TEST_OPENSHELL_WORKSPACE_HELM_CHART,
    signal: t.signal,
  });
  assert.equal(process.env.OCC_TEST_OPENSHELL_HARNESS, "openclaw");
  await fixture.validateOpenShellPrerequisites();
  const modelKey = process.env.OPENAI_API_KEY;
  const modelName = normalizeOpenShellModelId(process.env.OCC_TEST_OPENAI_MODEL ?? "");
  assert.ok(modelKey, "The real OpenClaw startup requires an authorized model credential.");
  assert.ok(modelName.trim(), "The real OpenClaw startup requires an authorized model.");
  const platformNamespace = `oce-optional-${randomUUID().slice(0, 8)}`;
  const resources: {
    tenantNamespace?: string;
    worker?: ReturnType<typeof createControllerWorker>;
  } = {};
  t.after(async () => {
    await resources.worker?.stop();
    if (resources.tenantNamespace) {
      await fixture.kubectl(
        "delete",
        "namespace",
        resources.tenantNamespace,
        "--ignore-not-found=true",
        "--wait=false",
      );
    }
    await fixture.kubectl(
      "delete",
      "namespace",
      platformNamespace,
      "--ignore-not-found=true",
      "--wait=false",
    );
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
  const peer = await startImportedMcpEndpoint(t, fixture.kubectl, gatewayImage, { jira: true });
  const jiraFixture = peer.jira;
  assert.ok(jiraFixture);
  const peerUrl = new URL(peer.url);
  const { controller, createApp, inject, state, principal } = await createPostgresAgentApp(t, {
    label: "native-optional-plugin",
    authSecret: "native-optional-plugin-postgres-session-secret",
    appOptions: { nativeAdminGatewayApiKey: async () => gateway.apiKey },
  });
  const google = managedCliInstalls.find(({ id }) => id === "occ-plugin:google@1.0.0");
  const jira = managedCliInstalls.find(({ id }) => id === "occ-plugin:jira@1.0.0");
  const slack = managedMcpInstalls.find(({ id }) => id === "occ-plugin:slack@1.0.0");
  assert.ok(google && jira && slack);
  const ports = [{ from: 443, to: 443 }];
  const modelGrant = {
    id: "model",
    binary: "/usr/local/bin/node",
    host: "api.openai.com",
    ports,
  };
  const independent = {
    id: "independent",
    binary: google.binaryPath,
    host: "storage.googleapis.com",
    ports,
  };
  const configuration = createOpenShellTokenServiceInstallationConfiguration({
    authentication: { mode: "kubeconfig", kubeconfigPath, context: kubernetesContext },
    platformNamespace,
    gatewayImage,
    codexImage,
    cluster: kubernetesContext.replace(/^k3d-/, ""),
  });
  const startup = asRecord(configuration)!;
  const drivers = asRecord(startup.drivers)!;
  const backend = asRecord((startup.backend as unknown[])[0])!;
  const sandbox = asRecord(asRecord(drivers.sandbox)?.configuration)!;
  const sandboxKubernetes = asRecord(sandbox.kubernetes)!;
  // This mixed release exercises several native plugins in one worker. Match
  // the OpenShell Pod and Compute budgets so model turns can complete.
  configuration.drivers.compute.configuration.resources.agent.limits.memory = "3Gi";
  Object.assign(configuration.drivers.compute.configuration.resources.namespace.quota, {
    "limits.memory": "10Gi",
  });
  const agentLimits = asRecord(asRecord(sandboxKubernetes.agentResources)?.limits);
  assert.ok(agentLimits);
  agentLimits.memory = "3Gi";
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
    sandboxNetworkPolicyCeiling: [
      modelGrant,
      independent,
      { id: "google", binary: google.binaryPath, host: "*.googleapis.com", ports },
      { id: "jira", binary: jira.binaryPath, host: jiraFixture.host, ports },
      { id: "jira-other-site", binary: jira.binaryPath, host: jiraFixture.wrongHost, ports },
      { id: "slack", binary: slack.binaryPath, host: slack.endpoint.host, ports },
      { id: "imported", binary: slack.binaryPath, host: peerUrl.hostname, ports },
    ],
  });
  Reflect.deleteProperty(configuration.drivers.compute.configuration.network, "gatewayClients");
  Object.assign(configuration.drivers.compute.configuration, { gatewayRouting: gateway.routing });
  configuration.drivers.compute.configuration.network.gatewayTrustedProxyCidrs =
    gateway.nativeOptions.gatewayAuth.trustedProxies;
  sandbox.gateway = {};
  sandboxKubernetes.serviceAccount = { mode: "gatewayConfigured" };
  Reflect.deleteProperty(asRecord(sandboxKubernetes.sandboxDataMount)!, "claimName");
  const initial = await loadInstallationFile(t, configuration, { environment });
  assert.ok(initial);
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
  await fixture.installOpenShellGateway(tenantNamespace, {
    sandboxServiceAccountName: "openshell-sandbox",
    upstreamProxy: {
      ...peer.upstreamProxy,
      noProxy: ["api.openai.com", ".svc.cluster.local", "localhost", "127.0.0.1"].join(","),
    },
  });
  const forward = await fixture.startOpenShellGatewayPortForward(tenantNamespace);
  t.after(() => forward.stop());
  backend.configuration = {
    endpoint: forward.url,
    insecureTransport: "network-policy",
  };
  const runtime = await loadInstallationFile(t, configuration, { environment });
  assert.ok(runtime?.sandboxDriver);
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
    ...installationControllerOptions(runtime.installation),
    // Pin issuer metadata independently of the request. The controlled response
    // supports the public test client used with the synthetic grant below.
    oauthIssuer: fixtureOAuthIssuer(
      {
        issuer: "https://accounts.google.com",
        authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
        tokenUrl: "https://oauth2.googleapis.com/token",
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
  await installTokenServiceDriver(native, runtime, state);
  installSelectedSandboxDrivers(native, runtime);
  native.installPluginDrivers([new OCCPluginDriver()]);
  const app = createApp(native);
  const request = async (method: string, path: string, body?: unknown, expected = 200) => {
    const response = await inject(method, path, body, app);
    const responseBody = response.json();
    const apiError = asRecord(asRecord(responseBody)?.error);
    const errorCode = apiError?.code;
    // Include only the stable error code; response bodies can contain credential details.
    assert.equal(
      response.statusCode,
      expected,
      `${method} ${path} returned an unexpected status (${String(errorCode ?? "unknown")})`,
    );
    return responseBody?.data;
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
  // the Google account's exchange are fixtures. The new package is absent from the image.
  const skillMarker = `IMPORTED_SKILL_${randomUUID()}`;
  const archiveBase64 = await importedPluginPackage(t, skillMarker, { mcpUrl: peer.url });
  const preview = await request("POST", `${base}/plugin-releases/preview`, { archiveBase64 });
  const release = await request("POST", `${base}/plugin-releases`, {
    archiveBase64,
    digest: preview.digest,
    archiveSha256: preview.archiveSha256,
  });
  const customPluginId = `occ-import:${release.digest}`;
  const customTemplate = await request(
    "POST",
    "/connection-templates",
    {
      namespaceId: namespace.id,
      displayName: "Imported fixture server",
      mode: "static",
      destinations: [{ method: "POST", host: peerUrl.hostname, port: 443, path: peerUrl.pathname }],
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
          method: "POST",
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
      secret: randomUUID(),
    },
    201,
  );
  const jiraTemplate = await request(
    "POST",
    "/connection-templates",
    {
      namespaceId: namespace.id,
      displayName: "Jira CLI operations",
      mode: "static",
      destinations: [
        ...["GET", "POST", "PUT"].flatMap((method) =>
          ["/rest/api/2/**", "/rest/api/3/**", "/rest/agile/1.0/**"].map((path) => ({
            method,
            host: jiraFixture.host,
            port: 443,
            path,
          })),
        ),
        { method: "DELETE", host: jiraFixture.host, port: 443, path: "/rest/api/2/**" },
      ],
    },
    201,
  );
  const jiraSource = await request(
    "POST",
    base + "/credential-sources",
    {
      name: "Jira",
      type: "static",
      connectionTemplateId: jiraTemplate.id,
      secret: jiraFixture.token,
    },
    201,
  );
  const googleSlot = google.credentials.account;
  if (!googleSlot || googleSlot.delivery.presentation !== "bearer" || !("issuer" in googleSlot)) {
    throw new Error("The reviewed Google slot must use Bearer delivery.");
  }
  const scopes = ["https://www.googleapis.com/auth/gmail.modify"];
  const gmail = { host: "gmail.googleapis.com", port: 443, path: "/gmail/v1/users/me/messages" };
  const templateSettings = {
    displayName: "Google account",
    mode: "manual",
    issuer: googleSlot.issuer,
    authorizationUrl: `${googleSlot.issuer}/o/oauth2/v2/auth`,
    tokenUrl: googleSlot.tokenEndpoint,
    scopes,
    destinations: [gmail],
  };
  const googleTemplate = await request(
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
      issuer: googleSlot.issuer,
      displayName: "Google fixture client",
      clientId: randomUUID(),
      allowedTokenUrls: [googleSlot.tokenEndpoint],
      tokenEndpointAuthMethod: "none",
    },
    201,
  );
  const googleSource = await owner.createSource(
    {
      type: "oauth2-refresh-token",
      namespaceId: namespace.id,
      name: "Google",
      connectionTemplateId: googleTemplate.id,
      consent: {
        kind: "connection_template",
        ownerPrincipalId: principal.id,
        version: googleTemplate.current.version,
        oauthClientId: client.id,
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
  Object.assign(values, {
    env: {
      vars: {
        JIRA_SERVER: "https://" + jiraFixture.host,
        JIRA_LOGIN: jiraFixture.login,
        JIRA_AUTH_TYPE: "basic",
        JIRA_CONFIG_FILE: "/usr/local/lib/oce/plugins/jira/config.yml",
      },
    },
  });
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
        driverPolicy: {
          releaseSha256: release.digest,
          servers: { probe: { sourceId: customSource.id, toolNames: ["get_allowed"] } },
        },
      },
      [google.id]: {
        enabled: true,
        driverPolicy: {
          releaseSha256: google.releaseSha256,
          credentials: { account: googleSource.id },
        },
      },
      [jira.id]: {
        enabled: true,
        driverPolicy: {
          releaseSha256: jira.releaseSha256,
          site: "https://" + jiraFixture.host,
          credentials: { account: jiraSource.id },
        },
      },
      [slack.id]: {
        enabled: true,
        driverPolicy: {
          releaseSha256: slack.releaseSha256,
          credentials: { [slack.slotId]: slackSource.id },
          toolNames: ["slack_search_public"],
        },
      },
    },
  });
  await request("PATCH", `${agentPath}/sandbox-policy/networking/editing`, { enabled: true });
  // Jira's selected Credential Template supplies its restricted routes. A broad
  // host-only grant would conflict with those method and path limits.
  await request("PUT", `${agentPath}/sandbox-policy/networking`, {
    expectedVersion: 1,
    additions: [modelGrant, independent],
  });
  const revision = await request("POST", `${agentPath}/deploy`, {}, 202);
  const admitted = await state.read((view) =>
    view.revisions.findRevision(namespace.id, agent.id, revision.id),
  );
  assert.ok(admitted?.credentialDeployment);
  assert.equal(admitted.credentialDeployment.bindings.length, 5);
  const customBinding = admitted.credentialDeployment.bindings.find(
    (binding) => binding.sourceRef.id === customSource.id,
  );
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
  const service = new GrpcOpenShellGatewayClient({ endpoint: forward.url });
  t.after(() => service.close());
  const worker = createControllerWorker({
    pool: new pg.Pool({ connectionString: databaseUrl }),
    drivers: runtime,
    pollIntervalMs: 100,
    emit() {},
  });
  resources.worker = worker;
  await worker.start();
  await waitForOpenShellRevisionActivation(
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
      reportDeploymentStatusOnTimeout: true,
    },
  );
  assert.ok(runtime.sandboxDriver.harnessResource);
  const target = runtime.sandboxDriver.harnessResource({
    namespace: sandboxContext.namespace,
    revision: admitted,
  });
  const submit = (method: string, path: string, body: unknown) => inject(method, path, body, app);
  const cliForPod = async (pod: string, site: string | undefined, ...args: string[]) => {
    try {
      return await fixture.kubectl(
        "exec",
        "-n",
        tenantNamespace,
        pod,
        "-c",
        "agent",
        "--",
        "node",
        "-e",
        jiraCliProbe,
        "--",
        site ?? "",
        jira.binaryPath,
        ...args,
      );
    } catch (error) {
      if (error instanceof Error) {
        const output = "stderr" in error ? String(error.stderr ?? "") : error.message;
        const safe = output
          .replace(/openshell:resolve:env:s[0-9a-f]{64}_JIRA_API_TOKEN/gu, "[Jira placeholder]")
          .replace(/(Bearer|Basic)\s+[^\s]+/giu, "$1 [redacted]")
          .replace(/[A-Za-z0-9+/=]{80,}/gu, "[long value]");
        error.message = `Jira CLI probe failed: ${safe.trim().slice(-500)}`;
      }
      throw error;
    }
  };
  await t.test("Jira CLI reads and changes work within its selected site and routes", async () => {
    const pod = await fixture.waitForProviderHarnessPod(tenantNamespace, admitted);
    const workerName = asRecord(asRecord(pod)?.metadata)?.name;
    assert.ok(typeof workerName === "string" && workerName.length > 0);
    const cli = (...args: string[]) => cliForPod(workerName, undefined, ...args);
    // The executable and Source-backed Basic credential must reach the controlled
    // receiver from the real Agent Pod before testing its denied requests.
    const issue = await cli("issue", "view", "QA-1", "--raw");
    assert.ok(issue.includes(jiraFixture.marker), "the CLI did not return the Jira issue");
    assert.ok(
      (await peer.receipts()).some(
        (row: { provider?: string; method?: string; path?: string; authenticated?: boolean }) =>
          row.provider === "jira" &&
          row.method === "GET" &&
          row.path?.startsWith("/rest/api/3/issue/QA-1") &&
          row.authenticated,
      ),
      "the endpoint did not receive an authenticated issue read",
    );
    const search = await cli("issue", "list", "-p", "QA", "-q", "project = QA", "--raw");
    assert.ok(search.includes(jiraFixture.marker), "the CLI did not return the Jira search result");
    assert.ok(
      (await peer.receipts()).some(
        (row: { provider?: string; method?: string; path?: string; authenticated?: boolean }) =>
          row.provider === "jira" &&
          row.method === "GET" &&
          row.path?.startsWith("/rest/api/3/search/jql?") &&
          row.authenticated,
      ),
      "the endpoint did not receive an authenticated search",
    );
    const projects = await cli("project", "list");
    assert.ok(projects.includes("QA"), "the CLI did not return the Jira project");
    assert.ok(
      (await peer.receipts()).some(
        (row: { provider?: string; method?: string; path?: string; authenticated?: boolean }) =>
          row.provider === "jira" &&
          row.method === "GET" &&
          row.path?.startsWith("/rest/api/2/project") &&
          row.authenticated,
      ),
      "the endpoint did not receive an authenticated project read",
    );
    const commandFailed = (error: unknown) =>
      error instanceof Error && "code" in error && typeof error.code === "number" && error.code > 0;
    const comment = `QA comment ${randomUUID()}`;
    const added = await cli("issue", "comment", "add", "QA-1", comment, "--no-input");
    assert.ok(added.includes("Comment added"), "the CLI did not report a Jira comment");
    assert.ok(
      (await peer.receipts()).some(
        (row: {
          provider?: string;
          method?: string;
          path?: string;
          authenticated?: boolean;
          commentBody?: string;
        }) =>
          row.provider === "jira" &&
          row.method === "POST" &&
          row.path === "/rest/api/2/issue/QA-1/comment" &&
          row.authenticated &&
          row.commentBody === comment,
      ),
      "the endpoint did not receive the authenticated comment",
    );
    const createdSummary = `Created QA ${randomUUID()}`;
    const created = await cli(
      "issue",
      "create",
      "-p",
      "QA",
      "-t",
      "Task",
      "-s",
      createdSummary,
      "--no-input",
      "--raw",
    );
    assert.equal(JSON.parse(created).key, "QA-2", "the CLI did not create the disposable issue");
    assert.ok(
      (await peer.receipts()).some(
        (row: {
          provider?: string;
          method?: string;
          path?: string;
          authenticated?: boolean;
          issueSummary?: string;
        }) =>
          row.provider === "jira" &&
          row.method === "POST" &&
          row.path === "/rest/api/2/issue" &&
          row.authenticated &&
          row.issueSummary === createdSummary,
      ),
      "the endpoint did not receive an authenticated issue creation",
    );
    const createdIssue = JSON.parse(await cli("issue", "view", "QA-2", "--raw"));
    assert.equal(createdIssue.fields.summary, createdSummary);
    const updatedSummary = `Updated QA ${randomUUID()}`;
    const edited = await cli("issue", "edit", "QA-2", "-s", updatedSummary, "--no-input");
    assert.ok(edited.includes("Issue updated"), "the CLI did not report an issue edit");
    assert.ok(
      (await peer.receipts()).some(
        (row: {
          provider?: string;
          method?: string;
          path?: string;
          authenticated?: boolean;
          issueSummary?: string;
        }) =>
          row.provider === "jira" &&
          row.method === "PUT" &&
          row.path === "/rest/api/2/issue/QA-2" &&
          row.authenticated &&
          row.issueSummary === updatedSummary,
      ),
      "the endpoint did not receive an authenticated issue edit",
    );
    const updatedIssue = JSON.parse(await cli("issue", "view", "QA-2", "--raw"));
    assert.equal(updatedIssue.fields.summary, updatedSummary);
    const deleted = await cli("issue", "delete", "QA-2");
    assert.ok(deleted.includes("removed"), "the CLI did not report an issue deletion");
    assert.ok(
      (await peer.receipts()).some(
        (row: { provider?: string; method?: string; path?: string; authenticated?: boolean }) =>
          row.provider === "jira" &&
          row.method === "DELETE" &&
          row.path === "/rest/api/2/issue/QA-2" &&
          row.authenticated,
      ),
      "the endpoint did not receive an authenticated issue deletion",
    );
    await assert.rejects(cli("issue", "view", "QA-2", "--raw"), commandFailed);
    const otherPathBefore = (await peer.receipts()).length;
    await assert.rejects(
      cliForPod(
        workerName,
        "https://" + jiraFixture.host + "/outside",
        "issue",
        "view",
        "QA-1",
        "--raw",
      ),
      commandFailed,
    );
    assert.equal(
      (await peer.receipts())
        .slice(otherPathBefore)
        .some((row: { provider?: string }) => row.provider === "jira"),
      false,
    );
    const wrongSiteBefore = (await peer.receipts()).length;
    await assert.rejects(
      cliForPod(workerName, "https://" + jiraFixture.wrongHost, "issue", "view", "QA-1", "--raw"),
      commandFailed,
    );
    assert.equal(
      (await peer.receipts())
        .slice(wrongSiteBefore)
        .some((row: { provider?: string }) => row.provider === "jira"),
      false,
    );
  });
  await t.test("the Agent uses the selected Jira skill to read and change an issue", async () => {
    // The active revision can precede Envoy accepting its chat route. The direct
    // CLI proof above stays independent of this routing prerequisite.
    await waitFor(
      "Agent chat route acceptance",
      async () => {
        const routes = asRecord(
          JSON.parse(
            await fixture.kubectl("get", "httproutes", "-n", tenantNamespace, "-o", "json"),
          ),
        )?.items;
        assert.ok(Array.isArray(routes));
        const chatRoute = routes.map(asRecord).find((route) => {
          const name = asRecord(route?.metadata)?.name;
          return typeof name === "string" && name.startsWith("chat-");
        });
        const parents = asRecord(chatRoute?.status)?.parents;
        return Array.isArray(parents) &&
          parents.some((parent) => {
            const conditions = asRecord(parent)?.conditions;
            return (
              Array.isArray(conditions) &&
              conditions.some(
                (condition) =>
                  asRecord(condition)?.type === "Accepted" &&
                  asRecord(condition)?.status === "True",
              )
            );
          })
          ? true
          : undefined;
      },
      { timeoutMs: 180_000, intervalMs: 500 },
    );
    const beforeTurn = (await peer.receipts()).length;
    const jiraResult = await performImportedTurn(
      "Use the exec tool to run jira issue view QA-1 --raw. Return the command output.",
      agent.id,
      submit,
    );
    assert.ok(
      (await peer.receipts())
        .slice(beforeTurn)
        .some(
          (row: { provider?: string; method?: string; path?: string; authenticated?: boolean }) =>
            row.provider === "jira" &&
            row.method === "GET" &&
            row.path?.startsWith("/rest/api/3/issue/QA-1") &&
            row.authenticated,
        ),
      "the Agent did not issue an authenticated Jira read",
    );
    assert.ok(jiraResult.includes(jiraFixture.marker), "the Agent did not return the Jira issue");
    const agentComment = `Agent QA comment ${randomUUID()}`;
    const beforeWrite = (await peer.receipts()).length;
    const commentResult = await performImportedTurn(
      `Use the exec tool to run jira issue comment add QA-1 '${agentComment}' --no-input. Return the command output.`,
      agent.id,
      submit,
    );
    assert.ok(commentResult.includes("Comment added"), "the Agent did not report a Jira comment");
    assert.ok(
      (await peer.receipts())
        .slice(beforeWrite)
        .some(
          (row: {
            provider?: string;
            method?: string;
            path?: string;
            authenticated?: boolean;
            commentBody?: string;
          }) =>
            row.provider === "jira" &&
            row.method === "POST" &&
            row.path === "/rest/api/2/issue/QA-1/comment" &&
            row.authenticated &&
            row.commentBody === agentComment,
        ),
      "the Agent did not issue the authenticated Jira comment",
    );
  });
  // Keep independent runtime results visible, even if another check fails.
  await t.test("Native MCP call reaches the imported server with its selected credential", () =>
    verifyNativeMcpTurn(peer.receipts, agent.id, submit),
  );
  await t.test("MCP policy forwards the selected tool and blocks the excluded tool", async () => {
    // The receiver accepts both names. A scripted call tries the unselected name under
    // the same credential, to prove enforcement beyond the tools advertised to the model.
    const pod = await fixture.waitForProviderHarnessPod(tenantNamespace, admitted);
    const workerName = asRecord(asRecord(pod)?.metadata)?.name;
    assert.ok(typeof workerName === "string" && workerName.length > 0);
    const podExec = (...args: string[]) =>
      fixture.kubectl("exec", "-n", tenantNamespace, workerName, "-c", "agent", "--", ...args);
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
      const control = await performImportedTurn(
        `Use the exec tool to run precisely /usr/local/bin/node --use-env-proxy ${file} and return its output.`,
        agent.id,
        submit,
      );
      assert.ok(
        control.includes(`${nonce}_MCP_CONTROL_200_EXCLUDED_403`),
        "missing MCP policy result",
      );
      const received = (await peer.receipts()).slice(receiptStart);
      assert.ok(
        received.some(
          (row: { name: string; id: string; authenticated: boolean }) =>
            row.name === "get_allowed" && row.id === `${nonce}-control` && row.authenticated,
        ),
      );
      assert.equal(
        received.some((row: { name: string }) => row.name === "get_denied"),
        false,
      );
    } finally {
      await podExec("rm", "-f", file);
    }
  });
  await t.test("The mixed package mounts and runs the imported skill", async () => {
    await verifyImportedSkill({
      fixture,
      tenantNamespace,
      gatewayNamespace: tenantNamespace,
      revision: admitted,
      agentId: agent.id,
      skillMarker,
      inject: submit,
    });
  });
  const check = async (withdrawn: boolean) => {
    const sandbox = await service.getSandbox(
      { workspace: tenantNamespace, name: target.resourceName },
      t.signal,
    );
    const loaded = await service.getPolicyStatus(
      { workspace: tenantNamespace, sandbox: target.resourceName },
      t.signal,
    );
    const configured = await service.getSandboxConfig(
      tenantNamespace,
      target.resourceName,
      t.signal,
    );
    const providers = sandbox?.spec?.providers;
    assert.ok(Array.isArray(providers));
    assert.equal(loaded.state, "POLICY_STATUS_LOADED");
    assert.equal(loaded.activeVersion, loaded.version);
    assert.ok(configured.policy);
    const policies: readonly unknown[] = [loaded.policy, configured.policy];
    for (const binding of admitted.credentialDeployment!.bindings) {
      const wanted = binding.sourceRef.id !== slackSource.id || !withdrawn;
      const provider = openShellCredentialProviderName(binding);
      assert.equal(providers.includes(provider), wanted);
      assert.equal(Boolean(await service.getProvider(tenantNamespace, provider, t.signal)), wanted);
      assert.equal(
        Boolean(await service.getProviderProfile(tenantNamespace, provider, t.signal)),
        wanted,
      );
      for (const policy of policies) {
        assert.equal(
          endpoints(policy).some(
            (entry) => asRecord(entry.credential_binding)?.provider === provider,
          ),
          wanted,
        );
      }
    }
    for (const policy of policies) {
      assert.ok(
        endpoints(policy).some(
          (entry) => entry.host === independent.host && !entry.credential_binding,
        ),
      );
      if (withdrawn) {
        assert.equal(
          endpoints(policy).some((entry) => entry.host === slack.endpoint.host),
          false,
        );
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
    const retainedProviders = new Set(
      admitted
        .credentialDeployment!.bindings.filter((binding) => binding.sourceRef.id !== slackSource.id)
        .map(openShellCredentialProviderName),
    );
    return policies.map((policy) =>
      networkEntries(policy)
        .filter(({ endpoint }) => {
          const provider = asRecord(endpoint.credential_binding)?.provider;
          return (
            (typeof provider === "string" && retainedProviders.has(provider)) ||
            (endpoint.host === independent.host && !endpoint.credential_binding)
          );
        })
        .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))),
    );
  };
  const retainedBefore = await check(false);
  await request(
    "POST",
    `${agentPath}/credential-sources/${slackSource.id}/withdraw`,
    undefined,
    202,
  );
  await waitFor(
    "optional Slack withdrawal to be revoked",
    async () =>
      (await request("GET", `${agentPath}/credential-sources/${slackSource.id}/withdrawal`))
        .state === "revoked"
        ? true
        : undefined,
    { timeoutMs: 120_000, intervalMs: 500 },
  );
  const retainedAfter = await check(true);
  assert.deepEqual(retainedAfter, retainedBefore);
  // Withdrawing the imported slot must remove its provider and HTTP endpoint while
  // preserving custody and the current revision (including the unrelated model).
  await request(
    "POST",
    `${agentPath}/credential-sources/${customSource.id}/withdraw`,
    undefined,
    202,
  );
  await waitFor(
    "imported server withdrawal",
    async () =>
      (await request("GET", `${agentPath}/credential-sources/${customSource.id}/withdrawal`))
        .state === "revoked"
        ? true
        : undefined,
    { timeoutMs: 120_000, intervalMs: 500 },
  );
  const loaded = await service.getPolicyStatus(
    { workspace: tenantNamespace, sandbox: target.resourceName },
    t.signal,
  );
  assert.equal(loaded.state, "POLICY_STATUS_LOADED");
  assert.equal(loaded.activeVersion, loaded.version);
  assert.equal(
    endpoints(loaded.policy).some((entry) => entry.host === peerUrl.hostname),
    false,
  );
  const importedProvider = openShellCredentialProviderName(customBinding);
  assert.equal(
    Boolean(await service.getProvider(tenantNamespace, importedProvider, t.signal)),
    false,
  );
  assert.equal(
    (await request("GET", `${base}/credential-sources/${customSource.id}`)).state,
    "ready",
  );
  assert.equal((await request("GET", agentPath)).activeRevisionId, revision.id);
  const jiraBinding = admitted.credentialDeployment.bindings.find(
    (binding) => binding.sourceRef.id === jiraSource.id,
  );
  assert.ok(jiraBinding);
  await request(
    "POST",
    agentPath + "/credential-sources/" + jiraSource.id + "/withdraw",
    undefined,
    202,
  );
  await waitFor(
    "Jira Source withdrawal",
    async () =>
      (await request("GET", agentPath + "/credential-sources/" + jiraSource.id + "/withdrawal"))
        .state === "revoked"
        ? true
        : undefined,
    { timeoutMs: 120_000, intervalMs: 500 },
  );
  assert.equal(
    Boolean(
      await service.getProvider(
        tenantNamespace,
        openShellCredentialProviderName(jiraBinding),
        t.signal,
      ),
    ),
    false,
  );
  const oldPod = await fixture.waitForProviderHarnessPod(tenantNamespace, admitted);
  const oldMetadata = asRecord(asRecord(oldPod)?.metadata);
  const oldName = oldMetadata?.name;
  const oldUid = oldMetadata?.uid;
  assert.ok(typeof oldName === "string" && typeof oldUid === "string");
  // Agent Sandbox suspends a Sandbox when its Pod is deleted. Use its supported
  // operating mode to stop and restart the worker, then verify a new Pod UID.
  await fixture.kubectl(
    "patch",
    "sandbox",
    oldName,
    "-n",
    tenantNamespace,
    "--type=merge",
    "--patch",
    JSON.stringify({ spec: { operatingMode: "Suspended" } }),
  );
  const readPod = async () => {
    const raw = await fixture.kubectl(
      "get",
      "pod",
      oldName,
      "-n",
      tenantNamespace,
      "--ignore-not-found=true",
      "-o",
      "json",
    );
    return raw.trim() ? asRecord(JSON.parse(raw)) : undefined;
  };
  await waitFor("worker Pod suspension", async () => ((await readPod()) ? undefined : true), {
    timeoutMs: 60_000,
    intervalMs: 500,
  });
  await fixture.kubectl(
    "patch",
    "sandbox",
    oldName,
    "-n",
    tenantNamespace,
    "--type=merge",
    "--patch",
    JSON.stringify({ spec: { operatingMode: "Running" } }),
  );
  const newName = await waitFor(
    "fresh worker after Jira withdrawal",
    async () => {
      const next = await readPod();
      const metadata = asRecord(next?.metadata);
      const conditions = asRecord(next?.status)?.conditions;
      return metadata?.uid !== oldUid &&
        typeof metadata?.name === "string" &&
        Array.isArray(conditions) &&
        conditions.some(
          (condition) =>
            asRecord(condition)?.type === "Ready" && asRecord(condition)?.status === "True",
        )
        ? metadata.name
        : undefined;
    },
    { timeoutMs: 120_000, intervalMs: 500 },
  );
  const beforeWithdrawnRead = (await peer.receipts()).length;
  await assert.rejects(
    cliForPod(newName, undefined, "issue", "view", "QA-1", "--raw"),
    (error: unknown) =>
      error instanceof Error && "code" in error && typeof error.code === "number" && error.code > 0,
  );
  assert.equal(
    (await peer.receipts())
      .slice(beforeWithdrawnRead)
      .some((row: { provider?: string }) => row.provider === "jira"),
    false,
  );
}
