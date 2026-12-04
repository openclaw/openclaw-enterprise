import type { SealedAuditContent } from "@openclaw-enterprise/audit";
import type {
  AgentAuditEntry,
  AgentAuditMessageLink,
  IAMDriver,
} from "@openclaw-enterprise/contracts";

export interface AgentAuditSelection {
  readonly projectionVersion?: 5 | 6;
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
}
