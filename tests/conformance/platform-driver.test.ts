import { syntheticCredentialUrl } from "../fixtures/synthetic-credential-url.mjs";
import { exampleTransferManifest } from "../fixtures/platform/example-transfer.ts";
import { WORKSPACE_NODE_BINDING_PATH, workspaceNodeBinding } from "../helpers/plugin-runtime.ts";
import { extensionListing, launchGateway, readConfig } from "./plugin-runtime-policy-fixture.ts";
import { gatewayRuntimeEntrypoint } from "../../apps/controller/src/drivers/compute/kubernetes/runtime-entrypoints.ts";
import { withEnvironment } from "../helpers/environment.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";
import { workspaceSetupFixture } from "../helpers/kubernetes-workspace-setup.ts";
import { channelEgressOptions, slackChannelDrivers } from "../helpers/channel-egress.ts";
import { KubernetesComputeDriver } from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import { createInstallationDriverConfiguration } from "../helpers/installation-driver-configuration.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import { startupConfiguration } from "../../apps/controller/src/composition/startup-file.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AgentRevision, PlatformManifest } from "../../packages/contracts/src/index.ts";
import {
  digest,
  KubernetesManifestPlatformDriver,
  validateManifest,
} from "../../apps/controller/src/drivers/platform/manifest.ts";
import { GatewayPlatformPolicy } from "../../apps/controller/src/drivers/platform/gateway-policy.ts";

const image = "registry.test/reader@sha256:" + "a".repeat(64);
const identity = {
  name: "identity",
  projected: {
    sources: [
      {
        serviceAccountToken: { path: "id/token", audience: "test-broker", expirationSeconds: 600 },
      },
    ],
  },
};
const mount = { name: "identity", mountPath: "/run/broker", readOnly: true };
const daemon = { name: "reader", image, command: ["reader"], volumeMounts: [mount] };
const valid = { version: 1, volumes: [identity], sidecars: [daemon] };
const dedicated = {
  harness: { id: "codex", mode: "dedicated" },
  development: true,
} as AgentRevision;

test("Platform declarations bind one file and deterministically normalize routes", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "platform-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const registration = { id: "reports", manifestPath: join(dir, "manifest") };
  writeFileSync(registration.manifestPath, "version: 1\nversion: 1\n", { mode: 0o600 });
  assert.throws(
    () => new KubernetesManifestPlatformDriver(registration),
    /Cannot load Platform manifest/,
  );
  const destinations = [{ destination: { kind: "ip", address: "192.0.2.1" }, ports: [443, 80] }];
  writeFileSync(registration.manifestPath, JSON.stringify({ version: 1, destinations }));
  const driver = new KubernetesManifestPlatformDriver(registration);
  rmSync(registration.manifestPath);
  assert.deepEqual(driver.enableRouting(), [{ ...destinations[0], ports: [80, 443] }]);
  assert.deepEqual(driver.enableRouting(), driver.manifest.destinations);
});

test("inline Gateway code is pinned by decoded bytes and stays local to the loading process", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "platform-extension-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const registration = { id: "reports", manifestPath: join(dir, "manifest") };
  const inline = 'export default function register(api) { api.logger.info("café") }\n';
  const sha256 = createHash("sha256").update(inline).digest("hex");
  const yaml = "version: 1\ngateway:\n  extensions:\n    - id: reporter\n      inline: |\n        ";
  writeFileSync(registration.manifestPath, yaml + inline, { mode: 0o600 });
  const api = new KubernetesManifestPlatformDriver(registration);
  assert.deepEqual(api.manifest.gateway, { extensions: [{ id: "reporter", sha256 }] });
  assert.equal(JSON.stringify(api).includes("café"), false);

  // Simulate a Worker that received a different YAML block chomping mode.
  writeFileSync(registration.manifestPath, yaml.replace("inline: |", "inline: |-") + inline);
  const worker = new KubernetesManifestPlatformDriver(registration);
  rmSync(registration.manifestPath);
  assert.equal(api.lookupGatewayExtension("reporter", sha256), inline);
  assert.equal(api.lookupGatewayExtension("other", sha256), undefined);
  assert.equal(worker.lookupGatewayExtension("reporter", sha256), undefined);
  assert.equal(
    worker.lookupGatewayExtension(
      "reporter",
      createHash("sha256").update(inline.trimEnd()).digest("hex"),
    ),
    inline.trimEnd(),
  );
});

test("the RFC service targets the enrolled node and retries unconfirmed writes across polls", async (t) => {
  const dir = await temporaryDirectory(t, "gateway-transfer-");
  const manifestPath = join(dir, "example-transfer.yaml");
  writeFileSync(manifestPath, await exampleTransferManifest(), { mode: 0o600 });
  const driver = new KubernetesManifestPlatformDriver({ id: "example-transfer", manifestPath });
  const sample = driver.manifest.gateway?.extensions?.[0];
  assert.ok(sample);
  const inline = driver.lookupGatewayExtension(sample.id, sample.sha256);
  assert.ok(inline);
  const { default: register } = await import("data:text/javascript," + encodeURIComponent(inline));

  // Drive the sample's own scheduled callback. The transport can commit bytes
  // and then lose the reply, or reconnect entirely between successive polls.
  const node = { nodeId: "enrolled", connectedAtMs: 1 };
  const nodes = [{ nodeId: "decoy", connectedAtMs: 1 }];
  // This connected node still has a valid write grant and appears both in the
  // saved main and in another revision's binding. Run the actual launcher
  // before each change in placement so the sample sees its effective config.
  const prior = { nodeId: "decoy", remoteRoot: "/workspace" };
  const transfer = {
    enabled: true,
    config: {
      policyVersion: 2,
      nodes: { decoy: { ask: "off", allowWritePaths: ["/workspace/media/inbound/**"] } },
      workspaces: { main: prior },
    },
  };
  const launch = async (workspaceNodeId?: string) => {
    const { files } = await launchGateway(undefined, [extensionListing(sample.id)], {
      baseConfig: { plugins: { entries: { "file-transfer": transfer } } },
      env: {
        APP_SERVER_URL: "ws://harness.example.test:18790",
        OPENCLAW_REMOTE_WORKSPACE_ROOT: "/workspace",
      },
      gatewayEntrypoint: gatewayRuntimeEntrypoint(true, undefined, [sample.id]),
      files: [[WORKSPACE_NODE_BINDING_PATH, workspaceNodeBinding("decoy", "previous-revision")]],
      workspaceNodeBindingPath: true,
      workspaceNodeId,
    });
    return readConfig(files);
  };
  let config = await launch();
  const writes: { nodeId: string; path: string; hex: string }[] = [];
  let loseReply = false;
  const scheduler = new AbortController();
  let inFlight: { dispatched: (signal: AbortSignal) => void; reply: Promise<void> } | undefined;
  let service!: { start(context: unknown): Promise<void>; stop(): Promise<void> };
  let poll!: () => Promise<void>;
  await withEnvironment({ TMPDIR: dir }, () =>
    register({
      id: sample.id,
      registrationMode: "full",
      logger: { warn() {} },
      registerService(value: typeof service) {
        service = value;
      },
      runtime: {
        config: { current: () => config },
        nodes: {
          list: () => ({ nodes }),
          async invoke({
            nodeId,
            params,
            signal,
          }: {
            signal: AbortSignal;
            nodeId: string;
            params: { path: string; contentBase64: string };
          }) {
            const bytes = Buffer.from(params.contentBase64, "base64");
            writes.push({ nodeId, path: params.path, hex: bytes.toString("hex") });
            if (inFlight) {
              inFlight.dispatched(signal);
              await inFlight.reply;
            }
            if (loseReply) {
              throw new Error("Lost reply after commit");
            }
            const sha256 = createHash("sha256").update(bytes).digest("hex");
            return {
              ok: true,
              payload: { ok: true, sha256, size: bytes.length, path: params.path },
            };
          },
        },
      },
    }),
  );
  await service.start({
    scheduler: {
      signal: scheduler.signal,
      schedule({ run }: { run: typeof poll }) {
        poll = run;
      },
    },
  });
  const files = () => readdirSync(dir).filter((name) => name.endsWith(".bin"));
  const [file] = files();
  assert.ok(file);
  const source = join(dir, file);
  await poll();
  config = await launch(node.nodeId);
  await poll();
  assert.deepEqual(writes, [], "a connected decoy must never receive the file");

  nodes.push(node);
  await poll();
  await poll();
  const initial = {
    nodeId: node.nodeId,
    path: "/workspace/media/inbound/openclaw-staged-example/payload.bin",
    hex: "000102ff",
  };
  assert.deepEqual(writes, [initial]);
  loseReply = true;
  writeFileSync(source, Buffer.from([0xfe]));
  await poll();
  loseReply = false;
  // The last confirmed digest matches again, but the Harness has different bytes.
  writeFileSync(source, Buffer.from(initial.hex, "hex"));
  await poll();
  await poll();
  const restored = [initial, { ...initial, hex: "fe" }, initial];
  assert.deepEqual(writes, restored);
  node.connectedAtMs++;
  await poll();
  await poll();
  assert.deepEqual(writes, [...restored, initial]);

  // Unload while an invocation is outstanding. A late reply cannot cause
  // a retry to the successor, even if a queued callback still runs.
  const dispatched = Promise.withResolvers<AbortSignal>();
  const reply = Promise.withResolvers<void>();
  inFlight = { dispatched: dispatched.resolve, reply: reply.promise };
  writeFileSync(source, Buffer.from([0xfd]));
  const pending = poll();
  const signal = await Promise.race([dispatched.promise, pending]);
  assert.ok(signal, "expected a pending invocation");
  scheduler.abort();
  assert.ok(signal.aborted);
  await service.stop();
  assert.deepEqual(files(), []);
  reply.resolve();
  await pending;
  inFlight = undefined;
  config = await launch("decoy");
  writeFileSync(source, Buffer.from([0xfc]));
  await poll();
  assert.deepEqual(writes, [...restored, initial, { ...initial, hex: "fd" }]);
});

test("Platform startup rejects invalid or unsafe Gateway sources without disclosing code", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "platform-invalid-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const registration = { id: "reports", manifestPath: join(dir, "manifest") };
  const source = { id: "reporter", inline: "export default function register() {}" };
  const refuse = (content: string | Buffer) => {
    writeFileSync(registration.manifestPath, content, { mode: 0o600 });
    assert.throws(() => new KubernetesManifestPlatformDriver(registration), {
      message: "Cannot load Platform manifest for reports.",
    });
  };
  const manifest = (...extensions: unknown[]) =>
    JSON.stringify({ version: 1, gateway: { extensions } });
  for (const entry of [
    { id: source.id, file: "reporter.mjs" },
    { id: source.id, sha256: "a".repeat(64) },
    { ...source, file: "reporter.mjs" },
    { ...source, id: "../reader" },
    { ...source, inline: "" },
    { ...source, inline: "  \n" },
    { ...source, inline: "// bad\u0000source" },
    { ...source, inline: "// bad\ud800source" },
    { ...source, inline: "// Bearer\tsynthetic" },
    { ...source, inline: "// Bearer\nsynthetic" },
  ]) {
    refuse(manifest(entry));
  }
  refuse(manifest(source, source));
  refuse(JSON.stringify({ ...valid, sidecars: [{ ...daemon, extensions: [source] }] }));
  const malformed = Buffer.from(manifest(source));
  malformed[malformed.indexOf("export")] = 0xff;
  refuse(malformed);
  assert.throws(() => validateManifest(JSON.parse(manifest(source))), /Invalid Platform manifest/);
});

test("private projections cannot be redirected or shared across consumers", () => {
  validateManifest(valid);
  for (const changes of [
    { gateway: { volumeMounts: [mount] } },
    { initContainers: [{ ...daemon, name: "init" }] },
    { sidecars: [{ ...daemon, volumeMounts: [{ ...mount, subPath: "id/token" }] }] },
    { sidecars: [{ ...daemon, volumeMounts: [{ ...mount, readOnly: false }] }] },
    {
      sidecars: [
        {
          ...daemon,
          readinessProbe: { exec: { command: ["ready"] }, terminationGracePeriodSeconds: 5 },
        },
      ],
    },
    { sidecars: [{ ...daemon, securityContext: { privileged: true } }] },
    { sidecars: [{ ...daemon, image: "registry.test/reader:latest" }] },
    { volumes: [{ ...identity, secret: { secretName: "other" } }] },
    {
      volumes: [
        {
          ...identity,
          projected: { sources: [...identity.projected.sources, ...identity.projected.sources] },
        },
      ],
    },
    {
      initContainers: [
        {
          name: "setup",
          image,
          command: ["setup"],
          livenessProbe: { exec: { command: ["true"] } },
        },
      ],
    },
    { gateway: { env: [{ name: "LD_PRELOAD", value: "other" }] } },
  ]) {
    assert.throws(() => validateManifest({ ...valid, ...changes }), /Invalid Platform manifest/);
  }
});

test("combined Gateway inputs and targets must fit the Installation ceiling", () => {
  const sandbox = new GatewayPlatformPolicy({
    images: [image],
    apiServerAudiences: ["cluster-api"],
    tokenAudiences: ["test-broker"],
  });
  for (const apiServerAudiences of [undefined, [], ["cluster-api", "other-api"]]) {
    assert.throws(
      () =>
        new GatewayPlatformPolicy({
          ...(apiServerAudiences && { apiServerAudiences }),
          tokenAudiences: ["cluster-api"],
        }),
      /Declare all API server audiences/,
    );
  }
  const contributions = (manifests: readonly PlatformManifest[]) =>
    manifests.map((manifest, index) => ({ registrationId: "registration-" + index, manifest }));
  const validate = (
    revision: AgentRevision,
    manifests: readonly PlatformManifest[],
    audience?: string,
  ) => sandbox.plan(revision, contributions(manifests), audience);
  const manifest = validateManifest(valid);
  validate(dedicated, [manifest]);
  validate({ ...dedicated, sandboxDriverId: "openshell", development: false }, [manifest]);
  assert.throws(
    () =>
      validate({ ...dedicated, harness: { ...dedicated.harness, mode: "embedded" } }, [manifest]),
    /exceeds Installation policy/,
  );
  assert.throws(
    () => validate(dedicated, [manifest], "test-broker"),
    /exceeds Installation policy/,
  );
  assert.throws(
    () => new GatewayPlatformPolicy({}).plan(dedicated, contributions([manifest])),
    /exceeds Installation policy/,
  );
  const data = (mountPath: string) =>
    validateManifest({
      version: 1,
      volumes: [{ name: "shared", emptyDir: { medium: "Memory", sizeLimit: "1Mi" } }],
      gateway: { volumeMounts: [{ name: "shared", mountPath, readOnly: true }] },
    });
  validate(dedicated, [data("/run/data"), data("/run/data2")]);
  assert.throws(
    () => validate(dedicated, [data("/run/data"), data("/run/data/child")]),
    /Invalid Platform manifest/,
  );
});

test("both configuration readers reject credentials in decoded nested values", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "platform-values-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const manifestPath = join(dir, "manifest");
  const startupPath = join(dir, "startup");
  const loadStartup = () =>
    startupConfiguration(
      { mode: "production", environment: { OCC_CONFIG_PATH: startupPath } },
      true,
    );
  const loadManifest = () => new KubernetesManifestPlatformDriver({ id: "reports", manifestPath });
  const write = (...args: string[]) => {
    writeFileSync(
      startupPath,
      JSON.stringify({ drivers: { compute: { configuration: { labels: args } } } }),
      { mode: 0o600 },
    );
    writeFileSync(
      manifestPath,
      JSON.stringify({ version: 1, sidecars: [{ name: "reader", image, args }] }),
      { mode: 0o600 },
    );
  };
  for (const value of [
    "Bearer\tsynthetic",
    "Bearer\nsynthetic",
    "Authorization: Basic " + Buffer.from("reader:synthetic").toString("base64"),
    syntheticCredentialUrl({
      username: "reader",
      password: "synthetic",
      host: "broker.example.test",
    }),
    "--password=synthetic",
    "--password synthetic",
    ["--password", "synthetic"],
  ]) {
    write(...(typeof value === "string" ? [value] : value));
    await assert.rejects(loadStartup(), /must not contain a plaintext credential/);
    assert.throws(loadManifest, /Cannot load Platform manifest for reports/);
  }
  for (const benign of [
    "first line\nsecond line",
    "--password-file=/run/identity/password",
    "/run/identity/token",
    "https://broker.example.test:8443/v1/token?user=reader@example.test",
  ]) {
    write(benign);
    await loadStartup();
    assert.deepEqual(loadManifest().manifest.sidecars?.[0]?.args, [benign]);
  }
});

test("Compute refuses reserved Gateway variables before replacement", () => {
  const options = createInstallationDriverConfiguration().drivers.compute.configuration;
  const driver = new KubernetesComputeDriver(options, {
    lifecycleDrivers: [
      {
        id: "custom",
        capability: "configuration",
        implementation: "custom",
        computeLifecycleHooks: {
          async beforeWorkloadStart() {
            assert.fail("Admission cannot run workload start effects.");
          },
        },
      },
    ],
  });
  const base = { ...dedicated, configuration: createHarnessConfiguration("codex", "gpt-6-astra") };
  const registration = { id: "reports", manifestPath: "/etc/reports.yaml" };
  const pin = {
    id: registration.id,
    registration,
    digest: "",
    configMaps: [],
    implementation: "kubernetes-manifest-v1",
  };
  const manifest = validateManifest({
    version: 1,
    gateway: { env: [{ name: "SERVICE_FILE", value: "/run/reports/data" }] },
  });
  const revision = { ...base, platform: [{ ...pin, manifest }] };
  // Dedicated launch hooks target the Harness, so matching names stay isolated.
  driver.validatePlatform(revision);
  const conflict = validateManifest({
    version: 1,
    gateway: { env: [{ name: "LOG_FORMAT", value: "test" }] },
  });
  assert.throws(
    () => driver.validatePlatform({ ...revision, platform: [{ ...pin, manifest: conflict }] }),
    /variable conflicts with the Gateway/,
  );
  new KubernetesComputeDriver(options).validatePlatform(revision);
  driver.validatePlatform({
    ...base,
    platform: [
      {
        ...pin,
        manifest: validateManifest({
          version: 1,
          volumes: [{ name: "data", emptyDir: { medium: "Memory", sizeLimit: "1Mi" } }],
          gateway: { volumeMounts: [{ name: "data", mountPath: "/run/reports", readOnly: true }] },
        }),
      },
    ],
  });
});

test("Platform manifests and Installation policy reject custom Pod labels", () => {
  const key = "example.org/feature";
  assert.throws(
    () => validateManifest({ ...valid, podLabels: { [key]: "enabled" } }),
    /Invalid Platform manifest/,
  );
  assert.throws(
    () => new GatewayPlatformPolicy({ podLabels: { [key]: ["enabled"] } }),
    /exceeds Installation policy/,
  );
});

test("Platform routes require the exact kind, address and approved TCP ports", () => {
  const ip = { kind: "ip", address: "192.0.2.1" };
  const dns = { kind: "dns", name: "example.test", match: "exact" };
  const policy = new GatewayPlatformPolicy({
    destinations: [
      { destination: ip, ports: [443] },
      { destination: ip, ports: [80] },
      { destination: dns, ports: [443] },
    ],
  });
  const plan = (destination: unknown, ports: number[]) =>
    policy.plan(dedicated, [
      {
        registrationId: "reports",
        manifest: validateManifest({ version: 1, destinations: [{ destination, ports }] }),
      },
    ]);
  assert.deepEqual(plan(ip, [443, 80]).egress, [
    {
      to: [{ ipBlock: { cidr: "192.0.2.1/32" } }],
      ports: [
        { protocol: "TCP", port: 80 },
        { protocol: "TCP", port: 443 },
      ],
    },
  ]);
  for (const destination of [
    dns,
    { kind: "cidr", cidr: "192.0.2.1/32" },
    { ...ip, address: "192.0.2.2" },
  ]) {
    assert.throws(() => plan(destination, [443]), /exceeds Installation policy/);
  }
  assert.throws(() => plan(ip, [443, 8080]), /exceeds Installation policy/);
});

test("Gateway channel protection takes precedence over approved Platform routes", () => {
  const options = createInstallationDriverConfiguration().drivers.compute.configuration;
  const listener = channelEgressOptions.listenerPortStart;
  const route = (address: string, port: number) => ({
    destination: { kind: "ip", address },
    ports: [port],
  });
  const internal = route("10.20.0.10", 443);
  const external = route("1.1.1.1", 443);
  const protectedPort = route("10.20.0.10", listener);
  const driver = new KubernetesComputeDriver(
    { ...options, runtime: { ...options.runtime, channelEgress: channelEgressOptions } },
    {
      channelDrivers: slackChannelDrivers,
      platformPolicy: {
        destinations: [internal, external, protectedPort],
      },
    },
  );
  const validate = (destination: ReturnType<typeof route>) => {
    const manifest = validateManifest({
      version: 1,
      destinations: [destination],
    });
    driver.validatePlatform({
      ...dedicated,
      configuration: {
        ...createHarnessConfiguration("codex", "gpt-6-astra"),
        channels: { slack: { enabled: true } },
      },
      platform: [
        {
          registration: { id: "reports", manifestPath: "/etc/reports.yaml" },
          id: "reports",
          manifest,
          configMaps: [],
          digest: "",
          implementation: "kubernetes-manifest-v1",
        },
      ],
    });
  };
  validate(internal);
  assert.throws(() => validate(external), /direct public egress/);
  assert.throws(() => validate(protectedPort), /protected channel listener/);
});

test("a withdrawal during Gateway ownership discovery prevents the Deployment write", async () => {
  const destination = { destination: { kind: "ip", address: "10.20.0.10" }, ports: [443] };
  const { driver, revision, context, clients, records } = workspaceSetupFixture(
    false,
    true,
    undefined,
    {},
    {
      platformPolicy: { destinations: [destination] },
    },
  );
  const manifest = validateManifest({ version: 1, destinations: [destination] });
  const id = "reports";
  const snapshot = {
    id,
    registration: { id, manifestPath: "/etc/reports.yaml" },
    implementation: "kubernetes-manifest-v1",
    manifest,
    digest: digest(manifest),
    configMaps: [],
  };
  // The route exists before Compute reads the current Deployment. Simulate
  // loss of authority while that Kubernetes read is in flight.
  let allowed = true;
  const read = clients.apps.readNamespacedDeployment;
  clients.apps.readNamespacedDeployment = async (input) => {
    if (
      input.name.startsWith("gateway-") &&
      records.some((r) => r.kind === "NetworkPolicy" && r.metadata.name.startsWith("platform-"))
    ) {
      allowed = false;
    }
    return read(input);
  };
  await assert.rejects(
    driver.prepareRevision(
      { ...revision, platform: [snapshot] },
      {
        ...context,
        platform: [{ registrationId: id, manifest }],
        async authorizePlatform() {
          if (!allowed) {
            throw new Error("Platform access withdrawn");
          }
        },
      },
    ),
    /Platform access withdrawn/,
  );
  assert.ok(
    !records.some((r) => r.kind === "Deployment" && r.metadata.name.startsWith("gateway-")),
  );
});
