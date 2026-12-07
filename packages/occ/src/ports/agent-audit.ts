import type {
  AgentAuditEntry,
  AgentAuditMessageLink,
  AuditEvent,
  IAMDriver,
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

export interface AgentAuditSelection {
  readonly start: string;
  readonly end: string;
  readonly limit: number;
  readonly after?: { readonly occurredAt: string; readonly id: string };
}

/** Holds current resource and authorization state through the disclosure commit. */
export interface AgentAuditState<Unit> {
  supportsAuthorization(
    state: unknown,
    driver: IAMDriver,
    authorize: IAMDriver["authorize"],
  ): boolean;
  transact<T>(installationId: string, work: (unit: Unit) => Promise<T>): Promise<T>;
  holdResource(
    unit: Unit,
    installationId: string,
    namespaceId: string,
    agentId: string,
  ): Promise<boolean>;
  list(
    unit: Unit,
    namespaceId: string,
    agentId: string,
    selection: AgentAuditSelection,
  ): Promise<readonly AgentAuditEntry[]>;
  findMessageLink(
    unit: Unit,
    namespaceId: string,
    agentId: string,
    auditEventId: string,
  ): Promise<AgentAuditMessageLink | undefined>;
}
