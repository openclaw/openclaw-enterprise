import type {
  OpenClawConfigurationDocument,
  OpenClawConfigurationValue,
} from "@openclaw-enterprise/contracts";
import { asRecord } from "@openclaw-enterprise/utils";

// Leave half the Gateway PVC as nominal headroom for the embedded workspace, media,
// skills, worktrees, and growth between periodic maintenance runs, without raising
// OpenClaw's own 10 GiB default on large claims.
const BUDGET_MIB_PER_CLAIM_GIB = 512;
const MAX_DERIVED_SESSION_DISK_BUDGET_MIB = 10 * 1024;

function sessionDiskBudget(claimGiB: number): string {
  const budgetMiB = Math.min(
    claimGiB * BUDGET_MIB_PER_CLAIM_GIB,
    MAX_DERIVED_SESSION_DISK_BUDGET_MIB,
  );
  return `${budgetMiB}mb`;
}

export function withSessionDiskBudget(
  document: OpenClawConfigurationDocument,
  claimGiB: number,
): OpenClawConfigurationDocument {
  const rawSession = document.session;
  if (rawSession !== undefined && asRecord(rawSession) === undefined) {
    return document;
  }
  const existingSession = asRecord(rawSession);
  const rawMaintenance = existingSession?.maintenance;
  if (rawMaintenance !== undefined && asRecord(rawMaintenance) === undefined) {
    return document;
  }
  const existingMaintenance = asRecord(rawMaintenance);
  if (
    existingMaintenance !== undefined &&
    Object.hasOwn(existingMaintenance, "maxDiskBytes") &&
    existingMaintenance.maxDiskBytes !== undefined
  ) {
    return document;
  }
  const maintenance: Record<string, OpenClawConfigurationValue> = {
    ...(existingMaintenance as Record<string, OpenClawConfigurationValue> | undefined),
    maxDiskBytes: sessionDiskBudget(claimGiB),
  };
  const session: Record<string, OpenClawConfigurationValue> = {
    ...(existingSession as Record<string, OpenClawConfigurationValue> | undefined),
    maintenance,
  };
  return { ...document, session };
}
