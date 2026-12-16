import type {
  AuditContentSecret,
  AuditDeliveryHealth,
  EffectiveCapturePolicy,
  SealedAuditContent,
  VersionedPolicy,
} from "@openclaw-enterprise/audit";
import type { CaptureItem } from "../audit-capture-observer.ts";
import type {
  AgentAuditEntry,
  AgentAuditMessageLink,
  AuditEvent,
  IAMDriver,
  InstallationAuditCapturePolicy,
  NamespaceAuditCapturePolicy,
} from "@openclaw-enterprise/contracts";

export type AgentScope = Readonly<{
  installationId: string;
  namespaceId: string;
  agentId: string;
}>;

export type RuntimeEvidence = Readonly<Pick<AuditEvent, "id" | "action" | "details">>;

/** Read one runtime record per selected event ID, in request order, within the exact Agent scope. */
export interface RuntimeEvidenceStore {
  read(scope: AgentScope, eventIds: readonly string[]): Promise<readonly RuntimeEvidence[]>;
}

export interface AuditPolicyRecord<T> {
  readonly version: string;
  readonly policy: T;
  readonly updatedBy?: string;
  readonly updatedAt?: string;
}

export interface AgentAuditSelection {
  readonly projectionVersion?: 5 | 6;
  readonly start: string;
  readonly end: string;
  readonly limit: number;
  readonly after?: { readonly occurredAt: string; readonly id: string };
}

export interface AgentAuditDeletionJob {
  readonly agentId: string;
  readonly namespaceId: string;
  readonly requestedBy: string;
  readonly policyVersion: string;
  readonly requestedAt: string;
  readonly completedAt: string | null;
  readonly blockedReason: "LEGACY_HISTORY_INCOMPLETE" | null;
  readonly previouslyReportedCompletedAt: string | null;
}

export interface DeletedAgentAuditRecord {
  readonly agentId: string;
  readonly namespaceId: string;
  readonly name: string;
  readonly deletedByActorId: string;
  readonly deletedAt: string;
  readonly auditDisposition: "keep" | "delete_requested" | "deleted";
  readonly auditHistoryCoverage: "complete" | "legacy_incomplete";
}

export interface DeletedAgentPosition {
  readonly deletedAt: string;
  readonly agentId: string;
}

export interface AuditMetadataRetention {
  readonly retentionDays: number | null;
  readonly version: string | null;
  readonly updatedBy?: string;
  readonly updatedAt?: string;
}

export interface AuditStorageUsage {
  readonly measuredAt: string;
  readonly auditEventsRelationBytes: number | null;
  readonly descriptorsRelationBytes: number | null;
  readonly totalRelationBytes: number | null;
  readonly maxBytes: number | null;
  readonly maxBytesSource: "default" | "configured" | "unknown";
  readonly encryptedUsedBytes: number | null;
}

export interface AuditCleanupBatchHealth {
  readonly state: "unknown" | "idle" | "progressing" | "waiting" | "failed";
  readonly lastSuccessAt: string | null;
  readonly lastFailureAt: string | null;
  readonly consecutiveFailures: number;
  readonly removedRows: number | null;
}

export interface AuditCleanupHealth {
  readonly expiry: AuditCleanupBatchHealth;
  readonly purge: AuditCleanupBatchHealth;
}

/** Holds current resource and authorization state through the disclosure commit. */
export interface AgentAuditState<Unit> {
  recordDisclosure(unit: Unit, event: AuditEvent): Promise<void>;
  deliveryHealth(): AuditDeliveryHealth;
  cleanupHealth(): AuditCleanupHealth;
  metadataRetention(
    unit: Unit,
    installationId: string,
    options?: { readonly lock?: boolean },
  ): Promise<AuditMetadataRetention>;
  saveMetadataRetention(
    unit: Unit,
    installationId: string,
    actorId: string,
    retentionDays: number | null,
  ): Promise<AuditMetadataRetention>;
  recordRetentionChange(unit: Unit, event: AuditEvent): Promise<void>;
  storageUsage(unit: Unit, installationId: string): Promise<AuditStorageUsage>;
  reportPolicyObservationFailure(outcome: "lost" | "unconfirmed"): void;
  observeContent(
    event: AuditEvent,
    items: readonly CaptureItem[],
    secret: AuditContentSecret,
  ): void;
  reportContentObservationFailure(): void;
  captureMaximum(namespaceId: string): number | undefined;
  prewarm(installationId: string): Promise<void>;
  stopRefresh(): void;
  wakeLifecycle(): void;
  rememberInstallation(record: VersionedPolicy<InstallationAuditCapturePolicy>): void;
  rememberNamespace(namespaceId: string, policy: EffectiveCapturePolicy): void;
  supportsAuthorization(
    state: unknown,
    driver: IAMDriver,
    authorize: IAMDriver["authorize"],
  ): boolean;
  transact<T>(installationId: string, work: (unit: Unit) => Promise<T>): Promise<T>;
  holdNamespace(unit: Unit, namespaceId: string): Promise<boolean>;
  installationPolicy(
    unit: Unit,
    installationId: string,
  ): Promise<AuditPolicyRecord<InstallationAuditCapturePolicy>>;
  saveInstallationPolicy(
    unit: Unit,
    installationId: string,
    actorId: string,
    policy: InstallationAuditCapturePolicy,
  ): Promise<AuditPolicyRecord<InstallationAuditCapturePolicy>>;
  namespacePolicy(
    unit: Unit,
    installationId: string,
    namespaceId: string,
  ): Promise<AuditPolicyRecord<NamespaceAuditCapturePolicy> | undefined>;
  saveNamespacePolicy(
    unit: Unit,
    installationId: string,
    namespaceId: string,
    actorId: string,
    policy: NamespaceAuditCapturePolicy,
  ): Promise<void>;
  /** Eligibility for the Agent read alternative only. IAM still checks the exact resource. */
  isHumanAndActiveAgent(
    unit: Unit,
    principalId: string,
    namespaceId: string,
    agentId: string,
  ): Promise<boolean>;
  holdResource(
    unit: Unit,
    installationId: string,
    namespaceId: string,
    agentId: string,
    mode: "evidence" | "purge_request" | "purge_status",
  ): Promise<boolean>;
  historyCoverage(
    unit: Unit,
    namespaceId: string,
    agentId: string,
  ): Promise<"complete" | "legacy_incomplete" | undefined>;
  deletedAgent(
    unit: Unit,
    namespaceId: string,
    agentId: string,
  ): Promise<DeletedAgentAuditRecord | undefined>;
  deletedAgents(
    unit: Unit,
    namespaceId: string,
    after: DeletedAgentPosition | undefined,
    limit: number,
  ): Promise<readonly { record: DeletedAgentAuditRecord; position: DeletedAgentPosition }[]>;
  list(
    unit: Unit,
    namespaceId: string,
    agentId: string,
    selection: AgentAuditSelection,
  ): Promise<readonly AgentAuditEntry[]>;
  findContent(
    unit: Unit,
    namespaceId: string,
    agentId: string,
    auditEventId: string,
    ref: string,
  ): Promise<SealedAuditContent | undefined>;
  findMessageLink(
    unit: Unit,
    namespaceId: string,
    agentId: string,
    auditEventId: string,
  ): Promise<AgentAuditMessageLink | undefined>;
  requestDeletion(
    unit: Unit,
    namespaceId: string,
    agentId: string,
    actorId: string,
  ): Promise<{ job: AgentAuditDeletionJob; created: boolean }>;
  deletionStatus(
    unit: Unit,
    namespaceId: string,
    agentId: string,
  ): Promise<AgentAuditDeletionJob | undefined>;
}
