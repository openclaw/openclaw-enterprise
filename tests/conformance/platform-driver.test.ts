import { KubernetesComputeDriver } from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import { createInstallationDriverConfiguration } from "../helpers/installation-driver-configuration.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import { startupConfiguration } from "../../apps/controller/src/composition/startup-file.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AgentRevision } from "../../packages/contracts/src/index.ts";
import {
  KubernetesManifestPlatformDriver,
  validateManifest,
} from "../../apps/controller/src/drivers/platform/manifest.ts";
import { KubernetesPlatformSandbox } from "../../apps/controller/src/drivers/platform/sandbox.ts";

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
    { harness: { volumeMounts: [mount] } },
    { initContainers: [{ ...daemon, name: "init" }] },
    { sidecars: [{ ...daemon, volumeMounts: [{ ...mount, subPath: "id/token" }] }] },
    { sidecars: [{ ...daemon, volumeMounts: [{ ...mount, readOnly: false }] }] },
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
    { harness: { env: [{ name: "LD_PRELOAD", value: "other" }] } },
  ]) {
    assert.throws(() => validateManifest({ ...valid, ...changes }), /Invalid Platform manifest/);
  }
});

test("combined Harness inputs and targets must fit the Installation ceiling", () => {
  const sandbox = new KubernetesPlatformSandbox({
    images: [image],
    apiServerAudiences: ["cluster-api"],
    tokenAudiences: ["test-broker"],
  });
  for (const apiServerAudiences of [undefined, [], ["cluster-api", "other-api"]]) {
    assert.throws(
      () =>
        new KubernetesPlatformSandbox({
          ...(apiServerAudiences && { apiServerAudiences }),
          tokenAudiences: ["cluster-api"],
        }),
      /Declare all API server audiences/,
    );
  }
  const manifest = validateManifest(valid);
  sandbox.validate(dedicated, [manifest]);
  assert.throws(
    () => sandbox.validate({ ...dedicated, sandboxDriverId: "external" }, [manifest]),
    /exceeds Installation policy/,
  );
  assert.throws(
    () =>
      sandbox.validate({ ...dedicated, harness: { ...dedicated.harness, mode: "embedded" } }, [
        manifest,
      ]),
    /exceeds Installation policy/,
  );
  assert.throws(
    () => sandbox.validate(dedicated, [manifest], "test-broker"),
    /exceeds Installation policy/,
  );
  assert.throws(
    () => new KubernetesPlatformSandbox({}).validate(dedicated, [manifest]),
    /exceeds Installation policy/,
  );
  const data = (mountPath: string) =>
    validateManifest({
      version: 1,
      volumes: [{ name: "shared", emptyDir: { medium: "Memory", sizeLimit: "1Mi" } }],
      harness: { volumeMounts: [{ name: "shared", mountPath, readOnly: true }] },
    });
  sandbox.validate(dedicated, [data("/run/data"), data("/run/data2")]);
  assert.throws(
    () => sandbox.validate(dedicated, [data("/run/data"), data("/run/data/child")]),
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
  const write = (value: string) => {
    writeFileSync(
      startupPath,
      JSON.stringify({ drivers: { compute: { configuration: { labels: [value] } } } }),
      { mode: 0o600 },
    );
    writeFileSync(
      manifestPath,
      JSON.stringify({ version: 1, sidecars: [{ name: "reader", image, args: [value] }] }),
      { mode: 0o600 },
    );
  };
  for (const space of ["\t", "\n"]) {
    write("Bearer" + space + "synthetic");
    await assert.rejects(loadStartup(), /must not contain a plaintext credential/);
    assert.throws(loadManifest, /Cannot load Platform manifest for reports/);
  }
  const benign = "first line\nsecond line";
  write(benign);
  await loadStartup();
  assert.deepEqual(loadManifest().manifest.sidecars?.[0]?.args, [benign]);
});

test("Compute refuses unknown hook variable collisions before invoking the hook", () => {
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
    harness: { env: [{ name: "SERVICE_FILE", value: "/run/reports/data" }] },
  });
  const revision = { ...base, platform: [{ ...pin, manifest }] };
  assert.throws(() => driver.validatePlatform(revision), /workload start hook/);
  new KubernetesComputeDriver(options).validatePlatform(revision);
  driver.validatePlatform({
    ...base,
    platform: [
      {
        ...pin,
        manifest: validateManifest({
          version: 1,
          volumes: [{ name: "data", emptyDir: { medium: "Memory", sizeLimit: "1Mi" } }],
          harness: { volumeMounts: [{ name: "data", mountPath: "/run/reports", readOnly: true }] },
        }),
      },
    ],
  });
});
