import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { admitRepositoryNetworkPolicy } from "../../packages/contracts/src/index.ts";

import type { OpenShellNetworkPolicyRule } from "../../apps/controller/src/drivers/sandbox/openshell/driver.ts";
import { ManagedOpenShellSandbox } from "../../apps/controller/src/drivers/sandbox/openshell/managed.ts";
import { loadInstallationFile } from "../helpers/installation-file.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.mjs";
import { buildSandboxInstallation } from "./sandbox-driver-installation-fixture.ts";

const repository = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(join(repository, "apps/controller/package.json"));
const { loadYaml, dumpYaml } = require("@kubernetes/client-node");
const script = join(repository, "docs/snippets/openshell-quickstart/configure-installation.mts");
const example = loadYaml(
  await readFile(
    join(repository, "docs/snippets/openshell-quickstart/plugin-network-policy.yaml"),
    "utf8",
  ),
) as { networkPolicies: OpenShellNetworkPolicyRule[] };

function installation(artifactRules: readonly OpenShellNetworkPolicyRule[]) {
  const base = buildSandboxInstallation();
  const sandbox = base.drivers.sandbox;
  const networkPolicies: OpenShellNetworkPolicyRule[] = [
    ...sandbox.configuration.policy.networkPolicies,
    {
      name: "source-control",
      binaries: [{ path: "/usr/bin/git" }],
      endpoints: [{ host: "github.com", ports: [443], tls: "skip" }],
    },
    ...artifactRules,
  ];
  return {
    ...base,
    drivers: {
      ...base.drivers,
      sandbox: {
        ...sandbox,
        configuration: {
          ...sandbox.configuration,
          policy: { ...sandbox.configuration.policy, networkPolicies },
        },
      },
      plugin: [{ id: "codex-plugin", configuration: { catalogSource: "openai-curated" } }],
    },
  };
}

function edit(directory: string) {
  return spawnSync(process.execPath, [script], {
    cwd: repository,
    env: { ...process.env, OCC_DEVELOPMENT_STATE_DIRECTORY: directory },
    encoding: "utf8",
    timeout: 30_000,
  });
}

function renderInstallation(): unknown {
  const assets = join(repository, "docs/snippets/openshell-quickstart/kubernetes");
  // Use the documented generator rather than a hand-built configuration that can hide stale keys.
  const rendered = spawnSync(
    "jq",
    [
      "-n",
      "--arg",
      "cluster",
      "quickstart-policy",
      "--arg",
      "runtime",
      `registry.example/runtime@sha256:${"a".repeat(64)}`,
      "--arg",
      "storageClass",
      "managed-workspace",
      "--arg",
      "hostname",
      "occ-gateway-362888b35fce.envoy-gateway-system.svc.cluster.local",
      "--arg",
      "openshellIP",
      "10.43.0.40",
      "--argjson",
      "proxyCidrs",
      '["127.0.0.1/32"]',
      "-f",
      join(assets, "installation.jq"),
    ],
    { encoding: "utf8", timeout: 10_000 },
  );
  assert.ifError(rendered.error);
  assert.equal(rendered.status, 0, rendered.stderr);
  return JSON.parse(rendered.stdout);
}

test("the rendered Kubernetes quickstart Installation composes managed OpenShell", async (t) => {
  const runtime = await loadInstallationFile(t, renderInstallation());
  assert.ok(runtime?.sandboxDriver instanceof ManagedOpenShellSandbox);
});

test("the quickstart Git phase renders hook access for the managed Harness namespace", async (t) => {
  const directory = await temporaryDirectory(t, "oce-quickstart-git-");
  const installationFile = join(directory, "installation.yaml");
  const valuesFile = join(directory, "values.json");
  // The run reaches Git after quickstart setup. Use the managed Installation and
  // supply only public metadata that the Git renderer reads before any deployment.
  const settings = renderInstallation() as Record<string, unknown>;
  await Promise.all([
    writeFile(installationFile, dumpYaml(settings)),
    writeFile(valuesFile, "{}"),
    writeFile(join(directory, "gateway-kid"), "fixture-key\n"),
    writeFile(join(directory, "github-meta.json"), '{"api":["192.0.2.0/24"]}'),
    writeFile(
      join(directory, "openshell-values.json"),
      '{"gatewayConfig":{"openshell.supervisor.middleware":[]},"server":{}}',
    ),
  ]);
  const result = spawnSync(process.execPath, ["scripts/ci/k3d-quickstart/git-configure.ts"], {
    cwd: repository,
    env: {
      RUN_DIR: directory,
      INSTALLATION_FILE: installationFile,
      VALUES_FILE: valuesFile,
      TENANT_NAMESPACE: "oce-tenant",
      PLATFORM_NS: "oce-system",
      RELEASE: "openclaw-enterprise",
    },
    encoding: "utf8",
    timeout: 10_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const configured = loadYaml(await readFile(installationFile, "utf8"));
  assert.deepEqual(configured.drivers.sandbox.configuration.gateway, {});
  assert.equal(configured.repository.openShell.authority.keyId, "fixture-key");
  const values = JSON.parse(await readFile(valuesFile, "utf8"));
  const egress = JSON.parse(await readFile(join(directory, "git-egress.json"), "utf8"));
  // The hook accepts the supervisor only in the OpenShell-owned namespace, and
  // the matching egress policy does not grant the Harness process access.
  const harnessNamespace = "openshell-openshell-gateway-oce-tenant";
  const supervisor = {
    matchLabels: {
      "openshell.ai/managed-by": "openshell",
      "openshell.ai/boundary-role": "supervisor",
    },
  };
  assert.deepEqual(values.openshellGit.clients[1], {
    namespaceSelector: {
      matchLabels: {
        "kubernetes.io/metadata.name": harnessNamespace,
        "openshell.ai/gateway-id": "openshell-gateway",
        "openshell.ai/sandbox-workspace": "oce-tenant",
        "openshell.ai/managed-by": "openshell",
      },
    },
    podSelector: supervisor,
  });
  assert.equal(egress.metadata.namespace, harnessNamespace);
  assert.deepEqual(egress.spec.podSelector, supervisor);
});

test("quickstart configuration script explicitly selects the supplied artifact rule and the real Sandbox admits only that subset", async (t) => {
  const directory = await temporaryDirectory(t, "oce-quickstart-policy-");
  const file = join(directory, "installation.yaml");
  const input = installation(example.networkPolicies);
  await writeFile(file, dumpYaml(input), { mode: 0o600 });
  const result = edit(directory);
  assert.equal(result.status, 0, result.stderr);
  const output = loadYaml(await readFile(file, "utf8")) as ReturnType<typeof installation>;
  assert.equal(
    output.drivers.sandbox.configuration.policy.networkPolicies.some(
      (rule) => rule.name === "source-control",
    ),
    false,
  );
  const runtime = await loadInstallationFile(t, output);
  const driver = runtime?.sandboxDriver;
  assert.ok(driver instanceof ManagedOpenShellSandbox);
  const admitted = driver.admitProtectedCodexArtifactPolicy(1);
  assert.deepEqual(admitted.declaredRuleNames, ["codex-plugin-artifacts"]);
  assert.deepEqual(Object.keys(admitted.snapshot.defaults), ["codex-plugin-artifacts"]);
  assert.deepEqual(admitted.snapshot.additions, []);

  // PAT deployments clip Installation package access to the active plugin consumer.
  const allDefaults = driver.admitNetworkPolicy([], 1).defaults;
  const modelOnly = driver.admitNetworkPolicy([], 1, undefined, { pluginArtifactConsumer: null });
  const artifactName = "codex-plugin-artifacts";
  const { [artifactName]: artifactRule, ...otherDefaults } = allDefaults;
  assert.deepEqual(modelOnly.defaults, otherDefaults);
  const binary = example.networkPolicies[0]!.binaries[0]!.path;
  const installed = driver.admitNetworkPolicy([], 1, undefined, { pluginArtifactConsumer: binary });
  assert.ok(artifactRule && typeof artifactRule === "object" && !Array.isArray(artifactRule));
  assert.deepEqual(installed.defaults, {
    ...modelOnly.defaults,
    [artifactName]: { ...artifactRule, binaries: [{ path: binary }] },
  });
  // Repository revalidation must compare against the same scoped package policy.
  const repositories = admitRepositoryNetworkPolicy([], [])!;
  assert.deepEqual(
    driver.admitRepositoryNetworkPolicy(repositories, installed, {
      pluginArtifactConsumer: binary,
    }),
    installed.defaults,
  );

  // Applying a saved policy to the running model-only revision must keep its frozen defaults.
  assert.deepEqual(
    driver.admitNetworkPolicy([], 2, modelOnly.defaults).defaults,
    modelOnly.defaults,
  );
});

test("quickstart configuration script refuses a missing or ambiguous supplied artifact rule without changing the Installation", async (t) => {
  for (const [name, rules] of [
    ["missing", []],
    ["duplicate", [...example.networkPolicies, ...example.networkPolicies]],
  ] as const) {
    await t.test(name, async (context) => {
      const directory = await temporaryDirectory(context, "oce-quickstart-policy-refused-");
      const file = join(directory, "installation.yaml");
      const original = dumpYaml(installation(rules));
      await writeFile(file, original, { mode: 0o600 });
      const result = edit(directory);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /Load exactly one approved codex-plugin-artifacts rule/);
      assert.equal(await readFile(file, "utf8"), original);
    });
  }
});
