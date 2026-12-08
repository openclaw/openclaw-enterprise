import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { ArchiveProgress, createArchiveWriter } from "./audit-archive-storage.ts";
import {
  archiveSha256,
  archiveRetryCode,
  createArchiveCatalogReader,
  checkArchiveDeadline,
  writeArchiveBatch,
  type ArchivePointer,
  type ArchiveRecord,
  type ArchiveFile,
} from "./audit-archive-catalog.ts";

import {
  MAX_PROTECTED_BATCH_BYTES,
  writeProtectedManifest,
  type ProtectedSource,
} from "./audit-archive-protected.ts";

type Writer = ReturnType<typeof createArchiveWriter>;
type StateRow = {
  installation_id: string;
  location_id: string;
  volume_id: string;
  volume_verified: boolean;
  epoch: string;
  generation: string;
  catalog_key: string | null;
  catalog_sha256: string | null;
  batch_id: string | null;
  scan_at: string | null;
  scan_id: string | null;
  sweep_at: string | null;
  sweep_id: string | null;
  job_id: string | null;
  job_ids: string[] | null;
  cleanup_epoch: string | null;
  batch_rows: number;
  job_failures: number;
  job_abandon: boolean;
};
export interface AuditArchiveWorkerOptions {
  readonly pool: pg.Pool;
  readonly writer: Writer;
  readonly locationId: string;
  readonly minimumAgeSeconds: number;
  readonly pressurePercent: number;
  readonly intervalMs?: number;
  readonly passBudgetMs?: number;
  /** Internal bounded worker limit; may only reduce the default ciphertext budget. */
  readonly protectedBatchBytes?: number;
  readonly report?: (progress: ArchiveProgress) => void;
}
const sourceSql = `SELECT i.id AS "installationId", coalesce(e.namespace_id,'') AS "namespaceId",
  coalesce(occ.audit_agent_owner(e.namespace_id,e.resource_kind,e.resource_id,e.details),'') AS "agentId",
  e.id, to_char(e.occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "occurredAt",
  e.kind,e.actor_id AS "actorId",e.action,e.resource_kind AS "resourceKind",e.resource_id AS "resourceId",e.outcome,
  coalesce(e.details,'{}'::jsonb)::text AS details
  FROM occ.audit_events e CROSS JOIN occ.installation i`;
const lifecycleSql = `(NOT EXISTS (SELECT 1 FROM occ.audit_metadata_retention_policy p WHERE e.occurred_at < statement_timestamp()-make_interval(days=>p.retention_days)) AND NOT EXISTS (SELECT 1 FROM occ.deleted_agents d WHERE d.namespace_id=e.namespace_id AND d.agent_id=occ.audit_agent_owner(e.namespace_id,e.resource_kind,e.resource_id,e.details) AND d.audit_disposition<>'keep'))`;
const pointer = (r: StateRow): ArchivePointer | undefined =>
  r.catalog_key && r.catalog_sha256 && r.batch_id
    ? {
        installationId: r.installation_id,
        locationId: r.location_id,
        volumeId: r.volume_id,
        volumeVerified: r.volume_verified,
        epoch: r.epoch,
        generation: Number(r.generation),
        batchId: r.batch_id,
        catalog: { key: r.catalog_key, sha256: r.catalog_sha256 },
      }
    : undefined;
const hashRows = (rows: readonly ArchiveRecord[]) => archiveSha256(JSON.stringify(rows));
const scope = (r: ArchiveRecord) => ({
  installationId: r.installationId,
  namespaceId: r.namespaceId || null,
  agentId: r.agentId || null,
});

/** One opt-in State job, serialized across writer processes by a dedicated PostgreSQL lease. */
export class PostgresAuditArchiveWorker {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private active: Promise<void> | undefined;
  private running = false;
  private completed = 0;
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
    if (
      !Number.isSafeInteger(options.minimumAgeSeconds) ||
      options.minimumAgeSeconds < 1 ||
      !Number.isInteger(options.pressurePercent) ||
      options.pressurePercent < 1 ||
      options.pressurePercent > 100 ||
      !Number.isSafeInteger(options.intervalMs ?? 30000) ||
      (options.intervalMs ?? 30000) < 100 ||
      !Number.isSafeInteger(options.passBudgetMs ?? 15000) ||
      (options.passBudgetMs ?? 15000) < 20 ||
      !Number.isSafeInteger(options.protectedBatchBytes ?? MAX_PROTECTED_BATCH_BYTES) ||
      (options.protectedBatchBytes ?? MAX_PROTECTED_BATCH_BYTES) < 1 ||
      (options.protectedBatchBytes ?? MAX_PROTECTED_BATCH_BYTES) > MAX_PROTECTED_BATCH_BYTES
    ) {
      throw new TypeError("Invalid archive worker limits.");
    }
  }
  progress(): ArchiveProgress {
    return { ...this.progressValue };
  }
  private update(p: Partial<ArchiveProgress>) {
    this.progressValue = { ...this.progressValue, ...p, completedEvents: this.completed };
    try {
      this.options.report?.(this.progress());
    } catch {
      /* Reporting does not control archival. */
    }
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
          this.schedule(this.options.intervalMs ?? 30000);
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
  async runOnce(): Promise<void> {
    const { pool, writer, locationId } = this.options;
    let client: pg.PoolClient | undefined;
    let locked = false;
    let state: StateRow | undefined;
    const deadline = Date.now() + (this.options.passBudgetMs ?? 15000);
    let transportError: Error | undefined;
    const onTransportError = (error: Error) => {
      transportError ??= error;
    };
    try {
      client = await pool.connect();
      client.on("error", onTransportError);
      const l = await client.query<{ locked: boolean }>(
        "SELECT pg_try_advisory_lock(hashtextextended('occ.audit-archive-writer',0)) AS locked",
      );
      locked = l.rows[0]?.locked === true;
      if (!locked) {
        return;
      }
      await client.query(
        `INSERT INTO occ.audit_archive_state(installation_id,location_id) SELECT id,$1 FROM occ.installation ON CONFLICT(installation_id) DO NOTHING`,
        [locationId],
      );
      state = await this.state(client);
      if (!state) {
        return;
      }
      if (state.location_id !== locationId) {
        throw new Error("Archive location changed without a verified move.");
      }
      if (state.job_id && !state.volume_verified) {
        this.failure("AUDIT_ARCHIVE_UNAVAILABLE");
        return;
      }
      // A pending job may need cleanup even when a write probe cannot succeed.
      // Check its recorded volume without writing before probing or removing files.
      const pendingVerified = Boolean(state.job_id && state.volume_verified);
      if (pendingVerified) {
        await this.verifyVolume(client, state);
      }
      const availability = await writer.availability(locationId);
      if (
        availability.state !== "available" &&
        !(
          state.volume_verified &&
          (state.cleanup_epoch || state.job_abandon || state.job_id) &&
          availability.state === "full"
        )
      ) {
        this.failure(
          availability.state === "full" ? "AUDIT_ARCHIVE_FULL" : "AUDIT_ARCHIVE_UNAVAILABLE",
        );
        return;
      }
      const belowReserve =
        availability.state === "full" ||
        availability.availableBytes === null ||
        availability.availableBytes < 16 * 1024 * 1024;
      if (belowReserve && !state.volume_verified) {
        this.failure("AUDIT_ARCHIVE_FULL");
        return;
      }
      if (!pendingVerified) {
        await this.verifyVolume(client, state);
      }
      if (state.cleanup_epoch) {
        const done = await writer.removeUnreferencedBatch(
          locationId,
          `epochs/${state.cleanup_epoch}`,
          100,
          deadline,
        );
        if (!done && Date.now() >= deadline) {
          this.failure("AUDIT_ARCHIVE_BUDGET_EXCEEDED");
        }
        if (done) {
          await this.verifyVolume(client, state);
          await client.query(
            "UPDATE occ.audit_archive_state SET cleanup_epoch=NULL WHERE installation_id=$1 AND cleanup_epoch=$2 AND volume_id=$3 AND volume_verified AND catalog_key IS NULL AND job_id IS NULL",
            [state.installation_id, state.cleanup_epoch, state.volume_id],
          );
        }
        return;
      }
      if (state.job_abandon) {
        await this.cancel(client, state, "AUDIT_ARCHIVE_RETRY_SPLIT", deadline);
        return;
      }
      checkArchiveDeadline(deadline);
      if (belowReserve) {
        if (state.job_id) {
          await this.abandonForSplit(client, state, false);
          await this.cancel(client, state, "AUDIT_ARCHIVE_RETRY_SPLIT", deadline);
        } else {
          this.failure("AUDIT_ARCHIVE_FULL");
        }
        return;
      }
      if (!state.job_id) {
        await this.select(client, state, deadline);
        state = await this.state(client);
        if (!state?.job_id) {
          return;
        }
      }
      const rows = await this.sources(client, state.job_ids!);
      if (rows.length !== state.job_ids!.length || !(await this.eligible(client, rows))) {
        await this.cancel(client, state, "AUDIT_ARCHIVE_SOURCE_CHANGED", deadline);
        return;
      }
      this.update({
        pendingEvents: rows.length,
        oldestPendingAt: rows[0]?.occurredAt.slice(0, 23) + "Z",
        reasonCode: null,
      });
      const previous = pointer(state);
      // Size inherited jobs before reading any bytea values into memory.
      const protectedJob = await this.protectedSize(client, state.job_ids!);
      const protectedBytes = protectedJob.bytes;
      if (
        protectedJob.orphan ||
        protectedBytes > (this.options.protectedBatchBytes ?? MAX_PROTECTED_BATCH_BYTES)
      ) {
        await this.abandonForSplit(client, state);
        await this.cancel(client, state, "AUDIT_ARCHIVE_RETRY_SPLIT", deadline);
        return;
      }
      if (availability.availableBytes! < 16 * 1024 * 1024 + protectedBytes) {
        // An interrupted pass may have consumed free space with verified but unpublished
        // ciphertext. Clean only that fenced job rather than reserving its bytes twice.
        const marker = `epochs/${state.epoch}/jobs/${state.job_id}/protected/snapshot`;
        let staged = false;
        try {
          checkArchiveDeadline(deadline);
          await writer.read(locationId, marker, 64);
          staged = true;
        } catch (error) {
          if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
            throw error;
          }
        }
        if (staged) {
          await this.abandonForSplit(client, state, false);
          await this.cancel(client, state, "AUDIT_ARCHIVE_RETRY_SPLIT", deadline);
        } else {
          this.failure("AUDIT_ARCHIVE_FULL");
        }
        return;
      }
      const protectedSources = await this.protectedSources(client, state.job_ids!);
      if (
        protectedSources.reduce((n, d) => n + (d.sealed?.byteLength ?? 0), 0) >
        (this.options.protectedBatchBytes ?? MAX_PROTECTED_BATCH_BYTES)
      ) {
        await this.abandonForSplit(client, state);
        await this.cancel(client, state, "AUDIT_ARCHIVE_RETRY_SPLIT", deadline);
        return;
      }
      const contentRefs = this.contentRefs(protectedSources);
      const protectedFiles = new Map<string, ArchiveFile>();
      let next: ArchivePointer;
      try {
        const checkDeadline = () => checkArchiveDeadline(deadline);
        const boundedWriter = {
          ...writer,
          read: async (...args: Parameters<Writer["read"]>) => {
            checkDeadline();
            const value = await writer.read(...args);
            checkDeadline();
            return value;
          },
          writeImmutable: async (...args: Parameters<Writer["writeImmutable"]>) => {
            checkDeadline();
            await writer.writeImmutable(...args);
            checkDeadline();
          },
        };
        const directory = `epochs/${state.epoch}/jobs/${state.job_id}`;
        if (protectedSources.length) {
          // A retry may not publish a job containing ciphertext staged from a
          // different descriptor/deadline snapshot after an interrupted pass.
          const marker = `${directory}/protected/snapshot`;
          const expected = Buffer.from(this.protectedHash(protectedSources));
          try {
            await boundedWriter.writeImmutable(locationId, marker, expected);
          } catch (error) {
            if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) {
              throw error;
            }
          }
          const actual = await boundedWriter.read(locationId, marker, expected.byteLength);
          if (!Buffer.from(actual).equals(expected)) {
            throw Object.assign(new Error("Protected archive staging changed."), {
              code: "AUDIT_ARCHIVE_STAGING_CORRUPT",
            });
          }
        }
        for (const row of rows) {
          const items = protectedSources.filter((d) => d.eventId === row.id);
          if (items.length) {
            protectedFiles.set(
              row.id,
              await writeProtectedManifest(
                boundedWriter,
                locationId,
                directory,
                scope(row),
                row.id,
                items,
              ),
            );
          }
        }
        next = await writeArchiveBatch(
          boundedWriter,
          {
            installationId: state.installation_id,
            locationId,
            volumeId: state.volume_id,
            volumeVerified: state.volume_verified,
            epoch: state.epoch,
            generation: Number(state.generation) + 1,
            batchId: state.job_id,
          },
          previous,
          rows,
          deadline,
          contentRefs,
          protectedFiles,
        );
      } catch (error) {
        if (
          error instanceof Error &&
          "code" in error &&
          error.code === "AUDIT_ARCHIVE_STAGING_CORRUPT"
        ) {
          await this.cancel(client, state, "AUDIT_ARCHIVE_STAGING_CORRUPT", deadline);
          return;
        }
        throw error;
      }
      try {
        await client.query("BEGIN");
        await client.query("SET LOCAL lock_timeout='500ms'; SET LOCAL statement_timeout='3000ms'");
        const current = await this.state(client, true);
        if (
          !current ||
          current.job_id !== state.job_id ||
          current.epoch !== state.epoch ||
          current.generation !== state.generation ||
          current.cleanup_epoch
        ) {
          throw new Error("Archive publication was superseded.");
        }
        const checked = await this.sources(client, state.job_ids!, true);
        if (
          hashRows(checked) !== hashRows(rows) ||
          this.protectedHash(protectedSources) !==
            this.protectedHash(await this.protectedSources(client, state.job_ids!)) ||
          !(await this.eligible(client, checked))
        ) {
          throw Object.assign(new Error("Archive source changed before publication."), {
            code: "AUDIT_ARCHIVE_SOURCE_CHANGED",
          });
        }
        await client.query(
          `UPDATE occ.audit_archive_state SET generation=$2,catalog_key=$3,catalog_sha256=$4,batch_id=$5,scan_at=$6::timestamptz,scan_id=$7,job_id=NULL,job_ids=NULL,job_failures=0,job_abandon=false WHERE installation_id=$1`,
          [
            state.installation_id,
            next.generation,
            next.catalog.key,
            next.catalog.sha256,
            next.batchId,
            rows.at(-1)!.occurredAt,
            rows.at(-1)!.id,
          ],
        );
        await client.query("COMMIT");
      } catch (error) {
        const rolledBack = await client.query("ROLLBACK").then(
          () => true,
          () => false,
        );
        if (!rolledBack || transportError) {
          client.release(true);
          client.removeListener("error", onTransportError);
          client = undefined;
          locked = false;
          transportError = undefined;
          client = await pool.connect();
          client.on("error", onTransportError);
        }
        const current = await this.state(client).catch(() => undefined);
        if (current?.batch_id !== state.job_id) {
          if (
            error instanceof Error &&
            "code" in error &&
            error.code === "AUDIT_ARCHIVE_SOURCE_CHANGED"
          ) {
            await this.cancel(client, state, "AUDIT_ARCHIVE_SOURCE_CHANGED", deadline);
            return;
          }
          throw error;
        }
      }
      this.completed += rows.length;
      this.update({ pendingEvents: 0, oldestPendingAt: null, reasonCode: null });
    } catch (error) {
      const code =
        archiveRetryCode(error) ??
        (typeof error === "object" && error !== null && "code" in error ? String(error.code) : "");
      if (
        client &&
        locked &&
        state &&
        !transportError &&
        (code === "AUDIT_ARCHIVE_BUDGET_EXCEEDED" || code === "EIO" || code === "ETIMEDOUT")
      ) {
        await this.retryFailure(client, state, code).catch(() => {});
      }
      this.failure(
        code === "ENOSPC" || code === "EDQUOT"
          ? "AUDIT_ARCHIVE_FULL"
          : code === "AUDIT_ARCHIVE_BUDGET_EXCEEDED"
            ? code
            : "AUDIT_ARCHIVE_FAILED",
      );
    } finally {
      if (client) {
        if (locked) {
          await client
            .query("SELECT pg_advisory_unlock(hashtextextended('occ.audit-archive-writer',0))")
            .catch(() => {});
        }
        client.release(transportError !== undefined);
        client.removeListener("error", onTransportError);
      }
    }
  }
  private failure(reasonCode: string) {
    this.update({ lastFailureAt: new Date().toISOString(), reasonCode });
  }
  private async state(c: pg.PoolClient, lock = false) {
    return (
      await c.query<StateRow>(
        `SELECT *,to_char(scan_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS scan_at,to_char(sweep_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS sweep_at FROM occ.audit_archive_state LIMIT 1${lock ? " FOR UPDATE" : ""}`,
      )
    ).rows[0];
  }
  private async sources(c: pg.PoolClient, ids: string[], lock = false): Promise<ArchiveRecord[]> {
    if (lock) {
      await c.query("SELECT bool_and(occ.hold_audit_event(id)) FROM unnest($1::text[]) AS id", [
        ids,
      ]);
    }
    return (
      await c.query<ArchiveRecord>(
        `${sourceSql} WHERE e.id=ANY($1::text[]) ORDER BY e.occurred_at,e.id`,
        [ids],
      )
    ).rows;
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
    if (!s.volume_verified) {
      try {
        await this.options.writer.writeImmutable(s.location_id, key, expected);
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) {
          throw error;
        }
      }
    }
    const actual = await this.options.writer.read(s.location_id, key, 512);
    if (!Buffer.from(actual).equals(expected)) {
      throw new Error("Archive volume identity mismatch.");
    }
    if (!s.volume_verified) {
      await c.query(
        "UPDATE occ.audit_archive_state SET volume_verified=true WHERE installation_id=$1 AND volume_id=$2 AND NOT volume_verified",
        [s.installation_id, s.volume_id],
      );
      s.volume_verified = true;
    }
  }
  private async protectedSize(
    c: pg.PoolClient,
    ids: string[],
  ): Promise<{ bytes: number; orphan: boolean }> {
    const r = await c.query<{ bytes: string; orphan: boolean }>(
      `SELECT coalesce(sum(p.stored_bytes),0)::text AS bytes,coalesce(bool_or(p.ref IS NULL),false) AS orphan FROM occ.audit_content_descriptors d LEFT JOIN occ.audit_content_payloads p USING(ref) WHERE d.event_id=ANY($1::text[]) AND d.ref IS NOT NULL AND d.removed_at IS NULL AND d.expires_at>clock_timestamp()`,
      [ids],
    );
    const bytes = Number(r.rows[0]?.bytes);
    return {
      bytes: Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : MAX_PROTECTED_BATCH_BYTES + 1,
      orphan: r.rows[0]?.orphan === true,
    };
  }
  private async abandonForSplit(c: pg.PoolClient, s: StateRow, split = true) {
    await c.query(
      `UPDATE occ.audit_archive_state SET job_abandon=true,batch_rows=CASE WHEN $3 THEN greatest(1,least(batch_rows,cardinality(job_ids))/2) ELSE batch_rows END WHERE installation_id=$1 AND job_id=$2 AND batch_id IS DISTINCT FROM $2::uuid`,
      [s.installation_id, s.job_id, split],
    );
    s.job_abandon = true;
  }
  private async protectedSources(c: pg.PoolClient, ids: string[]): Promise<ProtectedSource[]> {
    const result = await c.query<ProtectedSource>(
      `SELECT d.event_id AS "eventId",d.ordinal,d.namespace_id AS "namespaceId",d.agent_id AS "agentId",d.kind,d.original_status AS status,d.policy_version AS "policyVersion",d.ref::text AS ref,
      to_char(d.expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "expiresAt",
      to_char(d.removed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "removedAt",d.removal_reason AS "removalReason",
      p.key_id AS "keyId",p.media_type AS "mediaType",p.sealed
      FROM occ.audit_content_descriptors d JOIN occ.audit_events e ON e.id=d.event_id
      LEFT JOIN occ.audit_content_payloads p ON p.ref=d.ref AND p.installation_id=(SELECT id FROM occ.installation) AND d.removed_at IS NULL AND d.expires_at>clock_timestamp()
      WHERE d.event_id=ANY($1::text[]) AND e.namespace_id=d.namespace_id AND e.resource_kind='agent' AND e.resource_id=d.agent_id ORDER BY d.event_id,d.ordinal`,
      [ids],
    );
    return result.rows;
  }
  private protectedHash(rows: readonly ProtectedSource[]) {
    return archiveSha256(
      JSON.stringify(
        rows.map(({ sealed, ...rest }) => ({
          ...rest,
          sealed: sealed ? archiveSha256(sealed) : null,
        })),
      ),
    );
  }
  private contentRefs(rows: readonly ProtectedSource[]): Map<string, string[]> {
    const refs = new Map<string, string[]>();
    for (const row of rows) {
      if (row.ref) {
        refs.set(row.eventId, [...(refs.get(row.eventId) ?? []), row.ref]);
      }
    }
    for (const values of refs.values()) {
      values.sort();
    }
    return refs;
  }
  private async eligible(c: pg.PoolClient, rows: readonly ArchiveRecord[]) {
    if (!rows.length) {
      return false;
    }
    const x = await c.query<{ ok: boolean }>(
      `SELECT count(*)=$2::int AND coalesce(bool_and(e.occurred_at<=statement_timestamp() AND ${lifecycleSql}),false) AS ok FROM occ.audit_events e WHERE e.id=ANY($1::text[])`,
      [rows.map((r) => r.id), rows.length],
    );
    return x.rows[0]?.ok === true;
  }
  private async select(c: pg.PoolClient, s: StateRow, deadline: number) {
    checkArchiveDeadline(deadline);
    const cap = await c.query<{ pressure: boolean }>(
      `SELECT (pg_total_relation_size('occ.audit_events'::regclass)+pg_total_relation_size('occ.audit_content_descriptors'::regclass)) >= coalesce(nullif(current_setting('occ.control_plane_audit_max_bytes',true),''),'1073741824')::bigint * $1::numeric / 100 AS pressure`,
      [this.options.pressurePercent],
    );
    const pressure = cap.rows[0]?.pressure === true;
    const candidate = `e.occurred_at<=statement_timestamp() AND ($1::boolean OR e.occurred_at<=statement_timestamp()-make_interval(secs=>$2)) AND ${lifecycleSql}`;
    if (!s.sweep_at) {
      const top = (
        await c.query<{ at: string; id: string }>(
          `SELECT to_char(e.occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at,e.id FROM occ.audit_events e WHERE ${candidate} ORDER BY e.occurred_at DESC,e.id DESC LIMIT 1`,
          [pressure, this.options.minimumAgeSeconds],
        )
      ).rows[0];
      if (!top) {
        this.update({ pendingEvents: 0, oldestPendingAt: null });
        return;
      }
      await c.query(
        "UPDATE occ.audit_archive_state SET sweep_at=$2::timestamptz,sweep_id=$3 WHERE installation_id=$1 AND sweep_at IS NULL AND job_id IS NULL AND generation=$4",
        [s.installation_id, top.at, top.id, s.generation],
      );
      s.sweep_at = top.at;
      s.sweep_id = top.id;
    }
    const result = await c.query<ArchiveRecord>(
      `${sourceSql} WHERE ${candidate} AND ($3::timestamptz IS NULL OR (e.occurred_at,e.id)>($3::timestamptz,$4::text)) AND (e.occurred_at,e.id)<=($6::timestamptz,$7::text) ORDER BY e.occurred_at,e.id LIMIT $5`,
      [
        pressure,
        this.options.minimumAgeSeconds,
        s.scan_at,
        s.scan_id,
        s.batch_rows,
        s.sweep_at,
        s.sweep_id,
      ],
    );
    if (!result.rows.length) {
      await c.query(
        "UPDATE occ.audit_archive_state SET scan_at=NULL,scan_id=NULL,sweep_at=NULL,sweep_id=NULL WHERE installation_id=$1 AND job_id IS NULL",
        [s.installation_id],
      );
      this.update({ pendingEvents: 0, oldestPendingAt: null });
      return;
    }
    const old = pointer(s);
    const boundedReader = {
      read: async (location: string, key: string, max: number) => {
        checkArchiveDeadline(deadline);
        const bytes = await this.options.writer.read(location, key, max);
        checkArchiveDeadline(deadline);
        return bytes;
      },
    };
    const reader = old ? createArchiveCatalogReader(boundedReader, old) : undefined;
    const sizes = await c.query<{ event_id: string; bytes: string; orphan: boolean }>(
      `SELECT d.event_id,coalesce(sum(p.stored_bytes),0)::text AS bytes,bool_or(p.ref IS NULL) AS orphan FROM occ.audit_content_descriptors d LEFT JOIN occ.audit_content_payloads p USING(ref) WHERE d.event_id=ANY($1::text[]) AND d.ref IS NOT NULL AND d.removed_at IS NULL AND d.expires_at>clock_timestamp() GROUP BY d.event_id`,
      [result.rows.map((r) => r.id)],
    );
    const byId = new Map(sizes.rows.map((r) => [r.event_id, r]));
    const selected: ArchiveRecord[] = [];
    let bytes = 0;
    let last = result.rows[0]!;
    try {
      for (const row of result.rows) {
        checkArchiveDeadline(deadline);
        if (Buffer.byteLength(row.details) > 16384) {
          this.failure("AUDIT_ARCHIVE_RECORD_TOO_LARGE");
          last = row;
          continue;
        }
        const existing = reader ? await reader.find(scope(row), row.id) : undefined;
        if (!existing || existing.protectedFormat !== 1) {
          const source = byId.get(row.id);
          if (source?.orphan) {
            this.failure("AUDIT_ARCHIVE_RETRY_DEFERRED");
            last = row;
            continue;
          }
          const size = Number(source?.bytes ?? 0);
          if (bytes + size > (this.options.protectedBatchBytes ?? MAX_PROTECTED_BATCH_BYTES)) {
            if (!selected.length) {
              this.failure("AUDIT_ARCHIVE_RETRY_DEFERRED");
              last = row;
            }
            break;
          }
          bytes += size;
          selected.push(row);
        }
        last = row;
      }
    } catch (error) {
      const code =
        archiveRetryCode(error) ??
        (error instanceof Error && "code" in error ? String(error.code) : "");
      if (code !== "EIO" && code !== "ETIMEDOUT" && code !== "AUDIT_ARCHIVE_BUDGET_EXCEEDED") {
        throw error;
      }
      const row = result.rows[0]!;
      const updated = await c.query<{ deferred: boolean }>(
        `UPDATE occ.audit_archive_state SET
          scan_at=CASE WHEN batch_rows=1 AND ($5::boolean OR job_failures>=1) THEN $2::timestamptz ELSE scan_at END,
          scan_id=CASE WHEN batch_rows=1 AND ($5::boolean OR job_failures>=1) THEN $3 ELSE scan_id END,
          job_failures=CASE WHEN batch_rows>1 OR $5::boolean OR job_failures>=1 THEN 0 ELSE job_failures+1 END,
          batch_rows=greatest(1,batch_rows/2)
          WHERE installation_id=$1 AND job_id IS NULL AND generation=$4
          RETURNING scan_at=$2::timestamptz AND scan_id=$3 AS deferred`,
        [
          s.installation_id,
          row.occurredAt,
          row.id,
          s.generation,
          code === "AUDIT_ARCHIVE_BUDGET_EXCEEDED",
        ],
      );
      this.failure(
        updated.rows[0]?.deferred
          ? "AUDIT_ARCHIVE_RETRY_DEFERRED"
          : code === "AUDIT_ARCHIVE_BUDGET_EXCEEDED"
            ? code
            : "AUDIT_ARCHIVE_FAILED",
      );
      return;
    }
    await c.query(
      `UPDATE occ.audit_archive_state SET scan_at=CASE WHEN $4::uuid IS NULL THEN $2::timestamptz ELSE scan_at END,scan_id=CASE WHEN $4::uuid IS NULL THEN $3 ELSE scan_id END,job_id=$4,job_ids=$5,job_failures=0 WHERE installation_id=$1 AND job_id IS NULL AND cleanup_epoch IS NULL AND generation=$6`,
      [
        s.installation_id,
        last.occurredAt,
        last.id,
        selected.length ? randomUUID() : null,
        selected.length ? selected.map((r) => r.id) : null,
        s.generation,
      ],
    );
  }
  private async retryFailure(c: pg.PoolClient, s: StateRow, code: string) {
    if (!s.job_id) {
      await c.query(
        "UPDATE occ.audit_archive_state SET batch_rows=greatest(1,batch_rows/2) WHERE installation_id=$1 AND job_id IS NULL",
        [s.installation_id],
      );
      return;
    }
    await c.query(
      `UPDATE occ.audit_archive_state SET job_failures=least(2,job_failures+1),
      job_abandon=(job_abandon OR $3::boolean OR job_failures+1>=2),
      batch_rows=CASE WHEN $3::boolean OR job_failures+1>=2 THEN greatest(1,least(batch_rows,cardinality(job_ids))/2) ELSE batch_rows END
      WHERE installation_id=$1 AND job_id=$2 AND batch_id IS DISTINCT FROM $2::uuid`,
      [s.installation_id, s.job_id, code === "AUDIT_ARCHIVE_BUDGET_EXCEEDED"],
    );
  }
  private async cancel(
    c: pg.PoolClient,
    s: StateRow,
    reason = "AUDIT_ARCHIVE_SOURCE_CHANGED",
    deadline = Infinity,
  ) {
    const current = await this.state(c);
    if (
      !current ||
      current.job_id !== s.job_id ||
      current.epoch !== s.epoch ||
      current.location_id !== s.location_id ||
      current.volume_id !== s.volume_id ||
      !current.volume_verified ||
      current.batch_id === s.job_id ||
      current.catalog_key?.startsWith(`epochs/${s.epoch}/jobs/${s.job_id}/`)
    ) {
      return;
    }
    await this.verifyVolume(c, current);
    if (
      await this.options.writer.removeUnreferencedBatch(
        s.location_id,
        `epochs/${s.epoch}/jobs/${s.job_id}`,
        100,
        deadline,
      )
    ) {
      await this.verifyVolume(c, s);
      await c.query(
        `UPDATE occ.audit_archive_state a SET
        scan_at=CASE WHEN job_abandon AND cardinality(job_ids)=1 AND EXISTS(SELECT 1 FROM occ.audit_events e WHERE e.id=a.job_ids[1]) THEN (SELECT e.occurred_at FROM occ.audit_events e WHERE e.id=a.job_ids[1]) ELSE scan_at END,
        scan_id=CASE WHEN job_abandon AND cardinality(job_ids)=1 AND EXISTS(SELECT 1 FROM occ.audit_events e WHERE e.id=a.job_ids[1]) THEN a.job_ids[1] ELSE scan_id END,
        job_id=NULL,job_ids=NULL,job_failures=0,job_abandon=false WHERE installation_id=$1 AND job_id=$2 AND batch_id IS DISTINCT FROM $2::uuid`,
        [s.installation_id, s.job_id],
      );
    }
    this.failure(
      s.job_abandon && s.job_ids?.length === 1 ? "AUDIT_ARCHIVE_RETRY_DEFERRED" : reason,
    );
  }
}
export async function loadArchivePointer(
  client: Pick<pg.PoolClient, "query">,
  installationId: string,
): Promise<ArchivePointer | undefined> {
  const r = (
    await client.query<StateRow>("SELECT * FROM occ.audit_archive_state WHERE installation_id=$1", [
      installationId,
    ])
  ).rows[0];
  return r ? pointer(r) : undefined;
}
export async function archivePointerCurrent(
  client: Pick<pg.PoolClient, "query">,
  snapshot: ArchivePointer,
): Promise<boolean> {
  const r = await loadArchivePointer(client, snapshot.installationId);
  return (
    r !== undefined &&
    r.generation === snapshot.generation &&
    r.volumeId === snapshot.volumeId &&
    r.volumeVerified === true &&
    snapshot.volumeVerified === true &&
    r.epoch === snapshot.epoch &&
    r.catalog.sha256 === snapshot.catalog.sha256 &&
    r.catalog.key === snapshot.catalog.key &&
    r.batchId === snapshot.batchId &&
    r.locationId === snapshot.locationId
  );
}
