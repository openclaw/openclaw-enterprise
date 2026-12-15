import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import {
  admitRepositoryNetworkPolicy,
  type SandboxNetworkPolicyRule,
} from "../../packages/contracts/src/index.ts";

import type { OpenShellSandboxDriverOptions } from "../../apps/controller/src/drivers/sandbox/openshell/driver.ts";
import {
  openShellWorkspaceChartSkip,
  quickstartExcludedCidrs,
  renderOpenShellQuickstartInstallation,
} from "../fixtures/openshell-workspace-chart.ts";
import { loadInstallationFile } from "../helpers/installation-file.ts";
import { createOpenShellTokenServiceInstallationConfiguration } from "../helpers/openshell-kubernetes-real.mjs";
import { temporaryDirectory } from "../helpers/temporary-directory.mjs";
import { profileChartRouting } from "./profile-renderer-fixture.ts";

const repository = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(join(repository, "apps/controller/package.json"));
const { loadYaml, dumpYaml } = require("@kubernetes/client-node");
const script = join(repository, "docs/snippets/openshell-quickstart/configure-installation.mts");
const example = loadYaml(
  await readFile(
    join(repository, "docs/snippets/openshell-quickstart/plugin-network-policy.yaml"),
    "utf8",
  ),
) as { networkPolicies: SandboxNetworkPolicyRule[] };

type OpenShellInstallationFixture = ReturnType<
  typeof createOpenShellTokenServiceInstallationConfiguration
> & {
  backend: readonly unknown[];
  drivers: {
    credential_proxy: { id: string; implementation: "openshell" };
    sandbox: {
      id: string;
      configuration: OpenShellSandboxDriverOptions;
    };
  };
};

function installation(artifactRules: readonly SandboxNetworkPolicyRule[]) {
  const image = "registry.example/runtime@sha256:" + "a".repeat(64);
  const base = createOpenShellTokenServiceInstallationConfiguration({
    authentication: { mode: "inCluster" },
    excludedCidrs: quickstartExcludedCidrs,
    platformNamespace: "oce-system",
    gatewayImage: image,
    codexImage: image,
    cluster: "quickstart-policy",
  }) as OpenShellInstallationFixture;
  const sandbox = base.drivers.sandbox;
  const repo = "repository-credentials";
  return {
    ...base,
    backend: [
      ...base.backend,
      { id: "github-primary", type: "github", configuration: {}, drivers: { repo } },
    ],
    repository: { id: repo, configuration: { sessionDurationSeconds: 600 } },
    drivers: {
      ...base.drivers,
      sandbox: {
        ...sandbox,
        configuration: {
          ...sandbox.configuration,
          policy: { ...sandbox.configuration.policy, networkPolicies: artifactRules },
        },
      },
      plugin: [{ id: "codex-plugin", configuration: { catalogSource: "hosted" } }],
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

async function quickstartSandbox(
  t: TestContext,
  configuration: unknown,
  environment: Record<string, string> = {},
) {
  // Let startup select the repository policy and the Sandbox that will enforce it.
  const runtime = await loadInstallationFile(t, configuration, { environment });
  assert.ok(runtime?.repositoryAdmission?.live);
  assert.ok(runtime.nativeCredentialDelivery?.kind === "openshell");
  const driver = runtime.nativeCredentialDelivery.sandbox;
  const scope = { pluginArtifactConsumer: null };
  const modelOnly = driver.admitNetworkPolicy([], 1, undefined, scope);
  const repositories = admitRepositoryNetworkPolicy([], [])!;
  assert.deepEqual(
    driver.admitRepositoryNetworkPolicy(repositories, modelOnly, scope),
    modelOnly.defaults,
  );
  return { driver, modelOnly };
}

test(
  "the Kubernetes quickstart combines public Git reads with Console repository policy",
  {
    skip: openShellWorkspaceChartSkip,
  },
  async (t) => {
    // Helm supplies the Gateway routing settings separately from installation.yaml.
    const { modelOnly } = await quickstartSandbox(t, renderOpenShellQuickstartInstallation(), {
      OCC_CHART_GATEWAY_ROUTING: profileChartRouting,
    });
    // Public reads must leave the package rule intact and add no private grants.
    const artifacts = example.networkPolicies[0]!;
    assert.deepEqual(Object.keys(modelOnly.defaults).sort(), [
      "codex-plugin-artifacts",
      "oce-public-git-reads",
    ]);
    assert.deepEqual(modelOnly.defaults["codex-plugin-artifacts"], {
      ...artifacts,
      endpoints: artifacts.endpoints.map(({ host }) => ({
        host,
        ports: [443],
        protocol: "rest",
        enforcement: "NETWORK_ENFORCEMENT_MODE_ENFORCE",
        access: "NETWORK_ACCESS_PRESET_READ_ONLY",
      })),
    });
    assert.deepEqual(modelOnly.additions, []);
  },
);

test("quickstart retains the native Codex artifact network rule without permitting uninspected Git", async (t) => {
  const directory = await temporaryDirectory(t, "oce-quickstart-policy-");
  const file = join(directory, "installation.yaml");
  const input = installation(example.networkPolicies);
  await writeFile(file, dumpYaml(input), { mode: 0o600 });
  const result = edit(directory);
  assert.equal(result.status, 0, result.stderr);
  const output = loadYaml(await readFile(file, "utf8")) as ReturnType<typeof installation>;
  assert.deepEqual(output.drivers.credential_proxy, {
    id: input.drivers.sandbox.id,
    implementation: "openshell",
  });
  assert.deepEqual(output.backend, input.backend);
  assert.deepEqual(output.repository, input.repository);
  const { driver, modelOnly } = await quickstartSandbox(t, output);
  const admitted = driver.admitNetworkPolicy([], 1);
  assert.ok(Object.hasOwn(admitted.defaults, "codex-plugin-artifacts"));
  assert.deepEqual(Object.keys(modelOnly.defaults), ["oce-public-git-reads"]);
  assert.deepEqual(admitted.additions, []);

  // Agents without plugin package access drop the Installation's package rules; the others
  // keep them for every declared Codex executable.
  const artifactName = "codex-plugin-artifacts";
  const { [artifactName]: artifactRule, ...otherDefaults } = admitted.defaults;
  assert.deepEqual(modelOnly.defaults, otherDefaults);
  assert.ok(artifactRule && typeof artifactRule === "object" && !Array.isArray(artifactRule));
  assert.deepEqual(
    (artifactRule as { binaries: unknown }).binaries,
    example.networkPolicies[0]!.binaries,
  );

  // Applying a saved policy to the running model-only revision must keep its frozen defaults.
  assert.deepEqual(
    driver.admitNetworkPolicy([], 2, modelOnly.defaults).defaults,
    modelOnly.defaults,
  );
});

test("quickstart preserves the operator's Git opt-out and repository settings", async (t) => {
  const directory = await temporaryDirectory(t, "oce-quickstart-repository-");
  const file = join(directory, "installation.yaml");
  const input = { ...installation(example.networkPolicies), sandboxNetworkPolicyDefaults: [] };
  input.repository.configuration.sessionDurationSeconds = 900;
  await writeFile(file, dumpYaml(input), { mode: 0o600 });
  const result = edit(directory);
  assert.equal(result.status, 0, result.stderr);
  const output = loadYaml(await readFile(file, "utf8")) as ReturnType<typeof installation>;
  assert.deepEqual(output.repository, input.repository);
  const { modelOnly } = await quickstartSandbox(t, output);
  assert.deepEqual(Object.keys(modelOnly.defaults), []);
});

test("quickstart refuses an earlier Installation without rewriting its Git policy", async (t) => {
  const directory = await temporaryDirectory(t, "oce-quickstart-legacy-");
  const file = join(directory, "installation.yaml");
  const input = installation(example.networkPolicies);
  const policy = input.drivers.sandbox.configuration.policy;
  policy.networkPolicies = [
    ...example.networkPolicies,
    {
      name: "source-control",
      binaries: [{ path: "/usr/bin/git" }],
      endpoints: [{ host: "github.com", ports: [443], tls: "skip" }],
    },
  ];
  for (const [name, mutated] of [
    [
      "without GitHub Backend",
      { ...input, backend: input.backend.slice(0, 1), repository: undefined },
    ],
    [
      "without GitHub drivers",
      {
        ...input,
        backend: [
          ...input.backend.slice(0, 1),
          { id: "github-primary", type: "github", configuration: {} },
        ],
      },
    ],
    ["without repository Driver", { ...input, repository: undefined }],
  ] as const) {
    await t.test(name, async () => {
      const original = dumpYaml(mutated);
      await writeFile(file, original, { mode: 0o600 });
      const result = edit(directory);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /fresh OpenShell Installation/);
      assert.equal(await readFile(file, "utf8"), original);
    });
  }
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
