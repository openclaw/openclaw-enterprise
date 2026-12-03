// List only Pod runtime scripts. The Collector test must still scan controller and worker events.
export const kubernetesRuntimeSources = Object.freeze([
  "apps/controller/src/drivers/compute/kubernetes/codex-output-helpers.ts",
  "apps/controller/src/drivers/compute/kubernetes/model-authentication-probe.ts",
  "apps/controller/src/drivers/compute/kubernetes/runtime-entrypoints.ts",
]);
