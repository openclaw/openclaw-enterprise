import { OPEN_SHELL_CODEX_BINARIES } from "../../apps/controller/src/drivers/sandbox/openshell/codex-artifacts.ts";
import assert from "node:assert/strict";
import { gunzipSync } from "node:zlib";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { managedGoogleInstall } from "../../apps/controller/src/drivers/plugin/google-workspace/install.ts";
import {
  mcpInstall,
  managedMcpInstalls,
  bundledReleases,
  type ManagedMcpInstall,
  managedMcpRequests,
} from "../../apps/controller/src/drivers/plugin/managed-catalog.ts";
import {
  canonicalPluginPackageContent,
  pluginReleaseSummary,
  normalizeSecretBindings,
  type AgentRevision,
  type ComputeRevisionContext,
  type CredentialProxyDriver,
  type CredentialSource,
  type DeploymentCredentialBinding,
  type DeploymentRequestMatch,
  type HarnessWorkloadRequirements,
  type ImportedPluginSkill,
  type PluginDesiredSelection,
  type PluginDesiredState,
  type RevisionHarnessDescriptor,
  type SandboxDriver,
} from "../../packages/contracts/src/index.ts";
import { InstalledDriver } from "../../packages/occ/src/index.ts";
import { asRecord } from "../../packages/utils/src/index.ts";
import {
  runOpenClawRuntimeHelper,
  workspaceNodeBinding,
  WORKSPACE_NODE_BINDING_PATH,
} from "../helpers/plugin-runtime.ts";
import { apiKeyAuth, authContext, tenant } from "../helpers/kubernetes-routed-scenarios.mjs";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import {
  nativeHarnessResource,
  nativeSandboxIdentity,
  nativeSandboxRevision,
  type DedicatedDeployFixture,
} from "./kubernetes-dedicated-deploy-fixture.ts";
import {
  commandStrings,
  containerEnv,
  renderedRecord,
  renderedRecords,
  templateContainer,
} from "./kubernetes-workspace-node-delivery-cases.ts";

type ManagedInstall = (typeof bundledReleases)[number];
type StagedRevisionFields = Pick<
  AgentRevision,
  "executionAdmission" | "credentialDeployment" | "credentialSources" | "sandboxPolicy"
> & { harnessAuth: Extract<AgentRevision["harnessAuth"], { method: "credential_source" }> };
type CreateFixture = (options: {
  revision: Pick<AgentRevision, "sandboxDriverId" | "configuration" | "plugins"> & {
    // The fixture resolves Harness settings through Compute admission.
    harness: RevisionHarnessDescriptor;
  } & Partial<StagedRevisionFields>;
  context?: ComputeRevisionContext;
  credentialDeliveryRegistration?: InstalledDriver;
  sandboxDriver: SandboxDriver;
}) => DedicatedDeployFixture;

const [search, send] = ["slack_search_public", "slack_send_message"] as const;
const pluginSourceId = "cs_00000000-0000-4000-8000-000000000011";

function releaseSettings(install: ManagedInstall) {
  const { packageName } = install;
  const slotId = Object.keys(install.credentials)[0];
  assert.ok(slotId, "expected a credential slot in the reviewed release");
  return { packageName, slotId };
}

export async function checkManagedReleaseDelivery(createFixture: CreateFixture) {
  const mcpMounts = await checkImportedSelection(createFixture, [], "public");
  await checkImportedSelection(createFixture, []);
  const mixedMounts = await checkImportedSelection(
    createFixture,
    [
      inventorySkill("inventory-count", "Quantité disponible — 42\n"),
      inventorySkill("inventory-order", "発注数 — 17\n"),
    ],
    "both",
  );
  assert.deepEqual(mixedMounts, mcpMounts, "imported skills require no additional Harness mounts");
  for (const install of bundledReleases) {
    await checkSelection(createFixture, install, { enabled: false });
    if (!("server" in install)) {
      await checkSelection(createFixture, install, { enabled: true });
      continue;
    }

    for (const binding of [
      { toolNames: [search, send] },
      { toolNames: [search, send], tools: { [send]: { approval: "all_actions" } } },
    ]) {
      const driverPolicy = {
        releaseSha256: install.digest,
        servers: { [install.slotId]: { sourceId: pluginSourceId, ...binding } },
      };
      await checkSelection(
        createFixture,
        install,
        { enabled: true, driverPolicy },
        binding.toolNames,
        Boolean(binding.tools),
      );
    }
  }
}

export function stagedManagedRelease(
  sandbox: SandboxDriver,
  {
    install,
    toolNames = [],
    namespaceId = tenant.id,
    harnessId = "openclaw",
  }: {
    install?: ManagedMcpInstall | undefined;
    toolNames?: readonly string[];
    namespaceId?: string;
    harnessId?: "openclaw" | "codex";
  } = {},
): {
  context: ComputeRevisionContext;
  credentialDeliveryRegistration: InstalledDriver;
  revision: StagedRevisionFields;
} {
  // Compute consumes policy and bindings already admitted by OCC. This fixture observes only
  // the launch requirements and Gateway manifest, with controlled Sandbox and Proxy Drivers.
  const proxy: CredentialProxyDriver = {
    id: sandbox.id,
    implementation: sandbox.implementation,
    capability: "credential_proxy",
    async deployProxy() {
      return {};
    },
    async configureDeployment() {
      assert.fail("Only Worker configures admitted credential bindings");
    },
    async getDeploymentStatus() {
      return { state: "ready" };
    },
    async removeDeployment() {},
  };
  const registration = new InstalledDriver(
    { id: sandbox.id, implementation: sandbox.implementation, configuration: {} },
    { capabilities: { sandbox, credential_proxy: proxy } },
  );
  const modelSourceId = "cs_00000000-0000-4000-8000-000000000012";
  const pluginTemplate = { id: "ctp_00000000-0000-4000-8000-000000000013", version: 1 };
  const harnessAuth = {
    method: "credential_source",
    sourceId: modelSourceId,
    sourceType: "static",
    tokenServiceInstanceId: "00000000-0000-4000-8000-000000000014",
  } as const;
  const sourceRef = (id: string) => ({ kind: "credential_source", id, namespaceId }) as const;
  const model: DeploymentCredentialBinding = {
    bindingRef: "model",
    sourceRef: sourceRef(modelSourceId),
    consumer: { kind: "model", providerId: harnessId === "codex" ? "codex" : "openai" },
    projection: { environment: "OPENAI_API_KEY" },
  };
  const modelRoute: DeploymentRequestMatch = {
    binary: harnessId === "codex" ? OPEN_SHELL_CODEX_BINARIES[0]! : "/usr/local/bin/node",
    host: "api.openai.com",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http", method: "POST", path: "/v1/responses" },
  };
  const custody = {
    namespaceId,
    ownerCapability: "token_service" as const,
    tokenServiceInstanceId: harnessAuth.tokenServiceInstanceId,
    state: "ready" as const,
    createdAt: tenant.createdAt,
  };
  const sources: CredentialSource[] = [
    {
      ...custody,
      id: modelSourceId,
      name: "OpenAI API key",
      type: harnessAuth.sourceType,
      config: { provider_preset: "openai" },
    },
  ];
  const bindings: DeploymentCredentialBinding[] = [model];
  const pluginRoutes: DeploymentRequestMatch[] = [];
  if (install) {
    bindings.push({
      bindingRef: "plugin",
      sourceRef: sourceRef(pluginSourceId),
      consumer: {
        kind: "plugin",
        pluginId: install.id,
        requirement: install.slotId,
        connection: "default",
      },
      projection: { environment: install.credentialEnvironment },
    });
    const { host, port, path } = install.endpoint;
    pluginRoutes.push(
      ...managedMcpRequests(toolNames).map((request) => ({
        binary: harnessId === "codex" ? OPEN_SHELL_CODEX_BINARIES[0]! : install.binaryPath,
        host,
        ports: [{ from: port, to: port }],
        requestPolicy: { type: "mcp" as const, path, ...request },
      })),
    );
    sources.push({
      ...custody,
      id: pluginSourceId,
      name: "MCP account",
      type: "oauth2-refresh-token",
      connectionTemplateId: pluginTemplate.id,
      credentialClientId: "ccr_00000000-0000-4000-8000-000000000015",
      consent: {
        kind: "connection_template",
        version: pluginTemplate.version,
        ownerPrincipalId: "fixture-principal",
        requestedScopes: [],
        grantedScopes: [],
      },
    });
  }
  return {
    credentialDeliveryRegistration: registration,
    revision: {
      executionAdmission: { version: 8, mode: "standalone" },
      harnessAuth,
      credentialSources: sources.map(({ id, type, tokenServiceInstanceId }) => ({
        sourceId: id,
        sourceType: type,
        tokenServiceInstanceId,
        ...(id === pluginSourceId && { connectionTemplate: pluginTemplate }),
      })),
      sandboxPolicy: {
        driverId: sandbox.id,
        implementation: sandbox.implementation,
        version: 1,
        defaults: {},
        additions: [
          {
            id: "model",
            binary: modelRoute.binary,
            host: modelRoute.host,
            ports: modelRoute.ports,
          },
        ],
      },
      credentialDeployment: {
        driver: registration.ref,
        proxyDriverId: proxy.id,
        networkAccessPolicy: { allowed: [modelRoute, ...pluginRoutes] },
        bindings,
        injectionPolicies: [
          {
            bindingRef: model.bindingRef,
            allowedRequests: [{ ...modelRoute, presentation: { header: "authorization" } }],
          },
          ...(install
            ? [
                {
                  bindingRef: "plugin",
                  allowedRequests: pluginRoutes.map((request) => ({
                    ...request,
                    presentation: { header: "authorization" },
                  })),
                },
              ]
            : []),
        ],
      },
    },
    context: {
      harnessAuth,
      credentialSources: sources,
      async configureCredentialDeployment() {
        return {
          credentialProjections: bindings.map(({ bindingRef, projection }) => ({
            bindingRef,
            environment: projection.environment,
            placeholder: { kind: "proxy", value: "controlled-" + bindingRef },
          })),
        };
      },
    },
  };
}

export function nativeModelAdmission(namespaceId = tenant.id) {
  const sandboxDriver = managedSandbox(() => assert.fail("Admission must not provision a Harness"));
  const staged = stagedManagedRelease(sandboxDriver, { namespaceId });
  return { sandboxDriver, ...staged };
}

export function managedSandbox(
  onWorker: (requirements: HarnessWorkloadRequirements) => void,
): SandboxDriver {
  return {
    ...nativeSandboxIdentity(),
    networkPolicy: { wildcards: false, portRanges: false, live: false },
    admitNetworkPolicy() {
      assert.fail("Preparation consumes the already-admitted policy");
    },
    async cleanup() {},
    async workspaceNodePeerLabels() {
      return undefined;
    },
    async provisionHarness(context) {
      onWorker(context.requirements);
      return nativeHarnessResource(context);
    },
    async provisionStagedHarness({ revision }) {
      return {
        namespaceId: revision.namespaceId,
        agentId: revision.agentId,
        revisionId: revision.id,
        sandboxId: "managed-mcp",
      };
    },
    async prepareStagedHarness(context) {
      onWorker(context.requirements);
    },
    async activateStagedHarness() {
      assert.fail("Preparation must not start the Harness");
    },
    async observeNetworkPolicy(_context, snapshot) {
      return {
        state: "applied",
        matches: true,
        resourceVersion: "1",
        policyVersion: String(snapshot.version),
      };
    },
    async harnessStatus() {
      return { state: "starting" };
    },
  };
}

function inventorySkill(name: string, example: string): ImportedPluginSkill {
  const file = (path: string, text: string) => ({
    path,
    contentBase64: Buffer.from(text).toString("base64"),
    executable: false,
  });
  return {
    name,
    files: [
      file("SKILL.md", `---\nname: ${name}\ndescription: Read the inventory example.\n---\n`),
      file("references/examples/item.md", example),
    ],
  };
}

const inventory = { name: "inventory", url: "https://inventory.example.test:8443/api/mcp" };
const docs = { name: "docs", url: "https://docs.example.test/mcp" };

function inventoryRelease(skills: readonly ImportedPluginSkill[]) {
  const content = {
    format: "claude" as const,
    name: "Inventory",
    skills,
    mcpServers: [inventory, docs],
    unsupported: [],
  };
  const digest = createHash("sha256").update(canonicalPluginPackageContent(content)).digest("hex");
  const release = { ...content, digest, archiveSha256: "b".repeat(64) };
  const pin = pluginReleaseSummary(release);
  const { id } = pin;
  const install = mcpInstall(pin, inventory);
  return {
    digest,
    install,
    loadImportedPluginReleases: async () => ({ [id]: release }),
    plugins: (selection: PluginDesiredSelection = { enabled: true }) => ({
      driver: { id: "occ-plugin", implementation: "occ/openclaw-plugin" },
      plugins: { [id]: selection },
      importedReleases: { [id]: pin },
    }),
  };
}

export async function checkCodexImportedSkills(
  createFixture: (options: {
    revision: Pick<AgentRevision, "plugins">;
    context: ComputeRevisionContext;
  }) => DedicatedDeployFixture,
) {
  const release = inventoryRelease([
    inventorySkill("inventory-count", "Quantité disponible — 42\n"),
    {
      name: "notes",
      files: ["SKILL.md", "agents/openai.yaml"].map((path) => ({
        path,
        executable: false,
        contentBase64: Buffer.from("Read count.\n").toString("base64"),
      })),
    },
  ]);
  const fixture = createFixture({
    revision: { plugins: release.plugins() },
    context: {
      ...authContext({ harnessAuth: apiKeyAuth }),
      loadImportedPluginReleases: release.loadImportedPluginReleases,
    },
  });
  assert.equal((await fixture.prepare()).ready, false);
  const gateway = templateContainer(
    renderedRecord(fixture.read("Deployment", fixture.gatewayName).spec, "Gateway spec").template,
  );
  assert.doesNotMatch(JSON.stringify(gateway.container.volumeMounts), /codex-plugin-source/);
  assert.doesNotMatch(JSON.stringify(gateway.pod.initContainers ?? []), /prepare-imported-plugins/);
  const { pod, container } = templateContainer(
    renderedRecord(fixture.read("Deployment", fixture.agentName).spec, "Harness spec").template,
  );
  const [, manifest] = mountedRuntime(fixture, pod, container);
  const runtime = renderedRecord(JSON.parse(manifest), "Codex manifest");
  assert.equal(runtime.nativePluginArchive, undefined);
  const mount = renderedRecords(container.volumeMounts, "Harness mount").find(
    ({ mountPath }) => mountPath === "/var/run/oce-codex-plugins",
  );
  assert.equal(mount?.readOnly, true);
  const source = renderedRecords(pod.volumes, "Harness volume").find(
    ({ name }) => name === mount?.name,
  );
  // The sample fits a single read-only ConfigMap. Exercise its content via the Pod projection.
  const [part] = renderedRecords(asRecord(source?.projected)?.sources, "plugin chunks");
  const chunk = renderedRecord(part?.configMap, "local plugin chunk");
  assert.deepEqual(chunk.items, [{ key: "content", path: "chunk-0" }]);
  assert.ok(typeof chunk.name === "string");
  const map = fixture.read("ConfigMap", chunk.name);
  assert.ok(
    Array.isArray(map.metadata.ownerReferences) && map.metadata.ownerReferences.length === 1,
  );
  const archive = renderedRecord(map.data, "local plugin bytes").content;
  assert.ok(typeof archive === "string");
  assert.equal(
    createHash("sha256").update(archive).digest("hex"),
    runtime.nativePluginArchiveSha256,
  );
  const files = renderedRecord(
    JSON.parse(gunzipSync(Buffer.from(archive, "base64")).toString()),
    "marketplace",
  );
  const [plugin] = renderedRecords(runtime.nativePlugins, "local plugin");
  const root = "plugins/" + plugin?.name + "/";
  assert.equal(
    files[root + "skills/inventory-count/references/examples/item.md"],
    "Quantité disponible — 42\n",
  );
  const instructions = files[root + "skills/notes/SKILL.md"];
  assert.ok(typeof instructions === "string");
  assert.match(instructions, /^---\nname: "notes"\ndescription: .+\n---\nRead count\.\n$/);
  assert.equal(files[root + "skills/notes/agents/openai.yaml"], undefined);
  assert.equal(files[root + ".mcp.json"], undefined);
  fixture.markWorkloadsReady();
  await fixture.prepare();
  fixture.state.connected = true;
  assert.equal((await fixture.prepare()).ready, true);
}

export async function checkCodexImportedDelivery(createFixture: CreateFixture) {
  const slack = managedMcpInstalls.find(({ server }) => server === "slack");
  assert.ok(slack);
  const bundled = {
    [slack.id]: {
      enabled: true,
      driverPolicy: {
        releaseSha256: slack.digest,
        servers: { [slack.slotId]: { sourceId: pluginSourceId, toolNames: [search] } },
      },
    },
  };
  const mixed = inventoryRelease([inventorySkill("inventory-count", "available")]);
  const imported = inventoryRelease([]);
  const deploy = async (
    install: ManagedMcpInstall,
    release?: ReturnType<typeof inventoryRelease>,
    capabilities: Pick<SandboxDriver, "supportsInlinePluginFiles" | "managedMcpBinaries"> = {
      supportsInlinePluginFiles: true,
      managedMcpBinaries: { codex: OPEN_SHELL_CODEX_BINARIES },
    },
  ) => {
    // Each case has one managed account. In the mixed deployment Slack uses it,
    // while the imported skill connects to the public docs server.
    const useInventory = install.id === release?.install.id;
    const toolNames = useInventory ? ["inventory_read"] : [search];
    const servers = {
      ...(useInventory && { inventory: { sourceId: pluginSourceId, toolNames } }),
      docs: { public: true, toolNames: ["search"] },
    };
    const pin = release?.plugins({
      enabled: true,
      driverPolicy: { releaseSha256: release.digest, servers },
    });
    let harness: HarnessWorkloadRequirements | undefined;
    const sandbox: SandboxDriver = {
      ...managedSandbox((requirements) => {
        harness = requirements;
      }),
      ...capabilities,
    };
    const staged = stagedManagedRelease(sandbox, { install, toolNames, harnessId: "codex" });
    const fixture = createFixture({
      sandboxDriver: sandbox,
      context: {
        ...staged.context,
        ...(release && { loadImportedPluginReleases: release.loadImportedPluginReleases }),
      },
      credentialDeliveryRegistration: staged.credentialDeliveryRegistration,
      revision: {
        ...staged.revision,
        sandboxDriverId: sandbox.id,
        harness: { id: "codex", version: "1.0.0", mode: "dedicated" },
        configuration: createHarnessConfiguration("codex", "gpt-5"),
        plugins: {
          driver: { id: "occ-plugin", implementation: "occ/openclaw-plugin" },
          ...pin,
          plugins: { ...pin?.plugins, ...(!useInventory && bundled) },
        },
      },
    });
    if (!sandbox.supportsInlinePluginFiles) {
      // Admission runs before a replacement can stop the serving revision.
      assert.throws(
        () => fixture.driver.admitRevision(fixture.revision),
        /cannot deliver inline plugin files/,
      );
    }
    await fixture.prepare();
    fixture.markReady(fixture.gatewayName);
    await fixture.prepare();
    const content = (path: string) => harness?.files.find(({ name }) => name === path)?.content;
    const manifest = content("runtime.json");
    const config = content("config.toml");
    assert.ok(manifest && config);
    assert.ok(!manifest.includes(pluginSourceId));
    assert.match(config, /^apps = false\nplugins = true\nremote_plugin = false/m);
    assert.ok(config.includes("enabled_tools = " + JSON.stringify(toolNames)));
    // Native installation and file access run in the real Codex replacement test.
    const runtime = renderedRecord(JSON.parse(manifest), "sandbox manifest");
    assert.ok(typeof runtime.nativePluginArchive === "string");
    assert.equal(runtime.nativePluginChunks, undefined);
    const installed = renderedRecords(runtime.nativePlugins, "native plugins");
    const plugin = installed.find(({ digest }) => digest === install.digest);
    assert.ok(plugin);
    assert.deepEqual(plugin.servers, [
      ...(useInventory ? [{ name: "docs", tools: ["search"] }] : []),
      {
        name: install.server,
        credentialEnvironment: install.credentialEnvironment,
        tools: toolNames,
      },
    ]);
    const files = JSON.parse(
      gunzipSync(Buffer.from(runtime.nativePluginArchive, "base64")).toString(),
    );
    const { mcpServers } = JSON.parse(files["plugins/" + plugin.name + "/.mcp.json"]);
    assert.deepEqual(mcpServers[install.server], {
      url: install.url,
      bearer_token_env_var: install.credentialEnvironment,
      enabled_tools: toolNames,
    });
    return { installed, files };
  };
  await assert.rejects(
    deploy(imported.install, imported, {}),
    /cannot deliver inline plugin files/,
  );
  await assert.rejects(
    deploy(imported.install, imported, { supportsInlinePluginFiles: true }),
    /Managed Codex MCP requires/,
  );
  await deploy(slack);
  await deploy(imported.install, imported);
  const { installed, files } = await deploy(slack, mixed);
  const companion = installed.find(({ digest }) => digest === mixed.digest);
  assert.ok(companion);
  assert.deepEqual(companion.servers, [{ name: "docs", tools: ["search"] }]);
  assert.equal(
    files["plugins/" + companion.name + "/skills/inventory-count/references/examples/item.md"],
    "available",
  );
}

async function checkImportedSelection(
  createFixture: CreateFixture,
  skills: readonly ImportedPluginSkill[],
  access: "managed" | "public" | "both" = "managed",
) {
  const { install, digest, plugins, loadImportedPluginReleases } = inventoryRelease(skills);
  const publicOnly = access === "public";
  const tools = ["inventory_read", "inventory_update"];
  const selection = {
    enabled: true,
    driverPolicy: {
      releaseSha256: digest,
      servers: {
        [inventory.name]: {
          ...(publicOnly ? { public: true } : { sourceId: pluginSourceId }),
          toolNames: tools,
          ...(!publicOnly && { tools: { inventory_update: { approval: "all_actions" } } }),
        },
        ...(access === "both" && {
          docs: {
            public: true,
            toolNames: ["search"],
            tools: { search: { approval: "all_actions" } },
          },
        }),
      },
    },
  };
  let worker: HarnessWorkloadRequirements | undefined;
  const sandbox = managedSandbox((requirements) => {
    worker = requirements;
  });
  const staged = stagedManagedRelease(sandbox, publicOnly ? {} : { install, toolNames: tools });
  const fixture = createFixture({
    sandboxDriver: sandbox,
    context: { ...staged.context, loadImportedPluginReleases },
    credentialDeliveryRegistration: staged.credentialDeliveryRegistration,
    revision: {
      ...nativeSandboxRevision(sandbox.id),
      ...staged.revision,
      plugins: plugins(selection),
    },
  });
  await fixture.prepare();
  fixture.markReady(fixture.gatewayName);
  await fixture.prepare();
  assert.ok(worker, "expected the staged worker to receive the imported MCP selection");
  assert.deepEqual(worker.files, []);
  const workerEnv = worker.environment.find(({ name }) => name === "OPENCLAW_MANAGED_PLUGIN_JSON");
  assert.ok(workerEnv && "value" in workerEnv && workerEnv.value);
  const expected = {
    kind: "imported-mcp",
    id: install.id,
    releaseSha256: digest,
    server: inventory.name,
    manifestName: inventory.name,
    url: inventory.url,
    ...(publicOnly ? { public: true } : { environment: install.credentialEnvironment }),
    toolNames: tools,
  };
  const servers = JSON.parse(workerEnv.value);
  assert.equal(servers.length, access === "both" ? 2 : 1);
  assert.deepEqual(servers[0], expected);
  if (access === "both") {
    assert.deepEqual(servers[1], {
      kind: "imported-mcp",
      id: install.id,
      releaseSha256: digest,
      server: docs.name,
      manifestName: docs.name,
      url: docs.url,
      public: true,
      toolNames: ["search"],
    });
  }
  const { pod, container } = templateContainer(
    renderedRecord(fixture.read("Deployment", fixture.gatewayName).spec, "Gateway spec").template,
  );
  const env = containerEnv(container);
  const managed = env.find(({ name }) => name === "OPENCLAW_MANAGED_PLUGIN_JSON")?.value;
  assert.ok(typeof managed === "string");
  const [mountedPath, manifest] = mountedRuntime(fixture, pod, container);
  const files: [string, string][] = [
    [mountedPath, manifest],
    await prepareImportedRelease(fixture, pod, container, skills),
  ];
  for (const name of ["openclaw.plugin.json", "package.json", "index.mjs"]) {
    const file = new URL(`../../deploy/runtime/managed-mcp-policy/${name}`, import.meta.url);
    files.push([policyRoot + "/" + name, await readFile(file, "utf8")]);
  }
  // The launcher needs the imported server descriptor and the platform policy only.
  // There is no bundled catalog directory for this server.
  const launched = await runOpenClawRuntimeHelper(undefined, [], {
    workspaceNodeId: "inventory-worker",
    // Public tools need the raw server/tool policy even without an approval prompt.
    // Existing Slack approver overrides are independent of allow-only MCP access.
    ...(publicOnly && {
      baseConfig: {
        gateway: { port: 8080 },
        channels: { slack: { enabled: true } },
        approvals: { plugin: { slack: { plugins: { another: { approvers: [] } } } } },
        plugins: { allow: [] },
      },
    }),
    files,
    env: {
      OPENCLAW_MANAGED_PLUGIN_JSON: managed,
      OPENCLAW_PLUGIN_RUNTIME_MANIFEST: mountedPath,
    },
  });
  const config = launchedConfiguration(launched.files);
  assert.deepEqual(policyConfiguration(config), {
    nodeId: "inventory-worker",
    servers: {
      oce_mcp_inventory: {
        inventory_read: "allow",
        inventory_update: publicOnly ? "allow" : "ask",
      },
      ...(access === "both" && { oce_mcp_docs: { search: "ask" } }),
    },
  });
  if (publicOnly) {
    assert.partialDeepStrictEqual(config, {
      plugins: {
        entries: { [policy]: { enabled: true } },
        load: { paths: [policyRoot] },
        allow: [policy],
      },
      gateway: {
        nodes: {
          commands: {
            allow: ["mcp.tools.call.v1"],
            requiredPolicies: { "mcp.tools.call.v1": "oce-managed-mcp-policy" },
          },
        },
      },
    });
  }
  const extraDirs = asRecord(asRecord(config.skills)?.load)?.extraDirs;
  assert.deepEqual(extraDirs ?? [], skills.length ? ["/run/oce/imported-plugins/skills"] : []);
  return worker.workspaceMounts;
}

async function prepareImportedRelease(
  fixture: DedicatedDeployFixture,
  pod: Record<string, unknown>,
  container: Record<string, unknown>,
  skills: readonly ImportedPluginSkill[],
): Promise<[string, string]> {
  const init = renderedRecords(pod.initContainers, "init container").find(
    ({ name }) => name === "prepare-imported-plugins",
  );
  assert.ok(init);
  const [source, target, ids] = commandStrings(init.args);
  assert.ok(source && target && ids);
  const mounts = renderedRecords(init.volumeMounts, "init mount");
  const volumes = renderedRecords(pod.volumes, "Pod volume");
  const inputMount = mounts.find(({ mountPath }) => mountPath === source);
  const outputMount = mounts.find(({ mountPath }) => mountPath === target);
  assert.ok(inputMount && outputMount);
  assert.notEqual(outputMount.readOnly, true);
  const input = volumes.find(({ name }) => name === inputMount.name);
  const output = volumes.find(({ name }) => name === outputMount.name);
  assert.ok(output?.emptyDir);
  assert.partialDeepStrictEqual(container.volumeMounts, [
    { name: outputMount.name, mountPath: target, readOnly: true },
  ]);

  // Rebuild a fresh Pod's emptyDir solely from the ConfigMaps named in its volume projection.
  const root = await mkdtemp(join(tmpdir(), "oce-imported-release-"));
  try {
    const chunks = join(root, "chunks");
    const material = join(root, "material");
    await mkdir(chunks);
    await mkdir(material);
    const sources = renderedRecords(asRecord(input?.projected)?.sources, "projected source");
    for (const source of sources) {
      const map = renderedRecord(source.configMap, "chunk ConfigMap");
      assert.ok(typeof map.name === "string");
      const data = renderedRecord(fixture.read("ConfigMap", map.name).data, "chunk data");
      for (const { key, path } of renderedRecords(map.items, "projected item")) {
        assert.ok(typeof key === "string" && typeof path === "string");
        assert.match(path, /^chunk-\d+$/);
        const content = data[key];
        assert.ok(typeof content === "string");
        await writeFile(join(chunks, path), content, { flag: "wx" });
      }
    }
    const command = commandStrings(init.command);
    assert.equal(command[0], "node");
    const result = spawnSync(process.execPath, [...command.slice(1), chunks, material, ids], {
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    for (const skill of skills) {
      for (const file of skill.files) {
        const path = join(material, "skills", skill.name, file.path);
        assert.deepEqual(await readFile(path), Buffer.from(file.contentBase64, "base64"));
      }
    }
    return [
      posix.join(target, "release.json"),
      await readFile(join(material, "release.json"), "utf8"),
    ];
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function checkSelection(
  createFixture: CreateFixture,
  install: ManagedInstall,
  selection: PluginDesiredSelection,
  toolNames?: readonly string[],
  approval = false,
) {
  const includesGoogle = "server" in install;
  const selections: PluginDesiredState = {
    ...(includesGoogle && { [managedGoogleInstall.id]: { enabled: true } }),
    [install.id]: selection,
  };
  let worker: HarnessWorkloadRequirements | undefined;
  const sandbox = managedSandbox((requirements) => {
    worker = requirements;
  });
  const credential =
    "server" in install && selection.driverPolicy !== undefined ? install : undefined;
  const staged = stagedManagedRelease(sandbox, { install: credential, toolNames: toolNames ?? [] });
  const fixture = createFixture({
    sandboxDriver: sandbox,
    context: staged.context,
    credentialDeliveryRegistration: staged.credentialDeliveryRegistration,
    revision: {
      ...nativeSandboxRevision(sandbox.id),
      ...staged.revision,
      plugins: {
        driver: { id: "occ-plugin", implementation: "occ/openclaw-plugin" },
        plugins: selections,
      },
    },
  });
  await fixture.prepare();
  fixture.markReady(fixture.gatewayName);
  await fixture.prepare();
  assert.ok(worker, "expected the Sandbox to receive Harness requirements");
  assert.deepEqual(worker.files, []);

  // The worker receives only enabled packages. IDs and approvals belong to the Gateway.
  const google = {
    ...releaseSettings(managedGoogleInstall),
    releaseSha256: managedGoogleInstall.digest,
  };
  const current = {
    ...releaseSettings(install),
    ...(selection.enabled && { releaseSha256: install.digest }),
    ...(toolNames?.length && { toolNames }),
  };
  const workerSettings = worker.environment.find(
    ({ name }) => name === "OPENCLAW_MANAGED_PLUGIN_JSON",
  );
  const encoded = workerSettings && "value" in workerSettings ? workerSettings.value : undefined;
  assert.deepEqual(JSON.parse(encoded ?? "[]"), [
    ...(includesGoogle ? [google] : []),
    ...(selection.enabled ? [current] : []),
  ]);

  const deployment = fixture.read("Deployment", fixture.gatewayName);
  const { pod, container } = templateContainer(
    renderedRecord(deployment.spec, "Gateway spec").template,
  );
  const gatewayEnv = containerEnv(container);
  const managed = gatewayEnv.find(({ name }) => name === "OPENCLAW_MANAGED_PLUGIN_JSON")?.value;
  assert.ok(typeof managed === "string", "expected managed Gateway settings");
  const expected = [
    ...(includesGoogle ? [{ id: managedGoogleInstall.id, ...google }] : []),
    { id: install.id, ...current, ...(approval && { approvalToolNames: [send] }) },
  ];
  assert.deepEqual(JSON.parse(managed), expected);
  // An Agent editor cannot replace deployment inputs with Secret bindings.
  for (const { name } of gatewayEnv) {
    if (typeof name === "string" && name.startsWith("OPENCLAW_MANAGED_")) {
      assert.throws(
        () =>
          normalizeSecretBindings({
            [name]: { source: { kind: "secret", namespaceId: "ns", id: "secret" } },
          }),
        { destinationRule: "reserved_prefix" },
      );
    }
  }

  const [mountedPath, manifest] = mountedRuntime(fixture, pod, container);
  const manifestPath = gatewayEnv.find(
    ({ name }) => name === "OPENCLAW_PLUGIN_RUNTIME_MANIFEST",
  )?.value;
  assert.equal(manifestPath, mountedPath);
  assert.deepEqual(renderedRecord(JSON.parse(manifest), "runtime manifest").selections, selections);
  if ("skill" in install && selection.enabled) {
    const root = "/usr/local/lib/oce/plugin-catalog/" + install.packageName + "/";
    const files: [string, string][] = [[mountedPath, manifest]];
    for (const path of ["ai.openclaw.oce/release.json", "skills/" + install.skill + "/SKILL.md"]) {
      files.push([root + path, await readFile(new URL(path, install.directory), "utf8")]);
    }
    const launched = await runOpenClawRuntimeHelper(undefined, [], {
      workspaceNodeId: "native-worker",
      files,
      baseConfig: { gateway: { port: 8080 }, plugins: { allow: [] } },
      env: {
        OPENCLAW_MANAGED_PLUGIN_JSON: managed,
        OPENCLAW_PLUGIN_RUNTIME_MANIFEST: manifestPath,
      },
    });
    assert.partialDeepStrictEqual(launchedConfiguration(launched.files), {
      skills: { load: { extraDirs: [root + "skills"] } },
    });
  }
  if (approval) {
    await checkApprovalLauncher([managedGoogleInstall, install], [mountedPath, manifest], {
      OPENCLAW_MANAGED_PLUGIN_JSON: managed,
      OPENCLAW_PLUGIN_RUNTIME_MANIFEST: manifestPath,
    });
  }
}

function mountedRuntime(
  fixture: DedicatedDeployFixture,
  pod: Record<string, unknown>,
  container: Record<string, unknown>,
): [string, string] {
  const volumeName = "openclaw-plugin-runtime";
  assert.ok(Array.isArray(pod.volumes));
  const volume = pod.volumes.find((item: unknown) => asRecord(item)?.name === volumeName);
  const configMap = renderedRecord(asRecord(volume)?.configMap, "runtime ConfigMap volume");
  assert.ok(typeof configMap.name === "string");
  assert.ok(Array.isArray(configMap.items));
  const item = asRecord(
    configMap.items.find((entry: unknown) => asRecord(entry)?.key === "runtime.json"),
  );
  assert.ok(typeof item?.path === "string", "expected runtime.json in the ConfigMap projection");

  assert.ok(Array.isArray(container.volumeMounts));
  const mount = asRecord(
    container.volumeMounts.find((entry: unknown) => asRecord(entry)?.name === volumeName),
  );
  assert.ok(typeof mount?.mountPath === "string", "expected a runtime volume mount on the Gateway");
  assert.equal(mount.readOnly, true);
  assert.equal(mount.subPath, undefined);
  const { data } = fixture.read("ConfigMap", configMap.name);
  const manifest = asRecord(data)?.["runtime.json"];
  assert.ok(typeof manifest === "string");
  return [posix.join(mount.mountPath, item.path), manifest];
}

const policy = "oce-managed-mcp-policy";
const policyRoot = "/usr/local/lib/oce/platform-plugins/" + policy;

function launchedConfiguration(files: ReadonlyMap<string, unknown>) {
  const raw = files.get("/home/node/.openclaw/openclaw.json");
  assert.ok(typeof raw === "string", "expected the launcher to write the OpenClaw configuration");
  return renderedRecord(JSON.parse(raw), "launched configuration");
}

function policyConfiguration(config: Record<string, unknown>) {
  const plugins = asRecord(config.plugins);
  const entries = renderedRecord(plugins?.entries, "launched plugin entries");
  return renderedRecord(entries[policy], "installed managed MCP policy").config;
}

async function checkApprovalLauncher(
  installs: readonly ManagedInstall[],
  mountedManifest: [string, string],
  env: Record<string, string>,
) {
  // Only the image files are staged here. Compute supplied the mount and both environment values.
  const files = [mountedManifest];
  for (const install of installs) {
    const root = "/usr/local/lib/oce/plugin-catalog/" + install.packageName + "/";
    const paths = ["ai.openclaw.oce/release.json"];
    if ("skill" in install) {
      paths.push("skills/" + install.skill + "/SKILL.md");
    }
    for (const path of paths) {
      files.push([root + path, await readFile(new URL(path, install.directory), "utf8")]);
    }
  }
  for (const name of ["openclaw.plugin.json", "package.json", "index.mjs"]) {
    const url = new URL(`../../deploy/runtime/managed-mcp-policy/${name}`, import.meta.url);
    files.push([policyRoot + "/" + name, await readFile(url, "utf8")]);
  }

  const launched = await runOpenClawRuntimeHelper(undefined, [], {
    workspaceNodeId: "native-worker",
    baseConfig: {
      gateway: { port: 8080 },
      plugins: { allow: [] },
      approvals: { plugin: { slack: { plugins: { dormant: { approvers: [] } } } } },
    },
    files,
    env,
  });
  const servers = { oce_mcp_slack: { [search]: "allow", [send]: "ask" } };
  const config = launchedConfiguration(launched.files);
  assert.deepEqual(policyConfiguration(config), { servers, nodeId: "native-worker" });
  assert.partialDeepStrictEqual(config, {
    plugins: {
      entries: { [policy]: { enabled: true } },
      load: { paths: [policyRoot] },
      allow: [policy],
    },
    gateway: {
      nodes: {
        commands: {
          allow: ["mcp.tools.call.v1"],
          requiredPolicies: { "mcp.tools.call.v1": "oce-managed-mcp-policy" },
        },
      },
    },
  });
  assert.partialDeepStrictEqual(config, { plugins: { allow: ["file-transfer"] } });

  // Real launcher refusals happen before a Gateway child is started.
  for (const invalid of [
    {
      baseConfig: {
        gateway: {
          nodes: { commands: { requiredPolicies: { "mcp.tools.call.v1": "another-owner" } } },
        },
      },
      files,
      message: /required managed MCP policy owner/,
    },
    {
      baseConfig: {},
      files: [...files, ["/opt/oce/runtime/provenance.json", "{}"] as [string, string]],
      message: /required managed MCP policy contract/,
    },
  ]) {
    const calls: { args?: string[] }[] = [];
    await assert.rejects(
      async () =>
        runOpenClawRuntimeHelper(undefined, [], {
          workspaceNodeId: "native-worker",
          baseConfig: invalid.baseConfig,
          files: invalid.files,
          env,
          calls,
        }),
      invalid.message,
    );
    assert.ok(!calls.some(({ args }) => args?.[1] === "gateway"));
  }
  const unrelated = await runOpenClawRuntimeHelper(undefined, [], {
    workspaceNodeId: "native-worker",
    files,
    env,
    baseConfig: {
      gateway: { nodes: { commands: { requiredPolicies: { "calendar.read": "calendar-owner" } } } },
    },
  });
  assert.partialDeepStrictEqual(launchedConfiguration(unrelated.files), {
    gateway: {
      nodes: {
        commands: {
          requiredPolicies: {
            "calendar.read": "calendar-owner",
            "mcp.tools.call.v1": policy,
          },
        },
      },
    },
  });

  // On first deployment the node pairs later. Hot binding must preserve both tool decisions.
  const intervals: { ms: number; callback: () => unknown }[] = [];
  const staged = await runOpenClawRuntimeHelper(undefined, [], {
    workspaceNodeBindingPath: true,
    files,
    env,
    intervals,
    setTimeout: () => ({ unref() {} }),
    gatewayCall: (method: string) =>
      method === "plugins.list"
        ? { generation: 1, plugins: [{ id: "file-transfer", runtime: { state: "disabled" } }] }
        : undefined,
  });
  assert.deepEqual(policyConfiguration(launchedConfiguration(staged.files)), { servers });
  staged.files.set(WORKSPACE_NODE_BINDING_PATH, workspaceNodeBinding("paired-node"));
  const poll = intervals.find(({ ms }) => ms === 1000);
  assert.ok(poll, "expected the workspace node binding poll");
  await poll.callback();
  assert.deepEqual(policyConfiguration(launchedConfiguration(staged.files)), {
    servers,
    nodeId: "paired-node",
  });

  const missingCalls: { args?: string[] }[] = [];
  await assert.rejects(
    async () =>
      runOpenClawRuntimeHelper(undefined, [], {
        workspaceNodeId: "native-worker",
        files: files.filter(([path]) => path !== policyRoot + "/index.mjs"),
        env,
        calls: missingCalls,
      }),
    /managed MCP approval policy is missing/,
  );
  assert.ok(!missingCalls.some(({ args }) => args?.[1] === "gateway"));

  const conflictCalls: { args?: string[] }[] = [];
  await assert.rejects(
    async () =>
      runOpenClawRuntimeHelper(undefined, [], {
        workspaceNodeId: "native-worker",
        baseConfig: {
          gateway: { port: 8080 },
          channels: { slack: { enabled: true } },
          approvals: { plugin: { slack: { plugins: { another: { approvers: [] } } } } },
        },
        files,
        env,
        calls: conflictCalls,
      }),
    /native Slack per-plugin approver overrides/,
  );
  assert.ok(!conflictCalls.some(({ args }) => args?.[1] === "gateway"));
}
