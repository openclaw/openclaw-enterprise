import type { PostgresQueryClient } from "./postgres-work-queue.ts";
import type { agentWorkloadAssignments } from "./postgres-schema.ts";

export interface WorkloadAgent {
  readonly agentId: string;
  readonly namespaceId: string;
  readonly principalId: string;
  readonly revisionId: string;
  readonly driverId: string;
}
export type WorkloadAssignment = WorkloadAgent &
  Readonly<Omit<typeof agentWorkloadAssignments.$inferSelect, "retired">>;

const owner = "coalesce(r.admitted_spec->>'sandbox_driver_id', r.admitted_spec #>> '{compute,id}')";
const current = `FROM occ.agents a
  JOIN occ.namespaces n ON n.id = a.namespace_id
  JOIN occ.agent_revisions r ON (r.namespace_id, r.agent_id, r.id) =
    (a.namespace_id, a.id, a.active_revision_id)
  WHERE n.deleted_at IS NULL AND n.status = 'ready'
    AND a.status = 'active' AND a.desired_runtime_state = 'running'
    AND NOT (r.admitted_spec ? 'retired') AND occ.sandbox_revision_network_is_current(r.admitted_spec)`;
const fields = `a.id AS "agentId", a.namespace_id AS "namespaceId", r.id AS "revisionId",
  a.service_principal_id AS "principalId", ${owner} AS "driverId"`;

export function postgresAgentWorkloads(db: PostgresQueryClient, installationId: string) {
  return {
    async candidates(driverIds: readonly string[], after: string) {
      const { rows } = await db.query(
        `SELECT ${fields}, a.xmin::text AS version ${current}
           AND a.id > $1 AND ${owner} = ANY($2::text[])
           AND NOT EXISTS (SELECT 1 FROM occ.agent_workload_assignments w
                            WHERE w.agent_id = a.id AND NOT w.retired)
         ORDER BY a.id LIMIT 50`,
        [after, driverIds],
      );
      return rows as (WorkloadAgent & { version: string })[];
    },

    async active(id: string) {
      const { rows } = await db.query(
        `SELECT w.id, w.installation_id AS "installationId", w.instance_id AS "instanceId",
                w.workload_spiffe_id AS "workloadSpiffeId", w.provider_spiffe_id AS "providerSpiffeId",
                w.proxy_spiffe_id AS "proxySpiffeId", w.broker_spiffe_id AS "brokerSpiffeId",
                eligible.*
           FROM occ.agent_workload_assignments w
           JOIN (SELECT ${fields} ${current}) eligible
             ON (w.agent_id, w.revision_id, w.driver_id) =
                (eligible."agentId", eligible."revisionId", eligible."driverId")
          WHERE w.id = $1 AND w.installation_id = $2 AND NOT w.retired`,
        [id, installationId],
      );
      return rows.length === 1 ? (rows[0] as WorkloadAssignment) : undefined;
    },

    async enroll(assignment: WorkloadAssignment, version: string) {
      // Fence evidence collected before Stop (even Stop followed by Start of the same
      // revision). Holding the row lock also orders insertion against the retirement trigger.
      const { rows } = await db.query(
        `INSERT INTO occ.agent_workload_assignments
          (id, installation_id, agent_id, revision_id, driver_id, instance_id,
           workload_spiffe_id, provider_spiffe_id, proxy_spiffe_id, broker_spiffe_id)
         SELECT $1, $2, a.id, r.id, $5, $6, $7, $8, $9, $10 ${current}
           AND a.id = $3 AND r.id = $4 AND ${owner} = $5 AND a.xmin::text = $11
           AND NOT EXISTS (SELECT 1 FROM occ.agent_workload_assignments w
             WHERE w.workload_spiffe_id = $7
               AND (w.instance_id <> $6 OR w.agent_id <> $3 OR w.driver_id <> $5))
         FOR SHARE OF a
         ON CONFLICT DO NOTHING RETURNING id`,
        [
          assignment.id,
          installationId,
          assignment.agentId,
          assignment.revisionId,
          assignment.driverId,
          assignment.instanceId,
          assignment.workloadSpiffeId,
          assignment.providerSpiffeId,
          assignment.proxySpiffeId,
          assignment.brokerSpiffeId,
          version,
        ],
      );
      return rows.length === 1;
    },

    async retire(id: string, provider: string) {
      // A retry after a lost response can confirm this ID even after the successor
      // starts. Never address retirement to the Agent's current assignment by name.
      const { rows } = await db.query(
        `UPDATE occ.agent_workload_assignments SET retired = true
          WHERE installation_id = $1 AND id = $2 AND provider_spiffe_id = $3 RETURNING id`,
        [installationId, id, provider],
      );
      return rows.length === 1;
    },
  };
}
