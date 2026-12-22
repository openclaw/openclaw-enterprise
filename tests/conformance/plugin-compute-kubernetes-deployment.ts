import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  canonicalPluginPackageContent,
  pluginReleaseSummary,
  publishedPluginId,
  type InspectedPluginPackage,
} from "../../packages/contracts/src/index.ts";
import { IMPORTED_PLUGIN_DIRECTORY } from "../../apps/controller/src/drivers/compute/kubernetes/imported-plugin-skills.ts";
import {
  withImportedPluginMaterial,
  pluginRuntimeFiles,
  type PluginRuntimeSnapshot,
} from "../../apps/controller/src/drivers/compute/kubernetes/imported-plugin-delivery.ts";
import { inspectPluginPackage } from "../../apps/controller/src/drivers/plugin/import-package.ts";
import { runRuntime } from "./plugin-compute-runtime-helper.ts";
import { kubernetesNamespaceName } from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import {
  PLUGIN_RUNTIME_CODEX_CONFIG_ENVIRONMENT,
  PLUGIN_RUNTIME_MANIFEST,
  PLUGIN_RUNTIME_MANIFEST_ENVIRONMENT,
  PLUGIN_RUNTIME_READY_MARKER_ENVIRONMENT,
  pluginRuntimeSpecForRevision,
} from "../../apps/controller/src/drivers/compute/plugin-runtime.ts";
import {
  agent,
  codexLinearPluginState,
  codexNoPluginState,
  harnessAuthContext,
  items,
  nativeModel,
  openClawPluginState,
  parseJson,
  property,
  record,
  required,
  revision,
  shortHash,
  tenant,
  text,
} from "./plugin-compute-fixtures.ts";
import {
  admitRevisionHarness,
  dedicatedPluginDriver,
  enrolledNodeSecret,
  pluginComputeDriver,
  renderedPod,
  useRoutedGateway,
  type KubernetesObject,
} from "./plugin-compute-kubernetes-fixture.ts";

function projectedPluginInit(
  deployment: KubernetesObject,
  prepared: PluginRuntimeSnapshot,
  input: string,
  output: string,
) {
  const spec = record(property(deployment, "spec", "template", "spec"));
  const init = required(
    items(spec.initContainers)
      .map(record)
      .find((value) => value.name === "prepare-imported-plugins"),
  );
  const [source, target, ...args] = items(init.args).map(text);
  assert.ok(source);
  assert.equal(target, IMPORTED_PLUGIN_DIRECTORY);
  const mount = required(
    items(init.volumeMounts)
      .map(record)
      .find((value) => value.mountPath === source),
  );
  assert.equal(mount.readOnly, true);
  const volume = required(
    items(spec.volumes)
      .map(record)
      .find((value) => value.name === mount.name),
  );
  const maps = new Map(
    required(prepared.delivery?.gateway).configMaps.map(({ name, data }) => [name, data]),
  );
  for (const entry of items(property(volume, "projected", "sources"))) {
    const projection = record(property(entry, "configMap"));
    const data = required(maps.get(text(projection.name)));
    for (const item of items(projection.items).map(record)) {
      const path = text(item.path);
      assert.match(path, /^chunk-\d+$/u);
      writeFileSync(join(input, path), required(data[text(item.key)]), { flag: "wx" });
    }
  }
  const [executable, ...command] = items(init.command).map(text);
  assert.equal(executable, "node");
  return () =>
    spawnSync(process.execPath, [...command, input, output, ...args], { encoding: "utf8" });
}

export function registerKubernetesDeployment(): void {
  test("a dedicated Gateway loads verified imported skills and rejects corrupt or mismatched release material", async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "oce-skill-release-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const input = join(directory, "input");
    const output = join(directory, "output");
    mkdirSync(input);
    mkdirSync(output);
    const resource = Buffer.alloc(680 * 1024, 0xab);
    const script = "#!/bin/sh\ncat references/example.bin\n";
    const file = (path: string, data: Buffer | string, executable = false) => ({
      path,
      contentBase64: Buffer.from(data).toString("base64"),
      executable,
    });
    const content = {
      format: "agent-plugins" as const,
      name: "sample",
      skills: [
        {
          name: "sample",
          files: [
            file("SKILL.md", "---\nname: sample\ndescription: Read an example.\n---\n"),
            file("references/example.bin", resource),
            file("scripts/read.sh", script, true),
          ],
        },
      ],
      mcpServers: [],
      unsupported: [],
    };
    const digest = createHash("sha256")
      .update(canonicalPluginPackageContent(content))
      .digest("hex");
    const id = "occ-plugin:sample@unversioned";
    const release: InspectedPluginPackage = { ...content, digest, archiveSha256: "0".repeat(64) };
    const driver = dedicatedPluginDriver(nativeModel);
    const candidate = revision({
      harness: { id: "openclaw", version: "1.0.0", mode: "dedicated" },
      plugins: {
        driver: openClawPluginState().driver,
        plugins: { [id]: { enabled: true, releaseSha256: release.digest } },
        importedReleases: { [id]: pluginReleaseSummary(release) },
      },
    });
    admitRevisionHarness(driver, candidate);
    const snapshot = required(driver.pluginRuntimeSnapshot(candidate));
    const project = (releases: Record<string, InspectedPluginPackage> | undefined) =>
      withImportedPluginMaterial(snapshot, {
        loadImportedPluginReleases: async () => releases,
      });
    await assert.rejects(project(undefined), /does not match the admitted release pins/);
    await assert.rejects(
      project({
        [id]: {
          ...release,
          mcpServers: [{ name: "other", url: "https://mcp.example.test/tools" }],
        },
      }),
      /does not match the admitted release pins/,
    );
    const prepared = required(await project({ [id]: release }));
    assert.ok(required(prepared.delivery?.gateway).configMaps.length > 1);
    const target = {
      name: kubernetesNamespaceName(candidate.namespaceId),
      plane: "control" as const,
    };
    const deployment = driver.deployment({
      name: "gateway-imported-skills",
      ownership: {
        namespaceId: candidate.namespaceId,
        agentId: candidate.agentId,
        revisionId: candidate.id,
      },
      namespace: target,
      images: { runtime: "gateway:local", workspaceSetup: "gateway:local" },
      serviceAccountName: "gateway-plugin-compute",
      program: { kind: "gateway" },
      environment: {},
      loggingLevel: "info",
      configuration: driver.gatewayConfiguration(candidate, undefined, target),
      pluginRuntime: prepared,
    });
    const launch = projectedPluginInit(deployment, prepared, input, output);
    const pod = renderedPod(deployment);
    assert.equal(
      pod.container.volumeMounts?.find((mount) => mount.mountPath === IMPORTED_PLUGIN_DIRECTORY)
        ?.readOnly,
      true,
    );
    const first = launch();
    assert.equal(first.status, 0, first.stderr);
    const path = join(output, "skills/sample");
    assert.deepEqual(readFileSync(join(path, "references/example.bin")), resource);
    assert.equal(readFileSync(join(path, "scripts/read.sh"), "utf8"), script);
    assert.equal(statSync(join(path, "scripts/read.sh")).mode & 0o111, 0o111);
    // A restarted init container sees the old emptyDir. Rebuild its contents from the approved chunks.
    writeFileSync(join(path, "orphan.txt"), "not in release");
    const restart = launch();
    assert.equal(restart.status, 0, restart.stderr);
    assert.equal(readdirSync(path).includes("orphan.txt"), false);
    const releaseMetadata = readFileSync(join(output, "release.json"), "utf8");
    const options = {
      env: { OPENCLAW_PLUGIN_RUNTIME_JSON: JSON.stringify({ manifest: prepared.runtime }) },
      workspaceNodeBindingPath: true as const,
      baseConfig: {
        gateway: { port: 8080 },
        skills: { load: { extraDirs: ["/preconfigured/skills"] } },
      },
      files: [[IMPORTED_PLUGIN_DIRECTORY + "/release.json", releaseMetadata] as const],
    };
    const started = await runRuntime({ manifest: prepared.runtime }, [], options);
    const config = parseJson(started.files.get("/home/node/.openclaw/openclaw.json"));
    assert.deepEqual(property(config, "skills", "load", "extraDirs"), [
      "/preconfigured/skills",
      IMPORTED_PLUGIN_DIRECTORY + "/skills",
    ]);
    await assert.rejects(
      async () =>
        runRuntime({ manifest: prepared.runtime }, [], {
          ...options,
          files: [
            [
              IMPORTED_PLUGIN_DIRECTORY + "/release.json",
              JSON.stringify({ ids: [], hasSkills: true }),
            ],
          ],
        }),
      /does not match this Agent revision/,
    );
    // Corrupt a projected chunk while retaining its release ID. The init must reject it before exposing files.
    const projected = required(
      readdirSync(input)
        .map((name) => join(input, name))
        .find((file) => Buffer.from(readFileSync(file, "utf8"), "base64").includes("sample")),
    );
    const bytes = Buffer.from(readFileSync(projected, "utf8"), "base64");
    const offset = bytes.indexOf("sample");
    assert.ok(offset >= 0);
    bytes[offset] = 0x74;
    writeFileSync(projected, bytes.toString("base64"));
    rmSync(output, { recursive: true });
    mkdirSync(output);
    const corrupt = launch();
    assert.notEqual(corrupt.status, 0);
    assert.match(corrupt.stderr, /failed digest verification/);
    assert.deepEqual(readdirSync(output), []);
  });
  test("a dedicated Codex Gateway reads a plugin companion file by its qualified skill name", async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "oce-codex-skill-release-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const source = join(directory, "pkg");
    const input = join(directory, "input");
    const output = join(directory, "output");
    mkdirSync(join(source, ".codex-plugin"), { recursive: true });
    mkdirSync(join(source, "skills/draft/references"), { recursive: true });
    mkdirSync(input);
    mkdirSync(output);
    const skillInstructions =
      "---\nname: draft\ndescription: Draft notes using the style guide.\n---\nRead references/guide.txt.\n";
    writeFileSync(join(source, ".codex-plugin/plugin.json"), JSON.stringify({ name: "notes" }));
    writeFileSync(join(source, "skills/draft/SKILL.md"), skillInstructions);
    writeFileSync(join(source, "skills/draft/references/guide.txt"), "Use concise prose.\n");
    const packed = spawnSync("tar", ["-czf", "-", "-C", source, ".codex-plugin", "skills"]);
    assert.equal(packed.status, 0, packed.stderr.toString("utf8"));
    const release = await inspectPluginPackage(packed.stdout);
    assert.equal(release.format, "codex");
    assert.deepEqual(
      release.skills.map(({ name }) => name),
      ["draft"],
    );
    const id = publishedPluginId(release);
    const driver = dedicatedPluginDriver(nativeModel);
    const candidate = revision({
      harness: { id: "codex", version: "1.0.0", mode: "dedicated" },
      plugins: {
        driver: openClawPluginState().driver,
        plugins: { [id]: { enabled: true, releaseSha256: release.digest } },
        importedReleases: {
          [id]: pluginReleaseSummary(release),
        },
      },
    });
    admitRevisionHarness(driver, candidate);
    const snapshot = required(driver.pluginRuntimeSnapshot(candidate));
    const prepared = required(
      await withImportedPluginMaterial(snapshot, {
        loadImportedPluginReleases: async () => ({ [id]: release }),
      }),
    );
    const target = {
      name: kubernetesNamespaceName(candidate.namespaceId),
      plane: "control" as const,
    };
    const deployment = driver.deployment({
      name: "gateway-codex-imported-skills",
      ownership: {
        namespaceId: candidate.namespaceId,
        agentId: candidate.agentId,
        revisionId: candidate.id,
      },
      namespace: target,
      images: { runtime: "gateway:local", workspaceSetup: "gateway:local" },
      serviceAccountName: "gateway-plugin-compute",
      program: { kind: "gateway" },
      environment: {},
      loggingLevel: "info",
      configuration: driver.gatewayConfiguration(candidate, undefined, target),
      pluginRuntime: prepared,
    });
    const launch = projectedPluginInit(deployment, prepared, input, output);
    const materialized = launch();
    assert.equal(materialized.status, 0, materialized.stderr);
    const name = "oce-" + release.digest.slice(0, 24) + ":draft";
    const skillDir = join(output, "skills", name);
    assert.equal(
      readFileSync(join(skillDir, "SKILL.md"), "utf8"),
      `---\nname: "${name}"\ndescription: "Draft notes using the style guide."\n---\nRead references/guide.txt.\n`,
    );
    assert.equal(
      readFileSync(join(skillDir, "references/guide.txt"), "utf8"),
      "Use concise prose.\n",
    );
    assert.equal(statSync(join(skillDir, "references/guide.txt")).mode & 0o111, 0);
    const releaseMetadata = readFileSync(join(output, "release.json"), "utf8");
    const started = await runRuntime({ manifest: prepared.runtime }, [], {
      env: {
        OPENCLAW_PLUGIN_RUNTIME_JSON: JSON.stringify({
          manifest: parseJson(pluginRuntimeFiles(prepared, "pod")[PLUGIN_RUNTIME_MANIFEST]),
        }),
      },
      workspaceNodeBindingPath: true,
      baseConfig: { gateway: { port: 8080 } },
      files: [[IMPORTED_PLUGIN_DIRECTORY + "/release.json", releaseMetadata]],
    });
    const config = parseJson(started.files.get("/home/node/.openclaw/openclaw.json"));
    assert.deepEqual(property(config, "skills", "load", "extraDirs"), [
      IMPORTED_PLUGIN_DIRECTORY + "/skills",
    ]);
  });
  test("Kubernetes dedicated Codex agent mounts plugin-free runtime without plugin status auth", async () => {
    const driver = pluginComputeDriver();
    const candidate = revision({ plugins: codexNoPluginState() });
    const runtime = required(pluginRuntimeSpecForRevision(candidate));
    const deployment = driver.deployment({
      name: "agent-plugin-compute-rev",
      ownership: {
        namespaceId: tenant.id,
        agentId: agent.id,
        revisionId: "revision-plugin-compute-1",
      },
      namespace: { name: kubernetesNamespaceName(tenant.id), plane: "execution" },
      images: {
        runtime: "openclaw-enterprise/agent-fixture:local",
        workspaceSetup: "openclaw-enterprise/gateway-fixture:local",
      },
      serviceAccountName: "agent-plugin-compute",
      program: { kind: "codex-app-server" },
      environment: {},
      loggingLevel: "info",
      harnessAuth: driver.harnessAuthForRevision(candidate, harnessAuthContext(candidate), {
        name: kubernetesNamespaceName(tenant.id),
        plane: "control",
      }),
      pluginRuntime: { name: "plugin-runtime-agent-plugin-compute", runtime },
    });

    const pod = renderedPod(deployment);
    assert.equal(
      pod.volumes.some(
        (volume) => volume.configMap?.name === "plugin-runtime-agent-plugin-compute",
      ),
      true,
    );
    const container = pod.container;
    assert.equal(
      container.env.some((variable) => variable.name === PLUGIN_RUNTIME_MANIFEST_ENVIRONMENT),
      true,
    );
    assert.equal(
      container.env.some((variable) => variable.name === PLUGIN_RUNTIME_CODEX_CONFIG_ENVIRONMENT),
      true,
    );
    assert.equal(
      container.env.some((variable) => variable.name === PLUGIN_RUNTIME_READY_MARKER_ENVIRONMENT),
      true,
    );
    assert.deepEqual(
      container.env
        .filter((variable) =>
          [
            "OPENCLAW_AGENT_REVISION_ID",
            "OPENCLAW_RUNTIME_STATUS_CONTAINER",
            "OPENCLAW_RUNTIME_STATUS_PORT",
            "OPENCLAW_PLUGIN_STATUS_CONTAINER",
            "OPENCLAW_PLUGIN_STATUS_PORT",
          ].includes(text(variable.name)),
        )
        .map((variable) => [variable.name, variable.value]),
      [
        ["OPENCLAW_AGENT_REVISION_ID", "revision-plugin-compute-1"],
        ["OPENCLAW_RUNTIME_STATUS_CONTAINER", "agent"],
        ["OPENCLAW_RUNTIME_STATUS_PORT", "18791"],
      ],
    );
    assert.deepEqual(
      container.ports.map((port) => [port.name, port.containerPort]),
      [
        ["websocket", 18790],
        ["plugin-status", 18791],
      ],
    );
    assert.deepEqual(container.readinessProbe, {
      httpGet: { path: "/readyz", port: "plugin-status" },
      periodSeconds: 2,
    });
  });

  for (const withBroker of [false, true]) {
    test(`Kubernetes dedicated Codex gateway mounts plugin-free runtime (broker=${withBroker})`, async () => {
      const driver = pluginComputeDriver();
      const runtime = required(
        pluginRuntimeSpecForRevision(
          revision({ plugins: codexNoPluginState() }),
          withBroker
            ? {
                host: "git.oce.svc",
                domains: {},
              }
            : undefined,
        ),
      );
      const deployment = driver.deployment({
        name: "gateway-plugin-compute-rev",
        ownership: {
          namespaceId: tenant.id,
          agentId: agent.id,
          revisionId: "revision-plugin-compute-1",
        },
        namespace: { name: "oce-plugin-compute", plane: "execution" },
        images: {
          runtime: "openclaw-enterprise/gateway-fixture:local",
          workspaceSetup: "openclaw-enterprise/gateway-fixture:local",
        },
        serviceAccountName: "gateway-plugin-compute",
        program: { kind: "gateway" },
        environment: {},
        loggingLevel: "info",
        configuration: driver.gatewayConfiguration(revision(), undefined, {
          name: "oce-plugin-compute",
          plane: "execution",
        }),
        pluginRuntime: { name: "plugin-runtime-gateway-plugin-compute", runtime },
      });

      const pod = renderedPod(deployment);
      assert.equal(
        pod.volumes.some(
          (volume) => volume.configMap?.name === "plugin-runtime-gateway-plugin-compute",
        ),
        true,
      );
      const container = pod.container;
      assert.equal(
        container.env.some((variable) => variable.name === PLUGIN_RUNTIME_MANIFEST_ENVIRONMENT),
        true,
      );
      assert.equal(
        container.env.some((variable) => variable.name === PLUGIN_RUNTIME_CODEX_CONFIG_ENVIRONMENT),
        false,
      );
      assert.equal(
        container.env.some((variable) => variable.name === PLUGIN_RUNTIME_READY_MARKER_ENVIRONMENT),
        false,
      );
      assert.equal(
        container.env.some((variable) => variable.name === "OPENCLAW_PLUGIN_STATUS_CONTAINER"),
        false,
      );
    });
  }

  test("an embedded OpenClaw revision cannot mount a historical broker-only Codex bridge", () => {
    assert.throws(
      () =>
        pluginRuntimeSpecForRevision(
          revision({
            harness: { id: "openclaw", version: "1.0.0", mode: "embedded" },
            plugins: codexNoPluginState(),
          }),
          { host: "git.oce.svc", domains: {} },
        ),
      /a dedicated Codex Harness/,
    );
  });

  test("Kubernetes dedicated successor readiness preserves the stable Agent Service until activation", async () => {
    const driver = dedicatedPluginDriver();
    const predecessor = revision({
      id: "revision-plugin-compute-predecessor",
      revision: 1,
      compute: { id: driver.id, implementation: driver.implementation },
      plugins: codexNoPluginState(),
    });
    const candidate = revision({
      id: "revision-plugin-compute-successor",
      revision: 2,
      compute: { id: driver.id, implementation: driver.implementation },
      plugins: codexNoPluginState(),
    });
    useRoutedGateway(candidate);
    useRoutedGateway(predecessor);
    admitRevisionHarness(driver, candidate);
    admitRevisionHarness(driver, predecessor);
    const namespace = kubernetesNamespaceName(tenant.id);
    const tenantOwnership = { namespaceId: tenant.id };
    const agentName = `agent-${shortHash(candidate.agentId)}`;
    const predecessorRevisionName = `${agentName}-rev-${shortHash(predecessor.id)}`;
    const defaultPolicies = new Map(
      driver
        .networkPolicies(tenantOwnership, { name: namespace, plane: "execution" })
        .map((policy) => [policy.metadata.name, policy]),
    );
    const reconciled: KubernetesObject[] = [];
    let candidateRevisionName: string | undefined;

    const credentialObjects = new Map<string, KubernetesObject<"Secret">>();
    const cp = kubernetesNamespaceName(tenant.id);
    credentialObjects.set(`${cp}:plugin-model-key`, {
      apiVersion: "v1",
      kind: "Secret",
      metadata: { name: "plugin-model-key", namespace: cp, uid: "plugin-model-key-uid" },
      data: { value: Buffer.from("fixture-model").toString("base64") },
    });
    const transportName = `transport-${shortHash(candidate.agentId)}`;
    const transport = {
      ...driver.manifest(
        "v1",
        "Secret",
        transportName,
        { namespaceId: tenant.id, agentId: candidate.agentId },
        { name: cp, plane: "execution" },
      ),
      type: "Opaque",
      data: { "app-server-token": Buffer.from("fixture-transport").toString("base64") },
    };
    transport.metadata.uid = "transport-uid";
    credentialObjects.set(`${cp}:${transportName}`, transport);
    driver.clients = async () => ({
      apps: { listNamespacedDeployment: async () => ({ items: [] }) },
      core: {
        createNamespacedSecret: async ({ body }) => {
          const observed = {
            ...body,
            metadata: { ...body.metadata, uid: `${body.metadata.name}-uid`, resourceVersion: "1" },
          };
          credentialObjects.set(`${body.metadata.namespace}:${body.metadata.name}`, observed);
          return observed;
        },
        // The connected readiness check records the enrolled revision in the node Secret.
        replaceNamespacedSecret: async ({ body }) => body,
        createNamespacedConfigMap: async () => ({}),
        patchNamespacedConfigMap: async () => ({}),
        listNamespacedPod: async () => ({ apiVersion: "v1", kind: "PodList", items: [] }),
      },
    });
    driver.resolveNamespace = async () => ({
      name: { name: namespace, plane: "execution" },
      external: false,
    });
    driver.get = async (kind, name, target) =>
      kind === "Secret"
        ? credentialObjects.get(`${target.name}:${name}`)
        : kind === "Namespace"
          ? {
              ...(name === cp
                ? driver.gatewayNamespaceManifest(tenantOwnership)
                : driver.manifest("v1", "Namespace", name, tenantOwnership)),
              status: { phase: "Active" },
            }
          : undefined;
    driver.getOwned = async (kind, name, target) => {
      if (kind === "Secret" && name !== driver.workspaceNodeName(candidate)) {
        return credentialObjects.get(`${target.name}:${name}`);
      }
      if (kind === "Secret") {
        return enrolledNodeSecret(driver, candidate, namespace);
      }
      if (kind === "NetworkPolicy") {
        return defaultPolicies.get(name);
      }
      if (kind === "Deployment" && name.startsWith("gateway-")) {
        return {
          ...driver.manifest(
            "apps/v1",
            "Deployment",
            name,
            { ...tenantOwnership, agentId: candidate.agentId },
            { name: namespace, plane: "execution" },
          ),
          metadata: {
            name,
            annotations: {
              "openclaw.dev/agent-revision": String(predecessor.revision),
              "openclaw.dev/agent-revision-id": predecessor.id,
            },
            generation: 1,
          },
          spec: {
            replicas: 1,
            template: {
              spec: {
                volumes: [
                  {
                    name: "openclaw-configuration",
                    configMap: { name: "predecessor-config" },
                  },
                ],
              },
            },
          },
          status: { observedGeneration: 1, readyReplicas: 1 },
        };
      }
      if (kind === "Deployment" && name.startsWith("agent-") && name.includes("-rev-")) {
        candidateRevisionName = name;
        const reconciledCandidate = reconciled.find(
          (object) => object.kind === "Deployment" && object.metadata?.name === name,
        );
        return {
          ...(reconciledCandidate === undefined
            ? driver.manifest(
                "apps/v1",
                "Deployment",
                name,
                {
                  ...tenantOwnership,
                  agentId: candidate.agentId,
                  servicePrincipalId: candidate.servicePrincipalId,
                  revisionId: candidate.id,
                },
                { name: namespace, plane: "execution" },
              )
            : structuredClone(reconciledCandidate)),
          metadata: { ...(reconciledCandidate?.metadata ?? { name }), generation: 1 },
          spec: { ...(reconciledCandidate?.spec ?? {}), replicas: 1 },
          status: { observedGeneration: 1, readyReplicas: 1 },
        };
      }
      if (kind === "Service" && name.startsWith("agent-")) {
        return driver.service(
          name,
          {
            ...tenantOwnership,
            agentId: candidate.agentId,
            servicePrincipalId: candidate.servicePrincipalId,
          },
          { name: namespace, plane: "execution" },
          { "app.kubernetes.io/name": predecessorRevisionName },
        );
      }
      return undefined;
    };
    driver.reconcile = async (object) => {
      reconciled.push(structuredClone(object));
    };
    driver.gatewayReady = async () => true;

    const readiness = await driver.prepareRevision(candidate, harnessAuthContext(candidate));
    assert.deepEqual(readiness, {
      namespaceId: candidate.namespaceId,
      agentId: candidate.agentId,
      revisionId: candidate.id,
      ready: true,
    });
    assert.equal(typeof candidateRevisionName, "string");
    assert.equal(
      reconciled.some(
        ({ kind, metadata, spec }) =>
          kind === "Service" &&
          metadata.name === agentName &&
          (spec?.selector === undefined
            ? undefined
            : record(spec.selector)["app.kubernetes.io/name"]) === candidateRevisionName,
      ),
      false,
    );
  });

  test("Kubernetes dedicated Codex gateway mounts bridge runtime and prior plugin warnings", async () => {
    const driver = pluginComputeDriver();
    const runtime = required(
      pluginRuntimeSpecForRevision(
        revision({
          plugins: codexLinearPluginState({
            toolDefaults: { approval: "provider_default", reviewer: "auto" },
          }),
        }),
      ),
    );
    const deployment = driver.deployment({
      name: "gateway-plugin-compute-rev",
      ownership: {
        namespaceId: tenant.id,
        agentId: agent.id,
        revisionId: "revision-plugin-compute-1",
      },
      namespace: { name: "oce-plugin-compute", plane: "execution" },
      images: {
        runtime: "openclaw-enterprise/gateway-fixture:local",
        workspaceSetup: "openclaw-enterprise/gateway-fixture:local",
      },
      serviceAccountName: "gateway-plugin-compute",
      program: { kind: "gateway" },
      environment: {},
      loggingLevel: "info",
      configuration: driver.gatewayConfiguration(revision(), undefined, {
        name: "oce-plugin-compute",
        plane: "execution",
      }),
      pluginRuntime: { name: "plugin-runtime-gateway-plugin-compute", runtime },
      pluginWarnings: [
        { pluginId: "codex-plugin:linear@openai-curated-remote", code: "PLUGIN_AUTH_REQUIRED" },
      ],
    });

    const pod = renderedPod(deployment);
    assert.equal(
      pod.volumes.some(
        (volume) => volume.configMap?.name === "plugin-runtime-gateway-plugin-compute",
      ),
      true,
    );
    const container = pod.container;
    assert.equal(
      container.env.some((variable) => variable.name === PLUGIN_RUNTIME_MANIFEST_ENVIRONMENT),
      true,
    );
    assert.equal(
      container.env.some((variable) => variable.name === PLUGIN_RUNTIME_CODEX_CONFIG_ENVIRONMENT),
      false,
    );
    assert.equal(
      container.env.some((variable) => variable.name === PLUGIN_RUNTIME_READY_MARKER_ENVIRONMENT),
      false,
    );
    assert.deepEqual(
      container.env
        .filter((variable) =>
          [
            "OPENCLAW_AGENT_REVISION_ID",
            "OPENCLAW_PLUGIN_STATUS_CONTAINER",
            "OPENCLAW_PLUGIN_STATUS_PORT",
            "OPENCLAW_PLUGIN_FAILURES_JSON",
          ].includes(text(variable.name)),
        )
        .map((variable) => [variable.name, variable.value]),
      [
        ["OPENCLAW_AGENT_REVISION_ID", "revision-plugin-compute-1"],
        ["OPENCLAW_PLUGIN_STATUS_CONTAINER", "gateway"],
        ["OPENCLAW_PLUGIN_STATUS_PORT", "18791"],
        [
          "OPENCLAW_PLUGIN_FAILURES_JSON",
          JSON.stringify([
            {
              pluginId: "codex-plugin:linear@openai-curated-remote",
              code: "PLUGIN_AUTH_REQUIRED",
            },
          ]),
        ],
      ],
    );
    assert.deepEqual(
      container.ports.map((port) => [port.name, port.containerPort]),
      [
        ["http", 8080],
        ["plugin-status", 18791],
      ],
    );
  });

  test("Kubernetes plugin-free Codex gateway receives explicit Agent approvers", () => {
    const driver = pluginComputeDriver();
    for (const pluginApprovers of [undefined, []]) {
      const candidate = revision({ pluginApprovers });
      const runtime = required(pluginRuntimeSpecForRevision(candidate));
      const deployment = driver.deployment({
        name: "gateway-plugin-free",
        ownership: { namespaceId: tenant.id, agentId: agent.id, revisionId: candidate.id },
        namespace: { name: "oce-plugin-compute", plane: "execution" },
        images: {
          runtime: "openclaw-enterprise/gateway-fixture:local",
          workspaceSetup: "openclaw-enterprise/gateway-fixture:local",
        },
        serviceAccountName: "gateway-plugin-compute",
        program: { kind: "gateway" },
        environment: {},
        loggingLevel: "info",
        configuration: driver.gatewayConfiguration(candidate, undefined, {
          name: "oce-plugin-compute",
          plane: "execution",
        }),
        pluginRuntime: { name: "plugin-runtime-gateway-plugin-free", runtime },
      });
      const pod = renderedPod(deployment);
      assert.equal(
        pod.volumes.some(
          (volume) => volume.configMap?.name === "plugin-runtime-gateway-plugin-free",
        ),
        true,
      );
    }
  });
}
