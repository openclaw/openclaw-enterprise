import { DependencyUnavailableError } from "../errors.ts";
import type { AgentAuditSelection } from "../ports/agent-audit.ts";
import {
  createArchiveCatalogReader,
  type ArchiveCorrelation,
  type ArchiveIndexEntry,
  type ArchivePointer,
  type ArchiveRecord,
  type ArchiveScope,
} from "./audit-archive-catalog.ts";
import type { createArchiveReader } from "./audit-archive-storage.ts";

export const ARCHIVE_READ_MAX_RECORDS = 1001;
export const ARCHIVE_READ_BATCH = 128;
export type ArchivePosition = Readonly<{ occurredAt: string; id: string }>;
export type ArchiveRelation = Readonly<{ kind: "approvalId" | "completionIdHash"; value: string }>;
export interface ArchiveEvidenceRequest {
  readonly pointer: ArchivePointer;
  readonly scope: ArchiveScope;
  readonly selection?: AgentAuditSelection;
  readonly eventId?: string;
  readonly hotIds: readonly string[];
  readonly relations: readonly ArchiveRelation[];
  readonly hotBoundary?: ArchivePosition;
}
export interface ArchiveEvidenceResponse {
  /** Reclamation callers must require complete global event identity coverage. */
  readonly identityCoverage: boolean;
  readonly records: readonly ArchiveRecord[];
  /** All candidates at or above this position were scanned; absent means the range is exhausted. */
  readonly boundary?: ArchivePosition;
}
export interface ArchiveEvidenceClient {
  read(request: ArchiveEvidenceRequest): Promise<ArchiveEvidenceResponse>;
}
export function archiveUnavailable(): never {
  throw new DependencyUnavailableError("Archived audit evidence is unavailable.");
}
export function archiveRelations(
  action: string,
  details: Record<string, unknown>,
): ArchiveRelation[] {
  if (
    action === "openclaw.runtime.tool_content.linked" &&
    details.contentKind === "classifierReason" &&
    typeof details.approvalId === "string"
  ) {
    return [{ kind: "approvalId", value: details.approvalId }];
  }
  if (action.startsWith("openclaw.agents.chat.") && typeof details.completionIdHash === "string") {
    return [{ kind: "completionIdHash", value: details.completionIdHash }];
  }
  return [];
}

/** Read only catalog-addressed records in the authenticated, exact scope. */
export async function readArchiveEvidence(
  reader: ReturnType<typeof createArchiveReader>,
  locationId: string,
  request: ArchiveEvidenceRequest,
): Promise<ArchiveEvidenceResponse> {
  const { pointer, scope, selection, eventId, hotIds, relations, hotBoundary } = request;
  if (
    !pointer ||
    pointer.locationId !== locationId ||
    !scope ||
    scope.installationId !== pointer.installationId ||
    !(
      scope.namespaceId === null ||
      (typeof scope.namespaceId === "string" &&
        scope.namespaceId.length > 0 &&
        scope.namespaceId.length <= 128)
    ) ||
    !(
      scope.agentId === null ||
      (typeof scope.agentId === "string" && scope.agentId.length > 0 && scope.agentId.length <= 128)
    ) ||
    (scope.namespaceId === null && scope.agentId !== null) ||
    !Array.isArray(hotIds) ||
    hotIds.length > ARCHIVE_READ_MAX_RECORDS ||
    (hotBoundary !== undefined &&
      (typeof hotBoundary.occurredAt !== "string" || typeof hotBoundary.id !== "string")) ||
    hotIds.some((id) => typeof id !== "string" || id.length > 128) ||
    !Array.isArray(relations) ||
    relations.length > ARCHIVE_READ_MAX_RECORDS ||
    relations.some(
      (r) =>
        !r ||
        !["approvalId", "completionIdHash"].includes(r.kind) ||
        typeof r.value !== "string" ||
        r.value.length > 1024,
    ) ||
    (selection === undefined) === (eventId === undefined) ||
    (eventId !== undefined && (typeof eventId !== "string" || eventId.length > 128))
  ) {
    return archiveUnavailable();
  }
  const catalog = createArchiveCatalogReader(reader, pointer);
  const entries = new Map<string, ArchiveIndexEntry>();
  const records = new Map<string, ArchiveRecord>();
  const pending = new Map<string, ArchiveRelation>();
  const addRelation = (r: ArchiveRelation) => pending.set(`${r.kind}:${r.value}`, r);
  const add = (entry: ArchiveIndexEntry | undefined) => {
    if (entry) {
      entries.set(entry.id, entry);
      if (entries.size > ARCHIVE_READ_MAX_RECORDS) {
        archiveUnavailable();
      }
    }
  };
  let boundary = hotBoundary;
  const greater = (a: ArchivePosition, b: ArchivePosition) =>
    a.occurredAt > b.occurredAt || (a.occurredAt === b.occurredAt && a.id > b.id);
  if (selection) {
    if (
      typeof selection.start !== "string" ||
      typeof selection.end !== "string" ||
      selection.start > selection.end ||
      !Number.isFinite(Date.parse(selection.start)) ||
      !Number.isFinite(Date.parse(selection.end)) ||
      Date.parse(selection.end) - Date.parse(selection.start) > 24 * 60 * 60 * 1000 ||
      !Number.isInteger(selection.limit) ||
      selection.limit < 1 ||
      selection.limit > 100
    ) {
      return archiveUnavailable();
    }
    const microseconds = (at: string) =>
      at.replace(/\.(\d{3})Z$/u, (_, ms: string) => `.${ms}000Z`);
    const rows = await catalog.list(
      scope,
      microseconds(selection.start),
      microseconds(selection.end),
      ARCHIVE_READ_BATCH + 1,
      selection.after && {
        ...selection.after,
        occurredAt: microseconds(selection.after.occurredAt),
      },
    );
    if (rows.length > ARCHIVE_READ_BATCH) {
      const last = rows[ARCHIVE_READ_BATCH - 1]!;
      const archiveBoundary = { occurredAt: last.occurredAt, id: last.id };
      if (!boundary || greater(archiveBoundary, boundary)) {
        boundary = archiveBoundary;
      }
    }
    rows.slice(0, ARCHIVE_READ_BATCH).forEach(add);
  } else {
    add(await catalog.find(scope, eventId!));
  }
  const globalIdentities = await catalog.identityCoverage();
  for (const id of hotIds) {
    const entry = globalIdentities ? await catalog.findIdentity(id) : await catalog.find(scope, id);
    if (
      entry &&
      (entry.scope.installationId !== scope.installationId ||
        entry.scope.namespaceId !== scope.namespaceId ||
        entry.scope.agentId !== scope.agentId)
    ) {
      return archiveUnavailable();
    }
    add(entry);
  }
  relations.forEach(addRelation);
  const materialize = async () => {
    const missing = [...entries.values()].filter((entry) => !records.has(entry.id));
    for (const record of await catalog.readMany(missing)) {
      records.set(record.id, record);
      let details: Record<string, unknown>;
      try {
        details = JSON.parse(record.details) as Record<string, unknown>;
      } catch {
        return archiveUnavailable();
      }
      archiveRelations(record.action, details).forEach(addRelation);
    }
  };
  await materialize();
  for (const relation of pending.values()) {
    const related = await catalog.correlate(
      scope,
      relation.kind as ArchiveCorrelation,
      relation.value,
      ARCHIVE_READ_MAX_RECORDS,
    );
    if (related.length === ARCHIVE_READ_MAX_RECORDS) {
      return archiveUnavailable();
    }
    related.forEach(add);
  }
  await materialize();
  return {
    identityCoverage: globalIdentities,
    records: [...records.values()],
    ...(boundary ? { boundary } : {}),
  };
}
