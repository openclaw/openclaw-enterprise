import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import pg from "pg";
import {
  PostgresAuditArchiveWorker,
  archiveSegmentKey,
  createArchiveWriter,
  type ArchiveProgress,
  type AuditArchiveWorkerOptions,
} from "../../packages/occ/src/index.ts";
import { agentAuditDeletionStatus } from "../../packages/occ/src/state/postgres-audit-lifecycle.ts";
import { readAuditArchive } from "../fixtures/audit-archive-disk.ts";
import { commitAckProxy } from "../fixtures/postgres-commit-ack-proxy.ts";
import { waitUntil } from "../helpers/wait-for.ts";

type Writer = ReturnType<typeof createArchiveWriter>;
export function fullArchiveWriter(writer: Writer): Writer {
  return {
    ...writer,
    async availability(id) {
      return { ...(await writer.availability(id)), state: "full" };
    },
  };
}

const fault = (message: string) => Object.assign(new Error(message), { code: "EIO" });
const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

/**
 * The archive writer against a real PostgreSQL and a real directory. Each case leaves every
 * segment live and exact, so the next case starts from a settled archive.
 */
export async function checkAuditArchive(
  t: TestContext,
  o: {
    /** The Installation owner's database URL; it reads the index and plays expiry and purge. */
    migrationUrl: string;
    writerUrl: string;
    appPool: pg.Pool;
    directory: string;
    installationId: string;
    namespaceId: string;
    agentId: string;
    actorId: string;
    report: (progress: ArchiveProgress) => void;
  },
) {
  const { directory } = o;
  const admin = new pg.Pool({ connectionString: o.migrationUrl, max: 3 });
  // A tiny metadata limit is pressure: every event is old enough to publish.
  const pressure = "-c occ.control_plane_audit_max_bytes=1";
  const writerPool = new pg.Pool({ connectionString: o.writerUrl, max: 1, options: pressure });
  const writer = createArchiveWriter({ primary: directory });
  const make = (changes: Partial<AuditArchiveWorkerOptions> = {}) =>
    new PostgresAuditArchiveWorker({
      pool: writerPool,
      writer,
      locationId: "primary",
      minimumAgeSeconds: 604800,
      pressurePercent: 85,
      report: o.report,
      ...changes,
    });
  const worker = make();
  const pass = async (w = worker) => {
    await w.runOnce();
    return w.progress();
  };
  const archive = () => readAuditArchive(admin, directory);
  /** Every segment is live, its file is the published bytes and holds exactly its members' current rows. */
  const assertExact = async () => {
    const a = await archive();
    assert.equal(a.state?.job_id, null);
    const keys = new Set<string>();
    for (const g of a.segments) {
      assert.equal(g.state, "live", `segment ${g.id}`);
      const key = archiveSegmentKey(g.id);
      keys.add(key);
      const file = a.files.get(key);
      assert.ok(file, `segment ${g.id} has its file`);
      assert.equal(file.sha256, g.sha256);
      assert.equal(file.bytes, g.bytes);
      assert.equal(g.rowCount, g.members.length);
      assert.deepEqual(
        g.ordinals,
        g.members.map((_, i) => i),
      );
      assert.deepEqual(
        file.rows,
        g.members.map((id) => a.sources.get(id)),
      );
    }
    assert.deepEqual([...a.files.keys()].sort(), [...keys].sort(), "no file without a segment");
    // Ordinals follow (occurred_at, id) in PostgreSQL's own collation.
    const disorder = await admin.query(
      `SELECT 1 FROM (SELECT m.ordinal,row_number() OVER (PARTITION BY m.segment_id ORDER BY e.occurred_at,e.id)-1 AS expected
         FROM occ.audit_archive_members m JOIN occ.audit_events e ON e.id=m.event_id) o WHERE ordinal<>expected`,
    );
    assert.equal(disorder.rowCount, 0);
    return a;
  };
  const segmentOf = async (id: string) =>
    (
      await admin.query<{ id: string }>(
        "SELECT segment_id::text AS id FROM occ.audit_archive_members WHERE event_id=$1",
        [id],
      )
    ).rows[0]?.id;
  const segmentRow = async (id: string) =>
    (
      await admin.query<{ state: string }>(
        "SELECT state FROM occ.audit_archive_segments WHERE id=$1::bigint",
        [id],
      )
    ).rows[0];
  const jobId = async () =>
    (
      await admin.query<{ id: string | null }>(
        "SELECT job_id::text AS id FROM occ.audit_archive_state",
      )
    ).rows[0]?.id ?? null;
  const settled = async () =>
    (await admin.query("SELECT occ.audit_archive_settled() AS ok")).rows[0].ok as boolean;
  /** IDs present in any file on the volume. */
  const filed = async () => {
    const ids = new Set<string>();
    for (const file of (await archive()).files.values()) {
      for (const row of file.rows) {
        ids.add(row.id);
      }
    }
    return ids;
  };
  const addEvents = async (
    n: number,
    e: { age?: string; at?: string; agentId?: string } = {},
  ): Promise<string[]> =>
    (
      await admin.query<{ id: string }>(
        `INSERT INTO occ.audit_events(id,occurred_at,kind,actor_id,action,namespace_id,resource_kind,resource_id,outcome,details)
         SELECT 'aud_'||gen_random_uuid(),coalesce($2::timestamptz,clock_timestamp()-$3::interval),'mutation',$4,'agent.updated',$5,'agent',$6,'success',jsonb_build_object('n',n)
         FROM generate_series(1,$1::int) n RETURNING id`,
        [n, e.at ?? null, e.age ?? "0 seconds", o.actorId, o.namespaceId, e.agentId ?? o.agentId],
      )
    ).rows.map((r) => r.id);
  /** Delete source rows as expiry and purge do. */
  const deleteEvents = async (ids: string[]) => {
    const c = await admin.connect();
    try {
      await c.query("BEGIN");
      await c.query("SELECT set_config('occ.audit_retention_delete','on',true)");
      await c.query("DELETE FROM occ.audit_events WHERE id=ANY($1::text[])", [ids]);
      await c.query("COMMIT");
    } catch (error) {
      await c.query("ROLLBACK");
      throw error;
    } finally {
      c.release();
    }
  };
  const retention = async (days: number | null) => {
    await admin.query("DELETE FROM occ.audit_metadata_retention_policy");
    if (days !== null) {
      await admin.query(
        "INSERT INTO occ.audit_metadata_retention_policy(installation_id,version,retention_days,updated_by) VALUES($1,$2,$3,$4)",
        [o.installationId, randomUUID(), days, o.actorId],
      );
    }
  };
  const leaseFree = async () => {
    const c = await admin.connect();
    try {
      const free = (
        await c.query(
          "SELECT pg_try_advisory_lock(hashtextextended('occ.audit-archive-writer',0)) AS ok",
        )
      ).rows[0].ok as boolean;
      if (free) {
        await c.query("SELECT pg_advisory_unlock(hashtextextended('occ.audit-archive-writer',0))");
      }
      return free;
    } finally {
      c.release();
    }
  };

  try {
    // No lifecycle job of an earlier case may run underneath these cases.
    await waitUntil(
      "the stopped lifecycle scheduler to finish its batch",
      async () =>
        (
          await admin.query(
            "SELECT 1 FROM pg_stat_activity WHERE pid<>pg_backend_pid() AND state<>'idle' AND (query LIKE '%purge_agent_audit_batch%' OR query LIKE '%expire_audit_%')",
          )
        ).rowCount === 0,
    );
    assert.equal(
      (
        await admin.query(
          "SELECT 1 FROM occ.agent_audit_deletion_jobs WHERE completed_at IS NULL AND blocked_reason IS NULL",
        )
      ).rowCount,
      0,
      "no open purge job competes with these cases",
    );
    // Events an earlier case left past a 30-day retention would expire with this case's events.
    await retention(30);
    while ((await admin.query("SELECT occ.expire_audit_metadata(1000) AS n")).rows[0].n > 0) {
      /* drain */
    }
    await retention(null);

    await t.test("only the isolated writer role reaches the index and the volume", async () => {
      for (const statement of [
        "SELECT 1 FROM occ.audit_archive_segments",
        "SELECT 1 FROM occ.audit_archive_members",
        "SELECT 1 FROM occ.audit_archive_state",
        "SELECT occ.provision_audit_archive_writer()",
      ]) {
        await assert.rejects(o.appPool.query(statement), /permission denied/);
      }
      // The purge status read runs as the app: it may ask whether the archive is settled, nothing more.
      assert.equal(
        (await o.appPool.query("SELECT occ.audit_archive_settled() AS ok")).rows[0].ok,
        true,
      );
      await assert.rejects(
        writerPool.query("SELECT 1 FROM occ.audit_content_payloads"),
        /permission denied/,
      );
      await assert.rejects(
        writerPool.query("DELETE FROM occ.audit_archive_members"),
        /permission denied/,
      );
      const owner = make({ pool: admin });
      assert.equal((await pass(owner)).reasonCode, "AUDIT_ARCHIVE_WRITER_ROLE");
      assert.equal((await admin.query("SELECT 1 FROM occ.audit_archive_state")).rowCount, 0);
    });

    await t.test("a second writer does nothing while the first holds the lease", async () => {
      const holder = await writerPool.connect();
      const otherPool = new pg.Pool({ connectionString: o.writerUrl, max: 1, options: pressure });
      try {
        await holder.query(
          "SELECT pg_advisory_lock(hashtextextended('occ.audit-archive-writer',0))",
        );
        await addEvents(1);
        assert.deepEqual(await pass(make({ pool: otherPool })), make().progress());
      } finally {
        await otherPool.end();
        await holder.query(
          "SELECT pg_advisory_unlock(hashtextextended('occ.audit-archive-writer',0))",
        );
        holder.release();
      }
      assert.equal((await admin.query("SELECT 1 FROM occ.audit_archive_state")).rowCount, 0);
      assert.equal(await exists(join(directory, "volume-identity.json")), false);
      assert.equal(await exists(join(directory, "segments")), false);
    });

    await t.test("one pass publishes more than one segment of verified Parquet", async () => {
      const added = await addEvents(1100);
      // A pass ends after the publication that crosses its budget. A full segment takes well
      // under a second, so a budget of two seconds holds all of these segments.
      const started = Date.now();
      const progress = await pass(make({ passBudgetMs: 2000 }));
      t.diagnostic(
        `the first pass published ${progress.completedEvents} events in ${Date.now() - started} ms`,
      );
      assert.equal(progress.reasonCode, null);
      const a = await assertExact();
      const holders = new Set(await Promise.all(added.map(segmentOf)));
      assert.ok(!holders.has(undefined), "every new event is archived");
      assert.ok(holders.size >= 2, "1,100 events need two segments");
      assert.ok(a.segments.every((g) => g.rowCount <= 1024));
      assert.equal(progress.completedEvents, a.sources.size);
      // An earlier case wrote events dated in the future; the scan stops at the present.
      const last = (
        await admin.query(
          "SELECT id FROM occ.audit_events WHERE occurred_at<=clock_timestamp() ORDER BY occurred_at DESC,id DESC LIMIT 1",
        )
      ).rows[0].id;
      assert.equal(a.state?.scan_id, last, "the scan cursor is the last event");
    });

    await t.test(
      "expiry replaces a segment with one that holds only surviving events",
      async () => {
        // Behind the scan cursor: the sweep publishes each group as one segment.
        const expiring = await addEvents(2, { age: "40 days" });
        const surviving = await addEvents(2, { age: "20 days" });
        await pass();
        const partial = (await segmentOf(expiring[0]!))!;
        const all = await addEvents(2, { age: "41 days" });
        await pass();
        const emptied = (await segmentOf(all[0]!))!;
        const a = await assertExact();
        const membersOf = (id: string) => a.segments.find((g) => g.id === id)?.members;
        assert.deepEqual(new Set(membersOf(partial)), new Set([...expiring, ...surviving]));
        assert.deepEqual(new Set(membersOf(emptied)), new Set(all));

        await retention(30);
        assert.equal(
          (await admin.query("SELECT occ.expire_audit_metadata(1000) AS n")).rows[0].n,
          4,
        );
        assert.equal((await segmentRow(partial))?.state, "dirty");
        assert.equal((await segmentRow(emptied))?.state, "dirty");
        assert.equal(await segmentOf(expiring[0]!), undefined);
        assert.equal(await settled(), false);
        const writes: string[] = [];
        await pass(
          make({
            paused: true,
            writer: {
              ...writer,
              async writeImmutable(...args) {
                writes.push(args[1]);
                return writer.writeImmutable(...args);
              },
            },
          }),
        );
        const after = await assertExact();
        assert.equal(await settled(), true);
        for (const old of [partial, emptied]) {
          assert.equal(await segmentRow(old), undefined);
          assert.equal(await exists(join(directory, archiveSegmentKey(old))), false);
        }
        const replacement = after.segments.find((g) => g.members.includes(surviving[0]!))!;
        assert.deepEqual(new Set(replacement.members), new Set(surviving));
        assert.deepEqual(
          writes,
          [archiveSegmentKey(replacement.id)],
          "an emptied segment writes nothing",
        );
        const ids = await filed();
        assert.ok(![...expiring, ...all].some((id) => ids.has(id)));
        await retention(null);
      },
    );

    await t.test("a purge completes only after the writer removed the purged events", async () => {
      // A paused writer and a full volume still remove; neither publishes new events.
      for (const [name, removing, reason] of [
        ["paused", make({ paused: true }), null],
        ["full", make({ writer: fullArchiveWriter(writer) }), "AUDIT_ARCHIVE_FULL"],
      ] as const) {
        const deleted = `agt_${randomUUID()}`;
        await admin.query(
          "INSERT INTO occ.deleted_agents(agent_id,namespace_id,name,deleted_by_actor_id,deleted_at) VALUES($1,$2,'Archive purge fixture',$3,clock_timestamp())",
          [deleted, o.namespaceId, o.actorId],
        );
        const purged = await addEvents(2, { agentId: deleted });
        const neighbors = await addEvents(2);
        await pass();
        const segment = (await segmentOf(purged[0]!))!;
        assert.equal(await segmentOf(neighbors[0]!), segment);
        const [pending] = await addEvents(1);
        await admin.query("SELECT occ.request_agent_audit_deletion($1,$2,$3)", [
          o.namespaceId,
          deleted,
          o.actorId,
        ]);
        const purge = async () => {
          await admin.query(
            "UPDATE occ.agent_audit_deletion_jobs SET next_attempt_at=clock_timestamp() WHERE agent_id=$1",
            [deleted],
          );
          const n = (await admin.query("SELECT occ.purge_agent_audit_batch(100) AS n")).rows[0].n;
          const job = await admin.query(
            "SELECT 1 FROM occ.agent_audit_deletion_jobs WHERE agent_id=$1 AND completed_at IS NOT NULL",
            [deleted],
          );
          return { n, completed: job.rowCount === 1 };
        };
        // The status the API reads, as the app role.
        const blocked = async () =>
          (
            await agentAuditDeletionStatus(
              (text, values) => o.appPool.query(text, values as unknown[]),
              o.namespaceId,
              deleted,
            )
          )?.blockedReason;
        assert.equal(await blocked(), null, `${name}: events still to delete`);
        assert.deepEqual(await purge(), { n: 2, completed: false });
        assert.equal((await segmentRow(segment))?.state, "dirty");
        assert.equal(await blocked(), "AUDIT_ARCHIVE_NOT_SETTLED", name);
        assert.deepEqual(await purge(), { n: -1, completed: false }, name);
        assert.equal(await blocked(), "AUDIT_ARCHIVE_NOT_SETTLED", name);
        const progress = await pass(removing);
        assert.equal(progress.reasonCode, reason, name);
        assert.equal(progress.pendingEvents, 1, `${name}: the waiting event is reported`);
        assert.ok(progress.oldestPendingAt, name);
        assert.equal(await segmentRow(segment), undefined, name);
        assert.equal(await exists(join(directory, archiveSegmentKey(segment))), false, name);
        assert.equal(await segmentOf(pending!), undefined, `${name}: nothing new is published`);
        assert.equal(await settled(), true, name);
        assert.equal(await blocked(), null, `${name}: settled, the next batch completes`);
        assert.deepEqual(await purge(), { n: 0, completed: true }, name);
        assert.equal(await blocked(), null, `${name}: completed`);
        const ids = await filed();
        assert.ok(!purged.some((id) => ids.has(id)), name);
        assert.ok(ids.has(neighbors[0]!), name);
        await assertExact();
      }
      await pass();
    });

    await t.test("a source deleted after its file was written is never published", async () => {
      const ids = await addEvents(3);
      const victim = ids[1]!;
      let staged: string | undefined;
      const racing = make({
        writer: {
          ...writer,
          async writeImmutable(...args) {
            await writer.writeImmutable(...args);
            if (staged === undefined && args[1].startsWith("segments/")) {
              staged = args[1];
              await deleteEvents([victim]);
            }
          },
        },
      });
      assert.equal((await pass(racing)).reasonCode, null);
      assert.ok(staged);
      assert.equal(await exists(join(directory, staged)), false, "the staged file is removed");
      const a = await assertExact();
      assert.ok(!a.segments.some((g) => archiveSegmentKey(g.id) === staged));
      assert.ok(!(await filed()).has(victim));
      assert.ok(await segmentOf(ids[0]!), "the remaining events are published in the same pass");
      assert.ok(await segmentOf(ids[2]!));

      // Expiry or a purge that holds a selected event makes the publication yield, not fail.
      const [held] = await addEvents(1);
      const lifecycle = await admin.connect();
      try {
        await lifecycle.query("BEGIN");
        await lifecycle.query("SELECT 1 FROM occ.audit_events WHERE id=$1 FOR UPDATE", [held]);
        assert.equal((await pass()).reasonCode, null);
        assert.equal(await jobId(), null);
        assert.equal(await segmentOf(held!), undefined);
      } finally {
        await lifecycle.query("ROLLBACK");
        lifecycle.release();
      }
      await pass();
      assert.ok(await segmentOf(held!));
      await assertExact();
    });

    await t.test(
      "a pass recovers a reserved file and a retired segment left by a crash",
      async () => {
        // (a) The writer stops after writing the file, before publishing it.
        let crash = true;
        const crashing = make({
          writer: {
            ...writer,
            async writeImmutable(...args) {
              await writer.writeImmutable(...args);
              if (crash && args[1].startsWith("segments/")) {
                crash = false;
                throw fault("stopped after the write");
              }
            },
          },
        });
        const [orphaned] = await addEvents(1);
        const failed = await pass(crashing);
        assert.equal(failed.reasonCode, "AUDIT_ARCHIVE_FAILED");
        assert.ok(failed.lastFailureAt);
        const reserved = (await jobId())!;
        assert.ok(reserved);
        assert.equal(await segmentRow(reserved), undefined);
        assert.equal(await exists(join(directory, archiveSegmentKey(reserved))), true);
        assert.equal(await settled(), false);
        const clean = await pass(crashing);
        assert.equal(clean.reasonCode, null, "a clean pass clears the reason");
        assert.equal(clean.lastFailureAt, failed.lastFailureAt, "and keeps the last failure time");
        assert.equal(await exists(join(directory, archiveSegmentKey(reserved))), false);
        assert.notEqual(await segmentOf(orphaned!), reserved);
        assert.ok(await segmentOf(orphaned!));
        await assertExact();

        // (b) The writer stops after retiring a replaced segment, before removing its file.
        const [kept, gone] = await addEvents(2);
        await pass();
        const old = (await segmentOf(kept!))!;
        await deleteEvents([gone!]);
        let removeFails = true;
        const stuck = await pass(
          make({
            writer: {
              ...writer,
              async remove(...args) {
                if (removeFails && args[1] === archiveSegmentKey(old)) {
                  removeFails = false;
                  throw fault("stopped before the removal");
                }
                return writer.remove(...args);
              },
            },
          }),
        );
        assert.equal(stuck.reasonCode, "AUDIT_ARCHIVE_FAILED");
        assert.equal((await segmentRow(old))?.state, "retired");
        assert.equal(await exists(join(directory, archiveSegmentKey(old))), true);
        assert.notEqual(await segmentOf(kept!), old);
        assert.equal(await settled(), false);
        await pass();
        assert.equal(await segmentRow(old), undefined);
        assert.equal(await exists(join(directory, archiveSegmentKey(old))), false);
        assert.equal(await settled(), true);
        await assertExact();
      },
    );

    await t.test("a lost or stalled publication COMMIT leaves one consistent outcome", async () => {
      // The server commits, the reply is lost: published once.
      const lost = await commitAckProxy(o.writerUrl);
      const lostPool = new pg.Pool({ connectionString: lost.url, max: 1, options: pressure });
      try {
        const [event] = await addEvents(1);
        lost.arm();
        assert.equal((await pass(make({ pool: lostPool }))).reasonCode, "AUDIT_ARCHIVE_FAILED");
        assert.ok(lost.observedCommit);
        assert.ok(await segmentOf(event!));
        await assertExact();
      } finally {
        await lost.close();
        await lostPool.end();
      }
      await waitUntil("the lost session to end", leaseFree);
      const [next] = await addEvents(1);
      await pass();
      assert.ok(await segmentOf(next!), "the next pass continues");

      // The COMMIT never reaches the server: the server ends the transaction within about
      // five seconds, a second session takes the state row, and the next pass republishes.
      const silent = await commitAckProxy(o.writerUrl);
      const silentPool = new pg.Pool({ connectionString: silent.url, max: 1, options: pressure });
      const [held] = await addEvents(1);
      silent.arm({ pauseCommit: true });
      const silentWorker = make({ pool: silentPool });
      const running = silentWorker.runOnce();
      try {
        await waitUntil("the publication COMMIT is held", () => silent.commitPaused);
        const heldAt = Date.now();
        const c = await admin.connect();
        try {
          await c.query("BEGIN");
          await c.query("SET LOCAL lock_timeout='7s'");
          await c.query("SELECT 1 FROM occ.audit_archive_state FOR UPDATE");
          await c.query("COMMIT");
        } finally {
          await c.query("ROLLBACK").catch(() => {});
          c.release();
        }
        const waited = Date.now() - heldAt;
        t.diagnostic(`the server ended the stalled publication after ${waited} ms`);
        assert.ok(waited < 6000, "the server ends the stalled transaction");
        await running;
      } finally {
        await silent.close();
        await running;
        await silentPool.end();
      }
      assert.equal(silentWorker.progress().reasonCode, "AUDIT_ARCHIVE_FAILED");
      const reserved = (await jobId())!;
      assert.ok(reserved, "the reservation committed before the stalled transaction");
      assert.equal(await segmentRow(reserved), undefined);
      assert.equal(await segmentOf(held!), undefined);
      await waitUntil("the stalled session to end", leaseFree);
      await pass();
      assert.ok(await segmentOf(held!));
      assert.equal(await exists(join(directory, archiveSegmentKey(reserved))), false);
      await assertExact();
    });

    await t.test("the sweep publishes late events window by window", async () => {
      const at = async (offset: number) =>
        (
          await admin.query<{ id: string; at: string }>(
            "SELECT id,occurred_at::text AS at FROM occ.audit_events ORDER BY occurred_at,id OFFSET $1 LIMIT 1",
            [offset],
          )
        ).rows[0]!;
      const sweepId = async () => (await archive()).state?.sweep_id ?? null;
      assert.equal(await sweepId(), null);
      const behind = (
        await admin.query(
          "SELECT count(*)::int AS n FROM occ.audit_events e,occ.audit_archive_state s WHERE (e.occurred_at,e.id)<=(s.scan_at,s.scan_id)",
        )
      ).rows[0].n as number;
      const window = Math.floor(behind / 3) + 1;
      const sweeper = make({ sweepRows: window });
      await pass(sweeper);
      assert.equal(await sweepId(), (await at(window - 1)).id);
      await pass(sweeper);
      assert.equal(await sweepId(), (await at(2 * window - 1)).id);
      await pass(sweeper);
      assert.equal(await sweepId(), null, "the sweep wraps at the scan cursor");
      // One late event in the first window, one in the last.
      const [early] = await addEvents(1, { at: (await at(10)).at });
      const [lateLast] = await addEvents(1, { at: (await at(2 * window + 10)).at });
      await pass(sweeper);
      assert.ok(await segmentOf(early!));
      assert.equal(await segmentOf(lateLast!), undefined);
      assert.equal(await sweepId(), (await at(2 * window - 1)).id);
      await pass(sweeper);
      assert.ok(await segmentOf(lateLast!));
      await assertExact();
    });

    await t.test("a volume of another Installation is refused and left untouched", async () => {
      const foreign = `${directory}-foreign`;
      await mkdir(foreign);
      try {
        const volumeId = (await admin.query("SELECT volume_id FROM occ.audit_archive_state"))
          .rows[0].volume_id;
        await writeFile(
          join(foreign, "volume-identity.json"),
          JSON.stringify({
            version: 1,
            installationId: randomUUID(),
            locationId: "primary",
            volumeId,
          }),
        );
        const [event] = await addEvents(1);
        const refused = make({ writer: createArchiveWriter({ primary: foreign }) });
        assert.equal((await pass(refused)).reasonCode, "AUDIT_ARCHIVE_VOLUME_MISMATCH");
        assert.deepEqual(await readdir(foreign), ["volume-identity.json"]);
        assert.equal(await segmentOf(event!), undefined);
        // An empty volume in place of the recorded one, for example a recreated claim.
        const empty = `${directory}-empty`;
        await mkdir(empty);
        try {
          const replaced = make({ writer: createArchiveWriter({ primary: empty }) });
          assert.equal((await pass(replaced)).reasonCode, "AUDIT_ARCHIVE_VOLUME_MISMATCH");
          assert.deepEqual(await readdir(empty), []);
          assert.equal(await segmentOf(event!), undefined);
        } finally {
          await rm(empty, { recursive: true, force: true });
        }
        const missing = make({
          writer: createArchiveWriter({ primary: join(foreign, "missing") }),
        });
        assert.equal((await pass(missing)).reasonCode, "AUDIT_ARCHIVE_UNAVAILABLE");
        await pass();
        assert.ok(await segmentOf(event!));
      } finally {
        await rm(foreign, { recursive: true, force: true });
      }
    });

    await t.test(
      "a database that has not verified a volume refuses one that holds segments without an identity",
      async () => {
        // A new or restored database meets an old volume whose identity file is gone. Its segment
        // numbers restart, so its next file collides with an old one; here the old file takes the
        // next number this database reserves.
        const old = `${directory}-old`;
        const next = (
          await admin.query<{ id: string }>(
            "SELECT (last_value+CASE WHEN is_called THEN 1 ELSE 0 END)::text AS id FROM occ.audit_archive_segment_id",
          )
        ).rows[0]!.id;
        const key = archiveSegmentKey(next);
        await mkdir(join(old, dirname(key)), { recursive: true });
        await writeFile(join(old, key), "a segment of another archive");
        const listing = async () => (await readdir(old, { recursive: true })).sort();
        const unverified = () =>
          admin.query("UPDATE occ.audit_archive_state SET volume_verified=false");
        const verified = async () =>
          (await admin.query("SELECT volume_verified FROM occ.audit_archive_state")).rows[0]
            .volume_verified as boolean;
        const [event] = await addEvents(1);
        try {
          const before = await listing();
          await unverified();
          const oldWriter = createArchiveWriter({ primary: old });
          const adopting = make({ writer: oldWriter });
          // Two passes: an adopted volume would lose the old file to the next pass's cleanup.
          const codes = [(await pass(adopting)).reasonCode, (await pass(adopting)).reasonCode];
          assert.deepEqual(
            { codes, files: await listing() },
            { codes: Array(2).fill("AUDIT_ARCHIVE_VOLUME_MISMATCH"), files: before },
            "the old volume is refused, and nothing on it is written or removed",
          );
          assert.equal(await verified(), false);
          assert.equal(await segmentOf(event!), undefined);

          // A volume whose segments directory is empty is still empty, and is adopted. Paused,
          // the pass writes only the identity.
          await rm(join(old, dirname(key)), { recursive: true });
          assert.equal((await pass(make({ paused: true, writer: oldWriter }))).reasonCode, null);
          assert.deepEqual(await listing(), ["segments", "volume-identity.json"]);
          assert.equal(await verified(), true);
        } finally {
          await rm(old, { recursive: true, force: true });
        }
        // As after a crash between writing the identity and recording it: the recorded volume's
        // own identity file is verified again, and publication continues there.
        await unverified();
        await pass();
        assert.equal(await verified(), true);
        assert.ok(await segmentOf(event!));
        await assertExact();
      },
    );
  } finally {
    await writerPool.end();
    await admin.end();
  }
}
