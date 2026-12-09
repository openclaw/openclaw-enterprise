import type { BackgroundAuditDelivery, SealedAuditContent } from "@openclaw-enterprise/audit";
import {
  isAgentAuditMessageLink,
  type AgentAuditEntry,
  type AgentAuditMessageLink,
  type AuditContentKind,
} from "@openclaw-enterprise/contracts";
import { PersistedStateInvalidError } from "../errors.ts";
import type {
  AgentAuditDeletionJob,
  AgentAuditSelection,
  DeletedAgentAuditRecord,
  DeletedAgentPosition,
} from "../ports/agent-audit.ts";
import {
  SELECT_AGENT_AUDIT,
  SELECT_LINKED_AUDIT_MESSAGE,
  postgresRuntimeEvidenceStore,
  projectAgentAuditRows,
} from "./postgres-agent-audit.ts";
import {
  AUDIT_RECEIPT_TIMEOUTS,
  capLocalTimeoutsMs,
  decodeQueryRows,
  text,
  timestamp,
  withAuditClient,
  type PostgresPool,
  type PostgresRow,
} from "./postgres-audit-client.ts";
import type { ArchiveRecord } from "./audit-archive-segment.ts";
import type { PostgresQueryClient } from "./postgres-work-queue.ts";

export type AuditQuery = PostgresQueryClient["query"];

export class PostgresAuditLifecycle {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private active: AbortController | undefined;
  private wakePending = false;
  private users = 0;
  private readonly auditPool: PostgresPool;
  private readonly auditDelivery: BackgroundAuditDelivery;

  constructor(auditPool: PostgresPool, auditDelivery: BackgroundAuditDelivery) {
    this.auditPool = auditPool;
    this.auditDelivery = auditDelivery;
  }

  start(): void {
    this.users++;
    this.wake();
  }

  stop(): void {
    this.users = Math.max(0, this.users - 1);
    if (this.users === 0) {
      clearTimeout(this.timer);
      this.timer = undefined;
      this.active?.abort();
    }
  }

  wake(): void {
    if (!this.users) {
      return;
    }
    if (this.active) {
      this.wakePending = true;
      return;
    }
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.runBatch(), 0);
    this.timer.unref?.();
  }

  private async runBatch(): Promise<void> {
    if (!this.users || this.active) {
      return;
    }
    this.timer = undefined;
    const controller = new AbortController();
    this.active = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(1500)]);
    let more = false;
    try {
      await withAuditClient(
        this.auditPool,
        signal,
        async (lease) => {
          const { client } = lease;
          const transaction = async (run: () => Promise<void>) => {
            try {
              await client.query("BEGIN");
              await capLocalTimeoutsMs(
                (s, p) => client.query(s, p),
                [
                  ["statement_timeout", 500],
                  ["lock_timeout", 100],
                ],
              );
              await run();
              await client.query("COMMIT");
            } catch (error) {
              if (!lease.isReleased() && !lease.isBroken()) {
                try {
                  await client.query("ROLLBACK");
                } catch {
                  lease.markBroken();
                }
              }
              if (!controller.signal.aborted) {
                this.auditDelivery.recordFailure("AUDIT_LIFECYCLE_UNAVAILABLE");
              }
              if (lease.isBroken() || signal.aborted) {
                throw error;
              }
            }
          };
          // Expiry must commit independently of a blocked purge, and vice versa.
          await transaction(async () => {
            const expired = await client.query(
              "SELECT occ.expire_audit_content(100) AS content, occ.expire_audit_metadata(100) AS metadata",
            );
            const row = expired.rows[0] as { content?: unknown; metadata?: unknown } | undefined;
            more ||= Number(row?.content ?? 0) >= 100 || Number(row?.metadata ?? 0) >= 100;
          });
          let purgeFailed = false;
          await transaction(async () => {
            const result = await client.query("SELECT occ.purge_agent_audit_batch(100) AS removed");
            purgeFailed =
              Number((result.rows[0] as { removed?: unknown } | undefined)?.removed) === -2;
            const pending = await client.query(
              "SELECT EXISTS (SELECT 1 FROM occ.agent_audit_deletion_jobs WHERE completed_at IS NULL AND blocked_reason IS NULL) AS pending",
            );
            more ||= (pending.rows[0] as { pending?: boolean } | undefined)?.pending === true;
          });
          if (purgeFailed) {
            this.auditDelivery.recordFailure("AUDIT_LIFECYCLE_UNAVAILABLE");
          }
        },
        { abortedMessage: "Audit lifecycle stopped" },
      );
    } catch {
      if (!controller.signal.aborted) {
        this.auditDelivery.recordFailure("AUDIT_LIFECYCLE_UNAVAILABLE");
      }
    } finally {
      this.active = undefined;
      if (this.users) {
        const delay = this.wakePending ? 0 : more ? 250 : 30_000;
        this.wakePending = false;
        this.timer = setTimeout(() => void this.runBatch(), delay);
        this.timer.unref?.();
      }
    }
  }
}

export async function boundAgentAuditTransaction(query: AuditQuery): Promise<void> {
  // A caller can configure a lower timeout. Keep it for this transaction too.
  await capLocalTimeoutsMs(query, [...AUDIT_RECEIPT_TIMEOUTS, ["transaction_timeout", 5000]]);
}

export async function holdAgentAuditResource(
  query: AuditQuery,
  installationId: string,
  namespaceId: string,
  agentId: string,
  mode: "evidence" | "purge_request" | "purge_status",
): Promise<boolean> {
  const namespace = await query(
    `SELECT id FROM occ.namespaces
      WHERE id = $1 AND status = 'ready' AND deleted_at IS NULL FOR SHARE NOWAIT`,
    [namespaceId],
  );
  if (namespace.rowCount !== 1) {
    return false;
  }
  const agent =
    mode === "evidence"
      ? await query(
          `SELECT id FROM occ.agents
      WHERE namespace_id = $1 AND id = $2 AND status = 'active' FOR SHARE NOWAIT`,
          [namespaceId, agentId],
        )
      : { rowCount: 0, rows: [] };
  if (agent.rowCount !== 1) {
    const deleted = await query("SELECT occ.hold_deleted_agent_audit($1,$2,$3) AS held", [
      namespaceId,
      agentId,
      mode,
    ]);
    if ((deleted.rows[0] as { held?: boolean } | undefined)?.held !== true) {
      return false;
    }
  }
  await query("SELECT occ.hold_agent_audit_policy($1)", [installationId]);
  return true;
}

export async function agentAuditHistoryCoverage(
  query: AuditQuery,
  namespaceId: string,
  agentId: string,
): Promise<"complete" | "legacy_incomplete" | undefined> {
  const result = await query(
    "SELECT audit_history_coverage FROM occ.deleted_agents WHERE namespace_id=$1 AND agent_id=$2",
    [namespaceId, agentId],
  );
  const coverage = (result.rows[0] as { audit_history_coverage?: unknown } | undefined)
    ?.audit_history_coverage;
  return coverage === "complete" || coverage === "legacy_incomplete" ? coverage : undefined;
}

function deletedAgentRecord(row: PostgresRow): DeletedAgentAuditRecord {
  const disposition = text(row, "audit_disposition");
  const coverage = text(row, "audit_history_coverage");
  if (
    !["keep", "delete_requested", "deleted"].includes(disposition) ||
    !["complete", "legacy_incomplete"].includes(coverage)
  ) {
    throw new PersistedStateInvalidError("The deleted Agent has invalid audit lifecycle state.");
  }
  return {
    agentId: text(row, "agent_id"),
    namespaceId: text(row, "namespace_id"),
    name: text(row, "name"),
    deletedByActorId: text(row, "deleted_by_actor_id"),
    deletedAt: timestamp(row, "deleted_at"),
    auditDisposition: disposition as DeletedAgentAuditRecord["auditDisposition"],
    auditHistoryCoverage: coverage as DeletedAgentAuditRecord["auditHistoryCoverage"],
  };
}

export async function findDeletedAgentAudit(
  query: AuditQuery,
  namespaceId: string,
  agentId: string,
): Promise<DeletedAgentAuditRecord | undefined> {
  const result = await query(
    "SELECT agent_id,namespace_id,name,deleted_by_actor_id,deleted_at,audit_disposition,audit_history_coverage FROM occ.deleted_agents WHERE namespace_id=$1 AND agent_id=$2",
    [namespaceId, agentId],
  );
  return result.rows[0] ? deletedAgentRecord(result.rows[0] as PostgresRow) : undefined;
}

export async function listDeletedAgentAudit(
  query: AuditQuery,
  namespaceId: string,
  after: DeletedAgentPosition | undefined,
  limit: number,
): Promise<{ record: DeletedAgentAuditRecord; position: DeletedAgentPosition }[]> {
  const result = await query(
    `SELECT agent_id,namespace_id,name,deleted_by_actor_id,deleted_at,audit_disposition,audit_history_coverage,
            to_char(deleted_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_time
       FROM occ.deleted_agents WHERE namespace_id=$1
        AND ($2::timestamptz IS NULL OR deleted_at < $2::timestamptz OR (deleted_at=$2::timestamptz AND agent_id>$3))
      ORDER BY deleted_at DESC,agent_id ASC LIMIT $4`,
    [namespaceId, after?.deletedAt ?? null, after?.agentId ?? null, limit],
  );
  return result.rows.map((value) => {
    const row = value as PostgresRow;
    const record = deletedAgentRecord(row);
    return { record, position: { deletedAt: text(row, "cursor_time"), agentId: record.agentId } };
  });
}

function deletionJob(row: PostgresRow): AgentAuditDeletionJob {
  return {
    agentId: text(row, "agent_id"),
    namespaceId: text(row, "namespace_id"),
    requestedBy: text(row, "requested_by"),
    policyVersion: text(row, "policy_version"),
    requestedAt: timestamp(row, "requested_at"),
    completedAt: row.completed_at == null ? null : timestamp(row, "completed_at"),
    blockedReason:
      row.blocked_reason === "LEGACY_HISTORY_INCOMPLETE"
        ? ("LEGACY_HISTORY_INCOMPLETE" as const)
        : null,
    previouslyReportedCompletedAt:
      row.previously_reported_completed_at == null
        ? null
        : timestamp(row, "previously_reported_completed_at"),
  };
}

export async function requestAgentAuditDeletion(
  query: AuditQuery,
  namespaceId: string,
  agentId: string,
  actorId: string,
): Promise<{ job: AgentAuditDeletionJob; created: boolean }> {
  const result = await query(
    `WITH prior AS MATERIALIZED (
       SELECT EXISTS (SELECT 1 FROM occ.agent_audit_deletion_jobs WHERE namespace_id=$1 AND agent_id=$2) AS existed
     ), requested AS MATERIALIZED (
       SELECT occ.request_agent_audit_deletion($1,$2,$3) AS job, NOT existed AS created FROM prior
     ) SELECT (job).*, created FROM requested`,
    [namespaceId, agentId, actorId],
  );
  const row = decodeQueryRows(result)[0]!;
  return { job: deletionJob(row), created: row.created === true };
}

export async function agentAuditDeletionStatus(
  query: AuditQuery,
  namespaceId: string,
  agentId: string,
): Promise<AgentAuditDeletionJob | undefined> {
  const result = await query(
    "SELECT * FROM occ.agent_audit_deletion_jobs WHERE namespace_id=$1 AND agent_id=$2",
    [namespaceId, agentId],
  );
  const row = decodeQueryRows(result)[0];
  return row ? deletionJob(row) : undefined;
}

async function projectAuditSelection(
  getInstallationId: () => Promise<string>,
  namespaceId: string,
  agentId: string,
  rows: PostgresRow[],
): Promise<AgentAuditEntry[]> {
  const installationId = await getInstallationId();
  const scope = { installationId, namespaceId, agentId };
  return projectAgentAuditRows(scope, rows, postgresRuntimeEvidenceStore(scope, rows));
}

export type AuditProjection =
  AuditQuery | { readonly query: AuditQuery; readonly records: readonly ArchiveRecord[] };

const sourceColumns =
  "id,occurred_at,kind,actor_id,action,namespace_id,resource_kind,resource_id,outcome,details";
export const archiveInput = (parameter: string) => `archive_input AS MATERIALIZED (
  SELECT x.id,x."occurredAt"::timestamptz AS occurred_at,x.kind,x."actorId" AS actor_id,x.action,
    nullif(x."namespaceId",'') AS namespace_id,x."resourceKind" AS resource_kind,x."resourceId" AS resource_id,x.outcome,
    x.details::jsonb AS details,x."agentId" AS agent_id
  FROM jsonb_to_recordset(${parameter}::jsonb) AS x(id text,"occurredAt" text,kind text,"actorId" text,action text,"namespaceId" text,"resourceKind" text,"resourceId" text,outcome text,details text,"agentId" text)
)`;

// All three selectors, including their correlated subqueries, read the same
// event and revision sources. Even a partial batch excludes every indexed copy.
function projectEvidence(
  source: AuditProjection,
  statement: string,
  parameters: readonly unknown[],
) {
  const revisions = `SELECT id FROM occ.agent_revisions WHERE namespace_id=$1 AND agent_id=$2
    UNION ALL SELECT revision_id AS id FROM occ.deleted_agent_revisions WHERE namespace_id=$1 AND agent_id=$2`;
  if (typeof source === "function") {
    return source(
      `WITH audit_source AS NOT MATERIALIZED (SELECT * FROM occ.audit_events),
      audit_revisions AS NOT MATERIALIZED (${revisions}) ${statement}`,
      parameters,
    );
  }
  const input = archiveInput(`$${parameters.length + 1}`);
  return source.query(
    `WITH ${input}, audit_source AS NOT MATERIALIZED (
      SELECT ${sourceColumns} FROM occ.audit_events e WHERE NOT EXISTS (
        SELECT 1 FROM occ.audit_archive_read_members m WHERE m.event_id=e.id)
      UNION ALL SELECT ${sourceColumns} FROM archive_input
    ), audit_revisions AS NOT MATERIALIZED (
      ${revisions}
      UNION SELECT resource_id AS id FROM archive_input
       WHERE resource_kind='agent_revision' AND namespace_id=$1 AND agent_id=$2
    ) ${statement}`,
    [...parameters, JSON.stringify(source.records)],
  );
}

export async function listAgentAuditInTransaction(
  source: AuditProjection,
  getInstallationId: () => Promise<string>,
  namespaceId: string,
  agentId: string,
  selection: AgentAuditSelection,
  subset?:
    | { readonly boundary: NonNullable<AgentAuditSelection["after"]> }
    | { readonly eventIds: readonly string[] },
): Promise<AgentAuditEntry[]> {
  const boundary = subset && "boundary" in subset ? subset.boundary : undefined;
  const result = await projectEvidence(source, SELECT_AGENT_AUDIT, [
    namespaceId,
    agentId,
    selection.start,
    selection.end,
    selection.after?.occurredAt ?? null,
    selection.after?.id ?? null,
    selection.limit + 1,
    selection.projectionVersion ?? 5,
    boundary?.occurredAt ?? null,
    boundary?.id ?? null,
    subset && "eventIds" in subset ? subset.eventIds : null,
  ]);
  return projectAuditSelection(getInstallationId, namespaceId, agentId, decodeQueryRows(result));
}

export async function findAgentAuditContent(
  source: AuditProjection,
  namespaceId: string,
  agentId: string,
  auditEventId: string,
  ref: string,
): Promise<SealedAuditContent | undefined> {
  const result = await projectEvidence(
    source,
    `SELECT d.kind,d.original_status,d.policy_version,d.ref,d.expires_at,p.key_id,p.media_type,p.sealed
    FROM occ.audit_content_descriptors d JOIN audit_source e ON e.id=d.event_id
    JOIN occ.audit_content_payloads p ON p.ref=d.ref
    WHERE d.namespace_id=$1 AND d.agent_id=$2 AND d.event_id=$3 AND d.ref=$4::uuid
      AND e.namespace_id=$1 AND e.resource_kind='agent' AND e.resource_id=$2
      AND p.installation_id=(SELECT id FROM occ.installation)
      AND d.removed_at IS NULL AND d.expires_at > clock_timestamp()`,
    [namespaceId, agentId, auditEventId, ref],
  );
  const row = result.rows[0] as
    | {
        kind: AuditContentKind;
        original_status: "captured" | "truncated" | "redacted";
        policy_version: string;
        ref: string;
        expires_at: Date;
        key_id: string;
        media_type: "text/plain" | "application/json";
        sealed: Buffer;
      }
    | undefined;
  if (!row) {
    return undefined;
  }
  return {
    descriptor: {
      kind: row.kind,
      status: row.original_status,
      capturePolicyVersion: row.policy_version,
      ref: row.ref,
    },
    keyId: row.key_id,
    mediaType: row.media_type,
    sealed: row.sealed.toString("base64"),
    expiresAt: row.expires_at.toISOString(),
  };
}

export async function findAgentAuditMessageLink(
  source: AuditProjection,
  getInstallationId: () => Promise<string>,
  namespaceId: string,
  agentId: string,
  auditEventId: string,
): Promise<AgentAuditMessageLink | undefined> {
  const result = await projectEvidence(source, SELECT_LINKED_AUDIT_MESSAGE, [
    namespaceId,
    agentId,
    auditEventId,
  ]);
  const [event] = await projectAuditSelection(
    getInstallationId,
    namespaceId,
    agentId,
    decodeQueryRows(result),
  );
  if (event === undefined) {
    return undefined;
  }
  if (!isAgentAuditMessageLink(event)) {
    throw new PersistedStateInvalidError("The saved audit message reference is invalid.");
  }
  return event;
}
