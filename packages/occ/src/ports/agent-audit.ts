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

/** File or service I/O runs after the authority transaction has released its locks. */
export interface AgentAuditReadPlan<Unit, Result> {
  load(): Promise<(unit: Unit) => Promise<AgentAuditReadStep<Unit, Result>>>;
}
export type AgentAuditReadStep<Unit, Result> =
  | { readonly kind: "ready"; readonly value: Result }
  | { readonly kind: "load"; readonly plan: AgentAuditReadPlan<Unit, Result> };

/** Holds current resource and authorization state through the disclosure commit. */
export interface AgentAuditState<Unit> {
  recordDisclosure(unit: Unit, event: AuditEvent): Promise<void>;
  deliveryHealth(): AuditDeliveryHealth;
  metadataRetention(
    unit: Unit,
    installationId: string,
  ): Promise<{
    retentionDays: number | null;
    version: string | null;
    updatedBy?: string;
    updatedAt?: string;
  }>;
  storageUsage(
    unit: Unit,
    installationId: string,
  ): Promise<{
    databaseBytes: number | null;
    auditEventsRelationBytes: number | null;
    descriptorsRelationBytes: number | null;
    totalRelationBytes: number | null;
    maxBytes: number | null;
    maxBytesSource: "default" | "configured" | "unknown";
    encryptedUsedBytes: number | null;
  }>;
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
  storageIdentity(unit: Unit, eventId: string): Promise<string | null>;
  prepareList(
    unit: Unit,
    namespaceId: string,
    agentId: string,
    selection: AgentAuditSelection,
  ): Promise<AgentAuditReadPlan<Unit, readonly AgentAuditEntry[]> | undefined>;
  prepareMessage(
    unit: Unit,
    namespaceId: string,
    agentId: string,
    eventId: string,
  ): Promise<AgentAuditReadPlan<Unit, AgentAuditMessageLink | undefined> | undefined>;
  prepareContent(
    unit: Unit,
    namespaceId: string,
    agentId: string,
    eventId: string,
    ref: string,
  ): Promise<AgentAuditReadPlan<Unit, SealedAuditContent | undefined> | undefined>;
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
