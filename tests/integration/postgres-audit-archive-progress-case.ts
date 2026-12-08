import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type pg from "pg";
import {
  PostgresAuditArchiveWorker,
  createArchiveCatalogReader,
  DependencyUnavailableError,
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
  const cursor = async () =>
    (
      await pool.query(
        `SELECT to_char(scan_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at,scan_id AS id FROM occ.audit_archive_state`,
      )
    ).rows[0];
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
  const addAt = async (id: string, at: string) =>
    pool.query(
      `INSERT INTO occ.audit_events(id,occurred_at,kind,actor_id,action,namespace_id,resource_kind,resource_id,outcome,details) SELECT $1,$3::timestamptz,kind,actor_id,action,namespace_id,resource_kind,resource_id,outcome,'{}'::jsonb FROM occ.audit_events WHERE id=$2`,
      [id, sourceId, at],
    );
  const fixedId = (group: string, n: number) =>
    `aud_${group}-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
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
  // An interrupted reservation must retain the exact cursor across pages sharing one timestamp.
  const tieAt = (
    await pool.query(
      "SELECT to_char(clock_timestamp()-interval '19 hours', 'YYYY-MM-DD HH24:MI:SS.USOF') AS at",
    )
  ).rows[0].at;
  const tied = Array.from({ length: 16 }, (_, i) => fixedId("10000000", i));
  for (const id of tied) {
    await addAt(id, tieAt);
  }
  await pool.query(
    "UPDATE occ.audit_archive_state SET scan_at=$1::timestamptz,scan_id='',sweep_at=NULL,sweep_id=NULL,batch_rows=4",
    [tieAt],
  );
  const interrupted: Writer = {
    ...writer,
    async writeImmutable(id, key, bytes) {
      if (key.endsWith(".parquet")) {
        throw Object.assign(new Error("interrupted write"), { code: "EIO" });
      }
      await writer.writeImmutable(id, key, bytes);
    },
  };
  for (let page = 0; page < 3; page++) {
    const committed = await cursor();
    await make(interrupted).runOnce();
    assert.ok((await state()).job_id);
    assert.deepEqual(await cursor(), committed);
    const due = `aud_${randomUUID()}`;
    await add(due, "2 days");
    assert.ok((await pool.query("SELECT occ.expire_audit_metadata(1000) AS n")).rows[0].n > 0);
    assert.deepEqual(await cursor(), committed);
    await cleanup();
    await normal.runOnce();
    const before = tied[page * 4 + 3]!;
    assert.equal((await state()).scan_id, before);
    assert.ok(await (await disk()).catalog.find(scope, before));
  }
  const committed = await cursor();
  await make(interrupted).runOnce();
  await make(interrupted).runOnce();
  assert.equal((await state()).job_abandon, true);
  assert.deepEqual(await cursor(), committed);
  await normal.runOnce();
  assert.deepEqual(await cursor(), committed, "splitting preserves the exact tied cursor");
  assert.equal((await state()).batch_rows, 2);
  await normal.runOnce();
  assert.equal((await state()).scan_id, tied[13]);
  const retireTies = `aud_${randomUUID()}`;
  await add(retireTies, "2 days");
  await pool.query("SELECT occ.expire_audit_metadata(1000)");
  await cleanup();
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
          await delay(Math.min(400, n.leaf.length * 30));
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

  // A returned error on one exact-index leaf is private, durable across retries and cannot pin later leaves.
  const expire = `aud_${randomUUID()}`;
  await add(expire, "2 days");
  await pool.query("SELECT occ.expire_audit_metadata(1000)");
  await cleanup();
  const leafAt = (
    await pool.query(
      "SELECT to_char(clock_timestamp()-interval '18 hours', 'YYYY-MM-DD HH24:MI:SS.USOF') AS at",
    )
  ).rows[0].at;
  const baseline = Array.from({ length: 64 }, (_, i) => fixedId("20000000", i * 2));
  for (const id of baseline) {
    await addAt(id, leafAt);
  }
  await pool.query(
    "UPDATE occ.audit_archive_state SET scan_at=$1::timestamptz,scan_id='',sweep_at=NULL,sweep_id=NULL,batch_rows=64",
    [leafAt],
  );
  await normal.runOnce();
  const published = await disk();
  const catalog = JSON.parse(
    Buffer.from(await writer.read("primary", published.pointer.catalog.key, 131072)).toString(),
  );
  const root = JSON.parse(
    Buffer.from(await writer.read("primary", catalog.exact.file.key, 131072)).toString(),
  );
  assert.equal(root.children.length, 2);
  const brokenLeaf = root.children[0].file.key;
  const badRead = fixedId("20000000", 61);
  const goodRead = fixedId("20000000", 63);
  await addAt(badRead, leafAt);
  await addAt(goodRead, leafAt);
  await pool.query(
    "UPDATE occ.audit_archive_state SET scan_at=$1::timestamptz,scan_id=$2,sweep_at=NULL,sweep_id=NULL,batch_rows=1",
    [leafAt, baseline[30]],
  );
  let readCode = "EIO";
  const readFault: Writer = {
    ...writer,
    async read(id, key, max) {
      if (key === brokenLeaf) {
        throw Object.assign(new Error("private volume diagnostic"), { code: readCode });
      }
      return writer.read(id, key, max);
    },
  };
  await assert.rejects(
    createArchiveCatalogReader(readFault, published.pointer).find(scope, badRead),
    (error: unknown) =>
      error instanceof DependencyUnavailableError &&
      error.message === "Archived audit evidence is unavailable." &&
      !("code" in error) &&
      !JSON.stringify(error).includes("private volume diagnostic"),
  );
  await make(readFault).runOnce();
  assert.equal((await state()).job_failures, 1);
  assert.equal((await state()).scan_id, baseline[30]);
  readCode = "ETIMEDOUT";
  const second = make(readFault);
  await second.runOnce();
  assert.equal(second.progress().reasonCode, "AUDIT_ARCHIVE_RETRY_DEFERRED");
  assert.equal((await state()).scan_id, badRead);
  assert.equal(await published.catalog.find(scope, badRead), undefined);
  assert.equal(second.progress().completedEvents, 0);
  // The last original on the same broken leaf is also deferred, then the healthy leaf can publish.
  await make(readFault).runOnce();
  await make(readFault).runOnce();
  await make(readFault).runOnce();
  assert.ok(await (await disk()).catalog.find(scope, goodRead));
  assert.equal(
    (await pool.query("SELECT count(*)::int AS n FROM occ.audit_events WHERE id=$1", [badRead]))
      .rows[0].n,
    1,
  );
}
