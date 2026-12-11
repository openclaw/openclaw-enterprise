import type { CredentialPolicyReductionState } from "./credential-policy-reduction.ts";
import type {
  CredentialSource,
  CredentialWithdrawal,
  EgressInstallation,
  EgressMaterialEvidence,
  InferenceCredentialSource,
  InferenceExchange,
} from "@openclaw-enterprise/contracts";

/** Allow deployment to save its first reference, or interrupted registration to finish. */
export const GIT_SOURCE_GRACE_MS = 5 * 60_000;

export type StoredCredentialWithdrawal = CredentialWithdrawal;

export interface CredentialSourceReadRepository {
  listCredentialPolicyReductions(
    namespaceId: string,
    revisionId: string,
  ): Promise<readonly CredentialPolicyReductionState[]>;
  isEgressMaterialRejected(evidence: EgressMaterialEvidence): Promise<boolean>;
  findEgressInstallation(
    senderId: string,
    sandboxId: string,
  ): Promise<Readonly<EgressInstallation> | undefined>;

  findRevisionEgressInstallation(
    namespaceId: string,
    revisionId: string,
  ): Promise<Readonly<EgressInstallation> | undefined>;

  findCredentialSource(
    namespaceId: string,
    credentialSourceId: string,
  ): Promise<Readonly<CredentialSource> | undefined>;
  /** Namespace inventory for every Source owner. Callers enforce resource authorization. */
  listCredentialSources(namespaceId: string): Promise<readonly Readonly<CredentialSource>[]>;
  /** Page across ready Namespaces by Source ID for maintenance by the selected owner. */
  scanReadyTokenServiceSourceIds(
    type: CredentialSource["type"],
    tokenServiceInstanceId: string,
    limit: number,
    afterId?: string,
  ): Promise<readonly { namespaceId: string; id: string }[]>;
  findCredentialWithdrawal(
    namespaceId: string,
    revisionId: string,
    credentialSourceId: string,
  ): Promise<Readonly<StoredCredentialWithdrawal> | undefined>;
  listCredentialWithdrawals(
    namespaceId: string,
    revisionId: string,
  ): Promise<readonly Readonly<StoredCredentialWithdrawal>[]>;
}

export type CredentialSourceBlockingReference = "reference" | "withdrawal_work";

type DispatchProfile = { readonly kind: "dispatch-profile" };
type ConfirmProfile = {
  readonly kind: "confirm-profile";
  readonly profileName: string;
  readonly profileVersion: string;
};
type DispatchProvider = { readonly kind: "dispatch-provider" };
type ConfirmProvider = {
  readonly kind: "confirm-provider";
  readonly providerId: string;
  readonly providerVersion: string;
};
type ConfirmExchange = { readonly kind: "confirm-exchange"; readonly exchange: InferenceExchange };
export type InferenceEnrollmentStep =
  DispatchProfile | ConfirmProfile | DispatchProvider | ConfirmProvider | ConfirmExchange;

export interface CredentialSourceRepository extends CredentialSourceReadRepository {
  /** Dispatch only after this transaction commits successfully. A conflict never permits a retry. */
  advanceInferenceEnrollment(
    expected: InferenceCredentialSource,
    step: InferenceEnrollmentStep,
  ): Promise<InferenceCredentialSource | undefined>;
  requestOAuthRevocation(namespaceId: string, sourceId: string, principalId: string): Promise<void>;
  confirmOAuthRevocation(namespaceId: string, sourceId: string, at: string): Promise<void>;
  rejectEgressMaterial(evidence: EgressMaterialEvidence): Promise<void>;
  recordEgressInstallation(installation: EgressInstallation): Promise<void>;
  retireEgressInstallation(namespaceId: string, revisionId: string): Promise<void>;
  saveCredentialPolicyReduction(
    namespaceId: string,
    revisionId: string,
    sourceId: string,
    expected: CredentialPolicyReductionState | undefined,
    next: CredentialPolicyReductionState,
  ): Promise<boolean>;
  lockCredentialSource(
    namespaceId: string,
    credentialSourceId: string,
  ): Promise<Readonly<CredentialSource> | undefined>;
  /** Deployment-owned Git Sources can be retired after their final reference clears. */
  listDueGitSources(
    instanceId: string,
    now: string,
    limit: number,
  ): Promise<readonly { namespaceId: string; id: string }[]>;
  /** Extend a deployment reservation, or claim a due check under the Namespace and Source locks. */
  deferGitSourceCleanup(
    namespaceId: string,
    id: string,
    next: string,
    dueBy?: string,
  ): Promise<boolean>;
  createCredentialSource(
    source: CredentialSource,
    deployment?: boolean,
  ): Promise<Readonly<CredentialSource>>;
  /** Moves a registering source to `ready` after the owner confirms registration. */
  markCredentialSourceReady(
    namespaceId: string,
    credentialSourceId: string,
  ): Promise<Readonly<CredentialSource> | undefined>;
  updateCredentialSourceConfig(
    namespaceId: string,
    credentialSourceId: string,
    config: Readonly<Record<string, string>>,
  ): Promise<Readonly<CredentialSource> | undefined>;
  /** Moves a registering or ready source to `deleting`; the record stays until the gateway copy is gone. */
  markCredentialSourceDeleting(
    namespaceId: string,
    credentialSourceId: string,
  ): Promise<Readonly<CredentialSource> | undefined>;
  deleteCredentialSource(namespaceId: string, credentialSourceId: string): Promise<boolean>;
  /** True while an Agent draft, revision, deployment, or queued/running provisioning references the source. */
  hasReferences(namespaceId: string, credentialSourceId: string): Promise<boolean>;
  /**
   * What keeps the source from being deleted: `reference` while an Agent draft, active
   * revision, or pending deployment references it, which wins over `withdrawal_work`, a
   * withdrawal attempt or retry series still queued or running for a revision that holds it.
   */
  findBlockingReference(
    namespaceId: string,
    credentialSourceId: string,
  ): Promise<CredentialSourceBlockingReference | undefined>;
  /** Records a pending withdrawal, or returns the existing one for the same revision and source. */
  requestCredentialWithdrawal(
    withdrawal: CredentialWithdrawal,
  ): Promise<Readonly<CredentialWithdrawal>>;
  /**
   * Makes `requestedBy` the requester of a pending withdrawal: the principal whose
   * `agent:operate` the worker rechecks. `requestedAt` keeps the first request's time, and a
   * revoked withdrawal never changes.
   */
  reassignCredentialWithdrawal(
    namespaceId: string,
    revisionId: string,
    credentialSourceId: string,
    requestedBy: string,
  ): Promise<Readonly<CredentialWithdrawal> | undefined>;
  /** Records the worker's latest outcome code on a pending withdrawal. */
  recordCredentialWithdrawalAttempt(
    namespaceId: string,
    revisionId: string,
    credentialSourceId: string,
    attempt: { readonly reason: string; readonly at: string },
  ): Promise<Readonly<CredentialWithdrawal> | undefined>;
  /** Moves a pending withdrawal to `revoked`; a revoked withdrawal never changes again. */
  markCredentialWithdrawalRevoked(
    namespaceId: string,
    revisionId: string,
    credentialSourceId: string,
    completedAt: string,
  ): Promise<Readonly<CredentialWithdrawal> | undefined>;
}
