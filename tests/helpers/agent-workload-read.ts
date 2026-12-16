import assert from "node:assert/strict";
import type pg from "pg";
import { waitFor } from "./wait-for.ts";

export async function verifyAgentWorkloadRead(
  pool: pg.Pool,
  agent: { id: string; namespaceId: string; servicePrincipalId: string },
  revisionId: string,
  turn: (prompt: string) => Promise<string | undefined>,
) {
  const pair = await waitFor(
    "the deployment worker to enroll both pods",
    async () =>
      (
        await pool.query<{
          destination: string;
          spiffe_id: string;
          workload_uid: string;
          supervisor_uid: string;
        }>(
          `SELECT destination, spiffe_id, workload_uid, supervisor_uid
       FROM occ.agent_workload_assignments WHERE agent_id=$1 AND revision_id=$2 AND state='active'`,
          [agent.id, revisionId],
        )
      ).rows[0],
    { timeoutMs: 120_000, intervalMs: 1000 },
  );
  assert.match(pair.destination, /^[a-z0-9.-]+:[0-9]+$/);
  const url = `https://${pair.destination}/namespaces/${agent.namespaceId}/agents/${agent.id}`;
  // The prompt supplies neither the expected revision nor any credentials.
  const reply = await turn(
    `Use the native shell tool to run this command. Return only its output.\n` +
      `node -e 'fetch("${url}", {redirect:"error"}).then(r=>r.json()).then(r=>console.log(r.data.activeRevisionId,r.meta.requestId))'`,
  );
  const [revision, requestId] = (reply ?? "").trim().split(/\s+/);
  assert.equal(revision, revisionId);
  assert.ok(requestId);
  assert.match(requestId, /^req_[a-f0-9-]{36}$/);
  const event = await waitFor(
    "the Agent's OCC request audit",
    async () =>
      (
        await pool.query(
          `SELECT actor_id, resource_id, details->'actorWorkload' AS workload
     FROM occ.audit_events WHERE details->'__occAuditMetadata'->>'requestId'=$1
      AND action='openclaw.api.request.result' AND details->>'operationId'='getAgent'
      AND details->>'statusCode'='200'`,
          [requestId],
        )
      ).rows[0],
  );
  assert.deepEqual(event, {
    actor_id: agent.servicePrincipalId,
    resource_id: agent.id,
    workload: {
      agentId: agent.id,
      revisionId,
      spiffeId: pair.spiffe_id,
      workloadUid: pair.workload_uid,
      supervisorUid: pair.supervisor_uid,
    },
  });
}
