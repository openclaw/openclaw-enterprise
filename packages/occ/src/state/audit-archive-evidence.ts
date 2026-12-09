import { DependencyUnavailableError } from "../errors.ts";
import {
  ARCHIVE_SEGMENT_FILE_BYTES,
  ARCHIVE_SEGMENT_ROWS,
  archiveSegmentKey,
  archiveSha256,
  decodeArchiveSegment,
  type ArchiveRecord,
} from "./audit-archive-segment.ts";
import type { createArchiveReader } from "./audit-archive-storage.ts";

export const ARCHIVE_READ_MAX_RECORDS = 1001;
export const ARCHIVE_READ_BATCH = 128;
export type ArchivePosition = Readonly<{ occurredAt: string; id: string }>;
export interface ArchiveVolume {
  readonly installationId: string;
  readonly locationId: string;
  readonly volumeId: string;
}
export interface ArchiveMember extends ArchivePosition {
  readonly segmentId: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly rowCount: number;
  readonly ordinal: number;
  readonly action: string;
}
export interface ArchiveEvidenceRequest {
  readonly volume: ArchiveVolume;
  readonly scope: { readonly namespaceId: string | null; readonly agentId: string | null };
  readonly members: readonly ArchiveMember[];
}
export interface ArchiveEvidenceResponse {
  readonly records: readonly ArchiveRecord[];
}
export interface ArchiveEvidenceClient {
  read(request: ArchiveEvidenceRequest): Promise<ArchiveEvidenceResponse>;
}
export function archiveUnavailable(): never {
  throw new DependencyUnavailableError("Archived audit evidence is unavailable.");
}

function validId(id: string | null) {
  return id === null || (typeof id === "string" && id.length > 0 && id.length <= 128);
}

/** State supplies exact member positions over the authenticated channel. No file paths cross it. */
export async function readArchiveEvidence(
  reader: ReturnType<typeof createArchiveReader>,
  locationId: string,
  { volume, scope, members }: ArchiveEvidenceRequest,
): Promise<ArchiveEvidenceResponse> {
  if (
    !volume ||
    volume.locationId !== locationId ||
    !volume.installationId ||
    !validId(volume.installationId) ||
    !volume.volumeId ||
    !validId(volume.volumeId) ||
    !scope ||
    !validId(scope.namespaceId) ||
    !validId(scope.agentId) ||
    (scope.namespaceId === null && scope.agentId !== null) ||
    !Array.isArray(members) ||
    members.length === 0 ||
    members.length > ARCHIVE_READ_MAX_RECORDS
  ) {
    return archiveUnavailable();
  }
  const deadline = Date.now() + 4000;
  const expected = Buffer.from(
    JSON.stringify({
      version: 1,
      installationId: volume.installationId,
      locationId,
      volumeId: volume.volumeId,
    }),
  );
  const verifyVolume = async () => {
    const actual = await reader.read(locationId, "volume-identity.json", 512);
    if (!Buffer.from(actual).equals(expected) || Date.now() >= deadline) {
      return archiveUnavailable();
    }
  };
  const groups = new Map<string, ArchiveMember[]>();
  const ids = new Set<string>();
  for (const m of members) {
    if (
      !m ||
      !m.id ||
      !validId(m.id) ||
      ids.has(m.id) ||
      typeof m.segmentId !== "string" ||
      typeof m.sha256 !== "string" ||
      !/^[a-f0-9]{64}$/u.test(m.sha256) ||
      !Number.isSafeInteger(m.bytes) ||
      m.bytes < 1 ||
      m.bytes > ARCHIVE_SEGMENT_FILE_BYTES ||
      !Number.isSafeInteger(m.rowCount) ||
      m.rowCount < 1 ||
      m.rowCount > ARCHIVE_SEGMENT_ROWS ||
      !Number.isSafeInteger(m.ordinal) ||
      m.ordinal < 0 ||
      m.ordinal >= m.rowCount
    ) {
      return archiveUnavailable();
    }
    ids.add(m.id);
    const group = groups.get(m.segmentId) ?? [];
    group.push(m);
    groups.set(m.segmentId, group);
  }
  const records = new Map<string, ArchiveRecord>();
  let responseBytes = 0;
  try {
    await verifyVolume();
    for (const [id, group] of groups) {
      if (Date.now() >= deadline) {
        return archiveUnavailable();
      }
      const first = group[0]!;
      const bytes = await reader.read(locationId, archiveSegmentKey(id), first.bytes);
      if (bytes.byteLength !== first.bytes || archiveSha256(bytes) !== first.sha256) {
        return archiveUnavailable();
      }
      const rows = await decodeArchiveSegment(bytes);
      for (const member of group) {
        // A dirty segment still contains removed rows. Only return present members.
        const row = rows[member.ordinal];
        if (
          member.bytes !== first.bytes ||
          member.sha256 !== first.sha256 ||
          member.rowCount !== rows.length ||
          !row ||
          row.id !== member.id ||
          row.occurredAt !== member.occurredAt ||
          row.action !== member.action ||
          row.installationId !== volume.installationId ||
          row.namespaceId !== (scope.namespaceId ?? "") ||
          row.agentId !== (scope.agentId ?? "")
        ) {
          return archiveUnavailable();
        }
        responseBytes += Buffer.byteLength(JSON.stringify(row));
        if (responseBytes > 8 * 1024 * 1024) {
          return archiveUnavailable();
        }
        records.set(row.id, row);
      }
    }
    await verifyVolume();
    return { records: members.map((m) => records.get(m.id)!) };
  } catch {
    return archiveUnavailable();
  }
}
