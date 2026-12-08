import { DependencyUnavailableError } from "../errors.ts";
import type { AgentAuditSelection } from "../ports/agent-audit.ts";
import {
  createArchiveCatalogReader,
  archiveSha256,
  type ArchiveCorrelation,
  type ArchiveIndexEntry,
  type ArchivePointer,
  type ArchiveRecord,
  type ArchiveScope,
} from "./audit-archive-catalog.ts";
import {
  readProtectedManifest,
  readProtectedCiphertext,
  publicArchiveDescriptor,
  type ArchiveDescriptor,
  type ArchivedProtectedContent,
} from "./audit-archive-protected.ts";
import type { createArchiveReader } from "./audit-archive-storage.ts";

export const ARCHIVE_READ_MAX_RECORDS = 1001;
export const ARCHIVE_READ_BATCH = 128;
export type ArchivePosition = Readonly<{ occurredAt: string; id: string }>;
export type ArchiveRelation = Readonly<
  | { kind: "approvalId"; value: string }
  | { kind: "completionIdHash"; value: string; revisionId?: string; start?: string; end?: string }
>;
export interface ArchiveEvidenceRequest {
  readonly pointer: ArchivePointer;
  readonly scope: ArchiveScope;
  readonly selection?: AgentAuditSelection;
  readonly eventId?: string;
  readonly contentRef?: string;
  readonly includeDescriptors?: boolean;
  readonly hotIds: readonly string[];
  readonly relations: readonly ArchiveRelation[];
  readonly hotBoundary?: ArchivePosition;
}
export interface ArchiveEvidenceResponse {
  /** Reclamation callers must require complete global event identity coverage. */
  readonly identityCoverage: boolean;
  readonly records: readonly ArchiveRecord[];
  readonly descriptors: readonly ArchiveDescriptor[];
  /** Legacy entries require their exact retained SQL event and descriptors. */
  readonly legacyDescriptorIds: readonly string[];
  readonly protectedContent?: ArchivedProtectedContent;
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
    const start = typeof details.startedAt === "string" ? Date.parse(details.startedAt) : NaN;
    const end = typeof details.finishedAt === "string" ? Date.parse(details.finishedAt) : NaN;
    return [
      {
        kind: "completionIdHash",
        value: details.completionIdHash,
        ...(typeof details.revisionId === "string" &&
        Number.isFinite(start) &&
        Number.isFinite(end) &&
        start <= end
          ? {
              revisionId: details.revisionId,
              start: new Date(start - 5000).toISOString().replace(/Z$/, "000Z"),
              end: new Date(end + 5000).toISOString().replace(/Z$/, "000Z"),
            }
          : {}),
      },
    ];
  }
  return [];
}

/** Read only catalog-addressed records in the authenticated, exact scope. */
export async function readArchiveEvidence(
  reader: ReturnType<typeof createArchiveReader>,
  locationId: string,
  request: ArchiveEvidenceRequest,
): Promise<ArchiveEvidenceResponse> {
  const deadline = Date.now() + 4000;
  const checkBudget = () => {
    if (Date.now() >= deadline) {
      return archiveUnavailable();
    }
  };
  const {
    pointer,
    scope,
    selection,
    eventId,
    contentRef,
    includeDescriptors,
    hotIds,
    relations,
    hotBoundary,
  } = request;
  if (
    !pointer ||
    pointer.locationId !== locationId ||
    !pointer.volumeVerified ||
    typeof pointer.volumeId !== "string" ||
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
        r.value.length > 1024 ||
        (r.kind === "completionIdHash" &&
          ((r.revisionId !== undefined &&
            (typeof r.revisionId !== "string" || r.revisionId.length > 128)) ||
            (r.start !== undefined &&
              (typeof r.start !== "string" || !Number.isFinite(Date.parse(r.start)))) ||
            (r.end !== undefined &&
              (typeof r.end !== "string" || !Number.isFinite(Date.parse(r.end)))))),
    ) ||
    (selection === undefined) === (eventId === undefined) ||
    (eventId !== undefined && (typeof eventId !== "string" || eventId.length > 128)) ||
    (includeDescriptors !== undefined && typeof includeDescriptors !== "boolean") ||
    (contentRef !== undefined &&
      (eventId === undefined ||
        typeof contentRef !== "string" ||
        !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u.test(contentRef)))
  ) {
    return archiveUnavailable();
  }
  const verifyVolume = async () => {
    const expected = Buffer.from(
      JSON.stringify({
        version: 1,
        installationId: pointer.installationId,
        locationId: pointer.locationId,
        volumeId: pointer.volumeId,
      }),
    );
    try {
      const actual = await reader.read(locationId, "volume-identity.json", 512);
      if (!Buffer.from(actual).equals(expected)) {
        return archiveUnavailable();
      }
    } catch {
      return archiveUnavailable();
    }
  };
  await verifyVolume();
  const catalog = createArchiveCatalogReader(reader, pointer);
  const entries = new Map<string, ArchiveIndexEntry>();
  const records = new Map<string, ArchiveRecord>();
  const pending = new Map<string, ArchiveRelation>();
  const addRelation = (r: ArchiveRelation) => pending.set(JSON.stringify(r), r);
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
  if (contentRef && eventId && entries.has(eventId)) {
    const exact = entries.get(eventId)!;
    if (globalIdentities) {
      const identity = await catalog.findIdentity(eventId);
      if (!identity || JSON.stringify(identity) !== JSON.stringify(exact)) {
        return archiveUnavailable();
      }
    } else if (!hotIds.includes(eventId)) {
      return archiveUnavailable();
    }
  }
  for (const id of hotIds) {
    checkBudget();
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
    checkBudget();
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
    // Earlier catalogs indexed agentRevisionId, but did not derive completion hashes from runtime turn IDs.
    // Search that verified, time-bounded relation when extending a legacy catalog.
    if (
      !globalIdentities &&
      relation.kind === "completionIdHash" &&
      relation.revisionId &&
      relation.start &&
      relation.end
    ) {
      let before: ArchivePosition | undefined;
      for (;;) {
        checkBudget();
        const candidates = await catalog.correlateWindow(
          scope,
          "agentRevisionId",
          relation.revisionId,
          relation.start,
          relation.end,
          ARCHIVE_READ_BATCH,
          before,
        );
        if (!candidates.length) {
          break;
        }
        const checked = await catalog.readMany(candidates);
        for (let i = 0; i < checked.length; i++) {
          const record = checked[i]!;
          if (
            record.action !== "openclaw.runtime.turn.started" &&
            record.action !== "openclaw.runtime.turn.completed"
          ) {
            continue;
          }
          let details: Record<string, unknown>;
          try {
            details = JSON.parse(record.details) as Record<string, unknown>;
          } catch {
            return archiveUnavailable();
          }
          if (
            typeof details.turnId === "string" &&
            archiveSha256(`audit-chat-completion-v1:${details.turnId}`) === relation.value
          ) {
            add(candidates[i]);
            records.set(record.id, record);
          }
        }
        const last = candidates.at(-1)!;
        if (before && !greater(before, last)) {
          return archiveUnavailable();
        }
        before = { occurredAt: last.occurredAt, id: last.id };
        if (candidates.length < ARCHIVE_READ_BATCH) {
          break;
        }
      }
    }
  }
  await materialize();
  const descriptors: ArchiveDescriptor[] = [];
  let protectedContent: ArchivedProtectedContent | undefined;
  const legacyDescriptorIds: string[] = [];
  for (const entry of contentRef || includeDescriptors || selection?.projectionVersion === 6
    ? entries.values()
    : []) {
    checkBudget();
    if (entry.protectedFormat === undefined) {
      legacyDescriptorIds.push(entry.id);
      continue;
    }
    const items = await readProtectedManifest(reader, locationId, entry);
    descriptors.push(...items.map(publicArchiveDescriptor));
    if (contentRef && entry.id === eventId) {
      const item = items.find((d) => d.ref === contentRef);
      if (item) {
        protectedContent = await readProtectedCiphertext(reader, locationId, item);
      }
    }
  }
  checkBudget();
  await verifyVolume();
  return {
    identityCoverage: globalIdentities,
    records: [...records.values()],
    descriptors,
    legacyDescriptorIds,
    ...(protectedContent ? { protectedContent } : {}),
    ...(boundary ? { boundary } : {}),
  };
}
