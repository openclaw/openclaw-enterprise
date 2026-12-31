import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TestContext } from "node:test";

import { fullIntegrationJobs } from "../../scripts/ci/full-integration-plan.ts";
import { fullIntegrationLanes } from "../../scripts/ci/full-integration-preflight.ts";
import { previewTestTiers, automaticTestTiers } from "../../scripts/ci/preview-test-tiers.ts";
import { taggedGroups } from "../../scripts/ci/suite-selection.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";

import { array, jsonRecord, present, record, text } from "./full-integration-json-fixture.ts";
import {
  fullRequest,
  jobStateProgram,
  parseWorkflow,
  workflowCondition,
} from "./full-integration-workflow-fixture.ts";

function summaryIssues(stdout: string) {
  return array(jsonRecord(stdout).issues).map(record);
}

function checkScheduledFixtures(jobsByLane: Record<string, unknown>, mandatory: string[]) {
  const { live, explicit } = previewTestTiers();
  assert.deepEqual(explicit.all, jobsByLane);
  assert.deepEqual(explicit.release, jobsByLane);
  assert.deepEqual(explicit.labels["full-integ"], jobsByLane);
  const upgradeJob = "openshell-populated-upgrade";
  const populated = present(live.full.find((row) => row.lane === upgradeJob));
  const candidates = { ...live, full: [...explicit.qualification, populated] };
  assert.deepEqual(
    explicit.qualification.map((row) => row.lane),
    Object.values(jobsByLane).flat(),
  );
  assert.deepEqual(live.mandatory.map((row) => row.lane).sort(), [...mandatory].sort());
  // Smoke shares its image with CI but still owns its installation and publication check.
  assert.equal(live.fullCi.jobs, mandatory.length + 1);
  assert.deepEqual(
    live.fullCi.outsideGate.map((row) => row.job),
    ["first-agent-smoke"],
  );
  const smoke = present(live.fullCi.outsideGate[0]);
  assert.equal(smoke.runtime, "same-run-artifact");
  assert.deepEqual(Object.values(smoke.scenarios).sort(), [
    "agent/deploy",
    "drivers/channel/change-proxy",
    "drivers/repo/revoke-reader",
  ]);
  assert.ok(!live.full.some((row) => row.job === smoke.job));
  // A push can span multiple commits. Its previous tip need not be the
  // candidate's first parent. Keep the scheduled upgrade with its fixture.
  const upgrade = "checks-baseline-2";
  const predecessor = "tests/integration/openshell-predecessor-upgrade.test.ts";
  const scheduledUpgrade = present(live.full.find((row) => row.lane === upgrade));
  const push = present(live.mandatory.find((row) => row.lane === upgrade));
  const qualification = present(explicit.qualification.find((row) => row.lane === upgrade));
  assert.equal(scheduledUpgrade.upgradeFrom, "HEAD^1");
  assert.equal(push.upgradeFrom, "push.before");
  assert.deepEqual(push.files, qualification.files);
  assert.deepEqual(push.parallelStartOrder, qualification.parallelStartOrder);
  assert.ok(push.files.includes(predecessor) && push.files.length > 1);
  // The schedule cannot omit a sibling that lost its Mandatory owner.
  const missing = live.mandatory.map((row) =>
    row === push ? { ...row, files: [predecessor] } : row,
  );
  assert.throws(
    () => automaticTestTiers({ ...candidates, mandatory: missing }),
    /complete baseline/,
  );
  const covered = new Set([...mandatory.filter((name) => name !== upgrade), "dev-up-k3d"]);
  assert.deepEqual(
    live.full,
    candidates.full
      .filter((row) => !covered.has(row.lane))
      .map((row) =>
        row === qualification
          ? { ...row, files: [predecessor], parallelStartOrder: [predecessor] }
          : row,
      ),
  );
  assert.deepEqual(
    live.quality.filter((row) => row.lane === "dev-up-k3d").flatMap((row) => row.files),
    present(explicit.qualification.find((row) => row.lane === "dev-up-k3d")).files,
  );
  // A shared Full installation still serves both presets. Isolated Advisory
  // installations for Vault and Podman cannot substitute for these jobs.
  const fullMatrix = present(live.full.find((row) => row.lane === "qa-matrix"));
  for (const installation of ["compose", "kubernetes"]) {
    const presets = present(fullMatrix.installations?.[installation]);
    assert.deepEqual(Object.keys(presets), ["OpenClaw", "Codex"]);
    for (const names of Object.values(presets)) {
      assert.equal(names.filter((name) => name === "console-secrets").length, 1);
    }
  }
  const isolated = live.quality.filter((row) => row.lane === "qa-matrix");
  assert.equal(isolated.length, 6);
  assert.ok(isolated.some((row) => row.configuration === "integration-qa-pr/Vault"));
  assert.ok(isolated.some((row) => row.configuration === "integration-qa-pr/Podman/OpenShell"));

  // A local source build cannot cover the scheduled test of the same file
  // with the shared runtime. Fail closed if an expected match disappears.
  const image = present(live.mandatory.find((row) => row.lane === "images-runtime-startup"));
  const sourceBuild = live.mandatory.map((row) =>
    row === image ? { ...row, runtime: "source" } : row,
  );
  assert.throws(
    () => automaticTestTiers({ ...candidates, mandatory: sourceBuild }),
    /Missing automatic coverage: images-runtime-startup/,
  );

  // The same installation files on Docker and Podman are distinct runs.
  // A copy on the same engine must not silently split a shared fixture.
  const podman = present(live.quality.find((row) => row.lane === "dev-up-podman"));
  const docker = { ...podman, lane: "additional-install", engine: "docker" };
  const withJob = (job: typeof podman) =>
    automaticTestTiers({ ...candidates, full: [...candidates.full, job] });
  assert.ok(withJob(docker).full.includes(docker));
  assert.throws(() => withJob(podman), /Unexpected overlap: dev-up-podman/);
  assert.throws(
    () => withJob({ ...podman, files: [...podman.files, "extra.test.ts"] }),
    /Split fixture: dev-up-podman/,
  );
}

export async function fullIntegrationMatrixCase(t: TestContext): Promise<void> {
  const directory = await temporaryDirectory(t, "full-integration-matrix-");
  const workflow = await readFile(
    new URL("../../.github/workflows/ci.yml", import.meta.url),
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
  const plan = async (event: string) => {
    const freshOutput = join(directory, event);
    const fresh = spawnSync("bash", ["-e", "-c", text(freshStep.run)], {
      encoding: "utf8",
      env: {
        ...process.env,
        GITHUB_EVENT_NAME: event,
        GITHUB_OUTPUT: freshOutput,
        RUNNER_TEMP: directory,
        GITHUB_SHA: "HEAD",
        TEST_SOURCE: "HEAD",
        SELECTED_LANE: "all",
      },
    });
    assert.equal(fresh.status, 0, fresh.stderr);
    return Object.fromEntries(
      (await readFile(freshOutput, "utf8"))
        .trim()
        .split("\n")
        .map((line) => {
          const separator = line.indexOf("=");
          return [line.slice(0, separator), line.slice(separator + 1)];
        }),
    );
  };
  const outputs = await plan("workflow_dispatch");
  const scheduled = await plan("schedule");
  const selected = Object.values(jsonRecord(text(scheduled.jobs))).flat();
  assert.deepEqual(JSON.parse(text(scheduled.scheduled_lanes)), selected);
  assert.equal(outputs.scheduled_lanes, undefined);
  assert.deepEqual(
    selected,
    previewTestTiers()
      .live.full.filter((row) => row.lane !== "openshell-populated-upgrade")
      .map((row) => row.lane),
  );
  const shared = new Set(["checks-baseline-2", "k3d-observability-demo"]);
  const scheduledRows = array(allRows).filter((row) => shared.has(text(record(row).lane)));
  assert.deepEqual(JSON.parse(text(scheduled.matrix)), scheduledRows);
  assert.equal(scheduledRows.length, 2);
  const freshMatrix = text(outputs.matrix);
  assert.equal(outputs.qa_request, "full-integ");
  const jobsByLane = jsonRecord(text(outputs.jobs));
  const suites = jsonRecord(await readFile("scripts/ci/test-suites.json", "utf8"));
  const group = taggedGroups(suites).full;
  checkScheduledFixtures(jobsByLane, taggedGroups(suites).ci);
  const partitions = [
    "openshell-policy",
    "openshell-installers",
    "openshell-private-model-codex",
    "openshell-private-model-openclaw",
  ];
  assert.deepEqual(
    Object.values(jobsByLane).flat().sort(),
    group.flatMap((lane) => (lane === "openshell" ? partitions : [lane])).sort(),
  );
  for (const lane of fullIntegrationLanes) {
    if (lane !== "all") {
      assert.deepEqual(fullIntegrationJobs(suites, allRows, lane), {
        [lane]: lane === "openshell" ? partitions : [lane],
      });
    }
  }
  // Releases from the period with both groups and tags preserve the source's
  // order even if its tag entries were recorded in a different order.
  const historical = {
    ...suites,
    groups: { full: group },
    runTags: Object.fromEntries(Object.entries(record(suites.runTags)).reverse()),
  };
  assert.deepEqual(fullIntegrationJobs(historical, allRows, "all"), jobsByLane);
  assert.throws(
    () => fullIntegrationJobs({ ...historical, groups: { full: group.slice(1) } }, allRows, "all"),
    /full-integ/,
  );
  // A missing tag must not silently drop a job from either plan.
  for (const lane of [
    "logging-collector",
    "k3d-observability-demo",
    "runtime-image-fixture",
    "images-packaging",
    "openshell-private-model",
    "skipper-prepared-git-installed",
  ]) {
    const runTags = { ...record(suites.runTags), [lane]: [] };
    assert.throws(() => fullIntegrationJobs({ ...suites, runTags }, allRows, "all"), /full-integ/);
  }
  const extra = present(
    Object.entries(record(suites.runTags)).find(([, tags]) => !array(tags).length),
  )[0];
  const runTags = { ...record(suites.runTags), [extra]: ["full-integ"] };
  for (const request of ["all", "openshell"]) {
    assert.throws(
      () => fullIntegrationJobs({ ...suites, runTags }, allRows, request),
      /full-integ/,
    );
  }
  assert.throws(
    () => fullIntegrationJobs({ ...suites, runTags: undefined }, allRows, "all"),
    /Missing Full Integration run tags/,
  );
  assert.throws(
    () => fullIntegrationJobs(suites, [...array(allRows), array(allRows)[0]], "all"),
    /Duplicate full matrix lane/,
  );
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
  assert.ok(
    present(present(execution.jobs["docker-model"]).needs).includes("full-runtime-artifact"),
  );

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
        preflight: {
          result: "success",
          outputs: {
            ...(event === "schedule" ? scheduled : outputs),
            run_all: "true",
            selected_lane: "all",
          },
        },
      },
      github: fullRequest(event),
      inputs: { request: "full-integ", lane: event === "schedule" ? "" : "all", source_sha: "" },
      success: () => true,
      steps: {
        "aggregate-full": { outcome: "success", outputs: { full_coverage_exercised: "true" } },
      },
    };
    const runs = (id: string) =>
      workflowCondition(
        present(present(aggregateJob.steps).find((step) => step.id === id)).if,
        context,
      );
    assert.equal(runs("aggregate-scheduled"), event === "schedule");
    assert.equal(runs("aggregate-full"), event !== "schedule");
    // Even a stale or forged output cannot turn a reduced schedule into release proof.
    assert.equal(runs("qualified"), event !== "schedule");
    assert.deepEqual(
      workflowCondition(record(record(matrixJob.strategy).matrix).include, context),
      event === "schedule" ? scheduledRows : allRows,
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
          preflight: { result: "success", outputs },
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
  // The shared workflow uses distinct job IDs. The aggregate and historical
  // manifests still identify results by their original logical names.
  for (const name of ["runtime-artifact", "runtime-image-fixture", "openshell"]) {
    assert.ok(jobs.includes(`full-${name}`));
    assert.ok(!jobs.includes(name));
    assert.equal(record(needs[name]).result, "success", name);
  }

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
          GITHUB_EVENT_NAME: "workflow_dispatch",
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
