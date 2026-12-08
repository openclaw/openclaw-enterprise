import type { AuditContentKind, AuditContentDescriptor } from "@openclaw-enterprise/contracts";
import { auditContentBinding, type SealedAuditContent } from "@openclaw-enterprise/audit";
import {
  archivePut,
  archiveReadJson,
  archiveVerified,
  type ArchiveFile,
  type ArchiveIndexEntry,
  type ArchiveScope,
} from "./audit-archive-catalog.ts";
import { DependencyUnavailableError } from "../errors.ts";
import type { createArchiveReader, createArchiveWriter } from "./audit-archive-storage.ts";

export const MAX_SEALED_BYTES = 8_388_636;
export const MAX_PROTECTED_BATCH_BYTES = 16 * MAX_SEALED_BYTES;
export interface ArchiveDescriptor {
  readonly eventId: string;
  readonly ordinal: number;
  readonly namespaceId: string;
  readonly agentId: string;
  readonly kind: AuditContentKind;
  readonly status: "captured" | "truncated" | "redacted" | "disabled" | "unavailable";
  readonly policyVersion: string;
  readonly ref: string | null;
  readonly expiresAt: string | null;
  readonly removedAt: string | null;
  readonly removalReason: "expired" | "deleted" | null;
}
export interface ProtectedSource extends ArchiveDescriptor {
  readonly keyId: string | null;
  readonly mediaType: "text/plain" | "application/json" | null;
  readonly sealed: Buffer | null;
}
interface ManifestItem extends ArchiveDescriptor {
  readonly keyId: string | null;
  readonly mediaType: "text/plain" | "application/json" | null;
  readonly binding: string | null;
  readonly ciphertext: ArchiveFile | null;
}
interface Manifest {
  version: 1;
  scope: ArchiveScope;
  eventId: string;
  items: ManifestItem[];
}
export interface ArchivedProtectedContent {
  readonly ordinal: number;
  readonly ciphertextSha256: string;
  readonly payload: SealedAuditContent;
}
type Reader = Pick<ReturnType<typeof createArchiveReader>, "read">;
type Writer = Pick<ReturnType<typeof createArchiveWriter>, "read" | "writeImmutable">;
const fail = (): never => {
  throw new DependencyUnavailableError("Archived protected audit content is unavailable.");
};
const binding = (scope: ArchiveScope, d: ArchiveDescriptor): string => {
  if (!scope.namespaceId || !scope.agentId || !d.ref) {
    return fail();
  }
  return auditContentBinding(
    {
      installationId: scope.installationId,
      namespaceId: scope.namespaceId,
      agentId: scope.agentId,
      eventId: d.eventId,
    },
    d.ref,
    d.kind,
    d.policyVersion,
  ).toString("utf8");
};
const sameScope = (a: ArchiveScope, b: ArchiveScope) =>
  a.installationId === b.installationId &&
  a.namespaceId === b.namespaceId &&
  a.agentId === b.agentId;
const kinds = new Set([
  "message_input",
  "message_output",
  "http_message_list",
  "model_request",
  "model_response",
  "model_error",
  "tool_arguments",
  "tool_result",
  "review_explanation",
  "channel_message_edit",
  "attachment_details",
]);
const statuses = new Set(["captured", "truncated", "redacted", "disabled", "unavailable"]);
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;
function valid(scope: ArchiveScope, eventId: string, item: ManifestItem, i: number): boolean {
  return (
    item.eventId === eventId &&
    item.ordinal === i &&
    item.namespaceId === scope.namespaceId &&
    item.agentId === scope.agentId &&
    kinds.has(item.kind) &&
    statuses.has(item.status) &&
    typeof item.policyVersion === "string" &&
    item.policyVersion.length > 0 &&
    item.policyVersion.length <= 100 &&
    (item.ref === null || uuid.test(item.ref)) &&
    (item.expiresAt === null || Number.isFinite(Date.parse(item.expiresAt))) &&
    (item.removedAt === null
      ? item.removalReason === null
      : Number.isFinite(Date.parse(item.removedAt)) &&
        ["expired", "deleted"].includes(String(item.removalReason))) &&
    (item.ref === null
      ? item.expiresAt === null &&
        item.binding === null &&
        item.ciphertext === null &&
        item.keyId === null &&
        item.mediaType === null
      : item.expiresAt !== null &&
        item.binding === binding(scope, item) &&
        (item.ciphertext === null
          ? item.keyId === null &&
            item.mediaType === null &&
            (item.removedAt !== null || Date.parse(item.expiresAt) <= Date.now())
          : typeof item.keyId === "string" &&
            item.keyId.length > 0 &&
            item.keyId.length <= 100 &&
            ["text/plain", "application/json"].includes(String(item.mediaType)))) &&
    (["captured", "truncated"].includes(item.status)
      ? item.ref !== null
      : ["disabled", "unavailable"].includes(item.status)
        ? item.ref === null
        : true)
  );
}
export async function writeProtectedManifest(
  writer: Writer,
  location: string,
  directory: string,
  scope: ArchiveScope,
  eventId: string,
  sources: readonly ProtectedSource[],
): Promise<ArchiveFile> {
  const items: ManifestItem[] = [];
  for (const source of sources) {
    const { sealed, keyId, mediaType, ...descriptor } = source;
    let ciphertext: ArchiveFile | null = null;
    if (sealed) {
      if (sealed.byteLength < 28 || sealed.byteLength > MAX_SEALED_BYTES) {
        return fail();
      }
      ciphertext = await archivePut(writer, location, `${directory}/protected`, "sealed", sealed);
    }
    const item: ManifestItem = {
      ...descriptor,
      keyId,
      mediaType,
      binding: source.ref ? binding(scope, descriptor) : null,
      ciphertext,
    };
    if (!valid(scope, eventId, item, items.length)) {
      return fail();
    }
    items.push(item);
  }
  if (!items.length || items.length > 16) {
    return fail();
  }
  const manifest: Manifest = { version: 1, scope, eventId, items };
  return archivePut(
    writer,
    location,
    `${directory}/protected`,
    "manifest",
    Buffer.from(JSON.stringify(manifest)),
  );
}
export async function readProtectedManifest(
  reader: Reader,
  location: string,
  entry: ArchiveIndexEntry,
): Promise<readonly ManifestItem[]> {
  if (
    entry.protectedFormat !== 1 ||
    typeof entry.protectedExpected !== "boolean" ||
    entry.protectedExpected !== Boolean(entry.protected)
  ) {
    return fail();
  }
  if (!entry.protected) {
    if (entry.contentRefs?.length || entry.protectedExpected) {
      return fail();
    }
    return [];
  }
  const m = await archiveReadJson<Manifest>(reader, location, entry.protected, 64 * 1024);
  if (
    !m ||
    m.version !== 1 ||
    !m.scope ||
    !sameScope(m.scope, entry.scope) ||
    m.eventId !== entry.id ||
    !Array.isArray(m.items) ||
    m.items.length < 1 ||
    m.items.length > 16 ||
    m.items.some((item, i) => !item || !valid(entry.scope, entry.id, item, i)) ||
    JSON.stringify(m.items.flatMap((d) => (d.ref ? [d.ref] : [])).sort()) !==
      JSON.stringify([...(entry.contentRefs ?? [])].sort())
  ) {
    return fail();
  }
  return m.items;
}
export function publicArchiveDescriptor(item: ManifestItem): ArchiveDescriptor {
  const {
    keyId: _key,
    mediaType: _media,
    binding: _binding,
    ciphertext: _file,
    ...descriptor
  } = item;
  return descriptor;
}
export async function readProtectedCiphertext(
  reader: Reader,
  location: string,
  item: ManifestItem,
): Promise<ArchivedProtectedContent | undefined> {
  if (!item.ref || !item.expiresAt || item.removedAt || Date.parse(item.expiresAt) <= Date.now()) {
    return undefined;
  }
  if (!item.ciphertext || !item.keyId || !item.mediaType) {
    return fail();
  }
  const bytes = await archiveVerified(reader, location, item.ciphertext, MAX_SEALED_BYTES);
  if (bytes.byteLength < 28) {
    return fail();
  }
  const descriptor = {
    kind: item.kind,
    status: item.status,
    capturePolicyVersion: item.policyVersion,
    ref: item.ref,
  } as AuditContentDescriptor;
  return {
    ordinal: item.ordinal,
    ciphertextSha256: item.ciphertext.sha256,
    payload: {
      descriptor,
      keyId: item.keyId,
      mediaType: item.mediaType,
      expiresAt: item.expiresAt,
      sealed: Buffer.from(bytes).toString("base64"),
    },
  };
}
