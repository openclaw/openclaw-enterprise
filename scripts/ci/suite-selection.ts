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
