import type { CredentialPolicyReductionState } from "./credential-policy-reduction.ts";
import type {
  StoredCredentialSource as CredentialSource,
  CredentialSource as CredentialServiceCredentialSource,
  CredentialWithdrawal,
  EgressInstallation,
  EgressMaterialEvidence,
  ProtectedEgressSource,
  SecretReference,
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
  scanReadyCredentialServiceSourceIds(
    type: CredentialServiceCredentialSource["type"],
    credentialServiceInstanceId: string,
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

export interface CredentialSourceRepository extends CredentialSourceReadRepository {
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
  admitEgressSource(
    namespaceId: string,
    sourceId: string,
    expectedGeneration: number,
    egress: ProtectedEgressSource,
  ): Promise<Readonly<CredentialSource> | undefined>;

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
  /**
   * Points each existing Secret input field at a replacement same-Namespace Secret. The field
   * set is fixed by the source type; only the referenced Secret IDs change.
   */
  replaceCredentialSourceSecrets(
    namespaceId: string,
    credentialSourceId: string,
    secrets: Readonly<Record<string, SecretReference>>,
  ): Promise<Readonly<CredentialSource> | undefined>;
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
