import type { WorkClaim } from "./controller-work.ts";
import { asRecord, sha256Hex } from "@openclaw-enterprise/utils";
import type { AgentProvisioningRecord } from "./ports/agent-provisioning.ts";
import { provisioningPendingEffect } from "./provisioning-effects.ts";
import { ResourceStateConflictError } from "./errors.ts";

export type ImportEffectTransition =
  | { kind: "inspect" | "not-sent" | "mark-cleanup" }
  | { kind: "stored" | "cleaned"; receipt: string };

export function validImportReceipt(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 1024 &&
    [...value].every((c) => c.charCodeAt(0) >= 0x21 && c.charCodeAt(0) <= 0x7e)
  );
}

/** Legacy, malformed or unbound evidence never authorizes a write or compensation. */
export function importConfigurationEffect(record: Readonly<AgentProvisioningRecord>) {
  const pending = provisioningPendingEffect(record);
  const selected = asRecord(record.plan.drivers);
  if (
    !record.plan.gatewayRestore ||
    !selected?.configurationImplementation ||
    record.completedPhase !== "admitted" ||
    record.configurationId ||
    record.agentId ||
    record.revisionId ||
    pending?.kind !== "configuration" ||
    !pending.targetMatches ||
    !pending.owner ||
    (record.progress.unrecordedConfigurationId !== undefined &&
      record.progress.unrecordedConfigurationId !== pending.targetId)
  ) {
    return undefined;
  }
  const raw = record.progress.effectReceipt;
  const settled = asRecord(raw);
  if (
    raw !== undefined &&
    (!settled ||
      settled.kind !== "configuration" ||
      settled.owner !== pending.owner ||
      settled.targetId !== pending.targetId ||
      !validImportReceipt(settled.driverReceipt))
  ) {
    return undefined;
  }
  return {
    owner: pending.owner,
    targetId: pending.targetId,
    receipt: settled?.driverReceipt as string | undefined,
  };
}

/** The operation ID is shared with the Driver. The claim token is not. */
export function importSenderStamp(claim: WorkClaim, owner: string): string {
  return sha256Hex(JSON.stringify([claim.idempotencyKey, owner, claim.claimToken]));
}

// The repository calls this only under the live claim, the original immutable plan,
// a matching pending operation, and a no-OCC-Configuration check.
export function transitionImportEffect(
  record: Readonly<AgentProvisioningRecord>,
  op: { owner: string; targetId: string },
  step: ImportEffectTransition,
  claim: WorkClaim,
) {
  const effect = importConfigurationEffect(record);
  if (!effect || effect.owner !== op.owner || effect.targetId !== op.targetId) {
    throw new ResourceStateConflictError("The import Configuration operation changed.");
  }
  const progress = { ...record.progress };
  const marked = progress.unrecordedConfigurationId === effect.targetId;
  switch (step.kind) {
    case "inspect":
      return progress;
    case "not-sent":
      if (
        effect.receipt ||
        marked ||
        progress.importCleanupOnly ||
        progress.importSender !== importSenderStamp(claim, effect.owner)
      ) {
        break;
      }
      delete progress.importSender;
      delete progress.pendingEffect;
      return progress;
    case "stored":
      if (
        !validImportReceipt(step.receipt) ||
        (effect.receipt !== undefined && step.receipt !== effect.receipt)
      ) {
        break;
      }
      return {
        ...progress,
        effectReceipt: {
          kind: "configuration",
          owner: op.owner,
          targetId: op.targetId,
          driverReceipt: step.receipt,
        },
      };
    case "mark-cleanup":
      if (!effect.receipt) {
        break;
      }
      return { ...progress, unrecordedConfigurationId: effect.targetId, importCleanupOnly: true };
    case "cleaned":
      if (!marked || !effect.receipt || step.receipt !== effect.receipt) {
        break;
      }
      delete progress.effectReceipt;
      delete progress.importSender;
      delete progress.pendingEffect;
      delete progress.unrecordedConfigurationId;
      // A crash before recording terminal failure must not reopen the import.
      return { ...progress, importCleanupOnly: true };
  }
  throw new ResourceStateConflictError(
    "The import Configuration receipt does not authorize this transition.",
  );
}
