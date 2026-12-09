import type pg from "pg";
import {
  ARCHIVE_MIN_FREE_BYTES,
  type ArchiveProgress,
  type createArchiveWriter,
} from "./audit-archive-storage.ts";
import {
  ARCHIVE_SEGMENT_BYTES,
  ARCHIVE_SEGMENT_FILE_BYTES,
  ARCHIVE_SEGMENT_ROWS,
  archiveRowsJson,
  archiveSegmentKey,
  archiveSha256,
  decodeArchiveSegment,
  encodeArchiveSegment,
  type ArchiveRecord,
} from "./audit-archive-segment.ts";
import { capLocalTimeoutsMs } from "./postgres-audit-client.ts";

type Writer = ReturnType<typeof createArchiveWriter>;
type StateRow = {
  installation_id: string;
  location_id: string;
  volume_id: string;
  volume_verified: boolean;
  scan_at: string | null;
  scan_id: string | null;
  sweep_at: string | null;
  sweep_id: string | null;
  job_id: string | null;
};
type Cursor = { at: string; id: string };
type Pending = ArchiveRecord & { eligible: boolean };
type Selection = {
  /** Rows to publish, in order. Empty when every pending row is ineligible. */
  rows: ArchiveRecord[];
  /** Where the cursor moves once these rows are handled; null restarts the sweep. */
  cursor: Cursor | null;
};
export interface AuditArchiveWorkerOptions {
  readonly pool: pg.Pool;
  readonly writer: Writer;
  readonly locationId: string;
  readonly minimumAgeSeconds: number;
  readonly pressurePercent: number;
  readonly paused?: boolean;
  readonly intervalMs?: number;
  readonly passBudgetMs?: number;
  readonly sweepRows?: number;
  readonly report?: (progress: ArchiveProgress) => void;
}

const DEFAULT_INTERVAL_MS = 30_000;
export const DEFAULT_ARCHIVE_PASS_MS = 15_000;
/** Events behind the scan cursor that one pass re-examines for late arrivals. */
const DEFAULT_SWEEP_ROWS = 50_000;
const timestamp = (column: string) =>
  `to_char(${column} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
// The Installation id is a parameter: a join on occ.installation, which is never analyzed,
// multiplies the planner's row estimate and makes it compile these statements.
const sourceColumns = (installation: string) =>
  `${installation}::text AS "installationId", coalesce(e.namespace_id,'') AS "namespaceId",
  coalesce(occ.audit_agent_owner(e.namespace_id,e.resource_kind,e.resource_id,e.details),'') AS "agentId",
  e.id, ${timestamp("e.occurred_at")} AS "occurredAt",
  e.kind,e.actor_id AS "actorId",e.action,e.resource_kind AS "resourceKind",e.resource_id AS "resourceId",e.outcome,
  coalesce(e.details,'{}'::jsonb)::text AS details`;
// Events that expiry or a requested purge is about to delete are not worth publishing.
const lifecycleSql = `(NOT EXISTS (SELECT 1 FROM occ.audit_metadata_retention_policy p WHERE e.occurred_at < statement_timestamp()-make_interval(days=>p.retention_days)) AND NOT EXISTS (SELECT 1 FROM occ.deleted_agents d WHERE d.namespace_id=e.namespace_id AND d.agent_id=occ.audit_agent_owner(e.namespace_id,e.resource_kind,e.resource_id,e.details) AND d.audit_disposition<>'keep'))`;
const coded = (message: string, code: string) => Object.assign(new Error(message), { code });
// lock_not_available: expiry or a purge holds a row this publication needs. Yield and retry later.
const lockBusy = (error: unknown) =>
  typeof error === "object" && error !== null && "code" in error && error.code === "55P03";

/** One opt-in State job, serialized across writer processes by a dedicated PostgreSQL lease. */
export class PostgresAuditArchiveWorker {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private active: Promise<void> | undefined;
  private running = false;
  private more = false;
  private progressValue: ArchiveProgress = {
    scope: "archive_worker_process",
    pendingEvents: 0,
    oldestPendingAt: null,
    completedEvents: 0,
    lastFailureAt: null,
    reasonCode: null,
  };
  private readonly options: AuditArchiveWorkerOptions;
  constructor(options: AuditArchiveWorkerOptions) {
    this.options = options;
    const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
    const passBudgetMs = options.passBudgetMs ?? DEFAULT_ARCHIVE_PASS_MS;
    const sweepRows = options.sweepRows ?? DEFAULT_SWEEP_ROWS;
    if (
      !Number.isSafeInteger(options.minimumAgeSeconds) ||
      options.minimumAgeSeconds < 1 ||
      !Number.isInteger(options.pressurePercent) ||
      options.pressurePercent < 1 ||
      options.pressurePercent > 100 ||
      !Number.isSafeInteger(intervalMs) ||
      intervalMs < 100 ||
      !Number.isSafeInteger(passBudgetMs) ||
      passBudgetMs < 20 ||
      !Number.isSafeInteger(sweepRows) ||
      sweepRows < 1
    ) {
      throw new TypeError("Invalid archive worker limits.");
    }
  }
  progress(): ArchiveProgress {
    return { ...this.progressValue };
  }
  private update(changes: Partial<ArchiveProgress>) {
    this.progressValue = { ...this.progressValue, ...changes };
    try {
      this.options.report?.(this.progress());
    } catch {
      /* Reporting does not control archival. */
    }
  }
  private failure(reasonCode: string) {
    this.update({ lastFailureAt: new Date().toISOString(), reasonCode });
  }
  start() {
    if (this.running) {
      return;
    }
    this.running = true;
    this.schedule(0);
  }
  private schedule(delay: number) {
    this.timer = setTimeout(() => {
      this.active = this.runOnce().finally(() => {
        this.active = undefined;
        if (this.running) {
          // A pass that ran out of time has more work: continue without the idle wait.
          this.schedule(this.more ? 0 : (this.options.intervalMs ?? DEFAULT_INTERVAL_MS));
        }
      });
    }, delay);
    this.timer.unref?.();
  }
  async stop() {
    this.running = false;
    clearTimeout(this.timer);
    await this.active;
  }

  /**
   * One pass. Every step leaves PostgreSQL and the volume in a state the next pass can
   * continue from: a reserved file without a segment row is removed, and a retired
   * segment's file is removed before its row.
   */
  async runOnce(): Promise<void> {
    const { pool, writer, locationId } = this.options;
    const deadline = Date.now() + (this.options.passBudgetMs ?? DEFAULT_ARCHIVE_PASS_MS);
    let client: pg.PoolClient | undefined;
    let locked = false;
    let failed = false;
    // A connection the server ended reports here, not through the running query.
    const onTransportError = () => {
      failed = true;
    };
    this.more = false;
    try {
      client = await pool.connect();
      client.on("error", onTransportError);
      // These are short index-driven statements. When an estimate passes the JIT threshold,
      // compiling one takes longer than running it (measured: 311 of 656 ms on an idle sweep).
      await client.query("SET jit = off");
      // Being granted to its creator gives the writer nothing; membership in another role would.
      const identity = await client.query<{ ok: boolean }>(
        "SELECT current_user='occ_archive_writer' AND session_user=current_user AND NOT rolsuper AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolbypassrls AND NOT rolreplication AND NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member=pg_roles.oid) AND NOT EXISTS (SELECT 1 FROM pg_database d WHERE d.datname=current_database() AND d.datdba=pg_roles.oid) AND NOT has_database_privilege(current_user,current_database(),'CREATE') AND NOT has_table_privilege(current_user,'occ.audit_content_payloads','SELECT') AND NOT has_any_column_privilege(current_user,'occ.audit_content_payloads','SELECT') AS ok FROM pg_roles WHERE rolname=current_user",
      );
      if (identity.rows[0]?.ok !== true) {
        throw coded("Archive writer credential is not isolated.", "AUDIT_ARCHIVE_WRITER_ROLE");
      }
      const lease = await client.query<{ locked: boolean }>(
        "SELECT pg_try_advisory_lock(hashtextextended('occ.audit-archive-writer',0)) AS locked",
      );
      locked = lease.rows[0]?.locked === true;
      if (!locked) {
        return;
      }
      await client.query(
        `INSERT INTO occ.audit_archive_state(installation_id,location_id) SELECT id,$1 FROM occ.installation ON CONFLICT(installation_id) DO NOTHING`,
        [locationId],
      );
      let state = await this.state(client);
      if (!state) {
        return;
      }
      if (state.location_id !== locationId) {
        throw coded(
          "Archive location changed without a verified move.",
          "AUDIT_ARCHIVE_LOCATION_CHANGED",
        );
      }
      const availability = await writer.availability(locationId);
      if (availability.state !== "available" && availability.state !== "full") {
        this.failure("AUDIT_ARCHIVE_UNAVAILABLE");
        return;
      }
      await this.verifyVolume(client, state);
      const room =
        availability.state === "available" &&
        availability.availableBytes !== null &&
        availability.availableBytes >= ARCHIVE_MIN_FREE_BYTES;
      const deferred: string[] = [];
      let full = false;
      let waiting: readonly ArchiveRecord[] | undefined;
      for (;;) {
        if (!(await this.removeRetired(client, state, deadline))) {
          break;
        }
        state = (await this.state(client))!;
        if (state.job_id) {
          await this.discard(client, state, state.job_id);
          continue;
        }
        if (Date.now() >= deadline) {
          break;
        }
        // Deletion comes first, and proceeds on a paused or full archive.
        const dirty = await client.query<{ id: string }>(
          "SELECT id::text FROM occ.audit_archive_segments WHERE state='dirty' AND id<>ALL($1::bigint[]) ORDER BY id LIMIT 1",
          [deferred],
        );
        if (dirty.rows[0]) {
          if (!(await this.replace(client, state, dirty.rows[0].id))) {
            deferred.push(dirty.rows[0].id);
          }
          continue;
        }
        if (this.options.paused || !room) {
          // Nothing is published now. Report up to one segment of what is waiting.
          waiting = (await this.select(client, state, "scan"))?.rows;
          full = !this.options.paused;
          break;
        }
        if (
          !(await this.publish(client, state, "scan")) &&
          !(await this.publish(client, state, "sweep"))
        ) {
          break;
        }
      }
      this.more = Date.now() >= deadline;
      this.update({
        pendingEvents: waiting?.length ?? 0,
        oldestPendingAt: waiting?.[0] ? waiting[0].occurredAt.slice(0, 23) + "Z" : null,
      });
      if (full) {
        this.failure("AUDIT_ARCHIVE_FULL");
      } else {
        this.update({ reasonCode: null });
      }
    } catch (error) {
      failed = true;
      const code =
        typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
      this.failure(
        code === "ENOSPC" || code === "EDQUOT"
          ? "AUDIT_ARCHIVE_FULL"
          : code.startsWith("AUDIT_ARCHIVE_")
            ? code
            : "AUDIT_ARCHIVE_FAILED",
      );
    } finally {
      if (client) {
        if (locked && !failed) {
          await client
            .query("SELECT pg_advisory_unlock(hashtextextended('occ.audit-archive-writer',0))")
            .catch(() => {
              failed = true;
            });
        }
        client.removeListener("error", onTransportError);
        // Closing the session after a failure also releases the lease and any open transaction.
        client.release(failed);
      }
    }
  }

  private async state(c: pg.PoolClient, lock = false) {
    return (
      await c.query<StateRow>(
        `SELECT installation_id,location_id,volume_id,volume_verified,scan_id,sweep_id,job_id::text AS job_id,${timestamp("scan_at")} AS scan_at,${timestamp("sweep_at")} AS sweep_at FROM occ.audit_archive_state LIMIT 1${lock ? " FOR UPDATE" : ""}`,
      )
    ).rows[0];
  }

  private async verifyVolume(c: pg.PoolClient, s: StateRow) {
    const key = "volume-identity.json";
    const expected = Buffer.from(
      JSON.stringify({
        version: 1,
        installationId: s.installation_id,
        locationId: s.location_id,
        volumeId: s.volume_id,
      }),
    );
    const identity = () =>
      this.options.writer.read(s.location_id, key, 512).catch((error) => {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") {
          return undefined;
        }
        throw error;
      });
    let actual = await identity();
    if (!actual && !s.volume_verified) {
      // Only an empty volume gets an identity. Segments without one belong to another archive,
      // and this database's segment numbers would overwrite and then remove them.
      if (!(await this.options.writer.empty(s.location_id, "segments"))) {
        throw coded(
          "Archive volume holds segments without an identity.",
          "AUDIT_ARCHIVE_VOLUME_MISMATCH",
        );
      }
      try {
        await this.options.writer.writeImmutable(s.location_id, key, expected);
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) {
          throw error;
        }
      }
      actual = await identity();
    }
    // An empty volume in place of the recorded one has no identity file at all.
    if (!actual || !Buffer.from(actual).equals(expected)) {
      throw coded("Archive volume identity mismatch.", "AUDIT_ARCHIVE_VOLUME_MISMATCH");
    }
    if (!s.volume_verified) {
      await c.query(
        "UPDATE occ.audit_archive_state SET volume_verified=true WHERE installation_id=$1 AND volume_id=$2 AND NOT volume_verified",
        [s.installation_id, s.volume_id],
      );
      s.volume_verified = true;
    }
  }

  /** Remove the files of retired segments, then their rows. False when the pass ran out of time. */
  private async removeRetired(c: pg.PoolClient, s: StateRow, deadline: number): Promise<boolean> {
    for (;;) {
      const retired = await c.query<{ id: string }>(
        "SELECT id::text FROM occ.audit_archive_segments WHERE state='retired' ORDER BY id LIMIT 64",
      );
      if (!retired.rows.length) {
        return true;
      }
      for (const { id } of retired.rows) {
        if (Date.now() >= deadline) {
          return false;
        }
        await this.options.writer.remove(s.location_id, archiveSegmentKey(id));
        await c.query("DELETE FROM occ.audit_archive_segments WHERE id=$1 AND state='retired'", [
          id,
        ]);
      }
    }
  }

  // The reservation is committed before any source row is read. A purge that completes
  // while a file is being written therefore sees the reservation and waits.
  private async reserve(c: pg.PoolClient, s: StateRow): Promise<string> {
    const reserved = await c.query<{ job_id: string }>(
      "UPDATE occ.audit_archive_state SET job_id=nextval('occ.audit_archive_segment_id') WHERE installation_id=$1 AND job_id IS NULL AND volume_verified RETURNING job_id::text AS job_id",
      [s.installation_id],
    );
    const jobId = reserved.rows[0]?.job_id;
    if (!jobId) {
      throw new Error("Archive job reservation was refused.");
    }
    return jobId;
  }

  /** Give up a reserved file. A committed publication clears the reservation itself. */
  private async discard(c: pg.PoolClient, s: StateRow, jobId: string) {
    const published = await c.query("SELECT 1 FROM occ.audit_archive_segments WHERE id=$1", [
      jobId,
    ]);
    if (!published.rowCount) {
      await this.options.writer.remove(s.location_id, archiveSegmentKey(jobId));
    }
    await c.query(
      "UPDATE occ.audit_archive_state SET job_id=NULL WHERE installation_id=$1 AND job_id=$2",
      [s.installation_id, jobId],
    );
  }

  private async stage(s: StateRow, jobId: string, rows: ArchiveRecord[], replacement: boolean) {
    const bytes = encodeArchiveSegment(rows);
    const key = archiveSegmentKey(jobId);
    await this.options.writer.writeImmutable(s.location_id, key, bytes, replacement);
    const stored = await this.options.writer.read(s.location_id, key, ARCHIVE_SEGMENT_FILE_BYTES);
    const sha256 = archiveSha256(stored);
    if (
      sha256 !== archiveSha256(bytes) ||
      archiveRowsJson(await decodeArchiveSegment(stored)) !== archiveRowsJson(rows)
    ) {
      throw coded("Archive segment failed readback.", "AUDIT_ARCHIVE_SEGMENT_CORRUPT");
    }
    return { sha256, bytes: bytes.byteLength };
  }

  // Publication transactions are short and bounded, and never span disk I/O.
  private async begin(c: pg.PoolClient, jobId: string) {
    await c.query("BEGIN");
    await capLocalTimeoutsMs(
      (statement, parameters) => c.query(statement, parameters as unknown[]),
      [
        ["lock_timeout", 500],
        ["statement_timeout", 3000],
        ["transaction_timeout", 5000],
      ],
    );
    const current = await this.state(c, true);
    if (current?.job_id !== jobId) {
      throw new Error("Archive publication was superseded.");
    }
  }

  private async insertSegment(
    c: pg.PoolClient,
    jobId: string,
    file: { sha256: string; bytes: number },
    rows: number,
  ) {
    await c.query(
      "INSERT INTO occ.audit_archive_segments(id,sha256,bytes,row_count) VALUES($1,$2,$3,$4)",
      [jobId, file.sha256, file.bytes, rows],
    );
  }

  /**
   * Replace a segment that still holds a deleted event with a file built from the events
   * that remain. False when its membership changed or was locked meanwhile; a later pass retries.
   */
  private async replace(c: pg.PoolClient, s: StateRow, segmentId: string): Promise<boolean> {
    const emptied = await c.query(
      "UPDATE occ.audit_archive_segments g SET state='retired' WHERE g.id=$1 AND g.state='dirty' AND NOT EXISTS (SELECT 1 FROM occ.audit_archive_members m WHERE m.segment_id=g.id)",
      [segmentId],
    );
    if (emptied.rowCount) {
      return true;
    }
    const jobId = await this.reserve(c, s);
    const rows = (
      await c.query<ArchiveRecord>(
        `SELECT ${sourceColumns("$2")} FROM occ.audit_archive_members m JOIN occ.audit_events e ON e.id=m.event_id WHERE m.segment_id=$1 ORDER BY m.ordinal`,
        [segmentId, s.installation_id],
      )
    ).rows;
    if (!rows.length) {
      await this.discard(c, s, jobId);
      return true;
    }
    const file = await this.stage(s, jobId, rows, true);
    const ids = rows.map((r) => r.id);
    try {
      await this.begin(c, jobId);
      const members = await c.query<{ event_id: string }>(
        "SELECT event_id FROM occ.audit_archive_members WHERE segment_id=$1 ORDER BY ordinal FOR UPDATE",
        [segmentId],
      );
      if (
        members.rows.length !== ids.length ||
        members.rows.some((m, index) => m.event_id !== ids[index])
      ) {
        await c.query("ROLLBACK");
        await this.discard(c, s, jobId);
        return false;
      }
      const retired = await c.query(
        "UPDATE occ.audit_archive_segments SET state='retired' WHERE id=$1 AND state='dirty'",
        [segmentId],
      );
      if (retired.rowCount !== 1) {
        throw new Error("Archive segment changed during replacement.");
      }
      await this.insertSegment(c, jobId, file, rows.length);
      await c.query(
        "UPDATE occ.audit_archive_members m SET segment_id=$1::bigint,ordinal=t.position-1 FROM unnest($2::text[]) WITH ORDINALITY AS t(event_id,position) WHERE m.event_id=t.event_id",
        [jobId, ids],
      );
      await c.query(
        "UPDATE occ.audit_archive_state SET job_id=NULL WHERE installation_id=$1 AND job_id=$2",
        [s.installation_id, jobId],
      );
      await c.query("COMMIT");
    } catch (error) {
      await c.query("ROLLBACK").catch(() => {});
      if (lockBusy(error)) {
        await this.discard(c, s, jobId);
        return false;
      }
      throw error;
    }
    return true;
  }

  /**
   * Publish the next events after the scan cursor, or re-examine one window behind it for
   * events that arrived late. True when another call may find more in the same range.
   */
  private async publish(c: pg.PoolClient, s: StateRow, mode: "scan" | "sweep"): Promise<boolean> {
    const preview = await this.select(c, s, mode);
    if (!preview) {
      return false;
    }
    if (!preview.rows.length) {
      await this.advance(c, s, mode, preview.cursor);
      return mode === "scan";
    }
    const jobId = await this.reserve(c, s);
    const selection = await this.select(c, s, mode);
    if (!selection?.rows.length) {
      await this.discard(c, s, jobId);
      return true;
    }
    const { rows, cursor } = selection;
    this.update({
      pendingEvents: rows.length,
      oldestPendingAt: rows[0]!.occurredAt.slice(0, 23) + "Z",
    });
    const file = await this.stage(s, jobId, rows, false);
    const ids = rows.map((r) => r.id);
    try {
      await this.begin(c, jobId);
      const held = await c.query<{ ok: boolean }>(
        "SELECT coalesce(bool_and(occ.hold_audit_event(id)),false) AS ok FROM unnest($1::text[]) AS id",
        [ids],
      );
      if (held.rows[0]?.ok !== true) {
        // A source was deleted after the file was written. The file must not be published.
        await c.query("ROLLBACK");
        await this.discard(c, s, jobId);
        return true;
      }
      await this.insertSegment(c, jobId, file, rows.length);
      await c.query(
        "INSERT INTO occ.audit_archive_members(event_id,segment_id,ordinal) SELECT t.event_id,$1::bigint,t.position-1 FROM unnest($2::text[]) WITH ORDINALITY AS t(event_id,position)",
        [jobId, ids],
      );
      await this.advance(c, s, mode, cursor);
      await c.query(
        "UPDATE occ.audit_archive_state SET job_id=NULL WHERE installation_id=$1 AND job_id=$2",
        [s.installation_id, jobId],
      );
      await c.query("COMMIT");
    } catch (error) {
      await c.query("ROLLBACK").catch(() => {});
      if (lockBusy(error)) {
        await this.discard(c, s, jobId);
        return false;
      }
      throw error;
    }
    this.update({ completedEvents: this.progressValue.completedEvents + rows.length });
    return true;
  }

  private async advance(c: pg.PoolClient, s: StateRow, mode: "scan" | "sweep", to: Cursor | null) {
    if (mode === "scan") {
      await c.query(
        "UPDATE occ.audit_archive_state SET scan_at=$2::timestamptz,scan_id=$3 WHERE installation_id=$1",
        [s.installation_id, to!.at, to!.id],
      );
      s.scan_at = to!.at;
      s.scan_id = to!.id;
    } else {
      await c.query(
        "UPDATE occ.audit_archive_state SET sweep_at=$2::timestamptz,sweep_id=$3 WHERE installation_id=$1",
        [s.installation_id, to?.at ?? null, to?.id ?? null],
      );
      s.sweep_at = to?.at ?? null;
      s.sweep_id = to?.id ?? null;
    }
  }

  /** The next unarchived events in one range, cut to one segment. Undefined when none are pending. */
  private async select(
    c: pg.PoolClient,
    s: StateRow,
    mode: "scan" | "sweep",
  ): Promise<Selection | undefined> {
    let after: Cursor | null;
    let through: Cursor | null = null;
    let young: boolean;
    let wrap = false;
    if (mode === "scan") {
      after = s.scan_at && s.scan_id ? { at: s.scan_at, id: s.scan_id } : null;
      const cap = await c.query<{ pressure: boolean }>(
        `SELECT (pg_total_relation_size('occ.audit_events'::regclass)+pg_total_relation_size('occ.audit_content_descriptors'::regclass)) >= coalesce(nullif(current_setting('occ.control_plane_audit_max_bytes',true),''),'1073741824')::bigint * $1::numeric / 100 AS pressure`,
        [this.options.pressurePercent],
      );
      young = cap.rows[0]?.pressure === true;
    } else {
      if (!s.scan_at || !s.scan_id) {
        return undefined;
      }
      after = s.sweep_at && s.sweep_id ? { at: s.sweep_at, id: s.sweep_id } : null;
      const head = { at: s.scan_at, id: s.scan_id };
      const end = await c.query<Cursor>(
        `SELECT ${timestamp("e.occurred_at")} AS at,e.id FROM occ.audit_events e WHERE ($1::timestamptz IS NULL OR (e.occurred_at,e.id)>($1::timestamptz,$2::text)) AND (e.occurred_at,e.id)<=($3::timestamptz,$4::text) ORDER BY e.occurred_at,e.id OFFSET $5 LIMIT 1`,
        [
          after?.at ?? null,
          after?.id ?? null,
          head.at,
          head.id,
          (this.options.sweepRows ?? DEFAULT_SWEEP_ROWS) - 1,
        ],
      );
      through = end.rows[0] ?? head;
      wrap = !end.rows[0];
      young = true;
    }
    // Every archived event is at or before the scan cursor, so only the sweep can meet one, and
    // the scan stays an index range scan that stops at the limit. The sweep's check is a scalar
    // subquery, one index probe per event of its window: as NOT EXISTS the planner may hash
    // the whole member table, which grows with the archive.
    const unarchived =
      mode === "sweep"
        ? "AND (SELECT true FROM occ.audit_archive_members m WHERE m.event_id=e.id) IS NULL"
        : "";
    const pending = (
      await c.query<Pending>(
        // The limit applies before the per-row owner and lifecycle lookups.
        `SELECT ${sourceColumns("$8")}, ${lifecycleSql} AS eligible
         FROM (
           SELECT e.* FROM occ.audit_events e
           WHERE e.occurred_at<=statement_timestamp()
             AND ($1::boolean OR e.occurred_at<=statement_timestamp()-make_interval(secs=>$2))
             AND ($3::timestamptz IS NULL OR (e.occurred_at,e.id)>($3::timestamptz,$4::text))
             AND ($5::timestamptz IS NULL OR (e.occurred_at,e.id)<=($5::timestamptz,$6::text))
             ${unarchived}
           ORDER BY e.occurred_at,e.id LIMIT $7) e
         ORDER BY e.occurred_at,e.id`,
        [
          young,
          this.options.minimumAgeSeconds,
          after?.at ?? null,
          after?.id ?? null,
          through?.at ?? null,
          through?.id ?? null,
          ARCHIVE_SEGMENT_ROWS,
          s.installation_id,
        ],
      )
    ).rows;
    if (!pending.length) {
      if (mode === "sweep" && (after !== null || !wrap)) {
        // Nothing late in this window: move on, or start again at the oldest event.
        return { rows: [], cursor: wrap ? null : through };
      }
      return undefined;
    }
    const rows: ArchiveRecord[] = [];
    let bytes = 2; // JSON array brackets
    let last: Pending = pending[0]!;
    let cut = pending.length === ARCHIVE_SEGMENT_ROWS;
    for (const candidate of pending) {
      const { eligible, ...row } = candidate;
      if (eligible) {
        const size = Buffer.byteLength(archiveRowsJson([row])) - 1;
        if (rows.length && bytes + size > ARCHIVE_SEGMENT_BYTES) {
          cut = true;
          break;
        }
        bytes += size;
        rows.push(row);
      }
      last = candidate;
    }
    const reached = { at: last.occurredAt, id: last.id };
    return {
      rows,
      cursor: mode === "scan" || cut ? reached : wrap ? null : through,
    };
  }
}
