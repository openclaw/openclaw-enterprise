import { syntheticCredentialUrl } from "../fixtures/synthetic-credential-url.mjs";
import { workspaceSetupFixture } from "../helpers/kubernetes-workspace-setup.ts";
import { channelEgressOptions, slackChannelDrivers } from "../helpers/channel-egress.ts";
import { KubernetesComputeDriver } from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import { createInstallationDriverConfiguration } from "../helpers/installation-driver-configuration.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import { startupConfiguration } from "../../apps/controller/src/composition/startup-file.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
