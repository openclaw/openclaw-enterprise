import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { constants as zlibConstants, zstdDecompressSync } from "node:zlib";
import { parquetMetadata, parquetReadObjects } from "hyparquet";

import { DependencyUnavailableError } from "../errors.ts";
import type { AgentScope, RuntimeEvidence, RuntimeEvidenceStore } from "../ports/agent-audit.ts";

export const MAX_SEGMENT_ROWS = 256;
const MAX_BYTES = 2 * 1024 * 1024;
const columns = [
  "installation_id",
  "namespace_id",
  "agent_id",
  "event_id",
  "action",
  "details",
] as const;
const version = { key: "oce.runtime_evidence", value: "1" };
export type SegmentRow = Readonly<Record<(typeof columns)[number], string>>;
export type SegmentIdentity = Readonly<{ segment: string; membership: string }>;
export type RuntimeBinding = SegmentIdentity &
  Readonly<{ id: string; action: string; record: string }>;

export function unavailable(): never {
  throw new DependencyUnavailableError("The selected runtime evidence is unavailable.");
}

export function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

export function recordDigest(row: SegmentRow) {
  return sha256(JSON.stringify(columns.map((name) => row[name])));
}

function membership(rows: readonly SegmentRow[]) {
  return sha256(JSON.stringify(rows.map(recordDigest)));
}

function filename(directory: string, digest: string) {
  if (!isAbsolute(directory) || !/^[a-f0-9]{64}$/u.test(digest)) {
    return unavailable();
  }
  return join(directory, `${digest}.parquet`);
}

async function readVerifiedBytes(directory: string, digest: string) {
  const file = await fs.open(
    filename(directory, digest),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size < 12 || stat.size > MAX_BYTES) {
      return unavailable();
    }
    const bytes = new Uint8Array(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) {
        return unavailable();
      }
      offset += bytesRead;
    }
    if (
      (await file.read(new Uint8Array(1), 0, 1, offset)).bytesRead !== 0 ||
      sha256(bytes) !== digest
    ) {
      return unavailable();
    }
    return bytes.buffer;
  } finally {
    await file.close();
  }
}

async function readSegment(directory: string, scope: AgentScope, identity: SegmentIdentity) {
  // Only decode the same bytes whose digest the trusted publisher committed.
  const file = await readVerifiedBytes(directory, identity.segment);
  const metadata = parquetMetadata(file);
  const group = metadata.row_groups[0];
  if (
    metadata.num_rows < 1n ||
    metadata.num_rows > BigInt(MAX_SEGMENT_ROWS) ||
    metadata.row_groups.length !== 1 ||
    group === undefined ||
    group.num_rows !== metadata.num_rows ||
    group.total_byte_size < 1n ||
    group.total_byte_size > BigInt(MAX_BYTES) ||
    !metadata.key_value_metadata?.some(
      ({ key, value }) => key === version.key && value === version.value,
    ) ||
    metadata.schema.length !== columns.length + 1 ||
    group.columns.length !== columns.length ||
    columns.some((name, index) => {
      const schema = metadata.schema[index + 1];
      const chunk = group.columns[index];
      return (
        schema?.name !== name ||
        schema.type !== "BYTE_ARRAY" ||
        schema.converted_type !== "UTF8" ||
        chunk?.file_path !== undefined ||
        chunk?.meta_data?.codec !== "ZSTD" ||
        chunk.meta_data.path_in_schema.length !== 1 ||
        chunk.meta_data.path_in_schema[0] !== name ||
        chunk.meta_data.num_values !== metadata.num_rows
      );
    })
  ) {
    return unavailable();
  }
  let remaining = MAX_BYTES;
  const decoded = await parquetReadObjects({
    file,
    metadata,
    compressors: {
      ZSTD(input, expected) {
        if (!Number.isSafeInteger(expected) || expected <= 0 || expected > remaining) {
          return unavailable();
        }
        remaining -= expected;
        const output = zstdDecompressSync(input, {
          maxOutputLength: expected,
          params: { [zlibConstants.ZSTD_d_windowLogMax]: 21 },
        });
        if (output.byteLength !== expected) {
          return unavailable();
        }
        return output;
      },
    },
  });
  const records = new Map<string, SegmentRow>();
  for (const raw of decoded) {
    if (columns.some((name) => typeof raw[name] !== "string")) {
      return unavailable();
    }
    const row = raw as SegmentRow;
    if (
      row.installation_id !== scope.installationId ||
      row.namespace_id !== scope.namespaceId ||
      row.agent_id !== scope.agentId ||
      records.has(row.event_id)
    ) {
      return unavailable();
    }
    records.set(row.event_id, row);
  }
  if (
    BigInt(records.size) !== metadata.num_rows ||
    membership([...records.values()]) !== identity.membership
  ) {
    return unavailable();
  }
  return records;
}

export function localRuntimeEvidenceStore(
  directory: string,
  expected: AgentScope,
  bindings: readonly RuntimeBinding[],
): RuntimeEvidenceStore {
  return {
    async read(scope, eventIds) {
      try {
        if (
          scope.installationId !== expected.installationId ||
          scope.namespaceId !== expected.namespaceId ||
          scope.agentId !== expected.agentId ||
          eventIds.length !== bindings.length ||
          new Set(eventIds).size !== eventIds.length
        ) {
          return unavailable();
        }
        // Read a mixed page one segment at a time. Retain only selected records.
        const groups = new Map<string, RuntimeBinding[]>();
        for (const [index, binding] of bindings.entries()) {
          if (binding.id !== eventIds[index]) {
            return unavailable();
          }
          const group = groups.get(binding.segment) ?? [];
          group.push(binding);
          groups.set(binding.segment, group);
        }
        const selected = new Map<string, RuntimeEvidence>();
        for (const group of groups.values()) {
          const first = group[0]!;
          const rows = await readSegment(directory, scope, first);
          for (const binding of group) {
            const row = rows.get(binding.id);
            if (
              binding.membership !== first.membership ||
              row === undefined ||
              row.action !== binding.action ||
              recordDigest(row) !== binding.record
            ) {
              return unavailable();
            }
            const details: unknown = JSON.parse(row.details);
            if (details === null || typeof details !== "object" || Array.isArray(details)) {
              return unavailable();
            }
            selected.set(binding.id, {
              id: binding.id,
              action: row.action,
              details: details as Record<string, unknown>,
            });
          }
        }
        return eventIds.map((id) => selected.get(id) ?? unavailable());
      } catch {
        return unavailable();
      }
    },
  };
}

export async function writeRuntimeSegment(
  directory: string,
  scope: AgentScope,
  rows: readonly SegmentRow[],
): Promise<SegmentIdentity> {
  if (
    rows.length < 1 ||
    rows.length > MAX_SEGMENT_ROWS ||
    Buffer.byteLength(JSON.stringify(rows)) > MAX_BYTES / 2
  ) {
    return unavailable();
  }
  const { parquetWriteBuffer } = await import("hyparquet-writer");
  const { zstdCompressSync } = await import("node:zlib");
  const bytes = new Uint8Array(
    parquetWriteBuffer({
      columnData: columns.map((name) => ({
        name,
        type: "STRING",
        nullable: false,
        data: rows.map((row) => row[name]),
      })),
      codec: "ZSTD",
      compressors: { ZSTD: (input) => zstdCompressSync(input) },
      kvMetadata: [version],
      rowGroupSize: MAX_SEGMENT_ROWS,
      statistics: false,
    }),
  );
  const identity = { segment: sha256(bytes), membership: membership(rows) };
  const destination = filename(directory, identity.segment);
  const temporary = join(directory, `.${randomUUID()}.tmp`);
  const file = await fs.open(temporary, "wx", 0o600);
  try {
    try {
      await file.writeFile(bytes);
      await file.sync();
    } finally {
      await file.close();
    }
    try {
      await fs.link(temporary, destination);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) {
        throw error;
      }
    }
  } finally {
    await fs.unlink(temporary);
  }
  const root = await fs.open(
    directory,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    await root.sync();
  } finally {
    await root.close();
  }
  await readSegment(directory, scope, identity);
  return identity;
}
