import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

import suites from "./test-suites.json" with { type: "json" };
import { projectFullIntegrationOpenShell } from "./openshell-full-integration.ts";
import { taggedGroups } from "./suite-selection.ts";

// The gate reports results in runner order. The aggregate uses the original
// group order, so keep membership independent from these two orderings.
const mandatory = new Set(taggedGroups(suites).ci);
export const ciLanes = Object.keys(suites.lanes).filter((lane) => mandatory.has(lane));

export const baselineLanes = new Set([
  "checks-baseline-1",
  "checks-baseline-2",
  "checks-browser",
  "checks-browser-2",
]);

// An alternative manifest can group unrelated lanes under "ci". Only the
// repository's ordinary lanes and these two installed callers use this format.
export const installedLanes = new Set([
  ...ciLanes.filter((lane) => !baselineLanes.has(lane)),
  "k3d-observability-demo",
  "postgres-azure-workload-identity",
]);

export function loadTestSuites(path: string, view = "default"): unknown {
  if (view !== "default" && view !== "full-integration") {
    throw new Error("Unknown CI test suite view.");
  }
  const manifest: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!isRecord(manifest)) {
    return manifest;
  }
  const { lanes } = manifest;
  // Leave invalid shapes intact for the runner's existing manifest diagnostics.
  if (!isRecord(lanes)) {
    return manifest;
  }
  // Historical release sources and custom runner manifests have explicit groups.
  // Derive the current groups before splitting the hosted OpenShell fixtures.
  if (manifest.groups === undefined && manifest.runTags !== undefined) {
    manifest.groups = taggedGroups(manifest);
  }
  for (const [name, lane] of Object.entries(lanes)) {
    if (typeof lane === "string") {
      lanes[name] = JSON.parse(readFileSync(resolve(dirname(path), lane), "utf8"));
    }
  }
  return view === "full-integration"
    ? projectFullIntegrationOpenShell({ ...manifest, lanes })
    : manifest;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
