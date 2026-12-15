import { OPEN_SHELL_CODEX_BINARIES } from "../../apps/controller/src/drivers/sandbox/openshell/codex-artifacts.ts";
import assert from "node:assert/strict";
import { gunzipSync } from "node:zlib";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import {
  mcpInstall,
  managedMcpInstalls,
  bundledImages,
  type ManagedMcpInstall,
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
  type DeploymentPolicy,
  type DeploymentRequestMatch,
  type HarnessWorkloadRequirements,
  type PluginSkillFiles,
  type PluginRelease,
  type PluginDeploymentDescription,
  type PluginDesiredSelection,
  type PluginDesiredState,
  type RevisionHarnessDescriptor,
  type SandboxDriver,
} from "../../packages/contracts/src/index.ts";
import { OCCPluginDriver } from "../../apps/controller/src/drivers/plugin/index.ts";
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

const bundledInstalls = [
  ...managedMcpInstalls,
  ...bundledImages.filter((image) => "skill" in image),
];
type ManagedInstall = (typeof bundledInstalls)[number];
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
  const slotId = "server" in install ? install.slotId : Object.keys(install.credentials)[0];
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
  await checkSharedWorkspace(createFixture);
  const workspaceTools = new Map([
    ["gmail", "get_message"],
    ["drive", "search_files"],
    ["calendar", "list_events"],
  ]);
  for (const install of bundledInstalls) {
    if ("server" in install && install.id === "occ-plugin:google@2.0.0") {
      // Choose one server at a time. Neither disconnected sibling belongs on the worker.
      const tool = workspaceTools.get(install.slotId);
      assert.ok(tool);
      const toolNames = [tool];
      await checkSelection(
        createFixture,
        install,
        {
          enabled: true,
          releaseSha256: install.digest,
          driverPolicy: {
            servers: { [install.slotId]: { sourceId: pluginSourceId, tools: { [tool]: {} } } },
          },
        },
        toolNames,
      );
      continue;
    }
    await checkSelection(createFixture, install, { enabled: false });
    if (!("server" in install)) {
      await checkSelection(createFixture, install, {
        enabled: true,
        releaseSha256: install.digest,
      });
      continue;
    }

    for (const ask of [false, true]) {
      const tools = { [search]: {}, [send]: ask ? { approval: "all_actions" } : {} };
      const driverPolicy = {
        servers: { [install.slotId]: { sourceId: pluginSourceId, tools } },
      };
      await checkSelection(
        createFixture,
        install,
        { enabled: true, releaseSha256: install.digest, driverPolicy },
        [search, send],
        ask,
      );
    }
  }
}

export function stagedManagedRelease(
  sandbox: SandboxDriver,
  {
    plugin,
    namespaceId = tenant.id,
    harnessId = "openclaw",
  }: {
    plugin?: { id: string; deployment: PluginDeploymentDescription };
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
  const network: DeploymentRequestMatch[] = [modelRoute];
  const injectionPolicies: DeploymentPolicy["injectionPolicies"][number][] = [
    {
      bindingRef: model.bindingRef,
      allowedRequests: [{ ...modelRoute, presentation: { header: "authorization" } }],
    },
  ];
  if (plugin) {
    // One Source snapshot can back several independent server projections.
    for (const [requirement, { default: account }] of Object.entries(
      plugin.deployment.credentials,
    )) {
      assert.ok(account);
      const bindingRef = JSON.stringify(["plugin", plugin.id, requirement, "default"]);
      bindings.push({
        bindingRef,
        sourceRef: account.sourceRef,
        consumer: { kind: "plugin", pluginId: plugin.id, requirement, connection: "default" },
        projection: account.projection,
      });
      const allowedRequests = account.requests.map(({ networkRequirementId, presentation }) => {
        const rule = plugin.deployment.networkRequirements.find(
          ({ id }) => id === networkRequirementId,
        );
        assert.ok(rule && rule.match.binary !== undefined);
        const request =
          harnessId === "codex"
            ? { ...rule.match, binary: OPEN_SHELL_CODEX_BINARIES[0]! }
            : rule.match;
        network.push(request);
        return { ...request, presentation };
      });
      injectionPolicies.push({ bindingRef, allowedRequests });
    }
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
        networkAccessPolicy: { allowed: network },
        bindings,
        injectionPolicies,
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

async function stagedMcpRelease(
  sandbox: SandboxDriver,
  pluginId: string,
  selection: PluginDesiredSelection,
  release?: PluginRelease,
  harnessId: "openclaw" | "codex" = "openclaw",
) {
  const driver = new OCCPluginDriver();
  const selected = driver.credentials.selectedBindings({ pluginId, selection });
  const connections = Object.fromEntries(
    Object.entries(selected).map(([slot, { default: id }]) => {
      assert.equal(id, pluginSourceId);
      return [
        slot,
        { default: { kind: "credential_source" as const, namespaceId: tenant.id, id } },
      ];
    }),
  );
  const deployment = await driver.describeDeployment({
    plugin: { catalog: "driver", pluginId },
    selection,
    connections,
    ...(release && { release }),
  });
  return stagedManagedRelease(sandbox, { plugin: { id: pluginId, deployment }, harnessId });
}

export async function stagedWorkspaceRelease(sandbox: SandboxDriver) {
  const workspace = managedMcpInstalls.find(({ server }) => server === "gmail");
  assert.ok(workspace);
  const selection = {
    enabled: true,
    releaseSha256: workspace.digest,
    driverPolicy: {
      servers: {
        gmail: {
          sourceId: pluginSourceId,
          tools: { get_message: {}, send_message: { approval: "all_actions" } },
        },
        drive: { sourceId: pluginSourceId, tools: { search_files: {} } },
        calendar: { sourceId: pluginSourceId, tools: { list_events: {} } },
      },
    },
  };
  const staged = await stagedMcpRelease(sandbox, workspace.id, selection);
  return { workspace, selection, staged };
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

function inventorySkill(name: string, example: string): PluginSkillFiles {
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

const inventory = {
  name: "inventory",
  url: "https://inventory.example.test:8443/api/mcp?client=oce",
};
const docs = { name: "docs", url: "https://docs.example.test/mcp" };

function inventoryRelease(skills: readonly PluginSkillFiles[], server = inventory) {
  const content = {
    format: "claude" as const,
    name: "Inventory",
    skills,
    mcpServers: [server, docs],
    unsupported: [],
  };
  const digest = createHash("sha256").update(canonicalPluginPackageContent(content)).digest("hex");
  const release = { ...content, digest, archiveSha256: "b".repeat(64) };
  const pin = pluginReleaseSummary(release);
  const { id } = pin;
  const install = mcpInstall(pin, server);
  return {
    digest,
    install,
    loadImportedPluginReleases: async () => ({ [id]: release }),
    plugins: (
      selection: PluginDesiredSelection = {
        enabled: true,
        releaseSha256: digest,
      },
    ) => ({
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
      files: [
        ...["SKILL.md", "agents/openai.yaml", "scripts/helper.py"].map((path) => ({
          path,
          executable: path.endsWith(".py"),
          contentBase64: Buffer.from("Read count.\n").toString("base64"),
        })),
        { path: "image.png", executable: false, contentBase64: "/wA=" },
      ],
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
  assert.match(JSON.stringify(gateway.pod.initContainers ?? []), /prepare-imported-plugins/);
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
  assert.equal(files[root + "skills/notes/image.png"], undefined);
  assert.equal(files[root + "skills/notes/scripts/helper.py"], "Read count.\n");
  assert.equal(files[root + ".mcp.json"], undefined);
  fixture.markWorkloadsReady();
  await fixture.prepare();
  fixture.state.connected = true;
  assert.equal((await fixture.prepare()).ready, true);
}

export async function checkCodexImportedDelivery(createFixture: CreateFixture) {
  const slack = managedMcpInstalls.find(({ server }) => server === "slack");
  assert.ok(slack);
  const slackSelection = {
    enabled: true,
    releaseSha256: slack.digest,
    driverPolicy: {
      servers: { [slack.slotId]: { sourceId: pluginSourceId, tools: { [search]: {} } } },
    },
  };
  const mixed = inventoryRelease([inventorySkill("inventory-count", "available")]);
  const imported = inventoryRelease([]);
  const publicDocs = { sourceId: null, tools: { search: {} } };
  const inventoryTools = ["2_read", "Read", "read", "read.note", "x".repeat(128)];
  const importedSelection = {
    enabled: true,
    releaseSha256: imported.digest,
    driverPolicy: {
      servers: {
        inventory: {
          sourceId: pluginSourceId,
          tools: Object.fromEntries(inventoryTools.map((name) => [name, {}])),
        },
        docs: publicDocs,
      },
    },
  };
  const deploy = async (
    install: ManagedMcpInstall,
    selection: PluginDesiredSelection,
    release?: ReturnType<typeof inventoryRelease>,
    capabilities: Pick<SandboxDriver, "supportsInlinePluginFiles" | "managedMcpBinaries"> = {
      supportsInlinePluginFiles: true,
      managedMcpBinaries: { codex: OPEN_SHELL_CODEX_BINARIES },
    },
  ) => {
    // In the mixed deployment Slack uses the account while the imported
    // skill connects to the public docs server.
    const pin = release?.plugins(
      install.id === release.install.id
        ? selection
        : {
            enabled: true,
            releaseSha256: release.digest,
            driverPolicy: { servers: { docs: publicDocs } },
          },
    );
    let harness: HarnessWorkloadRequirements | undefined;
    const sandbox: SandboxDriver = {
      ...managedSandbox((requirements) => {
        harness = requirements;
      }),
      ...capabilities,
    };
    const pluginId = install.id;
    const staged = await stagedMcpRelease(
      sandbox,
      pluginId,
      selection,
      pin?.importedReleases[pluginId],
      "codex",
    );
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
          plugins: { ...pin?.plugins, [pluginId]: selection },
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
    // Native installation and file access run in the real Codex replacement test.
    const runtime = renderedRecord(JSON.parse(manifest), "sandbox manifest");
    assert.ok(typeof runtime.nativePluginArchive === "string");
    assert.equal(runtime.nativePluginChunks, undefined);
    const gateway = templateContainer(
      renderedRecord(fixture.read("Deployment", fixture.gatewayName).spec, "Gateway spec").template,
    );
    assert.equal(
      renderedRecords(gateway.pod.initContainers, "Gateway init containers").some(
        ({ name }) => name === "prepare-imported-plugins",
      ),
      release === mixed,
    );
    const installed = renderedRecords(runtime.nativePlugins, "native plugins");
    const plugin = installed.find(({ digest }) => digest === install.digest);
    assert.ok(plugin);
    const files = JSON.parse(
      gunzipSync(Buffer.from(runtime.nativePluginArchive, "base64")).toString(),
    );
    const { mcpServers } = JSON.parse(files["plugins/" + plugin.name + "/.mcp.json"]);
    return { installed, files, plugin, config, mcpServers };
  };
  await assert.rejects(
    deploy(imported.install, importedSelection, imported, {}),
    /cannot deliver inline plugin files/,
  );
  await assert.rejects(
    deploy(imported.install, importedSelection, imported, { supportsInlinePluginFiles: true }),
    /Managed Codex MCP requires/,
  );
  for (const [install, selection, release, toolNames] of [
    [slack, slackSelection, undefined, [search]],
    [imported.install, importedSelection, imported, inventoryTools],
  ] as const) {
    const { config, plugin, mcpServers } = await deploy(install, selection, release);
    assert.ok(config.includes("enabled_tools = " + JSON.stringify(toolNames)));
    assert.deepEqual(plugin.servers, [
      ...(release ? [{ name: "docs", tools: ["search"] }] : []),
      {
        name: install.server,
        credentialEnvironment: install.credentialEnvironment,
        tools: toolNames,
      },
    ]);
    assert.deepEqual(mcpServers[install.server], {
      url: install.url,
      bearer_token_env_var: install.credentialEnvironment,
      enabled_tools: toolNames,
    });
  }
  // Two servers use the same Source. The Codex package must still give each
  // endpoint its own tools and credential projection and leave Drive absent.
  const gmail = managedMcpInstalls.find(({ server }) => server === "gmail");
  assert.ok(gmail);
  const workspace = await deploy(gmail, {
    enabled: true,
    releaseSha256: gmail.digest,
    driverPolicy: {
      servers: {
        gmail: { sourceId: pluginSourceId, tools: { get_message: {} } },
        calendar: { sourceId: pluginSourceId, tools: { list_events: {} } },
      },
    },
  });
  assert.deepEqual(workspace.mcpServers, {
    gmail: {
      url: "https://gmailmcp.googleapis.com/mcp/v1",
      bearer_token_env_var: "GMAIL_MCP_TOKEN",
      enabled_tools: ["get_message"],
    },
    calendar: {
      url: "https://calendarmcp.googleapis.com/mcp/v1",
      bearer_token_env_var: "CALENDAR_MCP_TOKEN",
      enabled_tools: ["list_events"],
    },
  });
  const { installed, files } = await deploy(slack, slackSelection, mixed);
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
  skills: readonly PluginSkillFiles[],
  access: "managed" | "public" | "both" = "managed",
) {
  // Disabling Workspace frees its Gmail alias for a separately imported server.
  const workspace = managedMcpInstalls.find((item) => item.server === "gmail");
  assert.ok(workspace);
  const { install, digest, plugins, loadImportedPluginReleases } = inventoryRelease(skills, {
    ...inventory,
    name: workspace.server,
  });
  const publicOnly = access === "public";
  const tools = ["inventory_read", "inventory.read", "2_update", "x".repeat(128)];
  const selection = {
    enabled: true,
    releaseSha256: digest,
    driverPolicy: {
      servers: {
        [install.slotId]: {
          sourceId: publicOnly ? null : pluginSourceId,
          tools: {
            inventory_read: {},
            "inventory.read": publicOnly ? {} : { approval: "all_actions" },
            "2_update": {},
            ["x".repeat(128)]: {},
          },
        },
        ...(access === "both" && {
          docs: {
            sourceId: null,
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
  const imported = plugins(selection);
  const id = install.id;
  const staged = publicOnly
    ? stagedManagedRelease(sandbox)
    : await stagedMcpRelease(sandbox, id, selection, imported.importedReleases[id]);
  const fixture = createFixture({
    sandboxDriver: sandbox,
    context: { ...staged.context, loadImportedPluginReleases },
    credentialDeliveryRegistration: staged.credentialDeliveryRegistration,
    revision: {
      ...nativeSandboxRevision(sandbox.id),
      ...staged.revision,
      plugins: {
        ...imported,
        plugins: { ...imported.plugins, [workspace.id]: { enabled: false } },
      },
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
    server: install.server,
    manifestName: install.slotId,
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
    [
      "/usr/local/lib/oce/plugin-catalog/" +
        workspace.packageName +
        "/ai.openclaw.oce/release.json",
      await readFile(new URL("ai.openclaw.oce/release.json", workspace.directory), "utf8"),
    ],
  ];
  for (const name of ["openclaw.plugin.json", "package.json", "index.mjs"]) {
    const file = new URL(`../../deploy/runtime/managed-mcp-policy/${name}`, import.meta.url);
    files.push([policyRoot + "/" + name, await readFile(file, "utf8")]);
  }
  // Only the imported server contributes to the Gateway approval policy.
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
      OPENCLAW_NATIVE_WORKER_PROFILE: "dedicated-native",
      OPENCLAW_MANAGED_PLUGIN_JSON: managed,
      OPENCLAW_PLUGIN_RUNTIME_MANIFEST: mountedPath,
    },
  });
  const config = launchedConfiguration(launched.files);
  assert.deepEqual(policyConfiguration(config), {
    nodeId: "inventory-worker",
    servers: {
      oce_mcp_gmail: {
        inventory_read: "allow",
        "inventory.read": publicOnly ? "allow" : "ask",
        "2_update": "allow",
        ["x".repeat(128)]: "allow",
      },
      ...(access === "both" && { oce_mcp_docs: { search: "ask" } }),
    },
  });
  const grants = asRecord(asRecord(config.tools)?.gatewayPolicy)?.allow;
  assert.ok(Array.isArray(grants));
  for (const alias of ["inventory_read", "inventory_read_2", "tool_2_update", "x".repeat(50)]) {
    assert.ok(grants.includes("oce_mcp_gmail_" + alias), alias);
  }
  if (publicOnly) {
    assert.partialDeepStrictEqual(config, {
      plugins: {
        entries: { [policy]: { enabled: true } },
        load: { paths: [policyRoot] },
        allow: [policy],
      },
      gateway: { nodes: { commands: { allow: ["mcp.tools.call.v1"] } } },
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
  skills: readonly PluginSkillFiles[],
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

async function checkSharedWorkspace(createFixture: CreateFixture) {
  let worker: HarnessWorkloadRequirements | undefined;
  const sandbox = managedSandbox((requirements) => {
    worker = requirements;
  });
  const { workspace, selection, staged } = await stagedWorkspaceRelease(sandbox);
  const fixture = createFixture({
    sandboxDriver: sandbox,
    context: staged.context,
    credentialDeliveryRegistration: staged.credentialDeliveryRegistration,
    revision: {
      ...nativeSandboxRevision(sandbox.id),
      ...staged.revision,
      plugins: {
        driver: { id: "occ-plugin", implementation: "occ/openclaw-plugin" },
        plugins: { [workspace.id]: selection },
      },
    },
  });
  await fixture.prepare();
  fixture.markReady(fixture.gatewayName);
  await fixture.prepare();

  // The worker sees the tools by server, without a Source ID or approval settings.
  const settings = worker?.environment.find(({ name }) => name === "OPENCLAW_MANAGED_PLUGIN_JSON");
  assert.ok(settings && "value" in settings);
  const { packageName, digest: releaseSha256 } = workspace;
  assert.deepEqual(JSON.parse(settings.value), [
    { packageName, releaseSha256, slotId: "gmail", toolNames: ["get_message", "send_message"] },
    { packageName, releaseSha256, slotId: "drive", toolNames: ["search_files"] },
    { packageName, releaseSha256, slotId: "calendar", toolNames: ["list_events"] },
  ]);

  const deployment = fixture.read("Deployment", fixture.gatewayName);
  const { pod, container } = templateContainer(
    renderedRecord(deployment.spec, "Gateway spec").template,
  );
  const managed = containerEnv(container).find(
    ({ name }) => name === "OPENCLAW_MANAGED_PLUGIN_JSON",
  )?.value;
  assert.ok(typeof managed === "string");
  const manifest = mountedRuntime(fixture, pod, container);
  await checkApprovalLauncher(
    [workspace],
    manifest,
    {
      OPENCLAW_MANAGED_PLUGIN_JSON: managed,
      OPENCLAW_PLUGIN_RUNTIME_MANIFEST: manifest[0],
    },
    {
      oce_mcp_gmail: { get_message: "allow", send_message: "ask" },
      oce_mcp_drive: { search_files: "allow" },
      oce_mcp_calendar: { list_events: "allow" },
    },
  );
}

async function checkSelection(
  createFixture: CreateFixture,
  install: ManagedInstall,
  selection: PluginDesiredSelection,
  toolNames?: readonly string[],
  approval = false,
) {
  const graph = bundledInstalls.find(({ id }) => id === "occ-plugin:microsoft-graph@1.0.1");
  assert.ok(graph);
  const includesGraph = "server" in install;
  const selections: PluginDesiredState = {
    ...(includesGraph && { [graph.id]: { enabled: true, releaseSha256: graph.digest } }),
    [install.id]: selection,
  };
  let worker: HarnessWorkloadRequirements | undefined;
  const sandbox = managedSandbox((requirements) => {
    worker = requirements;
  });
  const staged =
    "server" in install && selection.driverPolicy !== undefined
      ? await stagedMcpRelease(sandbox, install.id, selection)
      : stagedManagedRelease(sandbox);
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
  const graphSettings = {
    ...releaseSettings(graph),
    releaseSha256: graph.digest,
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
    ...(includesGraph ? [graphSettings] : []),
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
    ...(includesGraph ? [{ id: graph.id, ...graphSettings }] : []),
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
    await checkApprovalLauncher([graph, install], [mountedPath, manifest], {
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
  servers: Record<string, Record<string, string>> = {
    oce_mcp_slack: { [search]: "allow", [send]: "ask" },
  },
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
  const config = launchedConfiguration(launched.files);
  assert.deepEqual(policyConfiguration(config), { servers, nodeId: "native-worker" });
  assert.partialDeepStrictEqual(config, {
    plugins: {
      entries: { [policy]: { enabled: true } },
      load: { paths: [policyRoot] },
      allow: [policy],
    },
    gateway: { nodes: { commands: { allow: ["mcp.tools.call.v1"] } } },
  });
  assert.partialDeepStrictEqual(config, { plugins: { allow: ["file-transfer"] } });

  // On first deployment the node pairs later. Hot binding must preserve each tool decision.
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
