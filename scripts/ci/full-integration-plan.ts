import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";

import { fullIntegrationLanes } from "./full-integration-preflight.ts";
import { fullIntegrationOpenShellLanes } from "./openshell-full-integration.ts";
import { record } from "./records.ts";
import { defaultManifestPath, loadRunnerManifest, scheduledFullLane } from "./runner-inputs.ts";
import { scheduledFullLanes, taggedGroups, upgradeLane } from "./suite-selection.ts";

export const fullEnd2EndLane = "skipper-prepared-git-installed";

// Only older sources have a saved group. Keep its original job order and
// verify any tags present at that commit before using its selectors.
function fullCallers(suites: Record<string, unknown>, legacy: boolean) {
  if (!legacy) {
    assert.ok(suites.runTags, "Missing Full Integration run tags");
    if (suites.groups === undefined) {
      return taggedGroups(suites).full;
    }
  }
  const full = record(suites.groups).full;
  assert.ok(Array.isArray(full) && full.every((name: unknown) => typeof name === "string"));
  const callers: string[] = full;
  assert.equal(new Set(callers).size, callers.length, "Duplicate Full Integration caller");
  const lanes = record(suites.lanes);
  assert.ok(
    callers.every((name) => Object.hasOwn(lanes, name)),
    "Unknown full lane",
  );
  if (legacy) {
    assert.equal(suites.runTags, undefined);
  } else {
    assert.deepEqual(
      new Set(taggedGroups(suites).full),
      new Set(callers),
      "full-integ must cover the historical full group",
    );
  }
  return callers;
}

// A job owns one result per lane. Keep shared setup and cleanup at the job
// boundary even when a request covers several scenarios or matrix entries.
export function fullIntegrationJobs(
  manifest: unknown,
  matrix: unknown,
  selection: string,
  legacy = false,
): Record<string, string[]> {
  const suites = record(manifest);
  const callers = fullCallers(suites, legacy);
  // These jobs have their own workflow steps outside the shared matrix.
  // Removing a tag must fail before setup, even for a focused request.
  const lanes = record(suites.lanes);
  for (const lane of Object.keys(lanes)) {
    if (lane.startsWith("images-") || lane === "runtime-image-fixture") {
      assert.ok(callers.includes(lane), `Missing full-integ for ${lane}`);
    }
  }
  const focused = new Set<string>(fullIntegrationLanes.filter((name) => name !== "all"));
  for (const lane of focused) {
    if (legacy && lane === "keycloak-oidc-k3d") {
      continue;
    }
    assert.ok(callers.includes(lane), `Missing full-integ caller: ${lane}`);
  }
  assert.ok(selection === "all" || (focused.has(selection) && callers.includes(selection)));
  assert.ok(Array.isArray(matrix));
  const shared = new Set<string>();
  for (const row of matrix) {
    const { lane } = record(row);
    assert.ok(
      typeof lane === "string" && callers.includes(lane),
      "Missing full-integ tag for matrix lane",
    );
    assert.ok(!shared.has(lane), `Duplicate full matrix lane: ${lane}`);
    assert.ok(!focused.has(lane) || lane === "logging-collector");
    assert.ok(!lane.startsWith("images-") && lane !== "runtime-image-fixture");
    shared.add(lane);
  }
  assert.ok(shared.has("logging-collector"));

  const jobs: Record<string, string[]> = {};
  for (const lane of callers) {
    assert.ok(
      shared.has(lane) ||
        focused.has(lane) ||
        lane.startsWith("images-") ||
        lane === "runtime-image-fixture",
      `No full-integ job for ${lane}`,
    );
    if (selection !== "all" && selection !== lane) {
      continue;
    }
    if (lane === "openshell") {
      jobs.openshell = fullIntegrationOpenShellLanes(lanes);
    } else if (selection === "all" && shared.has(lane)) {
      (jobs["pr-safe-same-sha"] ??= []).push(lane);
    } else if (lane.startsWith("images-")) {
      (jobs["image-lanes-same-sha"] ??= []).push(lane);
    } else {
      jobs[lane] = [lane];
    }
  }
  return jobs;
}

// A schedule is a current-main request. Derive it from the complete validated
// job table so each retained fixture keeps its original job and lane order.
export function scheduledFullJobs(manifest: unknown, matrix: unknown) {
  const jobs = fullIntegrationJobs(manifest, matrix, "all");
  const { ci } = taggedGroups(manifest);
  // Both preflight and job validation use the scheduled checkout. Reject a
  // missing or ambiguous upgrade before any shared setup starts.
  const baseline = loadRunnerManifest(defaultManifestPath, "default");
  assert.deepEqual(baseline.issues, []);
  const lane = baseline.lanes.get(upgradeLane);
  assert.ok(lane && jobs["pr-safe-same-sha"]?.includes(upgradeLane));
  scheduledFullLane(lane);
  for (const [job, lanes] of Object.entries(jobs)) {
    const selected = scheduledFullLanes(lanes, ci);
    if (selected.length === 0) {
      delete jobs[job];
    } else {
      // Only this matrix takes its rows from the scheduler. Other jobs have
      // fixed rows or own shared state and must stay intact.
      assert.ok(job === "pr-safe-same-sha" || selected.length === lanes.length, job);
      jobs[job] = selected;
    }
  }
  return jobs;
}

if (import.meta.main) {
  const { GITHUB_OUTPUT, GITHUB_SHA, TEST_SOURCE, SELECTED_LANE } = process.env;
  assert.ok(GITHUB_OUTPUT && TEST_SOURCE && SELECTED_LANE && GITHUB_SHA);
  // Preflight already verified the approved ancestor. Read data only. Keep the
  // planner and the workflow at the trusted workflow commit.
  const read = (file: string): unknown =>
    JSON.parse(
      execFileSync("git", ["show", `${TEST_SOURCE}:scripts/ci/${file}`], { encoding: "utf8" }),
    );
  const suites = record(read("test-suites.json"));
  const matrix = read("full-integration-lanes.json");
  const legacy = suites.runTags === undefined;
  if (legacy) {
    assert.ok(TEST_SOURCE !== GITHUB_SHA && SELECTED_LANE === "all");
    // The last main commit before run tags (#8814). Never accept a later
    // source that deleted the tags, even on a protected release dispatch.
    execFileSync("git", [
      "merge-base",
      "--is-ancestor",
      TEST_SOURCE,
      "c6d2c1274967fb03443c33abcd889d68b5f88438",
    ]);
  }
  const scheduled = process.env.GITHUB_EVENT_NAME === "schedule";
  let rows = matrix;
  let jobs: Record<string, string[]>;
  if (scheduled) {
    assert.ok(TEST_SOURCE === GITHUB_SHA && SELECTED_LANE === "all" && !legacy);
    jobs = scheduledFullJobs(suites, matrix);
    assert.ok(Array.isArray(matrix));
    rows = matrix.filter((row) => jobs["pr-safe-same-sha"]?.includes(row.lane));
    const lanes = Object.values(jobs).flat();
    appendFileSync(GITHUB_OUTPUT, `scheduled_lanes=${JSON.stringify(lanes)}\n`);
  } else {
    jobs = fullIntegrationJobs(suites, matrix, SELECTED_LANE, legacy);
  }
  // A historical checkout must use its original lane action and selectors.
  const request = TEST_SOURCE === GITHUB_SHA ? "full-integ" : "";
  appendFileSync(
    GITHUB_OUTPUT,
    `matrix=${JSON.stringify(rows)}\njobs=${JSON.stringify(jobs)}\nqa_request=${request}\n`,
  );
}
