import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type pg from "pg";
import {
  PostgresAuditArchiveWorker,
  type ArchiveScope,
  type createArchiveWriter,
} from "../../packages/occ/src/index.ts";
import { publishedAuditArchiveDisk } from "../fixtures/audit-archive-disk.ts";

type Writer = ReturnType<typeof createArchiveWriter>;
export async function checkArchiveProgress(o: {
  pool: pg.Pool;
  pressurePool: pg.Pool;
  writer: Writer;
  directory: string;
  scope: ArchiveScope;
  sourceId: string;
}) {
  const { pool, pressurePool, writer, directory, scope, sourceId } = o;
  const make = (w = writer, passBudgetMs = 15000) =>
    new PostgresAuditArchiveWorker({
      pool: pressurePool,
      writer: w,
      locationId: "primary",
      minimumAgeSeconds: 604800,
      pressurePercent: 85,
      passBudgetMs,
    });
  const normal = make();
  const state = async () => (await pool.query("SELECT * FROM occ.audit_archive_state")).rows[0];
  const cleanup = async () => {
    for (let i = 0; i < 100 && (await state()).cleanup_epoch; i++) {
      await normal.runOnce();
    }
    assert.equal((await state()).cleanup_epoch, null);
  };
  const disk = () => publishedAuditArchiveDisk(pool, scope.installationId, "primary", directory);
  const add = async (id: string, age: string, details: object = {}) =>
    pool.query(
      `INSERT INTO occ.audit_events(id,occurred_at,kind,actor_id,action,namespace_id,resource_kind,resource_id,outcome,details) SELECT $1,clock_timestamp()-$3::interval,kind,actor_id,action,namespace_id,resource_kind,resource_id,outcome,$4::jsonb FROM occ.audit_events WHERE id=$2`,
      [id, sourceId, age, JSON.stringify(details)],
    );
  await cleanup();
  await pool.query(
    "UPDATE occ.audit_archive_state SET scan_at=NULL,scan_id=NULL,sweep_at=NULL,sweep_id=NULL,batch_rows=128",
  );
  const backlog: string[] = [];
  for (let i = 0; i < 260; i++) {
    const id = `aud_${randomUUID()}`;
    backlog.push(id);
    await add(id, "20 hours");
  }
  let prior: string | null = null;
  for (let cycle = 0; cycle < 3; cycle++) {
    await normal.runOnce();
    const f = await disk();
    const s = await state();
    assert.ok(
      s.scan_id && s.scan_id !== prior,
      "expiry must not restart the scan at the oldest page",
    );
    prior = s.scan_id;
    assert.ok(await f.catalog.find(scope, backlog[Math.min(cycle * 128 + 127, 259)]!));
    const due = `aud_${randomUUID()}`;
    await add(due, "2 days");
    assert.ok((await pool.query("SELECT occ.expire_audit_metadata(1000) AS n")).rows[0].n > 0);
    const invalid = await state();
    assert.equal(invalid.catalog_key, null);
    assert.equal(invalid.scan_id, prior);
    assert.equal(
      (await pool.query("SELECT count(*)::int AS n FROM occ.audit_events WHERE id=$1", [due]))
        .rows[0].n,
      0,
    );
    await cleanup();
  }
  // Two real I/O failures survive a process restart and durably reduce the reserved work.
  await pool.query(
    "UPDATE occ.audit_archive_state SET scan_at=NULL,scan_id=NULL,sweep_at=NULL,sweep_id=NULL,batch_rows=8",
  );
  const retryIds: string[] = [];
  for (let i = 0; i < 8; i++) {
    const id = `aud_${randomUUID()}`;
    retryIds.push(id);
    await add(id, "23 hours", {
      workId: randomUUID(),
      operationId: randomUUID(),
      turnId: randomUUID(),
    });
  }
  let failures = 2;
  const failing: Writer = {
    ...writer,
    async writeImmutable(id, key, bytes) {
      if (key.endsWith(".parquet") && failures-- > 0) {
        throw Object.assign(new Error("injected volume I/O failure"), { code: "EIO" });
      }
      await writer.writeImmutable(id, key, bytes);
    },
  };
  await make(failing).runOnce();
  assert.equal((await state()).job_failures, 1);
  await make(failing).runOnce();
  let s = await state();
  assert.equal(s.job_abandon, true);
  assert.equal(s.batch_rows, 4);
  await make().runOnce();
  s = await state();
  assert.equal(s.job_id, null);
  assert.equal(s.batch_rows, 4);
  const slow: Writer = {
    ...writer,
    async writeImmutable(id, key, bytes) {
      if (key.endsWith(".node")) {
        const n = JSON.parse(Buffer.from(bytes).toString());
        if (n.leaf) {
          await delay(Math.min(400, n.leaf.length * 45));
        }
      }
      await writer.writeImmutable(id, key, bytes);
    },
  };
  await make(slow, 650).runOnce();
  s = await state();
  assert.equal(s.job_abandon, true, "a timed-out retry must checkpoint smaller work");
  assert.equal(s.batch_rows, 2);
  await make().runOnce();
  await make(slow, 650).runOnce();
  const f = await disk();
  assert.ok(await f.catalog.find(scope, retryIds[1]!));
  assert.equal((await state()).job_abandon, false);
  // A persistently failing single row is reported and deferred without blocking its neighbor.
  const bad = `aud_${randomUUID()}`;
  const good = `aud_${randomUUID()}`;
  await add(bad, "22 hours");
  await add(good, "22 hours");
  await pool.query(
    "UPDATE occ.audit_archive_state SET batch_rows=1,scan_at=(SELECT occurred_at FROM occ.audit_events WHERE id=$1),scan_id=''",
    [bad],
  );
  failures = 2;
  await make(failing).runOnce();
  await make(failing).runOnce();
  assert.equal((await state()).job_abandon, true);
  const restarted = make();
  await restarted.runOnce();
  assert.equal(restarted.progress().reasonCode, "AUDIT_ARCHIVE_RETRY_DEFERRED");
  assert.equal((await state()).scan_id, bad);
  await make(slow, 650).runOnce();
  assert.ok(await (await disk()).catalog.find(scope, good));
  assert.equal(
    (await pool.query("SELECT count(*)::int AS n FROM occ.audit_events WHERE id=$1", [bad])).rows[0]
      .n,
    1,
  );
  // Selection itself also advances past a timed-out single row; its SQL evidence remains available.
  const selectBad = `aud_${randomUUID()}`;
  await add(selectBad, "21 hours");
  await pool.query(
    "UPDATE occ.audit_archive_state SET batch_rows=1,scan_at=(SELECT occurred_at FROM occ.audit_events WHERE id=$1),scan_id=''",
    [selectBad],
  );
  const slowRead: Writer = {
    ...writer,
    async read(id, key, max) {
      if (key.endsWith(".catalog")) {
        await delay(800);
      }
      return writer.read(id, key, max);
    },
  };
  await make(slowRead, 650).runOnce();
  assert.equal((await state()).scan_id, selectBad);
}
