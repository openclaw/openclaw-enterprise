import type { agentWorkloadAssignments } from "./postgres-schema.ts";
import type { PostgresQueryClient } from "./postgres-work-queue.ts";

export interface WorkloadAgent {
  readonly agentId: string;
  readonly namespaceId: string;
  readonly principalId: string;
  readonly revisionId: string;
}

export type WorkloadAssignment = Readonly<
  Omit<typeof agentWorkloadAssignments.$inferSelect, "state">
>;

// Use the admitted revision. Edits to the Agent draft do not change who is running.
const eligible = `FROM occ.agents a
  JOIN occ.namespaces n ON n.id = a.namespace_id
  JOIN occ.agent_revisions r ON (r.namespace_id, r.agent_id, r.id) =
    (a.namespace_id, a.id, a.active_revision_id)
  LEFT JOIN occ.agent_workload_assignments b ON b.agent_id = a.id
    AND b.revision_id = r.id AND b.state <> 'retired'
  WHERE n.deleted_at IS NULL AND n.status = 'ready' AND n.existing_namespace IS NULL
    AND a.status = 'active' AND a.desired_runtime_state = 'running'
    AND r.admitted_spec->>'sandbox_driver_id' = $1
    AND r.admitted_spec #>> '{harness,id}' = 'codex'
    AND r.admitted_spec #>> '{harness,mode}' = 'dedicated'`;

const agent = `a.id AS "agentId", a.namespace_id AS "namespaceId",
  a.service_principal_id AS "principalId", r.id AS "revisionId"`;

export function postgresAgentWorkloads(db: PostgresQueryClient, sandboxDriverId: string) {
  return {
    async candidates(after: string, includeActive: boolean) {
      const result = await db.query(
        `SELECT ${agent}, b.spiffe_id AS "spiffeId", b.state ${eligible}
         AND a.id > $2 AND ($3 OR b.state IS DISTINCT FROM 'active') ORDER BY a.id LIMIT 50`,
        [sandboxDriverId, after, includeActive],
      );
      return result.rows as (WorkloadAgent & {
        spiffeId: string | null;
        state: "pending" | "active" | null;
      })[];
    },

    async assignment(spiffeId: string, state: "pending" | "active") {
      const { rows } = await db.query(
        `SELECT ${agent}, b.spiffe_id AS "spiffeId", b.workload_uid AS "workloadUid",
          b.supervisor_uid AS "supervisorUid", b.sandbox_id AS "sandboxId",
          b.sandbox_uid AS "sandboxUid", b.generation, b.node_name AS "nodeName", b.destination
         ${eligible} AND b.spiffe_id = $2 AND b.state = $3`,
        [sandboxDriverId, spiffeId, state],
      );
      return rows.length === 1 ? (rows[0] as WorkloadAgent & WorkloadAssignment) : undefined;
    },

    async reserve(ref: WorkloadAssignment) {
      await db.query(
        `INSERT INTO occ.agent_workload_assignments
           (spiffe_id, agent_id, revision_id, workload_uid, supervisor_uid,
            sandbox_id, sandbox_uid, generation, node_name, destination)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) ON CONFLICT DO NOTHING`,
        [
          ref.spiffeId,
          ref.agentId,
          ref.revisionId,
          ref.workloadUid,
          ref.supervisorUid,
          ref.sandboxId,
          ref.sandboxUid,
          ref.generation,
          ref.nodeName,
          ref.destination,
        ],
      );
    },

    async activate(spiffeId: string, validUntil: Date) {
      const changed = await db.query(
        `UPDATE occ.agent_workload_assignments SET state = 'active'
         WHERE spiffe_id = $1 AND state = 'pending' AND clock_timestamp() < $2`,
        [spiffeId, validUntil],
      );
      return changed.rowCount === 1;
    },

    async retire(spiffeId: string) {
      await db.query(
        `UPDATE occ.agent_workload_assignments SET state = 'retired'
         WHERE spiffe_id = $1 AND state <> 'retired'`,
        [spiffeId],
      );
    },
  };
}
