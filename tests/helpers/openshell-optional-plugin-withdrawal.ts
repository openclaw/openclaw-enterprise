import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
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
} from "./openshell-kubernetes-real.mjs";
import { observeOptionalActivation } from "./openshell-optional-activation.ts";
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
    finishActivation?: () => void;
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
  const { controller, createApp, inject, state, principal } = await createPostgresAgentApp(t, {
    label: "native-optional-plugin",
    authSecret: "native-optional-plugin-postgres-session-secret",
    appOptions: { nativeAdminGatewayApiKey: async () => gateway.apiKey },
  });
  const google = managedCliInstalls.find(({ id }) => id === "occ-plugin:google@1.0.0");
  const slack = managedMcpInstalls.find(({ id }) => id === "occ-plugin:slack@1.0.0");
  assert.ok(google && slack);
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
    ...installationControllerOptions(runtime),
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
  const googleSlot = google.credentials.account;
  assert.ok(googleSlot);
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
      credentialClientId: client.id,
      consent: {
        kind: "connection_template",
        ownerPrincipalId: principal.id,
        version: googleTemplate.current.version,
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
  assert.ok(providersBySource.has(model.id) && providersBySource.has(googleSource.id));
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
  const service = new GrpcOpenShellGatewayClient({ endpoint: forward.url });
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
      reportDeploymentStatusOnTimeout: true,
    },
    reportAt === "cleanup"
      ? (report) => {
          resources.finishActivation = report;
        }
      : undefined,
  );
  assert.ok(runtime.sandboxDriver.harnessResource);
  const target = runtime.sandboxDriver.harnessResource({
    namespace: sandboxContext.namespace,
    revision: admitted,
  });
  const submit = (method: string, path: string, body: unknown) => inject(method, path, body, app);
  // Keep all three results visible, even if another runtime check fails.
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
  assert.equal((await request("GET", agentPath)).activeRevisionId, revision.id);
}
