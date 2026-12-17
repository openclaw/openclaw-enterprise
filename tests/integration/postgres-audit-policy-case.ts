import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { OCC_SERVICE_KEY_HEADER } from "../../apps/controller/src/auth/index.ts";
import { auditContentCipher } from "../../packages/audit/src/index.ts";
import type { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { waitUntil } from "../helpers/wait-for.ts";

type Fixture = Awaited<ReturnType<typeof createPostgresAgentApp>>;

export async function checkAuditCapturePolicy(
  fixture: Fixture,
  target: Awaited<ReturnType<Fixture["deployAgent"]>>,
  secret: string,
  migrationUrl: string,
) {
  const { app, inject, pool, principal, state, controller } = fixture;
  const namespaceId = target.namespace.id;
  const installation = "/installation/audit-capture-policy";
  const healthPath = "/installation/audit-delivery-health";
  const retentionPath = "/installation/audit-retention-policy";
  const storagePath = "/installation/audit-storage-status";
  const initialRetention = await inject("GET", retentionPath);
  assert.equal(initialRetention.statusCode, 200, initialRetention.body);
  assert.deepEqual(initialRetention.json().data, {
    metadata: { retentionDays: null, version: null },
    protectedContent: { newContentRetentionDays: null, capturePolicyVersion: "off" },
  });
  assert.equal((await app.inject({ method: "GET", url: healthPath })).statusCode, 401);
  const initialHealth = await inject("GET", healthPath);
  assert.equal(initialHealth.statusCode, 200, initialHealth.body);
  assert.equal(initialHealth.json().data.scope, "controller_process");
  assert.equal(typeof initialHealth.json().data.writer.unconfirmedContentItems, "number");
  assert.equal((await app.inject({ method: "GET", url: storagePath })).statusCode, 401);
  const initialStorage = await inject("GET", storagePath);
  assert.equal(initialStorage.statusCode, 200, initialStorage.body);
  assert.equal(initialStorage.json().data.scope, "installation_database");
  assert.equal(initialStorage.json().data.protectedContent.capacityState, "disabled");
  assert.equal(initialStorage.json().data.protectedContent.policyCapacityBytes, null);
  const namespace = `/namespaces/${namespaceId}/audit-capture-policy`;
  assert.equal((await app.inject({ method: "GET", url: installation })).statusCode, 401);
  assert.deepEqual(initialStorage.json().data.metadata.writerThresholdPercent, {
    openShell: 75,
    gatewayRuntime: 90,
    descriptors: 90,
    ordinaryEvents: 99,
    allEvents: 100,
  });
  assert.equal(
    initialStorage.json().data.metadata.writerThresholdStatus.openShell.state,
    "available",
  );
  const initial = await inject("GET", installation);
  assert.equal(initial.statusCode, 200, initial.body);
  assert.deepEqual(initial.json().data, {
    version: "off",
    policy: { enabled: false, allowNamespaceOverride: false, allowAuditDeletion: false },
  });
  assert.equal((await inject("PUT", namespace, { enabled: false })).statusCode, 409);
  const enabled = {
    enabled: true,
    allowNamespaceOverride: true,
    allowAuditDeletion: false,
    contentRetentionDays: 7,
    maxItemBytes: 1024,
    capacityBytes: 4096,
  };
  assert.equal(
    (await inject("PUT", installation, { ...enabled, capacityBytes: 1024 })).statusCode,
    400,
  );
  assert.equal(
    (await inject("PUT", installation, { ...enabled, contentRetentionDays: 3652424 })).statusCode,
    400,
  );
  const saved = await inject("PUT", installation, enabled);
  assert.equal(saved.statusCode, 200, saved.body);
  assert.equal(saved.json().data.updatedBy, principal.id);
  assert.deepEqual(saved.json().data.policy, enabled);
  const version = saved.json().data.version;
  const activeStorage = await inject("GET", storagePath);
  assert.equal(activeStorage.statusCode, 200, activeStorage.body);
  assert.equal(
    activeStorage.json().data.protectedContent.policyCapacityBytes,
    enabled.capacityBytes,
  );
  assert.equal(activeStorage.json().data.protectedContent.capturePolicyVersion, version);
  const activeRetention = await inject("GET", retentionPath);
  assert.equal(activeRetention.statusCode, 200, activeRetention.body);
  assert.deepEqual(activeRetention.json().data.protectedContent, {
    newContentRetentionDays: 7,
    capturePolicyVersion: version,
  });
  const identical = await inject("PUT", installation, enabled);
  assert.equal(identical.statusCode, 200, identical.body);
  assert.deepEqual(
    identical.json().data,
    saved.json().data,
    "an unchanged PUT preserves version, actor and timestamp",
  );
  const scoped = await inject("PUT", namespace, { enabled: false });
  assert.equal(scoped.statusCode, 200, scoped.body);
  assert.equal(scoped.json().data.effective.enabled, false);
  const identicalNamespace = await inject("PUT", namespace, { enabled: false });
  assert.equal(identicalNamespace.statusCode, 200, identicalNamespace.body);
  assert.deepEqual(identicalNamespace.json().data, scoped.json().data);
  assert.equal(
    scoped.json().data.effective.version,
    `${version}.${scoped.json().data.override.version}`,
  );
  const restored = await inject("PUT", namespace, { enabled: true });
  assert.equal(restored.statusCode, 200, restored.body);
  assert.equal(restored.json().data.effective.enabled, true);
  assert.notEqual(restored.json().data.override.version, scoped.json().data.override.version);

  const holder = new pg.Client({ connectionString: migrationUrl });
  await holder.connect();
  const restriction = `rst_${randomUUID()}`;
  let requestId: string;
  try {
    await holder.query("BEGIN");
    await holder.query("LOCK TABLE occ.audit_events IN SHARE MODE");
    const updated = await inject("PUT", namespace, { enabled: false });
    assert.equal(updated.statusCode, 200, updated.body);
    requestId = updated.json().meta.requestId;
    await waitUntil(
      "the policy observation writer is blocked",
      async () =>
        (
          await pool.query(
            "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query ILIKE '%INSERT INTO occ.audit_events%') AS waiting",
          )
        ).rows[0].waiting,
    );
    const blockedHealth = await inject("GET", healthPath);
    assert.equal(blockedHealth.statusCode, 200, blockedHealth.body);
    assert.ok(blockedHealth.json().data.writer.queuedEvents >= 1);
    assert.ok(Number.isInteger(blockedHealth.json().data.writer.oldestQueuedAgeMs));
    const blockedStorage = await inject("GET", storagePath);
    assert.equal(blockedStorage.statusCode, 200, blockedStorage.body);
    const measured = (
      await pool.query(
        "SELECT pg_total_relation_size('occ.audit_events'::regclass)::text AS events,pg_total_relation_size('occ.audit_content_descriptors'::regclass)::text AS descriptors,occ.control_plane_audit_max_bytes()::text AS cap,coalesce((SELECT used_bytes FROM occ.audit_content_usage WHERE installation_id=$1),0)::text AS encrypted",
        [controller.installation.id],
      )
    ).rows[0];
    assert.equal(
      blockedStorage.json().data.metadata.auditEventsRelationBytes,
      Number(measured.events),
    );
    assert.equal(
      blockedStorage.json().data.metadata.descriptorsRelationBytes,
      Number(measured.descriptors),
    );
    assert.equal(
      blockedStorage.json().data.metadata.totalRelationBytes,
      Number(measured.events) + Number(measured.descriptors),
    );
    assert.equal(blockedStorage.json().data.metadata.maxBytes, Number(measured.cap));
    assert.equal(blockedStorage.json().data.protectedContent.usedBytes, Number(measured.encrypted));
    const adminDeny = `rst_${randomUUID()}`;
    const cleanupAuthority = new pg.Client({ connectionString: migrationUrl });
    await cleanupAuthority.connect();
    const installationId = (await pool.query("SELECT id FROM occ.installation")).rows[0].id;
    try {
      await pool.query(
        "INSERT INTO occ.iam_restrictions(id,action,resource_kind,resource_id,effect) VALUES($1,'administer','installation',$2,'deny')",
        [adminDeny, installationId],
      );
      assert.equal((await inject("GET", healthPath)).statusCode, 403);
      assert.equal((await inject("GET", retentionPath)).statusCode, 403);
      assert.equal(
        (await inject("PUT", retentionPath, { retentionDays: 1, expectedVersion: null }))
          .statusCode,
        403,
      );
      assert.equal((await inject("GET", storagePath)).statusCode, 403);
    } finally {
      try {
        await cleanupAuthority.query("DELETE FROM occ.iam_restrictions WHERE id=$1", [adminDeny]);
      } finally {
        await cleanupAuthority.end();
      }
    }
    await pool.query(
      "INSERT INTO occ.iam_restrictions(id,namespace_id,action,resource_kind,resource_id,effect) VALUES($1,$2,'read','namespace',$2,'deny')",
      [restriction, namespaceId],
    );
    assert.equal((await inject("PUT", namespace, { enabled: true })).statusCode, 403);
    await holder.query("COMMIT");
    await holder.query("DELETE FROM occ.iam_restrictions WHERE id=$1", [restriction]);
  } finally {
    await holder.query("ROLLBACK").catch(() => {});
    await holder.query("DELETE FROM occ.iam_restrictions WHERE id=$1", [restriction]);
    await holder.end();
  }
  await waitUntil(
    "the policy observation arrives after recovery",
    async () =>
      (
        await pool.query(
          "SELECT 1 FROM occ.audit_events WHERE action='audit.policy.updated' AND details->'__occAuditMetadata'->>'requestId'=$1",
          [requestId],
        )
      ).rowCount === 1,
  );
  const history = (
    await pool.query(
      "SELECT details FROM occ.audit_events WHERE action='audit.policy.updated' AND details->'__occAuditMetadata'->>'requestId'=$1",
      [saved.json().meta.requestId],
    )
  ).rows[0].details;
  assert.equal(history.capturePolicyVersion, version);
  assert.equal(history.captureEnabled, true);
  assert.equal(history.retentionDays, 7);
  assert.equal(history.maxItemBytes, 1024);
  assert.equal(history.capacityBytes, 4096);
  assert.equal(history.allowNamespaceOverride, true);
  assert.equal(history.allowAuditDeletion, false);

  const live = await inject("PUT", namespace, { enabled: true });
  assert.equal(live.statusCode, 200, live.body);
  const queuedId = `aud_${randomUUID()}`;
  const queued = auditContentCipher(secret).protect(
    {
      installationId: controller.installation.id,
      namespaceId,
      agentId: target.agent.id,
      eventId: queuedId,
    },
    "message_input",
    "queued-across-unchanged-put",
    live.json().data.effective,
  );
  assert.ok(queued.payload);
  assert.ok("ref" in queued.descriptor && queued.descriptor.ref);
  const queuedRef = queued.descriptor.ref;
  const replay = new pg.Client({ connectionString: migrationUrl });
  await replay.connect();
  const losses = state.auditDelivery.health().lostContentItems;
  try {
    await replay.query("BEGIN");
    await replay.query("LOCK TABLE occ.audit_events IN SHARE MODE");
    state.observeProtectedAudit(
      {
        id: queuedId,
        schemaVersion: 2,
        source: "occ",
        installationId: controller.installation.id,
        namespaceId,
        occurredAt: new Date().toISOString(),
        kind: "runtime_activity",
        actorId: principal.id,
        action: "agent.message.received",
        resource: { kind: "agent", id: target.agent.id, namespaceId },
        outcome: "success",
        content: [queued.descriptor],
      },
      [queued.payload],
    );
    const retry = await inject("PUT", installation, enabled);
    assert.equal(retry.statusCode, 200, retry.body);
    assert.equal(retry.json().data.version, version);
    await replay.query("COMMIT");
  } finally {
    await replay.query("ROLLBACK").catch(() => {});
    await replay.end();
  }
  await waitUntil(
    "the queued payload survives an identical policy PUT",
    async () =>
      (await pool.query("SELECT 1 FROM occ.audit_content_payloads WHERE ref=$1", [queuedRef]))
        .rowCount === 1,
  );
  assert.equal(state.auditDelivery.health().lostContentItems, losses);
  const id = `aud_${randomUUID()}`;
  const item = auditContentCipher(secret).protect(
    {
      installationId: controller.installation.id,
      namespaceId,
      agentId: target.agent.id,
      eventId: id,
    },
    "message_input",
    "quota-wait-content",
    live.json().data.effective,
  );
  assert.ok(item.payload);
  const quota = new pg.Client({ connectionString: migrationUrl });
  await quota.connect();
  try {
    await quota.query(
      "INSERT INTO occ.audit_content_usage(installation_id,used_bytes) VALUES($1,0) ON CONFLICT DO NOTHING",
      [controller.installation.id],
    );
    await quota.query("BEGIN");
    await quota.query("LOCK TABLE occ.audit_content_usage IN SHARE MODE");
    state.observeProtectedAudit(
      {
        id,
        schemaVersion: 2,
        source: "occ",
        installationId: controller.installation.id,
        namespaceId,
        occurredAt: new Date().toISOString(),
        kind: "runtime_activity",
        actorId: principal.id,
        action: "agent.message.received",
        resource: { kind: "agent", id: target.agent.id, namespaceId },
        outcome: "success",
        content: [item.descriptor],
      },
      [item.payload],
    );
    await waitUntil(
      "the content writer is blocked at quota reservation",
      async () =>
        (
          await pool.query(
            "SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query ILIKE '%INSERT INTO occ.audit_content_payloads%') AS waiting",
          )
        ).rows[0].waiting,
    );
    const disabled = await inject("PUT", installation, {
      enabled: false,
      allowNamespaceOverride: true,
      allowAuditDeletion: false,
    });
    assert.equal(disabled.statusCode, 200, disabled.body);
    assert.equal(
      disabled.json().data.policy.enabled,
      false,
      "disable completes while quota remains locked",
    );
    await quota.query("COMMIT");
  } finally {
    await quota.query("ROLLBACK").catch(() => {});
    await quota.end();
  }
  await waitUntil(
    "stale content is represented as unavailable after disable",
    async () =>
      (
        await pool.query(
          "SELECT original_status FROM occ.audit_content_descriptors WHERE event_id=$1",
          [id],
        )
      ).rows[0]?.original_status === "unavailable" &&
      state.auditDelivery.health().queuedEvents === 0,
  );
  await state.captureObserver.start(controller.installation.id);
  try {
    const before = state.auditDelivery.health().lostContentItems;
    const disabledId = `aud_${randomUUID()}`;
    state.captureObserver.observe(
      {
        id: disabledId,
        schemaVersion: 2,
        source: "occ",
        installationId: controller.installation.id,
        namespaceId,
        occurredAt: new Date().toISOString(),
        kind: "runtime_activity",
        actorId: principal.id,
        action: "agent.message.received",
        resource: { kind: "agent", id: target.agent.id, namespaceId },
        outcome: "success",
      },
      [{ kind: "message_input", value: "not captured" }],
      secret,
    );
    await waitUntil(
      "disabled capture with a retained Namespace override",
      async () =>
        (
          await pool.query(
            "SELECT original_status FROM occ.audit_content_descriptors WHERE event_id=$1",
            [disabledId],
          )
        ).rows[0]?.original_status === "disabled",
    );
    assert.equal(
      state.auditDelivery.health().lostContentItems,
      before,
      "disabled capture must not manufacture a gap",
    );
  } finally {
    state.captureObserver.stop();
  }
}

export async function checkAuditMetadataRetention(
  fixture: Fixture,
  target: Awaited<ReturnType<Fixture["deployAgent"]>>,
  migrationUrl: string,
) {
  const { app, controller, inject, pool, principal } = fixture;
  const namespaceId = target.namespace.id;
  const capturePath = "/installation/audit-capture-policy";
  const healthPath = "/installation/audit-delivery-health";
  const retentionPath = "/installation/audit-retention-policy";
  const holder = new pg.Client({ connectionString: migrationUrl });
  let initial = (await inject("GET", retentionPath)).json().data;
  if (initial.metadata.retentionDays !== null) {
    const reset = await inject("PUT", retentionPath, {
      expectedVersion: initial.metadata.version,
      retentionDays: null,
    });
    assert.equal(reset.statusCode, 200, reset.body);
    initial = reset.json().data;
  }
  const updateRetention = {
    retentionDays: 30,
    expectedVersion: initial.metadata.version,
    confirmHistoryExpiry: true,
  };
  assert.equal(
    (await app.inject({ method: "PUT", url: retentionPath, payload: updateRetention })).statusCode,
    401,
  );
  // Service API keys cannot mutate audit retention policy; a human session is required.
  const servicePrincipal = await inject(
    "POST",
    `/namespaces/${namespaceId}/iam/service-principals`,
    {},
  );
  assert.equal(servicePrincipal.statusCode, 201, servicePrincipal.body);
  const issuedKey = await inject("POST", "/api/auth/service-keys", {
    servicePrincipalId: servicePrincipal.json().data.id,
    namespaceId,
    name: "audit-retention-rejected-key",
  });
  assert.equal(issuedKey.statusCode, 201, issuedKey.body);
  try {
    const keyAttempt = await app.inject({
      method: "PUT",
      url: retentionPath,
      headers: { [OCC_SERVICE_KEY_HEADER]: issuedKey.json().data.key },
      payload: updateRetention,
    });
    assert.equal(keyAttempt.statusCode, 401, keyAttempt.body);
  } finally {
    const revoked = await inject("DELETE", `/api/auth/service-keys/${issuedKey.json().data.id}`);
    assert.equal(revoked.statusCode, 200, revoked.body);
  }
  assert.equal(
    (await inject("PUT", retentionPath, { ...updateRetention, confirmHistoryExpiry: false }))
      .statusCode,
    409,
  );
  // Finite retention is capped at 36500 days so expiry timestamp subtraction never underflows.
  for (const invalidDays of [36501, 2500000, 3652424]) {
    const rejected = await inject("PUT", retentionPath, {
      ...updateRetention,
      retentionDays: invalidDays,
    });
    assert.equal(rejected.statusCode, 400, rejected.body);
    assert.equal(rejected.json().error.code, "INVALID_REQUEST");
  }

  // Two administrators editing the same initial view cannot both commit.
  const competing = await Promise.all([
    inject("PUT", retentionPath, updateRetention),
    inject("PUT", retentionPath, { ...updateRetention, retentionDays: 60 }),
  ]);
  assert.deepEqual(competing.map((response) => response.statusCode).sort(), [200, 409]);
  const response = competing.find((candidate) => candidate.statusCode === 200)!;
  const { data: configuredRetention, meta } = response.json();
  const retentionVersion = configuredRetention.metadata.version;
  assert.equal(configuredRetention.metadata.updatedBy, principal.id);
  assert.deepEqual(configuredRetention.protectedContent, initial.protectedContent);
  // The database itself enforces the 36500-day cap and revokes DELETE from occ_app.
  await assert.rejects(
    pool.query("UPDATE occ.audit_metadata_retention_policy SET retention_days = 36501"),
    { code: "23514", constraint: "audit_metadata_retention_policy_retention_days_check" },
  );
  await assert.rejects(pool.query("DELETE FROM occ.audit_metadata_retention_policy"), {
    code: "42501",
  });
  const receipt = await pool.query(
    `SELECT actor_id, details FROM occ.audit_events
       WHERE action='audit.retention_policy.updated' AND details->'__occAuditMetadata'->>'requestId'=$1`,
    [meta.requestId],
  );
  assert.equal(receipt.rowCount, 1, "policy and receipt are visible together");
  assert.equal(receipt.rows[0].actor_id, principal.id);
  assert.equal(receipt.rows[0].details.metadataRetentionVersion, retentionVersion);
  assert.equal(receipt.rows[0].details.previousMetadataRetentionDays, null);
  assert.equal(
    receipt.rows[0].details.metadataRetentionDays,
    configuredRetention.metadata.retentionDays,
  );
  const shorter = { retentionDays: 1, expectedVersion: retentionVersion };
  assert.equal((await inject("PUT", retentionPath, shorter)).statusCode, 409);
  const confirmed = { ...shorter, confirmHistoryExpiry: true };
  const noChange = await inject("PUT", retentionPath, {
    retentionDays: configuredRetention.metadata.retentionDays,
    expectedVersion: retentionVersion,
  });
  assert.deepEqual(noChange.json().data, configuredRetention);

  // Enable capture briefly so we can attach an unexpired protected payload to an
  // old event and prove occ.expire_audit_metadata preserves it on schema 0144.
  const captureEnabled = await inject("PUT", capturePath, {
    enabled: true,
    allowNamespaceOverride: false,
    allowAuditDeletion: false,
    contentRetentionDays: 7,
    maxItemBytes: 1024,
    capacityBytes: 4096,
  });
  assert.equal(captureEnabled.statusCode, 200, captureEnabled.body);
  const captureVersion = captureEnabled.json().data.version as string;
  const protectedOldEvent = `aud_${randomUUID()}`;
  const protectedRef = randomUUID();
  const expiredEvent = `aud_${randomUUID()}`;
  const keptEvent = `aud_${randomUUID()}`;
  try {
    await pool.query(
      `INSERT INTO occ.audit_events(id,occurred_at,kind,actor_id,action,namespace_id,resource_kind,resource_id,outcome)
       VALUES($1,now()-interval '3 days','mutation',$6,'openclaw.agents.update',$4,'agent',$5,'success'),
             ($2,now()-interval '3 days','mutation',$6,'openclaw.agents.update',$4,'agent',$5,'success'),
             ($3,now(),'mutation',$6,'openclaw.agents.update',$4,'agent',$5,'success')`,
      [expiredEvent, protectedOldEvent, keptEvent, namespaceId, target.agent.id, principal.id],
    );
    await pool.query(
      `INSERT INTO occ.audit_content_descriptors
         (event_id,ordinal,namespace_id,agent_id,kind,original_status,policy_version,ref,expires_at)
       VALUES($1,0,$2,$3,'message_input','captured',$4,$5,now()+interval '1 day')`,
      [protectedOldEvent, namespaceId, target.agent.id, captureVersion, protectedRef],
    );
    await pool.query(
      `INSERT INTO occ.audit_content_payloads(ref,installation_id,key_id,media_type,sealed)
       VALUES($1,$2,'test-key','text/plain',$3)`,
      [protectedRef, controller.installation.id, Buffer.alloc(32, 1)],
    );

    const expectedAfterCapture = {
      ...configuredRetention,
      protectedContent: {
        newContentRetentionDays: 7,
        capturePolicyVersion: captureVersion,
      },
    };
    let shortenedVersion: string;
    await holder.connect();
    try {
      await holder.query("BEGIN");
      // A policy that can delete evidence requires its receipt even when normal audit observations are delayed.
      await holder.query("LOCK TABLE occ.audit_events IN SHARE MODE");
      const unavailable = await inject("PUT", retentionPath, confirmed);
      assert.equal(unavailable.statusCode, 503, unavailable.body);
      assert.equal(unavailable.json().error.code, "DEPENDENCY_UNAVAILABLE");
      assert.deepEqual((await inject("GET", retentionPath)).json().data, expectedAfterCapture);
      assert.equal(
        (await pool.query("SELECT 1 FROM occ.audit_events WHERE id=$1", [expiredEvent])).rowCount,
        1,
      );
      await holder.query("ROLLBACK");

      // A locked event is still due. Skipping it must not refresh the last successful expiry.
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM occ.audit_events WHERE id=$1 FOR UPDATE", [expiredEvent]);
      const before = (await inject("GET", healthPath)).json().data.cleanup.expiry;
      const shortened = await inject("PUT", retentionPath, confirmed);
      assert.equal(shortened.statusCode, 200, shortened.body);
      shortenedVersion = shortened.json().data.metadata.version;
      await waitUntil(
        "expiry to report the locked event",
        () => fixture.state.auditCleanupHealth().expiry.state === "waiting",
      );
      const waiting = (await inject("GET", healthPath)).json().data.cleanup.expiry;
      assert.equal(waiting.state, "waiting");
      assert.equal(waiting.removedRows, 0);
      assert.equal(waiting.lastSuccessAt, before.lastSuccessAt);
    } finally {
      try {
        await holder.query("ROLLBACK");
      } finally {
        await holder.end();
      }
    }

    fixture.state.wakeAuditLifecycle();
    await waitUntil(
      "bounded lifecycle expires the historical event after the policy commits",
      async () =>
        fixture.state.auditCleanupHealth().expiry.state === "progressing" &&
        (await pool.query("SELECT 1 FROM occ.audit_events WHERE id=$1", [expiredEvent]))
          .rowCount === 0,
    );
    assert.equal(
      (await pool.query("SELECT 1 FROM occ.audit_events WHERE id=$1", [keptEvent])).rowCount,
      1,
    );
    // An older event with unexpired protected content stays intact through metadata expiry.
    assert.equal(
      (await pool.query("SELECT occ.expire_audit_metadata(100) AS count")).rows[0].count,
      0,
    );
    assert.equal(
      (await pool.query("SELECT 1 FROM occ.audit_events WHERE id=$1", [protectedOldEvent]))
        .rowCount,
      1,
    );
    assert.equal(
      (await pool.query("SELECT 1 FROM occ.audit_content_payloads WHERE ref=$1", [protectedRef]))
        .rowCount,
      1,
    );
    const cleanup = (await inject("GET", healthPath)).json().data.cleanup;
    assert.equal(cleanup.expiry.removedRows, 1);
    assert.ok(cleanup.expiry.lastSuccessAt);
    assert.equal(cleanup.expiry.consecutiveFailures, 0);

    // Lengthening a finite retention period cannot expire additional history, so
    // it succeeds without confirmHistoryExpiry.
    const lengthened = await inject("PUT", retentionPath, {
      retentionDays: 30,
      expectedVersion: shortenedVersion,
    });
    assert.equal(lengthened.statusCode, 200, lengthened.body);
    assert.equal(lengthened.json().data.metadata.retentionDays, 30);
    const lengthenedVersion = lengthened.json().data.metadata.version as string;
    assert.notEqual(lengthenedVersion, shortenedVersion);

    const indefinite = await inject("PUT", retentionPath, {
      retentionDays: null,
      expectedVersion: lengthenedVersion,
    });
    assert.equal(indefinite.statusCode, 200, indefinite.body);
    assert.equal(indefinite.json().data.metadata.retentionDays, null);
    assert.ok(indefinite.json().data.metadata.version);
    assert.equal((await inject("PUT", retentionPath, updateRetention)).statusCode, 409);
  } finally {
    await pool.query(
      "UPDATE occ.audit_metadata_retention_policy SET retention_days = NULL WHERE retention_days IS NOT NULL",
    );
    await inject("PUT", capturePath, {
      enabled: false,
      allowNamespaceOverride: false,
      allowAuditDeletion: false,
    });
  }
}
