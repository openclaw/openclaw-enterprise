import assert from "node:assert/strict";
import { runEnd2EndTest, runQaTest } from "./direct-tests.ts";

// Replace this process so the runner still signals the original command and
// receives its exit status. The job owns the working directory and cleanup.
function execute(...args: string[]): never {
  assert.ok(process.execve, "Hosted tests require a POSIX runner with Node 24");
  return process.execve("/usr/bin/env", ["env", ...args], process.env);
}

const [caller, phase, ...extra] = process.argv.slice(2);
if (caller === "interface-sketches" && phase === undefined) {
  runQaTest(caller, () => execute("pnpm", "test"));
} else if (
  caller === "k3d-quickstart" &&
  (phase === "setup" || phase === "linear" || phase === "browser-recall") &&
  extra.length === 0
) {
  runEnd2EndTest(caller, () => execute("bash", "scripts/ci/k3d-quickstart/private-step.sh", phase));
} else {
  throw new Error("Expected interface-sketches or k3d-quickstart setup|linear|browser-recall");
}
