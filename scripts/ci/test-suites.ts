import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

import suites from "./test-suites.json" with { type: "json" };
import { projectFullIntegrationOpenShell } from "./openshell-full-integration.ts";

export const baselineLanes = new Set([
  "checks-baseline-1",
  "checks-baseline-2",
  "checks-browser",
  "checks-browser-2",
]);

// An alternative manifest can group unrelated lanes under "ci". Only the
// repository's ordinary lanes and these two installed callers use this format.
export const installedLanes = new Set([
  ...suites.groups.ci.filter((lane) => !baselineLanes.has(lane)),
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
