import type { CREDENTIAL_WITHDRAWAL_TARGET, ControllerWork } from "../controller-work.ts";
import type { AgentDeploymentWorkReader } from "./agent-reads.ts";

interface PlatformOperationBase {
  readonly action: "reconcile";
  readonly namespaceId: string;
  readonly resourceId: string;
  readonly actorId: string;
}

type NamespaceOperation = PlatformOperationBase & {
  readonly kind: "namespace";
  readonly target: "ready" | "deleted";
};

type DeployRevision = PlatformOperationBase & {
  readonly kind: "agent_revision";
  readonly target?: never;
};

/** Remove credential access while the revision stays active. */
type WithdrawRevisionCredentials = PlatformOperationBase & {
  readonly kind: "agent_revision";
  readonly target: typeof CREDENTIAL_WITHDRAWAL_TARGET;
  readonly operationId: string;
};

type UpdateAgent = PlatformOperationBase & {
  readonly kind: "agent";
  readonly target: "stopped" | "sandbox_policy";
  readonly operationId: string;
};

/** Deleting an Agent retires every revision it owns. */
type DeleteAgent = PlatformOperationBase & {
  readonly kind: "agent";
  readonly target: "deleted";
  readonly operationId?: never;
};

export type AgentOperation =
  DeployRevision | WithdrawRevisionCredentials | UpdateAgent | DeleteAgent;
export type PlatformOperation = NamespaceOperation | AgentOperation;

export interface PlatformOperationReadRepository extends AgentDeploymentWorkReader {
  list(): Promise<readonly Readonly<PlatformOperation>[]>;
  /**
   * `list()` without finished deployment work for a revision under its own reconcile key.
   * That work cannot change a deployment inventory, so its history is never read. Other work
   * is returned in `list()` order, including rows that need a refusal.
   */
  listUnsettledOperations(): Promise<readonly Readonly<PlatformOperation>[]>;
  /** True while credential withdrawal work for the revision is queued or claimed. */
  hasOutstandingCredentialWithdrawalWork(namespaceId: string, revisionId: string): Promise<boolean>;
}

export interface PlatformOperationRepository extends PlatformOperationReadRepository {
  append(operation: PlatformOperation, requestId?: string): Promise<void>;
  enqueueGatewayVersionCheck(
    input: Pick<ControllerWork, "namespaceId" | "actorId" | "idempotencyKey"> & {
      readonly backupVersion: string;
      readonly gatewayImageDigest: string;
    },
    requestId?: string,
  ): Promise<ControllerWork>;
  /**
   * Requeue the exact deleting Agent's terminal teardown initiated by
   * `initiatingActorId`, assigning it to `actorId` (the same actor for a plain
   * retry, another for a takeover).
   */
  retryFailedAgentDeletion(
    namespaceId: string,
    agentId: string,
    initiatingActorId: string,
    actorId: string,
  ): Promise<boolean>;
  /**
   * Requeue the exact deleting Namespace's terminal teardown initiated by
   * `initiatingActorId`, assigning it to `actorId` (the same actor for a plain
   * retry, another for a takeover).
   */
  retryFailedNamespaceDeletion(
    namespaceId: string,
    initiatingActorId: string,
    actorId: string,
  ): Promise<boolean>;
  /**
   * Makes the revision's queued credential withdrawal work claimable now instead of at its
   * scheduled time. Claimed work is left alone. True when any queued work was waiting.
   */
  expediteCredentialWithdrawalWork(namespaceId: string, revisionId: string): Promise<boolean>;
}
