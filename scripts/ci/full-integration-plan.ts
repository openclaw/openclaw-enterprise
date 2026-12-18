import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";

import { fullIntegrationLanes } from "./full-integration-preflight.ts";
import { fullIntegrationOpenShellLanes } from "./openshell-full-integration.ts";
import { record } from "./records.ts";

export const fullEnd2EndLane = "skipper-prepared-git-installed";

// Use the selected source's groups to preserve order and to detect a missing
// tag before any job can prepare resources. Older approved sources have no tags.
function fullCallers(suites: Record<string, unknown>, legacy: boolean) {
  const lanes = record(suites.lanes);
  const full: unknown = record(suites.groups).full;
  assert.ok(Array.isArray(full) && full.every((name) => typeof name === "string"));
  const callers: string[] = full;
  assert.equal(new Set(callers).size, callers.length, "Duplicate Full Integration caller");
  assert.ok(
    callers.every((name) => Object.hasOwn(lanes, name)),
    "Unknown full lane",
  );
  if (legacy) {
    assert.equal(suites.runTags, undefined);
    return callers;
  }

  assert.ok(suites.runTags, "Missing Full Integration run tags");
  const tags = record(suites.runTags);
  assert.deepEqual(Object.keys(tags).sort(), Object.keys(lanes).sort(), "Incomplete run tags");
  const tagged = new Set<string>();
  for (const [lane, values] of Object.entries(tags)) {
    assert.ok(Array.isArray(values) && new Set(values).size === values.length);
    assert.ok(values.every((tag) => tag === "require-on-every-merge" || tag === "full-integ"));
    if (values.includes("full-integ")) {
      tagged.add(lane);
    }
  }
  // One OpenShell request also runs the separate private model files.
  const expected = new Set(callers);
  if (Object.hasOwn(lanes, "openshell-private-model")) {
    expected.add("openshell-private-model");
  }
  assert.deepEqual(tagged, expected, "full-integ must cover exactly the full group");
  return callers.filter((name) => tagged.has(name));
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
  const focused = new Set<string>(fullIntegrationLanes.filter((name) => name !== "all"));
  for (const lane of focused) {
    if (legacy && lane === "keycloak-oidc-k3d") {
      continue;
    }
    assert.ok(callers.includes(lane), `Missing Full Integration caller: ${lane}`);
  }
  assert.ok(selection === "all" || (focused.has(selection) && callers.includes(selection)));
  assert.ok(Array.isArray(matrix));
  const shared = new Set<string>();
  for (const row of matrix) {
    const { lane } = record(row);
    assert.ok(typeof lane === "string" && callers.includes(lane), "Unknown full matrix lane");
    assert.ok(!shared.has(lane), `Duplicate full matrix lane: ${lane}`);
    assert.ok(!focused.has(lane) || lane === "logging-collector");
    assert.ok(!lane.startsWith("images-") && lane !== "runtime-image-fixture");
    shared.add(lane);
  }
  assert.ok(shared.has("logging-collector"));

  const jobs: Record<string, string[]> = {};
  for (const lane of callers) {
    if (selection !== "all" && selection !== lane) {
      continue;
    }
    if (lane === "openshell") {
      jobs.openshell = fullIntegrationOpenShellLanes(record(suites.lanes));
    } else if (selection === "all" && shared.has(lane)) {
      (jobs["pr-safe-same-sha"] ??= []).push(lane);
    } else if (lane.startsWith("images-")) {
      (jobs["image-lanes-same-sha"] ??= []).push(lane);
    } else {
      assert.ok(focused.has(lane) || lane === "runtime-image-fixture", `No job for ${lane}`);
      jobs[lane] = [lane];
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
  const jobs = fullIntegrationJobs(suites, matrix, SELECTED_LANE, legacy);
  // A historical checkout must use its original lane action and selectors.
  const request = TEST_SOURCE === GITHUB_SHA ? "full-integ" : "";
  appendFileSync(
    GITHUB_OUTPUT,
    `matrix=${JSON.stringify(matrix)}\njobs=${JSON.stringify(jobs)}\nqa_request=${request}\n`,
  );
}
