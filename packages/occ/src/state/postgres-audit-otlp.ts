import { randomUUID } from "node:crypto";

import type { AgentScope } from "../ports/agent-audit.ts";
import { capLocalTimeoutsMs, withAuditClient, type PostgresPool } from "./postgres-audit-client.ts";
import { decodeQueryRows, text, timestamp, timestampDate } from "./postgres-row-helpers.ts";
import type { PostgresQueryClient } from "./postgres-work-queue.ts";

export interface AuditOtlpClaimItem {
  readonly id: string;
  readonly action: string;
  readonly attempts: number;
  readonly sending: boolean;
  readonly current: boolean;
}

export interface AuditOtlpClaim extends AgentScope {
  readonly principalId: string;
  readonly leaseId: string;
  readonly items: readonly AuditOtlpClaimItem[];
}

export interface AuditOtlpClaimResult {
  readonly claim: AuditOtlpClaim | undefined;
  readonly drainedRevoked: boolean;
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

export interface AuditOtlpPreparedSelection<T> {
  readonly payload: T;
  readonly ids: readonly string[];
}

export interface AuditOtlpPreparedReady<T> {
  readonly status: "ready";
  readonly payload: T;
  readonly ids: readonly string[];
  readonly skippedIds?: readonly string[];
}

export interface AuditOtlpPreparedDeferred {
  readonly status: "deferred";
}

export interface AuditOtlpPreparedCancelled {
  readonly status: "cancelled";
}

export type AuditOtlpPrepareResult<T> =
  AuditOtlpPreparedReady<T> | AuditOtlpPreparedDeferred | AuditOtlpPreparedCancelled;

export interface AuditOtlpSettlement {
  readonly sent: readonly string[];
  readonly retry?: readonly string[];
  readonly exclude?: readonly string[];
  readonly skipLocked?: boolean;
  readonly retryDelayMs?: number;
  readonly receiverDelayMs?: number;
  readonly accepted?: boolean;
  readonly rejected?: number;
  readonly unconfirmed?: number;
  readonly failed?: boolean;
}

const metadataCurrent = `
  (p.retention_days IS NULL OR e.occurred_at >= statement_timestamp() - make_interval(days => p.retention_days))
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
  async function query(
    sql: string,
    values: readonly unknown[],
    options: {
      readonly signal?: AbortSignal;
      readonly timeoutMs: number;
      readonly lockTimeoutMs: number;
    },
  ) {
    const timeout = AbortSignal.timeout(options.timeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    return withAuditClient(pool, signal, async (lease) => {
      const { client } = lease;
      let started = false;
      let committing = false;
      try {
        await client.query("BEGIN");
        started = true;
        await capLocalTimeoutsMs(
          (statement, parameters) => client.query(statement, parameters),
          [
            ["lock_timeout", options.lockTimeoutMs],
            ["statement_timeout", Math.max(500, options.timeoutMs - 200)],
          ],
        );
        const result = await client.query(sql, values);
        committing = true;
        await client.query("COMMIT");
        committing = false;
        started = false;
        return result;
      } catch (error) {
        if (committing) {
          lease.markBroken();
        } else if (started && !lease.isReleased() && !lease.isBroken()) {
          try {
            await client.query("ROLLBACK");
          } catch {
            lease.markBroken();
          }
        }
        throw error;
      }
    });
  }

  return {
    async claim(signal?: AbortSignal): Promise<AuditOtlpClaimResult> {
      const leaseId = randomUUID();
      const result = await query(
        `WITH next AS (
           SELECT q.approval_id, a.id IS NULL AS revoked
           FROM occ.audit_otlp_outbox q
           LEFT JOIN occ.audit_otlp_approvals a ON a.id = q.approval_id
           WHERE q.available_at <= statement_timestamp()
             AND (a.id IS NULL OR
                  (a.installation_id = $1 AND a.destination_id = $2 AND NOT ${receiverPaused}))
           ORDER BY q.available_at, q.slot LIMIT 1 FOR UPDATE OF q SKIP LOCKED
         ), batch AS (
           SELECT q.slot, next.revoked FROM occ.audit_otlp_outbox q JOIN next USING (approval_id)
           WHERE q.available_at <= statement_timestamp()
           ORDER BY q.available_at, q.slot LIMIT 32 FOR UPDATE OF q SKIP LOCKED
         ), revoked AS (
           DELETE FROM occ.audit_otlp_outbox q USING batch
           WHERE q.slot = batch.slot AND batch.revoked
           RETURNING q.slot
         ), claimed AS (
           UPDATE occ.audit_otlp_outbox q SET lease_id = $3, available_at = ${leaseDeadline}
           FROM batch WHERE q.slot = batch.slot AND NOT batch.revoked
           RETURNING q.approval_id, q.event_id, q.attempts, q.sending
         )
         SELECT false AS revoked_drain,
                a.namespace_id, a.agent_id, a.principal_id,
                c.event_id, e.action, c.attempts, c.sending,
                (${metadataCurrent}) AS current
         FROM claimed c
         JOIN occ.audit_otlp_approvals a ON a.id = c.approval_id
         JOIN occ.audit_events e ON e.id = c.event_id
         LEFT JOIN occ.audit_metadata_retention_policy p ON p.installation_id = a.installation_id
         UNION ALL
         SELECT true AS revoked_drain,
                NULL::text, NULL::text, NULL::text,
                NULL::text, NULL::text, NULL::integer, NULL::boolean,
                NULL::boolean
         WHERE EXISTS (SELECT 1 FROM revoked)`,
        [installationId, destinationId, leaseId],
        { ...(signal ? { signal } : {}), timeoutMs: 2_000, lockTimeoutMs: 1_000 },
      );
      const rows = decodeQueryRows(result);
      const drainedRevoked = rows.some((item) => item.revoked_drain === true);
      const claimedRows = rows.filter((item) => item.revoked_drain !== true);
      const [row] = claimedRows;
      if (row === undefined) {
        return { claim: undefined, drainedRevoked };
      }
      return {
        drainedRevoked,
        claim: {
          leaseId,
          installationId,
          namespaceId: text(row, "namespace_id"),
          agentId: text(row, "agent_id"),
          principalId: text(row, "principal_id"),
          items: claimedRows.map((item) => ({
            id: text(item, "event_id"),
            action: text(item, "action"),
            // Only settled retries spend the budget. IAM can outlast a lease.
            attempts: Number(item.attempts) + 1,
            sending: item.sending === true,
            current: item.current === true,
          })),
        },
      };
    },

    async release(claim: AuditOtlpClaim, ids: readonly string[], prepared = false): Promise<void> {
      if (ids.length === 0) {
        return;
      }
      // Release uses its own bounded deadline independent of shutdown signal so
      // a stopping worker does not abandon a leased row mid-commit.
      await query(
        `WITH targets AS (
           SELECT slot FROM occ.audit_otlp_outbox
           WHERE lease_id = $1 AND event_id = ANY($2::text[])
           ORDER BY slot
           FOR UPDATE ${prepared ? "" : "SKIP LOCKED"}
         )
         UPDATE occ.audit_otlp_outbox q
         SET lease_id = NULL, sending = false, available_at = clock_timestamp()
         FROM targets
         WHERE q.slot = targets.slot`,
        [claim.leaseId, ids],
        { timeoutMs: 5_000, lockTimeoutMs: 2_000 },
      );
    },

    async settle(claim: AuditOtlpClaim, settlement: AuditOtlpSettlement): Promise<void> {
      const skipLocked = settlement.skipLocked === true;
      const lockClause = skipLocked ? "FOR UPDATE SKIP LOCKED" : "FOR UPDATE";
      // Settlement uses its own bounded deadline independent of shutdown signal so
      // an in-flight commit is never aborted mid-flight during graceful shutdown.
      await query(
        `WITH paused AS (
           INSERT INTO occ.audit_otlp_pauses AS p (destination_id, retry_at)
           SELECT $9, clock_timestamp() + ($10::int * interval '1 millisecond')
           WHERE $10 > 0
           ON CONFLICT (destination_id) DO UPDATE SET retry_at = greatest(p.retry_at, excluded.retry_at)
         ), expired AS (
           DELETE FROM occ.audit_otlp_pauses
           WHERE $10 = 0 AND retry_at <= statement_timestamp()
         ), retry_targets AS (
           SELECT slot FROM occ.audit_otlp_outbox
           WHERE lease_id = $1
             AND event_id = ANY($2::text[])
             AND NOT (event_id = ANY($11::text[]))
           ORDER BY slot ${lockClause}
         ), retried AS (
           UPDATE occ.audit_otlp_outbox q
           SET lease_id = NULL, sending = false, attempts = attempts + 1,
             available_at = clock_timestamp() + ($3::int * interval '1 millisecond')
           FROM retry_targets
           WHERE q.slot = retry_targets.slot
           RETURNING 1
         ), remove_targets AS (
           SELECT slot FROM occ.audit_otlp_outbox
           WHERE lease_id = $1
             AND NOT (event_id = ANY($2::text[]))
             AND NOT (event_id = ANY($11::text[]))
           ORDER BY slot ${lockClause}
         ), removed AS (
           DELETE FROM occ.audit_otlp_outbox q
           USING remove_targets
           WHERE q.slot = remove_targets.slot
           RETURNING q.event_id
         )
         UPDATE occ.audit_otlp_health SET
           failed_requests = failed_requests + CASE WHEN $4 THEN 1 ELSE 0 END,
           rejected_events = rejected_events + $5::bigint,
           unconfirmed_events = unconfirmed_events + CASE
             WHEN $12 THEN (SELECT count(*)::bigint FROM removed WHERE event_id = ANY($8::text[]))
             ELSE $6::bigint
           END,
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
          settlement.exclude ?? [],
          skipLocked,
        ],
        { timeoutMs: 5_000, lockTimeoutMs: 2_000 },
      );
    },

    async health(signal?: AbortSignal) {
      const result = await query(
        `SELECT backlog, greatest(0, floor(extract(epoch FROM clock_timestamp() - oldest))) AS lag_seconds,
           (SELECT CASE WHEN is_called THEN last_value ELSE 0 END
             FROM occ.audit_otlp_overloaded_writes) AS overloaded_writes,
           failed_requests, rejected_events, unconfirmed_events, latest_acceptance
         FROM occ.audit_otlp_health,
           (SELECT count(*) AS backlog, min(enqueued_at) AS oldest FROM occ.audit_otlp_outbox) q`,
        [],
        { ...(signal ? { signal } : {}), timeoutMs: 2_000, lockTimeoutMs: 1_000 },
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
 * Renew only the lease we still own after IAM and retention lock checks.
 * A locked approval or active receiver pause releases unsent work using SKIP LOCKED
 * without blocking on a pending operator revocation.
 */
export async function prepareAuditOtlp<T>(
  query: PostgresQueryClient["query"],
  claim: AuditOtlpClaim,
  destinationId: string,
  ids: readonly string[],
  selectPayload: (events: readonly AuditOtlpEvent[]) => AuditOtlpPreparedSelection<T> | undefined,
): Promise<AuditOtlpPrepareResult<T>> {
  const gateResult = await query(
    `SELECT ${receiverPaused} OR NOT occ.hold_audit_otlp_approval($1) AS blocked`,
    [claim.leaseId, destinationId],
  );
  const blocked = decodeQueryRows(gateResult)[0]?.blocked !== false;
  if (blocked) {
    await query(
      `WITH targets AS (
         SELECT slot FROM occ.audit_otlp_outbox
         WHERE lease_id = $1 AND event_id = ANY($2::text[]) AND NOT sending
         ORDER BY slot
         FOR UPDATE SKIP LOCKED
       )
       UPDATE occ.audit_otlp_outbox q
       SET lease_id = NULL, available_at = clock_timestamp()
       FROM targets
       WHERE q.slot = targets.slot`,
      [claim.leaseId, ids],
    );
    return { status: "deferred" };
  }

  const eligibleResult = await query(
    `SELECT e.id, e.occurred_at, e.action, e.kind, e.resource_kind, e.resource_id, e.outcome
     FROM occ.audit_otlp_outbox q
     JOIN occ.audit_otlp_approvals a ON a.id = q.approval_id
     JOIN occ.audit_events e ON e.id = q.event_id AND e.namespace_id = a.namespace_id
     LEFT JOIN occ.audit_metadata_retention_policy p ON p.installation_id = a.installation_id
     WHERE q.lease_id = $1
       AND NOT q.sending
       AND q.event_id = ANY($7::text[])
       AND a.installation_id = $3
       AND a.destination_id = $2
       AND a.namespace_id = $4
       AND a.agent_id = $5
       AND a.principal_id = $6
       AND (${metadataCurrent})
       -- The Agent is locked by holdAgentAuditResource. NULL forbids fallback to details.agentId.
       AND occ.audit_agent_owner(e.namespace_id, e.resource_kind, e.resource_id, NULL) = a.agent_id
     ORDER BY e.occurred_at, e.id`,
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
  const events: AuditOtlpEvent[] = decodeQueryRows(eligibleResult).map((row) => ({
    id: text(row, "id"),
    occurredAt: timestampDate(row, "occurred_at"),
    action: text(row, "action"),
    kind: text(row, "kind"),
    resourceKind: text(row, "resource_kind"),
    resourceId: text(row, "resource_id"),
    outcome: text(row, "outcome"),
  }));
  if (events.length === 0) {
    return { status: "cancelled" };
  }

  // Project and filter allowlisted metadata before committing sending = true.
  const selected = selectPayload(events);
  if (selected === undefined || selected.ids.length === 0) {
    return { status: "cancelled" };
  }

  const markedResult = await query(
    `WITH targets AS (
       SELECT slot FROM occ.audit_otlp_outbox
       WHERE lease_id = $1 AND NOT sending AND event_id = ANY($2::text[])
       ORDER BY slot
       FOR UPDATE SKIP LOCKED
     )
     UPDATE occ.audit_otlp_outbox q
     SET sending = true, available_at = ${leaseDeadline}
     FROM targets
     WHERE q.slot = targets.slot
     RETURNING q.event_id`,
    [claim.leaseId, selected.ids],
  );
  const markedIds = decodeQueryRows(markedResult).map((row) => text(row, "event_id"));
  if (markedIds.length === 0) {
    return { status: "deferred" };
  }
  if (markedIds.length !== selected.ids.length) {
    const markedSet = new Set(markedIds);
    const skippedIds = selected.ids.filter((id) => !markedSet.has(id));
    const subset = selectPayload(events.filter((event) => markedSet.has(event.id)));
    if (subset === undefined || subset.ids.length === 0) {
      await query(
        `UPDATE occ.audit_otlp_outbox
         SET lease_id = NULL, sending = false, available_at = clock_timestamp()
         WHERE lease_id = $1 AND event_id = ANY($2::text[])`,
        [claim.leaseId, markedIds],
      );
      return { status: "deferred" };
    }
    return { status: "ready", payload: subset.payload, ids: subset.ids, skippedIds };
  }
  return { status: "ready", payload: selected.payload, ids: selected.ids };
}
