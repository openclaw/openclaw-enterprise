import assert from "node:assert/strict";

import { record } from "./records.ts";

// Tags select whole lane configurations. A shared scenario name never grants
// another caller the same tests, credentials or installation.
export function taggedGroups(value: unknown) {
  const suites = record(value);
  const lanes = record(suites.lanes);
  const tags = record(suites.runTags);
  assert.deepEqual(
    Object.keys(tags).sort(),
    Object.keys(lanes).sort(),
    "Label every lane exactly once",
  );

  const ci: string[] = [];
  const full: string[] = [];
  // Keep the order of the selected source. The workflow tables own runner order.
  for (const [lane, list] of Object.entries(tags)) {
    assert.ok(Array.isArray(list), `${lane}: expected a tag list`);
    // One OpenShell request covers the main lane and both private model jobs.
    if (lane === "openshell-private-model") {
      assert.deepEqual(list, ["full-integ"], "Expected full-integ for OpenShell private models");
      continue;
    }
    if (!list.length) {
      continue;
    }
    const required = list.includes("require-on-every-merge");
    assert.deepEqual(
      list,
      required ? ["require-on-every-merge", "full-integ"] : ["full-integ"],
      `${lane}: run tags must match a supported full-integ selection`,
    );
    if (required) {
      ci.push(lane);
    }
    full.push(lane);
  }
  if (Object.hasOwn(lanes, "openshell-private-model")) {
    assert.deepEqual(tags.openshell, ["full-integ"], "Expected full-integ for OpenShell");
  }
  return { ci, full };
}

// Request tags include release eligibility. Automatic schedules run only the
// configurations that the faster tiers do not already cover. Quality owns the
// four independent k3d installs. Keep the baseline job for its first-parent
// upgrade. A multi-commit push can start from a different predecessor.
export const upgradeLane = "checks-baseline-2";
export const predecessorUpgrade = "tests/integration/openshell-predecessor-upgrade.test.ts";

export function lanesCoveredByCiAndQuality(ci: readonly string[]) {
  const covered = new Set([...ci, "dev-up-k3d"]);
  covered.delete(upgradeLane);
  return covered;
}

export function scheduledFullLanes(full: readonly string[], ci: readonly string[]): string[] {
  if (full.includes(upgradeLane)) {
    assert.ok(ci.includes(upgradeLane), "Mandatory CI must cover the other baseline files");
  }
  const covered = lanesCoveredByCiAndQuality(ci);
  return full.filter((lane) => !covered.has(lane));
}
