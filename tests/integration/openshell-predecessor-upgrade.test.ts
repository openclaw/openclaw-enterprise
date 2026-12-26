import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, glob, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import type { createRecoveryFixture } from "../helpers/production-upgrade-recovery-fixture.ts";
import type { createRecoveryTools } from "../helpers/production-upgrade-recovery-tools.ts";

import { temporaryDirectory } from "../helpers/temporary-directory.ts";
import {
  loadPredecessorInstallation,
  MissingClusterExclusions,
  readOpenShellInstallation,
} from "../helpers/openshell-predecessor-installation.ts";

const execute = promisify(execFile);

test("a predecessor OpenShell Installation can upgrade through the production commands", async (t) => {
  const candidate = (await execute("git", ["rev-parse", "--show-toplevel"])).stdout.trim();
  const base =
    process.env.OCC_TEST_OPENSHELL_PREDECESSOR_SHA ??
    (await execute("git", ["rev-parse", "--verify", "HEAD^1"])).stdout.trim();
  assert.match(base, /^[0-9a-f]{40}$/, "expected a full predecessor commit SHA");
  const directory = await temporaryDirectory(t, "openshell-predecessor-");
  const incumbent = join(directory, "incumbent");
  await mkdir(incumbent);
  const archive = join(directory, "incumbent.tar");
  // Use each controller's own dependency graph even when the PR changes the lockfile.
  await execute("git", ["archive", "--output", archive, base], { cwd: candidate });
  await execute("tar", ["-xf", archive, "-C", incumbent]);
  await execute("pnpm", ["install", "--prod", "--frozen-lockfile", "--ignore-scripts"], {
    cwd: incumbent,
  });
  const cli = join(directory, "occ");
  await execute("go", ["build", "-trimpath", "-o", cli, "./cmd/occ"], { cwd: candidate });
  assert.ok(
    !process.env.OCC_TEST_PRODUCTION_IMAGE && !process.env.OCC_UPGRADE_SCRIPT,
    "this source comparison must use the candidate controller and upgrade helper",
  );
  const helpers = join(candidate, "tests/helpers");
  const { createRecoveryTools: prepare }: { createRecoveryTools: typeof createRecoveryTools } =
    await import(pathToFileURL(join(helpers, "production-upgrade-recovery-tools.ts")).href);
  const {
    createRecoveryFixture: createFixture,
  }: { createRecoveryFixture: typeof createRecoveryFixture } = await import(
    pathToFileURL(join(helpers, "production-upgrade-recovery-fixture.ts")).href
  );
  const tools = await prepare(candidate);
  assert.ok(tools.realHelm, "the real Helm binary is required");
  t.diagnostic(`Base ${base}, candidate ${tools.sourceRevision}`);
  const baseline = await readOpenShellInstallation(incumbent);
  const compute = baseline.drivers.compute.configuration;

  // Only the test transport and synthetic token paths depend on the fixture.
  const token = join(directory, "token");
  await writeFile(token, "fixture-only", { mode: 0o600 });
  baseline.backend[0].configuration.auth.path = token;
  const f = await createFixture(tools)(t, {
    controllerOnly: true,
    chart: {
      // This Installation selects direct Gateway clients instead of a routed Gateway.
      values: (values) => ({
        ...values,
        agentNativeAdmin: {
          ...(values.agentNativeAdmin as Record<string, unknown>),
          enabled: false,
        },
        gatewayRouting: { ...values.gatewayRouting, enabled: false },
      }),
      installation(example) {
        Object.assign(compute, {
          authentication: example.drivers.compute.configuration.authentication,
        });
        return baseline;
      },
    },
  });
  const baselineFile = join(f.directory, "installation.json");
  await loadPredecessorInstallation(incumbent, baselineFile);
  t.diagnostic("The predecessor accepted its production OpenShell Installation");

  const options: string[] = [];
  try {
    await loadPredecessorInstallation(candidate, baselineFile);
  } catch (error) {
    // Rehearse the documented operator edit only for its missing field. The real
    // plan, image guard, and both roles below must still accept the edited file.
    if (
      Object.hasOwn(compute.network, "excludedCidrs") ||
      !(error instanceof MissingClusterExclusions)
    ) {
      throw error;
    }
    const edited = structuredClone(baseline);
    edited.drivers.compute.configuration.network.excludedCidrs = [
      "10.42.0.0/16",
      "10.43.0.0/16",
      "192.0.2.10/32",
    ];
    const editedFile = join(directory, "candidate-installation.yaml");
    await writeFile(editedFile, JSON.stringify(edited), { mode: 0o600 });
    options.push("--candidate-installation", editedFile);
    t.diagnostic("The candidate requires the documented cluster exclusion addition");
  }

  // The actual CLI reads a local kubeconfig during offline plan. The native
  // preflight below uses the fixture's independent Kubernetes command transport.
  await copyFile(baselineFile, join(directory, "installation.yaml"));
  await copyFile(join(f.directory, "values.json"), join(directory, "values.yaml"));
  const kubeconfig = join(directory, "kubeconfig");
  await writeFile(
    kubeconfig,
    JSON.stringify({
      apiVersion: "v1",
      kind: "Config",
      clusters: [{ name: "local", cluster: { server: "https://127.0.0.1:9" } }],
      contexts: [{ name: "selected", context: { cluster: "local", user: "operator" } }],
      users: [{ name: "operator", user: {} }],
      "current-context": "selected",
    }),
    { mode: 0o600 },
  );
  const profile = join(directory, "profile.json");
  await writeFile(
    profile,
    JSON.stringify({
      kubeconfig,
      context: "selected",
      namespace: "system",
      release: "oce",
      installationDirectory: directory,
      sourceRevision: tools.sourceRevision,
      images: { controller: "registry.example.invalid/controller@sha256:" + "e".repeat(64) },
    }),
    { mode: 0o600 },
  );

  // Both operator entry points compare the candidate with the installed file.
  // Report both outcomes when the same transition fails independently.
  const results = await Promise.allSettled([
    execute(
      cli,
      [
        "installation",
        "upgrade",
        "plan",
        "--profile",
        profile,
        ...(options.length ? ["--", ...options] : []),
      ],
      { cwd: candidate },
    ),
    f.run("--preflight-only", ...options),
  ]);
  const failures = results.flatMap((result) =>
    result.status === "rejected" ? [String(result.reason)] : [],
  );
  if (failures.length) {
    for await (const file of glob("helm-attempts/*/render-error.log", { cwd: f.evidence })) {
      t.diagnostic(await f.readEvidence(file));
    }
  }
  assert.equal(failures.length, 0, failures.join("\n"));
  for (const role of ["api", "worker"]) {
    assert.match(await f.readEvidence(`preflight-${role}.log`), /^installation-startup-ready$/m);
  }
  assert.deepEqual(
    await readFile(baselineFile),
    await readFile(join(directory, "installation.yaml")),
  );
  t.diagnostic(
    "OCC plan and native preflight passed, with startup receipts for both API and Worker",
  );
});
