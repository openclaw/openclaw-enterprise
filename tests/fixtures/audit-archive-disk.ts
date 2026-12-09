import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type pg from "pg";
import { decodeArchiveSegment, type ArchiveRecord } from "../../packages/occ/src/index.ts";

export interface ArchivedSegment {
  id: string;
  sha256: string;
  bytes: number;
  rowCount: number;
  state: "live" | "dirty" | "retired";
  /** Member event IDs in ordinal order. */
  members: string[];
  ordinals: number[];
}

/**
 * The writer's PostgreSQL index and the files on its volume, read independently of the
 * worker. `files` maps every segment file on the volume to its SHA-256 and decoded rows;
 * `sources` holds the current source rows of every member, projected as the writer must.
 */
export async function readAuditArchive(client: Pick<pg.Pool, "query">, directory: string) {
  const state = (
    await client.query<{
      job_id: string | null;
      scan_id: string | null;
      sweep_id: string | null;
      sweep_at: string | null;
    }>("SELECT job_id::text,scan_id,sweep_id,sweep_at::text FROM occ.audit_archive_state")
  ).rows[0];
  const segments = (
    await client.query<ArchivedSegment>(
      `SELECT g.id::text AS id,g.sha256,g.bytes,g.row_count AS "rowCount",g.state,
         coalesce(array_agg(m.event_id ORDER BY m.ordinal) FILTER (WHERE m.event_id IS NOT NULL),'{}') AS members,
         coalesce(array_agg(m.ordinal ORDER BY m.ordinal) FILTER (WHERE m.event_id IS NOT NULL),'{}') AS ordinals
       FROM occ.audit_archive_segments g LEFT JOIN occ.audit_archive_members m ON m.segment_id=g.id
       GROUP BY g.id ORDER BY g.id`,
    )
  ).rows;
  const sources = new Map(
    (
      await client.query<ArchiveRecord>(
        `SELECT i.id AS "installationId",coalesce(e.namespace_id,'') AS "namespaceId",
           coalesce(occ.audit_agent_owner(e.namespace_id,e.resource_kind,e.resource_id,e.details),'') AS "agentId",
           e.id,to_char(e.occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "occurredAt",
           e.kind,e.actor_id AS "actorId",e.action,e.resource_kind AS "resourceKind",e.resource_id AS "resourceId",
           e.outcome,coalesce(e.details,'{}'::jsonb)::text AS details
         FROM occ.audit_archive_members m JOIN occ.audit_events e ON e.id=m.event_id CROSS JOIN occ.installation i`,
      )
    ).rows.map((row) => [row.id, { ...row }]),
  );
  const files = new Map<string, { sha256: string; bytes: number; rows: ArchiveRecord[] }>();
  const root = join(directory, "segments");
  for (const part of await readdir(root).catch(() => [])) {
    for (const name of await readdir(join(root, part))) {
      const data = await readFile(join(root, part, name));
      files.set(`segments/${part}/${name}`, {
        sha256: createHash("sha256").update(data).digest("hex"),
        bytes: data.byteLength,
        rows: name.endsWith(".parquet") ? await decodeArchiveSegment(data) : [],
      });
    }
  }
  return { state, segments, sources, files };
}
