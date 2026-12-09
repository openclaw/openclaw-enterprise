import { createHash } from "node:crypto";
import { constants as zlibConstants, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { parquetMetadata, parquetReadObjects } from "hyparquet";
import { parquetWriteBuffer } from "hyparquet-writer";

/** One segment holds at most this many events and this many bytes of source rows. */
export const ARCHIVE_SEGMENT_ROWS = 1024;
export const ARCHIVE_SEGMENT_BYTES = 2 * 1024 * 1024;
export const ARCHIVE_SEGMENT_FILE_BYTES = 2 * ARCHIVE_SEGMENT_BYTES;

const columns = [
  "installationId",
  "namespaceId",
  "agentId",
  "id",
  "occurredAt",
  "kind",
  "actorId",
  "action",
  "resourceKind",
  "resourceId",
  "outcome",
  "details",
] as const;
const format = { key: "oce.audit_archive", value: "1" };

export type ArchiveRecord = Readonly<Record<(typeof columns)[number], string>>;

export const archiveSha256 = (data: string | Uint8Array): string =>
  createHash("sha256").update(data).digest("hex");

/** Volume key of a segment. 256 directories keep each one small. */
export function archiveSegmentKey(id: string): string {
  if (!/^[1-9][0-9]{0,18}$/u.test(id)) {
    throw new TypeError("Invalid archive segment ID.");
  }
  return `segments/${(BigInt(id) % 256n).toString(16).padStart(2, "0")}/${id}.parquet`;
}

const corrupt = (): never => {
  throw Object.assign(new Error("Archive segment failed verification."), {
    code: "AUDIT_ARCHIVE_SEGMENT_CORRUPT",
  });
};

/** Source rows as the bytes both size limits and the comparison after readback use. */
export const archiveRowsJson = (rows: readonly ArchiveRecord[]): string =>
  JSON.stringify(rows.map((r) => columns.map((c) => r[c])));

export function encodeArchiveSegment(rows: readonly ArchiveRecord[]): Uint8Array {
  if (
    rows.length < 1 ||
    rows.length > ARCHIVE_SEGMENT_ROWS ||
    new Set(rows.map((r) => r.id)).size !== rows.length ||
    Buffer.byteLength(archiveRowsJson(rows)) > ARCHIVE_SEGMENT_BYTES
  ) {
    throw new TypeError("Invalid archive segment rows.");
  }
  const bytes = new Uint8Array(
    parquetWriteBuffer({
      columnData: columns.map((name) => ({
        name,
        type: "STRING",
        nullable: false,
        data: rows.map((r) => r[name]),
      })),
      codec: "ZSTD",
      compressors: { ZSTD: (input) => zstdCompressSync(input) },
      kvMetadata: [format],
      rowGroupSize: ARCHIVE_SEGMENT_ROWS,
      statistics: false,
    }),
  );
  if (bytes.byteLength > ARCHIVE_SEGMENT_FILE_BYTES) {
    throw new TypeError("Invalid archive segment rows.");
  }
  return bytes;
}

/** Decode one segment file, refusing any shape this writer does not produce. */
export async function decodeArchiveSegment(bytes: Uint8Array): Promise<ArchiveRecord[]> {
  if (bytes.byteLength < 1 || bytes.byteLength > ARCHIVE_SEGMENT_FILE_BYTES) {
    return corrupt();
  }
  const file = Uint8Array.from(bytes).buffer;
  let rows: ArchiveRecord[];
  try {
    const m = parquetMetadata(file);
    const g = m.row_groups[0];
    if (
      m.num_rows < 1n ||
      m.num_rows > BigInt(ARCHIVE_SEGMENT_ROWS) ||
      m.row_groups.length !== 1 ||
      !g ||
      g.num_rows !== m.num_rows ||
      !m.key_value_metadata?.some((v) => v.key === format.key && v.value === format.value) ||
      m.schema.length !== columns.length + 1 ||
      g.columns.length !== columns.length ||
      columns.some((name, i) => {
        const s = m.schema[i + 1];
        const c = g.columns[i];
        return (
          s?.name !== name ||
          s.type !== "BYTE_ARRAY" ||
          s.converted_type !== "UTF8" ||
          c?.file_path !== undefined ||
          c?.meta_data?.codec !== "ZSTD" ||
          c.meta_data.path_in_schema.length !== 1 ||
          c.meta_data.path_in_schema[0] !== name ||
          c.meta_data.num_values !== m.num_rows
        );
      })
    ) {
      return corrupt();
    }
    // Bound decompression by what a full segment of the largest rows can hold.
    let remaining = 2 * ARCHIVE_SEGMENT_FILE_BYTES;
    rows = (await parquetReadObjects({
      file,
      metadata: m,
      compressors: {
        ZSTD(input, expected) {
          if (!Number.isSafeInteger(expected) || expected <= 0 || expected > remaining) {
            return corrupt();
          }
          remaining -= expected;
          const out = zstdDecompressSync(input, {
            maxOutputLength: expected,
            params: { [zlibConstants.ZSTD_d_windowLogMax]: 22 },
          });
          if (out.byteLength !== expected) {
            return corrupt();
          }
          return out;
        },
      },
    })) as ArchiveRecord[];
    if (
      rows.length !== Number(m.num_rows) ||
      new Set(rows.map((r) => r.id)).size !== rows.length ||
      rows.some((r) => columns.some((c) => typeof r[c] !== "string"))
    ) {
      return corrupt();
    }
  } catch {
    return corrupt();
  }
  return rows;
}
