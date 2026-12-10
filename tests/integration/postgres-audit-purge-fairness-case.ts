import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";

import type { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { waitUntil } from "../helpers/wait-for.ts";

type Fixture = Awaited<ReturnType<typeof createPostgresAgentApp>>;

/** A blocked purge must not monopolize the controller's lifecycle worker. */
export async function checkPurgeFairness(fixture: Fixture, migrationUrl: string) {
  const client = new pg.Client({ connectionString: migrationUrl });
  const blocker = new pg.Client({ connectionString: migrationUrl });
  const installation = fixture.controller.installation.id;
  const first = `agt_${randomUUID()}`;
  const second = `agt_${randomUUID()}`;
  const expired = `aud_${randomUUID()}`;
  fixture.state.stopAuditLifecycle();
  await client.connect();
  await blocker.connect();
  try {
    const namespace = (
      await client.query("SELECT id FROM occ.namespaces WHERE status='ready' LIMIT 1")
    ).rows[0].id as string;
    for (const agent of [first, second]) {
      await client.query(
        "INSERT INTO occ.audit_events(id,occurred_at,kind,actor_id,action,namespace_id,resource_kind,resource_id,outcome) VALUES($1,now(),'mutation','fixture','openclaw.agents.update',$2,'agent',$3,'success')",
        [`aud_${randomUUID()}`, namespace, agent],
      );
      await client.query(
        "INSERT INTO occ.deleted_agents(agent_id,namespace_id,name,deleted_by_actor_id,deleted_at) VALUES($1,$2,'Fairness fixture','fixture',now())",
        [agent, namespace],
      );
      await client.query("SELECT occ.request_agent_audit_deletion($1,$2,'fixture')", [
        namespace,
        agent,
      ]);
    }
    await client.query(
      "INSERT INTO occ.audit_events(id,occurred_at,kind,actor_id,action,namespace_id,resource_kind,resource_id,outcome) VALUES($1,now()-interval '3 days','mutation','fixture','reconcile',$2,'namespace',$2,'success')",
      [expired, namespace],
    );
    await client.query(
      "INSERT INTO occ.audit_metadata_retention_policy(installation_id,version,retention_days,updated_by) VALUES($1,$2,1,'fixture')",
      [installation, randomUUID()],
    );
    await blocker.query("BEGIN");
    await blocker.query(
      "SELECT pg_advisory_xact_lock(hashtextextended('occ-agent-audit-purge:'||$1,0))",
      [first],
    );
    fixture.state.startAuditLifecycle();
    await waitUntil(
      "the later purge and metadata expiry while the first purge is blocked",
      async () => {
        const result = await client.query(
          "SELECT (SELECT completed_at IS NOT NULL FROM occ.agent_audit_deletion_jobs WHERE agent_id=$1) AS second, NOT EXISTS(SELECT 1 FROM occ.audit_events WHERE id=$2) AS expired",
          [second, expired],
        );
        return result.rows[0].second && result.rows[0].expired;
      },
    );
    assert.equal(
      (
        await client.query(
          "SELECT completed_at FROM occ.agent_audit_deletion_jobs WHERE agent_id=$1",
          [first],
        )
      ).rows[0].completed_at,
      null,
    );
    await blocker.query("COMMIT");
    await waitUntil(
      "the deferred purge after its lock is released",
      async () =>
        (
          await client.query(
            "SELECT completed_at IS NOT NULL AS done FROM occ.agent_audit_deletion_jobs WHERE agent_id=$1",
            [first],
          )
        ).rows[0].done,
    );
  } finally {
    await blocker.query("ROLLBACK").catch(() => {});
    await client
      .query("DELETE FROM occ.audit_metadata_retention_policy WHERE installation_id=$1", [
        installation,
      ])
      .catch(() => {});
    await blocker.end();
    await client.end();
  }
}
