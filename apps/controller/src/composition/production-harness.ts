import type { HarnessDescriptor, HarnessExecutionMode } from "@openclaw-enterprise/contracts";
import type { HarnessResolver } from "@openclaw-enterprise/occ";
import { match } from "ts-pattern";
import { openClawProgram } from "../drivers/compute/openclaw-program.ts";

export const DEVELOPMENT_HARNESS_DESCRIPTOR: HarnessDescriptor = Object.freeze({
  id: "openclaw",
  version: "1.0.0",
});

/** Dedicated Codex execution connects to the approved app-server protocol. */
export const PRODUCTION_HARNESS_DESCRIPTOR: HarnessDescriptor = Object.freeze({
  id: "codex",
  version: "1.0.0",
});

/** Dedicated Pi execution. The listener that reaches Pi is not started by Compute yet. */
export const PI_HARNESS_DESCRIPTOR: HarnessDescriptor = Object.freeze({
  id: "pi",
  version: "1.0.0",
});

export function resolveApprovedHarness(
  harnessId: string,
  executionMode: HarnessExecutionMode,
): HarnessDescriptor | undefined {
  return match(openClawProgram({ id: harnessId, mode: executionMode }))
    .with("gateway", "native-worker", () => DEVELOPMENT_HARNESS_DESCRIPTOR)
    .with("codex-app-server", () => PRODUCTION_HARNESS_DESCRIPTOR)
    .with("pi-acp", () => PI_HARNESS_DESCRIPTOR)
    .with(undefined, () => undefined)
    .exhaustive();
}

/** Production admits only approved, version-pinned Harness and placement combinations. */
export const resolveApprovedProductionHarness: HarnessResolver = resolveApprovedHarness;
