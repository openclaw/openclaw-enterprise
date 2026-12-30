import type { SandboxDriver, SandboxFacet } from "@openclaw-enterprise/contracts";

/**
 * Whether the OpenClaw commit pinned in deploy/runtime/openclaw-source.json is qualified for
 * the complete dedicated native OpenClaw flow: required worker placement
 * (`cloudWorkers.requiredProfile`), node enrollment, workspace access, and native
 * model execution from canonical `models.providers` configuration. No test derives
 * this value: tests/integration/runtime-image-startup.test.ts only checks that the
 * image accepts the configuration native OpenClaw renders, and schema acceptance does
 * not qualify the flow. Flip it by hand, together with the assertion in
 * tests/conformance/configuration-occ-sandbox-cases.ts and the native worker notes in
 * docs/reference/harness-execution.md and deploy/runtime/README.md.
 *
 * TODO: the pinned source retired inference on the node (openclaw/openclaw#224889), so this
 * flow is not qualified and a Dedicated OpenClaw session cannot start a turn. Qualify the
 * replacement flow, or set this to false, when the Dedicated OpenClaw inference RFC is decided.
 */
export const PINNED_OPENCLAW_RUNTIME_SUPPORTS_NATIVE_WORKERS: boolean = true;

/**
 * Operator declaration in the Installation startup file (`runtime.nativeWorkerSupport`)
 * that the configured runtime image was built from an OpenClaw source with native
 * worker support. No API or Agent Configuration field can set it.
 */
export type NativeWorkerSupport = "custom-image";

/** Where dedicated native OpenClaw support comes from, when it is available. */
export type NativeWorkerSupportSource = "pinned-runtime" | "custom-image";

export function nativeWorkerSupportSource(
  declared: NativeWorkerSupport | undefined,
): NativeWorkerSupportSource | undefined {
  if (PINNED_OPENCLAW_RUNTIME_SUPPORTS_NATIVE_WORKERS) {
    return "pinned-runtime";
  }
  return declared;
}

/**
 * Whether a Sandbox Driver can provision dedicated native OpenClaw: it provisions the Harness
 * and has all three containment facets. Installation capabilities, admission and the Kubernetes
 * Compute Driver share this one check.
 */
export function provisionsDedicatedOpenClaw(sandbox: SandboxDriver | undefined): boolean {
  const requiredFacets: readonly SandboxFacet[] = ["networking", "filesystem", "process"];
  return (
    sandbox?.provisionHarness !== undefined &&
    requiredFacets.every((facet) => sandbox.facets.includes(facet))
  );
}
