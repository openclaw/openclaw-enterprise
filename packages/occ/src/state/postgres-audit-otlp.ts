import { randomUUID } from "node:crypto";

import {
  decodeQueryRows,
  text,
  timestamp,
  withAuditClient,
  type PostgresPool,
} from "./postgres-audit-client.ts";
import type { PostgresQueryClient } from "./postgres-work-queue.ts";

interface AuditOtlpScope {
  readonly installationId: string;
  readonly namespaceId: string;
  readonly agentId: string;
  readonly principalId: string;
}

export interface AuditOtlpClaim extends AuditOtlpScope {
  readonly leaseId: string;
  readonly items: readonly {
    id: string;
    attempts: number;
    sending: boolean;
    current: boolean;
  }[];
}

export interface AuditOtlpEvent {
  readonly id: string;
  readonly occurredAt: Date;
  readonly action: string;
  readonly kind: string;
  readonly resourceKind: string;
  readonly resourceId: string;
  readonly outcome: string;
}

export interface AuditOtlpSettlement {
  readonly sent: readonly string[];
  readonly retry?: readonly string[];
  readonly retryDelayMs?: number;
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
           SELECT q.approval_id FROM occ.audit_otlp_outbox q
           JOIN occ.audit_otlp_approvals a ON a.id = q.approval_id
           WHERE a.installation_id = $1 AND a.destination_id = $2
             AND q.available_at <= clock_timestamp()
           ORDER BY q.available_at, q.slot LIMIT 1 FOR UPDATE OF q SKIP LOCKED
         ), batch AS (
           SELECT q.slot FROM occ.audit_otlp_outbox q JOIN next USING (approval_id)
           WHERE q.available_at <= clock_timestamp()
           ORDER BY q.available_at, q.slot LIMIT 32 FOR UPDATE OF q SKIP LOCKED
         ), claimed AS (
           UPDATE occ.audit_otlp_outbox q SET lease_id = $3,
             available_at = clock_timestamp() + interval '30 seconds', attempts = attempts + 1
           FROM batch WHERE q.slot = batch.slot RETURNING q.approval_id, q.event_id, q.attempts, q.sending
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
          attempts: Number(item.attempts),
          sending: item.sending === true,
          current: item.current === true,
        })),
      };
    },

    async settle(claim: AuditOtlpClaim, settlement: AuditOtlpSettlement): Promise<void> {
      await query(
        `WITH retried AS (
           UPDATE occ.audit_otlp_outbox SET lease_id = NULL, sending = false,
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
         WHERE (SELECT count(*) FROM retried) > 0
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
        ],
      );
    },

    async health() {
      const result = await query(
        `SELECT (SELECT count(*) FROM occ.audit_otlp_outbox) AS backlog,
           coalesce((SELECT greatest(0, floor(extract(epoch FROM clock_timestamp() - min(enqueued_at))))
                     FROM occ.audit_otlp_outbox), 0) AS lag_seconds,
           (SELECT CASE WHEN is_called THEN last_value ELSE 0 END
             FROM occ.audit_otlp_overloaded_writes) AS overloaded_writes,
           failed_requests, rejected_events, unconfirmed_events, latest_acceptance
         FROM occ.audit_otlp_health`,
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

/** Commit delivery intent with the final locked IAM and evidence checks, before transmitting. */
export async function prepareAuditOtlp(
  query: PostgresQueryClient["query"],
  claim: AuditOtlpClaim,
  destinationId: string,
  ids: readonly string[],
): Promise<AuditOtlpEvent[]> {
  const result = await query(
    `WITH eligible AS (
         SELECT q.slot, e.id, e.occurred_at, e.action, e.kind, e.resource_kind, e.resource_id, e.outcome
         FROM occ.audit_otlp_outbox q
         JOIN occ.audit_otlp_approvals a ON a.id = q.approval_id
         JOIN occ.audit_events e ON e.id = q.event_id AND e.namespace_id = a.namespace_id
         LEFT JOIN occ.audit_metadata_retention_policy p ON p.installation_id = a.installation_id
         WHERE q.lease_id = $1 AND NOT q.sending AND q.event_id = ANY($7::text[])
           AND q.available_at > clock_timestamp() + interval '6 seconds'
           AND a.installation_id = $2 AND a.destination_id = $3 AND a.namespace_id = $4
           AND a.agent_id = $5 AND a.principal_id = $6
           AND (${metadataCurrent})
           AND ((e.resource_kind = 'agent' AND e.resource_id = a.agent_id AND (
                 EXISTS (SELECT 1 FROM occ.agents x WHERE x.namespace_id = a.namespace_id AND x.id = a.agent_id)
                 OR EXISTS (SELECT 1 FROM occ.deleted_agents x WHERE x.namespace_id = a.namespace_id AND x.agent_id = a.agent_id)
               )) OR (e.resource_kind = 'agent_revision' AND (
                 EXISTS (SELECT 1 FROM occ.agent_revisions r WHERE r.namespace_id = a.namespace_id
                   AND r.agent_id = a.agent_id AND r.id = e.resource_id)
                 OR EXISTS (SELECT 1 FROM occ.deleted_agent_revisions r WHERE r.namespace_id = a.namespace_id
                   AND r.agent_id = a.agent_id AND r.revision_id = e.resource_id)
               )))
         ), marked AS (
           UPDATE occ.audit_otlp_outbox q SET sending = true
           FROM eligible e WHERE q.slot = e.slot AND q.lease_id = $1
           RETURNING e.id, e.occurred_at, e.action, e.kind, e.resource_kind, e.resource_id, e.outcome
         )
         SELECT * FROM marked ORDER BY occurred_at, id`,
    [
      claim.leaseId,
      claim.installationId,
      destinationId,
      claim.namespaceId,
      claim.agentId,
      claim.principalId,
      ids,
    ],
  );
  return decodeQueryRows(result).map((row) => ({
    id: text(row, "id"),
    occurredAt: new Date(timestamp(row, "occurred_at")),
    action: text(row, "action"),
    kind: text(row, "kind"),
    resourceKind: text(row, "resource_kind"),
    resourceId: text(row, "resource_id"),
    outcome: text(row, "outcome"),
  }));
}

export type AuditOtlpOutbox = ReturnType<typeof createPostgresAuditOtlp>;
