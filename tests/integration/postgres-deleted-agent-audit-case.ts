import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { auditContentCipher } from "../../packages/audit/src/index.ts";
import { createControllerWorker } from "../../apps/controller/src/worker.ts";
import type { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { authenticatedHeaders, signInToControllerApp } from "../helpers/auth-session.ts";
import { waitForLockWaiter } from "../helpers/postgres-locks.ts";
import { waitUntil } from "../helpers/wait-for.ts";

type Fixture = Awaited<ReturnType<typeof createPostgresAgentApp>>;

export async function checkDeletedAgentAudit(
  fixture: Fixture,
  migrationUrl: string,
  databaseUrl: string,
) {
  const { pool, inject, principal, computeDriver } = fixture;
  const { namespace, agent, revision } = await fixture.deployAgent("Retained audit Agent");
  const revisionEventId = `aud_${randomUUID()}`;
  await fixture.state.auditSink.append({
    id: revisionEventId,
    installationId: fixture.controller.installation.id,
    namespaceId: namespace.id,
    occurredAt: new Date().toISOString(),
    kind: "mutation",
    actorId: principal.id,
    action: "openclaw.agents.deploy",
    resource: { kind: "agent_revision", id: revision.id, namespaceId: namespace.id },
    outcome: "success",
  });
  await waitUntil(
    "the revision lifecycle record",
    async () =>
      (await pool.query("SELECT 1 FROM occ.audit_events WHERE id=$1", [revisionEventId]))
        .rowCount === 1,
  );
  const iam = `/namespaces/${namespace.id}/iam`;
  const base = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const capturePolicy = await inject("PUT", "/installation/audit-capture-policy", {
    enabled: true,
    allowNamespaceOverride: false,
    allowAuditDeletion: false,
    contentRetentionDays: 1,
    maxItemBytes: 1024,
    capacityBytes: 1048576,
  });
  assert.equal(capturePolicy.statusCode, 200, capturePolicy.body);
  const itemId = `aud_${randomUUID()}`;
  const item = auditContentCipher("agent-audit-reader-postgres-auth-secret").protect(
    {
      installationId: fixture.controller.installation.id,
      namespaceId: namespace.id,
      agentId: agent.id,
      eventId: itemId,
    },
    "message_input",
    "retained private text",
    {
      version: capturePolicy.json().data.version,
      enabled: true,
      contentRetentionDays: 1,
      maxItemBytes: 1024,
      capacityBytes: 1048576,
    },
  );
  assert.ok(item.payload);
  assert.ok("ref" in item.descriptor && item.descriptor.ref);
  const itemRef = item.descriptor.ref;
  fixture.state.observeProtectedAudit(
    {
      id: itemId,
      installationId: fixture.controller.installation.id,
      namespaceId: namespace.id,
      occurredAt: new Date().toISOString(),
      schemaVersion: 2,
      source: "occ",
      kind: "runtime_activity",
      actorId: "unresolved",
      actor: { unresolved: true },
      action: "agent.message.received",
      resource: { kind: "agent", id: agent.id, namespaceId: namespace.id },
      outcome: "success",
      details: { agentRevisionId: revision.id },
      content: [item.descriptor],
    },
    [item.payload],
  );
  await waitUntil(
    "the protected item",
    async () =>
      (await pool.query("SELECT 1 FROM occ.audit_content_payloads WHERE ref=$1", [itemRef]))
        .rowCount === 1,
  );
  const makeRole = async (permissions: { action: string; resourceKind: string }[]) => {
    const r = await inject("POST", `${iam}/roles`, { permissions });
    assert.equal(r.statusCode, 201, r.body);
    return r.json().data.id as string;
  };
  const bind = async (roleId: string) =>
    inject("POST", `${iam}/access-bindings`, {
      subjectKind: "identity",
      subjectId: principal.id,
      roleId,
      resourceKind: "agent",
      resourceId: agent.id,
    });
  const auditRole = await makeRole([{ action: "read_audit", resourceKind: "agent" }]);
  const old = await bind(auditRole);
  assert.equal(old.statusCode, 201, old.body);
  assert.equal((await inject("GET", `${base}/audit-events`)).statusCode, 200);
  const restrictionId = `restriction_${randomUUID()}`;
  const removedRestrictionId = `restriction_${randomUUID()}`;
  const migrator = new pg.Client({ connectionString: migrationUrl });
  const pending = new pg.Client({ connectionString: migrationUrl });
  await migrator.connect();
  try {
    await pending.connect();
    await migrator.query(
      "INSERT INTO occ.iam_restrictions(id,namespace_id,action,resource_kind,resource_id) VALUES($1,$2,'read_audit','agent',$3)",
      [restrictionId, namespace.id, agent.id],
    );
    await migrator.query(
      "INSERT INTO occ.iam_restrictions(id,namespace_id,action,resource_kind,resource_id) VALUES($1,$2,'read_logs','agent',$3)",
      [removedRestrictionId, namespace.id, agent.id],
    );
    assert.equal((await inject("GET", `${base}/audit-events`)).statusCode, 403);
    // This revision is still live at insert time. Keep its audit transaction
    // uncommitted through operational deletion and the separate purge request.
    await migrator.query("CREATE TABLE occ.test_deletion_audit_fault(rejecting boolean NOT NULL)");
    await migrator.query("INSERT INTO occ.test_deletion_audit_fault VALUES(true)");
    await migrator.query("GRANT SELECT ON occ.test_deletion_audit_fault TO occ_app");
    await migrator.query(`CREATE FUNCTION occ.test_reject_deletion_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.action='agent.deletion.completed' AND (SELECT rejecting FROM occ.test_deletion_audit_fault) THEN RAISE EXCEPTION 'test audit writer outage'; END IF; RETURN NEW; END $$`);
    await migrator.query(
      "CREATE TRIGGER test_reject_deletion_audit BEFORE INSERT ON occ.audit_events FOR EACH ROW EXECUTE FUNCTION occ.test_reject_deletion_audit()",
    );
    const pendingId = `aud_${randomUUID()}`;
    await pending.query("BEGIN");
    const inserted = await pending.query(
      `INSERT INTO occ.audit_events(id,occurred_at,kind,actor_id,action,namespace_id,resource_kind,resource_id,outcome)
       VALUES($1,now(),'mutation',$2,'openclaw.agents.deploy',$3,'agent_revision',$4,'success')`,
      [pendingId, principal.id, namespace.id, revision.id],
    );
    assert.equal(inserted.rowCount, 1);
    const request = await inject("DELETE", base);
    assert.equal(request.statusCode, 202, request.body);
    const workerHealth: Readonly<Record<string, unknown>>[] = [];
    const worker = createControllerWorker({
      pool: new pg.Pool({ connectionString: databaseUrl }),
      pollIntervalMs: 20,
      mode: "development",
      controlPlaneAuditEnabled: true,
      computeDriver,
      emit(event) {
        workerHealth.push(event);
      },
    });
    await worker.start();
    try {
      await waitUntil(
        "the Agent business tombstone",
        async () =>
          (
            await pool.query(
              "SELECT 1 FROM occ.deleted_agents WHERE namespace_id=$1 AND agent_id=$2",
              [namespace.id, agent.id],
            )
          ).rowCount === 1,
      );
      await waitUntil("the rejected deletion observation", async () =>
        workerHealth.some(
          (entry) =>
            entry.event === "audit.delivery_health" &&
            typeof entry.failedDeliveries === "number" &&
            entry.failedDeliveries > 0,
        ),
      );
      const collection = `/namespaces/${namespace.id}/deleted-agents`;
      const lookup = `${collection}/${agent.id}`;
      assert.equal((await fixture.app.inject({ method: "GET", url: collection })).statusCode, 401);
      assert.equal((await fixture.app.inject({ method: "GET", url: lookup })).statusCode, 401);
      assert.equal(
        (await inject("GET", lookup)).statusCode,
        403,
        "old operational/deletion grants do not disclose tombstones",
      );
      assert.deepEqual((await inject("GET", collection)).json().data.agents, []);
      const newGrant = await bind(auditRole);
      assert.equal(newGrant.statusCode, 201, newGrant.body);
      assert.equal(
        (await inject("GET", lookup)).statusCode,
        403,
        "retained direct deny still applies",
      );
      assert.deepEqual((await inject("GET", collection)).json().data.agents, []);
      await migrator.query("DELETE FROM occ.iam_restrictions WHERE id=$1", [restrictionId]);
      const found = await inject("GET", lookup);
      assert.equal(found.statusCode, 200, found.body);
      const actual = (
        await pool.query(
          "SELECT name,deleted_by_actor_id,deleted_at,audit_disposition FROM occ.deleted_agents WHERE agent_id=$1",
          [agent.id],
        )
      ).rows[0];
      assert.equal(found.json().data.deletedByActorId, actual.deleted_by_actor_id);
      assert.equal(found.json().data.deletedAt, actual.deleted_at.toISOString());
      assert.equal(found.json().data.auditDisposition, actual.audit_disposition);
      assert.equal(found.json().data.name, actual.name);
      const listed = await inject("GET", collection);
      assert.equal(listed.statusCode, 200, listed.body);
      assert.deepEqual(listed.json().data.agents, [found.json().data]);
      assert.equal(
        (
          await pool.query(
            "SELECT 1 FROM occ.audit_events WHERE resource_id=$1 AND action='agent.deletion.completed'",
            [agent.id],
          )
        ).rowCount,
        0,
        "the tombstone works independently of failed audit delivery",
      );
      const namespaceDeny = `restriction_${randomUUID()}`;
      await migrator.query(
        "INSERT INTO occ.iam_restrictions(id,namespace_id,action,resource_kind,resource_id) VALUES($1,$2,'read','namespace',$2)",
        [namespaceDeny, namespace.id],
      );
      assert.equal(
        (await inject("GET", collection)).statusCode,
        403,
        "Namespace read is required for discovery",
      );
      await migrator.query("DELETE FROM occ.iam_restrictions WHERE id=$1", [namespaceDeny]);
      await migrator.query(
        "INSERT INTO occ.iam_restrictions(id,namespace_id,action,resource_kind,resource_id) VALUES($1,$2,'read_audit','agent',$3)",
        [restrictionId, namespace.id, agent.id],
      );
      await migrator.query("UPDATE occ.test_deletion_audit_fault SET rejecting=false");
      await waitUntil(
        "the recovered deletion completion record",
        async () =>
          (
            await pool.query(
              "SELECT 1 FROM occ.audit_events WHERE namespace_id=$1 AND resource_id=$2 AND action='agent.deletion.completed'",
              [namespace.id, agent.id],
            )
          ).rowCount === 1,
      );
    } finally {
      await worker.stop();
    }
    assert.equal(
      (await pool.query("SELECT 1 FROM occ.iam_access_bindings WHERE id=$1", [old.json().data.id]))
        .rowCount,
      0,
    );
    assert.equal(
      (await pool.query("SELECT 1 FROM occ.iam_restrictions WHERE id=$1", [restrictionId]))
        .rowCount,
      1,
      "direct audit deny survives operational teardown",
    );
    assert.equal(
      (
        await pool.query(
          "SELECT 1 FROM occ.deleted_agent_revisions WHERE namespace_id=$1 AND agent_id=$2 AND revision_id=$3",
          [namespace.id, agent.id, revision.id],
        )
      ).rowCount,
      1,
    );
    assert.equal(
      (await inject("GET", `${base}/audit-events`)).statusCode,
      403,
      "new grant cannot defeat retained deny",
    );
    const operational = await makeRole([{ action: "read", resourceKind: "agent" }]);
    assert.equal(
      (await bind(operational)).statusCode,
      400,
      "deleted Agent accepts audit-only roles",
    );
    await migrator.query("DELETE FROM occ.iam_restrictions WHERE id=$1", [restrictionId]);
    const hiddenId = `agt_${randomUUID()}`;
    const secondId = `agt_${randomUUID()}`;
    await migrator.query(
      `INSERT INTO occ.deleted_agents(agent_id,namespace_id,name,deleted_by_actor_id,deleted_at,audit_disposition)
       VALUES($1,$3,'Hidden deleted Agent',$4,clock_timestamp()-interval '1 day','keep'),
             ($2,$3,'Second deleted Agent',$4,clock_timestamp()-interval '2 days','keep')`,
      [hiddenId, secondId, namespace.id, principal.id],
    );
    const secondGrant = await inject("POST", `${iam}/access-bindings`, {
      subjectKind: "identity",
      subjectId: principal.id,
      roleId: auditRole,
      resourceKind: "agent",
      resourceId: secondId,
    });
    assert.equal(secondGrant.statusCode, 201, secondGrant.body);
    const collection = `/namespaces/${namespace.id}/deleted-agents`;
    const firstPage = await inject("GET", `${collection}?limit=1`);
    assert.equal(firstPage.statusCode, 200, firstPage.body);
    assert.deepEqual(
      firstPage.json().data.agents.map((a: { agentId: string }) => a.agentId),
      [agent.id],
    );
    const cursor = firstPage.json().data.nextCursor;
    assert.equal(typeof cursor, "string");
    assert.equal(cursor.includes(hiddenId), false, "a cursor cannot expose filtered Agent IDs");
    const nextPage = await inject("GET", `${collection}?cursor=${cursor}`);
    assert.equal(nextPage.statusCode, 200, nextPage.body);
    assert.deepEqual(
      nextPage.json().data.agents.map((a: { agentId: string }) => a.agentId),
      [secondId],
    );
    assert.equal(nextPage.json().data.nextCursor, null);
    assert.equal((await inject("GET", `${collection}/${hiddenId}`)).statusCode, 403);
    assert.equal((await inject("GET", `${collection}?cursor=invalid`)).statusCode, 400);
    const page = await inject("GET", `${base}/audit-events?projectionVersion=6`);
    assert.equal(page.statusCode, 200, page.body);
    const completed = page
      .json()
      .data.events.find((e: { action: string }) => e.action === "agent.deletion.completed");
    assert.ok(completed, "retained completion is visible to a new exact grant");
    assert.equal(completed.details.requestedByActorId, principal.id);
    assert.ok(
      completed.details.accessBindingsRemoved.some(
        (b: { id: string }) => b.id === old.json().data.id,
      ),
    );
    assert.equal(
      completed.details.restrictionsRemoved?.some((r: { id: string }) => r.id === restrictionId) ??
        false,
      false,
    );
    // The migration suite verifies the legacy marker on a real upgrade.
    // Exercise both HTTP readers after regrant with that marker and no old deny.
    const coverage = (value: "legacy_incomplete" | "complete") =>
      migrator.query("UPDATE occ.deleted_agents SET audit_history_coverage=$1 WHERE agent_id=$2", [
        value,
        agent.id,
      ]);
    await coverage("legacy_incomplete");
    const contentRole = await makeRole([{ action: "read_audit_content", resourceKind: "agent" }]);
    assert.equal((await bind(contentRole)).statusCode, 201);
    const contentPath = `${base}/audit-events/${itemId}/content/${itemRef}`;
    const legacyStatuses = [];
    for (const url of [
      `${base}/audit-events`,
      `${base}/audit-events?projectionVersion=6`,
      contentPath,
    ]) {
      legacyStatuses.push((await inject("GET", url)).statusCode);
    }
    assert.deepEqual(
      legacyStatuses,
      [404, 404, 404],
      "fresh grants cannot establish missing deny history",
    );
    await coverage("complete");
    const retained = await inject("GET", contentPath);
    assert.equal(retained.statusCode, 200, retained.body);
    assert.equal(retained.json().data.content, "retained private text");
    assert.ok(
      completed.details.restrictionsRemoved.some(
        (r: { id: string }) => r.id === removedRestrictionId,
      ),
    );
    assert.ok(
      page
        .json()
        .data.events.some(
          (e: { id: string; agentRevisionId?: string }) =>
            e.id === revisionEventId && e.agentRevisionId === revision.id,
        ),
      "legacy revision history remains in scope",
    );
    assert.equal(
      (await inject("GET", base)).statusCode,
      404,
      "audit grant cannot resume operational access",
    );
    const deletion = `${base}/audit-deletion`;
    assert.equal((await fixture.app.inject({ method: "POST", url: deletion })).statusCode, 401);
    assert.equal(
      (await inject("POST", deletion)).statusCode,
      403,
      "metadata permission cannot delete evidence",
    );
    const deleter = await makeRole([{ action: "delete_audit", resourceKind: "agent" }]);
    assert.equal((await bind(deleter)).statusCode, 201);
    const policyPath = "/installation/audit-capture-policy";
    assert.equal(
      (
        await inject("PUT", policyPath, {
          enabled: false,
          allowNamespaceOverride: false,
          allowAuditDeletion: false,
        })
      ).statusCode,
      200,
    );
    assert.equal(
      (await inject("POST", deletion)).statusCode,
      409,
      "separate Installation policy is required",
    );
    const policy = await inject("PUT", policyPath, {
      enabled: false,
      allowNamespaceOverride: false,
      allowAuditDeletion: true,
    });
    assert.equal(policy.statusCode, 200, policy.body);
    // The pending row is invisible to the job. Its live revision must already
    // hold the Agent purge lock, even though the tombstone did not yet exist.
    const lock = await migrator.query(
      "SELECT pg_try_advisory_xact_lock(hashtextextended('occ-agent-audit-purge:' || $1, 0)) AS acquired",
      [agent.id],
    );
    assert.equal(lock.rows[0].acquired, false);
    await pending.query("LOCK TABLE occ.audit_events IN SHARE MODE");
    const queuedId = `aud_${randomUUID()}`;
    await fixture.state.auditSink.append({
      id: queuedId,
      installationId: fixture.controller.installation.id,
      namespaceId: namespace.id,
      occurredAt: new Date().toISOString(),
      kind: "mutation",
      actorId: principal.id,
      action: "openclaw.agents.update",
      resource: { kind: "agent", id: agent.id, namespaceId: namespace.id },
      outcome: "success",
    });
    await waitUntil(
      "an audit insert blocked on the ledger",
      async () =>
        (
          await pool.query(
            "SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query ILIKE '%INSERT INTO occ.audit_events%') AS waiting",
          )
        ).rows[0].waiting,
    );
    // A second login prevents the session lock from serializing these requests.
    const origin = "https://console.oce.localhost";
    const second = await signInToControllerApp(fixture.app, fixture.adminAccount, { origin });
    await migrator.query("BEGIN");
    await migrator.query("LOCK TABLE occ.deleted_agents IN EXCLUSIVE MODE NOWAIT");
    const pid = (await migrator.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    const requests = Promise.all([
      inject("POST", deletion),
      fixture.app.inject({
        method: "POST",
        url: deletion,
        headers: authenticatedHeaders(second, { origin, host: "127.0.0.1" }),
      }),
    ]);
    try {
      await waitForLockWaiter(pool, pid, "two purge requests at the deleted Agent", { count: 2 });
    } finally {
      await migrator.query("ROLLBACK");
      await requests;
    }
    const [requested, duplicate] = await requests;
    assert.equal(requested.statusCode, 202, requested.body);
    assert.equal(duplicate.statusCode, 202, duplicate.body);
    // No cleanup can run before the held write commits. Authorization to read
    // old evidence ends with the accepted request, even when bytes still exist.
    assert.equal(
      (await pool.query("SELECT 1 FROM occ.audit_content_payloads WHERE ref=$1", [itemRef]))
        .rowCount,
      1,
    );
    // No archive publication has run on this Installation: the status read, as the app, never waits on it.
    assert.equal(
      (
        await migrator.query(
          "SELECT (SELECT count(*) FROM occ.audit_archive_segments)+(SELECT count(*) FROM occ.audit_archive_state) AS n",
        )
      ).rows[0].n,
      "0",
    );
    const waiting = await inject("GET", deletion);
    assert.equal(waiting.statusCode, 200, waiting.body);
    assert.equal(waiting.json().data.blockedReason, null);
    assert.equal((await inject("GET", contentPath)).statusCode, 404);
    assert.equal((await inject("GET", base + "/audit-events?projectionVersion=6")).statusCode, 404);
    assert.equal(requested.json().data.policyVersion, policy.json().data.version);
    assert.equal(requested.json().data.requestedBy, principal.id);
    assert.deepEqual(duplicate.json().data, requested.json().data);
    assert.equal(
      (await pool.query("SELECT id FROM occ.audit_events WHERE id=$1", [pendingId])).rowCount,
      0,
    );
    await pending.query("COMMIT");
    await migrator.query("DROP TRIGGER test_reject_deletion_audit ON occ.audit_events");
    await migrator.query("DROP FUNCTION occ.test_reject_deletion_audit()");
    await migrator.query("DROP TABLE occ.test_deletion_audit_fault");
    await waitUntil(
      "the bounded purge to complete",
      async () =>
        (
          await pool.query(
            "SELECT completed_at FROM occ.agent_audit_deletion_jobs WHERE agent_id=$1",
            [agent.id],
          )
        ).rows[0]?.completed_at != null,
    );
    assert.equal(
      (
        await pool.query(
          "SELECT 1 FROM occ.audit_events WHERE namespace_id=$1 AND (resource_id=$2 OR resource_id=$3)",
          [namespace.id, agent.id, revision.id],
        )
      ).rowCount,
      0,
    );
    const status = await inject("GET", deletion);
    assert.equal(status.statusCode, 200, status.body);
    assert.ok(status.json().data.completedAt);
    assert.equal(status.json().data.blockedReason, null);
    assert.equal(
      (await pool.query("SELECT 1 FROM occ.audit_content_payloads WHERE ref=$1", [itemRef]))
        .rowCount,
      0,
    );
    assert.equal(
      (await pool.query("SELECT 1 FROM occ.audit_content_descriptors WHERE event_id=$1", [itemId]))
        .rowCount,
      0,
    );
    assert.equal(
      (await inject("GET", contentPath)).statusCode,
      404,
      "the same retained item is permanently unavailable after purge",
    );
    await waitUntil(
      "the independent purge authorization record",
      async () =>
        (
          await pool.query(
            "SELECT 1 FROM occ.audit_events WHERE resource_kind='installation' AND action='audit.agent.deletion.requested' AND details->>'targetAgentId'=$1",
            [agent.id],
          )
        ).rowCount === 1,
    );
    await waitUntil(
      "the pre-measurement audit queue to drain",
      () => fixture.state.auditDelivery.health().queuedEvents === 0,
    );
    const beforeLate = fixture.state.auditDelivery.health();
    const late = `aud_${randomUUID()}`;
    const barrier = `aud_${randomUUID()}`;
    for (const [id, resource] of [
      [late, { kind: "agent", id: agent.id, namespaceId: namespace.id }],
      [barrier, { kind: "installation", id: fixture.controller.installation.id }],
    ] as const) {
      await fixture.state.auditSink.append({
        id,
        installationId: fixture.controller.installation.id,
        ...(resource.kind === "agent" ? { namespaceId: namespace.id } : {}),
        occurredAt: new Date().toISOString(),
        kind: "mutation",
        actorId: principal.id,
        action: "openclaw.agents.update",
        resource,
        outcome: "success",
      });
    }
    await waitUntil(
      "the post-purge writer barrier",
      async () =>
        (await pool.query("SELECT 1 FROM occ.audit_events WHERE id=$1", [barrier])).rowCount === 1,
    );
    await waitUntil(
      "the post-purge audit queue to drain",
      () => fixture.state.auditDelivery.health().queuedEvents === 0,
    );
    const afterLate = fixture.state.auditDelivery.health();
    assert.equal(
      afterLate.deliveredEvents,
      beforeLate.deliveredEvents + 1,
      "only the retained barrier counts as confirmed delivery",
    );
    assert.equal(afterLate.lostEvents, beforeLate.lostEvents);
    assert.equal(afterLate.unconfirmedEvents, beforeLate.unconfirmedEvents);
    assert.equal(afterLate.failedDeliveries, beforeLate.failedDeliveries);
    assert.equal(
      (
        await pool.query("SELECT 1 FROM occ.audit_events WHERE id=ANY($1::text[])", [
          [late, queuedId],
        ])
      ).rowCount,
      0,
      "queued or late writes cannot recreate purged evidence",
    );
  } finally {
    // Closing also rolls back the held insert if an earlier assertion failed.
    await pending.end();
    await migrator.end();
  }
}
