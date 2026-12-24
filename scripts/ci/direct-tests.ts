import assert from "node:assert/strict";

import callers from "./direct-test-callers.json" with { type: "json" };

// CI runs the runtime startup tests in three lanes; the release smoke runs their
// startup files one at a time, since some cases measure timing.
// container-release.test.ts pins this list to the lane manifests.
export const runtimeImageSmokeTests = Object.freeze([
  "tests/helpers/workspace-gateway-relay-container.test.ts",
  "tests/integration/codex-plugin-stdio-real.test.ts",
  "tests/integration/runtime-image-startup.test.ts",
  "tests/integration/runtime-image-gateway-workspace.test.ts",
  "tests/integration/runtime-image-public-github-read.test.mjs",
  "tests/integration/runtime-image-state-migration.test.ts",
  "tests/integration/runtime-image-managed-files.test.ts",
  "tests/integration/runtime-image-native-listener.test.ts",
  "tests/integration/runtime-image-startup-probe.test.ts",
  "tests/integration/runtime-image-codex-readiness.test.ts",
  "tests/integration/runtime-image-startup-termination.test.ts",
  "tests/integration/runtime-image-gateway-unclean-restart.test.ts",
  "tests/integration/runtime-image-gateway-retained-state.test.ts",
  "tests/integration/runtime-image-workspace-setup-lock.test.ts",
  "tests/integration/runtime-image-gateway-peer.test.ts",
  "tests/integration/runtime-image-native-worker.test.ts",
  "tests/integration/runtime-image-node-state-permissions.test.ts",
  "tests/integration/runtime-image-node-state-lock.test.ts",
  "tests/integration/runtime-image-codex-local-plugins.test.ts",
  "tests/integration/runtime-image-config-schema.test.ts",
  "tests/integration/sandbox-driver-startup.test.ts",
  "tests/integration/sandbox-driver-workspace-admission.test.ts",
  "tests/integration/sandbox-driver-startup-validation.test.ts",
  "tests/integration/sandbox-driver-installation-configuration.test.ts",
  "tests/integration/sandbox-driver-ipv6-endpoints.test.ts",
  "tests/integration/sandbox-driver-codex-app-server.test.ts",
  "tests/integration/workspace-files-native.test.ts",
]);

// The trusted release tools can run from an older source directory. Resolve
// this catalog beside the tools. Never interpret metadata as a shell command.
function select(id: string, executor: "qa-matrix" | "end2end") {
  assert.ok(Object.hasOwn(callers, id), `Unknown direct test: ${id}`);
  const test = callers[id as keyof typeof callers];
  assert.equal(test.executor, executor, `Wrong executor for ${id}`);
  return test;
}

// Native runtime images require the whole serial list. Published images get
// only the startup test for their role. Both jobs keep their own preparation.
export function qaFiles(id: string): readonly string[] {
  const test = select(id, "qa-matrix");
  assert.ok("files" in test, `Expected a file selection for ${id}`);
  if (/^native-runtime-(amd64|arm64)$/.test(id)) {
    assert.equal(test.files, "runtimeImageSmokeTests");
    return runtimeImageSmokeTests;
  }
  assert.ok(/^(native-controller-(amd64|arm64)|staging-(controller|runtime))$/.test(id));
  const role = id === "staging-runtime" ? "runtime" : "production";
  const files = [`tests/integration/${role}-image-startup.test.ts`];
  assert.deepEqual(test.files, files, `Wrong startup selection for ${id}`);
  return files;
}

// Run only the test body inside its existing job. Its caller retains the
// credentials, fixture, failure handling, evidence and cleanup.
export function runQaTest<T>(id: string, execute: () => T): T {
  const test = select(id, "qa-matrix");
  assert.ok(!("files" in test) && id !== "go-baseline-linux", `Use the lane for ${id}`);
  return execute();
}

export function runEnd2EndTest<T>(id: string, execute: () => T): T {
  select(id, "end2end");
  return execute();
}

export function directTestPlan() {
  return Object.entries(callers).map(([id, test]) => {
    const files = "files" in test ? test.files : undefined;
    return {
      id,
      ...test,
      files: files === "runtimeImageSmokeTests" ? runtimeImageSmokeTests : files,
    };
  });
}
