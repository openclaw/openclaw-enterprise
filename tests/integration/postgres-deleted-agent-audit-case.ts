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
    const worker = createControllerWorker({
      pool: new pg.Pool({ connectionString: databaseUrl }),
      pollIntervalMs: 20,
      mode: "development",
      controlPlaneAuditEnabled: true,
      computeDriver,
      emit() {},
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
      await waitUntil(
        "the deletion completion record",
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
    const fresh = await bind(auditRole);
    assert.equal(fresh.statusCode, 201, fresh.body);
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
    assert.equal((await inject("GET", deletion)).statusCode, 200);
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
    assert.equal(
      (
        await pool.query("SELECT 1 FROM occ.audit_events WHERE id=ANY($1::text[])", [
          [late, queuedId],
        ])
      ).rowCount,
      0,
      "queued or late writes cannot recreate purged evidence",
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
  } finally {
    // Closing also rolls back the held insert if an earlier assertion failed.
    await pending.end();
    await migrator.end();
  }
}
