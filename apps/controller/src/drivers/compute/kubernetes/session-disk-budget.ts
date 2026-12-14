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

function isConfigurationObject(
  value: OpenClawConfigurationValue,
): value is OpenClawConfigurationDocument {
  return asRecord(value) !== undefined;
}

export function withSessionDiskBudget(
  document: OpenClawConfigurationDocument,
  claimGiB: number,
): OpenClawConfigurationDocument {
  const session = document.session;
  if (session !== undefined && !isConfigurationObject(session)) {
    return document;
  }
  const maintenance = session?.maintenance;
  if (maintenance !== undefined && !isConfigurationObject(maintenance)) {
    return document;
  }
  if (
    maintenance !== undefined &&
    Object.hasOwn(maintenance, "maxDiskBytes") &&
    maintenance.maxDiskBytes !== undefined
  ) {
    return document;
  }
  return {
    ...document,
    session: {
      ...session,
      maintenance: { ...maintenance, maxDiskBytes: sessionDiskBudget(claimGiB) },
    },
  };
}
