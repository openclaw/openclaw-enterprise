import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import type { Client } from "pg";
import { waitUntil } from "../helpers/wait-for.ts";
import type { MigrationCommandResult } from "./postgres-migration-transaction-command-cases.ts";

type Database = { app: Client; migrator: Client; migrationUrl: string };
const predecessor = { ok: true, history: "preGatewayVersionPlacements" };
export const gatewayPlacementUpgradeRemedy =
  /settle outstanding Gateway inspection cleanup on its original placement/i;
const oldStart = `UPDATE occ.controller_work SET gateway_version_started = true WHERE idempotency_key = $1 AND claim_token = $2::uuid AND state = 'claimed' AND lease_expires_at > clock_timestamp() AND work_kind = 'gateway_version' AND NOT gateway_version_started AND NOT gateway_creation_resolved RETURNING idempotency_key`;
const id = () => "ivc_" + randomBytes(32).toString("hex");

/** Store one completed 0166 measurement and compare its entire persisted row on demand. */
export async function seedCompletedGatewayCheck(db: Database, namespace: string) {
  const key = id();
  const read = async () =>
    (
      await db.app.query(
        "SELECT to_jsonb(w) AS row FROM occ.controller_work w WHERE idempotency_key=$1",
        [key],
      )
    ).rows;
  await db.app.query(
    `INSERT INTO occ.controller_work(idempotency_key,namespace_id,actor_id,work_kind,backup_version,gateway_image_digest,
       state,created_at,updated_at,available_at,attempt_count,completed_at,reason_code,audit_attempt_id,
       gateway_version_started,gateway_creation_resolved,gateway_creation_receipt,gateway_package_version)
     VALUES ($1,$2,'upgrade-fixture','gateway_version','2026.12.6',$3,'succeeded',now(),now(),now(),2,now(),'VERSION_CHECKED',$4,true,true,$5,'2026.12.14')`,
    [key, namespace, "sha256:" + "a".repeat(64), randomUUID(), randomUUID()],
  );
  const expected = await read();
  assert.equal(expected.length, 1);
  return async () => assert.deepEqual(await read(), expected);
}

/** These are predecessor queue records, not evidence of Kubernetes execution. */
export async function assertGatewayPlacementUpgrade(
  db: Database,
  check: () => Promise<MigrationCommandResult>,
  apply: () => Promise<MigrationCommandResult>,
  snapshot: () => Promise<unknown>,
) {
  const namespace = "ns_" + randomUUID();
  await db.app.query(
    "INSERT INTO occ.namespaces(id,name,status,created_at) VALUES($1,'Placement upgrade','ready',now())",
    [namespace],
  );
  const active = id();
  const verifyCompleted = await seedCompletedGatewayCheck(db, namespace);
  const token = randomUUID();
  await db.app.query(
    `INSERT INTO occ.controller_work
      (idempotency_key, namespace_id, actor_id, work_kind, backup_version, gateway_image_digest,
       state,created_at,updated_at,available_at,attempt_count,claim_token,lease_expires_at)
     VALUES ($1,$2,'upgrade-fixture','gateway_version','2026.12.6',$3,'claimed',now(),now(),now(),1,$4,now()+interval '1 hour')`,
    [active, namespace, "sha256:" + "a".repeat(64), token],
  );
  const rows = async () =>
    (
      await db.migrator.query(
        "SELECT to_jsonb(w) AS row FROM occ.controller_work w WHERE namespace_id=$1 ORDER BY idempotency_key",
        [namespace],
      )
    ).rows;
  const before = await snapshot();
  assert.deepEqual(await check(), predecessor);
  // A real old writer wins the first race. Observe the migrator's exact table lock
  // waiting on that backend before committing its intent.
  const writer = (await db.app.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!
    .pid;
  await db.app.query("BEGIN");
  let attempt: Promise<MigrationCommandResult> | undefined;
  try {
    assert.equal((await db.app.query(oldStart, [active, token])).rowCount, 1);
    attempt = apply();
    await Promise.race([
      waitUntil(
        "0167 writer lock on controller_work",
        async () =>
          (
            await db.migrator.query<{ waiting: boolean }>(
              `SELECT EXISTS (SELECT FROM pg_locks l WHERE l.database=(SELECT oid FROM pg_database WHERE datname=current_database())
             AND l.relation='occ.controller_work'::regclass AND l.mode='ShareRowExclusiveLock'
             AND NOT l.granted AND $1::int=ANY(pg_blocking_pids(l.pid))) AS waiting`,
              [writer],
            )
          ).rows[0]?.waiting,
        { timeoutMs: 30_000, intervalMs: 100 },
      ),
      attempt.then(() => {
        throw new Error("Migration finished before observing the old writer.");
      }),
    ]);
    await db.app.query("COMMIT");
    assert.deepEqual(await attempt, { ok: false, code: "MIGRATION_GATEWAY_INSPECTION_PENDING" });
  } finally {
    await db.app.query("ROLLBACK");
    await attempt;
  }
  for (const knownUid of [false, true]) {
    if (knownUid) {
      assert.equal(
        (
          await db.app.query(
            "UPDATE occ.controller_work SET gateway_creation_resolved=true, gateway_creation_receipt=$2 WHERE idempotency_key=$1",
            [active, randomUUID()],
          )
        ).rowCount,
        1,
      );
    }
    const pending = await rows();
    assert.deepEqual(await check(), { ok: false, code: "MIGRATION_GATEWAY_INSPECTION_PENDING" });
    assert.deepEqual(await apply(), { ok: false, code: "MIGRATION_GATEWAY_INSPECTION_PENDING" });
    assert.deepEqual(await snapshot(), before);
    assert.deepEqual(await rows(), pending);
  }
  // Only the original installation can retire this obligation. The fixture models
  // that terminal row; the migration must neither clear the UID nor create placement.
  await db.app.query(
    `UPDATE occ.controller_work SET state='failed_permanent',reason_code='GATEWAY_VERSION_CLEANUP_RECOVERY',
       completed_at=now(),claim_token=NULL,lease_expires_at=NULL WHERE idempotency_key=$1`,
    [active],
  );
  const noCreate = id();
  await db.app.query(
    `INSERT INTO occ.controller_work(idempotency_key,namespace_id,actor_id,work_kind,backup_version,gateway_image_digest,
       state,created_at,updated_at,available_at,gateway_version_started,gateway_creation_resolved)
     VALUES ($1,$2,'upgrade-fixture','gateway_version','2026.12.6',$3,'queued',now(),now(),now(),true,true)`,
    [noCreate, namespace, "sha256:" + "b".repeat(64)],
  );
  const settled = await rows();
  assert.equal(settled.length, 3);
  assert.deepEqual(await check(), predecessor);
  assert.deepEqual(await apply(), predecessor);
  assert.deepEqual(await rows(), settled);
  await verifyCompleted();
  assert.equal(
    (await db.app.query("SELECT work_id FROM occ.gateway_version_placements")).rowCount,
    0,
  );

  await db.app.query(
    "UPDATE occ.controller_work SET state='failed_permanent',reason_code='VERSION_NOT_CREATED',completed_at=now() WHERE idempotency_key=$1",
    [noCreate],
  );
  await assertLegacyGatewayWriterFenced(db, namespace);
}

// Verify actual deferred constraint enforcement for a fresh install and an upgrade.
export async function assertLegacyGatewayWriterFenced(db: Database, existingNamespace?: string) {
  const namespace = existingNamespace ?? "ns_" + randomUUID();
  if (existingNamespace === undefined) {
    await db.app.query(
      "INSERT INTO occ.namespaces(id,name,status,created_at) VALUES($1,'Legacy writer','ready',now())",
      [namespace],
    );
  }
  const next = id();
  const token = randomUUID();
  await db.app.query(
    `INSERT INTO occ.controller_work(idempotency_key,namespace_id,actor_id,work_kind,backup_version,gateway_image_digest,
       state,created_at,updated_at,available_at,attempt_count,claim_token,lease_expires_at)
     VALUES ($1,$2,'upgrade-fixture','gateway_version','2026.12.14',$3,'claimed',now(),now(),now(),1,$4,now()+interval '1 hour')`,
    [next, namespace, "sha256:" + "c".repeat(64), token],
  );
  const rows = async () =>
    (
      await db.app.query(
        "SELECT to_jsonb(w) AS row FROM occ.controller_work w WHERE idempotency_key=$1",
        [next],
      )
    ).rows;
  const untouched = await rows();
  await db.app.query("BEGIN");
  try {
    assert.equal((await db.app.query(oldStart, [next, token])).rowCount, 1);
    await assert.rejects(db.app.query("COMMIT"), {
      code: "23514",
      message: "Gateway inspection intent requires a saved placement receipt.",
    });
  } finally {
    await db.app.query("ROLLBACK");
  }
  assert.deepEqual(await rows(), untouched);
  assert.equal(
    (await db.app.query("SELECT work_id FROM occ.gateway_version_placements")).rowCount,
    0,
  );
}
