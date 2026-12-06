import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { admitProducer, validateResults } from "../../scripts/ci/full-integration-reuse.ts";
import { projectSkipperRunnerReceipt } from "../../scripts/ci/skipper-release.ts";
import { loadTestSuites } from "../../scripts/ci/test-suites.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";

import { array, jsonRecord, present, record, text } from "./full-integration-json-fixture.ts";
import { readSuiteLane, reuseFixture } from "./full-integration-reuse-fixture.ts";
import {
  readLaneAction,
  readWorkflow,
  workflowCondition,
} from "./full-integration-workflow-fixture.ts";

function files(lane: Record<string, unknown>) {
  return array(lane.files).map((raw) => {
    const file = record(raw);
    const path = text(file.path);
    const expectedTests =
      file.expectedTests === undefined ? [] : array(file.expectedTests).map(text);
    return { raw: file, path, expectedTests };
  });
}

function mutableReceipt(source: string) {
  const value = jsonRecord(source);
  const first = record(array(value.files)[0]);
  return { value, first };
}

test("full coverage receipts require real case evidence and retain approved same-SHA CI reuse", async (t) => {
  const { get, run, sha, rows } = await reuseFixture();
  const lane = "logging-collector";
  assert.ok(rows.some((row) => row.lane === lane));
  const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));
  const suites = loadTestSuites(join(repositoryRoot, "scripts/ci/test-suites.json"));
  const reusedFiles = files(readSuiteLane(suites, lane));
  const full = loadTestSuites(
    join(repositoryRoot, "scripts/ci/test-suites.json"),
    "full-integration",
  );
  const installers = readSuiteLane(full, "openshell-installers");
  const installerPaths = files(installers).map(({ path }) => path);
  assert.deepEqual(installers.requiredEnv, ["OPENAI_API_KEY", "OCC_TEST_OPENAI_MODEL"]);
  for (const { raw: file } of files(installers)) {
    assert.ok(!array(file.requiredEnv ?? []).includes("CODEX_ACCESS_TOKEN"));
  }
  for (const { raw: file, path } of files(readSuiteLane(full, "openshell-policy"))) {
    assert.equal(
      array(file.requiredEnv ?? []).includes("CODEX_ACCESS_TOKEN"),
      ![
        "tests/integration/openshell-refresh-real.test.ts",
        "tests/integration/openshell-withdrawal-real.test.ts",
        "tests/integration/openshell-optional-plugin-withdrawal-real.test.ts",
        "tests/integration/openshell-gateway-tool-policy-real.test.ts",
      ].includes(path),
    );
  }
  const skipperLane = "skipper-prepared-git-installed";
  const skipperFiles = files(readSuiteLane(full, skipperLane));
  const fixtureRoot = await temporaryDirectory(t, "full-coverage-receipts-");
  const policyPath = "tests/integration/coverage-policy.test.mjs";
  const runner = join(repositoryRoot, "scripts/ci/run-tests.ts");
  const json = (path: string, value: object) => writeFile(path, JSON.stringify(value));
  const generate = async (path: string, names: string[], body: string, suite = "") => {
    const target = join(fixtureRoot, path);
    await mkdir(dirname(target), { recursive: true });
    const tests = names.length ? [...new Set(names)] : ["sentinel"];
    await writeFile(
      target,
      [
        'import assert from "node:assert/strict"; import test from "node:test";',
        ...tests.map((name) => `test(${JSON.stringify(name)}, async (t) => { ${body} });`),
        suite,
      ].join("\n"),
    );
  };
  const invoke = (command: string, target: string, args: string[], env: NodeJS.ProcessEnv = {}) => {
    const result = spawnSync(
      process.execPath,
      [runner, command, target, "--root", fixtureRoot, "--manifest", "manifest.json", ...args],
      {
        cwd: repositoryRoot,
        encoding: "utf8",
        timeout: 20_000,
        env: {
          ...process.env,
          GITHUB_SHA: sha,
          GITHUB_WORKFLOW: "Release OCE",
          OCC_CI_SUITE_VIEW: "full-integration",
          GITHUB_REF: "refs/heads/main",
          GITHUB_RUN_ATTEMPT: "1",
          GIT_CEILING_DIRECTORIES: dirname(fixtureRoot),
          CI_RUNNER_DEADLINE_MS: "",
          ...env,
        },
      },
    );
    assert.equal(result.error, undefined);
    return result;
  };
  const clean = (target: string, directory = "results") =>
    spawnSync(
      process.execPath,
      [
        join(repositoryRoot, "scripts/ci/cleanup.ts"),
        "--state",
        join(fixtureRoot, "state", `${target}.json`),
        "--results",
        join(fixtureRoot, directory, `${target}.json`),
      ],
      { cwd: repositoryRoot, encoding: "utf8", timeout: 10_000 },
    );
  const produce = (target: string, directory = "results", env: NodeJS.ProcessEnv = {}) => {
    const result = invoke(
      "run",
      target,
      ["--state", `state/${target}.json`, "--results", `${directory}/${target}.json`],
      env,
    );
    const cleanup = clean(target, directory);
    assert.equal(cleanup.status, 0, cleanup.stderr);
    return result;
  };
  await json(join(fixtureRoot, "manifest.json"), {
    version: 1,
    lanes: {
      [lane]: { files: reusedFiles.map(({ raw }) => raw) },
      [skipperLane]: { files: skipperFiles.map(({ raw }) => raw) },
      openshell: {
        files: [policyPath, ...installerPaths].map((path) => ({
          path,
          expectedTests: ["sentinel"],
        })),
      },
    },
    groups: { full: [lane, "openshell", skipperLane] },
  });
  for (const { path, expectedTests = [] } of reusedFiles) {
    await generate(path, expectedTests, "assert.equal(1, 1);");
  }
  for (const path of installerPaths) {
    await generate(path, ["sentinel"], "assert.equal(1, 1);");
  }
  // Exercise the installed lane's publication projection with a real runner result.
  // This local fixture proves accounting and cleanup, not an installed Skipper journey.
  await mkdir(join(fixtureRoot, "scripts/ci"), { recursive: true });
  const ownedFile = join(fixtureRoot, "owned-prepare-file");
  await writeFile(
    join(fixtureRoot, "scripts/ci/prepare.ts"),
    [
      'import { writeFile, rm } from "node:fs/promises";',
      'const ownedFile = new URL("../../owned-prepare-file", import.meta.url);',
      "export async function prepareFile({ lane }) {",
      '  if (lane.name !== "skipper-prepared-git-installed") return {};',
      '  await writeFile(ownedFile, "owned");',
      "  return { cleanup: () => rm(ownedFile) };",
      "}",
    ].join("\n"),
  );
  for (const { path, expectedTests } of skipperFiles) {
    await generate(path, expectedTests, "assert.equal(1, 1);");
  }
  const skipperRun = produce(skipperLane);
  assert.equal(skipperRun.status, 0, skipperRun.stderr);
  await assert.rejects(readFile(ownedFile), { code: "ENOENT" });
  const skipperPath = join(fixtureRoot, "results", `${skipperLane}.json`);
  const privateSkipper = jsonRecord(await readFile(skipperPath, "utf8"));
  const privateFile = record(array(privateSkipper.files)[0]);
  // Unknown diagnostic fields must never widen the published allowlist.
  privateSkipper.diagnostic = "private-output-canary";
  privateFile.diagnostic = "private-output-canary";
  record(array(privateFile.tests)[0]).diagnostic = "private-output-canary";
  const publicSkipper = { ...projectSkipperRunnerReceipt(privateSkipper), lane: skipperLane };
  assert.doesNotMatch(JSON.stringify(publicSkipper), /private-output-canary/);
  await json(skipperPath, publicSkipper);
  assert.equal(clean(skipperLane).status, 0);
  assert.equal(clean("unstarted-lane").status, 0);
  await assert.rejects(readFile(join(fixtureRoot, "results/unstarted-lane.json")), {
    code: "ENOENT",
  });
  const installer = produce("openshell-installers");
  assert.equal(installer.status, 0, installer.stderr);
  const ordinary = produce(lane, "download", {
    GITHUB_WORKFLOW: "CI",
    OCC_CI_SUITE_VIEW: "default",
  });
  assert.equal(ordinary.status, 0, ordinary.stderr);
  const producer = await admitProducer(get, run, sha, 456, rows);
  assert.ok(producer);
  assert.deepEqual(await validateResults({ directory: fixtureRoot, producer, sha, get }), [lane]);
  const reusedReceipt = await readFile(join(fixtureRoot, "accepted", `${lane}.json`), "utf8");
  const reusedPath = join(fixtureRoot, "results", `${lane}.json`);
  await writeFile(reusedPath, reusedReceipt);
  const policyReceipt = join(fixtureRoot, "results/openshell-policy.json");
  const needsPath = join(fixtureRoot, "needs.json");
  const execution = await readWorkflow("full-integration-execution");
  const aggregate = present(execution.jobs["full-aggregate"]);
  const qualified = present(aggregate.steps?.find((step) => step.id === "qualified"));
  let serial = 0;
  const verify = async (
    expectedExit: number,
    expectedMarker: boolean,
    env: NodeJS.ProcessEnv = {},
  ) => {
    serial += 1;
    const marker = join(fixtureRoot, `marker-${serial}`);
    const output = join(fixtureRoot, `output-${serial}`);
    const result = invoke(
      "aggregate",
      "full",
      ["--results-dir", "results", "--needs", needsPath, "--full-coverage-marker", marker],
      { GITHUB_OUTPUT: output, ...env },
    );
    assert.equal(result.status, expectedExit, result.stderr || result.stdout);
    if (expectedMarker) {
      assert.equal(jsonRecord(result.stdout).fullCoverageExercised, true);
      assert.equal(await readFile(marker, "utf8"), "1\n");
      assert.equal(await readFile(output, "utf8"), "full_coverage_exercised=true\n");
    } else {
      assert.equal(jsonRecord(result.stdout).fullCoverageExercised, undefined);
      await assert.rejects(readFile(marker), { code: "ENOENT" });
    }
    // A coverage marker also records a fully exercised failing suite. Only a
    // passing full aggregate can supply the release workflow with evidence.
    const outputs = expectedMarker ? { full_coverage_exercised: "true" } : {};
    const eligible = workflowCondition(qualified.if, {
      success: () => result.status === 0,
      needs: { preflight: { outputs: { selected_lane: "all" } } },
      steps: {
        "aggregate-full": { outcome: result.status === 0 ? "success" : "failure", outputs },
      },
    });
    assert.equal(eligible, expectedExit === 0 && expectedMarker);
    if (eligible) {
      const qualificationOutput = join(fixtureRoot, `qualified-${serial}`);
      const emitted = spawnSync("/bin/sh", ["-ec", text(qualified.run)], {
        env: {
          GITHUB_OUTPUT: qualificationOutput,
          GITHUB_SHA: "0".repeat(40),
          TEST_SOURCE: sha,
          GITHUB_RUN_ID: "456",
          GITHUB_RUN_ATTEMPT: "1",
        },
        encoding: "utf8",
      });
      assert.equal(emitted.status, 0, emitted.stderr);
      assert.equal(await readFile(qualificationOutput, "utf8"), `full_suite=all:${sha}:456:1\n`);
    }
  };
  const needs = {
    preflight: { result: "success" },
    [lane]: { result: "success" },
    [skipperLane]: { result: "success" },
    openshell: { result: "success", lanes: ["openshell-policy", "openshell-installers"] },
  };
  await json(needsPath, needs);
  await generate(policyPath, ["sentinel"], "assert.equal(1, 1);");
  assert.equal(produce("openshell-policy").status, 0);
  await verify(0, true);
  await verify(0, true, { GITHUB_WORKFLOW: "Full Integration" });
  // Installed Skipper always requires file cleanup; ordinary no-callback files
  // can legitimately retain null, so enforce the owning Skipper contract here.
  const installedReceipt = await readFile(skipperPath, "utf8");
  const { value: nullCleanup, first: nullCleanupFile } = mutableReceipt(installedReceipt);
  nullCleanupFile.cleanup = null;
  await json(skipperPath, nullCleanup);
  await verify(0, false);
  const { value: extraCounts, first: extraCountsFile } = mutableReceipt(installedReceipt);
  record(extraCountsFile.counts).cancelled = 1;
  assert.equal(present(projectSkipperRunnerReceipt(extraCounts).files[0]).exercised, undefined);
  await json(skipperPath, extraCounts);
  await verify(0, false);
  await writeFile(skipperPath, installedReceipt);
  // A later artifact-copy failure leaves case execution and completed cleanup
  // intact, even though the owning job and required aggregate remain failed.
  for (const owner of [skipperLane, "openshell"] as const) {
    needs[owner].result = "failure";
    await json(needsPath, needs);
    await verify(1, true);
    needs[owner].result = "success";
  }
  needs.preflight.result = "failure";
  await json(needsPath, needs);
  await verify(1, false);
  needs.preflight.result = "success";
  await json(needsPath, { ...needs, unowned: { result: "failure" } });
  await verify(1, false);
  await json(needsPath, needs);
  const passingPolicy = await readFile(policyReceipt, "utf8");
  for (const damage of [
    (value: Record<string, unknown>) => {
      delete record(array(value.files)[0]).cleanup;
    },
    (value: Record<string, unknown>) => {
      array(value.issues).push({
        code: "expected-test-not-passed",
        status: "failed",
        file: policyPath,
        name: "sentinel",
      });
    },
  ]) {
    const damaged = jsonRecord(passingPolicy);
    damage(damaged);
    await json(policyReceipt, damaged);
    await verify(0, false);
  }
  await writeFile(policyReceipt, passingPolicy);
  // Incomplete or focused evidence remains publishable, but never proves full coverage.
  for (const damage of [
    (value: Record<string, unknown>) => {
      delete value.scope;
    },
    (value: Record<string, unknown>) => {
      value.scope = "focused";
    },
    (value: Record<string, unknown>) => {
      delete record(array(value.files)[0]).exercised;
    },
    (value: Record<string, unknown>) => {
      delete record(array(value.files)[0]).signal;
    },
    (value: Record<string, unknown>) => {
      record(array(value.files)[0]).signal = "SIGTERM";
    },
    (value: Record<string, unknown>) => {
      delete record(array(value.files)[0]).issues;
    },
    (value: Record<string, unknown>) => {
      record(array(value.files)[0]).issues = [{ message: "private-output-canary" }];
    },
    (value: Record<string, unknown>) => {
      delete record(array(value.files)[0]).nodeExitCode;
    },
    (value: Record<string, unknown>) => {
      record(array(value.files)[0]).nodeExitCode = 1;
    },
    (value: Record<string, unknown>) => {
      record(array(value.files)[0]).fileFailure = { message: "private-output-canary" };
    },
    (value: Record<string, unknown>) => {
      delete record(array(value.files)[0]).counts;
    },
    (value: Record<string, unknown>) => {
      record(record(array(value.files)[0]).counts).total = 2;
    },
    (value: Record<string, unknown>) => {
      record(array(value.files)[0]).status = "failed";
    },
  ]) {
    const damaged = structuredClone(privateSkipper);
    damage(damaged);
    const projected = projectSkipperRunnerReceipt(damaged);
    assert.doesNotMatch(JSON.stringify(projected), /private-output-canary/);
    await json(skipperPath, { ...projected, lane: skipperLane });
    assert.equal(clean(skipperLane).status, 0);
    await verify(projected.scope === "focused" ? 1 : 0, false);
  }
  await json(skipperPath, publicSkipper);
  assert.equal(clean(skipperLane).status, 0);
  // Malformed outcomes and diagnostic-bearing values are rejected at the private boundary.
  for (const damage of [
    (value: Record<string, unknown>) => {
      delete value.issues;
    },
    (value: Record<string, unknown>) => {
      value.issues = [{ message: "private-output-canary" }];
    },
    (value: Record<string, unknown>) => {
      record(record(array(value.files)[0]).cleanup).status = "failed";
    },
    (value: Record<string, unknown>) => {
      record(array(record(array(value.files)[0]).tests)[0]).durationMs = {
        diagnostic: "private-output-canary",
      };
    },
    (value: Record<string, unknown>) => {
      record(array(record(array(value.files)[0]).tests)[0]).durationMs = -1;
    },
    (value: Record<string, unknown>) => {
      record(array(record(array(value.files)[0]).tests)[0]).durationMs = Infinity;
    },
  ]) {
    const damaged = structuredClone(privateSkipper);
    damage(damaged);
    assert.throws(() => projectSkipperRunnerReceipt(damaged), { code: "ERR_ASSERTION" });
  }
  const noDuration = structuredClone(privateSkipper);
  delete record(array(record(array(noDuration.files)[0]).tests)[0]).durationMs;
  assert.equal(
    present(present(projectSkipperRunnerReceipt(noDuration).files[0]).tests[0]).durationMs,
    undefined,
  );
  const legacy = jsonRecord(reusedReceipt);
  for (const file of array(legacy.files)) {
    delete record(file).exercised;
  }
  await json(reusedPath, legacy);
  await verify(0, false);
  await writeFile(reusedPath, reusedReceipt);

  needs.openshell.result = "failure";
  await json(needsPath, needs);
  await generate(
    policyPath,
    ["sentinel"],
    'await Promise.reject(new Error("synthetic setup")); assert.equal(1, 1);',
  );
  assert.equal(produce("openshell-policy").status, 1);
  await verify(1, false);

  await generate(policyPath, ["sentinel"], 'assert.fail("synthetic assertion");');
  assert.equal(produce("openshell-policy").status, 1);
  await verify(1, true);
  // Final cleanup is independent of successful file cleanup. Its refusal must
  // withhold coverage even when an assertion already makes the owning job red.
  for (const target of ["openshell-policy", "openshell-installers"]) {
    const resultPath = join(fixtureRoot, "results", `${target}.json`);
    const original = await readFile(resultPath, "utf8");
    const statePath = join(fixtureRoot, "state", `${target}.json`);
    const state = {
      version: 1,
      repositoryRoot: repositoryRoot.replace(/\/$/, ""),
      prefix: "openclaw-ci-coverage",
      resources: [
        {
          id: "retained-cluster",
          kind: "k3d-cluster",
          name: "openclaw-ci-coverage-cluster",
          owner: "openclaw-ci-different-owner",
        },
      ],
    };
    await json(statePath, state);
    const refused = clean(target);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /Refusing to clean resource owned by another prefix/);
    assert.deepEqual(jsonRecord(await readFile(resultPath, "utf8")).cleanup, { status: "failed" });
    await verify(1, false);
    // Losing the resource ledger cannot turn a known cleanup refusal into proof
    // of removal. A retry needs actual restored state to reconcile that failure.
    await rm(statePath);
    const missingState = clean(target);
    assert.equal(missingState.status, 1);
    assert.match(missingState.stderr, /Cannot verify failed cleanup without resource state/);
    assert.deepEqual(jsonRecord(await readFile(resultPath, "utf8")).cleanup, { status: "failed" });
    await verify(1, false);
    // No cluster was created. Reconcile the synthetic ownership record, then
    // require the real cleanup command to remove its empty state and requalify.
    await json(statePath, { ...state, resources: [] });
    assert.equal(clean(target).status, 0);
    await assert.rejects(readFile(statePath), { code: "ENOENT" });
    await verify(1, true);
    for (const cleanup of [undefined, null, { status: "failed" }, { status: "unknown" }]) {
      await json(resultPath, { ...jsonRecord(original), cleanup });
      await verify(1, false);
    }
    await writeFile(resultPath, original);
  }
  await verify(1, false, { GITHUB_RUN_ATTEMPT: "2" });
  const genuine = await readFile(policyReceipt, "utf8");
  for (const damage of [
    (value: Record<string, unknown>) => {
      value.issues = [];
    },
    (value: Record<string, unknown>) => {
      record(array(value.files)[0]).issues = [];
    },
    (value: Record<string, unknown>) => {
      record(array(value.issues)[0]).file = "tests/integration/other.test.mjs";
    },
    (value: Record<string, unknown>) => {
      record(array(record(array(value.files)[0]).issues)[0]).name = "another case";
    },
  ]) {
    const damaged = jsonRecord(genuine);
    damage(damaged);
    await json(policyReceipt, damaged);
    await verify(1, false);
  }
  await writeFile(policyReceipt, genuine);

  await generate(
    policyPath,
    ["sentinel"],
    'await t.test("nested", async (t) => { await t.test("leaf", () => assert.fail("synthetic assertion")); }); await t.test("sibling", () => {});',
  );
  assert.equal(produce("openshell-policy").status, 1);
  await verify(1, true);

  await generate(
    policyPath,
    ["sentinel"],
    "assert.equal(1, 1);",
    'test.describe("assertion suite", () => { test("suite case", async (t) => { await t.test("leaf", () => assert.fail("synthetic assertion")); }); });',
  );
  assert.equal(produce("openshell-policy").status, 1);
  await verify(1, true);
  await generate(
    policyPath,
    ["sentinel"],
    'await t.test("nested", () => assert.fail("synthetic assertion"));',
    'test.describe("unrelated suite", () => { test.after(() => { throw new Error("synthetic teardown"); }); test("suite case", () => {}); });',
  );
  assert.equal(produce("openshell-policy").status, 1);
  await verify(1, false);

  await generate(
    policyPath,
    ["sentinel"],
    'await t.test("assertion", () => assert.fail("synthetic assertion")); await t.test("setup", () => { throw new Error("synthetic setup"); });',
  );
  assert.equal(produce("openshell-policy").status, 1);
  await verify(1, false);
  await generate(
    policyPath,
    ["sentinel"],
    'await t.test("assertion", () => assert.fail("synthetic assertion")); await t.test("skipped", { skip: true }, () => {});',
  );
  assert.equal(produce("openshell-policy").status, 1);
  await verify(1, false);
  const zero = { total: 0, passed: 0, failed: 0, skipped: 0, todo: 0 };
  for (const damage of [
    (value: Record<string, unknown>) => {
      record(array(value.files)[0]).counts = zero;
      record(array(value.files)[0]).tests = [];
      value.counts = zero;
    },
    (value: Record<string, unknown>) => {
      value.scope = "focused";
    },
    (value: Record<string, unknown>) => {
      value.sourceSha = "0".repeat(40);
    },
    (value: Record<string, unknown>) => {
      value.files = [];
    },
  ]) {
    const bad = jsonRecord(genuine);
    damage(bad);
    await json(policyReceipt, bad);
    await verify(1, false);
  }
  await writeFile(policyReceipt, genuine);
  needs.openshell.result = "cancelled";
  await json(needsPath, needs);
  await verify(1, false);
});

async function verifyReleaseAncestor(
  t: TestContext,
  layout: "current" | "historical" | "ambiguous",
) {
  const directory = await temporaryDirectory(t, "release-test-source-");
  const artifactDirectory = await temporaryDirectory(t, "release-qualification-artifacts-");
  const env: NodeJS.ProcessEnv = {
    PATH: `${dirname(process.execPath)}:${process.env.PATH}`,
    GITHUB_WORKFLOW_REF:
      "openclaw/openclaw-enterprise/.github/workflows/release-oce.yml@refs/heads/main",
    GITHUB_REF: "refs/heads/main",
    GITHUB_REF_PROTECTED: "true",
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_RUN_ATTEMPT: "1",
    GITHUB_RUN_ID: "456",
    GITHUB_WORKFLOW: "Release OCE",
    OCC_CI_SUITE_VIEW: "full-integration",
    RUNNER_TEMP: artifactDirectory,
    GITHUB_ENV: join(directory, "environment"),
    GITHUB_OUTPUT: join(directory, "output"),
  };
  const exec = (program: string, args: string[], expected = 0, extra = {}) => {
    const result = spawnSync(program, args, {
      cwd: directory,
      env: { ...env, ...extra },
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.equal(result.status, expected, result.stderr || result.stdout);
    return result.stdout.trim();
  };
  const git = (...args: string[]) =>
    exec("git", [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.org",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ]);
  git("init", "-q");
  const suite = join(directory, "scripts/ci");
  await mkdir(join(directory, "tests/integration"), { recursive: true });
  await mkdir(suite, { recursive: true });
  const file = "tests/integration/openshell-refresh-real.test.ts";
  const finiteRemovalFile = "tests/integration/openshell-git-finite-removal-real.test.ts";
  const scratchFile = "tests/integration/sandbox-driver-openshell-scratch-k3d-real.test.ts";
  // Freeze the ancestor producer's shard membership independently of the dispatch code.
  const producerLanes = {
    "openshell-policy": [
      file,
      "tests/integration/openshell-withdrawal-real.test.ts",
      "tests/integration/openshell-credentials-real.test.ts",
      "tests/integration/openshell-gateway-tool-policy-real.test.ts",
      "tests/integration/sandbox-driver-openshell-k3d-real.test.mjs",
      scratchFile,
      "tests/integration/openshell-plugin-install-real.test.ts",
      "tests/integration/namespace-driver-openshell-k3d-real.test.ts",
      "tests/integration/openshell-git-retention-real.test.ts",
    ],
    "openshell-installers": [
      "tests/integration/openshell-upstream-real.test.ts",
      "tests/integration/local-first-agent-openshell-real.test.mjs",
      "tests/integration/dev-up-openshell-k3d-real.test.mjs",
      "tests/integration/local-first-agent-openshell-k3d-real.test.mjs",
      finiteRemovalFile,
    ],
  };
  const entries = (paths: string[]) =>
    paths.map((path) => ({ path, expectedTests: ["source test"] }));
  let sourcePaths: string[];
  if (layout === "current") {
    const current = loadTestSuites(
      fileURLToPath(new URL("../../scripts/ci/test-suites.json", import.meta.url)),
    );
    sourcePaths = files(readSuiteLane(current, "openshell")).map(({ path }) => path);
  } else {
    // The earlier manifest has the same paths except for the scratch test.
    if (layout === "ambiguous") {
      producerLanes["openshell-policy"] = producerLanes["openshell-policy"].filter(
        (path) => path !== scratchFile,
      );
    }
    sourcePaths = Object.values(producerLanes).flat().reverse();
    await writeFile(
      join(suite, "producer-suites.json"),
      JSON.stringify({
        version: 1,
        lanes: Object.fromEntries(
          Object.entries(producerLanes).map(([lane, paths]) => [lane, { files: entries(paths) }]),
        ),
        groups: {},
      }),
    );
  }
  await writeFile(
    join(suite, "test-suites.json"),
    JSON.stringify({
      version: 1,
      lanes: { openshell: { files: entries(sourcePaths) } },
      groups: { full: ["openshell"] },
    }),
  );
  for (const path of sourcePaths) {
    await writeFile(
      join(directory, path),
      'import test from "node:test"; test("source test", () => {});',
    );
  }
  const runner = fileURLToPath(new URL("../../scripts/ci/run-tests.ts", import.meta.url));
  // A historical commit supplies data to the aggregator. Executing its runner must fail.
  await writeFile(join(suite, "run-tests.ts"), 'throw Error("executed the source runner");');
  git("add", ".");
  git("commit", "-qm", "Selected source");
  const selected = git("rev-parse", "HEAD");
  await writeFile(
    join(directory, present(sourcePaths[0])),
    'import test from "node:test"; test("source test", () => { throw Error("main tip ran"); });',
  );
  await rm(join(suite, "run-tests.ts"));
  await symlink(runner, join(suite, "run-tests.ts"));
  // The dispatch manifest must also fail if it substitutes for the selected one.
  await writeFile(join(suite, "test-suites.json"), "{}");
  git("commit", "-qam", "Later dispatch");
  const dispatch = git("rev-parse", "HEAD");
  env.GITHUB_SHA = dispatch;
  env.GITHUB_WORKFLOW_SHA = dispatch;
  env.DISPATCH_SOURCE = selected;
  const workflow = await readWorkflow("full-integration-execution");
  const verify = text(
    present(workflow.jobs.preflight?.steps?.find((step) => step.id === "source")).run,
  );
  const bash = (command: string, extra = {}, exit = 0) =>
    exec("/bin/bash", ["--noprofile", "--norc", "-ec", command], exit, extra);
  bash(verify, { SELECTED_LANE: "all", SELECTED_SOURCE: "" }, 1);
  bash(verify, { SELECTED_LANE: "docker-model", SELECTED_SOURCE: selected }, 1);
  bash(verify, { SELECTED_LANE: "all", SELECTED_SOURCE: selected });
  assert.equal(await readFile(env.GITHUB_OUTPUT!, "utf8"), `sha=${selected}\n`);
  const bind = text(present((await readLaneAction("select-integration-source"))[0]).run);
  bash(bind, { TEST_SOURCE: dispatch, DISPATCH_SOURCE: selected }, 1);
  bash(bind, { TEST_SOURCE: selected, DISPATCH_SOURCE: selected });
  assert.equal(git("rev-parse", "HEAD"), selected);
  const shellEnv = (await readFile(env.GITHUB_ENV!, "utf8")).trim().slice("BASH_ENV=".length);
  const cleanup = fileURLToPath(new URL("../../scripts/ci/cleanup.ts", import.meta.url));
  // Execute the test that passes only in the ancestor, record its cleanup, then verify
  // the receipt with dispatch-owned code and the selected source's manifest.
  const producerManifest =
    layout === "current" ? "" : " --manifest scripts/ci/producer-suites.json";
  for (const lane of Object.keys(producerLanes)) {
    const paths = {
      NODE: process.execPath,
      RUNNER: runner,
      CLEANUP: cleanup,
      LANE: lane,
      BASH_ENV: shellEnv,
      ...(layout === "current" ? {} : { OCC_CI_SUITE_VIEW: "default" }),
    };
    bash(
      `"$NODE" "$RUNNER" run "$LANE" --root .${producerManifest} --state "state/$LANE.json" --results "$RUNNER_TEMP/results/$LANE.json"`,
      paths,
    );
    bash(
      '"$NODE" "$CLEANUP" --state "state/$LANE.json" --results "$RUNNER_TEMP/results/$LANE.json"',
      paths,
    );
  }
  await writeFile(
    join(artifactDirectory, "needs.json"),
    JSON.stringify({
      openshell: { result: "success", lanes: ["openshell-policy", "openshell-installers"] },
    }),
  );
  git("checkout", "--detach", dispatch);
  const aggregate = text(
    present(workflow.jobs["full-aggregate"]?.steps?.find((step) => step.id === "aggregate-full"))
      .run,
  );
  bash(aggregate, { TEST_SOURCE: dispatch }, 1);
  const marker = join(artifactDirectory, "full-integration-exercised");
  const reject = async (code: string, lane: string, path?: string) => {
    const rejected = jsonRecord(bash(aggregate, { TEST_SOURCE: selected }, 1));
    assert.ok(
      array(rejected.issues).some((row) => {
        const issue = record(row);
        return issue.code === code && issue.lane === lane && issue.file === path;
      }),
      JSON.stringify(rejected.issues),
    );
    assert.equal(rejected.fullCoverageExercised, undefined);
    await assert.rejects(readFile(marker), { code: "ENOENT" });
  };
  if (layout === "ambiguous") {
    // Matching the finite-removal path alone would accept these receipts.
    await reject("missing-lane-evidence", "openshell-policy", finiteRemovalFile);
    return;
  }
  const summary = jsonRecord(bash(aggregate, { TEST_SOURCE: selected }));
  assert.equal(summary.sourceSha, selected);
  assert.equal(summary.fullCoverageExercised, true);
  assert.equal(summary.status, "passed");
  assert.equal(git("rev-parse", "HEAD"), dispatch);

  assert.equal(await readFile(marker, "utf8"), "1\n");
  if (layout === "current") {
    return;
  }
  await rm(marker);
  const receiptPath = (lane: string) => join(artifactDirectory, "results", `${lane}.json`);
  const policyPath = receiptPath("openshell-policy");
  const installerPath = receiptPath("openshell-installers");
  const policyReceipt = jsonRecord(await readFile(policyPath, "utf8"));
  const installerReceipt = jsonRecord(await readFile(installerPath, "utf8"));
  const installerFiles = array(installerReceipt.files);
  const removed = present(installerFiles.find((row) => record(row).path === finiteRemovalFile));

  // Placing the finite-removal result in policy cannot qualify this release source.
  await writeFile(
    installerPath,
    JSON.stringify({ ...installerReceipt, files: installerFiles.filter((row) => row !== removed) }),
  );
  await writeFile(
    policyPath,
    JSON.stringify({ ...policyReceipt, files: [...array(policyReceipt.files), removed] }),
  );
  await reject("missing-lane-evidence", "openshell-installers", finiteRemovalFile);
  await writeFile(installerPath, JSON.stringify(installerReceipt));
  await writeFile(policyPath, JSON.stringify({ ...policyReceipt, sourceSha: dispatch }));
  await reject("source-sha-mismatch", "openshell-policy");
  await writeFile(policyPath, JSON.stringify({ ...policyReceipt, scope: "focused" }));
  await reject("focused-lane-evidence", "openshell-policy");
}

test("release qualification runs and aggregates the selected ancestor after main advances", async (t) => {
  await t.test("current layout uses the default producer invocation", (t) =>
    verifyReleaseAncestor(t, "current"),
  );
  await t.test("historical layout retains the producer shard", (t) =>
    verifyReleaseAncestor(t, "historical"),
  );
  await t.test("earlier ambiguous layout keeps its existing projection", (t) =>
    verifyReleaseAncestor(t, "ambiguous"),
  );
});
