import { randomUUID } from "node:crypto";

import type { AgentScope } from "../ports/agent-audit.ts";
import { withAuditClient, type PostgresPool } from "./postgres-audit-client.ts";
import { decodeQueryRows, text, timestamp, timestampDate } from "./postgres-row-helpers.ts";
import type { PostgresQueryClient } from "./postgres-work-queue.ts";

export interface AuditOtlpClaim extends AgentScope {
  readonly principalId: string;
  readonly leaseId: string;
  readonly items: readonly {
    id: string;
    attempts: number;
    sending: boolean;
    current: boolean;
  }[];
}

export type AuditOtlpEvent = Awaited<ReturnType<typeof prepareAuditOtlp>>[number];

export interface AuditOtlpSettlement {
  readonly sent: readonly string[];
  readonly retry?: readonly string[];
  readonly retryDelayMs?: number;
  readonly receiverDelayMs?: number;
  readonly accepted?: boolean;
  readonly rejected?: number;
  readonly unconfirmed?: number;
  readonly failed?: boolean;
}

const metadataCurrent = `
  (p.retention_days IS NULL OR e.occurred_at >= clock_timestamp() - make_interval(days => p.retention_days))
  AND NOT EXISTS (
    SELECT 1 FROM occ.deleted_agents d WHERE d.namespace_id = a.namespace_id
      AND d.agent_id = a.agent_id AND d.audit_disposition IN ('delete_requested','deleted')
  )`;

const receiverPaused = `EXISTS (
  SELECT FROM occ.audit_otlp_pauses
  WHERE destination_id = $2 AND retry_at > statement_timestamp()
)`;

const leaseDeadline = "clock_timestamp() + interval '30 seconds'";

/** PostgreSQL owns delivery references and leases. Each operation releases its client before I/O. */
export function createPostgresAuditOtlp(
  pool: PostgresPool,
  installationId: string,
  destinationId: string,
) {
  async function query(sql: string, values: readonly unknown[]) {
    return withAuditClient(pool, AbortSignal.timeout(2_000), ({ client }) =>
      client.query(sql, values),
    );
  }

  return {
    async claim(): Promise<AuditOtlpClaim | undefined> {
      const leaseId = randomUUID();
      const result = await query(
        `WITH next AS (
           SELECT q.approval_id, a.id IS NULL AS revoked
           FROM occ.audit_otlp_outbox q
           LEFT JOIN occ.audit_otlp_approvals a ON a.id = q.approval_id
           WHERE q.available_at <= clock_timestamp()
             AND (a.id IS NULL OR
                  (a.installation_id = $1 AND a.destination_id = $2 AND NOT ${receiverPaused}))
           ORDER BY q.available_at, q.slot LIMIT 1 FOR UPDATE OF q SKIP LOCKED
         ), batch AS (
           SELECT q.slot, next.revoked FROM occ.audit_otlp_outbox q JOIN next USING (approval_id)
           WHERE q.available_at <= clock_timestamp()
           ORDER BY q.available_at, q.slot LIMIT 32 FOR UPDATE OF q SKIP LOCKED
         ), revoked AS (
           DELETE FROM occ.audit_otlp_outbox q USING batch
           WHERE q.slot = batch.slot AND batch.revoked
         ), claimed AS (
           UPDATE occ.audit_otlp_outbox q SET lease_id = $3, available_at = ${leaseDeadline}
           FROM batch WHERE q.slot = batch.slot AND NOT batch.revoked
           RETURNING q.approval_id, q.event_id, q.attempts, q.sending
         )
         SELECT a.namespace_id, a.agent_id, a.principal_id, c.event_id, c.attempts, c.sending,
                (${metadataCurrent}) AS current
         FROM claimed c JOIN occ.audit_otlp_approvals a ON a.id = c.approval_id
         JOIN occ.audit_events e ON e.id = c.event_id
         LEFT JOIN occ.audit_metadata_retention_policy p ON p.installation_id = a.installation_id`,
        [installationId, destinationId, leaseId],
      );
      const rows = decodeQueryRows(result);
      const [row] = rows;
      if (row === undefined) {
        return undefined;
      }
      return {
        leaseId,
        installationId,
        namespaceId: text(row, "namespace_id"),
        agentId: text(row, "agent_id"),
        principalId: text(row, "principal_id"),
        items: rows.map((item) => ({
          id: text(item, "event_id"),
          // Only settled retries spend the budget. IAM can outlast a lease.
          attempts: Number(item.attempts) + 1,
          sending: item.sending === true,
          current: item.current === true,
        })),
      };
    },

    async settle(claim: AuditOtlpClaim, settlement: AuditOtlpSettlement): Promise<void> {
      await query(
        `WITH paused AS (
           INSERT INTO occ.audit_otlp_pauses AS p (destination_id, retry_at)
           SELECT $9, clock_timestamp() + ($10::int * interval '1 millisecond')
           WHERE $10 > 0
           ON CONFLICT (destination_id) DO UPDATE SET retry_at = greatest(p.retry_at, excluded.retry_at)
         ), expired AS (
           DELETE FROM occ.audit_otlp_pauses
           WHERE $10 = 0 AND retry_at <= statement_timestamp()
         ), retried AS (
           UPDATE occ.audit_otlp_outbox SET lease_id = NULL, sending = false, attempts = attempts + 1,
             available_at = clock_timestamp() + ($3::int * interval '1 millisecond')
           WHERE lease_id = $1 AND event_id = ANY($2::text[]) RETURNING 1
         ), removed AS (
           DELETE FROM occ.audit_otlp_outbox WHERE lease_id = $1 AND NOT (event_id = ANY($2::text[]))
           RETURNING event_id
         )
         UPDATE occ.audit_otlp_health SET
           failed_requests = failed_requests + CASE WHEN $4 THEN 1 ELSE 0 END,
           rejected_events = rejected_events + $5::bigint,
           unconfirmed_events = unconfirmed_events + $6::bigint,
           latest_acceptance = CASE WHEN $7 THEN clock_timestamp() ELSE latest_acceptance END
         WHERE EXISTS (SELECT 1 FROM retried)
            OR EXISTS (SELECT 1 FROM removed WHERE event_id = ANY($8::text[]))`,
        [
          claim.leaseId,
          settlement.retry ?? [],
          settlement.retryDelayMs ?? 0,
          settlement.failed ?? false,
          settlement.rejected ?? 0,
          settlement.unconfirmed ?? 0,
          settlement.accepted ?? false,
          settlement.sent,
          destinationId,
          settlement.receiverDelayMs ?? 0,
        ],
      );
    },

    async health() {
      const result = await query(
        `SELECT backlog, greatest(0, floor(extract(epoch FROM clock_timestamp() - oldest))) AS lag_seconds,
           (SELECT CASE WHEN is_called THEN last_value ELSE 0 END
             FROM occ.audit_otlp_overloaded_writes) AS overloaded_writes,
           failed_requests, rejected_events, unconfirmed_events, latest_acceptance
         FROM occ.audit_otlp_health,
           (SELECT count(*) AS backlog, min(enqueued_at) AS oldest FROM occ.audit_otlp_outbox) q`,
        [],
      );
      const [row] = decodeQueryRows(result);
      if (row === undefined) {
        throw new Error("Audit export health is unavailable");
      }
      return {
        backlog: Number(row.backlog),
        lagSeconds: Number(row.lag_seconds),
        overloadedWrites: Number(row.overloaded_writes),
        failedRequests: Number(row.failed_requests),
        rejectedEvents: Number(row.rejected_events),
        unconfirmedEvents: Number(row.unconfirmed_events),
        ...(row.latest_acceptance === null
          ? {}
          : { latestAcceptance: timestamp(row, "latest_acceptance") }),
      };
    },
  };
}

/**
 * Renew only the lease we still own after IAM. A locked approval or a new
 * receiver pause returns unsent work to the queue before settlement.
 */
export async function prepareAuditOtlp(
  query: PostgresQueryClient["query"],
  claim: AuditOtlpClaim,
  destinationId: string,
  ids: readonly string[],
) {
  const result = await query(
    `WITH gate AS (
         SELECT ${receiverPaused} OR NOT occ.hold_audit_otlp_approval($1) AS blocked
       ), deferred AS (
         UPDATE occ.audit_otlp_outbox q SET lease_id = NULL, available_at = clock_timestamp()
         WHERE q.lease_id = $1 AND q.event_id = ANY($7::text[]) AND NOT q.sending
           AND (SELECT blocked FROM gate)
       ), marked AS (
         UPDATE occ.audit_otlp_outbox q SET sending = true, available_at = ${leaseDeadline}
         FROM occ.audit_otlp_approvals a
         JOIN occ.audit_events e ON e.namespace_id = a.namespace_id
         LEFT JOIN occ.audit_metadata_retention_policy p ON p.installation_id = a.installation_id
         WHERE q.approval_id = a.id AND q.event_id = e.id AND q.lease_id = $1
           AND NOT q.sending AND q.event_id = ANY($7::text[])
           AND NOT (SELECT blocked FROM gate)
           AND a.installation_id = $3 AND a.destination_id = $2 AND a.namespace_id = $4
           AND a.agent_id = $5 AND a.principal_id = $6
           AND (${metadataCurrent})
           -- The Agent is locked by holdAgentAuditResource. NULL forbids fallback to details.agentId.
           AND occ.audit_agent_owner(e.namespace_id, e.resource_kind, e.resource_id, NULL) = a.agent_id
         RETURNING e.id, e.occurred_at, e.action, e.kind, e.resource_kind, e.resource_id, e.outcome
       )
       SELECT * FROM marked ORDER BY occurred_at, id`,
    [
      claim.leaseId,
      destinationId,
      claim.installationId,
      claim.namespaceId,
      claim.agentId,
      claim.principalId,
      ids,
    ],
  );
  return decodeQueryRows(result).map((row) => ({
    id: text(row, "id"),
    occurredAt: timestampDate(row, "occurred_at"),
    action: text(row, "action"),
    kind: text(row, "kind"),
    resourceKind: text(row, "resource_kind"),
    resourceId: text(row, "resource_id"),
    outcome: text(row, "outcome"),
  }));
}
