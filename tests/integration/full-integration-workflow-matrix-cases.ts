import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TestContext } from "node:test";

import { temporaryDirectory } from "../helpers/temporary-directory.ts";

import { array, jsonRecord, present, record, text } from "./full-integration-json-fixture.ts";
import {
  jobStateProgram,
  openShellOutputs,
  parseWorkflow,
  workflowCondition,
} from "./full-integration-workflow-fixture.ts";

function summaryIssues(stdout: string) {
  return array(jsonRecord(stdout).issues).map(record);
}

export async function fullIntegrationMatrixCase(t: TestContext): Promise<void> {
  const directory = await temporaryDirectory(t, "full-integration-matrix-");
  const workflow = await readFile(
    new URL("../../.github/workflows/full-integration-execution.yml", import.meta.url),
    "utf8",
  );
  const execution = parseWorkflow(workflow);
  const allRows: unknown = JSON.parse(
    await readFile("scripts/ci/full-integration-lanes.json", "utf8"),
  );
  const freshStep = present(present(execution.jobs.preflight).steps).find(
    (step) => step.id === "fresh-plan",
  );
  assert.ok(freshStep, "preflight must publish the selected source matrix");
  const freshOutput = join(directory, "fresh-output");
  const fresh = spawnSync("bash", ["-e", "-c", text(freshStep.run)], {
    encoding: "utf8",
    env: {
      ...process.env,
      GITHUB_OUTPUT: freshOutput,
      RUNNER_TEMP: directory,
      TEST_SOURCE: "HEAD",
    },
  });
  assert.equal(fresh.status, 0, fresh.stderr);
  const freshMatrix = (await readFile(freshOutput, "utf8")).trim().slice("matrix=".length);
  assert.deepEqual(JSON.parse(freshMatrix), allRows);
  assert.equal(
    workflowCondition(record(present(execution.jobs.preflight).outputs).matrix, {
      steps: { "fresh-plan": { outputs: { matrix: freshMatrix } } },
    }),
    freshMatrix,
  );
  const matrixJob = present(execution.jobs["pr-safe-same-sha"]);
  const freshRows = array(allRows).map(record);
  const runnerFor = (lane: string) =>
    workflowCondition(matrixJob["runs-on"], {
      matrix: present(freshRows.find((row) => row.lane === lane)),
      startsWith: (value: string, prefix: string) => value.startsWith(prefix),
    });
  assert.equal(runnerFor("keycloak-oidc"), "blacksmith-4vcpu-ubuntu-2404");
  assert.equal(runnerFor("postgres-auth"), "blacksmith-4vcpu-ubuntu-2404");
  assert.equal(runnerFor("checks-browser"), "blacksmith-8vcpu-ubuntu-2404");
  assert.equal(runnerFor("postgres"), "ubuntu-24.04");

  // The model job reads the artifact output directly. It must wait for the producer.
  assert.ok(present(present(execution.jobs["docker-model"]).needs).includes("runtime-artifact"));

  const aggregateJob = present(execution.jobs["full-aggregate"]);
  assert.deepEqual(
    present(aggregateJob.steps)
      .filter((step) => step.uses === "./.github/actions/download-results")
      .map((step) => record(step.with).pattern),
    ["full-results-*"],
  );
  for (const event of ["schedule", "workflow_dispatch"]) {
    const context = {
      needs: {
        preflight: { result: "success", outputs: { matrix: freshMatrix, run_all: "true" } },
      },
      github: {
        repository: "openclaw/openclaw-enterprise",
        ref: "refs/heads/main",
        ref_type: "branch",
        run_attempt: "1",
        event_name: event,
      },
      fromJSON: JSON.parse,
    };
    assert.deepEqual(
      workflowCondition(record(record(matrixJob.strategy).matrix).include, context),
      allRows,
    );
    assert.equal(workflowCondition(matrixJob.if, context), true);
    assert.equal(workflowCondition(matrixJob.if, { ...context, cancelled: () => true }), false);
  }
  const script = jobStateProgram(workflow);
  const jobs = array(aggregateJob.needs).map(text);
  const execute = async (result: string) => {
    const aggregated = spawnSync(process.execPath, ["--input-type=commonjs"], {
      input: script,
      encoding: "utf8",
      env: {
        RUNNER_TEMP: directory,
        SELECTED_LANE: "all",
        NEEDS_JSON: JSON.stringify({
          ...Object.fromEntries(jobs.map((name) => [name, { result: "success" }])),
          preflight: { result: "success", outputs: openShellOutputs },
          "pr-safe-same-sha": { result },
        }),
      },
    });
    assert.equal(aggregated.status, 0, aggregated.stderr);
    return jsonRecord(await readFile(join(directory, "needs.json"), "utf8"));
  };
  const needs = await execute("failure");
  const matrixState = record(needs["pr-safe-same-sha"]);
  assert.equal(matrixState.result, "failure");
  assert.deepEqual(
    array(matrixState.lanes).map(text).sort(),
    freshRows.map((row) => text(row.lane)).sort(),
  );
  assert.ok(array(record(needs["image-lanes-same-sha"]).lanes).includes("images-packaging"));

  // Use the shipped runner and aggregator to check matrix failure even when
  // the individual receipts pass. These two small cases only exercise CI tooling.
  const sha = "a".repeat(40);
  const lanes = ["checks-baseline-1", "checks-browser"];
  await mkdir(join(directory, "tests/integration"), { recursive: true });
  await writeFile(
    join(directory, "manifest.json"),
    JSON.stringify({
      version: 1,
      lanes: Object.fromEntries(
        lanes.map((lane) => [
          lane,
          {
            files: [{ path: `tests/integration/${lane}.test.mjs`, expectedTests: [lane] }],
          },
        ]),
      ),
      groups: { full: lanes },
    }),
  );
  const runner = (args: string[]) =>
    spawnSync(
      process.execPath,
      ["scripts/ci/run-tests.ts", ...args, "--root", directory, "--manifest", "manifest.json"],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          GITHUB_SHA: sha,
          GIT_CEILING_DIRECTORIES: directory,
          // This two-lane manifest has no OpenShell suite to split.
          OCC_CI_SUITE_VIEW: "default",
        },
      },
    );
  for (const lane of lanes) {
    await writeFile(
      join(directory, `tests/integration/${lane}.test.mjs`),
      `import test from "node:test"; test(${JSON.stringify(lane)}, () => {});\n`,
    );
    const result = runner([
      "run",
      lane,
      "--state",
      `state/${lane}.json`,
      "--results",
      `results/${lane}.json`,
    ]);
    assert.equal(result.status, 0, result.stderr);
  }
  const aggregate = () =>
    runner(["aggregate", "full", "--results-dir", "results", "--needs", "needs.json"]);
  const failed = aggregate();
  assert.equal(failed.status, 1, failed.stderr);
  const summary = jsonRecord(failed.stdout);
  assert.deepEqual(
    array(summary.issues)
      .map(record)
      .map(({ code, need }) => ({ code, need })),
    [{ code: "need-not-success", need: "pr-safe-same-sha" }],
  );
  assert.ok(array(summary.lanes).every((lane) => record(lane).status === "passed"));
  await execute("success");
  assert.equal(aggregate().status, 0);
  // A successful job cannot replace a missing or stale receipt.
  const receipt = join(directory, "results/checks-baseline-1.json");
  const original = await readFile(receipt, "utf8");
  await writeFile(receipt, JSON.stringify({ ...jsonRecord(original), sourceSha: "0".repeat(40) }));
  assert.ok(
    summaryIssues(aggregate().stdout).some((issue) => issue.code === "source-sha-mismatch"),
  );
  await rm(receipt);
  assert.ok(
    summaryIssues(aggregate().stdout).some((issue) => issue.code === "missing-lane-output"),
  );
}
