import { projectRuntimeAgentAuditDetails } from "@openclaw-enterprise/contracts";
import type { Pool, PoolClient } from "pg";

import type { AgentScope } from "../ports/agent-audit.ts";
import {
  MAX_SEGMENT_ROWS,
  recordDigest,
  sha256,
  unavailable,
  writeRuntimeSegment,
  type SegmentRow,
} from "./local-runtime-evidence.ts";
import { capLocalTimeoutsMs } from "./postgres-state.ts";

async function sourceRows(db: Pool | PoolClient, scope: AgentScope, ids: readonly string[]) {
  if (ids.length === 0 || ids.length > MAX_SEGMENT_ROWS || new Set(ids).size !== ids.length) {
    return unavailable();
  }
  const { rows } = await db.query<{ id: string; action: string; details: string }>(
    `SELECT e.id, e.action, e.details::text AS details
     FROM occ.audit_events e
     JOIN occ.agents a ON a.id = e.resource_id AND a.namespace_id = e.namespace_id
     JOIN occ.namespaces n ON n.id = a.namespace_id
     WHERE EXISTS (SELECT 1 FROM occ.installation WHERE id = $1)
       AND n.id = $2 AND n.status = 'ready' AND n.deleted_at IS NULL
       AND a.id = $3 AND a.status = 'active' AND e.resource_kind = 'agent'
       AND e.kind = 'runtime_activity' AND e.details->>'runtimeSource' IN ('openclaw','codex')
       AND e.occurred_at <= statement_timestamp() AND octet_length(e.details::text) <= 16384
       AND e.id = ANY($4::text[])
       AND NOT EXISTS (SELECT 1 FROM occ.runtime_evidence_bindings b WHERE b.event_id = e.id)
     ORDER BY e.id COLLATE "C"`,
    [scope.installationId, scope.namespaceId, scope.agentId, ids],
  );
  if (rows.length !== ids.length) {
    return unavailable();
  }
  return rows.map(({ id, action, details }) => {
    // Persist only the contract's allowlisted runtime fields. Private audit metadata,
    // unknown fields and message content never enter the segment.
    const projected = projectRuntimeAgentAuditDetails(action, JSON.parse(details));
    if (projected === undefined) {
      return unavailable();
    }
    const row: SegmentRow = {
      installation_id: scope.installationId,
      namespace_id: scope.namespaceId,
      agent_id: scope.agentId,
      event_id: id,
      action,
      details: JSON.stringify(projected.details),
    };
    return { row, source: sha256(details) };
  });
}

export async function publishRuntimeEvidence(
  pool: Pool,
  directory: string,
  batchId: string,
  scope: AgentScope,
  ids: readonly string[],
) {
  const initial = await sourceRows(pool, scope, ids);
  const identity = await writeRuntimeSegment(
    directory,
    scope,
    initial.map(({ row }) => row),
  );
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await capLocalTimeoutsMs(
      (statement, parameters) => db.query(statement, [...(parameters ?? [])]),
      [
        ["lock_timeout", 1000],
        ["statement_timeout", 3000],
        ["transaction_timeout", 5000],
      ],
    );
    await db.query("SELECT id FROM occ.namespaces WHERE id = $1 FOR SHARE", [scope.namespaceId]);
    await db.query("SELECT id FROM occ.agents WHERE namespace_id = $1 AND id = $2 FOR UPDATE", [
      scope.namespaceId,
      scope.agentId,
    ]);
    const current = await sourceRows(db, scope, ids);
    if (JSON.stringify(current) !== JSON.stringify(initial)) {
      return unavailable();
    }
    await db.query(
      `INSERT INTO occ.runtime_evidence_batches
      (id,installation_id,namespace_id,agent_id,segment_sha256,membership_sha256)
      VALUES ($1,$2,$3,$4,$5,$6)`,
      [
        batchId,
        scope.installationId,
        scope.namespaceId,
        scope.agentId,
        identity.segment,
        identity.membership,
      ],
    );
    await db.query(
      `INSERT INTO occ.runtime_evidence_bindings (batch_id,event_id,source_sha256,record_sha256)
      SELECT $1, * FROM unnest($2::text[],$3::text[],$4::text[])`,
      [
        batchId,
        current.map(({ row }) => row.event_id),
        current.map(({ source }) => source),
        current.map(({ row }) => recordDigest(row)),
      ],
    );
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    db.release();
  }
}

export async function runtimeEvidencePublicationStatus(pool: Pool, batchId: string) {
  const { rows } = await pool.query<{ retired: boolean; eventIds: string[] }>(
    `SELECT b.retired, array_agg(e.event_id ORDER BY e.event_id) AS "eventIds"
     FROM occ.runtime_evidence_batches b JOIN occ.runtime_evidence_bindings e ON e.batch_id = b.id
     WHERE b.id = $1 GROUP BY b.id`,
    [batchId],
  );
  return rows[0] ?? null;
}
