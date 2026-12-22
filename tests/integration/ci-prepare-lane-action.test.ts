import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { fixture } from "../helpers/ci-prepare-fixture.ts";
import {
  optionalField,
  readLaneAction,
  readWorkflow,
  workflowCondition,
} from "./full-integration-workflow-fixture.ts";

const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));

function runShell(command: string, env: NodeJS.ProcessEnv) {
  return spawnSync("bash", ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", command], {
    cwd: repositoryRoot,
    env: { ...process.env, ...env },
    encoding: "utf8",
  });
}

test("dashboard evidence rejects missing views even when diagnostics exist", async (t) => {
  const root = await fixture(t);
  const directory = join(root, "observability-demo");
  await mkdir(directory);
  const check = (await readLaneAction()).find((step) => step.id === "verify-demo-dashboard");
  assert.ok(typeof check?.run === "string");
  const command = check.run;
  const verify = () => runShell(command, { RUNNER_TEMP: root });
  // The upload glob can match a failure capture without the filtered view.
  const image = Buffer.from("89504e470d0a1a0a", "hex");
  for (const view of ["all-events", "details", "failure"]) {
    await writeFile(join(directory, `logs-${view}.png`), image);
  }
  const missing = verify();
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /logs-worker-filter.png/);
  const filter = join(directory, "logs-worker-filter.png");
  await writeFile(filter, "not a PNG");
  assert.equal(verify().status, 1);
  await writeFile(filter, image);
  assert.equal(verify().status, 0);
});

test("pnpm setup rejects affected declared and resolved managers", async (t) => {
  const root = await fixture(t);
  const manifest = join(root, "package.json");
  const output = join(root, "outputs");
  const calls = join(root, "corepack-calls");
  await writeFile(manifest, JSON.stringify({ packageManager: "pnpm@12.9.0" }));
  const steps = await readLaneAction("setup-pnpm-store-cache");
  const setup = steps.find((step) => step.name === "Setup pnpm from packageManager");
  const record = steps.find((step) => step.id === "pnpm-version");
  assert.ok(typeof setup?.run === "string");
  assert.ok(typeof record?.run === "string");
  const env = {
    GITHUB_ACTION_PATH: join(repositoryRoot, ".github/actions/setup-pnpm-store-cache"),
    PACKAGE_MANAGER_FILE: manifest,
    PROJECT_DIR: root,
    GITHUB_OUTPUT: output,
    GITHUB_ENV: join(root, "env"),
    GITHUB_PATH: join(root, "path"),
    COREPACK_CALLS: calls,
  };
  const declared = runShell(`corepack() { echo called >> "$COREPACK_CALLS"; }\n${setup.run}`, env);
  assert.equal(declared.status, 1, declared.stderr);
  assert.match(declared.stderr, /CVE-2026-145650/);
  await assert.rejects(stat(calls), { code: "ENOENT" });
  for (const [version, status] of [
    ["12.9.0", 1],
    ["11.15.1", 0],
  ] as const) {
    await writeFile(output, "");
    const resolved = runShell(`pnpm() { printf '%s\\n' '${version}'; }\n${record.run}`, env);
    assert.equal(resolved.status, status, resolved.stderr);
    assert.equal(await readFile(output, "utf8"), status === 0 ? `pnpm-version=${version}\n` : "");
  }
});

test("focused CI selection fails before tool setup or lane preparation", async (t) => {
  const steps = await readLaneAction();
  const setupNode = steps.findIndex((step) => step.id === "setup-node");
  const index = steps.findIndex((step) => step.id === "validate-selection");
  const resolve = steps.findIndex((step) => step.id === "qa-matrix-job");
  assert.ok(setupNode >= 0 && setupNode < resolve && resolve < index);
  const step = steps[resolve];
  assert.ok(typeof step?.run === "string");
  const command = step.run;
  const root = await fixture(t);
  const event = join(root, "event.json");
  const output = join(root, "selected");
  const paths = "credentials/manage-source";
  await writeFile(event, JSON.stringify({ inputs: { lane: "advisory", paths } }));
  const matrix = await readWorkflow("ci");
  const demo = await readWorkflow("observability-demo");

  // Use each job's own request. A valid manifest entry from a different
  // caller must fail before it can allocate another installation.
  async function checkJob(
    expected: string,
    job: string,
    selection: NodeJS.ProcessEnv,
    rejected: NodeJS.ProcessEnv[],
  ) {
    const workflow = expected === "observability-demo" ? demo : matrix;
    const caller = workflow.jobs[job]?.steps?.find(
      (item) => item.uses === "./.github/actions/run-ci-lane",
    );
    const input = optionalField(caller?.with, "qa-request");
    const request =
      expected === "full-integ"
        ? workflowCondition(input, {
            needs: { preflight: { outputs: { qa_request: "full-integ" } } },
          })
        : input;
    assert.equal(request, expected, job);
    const env = {
      GITHUB_JOB: job,
      GITHUB_OUTPUT: output,
      CI_QA_REQUEST: request,
      CI_SELECTED_TEST_FILE: "",
      CI_ADVISORY_PATHS: "",
      CI_QA_INDEX: "0",
      CI_SHARED_RUNTIME: "false",
      ...selection,
    };
    await writeFile(output, "");
    const accepted = runShell(command, env);
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.equal(
      await readFile(output, "utf8"),
      `lane=${selection.CI_SELECTED_LANE}\nfile=${env.CI_SELECTED_TEST_FILE}\n`,
    );
    await writeFile(output, "");
    for (const change of rejected) {
      const result = runShell(command, { ...env, ...change });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /QA Matrix job does not match.*Compare the lane/);
      assert.doesNotMatch(result.stderr, /private error text/);
      assert.equal(await readFile(output, "utf8"), "");
    }
  }

  // A test-only PR selects a subset. A mandatory sibling is still ineligible
  // if it was omitted or another row owns this job's installation.
  const impact = {
    mode: "tests",
    lanes: JSON.stringify(["postgres", "checks-baseline-2", "images-packaging"]),
    matrix: JSON.stringify([{ lane: "checks-baseline-2" }, { lane: "postgres" }]),
    "image-matrix": JSON.stringify([{ lane: "images-packaging" }]),
    fixture: "false",
  };
  const ci = (changes = {}) => JSON.stringify({ ...impact, ...changes });
  await checkJob(
    "ci",
    "pr-safe",
    { CI_SELECTED_LANE: "postgres", CI_QA_INDEX: "1", CI_QA_IMPACT: ci() },
    [
      { CI_SELECTED_LANE: "dev-up-k3d" },
      { CI_SELECTED_LANE: "postgres-auth" },
      { CI_SELECTED_LANE: "images-packaging" },
      { CI_SELECTED_TEST_FILE: "private error text" },
      { CI_QA_INDEX: "0" },
      { CI_QA_IMPACT: ci({ mode: "docs" }) },
      { CI_QA_IMPACT: ci({ mode: "full" }) },
      { CI_QA_IMPACT: ci({ "image-matrix": "[]" }) },
      { CI_QA_IMPACT: ci({ "image-matrix": JSON.stringify([{ lane: "postgres" }]) }) },
    ],
  );
  await checkJob(
    "ci",
    "image-lanes",
    { CI_SELECTED_LANE: "images-packaging", CI_QA_IMPACT: ci() },
    [
      { CI_SELECTED_LANE: "images-runtime-startup" },
      { CI_QA_IMPACT: ci({ matrix: impact["image-matrix"], "image-matrix": impact.matrix }) },
    ],
  );
  await checkJob(
    "ci",
    "runtime-image-fixture",
    {
      CI_SELECTED_LANE: "runtime-image-fixture",
      CI_QA_IMPACT: ci({
        lanes: JSON.stringify([
          "runtime-image-fixture",
          "postgres",
          "checks-baseline-2",
          "images-packaging",
        ]),
        fixture: "true",
      }),
    },
    [{ CI_QA_IMPACT: ci() }, { CI_QA_IMPACT: ci({ fixture: "true" }) }],
  );
  await checkJob("observability-demo", "demo", { CI_SELECTED_LANE: "k3d-observability-demo" }, [
    { CI_SELECTED_LANE: "k3d-observability" },
    { CI_SELECTED_TEST_FILE: "tests/integration/observability-demo-chart.test.ts" },
  ]);

  // Use the event that supplied these inputs even when the test runs on a schedule.
  const manualDispatch = { GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF: "refs/heads/main" };
  // Logging shares the full matrix but owns a separate focused job. Neither
  // request may start the other job or take the End2End installation.
  const all = join(root, "all.json");
  await writeFile(all, JSON.stringify({ inputs: { lane: "all" } }));
  const dispatch = join(root, "dispatch.json");
  await writeFile(dispatch, JSON.stringify({ inputs: { lane: "logging-collector" } }));
  // The schedule owns its upgrade selection. A focused file, even the
  // predecessor itself, must never change setup or produce a partial result.
  await checkJob(
    "full-integ",
    "pr-safe-same-sha",
    {
      GITHUB_EVENT_NAME: "schedule",
      CI_SELECTED_LANE: "checks-baseline-2",
      GITHUB_EVENT_PATH: all,
    },
    [
      { CI_SELECTED_TEST_FILE: "tests/integration/openshell-predecessor-upgrade.test.ts" },
      { CI_SELECTED_LANE: "checks-baseline-1" },
      { GITHUB_EVENT_PATH: dispatch },
      { GITHUB_JOB: "pr-safe" },
    ],
  );
  await checkJob(
    "full-integ",
    "pr-safe-same-sha",
    { ...manualDispatch, CI_SELECTED_LANE: "logging-collector", GITHUB_EVENT_PATH: all },
    [
      { GITHUB_EVENT_PATH: dispatch },
      {
        CI_SELECTED_LANE: "skipper-prepared-git-installed",
        GITHUB_JOB: "skipper-prepared-git-installed",
      },
    ],
  );
  await checkJob(
    "full-integ",
    "logging-collector",
    { ...manualDispatch, CI_SELECTED_LANE: "logging-collector", GITHUB_EVENT_PATH: dispatch },
    [{ GITHUB_EVENT_PATH: all }, { CI_SELECTED_LANE: "postgres" }],
  );

  // Ordinary CI and Advisory have jobs with the same lane names. Their
  // unprefixed IDs must never claim Full Integration installations.
  for (const [job, lane] of [
    ["openshell", "openshell-policy"],
    ["runtime-image-fixture", "runtime-image-fixture"],
  ] as const) {
    await checkJob(
      "full-integ",
      "full-" + job,
      { ...manualDispatch, CI_SELECTED_LANE: lane, GITHUB_EVENT_PATH: all },
      [{ GITHUB_JOB: job }],
    );
  }

  // Both Codex cells cover this scenario. A sibling's position or runtime
  // cannot own the selected Compose cell's resources or results.
  await checkJob(
    "advisory",
    "qa",
    {
      ...manualDispatch,
      GITHUB_EVENT_PATH: event,
      CI_ADVISORY_PATHS: paths,
      CI_SELECTED_LANE: "qa-matrix",
      CI_SELECTED_TEST_FILE: "tests/integration/qa-matrix-real.test.mjs",
      OCC_TEST_QA_INSTALLATION: "compose",
      OCC_TEST_QA_PRESET: "Codex",
      OCC_TEST_QA_SCENARIOS: "console-secrets",
      OCC_TEST_QA_CONTAINER_ENGINE: "",
    },
    [{ CI_QA_INDEX: "1" }, { CI_SHARED_RUNTIME: "true" }, { OCC_TEST_QA_SCENARIOS: "http-chat" }],
  );
  // A broken event is different from a valid request sent to the wrong job.
  // Parser diagnostics can contain the event payload.
  await writeFile(event, "private error text");
  const unreadable = runShell(command, { CI_QA_REQUEST: "advisory", GITHUB_EVENT_PATH: event });
  assert.equal(unreadable.status, 1);
  assert.match(unreadable.stderr, /Cannot read QA Matrix inputs.*Check the event JSON/);
  assert.doesNotMatch(unreadable.stderr, /private error text/);

  const validation = steps[index];
  assert.ok(validation);
  assert.equal(validation.if, "inputs.test-file != ''");
  assert.notEqual(validation["continue-on-error"], true);
  assert.ok(typeof validation.run === "string");
  assert.ok(index < steps.findIndex((step) => step.id === "image-mode"));
  for (const name of [
    "Set up CI tools",
    "Build Go CLI for development installation proof",
    "Prepare lane",
  ]) {
    assert.ok(
      index < steps.findIndex((step) => step.name === name),
      `Validate selection before ${name}`,
    );
  }
  // Use a manifest member, a file owned by another lane, and a noncanonical path.
  for (const [file, status] of [
    ["tests/integration/local-first-agent-openshell-real.test.mjs", 0],
    ["tests/integration/ci-runner-process-ownership.test.ts", 1],
    ["tests/integration/../integration/local-first-agent-openshell-real.test.mjs", 1],
  ] as const) {
    const result = runShell(validation.run, {
      CI_SELECTED_LANE: "openshell",
      CI_SELECTED_TEST_FILE: file,
      OCC_CI_SUITE_VIEW: "default",
    });
    assert.equal(result.status, status, result.stderr);
    if (status !== 0) {
      assert.match(result.stderr, /invalid-file-selection/);
    }
  }
});

test("installer cache selection covers whole lanes and preserves focused image selection", async (t) => {
  const steps = await readLaneAction();
  const index = steps.findIndex((step) => step.id === "image-mode");
  const select = steps[index];
  assert.ok(typeof select?.run === "string");
  assert.ok(index < steps.findIndex((step) => step.id === "pnpm-store"));
  const root = await fixture(t);
  const compose = "tests/integration/local-first-agent-openshell-real.test.mjs";
  const withdrawal = "tests/integration/openshell-withdrawal-real.test.ts";
  const cases = [
    ["dev-up-k3d", "", "true", "false"],
    ["qa-matrix", "", "true", "false"],
    ["openshell", "", "true", "false"],
    ["qa-matrix", "tests/integration/qa-matrix-real.test.mjs", "true", "false"],
    ["dev-up-k3d", "tests/integration/dev-up-k3d-keycloak-real.test.ts", "true", "false"],
    ["openshell", "tests/integration/dev-up-openshell-k3d-real.test.mjs", "true", "false"],
    ["openshell", compose, "false", "true"],
    ["openshell", withdrawal, "false", "false"],
    ["openshell-policy", "", "true", "false", "full-integration"],
    ["openshell-installers", "", "true", "false", "full-integration"],
    ["openshell-policy", withdrawal, "false", "false", "full-integration"],
  ] as const;

  for (const [index, [lane, file, sourceBuild, firstAgent, view = "default"]] of cases.entries()) {
    const output = join(root, `image mode ${index}`);
    // Confusing these paths can leave an installer source build without a primed builder.
    const result = runShell(select.run, {
      CI_SELECTED_LANE: lane,
      CI_SELECTED_TEST_FILE: file,
      OCC_CI_SUITE_VIEW: view,
      GITHUB_OUTPUT: output,
    });
    assert.equal(result.status, 0, result.stderr);
    const skipBrowser = lane === "openshell-policy" || file === compose || file === withdrawal;
    assert.equal(
      await readFile(output, "utf8"),
      `source-build=${sourceBuild}\nfirst-agent=${firstAgent}\nskip-browser=${skipBrowser}\n`,
    );
    const context = {
      inputs: { lane, "test-file": file, "suite-view": view },
      steps: { "image-mode": { outputs: { "skip-browser": String(skipBrowser) } } },
      startsWith: (value: string, prefix: string) => value.startsWith(prefix),
    };
    for (const id of ["install-browser", "install-browser-certificates"]) {
      const condition = steps.find((step) => step.id === id)?.if;
      assert.equal(workflowCondition(condition, context), !skipBrowser, id);
    }
  }

  // Refuse unknown lanes and lanes outside the requested view before publishing outputs.
  for (const [lane, view, error, file = ""] of [
    ["__proto__", "default", /does not belong to the action suite view/],
    ["dev-up-k3d", "full-integration", /does not belong to the action suite view/],
    ["openshell", "invalid", /Unknown CI test suite view/],
    ["openshell-policy", "full-integration", /exactly match/, compose],
  ] as const) {
    const output = join(root, "invalid selection output");
    const result = runShell(select.run, {
      CI_SELECTED_LANE: lane,
      CI_SELECTED_TEST_FILE: file,
      OCC_CI_SUITE_VIEW: view,
      GITHUB_OUTPUT: output,
    });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, error);
    await assert.rejects(stat(output), { code: "ENOENT" });
  }
});
