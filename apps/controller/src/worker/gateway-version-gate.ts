import type { ReleasedGatewayInspection } from "@openclaw-enterprise/contracts";
import {
  AuthorizationDeniedError,
  DependencyUnavailableError,
  type ClaimedWork,
  type PlatformUnitOfWork,
  type PostgresPlatformState,
  type PostgresWorkQueue,
  type PostgresWorkQueueOptions,
} from "@openclaw-enterprise/occ";

type BoundQueue = Pick<PostgresWorkQueue, keyof PostgresWorkQueue>;

function checkedKind(error: AuthorizationDeniedError, claim: ClaimedWork) {
  const grant = error.checkedPrincipalId === claim.actorId ? error.authorization : undefined;
  if (!grant) {
    return undefined;
  }
  const kind = grant.resource.kind;
  if (
    grant.action !== "create" ||
    grant.resource.id !== claim.namespaceId ||
    grant.resource.namespaceId !== claim.namespaceId ||
    (kind !== "agent" && kind !== "configuration")
  ) {
    throw new Error("Unexpected Gateway gate grant scope.");
  }
  return kind;
}

/** A successful return permits the initial caller to patch the observed gate.
 * An observation alone is spent custody evidence, not a continuation. */
export async function authorizeObservedGatewayGate(
  state: PostgresPlatformState,
  options: PostgresWorkQueueOptions,
  claim: ClaimedWork,
  observed: ReleasedGatewayInspection,
  authorize: (unit: PlatformUnitOfWork, queue: BoundQueue) => Promise<void>,
): Promise<void> {
  // Commit this first: a Native IAM outage can abort its entire transaction.
  // A crash on either side of the decision leaves recovery cleanup-only.
  await state.transactWithQueue(
    (_unit, queue) => queue.recordGatewayRelease(claim, observed),
    options,
  );
  let outage: DependencyUnavailableError | undefined;
  let denied: AuthorizationDeniedError | undefined;
  try {
    denied = await state.transactWithQueue(async (unit, queue) => {
      try {
        await authorize(unit, queue);
      } catch (error) {
        if (error instanceof DependencyUnavailableError) {
          outage = error;
          throw error;
        }
        if (!(error instanceof AuthorizationDeniedError)) {
          throw error;
        }
        // Non-grant admission refusals carry no denial evidence. A real grant
        // decision must identify the initiating actor and exact Namespace action.
        const kind = checkedKind(error, claim);
        await queue.retainGatewayRefusal(
          claim,
          "GATEWAY_VERSION_CREATE_AUTHORIZATION",
          kind,
          kind === undefined ? undefined : error.evidence,
        );
        return error;
      }
      return undefined;
    }, options);
  } catch (error) {
    if (error !== outage || !(error instanceof DependencyUnavailableError)) {
      throw error;
    }
    // Never classify a lease loss or an uncertain COMMIT as the IAM outage.
    // The original observed identity, token and unexpired lease are required.
    await state.transactWithQueue(
      (_unit, queue) => queue.retainGatewayRefusal(claim, "GATEWAY_VERSION_DEPENDENCY_UNAVAILABLE"),
      options,
    );
    throw error;
  }
  // Throw only after the refused decision and its exact facts committed.
  if (denied !== undefined) {
    throw denied;
  }
}
