import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";

import type { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { waitFor, waitUntil } from "../helpers/wait-for.ts";

type Fixture = Awaited<ReturnType<typeof createPostgresAgentApp>>;

/** A blocked purge must not monopolize the controller's lifecycle worker. */
export async function checkPurgeFairness(fixture: Fixture, migrationUrl: string) {
  const client = new pg.Client({ connectionString: migrationUrl });
  const blocker = new pg.Client({ connectionString: migrationUrl });
  const first = `agt_${randomUUID()}`;
  const second = `agt_${randomUUID()}`;
  const expired = `aud_${randomUUID()}`;
  const retentionPath = "/installation/audit-retention-policy";
  const healthPath = "/installation/audit-delivery-health";
  const waitForPurge = (state: string) =>
    waitFor(`purge to report ${state}`, () => {
      const { purge } = fixture.state.auditCleanupHealth();
      return purge.state === state ? purge : undefined;
    });
  let restorePolicy: { expectedVersion: string; retentionDays: number | null } | undefined;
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
    const policy = await fixture.inject("GET", retentionPath);
    assert.equal(policy.statusCode, 200, policy.body);
    const shortened = await fixture.inject("PUT", retentionPath, {
      expectedVersion: policy.json().data.metadata.version,
      retentionDays: 1,
      confirmHistoryExpiry: true,
    });
    assert.equal(shortened.statusCode, 200, shortened.body);
    restorePolicy = {
      expectedVersion: shortened.json().data.metadata.version,
      retentionDays: policy.json().data.metadata.retentionDays,
    };
    await blocker.query("BEGIN");
    await blocker.query(
      "SELECT pg_advisory_xact_lock(hashtextextended('occ-agent-audit-purge:'||$1,0))",
      [first],
    );
    const previous = fixture.state.auditCleanupHealth().purge;
    fixture.state.startAuditLifecycle();
    const blocked = await waitForPurge("waiting");
    assert.equal(blocked.lastSuccessAt, previous.lastSuccessAt);
    assert.equal(blocked.removedRows, 0);
    const secondProgress = await waitForPurge("progressing");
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
    // The second job completed, but the first is still waiting through its retry delay.
    await waitForPurge("waiting");
    const waiting = (await fixture.inject("GET", healthPath)).json().data.cleanup.purge;
    assert.equal(waiting.state, "waiting");
    assert.equal(waiting.lastSuccessAt, secondProgress.lastSuccessAt);
    assert.equal(waiting.removedRows, 0);

    // Make PostgreSQL reject the first deletion after the lock clears. A rolled-back
    // batch must not claim progress, even on the deferred polls before the next retry.
    await client.query(
      "CREATE TABLE occ.test_hold_audit_event (id text REFERENCES occ.audit_events(id))",
    );
    try {
      await client.query(
        "INSERT INTO occ.test_hold_audit_event SELECT id FROM occ.audit_events WHERE resource_id=$1",
        [first],
      );
      await blocker.query("COMMIT");
      const failed = await waitForPurge("failed");
      assert.equal(failed.lastSuccessAt, waiting.lastSuccessAt);
      assert.equal(failed.removedRows, null);
      assert.ok(failed.lastFailureAt);
      assert.equal(failed.consecutiveFailures, 1);
      const deferred = await waitForPurge("waiting");
      assert.deepEqual(deferred, { ...failed, state: "waiting", removedRows: 0 });
    } finally {
      await client.query("DROP TABLE occ.test_hold_audit_event");
    }
    const resumed = await waitForPurge("progressing");
    assert.equal(resumed.removedRows, 1);
    assert.equal(resumed.consecutiveFailures, 0);
    assert.notEqual(resumed.lastSuccessAt, waiting.lastSuccessAt);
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
    await waitForPurge("idle");
    const idle = (await fixture.inject("GET", healthPath)).json().data.cleanup.purge;
    assert.equal(idle.state, "idle");
    assert.equal(idle.removedRows, 0);
    assert.ok(idle.lastFailureAt);
    assert.equal(idle.consecutiveFailures, 0);
  } finally {
    await blocker.query("ROLLBACK").catch(() => {});
    await blocker.end();
    await client.end();
    if (restorePolicy) {
      const restored = await fixture.inject("PUT", retentionPath, restorePolicy);
      assert.equal(restored.statusCode, 200, restored.body);
    }
  }
}
