import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";
import type { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { waitUntil } from "../helpers/wait-for.ts";

type Fixture = Awaited<ReturnType<typeof createPostgresAgentApp>>;

export async function checkAuditCapturePolicy(
  fixture: Fixture,
  namespaceId: string,
  migrationUrl: string,
) {
  const { app, inject, pool, principal } = fixture;
  const installation = "/installation/audit-capture-policy";
  const namespace = `/namespaces/${namespaceId}/audit-capture-policy`;
  assert.equal((await app.inject({ method: "GET", url: installation })).statusCode, 401);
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
  const scoped = await inject("PUT", namespace, { enabled: false });
  assert.equal(scoped.statusCode, 200, scoped.body);
  assert.equal(scoped.json().data.effective.enabled, false);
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
}
