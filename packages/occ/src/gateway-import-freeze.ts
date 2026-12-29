import type { AuditEvent } from "@openclaw-enterprise/contracts";
import type { ControllerTransactions } from "./controller-transactions.ts";
import { PostgresCommitOutcomeUnknownError } from "./errors.ts";
import type { FrozenGatewayImportPreview } from "./gateway-import.ts";
import type { PlatformUnitOfWork } from "./ports/platform-unit-of-work.ts";

/** Freeze the preview pins and stage its success audit on the same unit of work. */
export async function freezeGatewayImportPreview({
  transactions,
  signal,
  verifiedPreview,
  audit,
  discardAfterFailure,
}: {
  transactions: Pick<ControllerTransactions, "transact">;
  signal: AbortSignal;
  verifiedPreview: (state: PlatformUnitOfWork) => Promise<FrozenGatewayImportPreview>;
  audit: (previewId: string) => AuditEvent;
  discardAfterFailure: (error: unknown) => Promise<never>;
}): Promise<void> {
  let readyToCommit = false;
  try {
    await transactions.transact(async (state) => {
      const frozen = await verifiedPreview(state);
      await state.provisioning.insertGatewayImportPreview(frozen);
      await state.audit.append(audit(frozen.previewId));
      signal.throwIfAborted();
      readyToCommit = true;
    });
  } catch (error) {
    if (readyToCommit && error instanceof PostgresCommitOutcomeUnknownError) {
      // PostgreSQL might already have published the preview. Leave expiry to Compute.
      throw error;
    }
    return discardAfterFailure(error);
  }
  // A disconnected caller cannot receive the result, but the preview is already durable.
  signal.throwIfAborted();
}
