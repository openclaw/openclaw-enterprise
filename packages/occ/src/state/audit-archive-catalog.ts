import { createHash } from "node:crypto";
import { constants as zlibConstants, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { parquetMetadata, parquetReadObjects } from "hyparquet";
import { parquetWriteBuffer } from "hyparquet-writer";
import { DependencyUnavailableError } from "../errors.ts";
import type { createArchiveReader, createArchiveWriter } from "./audit-archive-storage.ts";

export const ARCHIVE_BATCH_ROWS = 128;
const MAX_FILE = 4 * 1024 * 1024;
const MAX_NODE = 128 * 1024;
const LEAF = 32;
const FANOUT = 16;
const MAX_DEPTH = 12;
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
export type ArchiveScope = Readonly<{
  installationId: string;
  namespaceId: string | null;
  agentId: string | null;
}>;
export type ArchiveFile = Readonly<{ key: string; sha256: string }>;
export type ArchivePointer = Readonly<{
  installationId: string;
  locationId: string;
  volumeId: string;
  volumeVerified: boolean;
  epoch: string;
  generation: number;
  batchId: string;
  catalog: ArchiveFile;
}>;
export type ArchiveIndexEntry = Readonly<{
  scope: ArchiveScope;
  id: string;
  occurredAt: string;
  index: ArchiveFile;
  ordinal: number;
  recordSha256: string;
  contentRefs?: readonly string[];
  protectedFormat?: 1;
  protectedExpected?: boolean;
  protected?: ArchiveFile;
}>;
type ArchivePositionLike = Readonly<{ occurredAt: string; id: string }>;
type Pair = { key: string; value: ArchiveIndexEntry };
type Branch = { min: string; max: string; file: ArchiveFile };
type Node = { leaf: Pair[] } | { children: Branch[] };
type Catalog = {
  version: 1;
  installationId: string;
  epoch: string;
  generation: number;
  batchId: string;
  exact: Branch;
  timeline: Branch;
  identities?: Branch;
  correlations?: Branch;
};
type Index = {
  version: 1;
  installationId: string;
  segment: ArchiveFile;
  membership: string;
  records: Omit<ArchiveIndexEntry, "index">[];
};
type Reader = Pick<ReturnType<typeof createArchiveReader>, "read">;
type Writer = Pick<ReturnType<typeof createArchiveWriter>, "read" | "writeImmutable">;

export const archiveSha256 = (data: string | Uint8Array): string =>
  createHash("sha256").update(data).digest("hex");
const json = (v: unknown): Uint8Array => Buffer.from(JSON.stringify(v));
const fail = (): never => {
  throw new DependencyUnavailableError("Archived audit evidence is unavailable.");
};
const digestPattern = /^[a-f0-9]{64}$/u;
const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;
const scopeKey = (s: ArchiveScope) =>
  archiveSha256(JSON.stringify([s.installationId, s.namespaceId, s.agentId]));
const exactKey = (s: ArchiveScope, id: string) => `${scopeKey(s)}:${id}`;
export const ARCHIVE_CORRELATIONS = [
  "operationId",
  "workId",
  "attemptId",
  "approvalId",
  "turnId",
  "sessionId",
  "messageId",
  "transcriptMessageId",
  "completionIdHash",
  "toolCallId",
  "agentRevisionId",
  "contentRef",
] as const;
export type ArchiveCorrelation = (typeof ARCHIVE_CORRELATIONS)[number];
const relationPrefix = (s: ArchiveScope, kind: ArchiveCorrelation, value: string) =>
  `${scopeKey(s)}:${kind}:${archiveSha256(value)}:`;
const sameScope = (a: ArchiveScope, b: ArchiveScope) =>
  a.installationId === b.installationId &&
  a.namespaceId === b.namespaceId &&
  a.agentId === b.agentId;
const timelineKey = (s: ArchiveScope, at: string, id: string) => `${scopeKey(s)}:${at}:${id}`;
const rowDigest = (r: ArchiveRecord) => archiveSha256(JSON.stringify(columns.map((c) => r[c])));
const membership = (rows: readonly ArchiveRecord[]) =>
  archiveSha256(JSON.stringify(rows.map(rowDigest)));
const matches = (s: ArchiveScope, r: ArchiveRecord) =>
  s.installationId === r.installationId &&
  (s.namespaceId ?? "") === r.namespaceId &&
  (s.agentId ?? "") === r.agentId;

export function checkArchiveDeadline(deadline: number): void {
  if (Date.now() >= deadline) {
    throw Object.assign(new Error("Archive pass exceeded its elapsed-time limit."), {
      code: "AUDIT_ARCHIVE_BUDGET_EXCEEDED",
    });
  }
}
const budgetError = (e: unknown) =>
  e instanceof Error && "code" in e && e.code === "AUDIT_ARCHIVE_BUDGET_EXCEEDED";
type RetryCode = "EIO" | "ETIMEDOUT";
const retryableReads = new WeakMap<object, RetryCode>();
/** Internal classification; supplier messages and codes are never added to the public error. */
export function archiveRetryCode(error: unknown): RetryCode | undefined {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }
  const remembered = retryableReads.get(error);
  if (remembered) {
    return remembered;
  }
  const code = "code" in error ? error.code : undefined;
  return code === "EIO" || code === "ETIMEDOUT" ? code : undefined;
}
function readFailure(error: unknown): never {
  const code = archiveRetryCode(error);
  if (code) {
    const safe = new DependencyUnavailableError("Archived audit evidence is unavailable.");
    retryableReads.set(safe, code);
    throw safe;
  }
  return fail();
}
export async function archiveVerified(
  reader: Reader,
  location: string,
  ref: ArchiveFile,
  maximum = MAX_FILE,
): Promise<Uint8Array> {
  if (!ref || typeof ref.key !== "string" || !digestPattern.test(ref.sha256)) {
    return fail();
  }
  try {
    const bytes = await reader.read(location, ref.key, maximum);
    if (archiveSha256(bytes) !== ref.sha256) {
      return fail();
    }
    return bytes;
  } catch (error) {
    if (budgetError(error)) {
      throw error;
    }
    return readFailure(error);
  }
}
export async function archiveReadJson<T>(
  reader: Reader,
  location: string,
  ref: ArchiveFile,
  max = MAX_NODE,
): Promise<T> {
  try {
    return JSON.parse(
      Buffer.from(await archiveVerified(reader, location, ref, max)).toString("utf8"),
    ) as T;
  } catch (error) {
    if (budgetError(error) || archiveRetryCode(error)) {
      throw error;
    }
    return fail();
  }
}
export async function archivePut(
  writer: Writer,
  location: string,
  directory: string,
  suffix: string,
  bytes: Uint8Array,
): Promise<ArchiveFile> {
  const sha256 = archiveSha256(bytes);
  const key = `${directory}/${sha256}.${suffix}`;
  let exists = false;
  try {
    await writer.writeImmutable(location, key, bytes);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) {
      throw error;
    }
    exists = true;
  }
  try {
    await archiveVerified(writer, location, { key, sha256 }, Math.max(MAX_NODE, bytes.byteLength));
  } catch (error) {
    if (budgetError(error) || archiveRetryCode(error)) {
      throw error;
    }
    if (exists) {
      throw Object.assign(new Error("Unpublished archive file failed readback."), {
        code: "AUDIT_ARCHIVE_STAGING_CORRUPT",
      });
    }
    throw error;
  }
  return { key, sha256 };
}
function checkBranch(b: Branch): void {
  if (
    !b ||
    typeof b.min !== "string" ||
    typeof b.max !== "string" ||
    b.min > b.max ||
    !b.file ||
    !digestPattern.test(b.file.sha256)
  ) {
    fail();
  }
}
async function node(reader: Reader, location: string, b: Branch): Promise<Node> {
  checkBranch(b);
  const n = await archiveReadJson<Node>(reader, location, b.file);
  if (!n || typeof n !== "object") {
    return fail();
  }
  if (
    "leaf" in n &&
    Array.isArray(n.leaf) &&
    n.leaf.length > 0 &&
    n.leaf.length <= LEAF &&
    n.leaf.every((p, i) => typeof p.key === "string" && (i === 0 || n.leaf[i - 1]!.key < p.key)) &&
    n.leaf[0]!.key === b.min &&
    n.leaf.at(-1)!.key === b.max
  ) {
    return n;
  }
  if (
    "children" in n &&
    Array.isArray(n.children) &&
    n.children.length > 0 &&
    n.children.length <= FANOUT &&
    n.children.every((c, i) => {
      checkBranch(c);
      return i === 0 || n.children[i - 1]!.max < c.min;
    }) &&
    n.children[0]!.min === b.min &&
    n.children.at(-1)!.max === b.max
  ) {
    return n;
  }
  return fail();
}
async function saveNode(
  writer: Writer,
  location: string,
  directory: string,
  n: Node,
): Promise<Branch> {
  const bytes = json(n);
  if (bytes.byteLength > MAX_NODE) {
    return fail();
  }
  const file = await archivePut(writer, location, directory, "node", bytes);
  return "leaf" in n
    ? { min: n.leaf[0]!.key, max: n.leaf.at(-1)!.key, file }
    : { min: n.children[0]!.min, max: n.children.at(-1)!.max, file };
}
async function insert(
  writer: Writer,
  location: string,
  directory: string,
  branch: Branch | undefined,
  incoming: Pair[],
  depth = 0,
  replaceIds: ReadonlySet<string> = new Set(),
): Promise<Branch[]> {
  if (depth > MAX_DEPTH) {
    return fail();
  }
  const n: Node = branch ? await node(writer, location, branch) : { leaf: [] };
  if ("leaf" in n) {
    const byKey = new Map(n.leaf.map((p) => [p.key, p]));
    const seen = new Set<string>();
    for (const pair of incoming) {
      const prior = byKey.get(pair.key);
      if (
        seen.has(pair.key) ||
        (prior && (!replaceIds.has(pair.value.id) || prior.value.id !== pair.value.id))
      ) {
        return fail();
      }
      seen.add(pair.key);
      byKey.set(pair.key, pair);
    }
    const all = [...byKey.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    const out: Branch[] = [];
    for (let i = 0; i < all.length; i += LEAF) {
      out.push(await saveNode(writer, location, directory, { leaf: all.slice(i, i + LEAF) }));
    }
    return out;
  }
  const groups = n.children.map(() => [] as Pair[]);
  for (const p of incoming) {
    let i = n.children.findIndex((c) => p.key <= c.max);
    if (i < 0) {
      i = n.children.length - 1;
    }
    groups[i]!.push(p);
  }
  const children: Branch[] = [];
  for (let i = 0; i < n.children.length; i++) {
    children.push(
      ...(groups[i]!.length
        ? await insert(
            writer,
            location,
            directory,
            n.children[i],
            groups[i]!,
            depth + 1,
            replaceIds,
          )
        : [n.children[i]!]),
    );
  }
  const out: Branch[] = [];
  for (let i = 0; i < children.length; i += FANOUT) {
    out.push(
      await saveNode(writer, location, directory, { children: children.slice(i, i + FANOUT) }),
    );
  }
  return out;
}
async function rootInsert(
  writer: Writer,
  location: string,
  directory: string,
  root: Branch | undefined,
  pairs: Pair[],
  replaceIds: ReadonlySet<string> = new Set(),
): Promise<Branch> {
  let branches = await insert(writer, location, directory, root, pairs, 0, replaceIds);
  while (branches.length > 1) {
    const next: Branch[] = [];
    for (let i = 0; i < branches.length; i += FANOUT) {
      next.push(
        await saveNode(writer, location, directory, { children: branches.slice(i, i + FANOUT) }),
      );
    }
    branches = next;
  }
  return branches[0] ?? fail();
}
async function find(
  reader: Reader,
  location: string,
  b: Branch,
  key: string,
  depth = 0,
): Promise<ArchiveIndexEntry | undefined> {
  if (depth > MAX_DEPTH) {
    return fail();
  }
  if (key < b.min || key > b.max) {
    return undefined;
  }
  const n = await node(reader, location, b);
  if ("leaf" in n) {
    return n.leaf.find((p) => p.key === key)?.value;
  }
  const child = n.children.find((c) => key >= c.min && key <= c.max);
  return child ? find(reader, location, child, key, depth + 1) : undefined;
}
async function range(
  reader: Reader,
  location: string,
  b: Branch,
  low: string,
  high: string,
  limit: number,
  out: ArchiveIndexEntry[],
  depth = 0,
): Promise<void> {
  if (depth > MAX_DEPTH) {
    return fail();
  }
  if (out.length >= limit || b.max < low || b.min > high) {
    return;
  }
  const n = await node(reader, location, b);
  if ("leaf" in n) {
    for (let i = n.leaf.length - 1; i >= 0 && out.length < limit; i--) {
      const p = n.leaf[i]!;
      if (p.key >= low && p.key <= high) {
        out.push(p.value);
      }
    }
    return;
  }
  for (let i = n.children.length - 1; i >= 0 && out.length < limit; i--) {
    await range(reader, location, n.children[i]!, low, high, limit, out, depth + 1);
  }
}
async function readCatalog(reader: Reader, pointer: ArchivePointer): Promise<Catalog> {
  const c = await archiveReadJson<Catalog>(reader, pointer.locationId, pointer.catalog);
  if (
    !c ||
    typeof c !== "object" ||
    c.version !== 1 ||
    c.installationId !== pointer.installationId ||
    c.epoch !== pointer.epoch ||
    c.generation !== pointer.generation ||
    c.batchId !== pointer.batchId
  ) {
    return fail();
  }
  checkBranch(c.exact);
  checkBranch(c.timeline);
  if (c.identities) {
    checkBranch(c.identities);
  }
  if (c.correlations) {
    checkBranch(c.correlations);
  }
  return c;
}
async function readSegment(
  reader: Reader,
  location: string,
  index: Index,
): Promise<ArchiveRecord[]> {
  const bytes = await archiveVerified(reader, location, index.segment);
  const file = Uint8Array.from(bytes).buffer;
  const m = parquetMetadata(file);
  const g = m.row_groups[0];
  if (
    m.num_rows < 1n ||
    m.num_rows > BigInt(ARCHIVE_BATCH_ROWS) ||
    m.row_groups.length !== 1 ||
    !g ||
    g.num_rows !== m.num_rows ||
    g.total_byte_size < 1n ||
    g.total_byte_size > BigInt(MAX_FILE) ||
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
    return fail();
  }
  let remaining = MAX_FILE;
  const raw = await parquetReadObjects({
    file,
    metadata: m,
    compressors: {
      ZSTD(input, expected) {
        if (!Number.isSafeInteger(expected) || expected <= 0 || expected > remaining) {
          return fail();
        }
        remaining -= expected;
        const out = zstdDecompressSync(input, {
          maxOutputLength: expected,
          params: { [zlibConstants.ZSTD_d_windowLogMax]: 22 },
        });
        if (out.byteLength !== expected) {
          return fail();
        }
        return out;
      },
    },
  });
  const rows = raw as ArchiveRecord[];
  if (
    rows.length !== Number(m.num_rows) ||
    new Set(rows.map((r) => r.id)).size !== rows.length ||
    rows.some((r) => columns.some((c) => typeof r[c] !== "string")) ||
    membership(rows) !== index.membership ||
    index.records.length !== rows.length
  ) {
    return fail();
  }
  for (let i = 0; i < rows.length; i++) {
    const e = index.records[i]!;
    const r = rows[i]!;
    if (
      e.ordinal !== i ||
      e.id !== r.id ||
      e.occurredAt !== r.occurredAt ||
      !matches(e.scope, r) ||
      e.recordSha256 !== rowDigest(r) ||
      (e.contentRefs !== undefined &&
        (!Array.isArray(e.contentRefs) ||
          e.contentRefs.length > 16 ||
          new Set(e.contentRefs).size !== e.contentRefs.length ||
          e.contentRefs.some((ref) => !uuidPattern.test(ref)))) ||
      (e.protectedFormat !== undefined &&
        (e.protectedFormat !== 1 ||
          typeof e.protectedExpected !== "boolean" ||
          e.protectedExpected !== Boolean(e.protected))) ||
      (e.protectedFormat === undefined &&
        (e.protectedExpected !== undefined || e.protected !== undefined))
    ) {
      return fail();
    }
  }
  return rows;
}
export function createArchiveCatalogReader(reader: Reader, pointer: ArchivePointer) {
  let catalog: Promise<Catalog> | undefined;
  const get = () => (catalog ??= readCatalog(reader, pointer));
  async function readMany(entries: readonly ArchiveIndexEntry[]) {
    const indexes = new Map<string, Index>();
    const segments = new Map<string, ArchiveRecord[]>();
    const output: ArchiveRecord[] = [];
    for (const entry of entries) {
      const c = await get();
      const bound = await find(
        reader,
        pointer.locationId,
        c.exact,
        exactKey(entry.scope, entry.id),
      );
      if (!bound || JSON.stringify(bound) !== JSON.stringify(entry)) {
        return fail();
      }
      let idx = indexes.get(entry.index.sha256);
      if (!idx) {
        idx = await archiveReadJson<Index>(reader, pointer.locationId, entry.index, MAX_FILE);
        indexes.set(entry.index.sha256, idx);
      }
      if (
        !idx ||
        typeof idx !== "object" ||
        !Array.isArray(idx.records) ||
        idx.version !== 1 ||
        idx.installationId !== pointer.installationId ||
        entry.ordinal < 0 ||
        entry.ordinal >= idx.records.length ||
        JSON.stringify(idx.records[entry.ordinal]) !==
          JSON.stringify((({ index: _index, ...rest }) => rest)(entry))
      ) {
        return fail();
      }
      let rows = segments.get(entry.index.sha256);
      if (!rows) {
        rows = await readSegment(reader, pointer.locationId, idx);
        segments.set(entry.index.sha256, rows);
      }
      output.push(rows[entry.ordinal] ?? fail());
    }
    return output;
  }
  return Object.freeze({
    generation: pointer.generation,
    async find(scope: ArchiveScope, id: string) {
      if (scope.installationId !== pointer.installationId) {
        return fail();
      }
      const c = await get();
      const e = await find(reader, pointer.locationId, c.exact, exactKey(scope, id));
      if (e && (!sameScope(e.scope, scope) || e.id !== id)) {
        return fail();
      }
      return e;
    },
    async identityCoverage() {
      return Boolean((await get()).identities);
    },
    async findIdentity(id: string) {
      if (typeof id !== "string" || id.length > 128) {
        return fail();
      }
      const c = await get();
      if (!c.identities) {
        return undefined;
      }
      const e = await find(reader, pointer.locationId, c.identities, archiveSha256(id));
      if (e && e.id !== id) {
        return fail();
      }
      return e;
    },
    async list(
      scope: ArchiveScope,
      start: string,
      end: string,
      limit: number,
      before?: { occurredAt: string; id: string },
    ) {
      if (
        scope.installationId !== pointer.installationId ||
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > 1001 ||
        start > end
      ) {
        return fail();
      }
      const c = await get();
      const out: ArchiveIndexEntry[] = [];
      const low = timelineKey(scope, start, "");
      let high = timelineKey(scope, end, "\uffff");
      if (before) {
        const k = timelineKey(scope, before.occurredAt, before.id);
        high = k < high ? k : high;
      }
      await range(reader, pointer.locationId, c.timeline, low, high, limit + (before ? 1 : 0), out);
      if (out.some((e) => !sameScope(e.scope, scope))) {
        return fail();
      }
      return out
        .filter(
          (e) =>
            !before ||
            e.occurredAt < before.occurredAt ||
            (e.occurredAt === before.occurredAt && e.id < before.id),
        )
        .slice(0, limit);
    },
    async correlate(scope: ArchiveScope, kind: ArchiveCorrelation, value: string, limit: number) {
      if (
        scope.installationId !== pointer.installationId ||
        !ARCHIVE_CORRELATIONS.includes(kind) ||
        typeof value !== "string" ||
        value.length > 1024 ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 1001
      ) {
        return fail();
      }
      const c = await get();
      const out: ArchiveIndexEntry[] = [];
      if (!c.correlations) {
        return out;
      }
      const prefix = relationPrefix(scope, kind, value);
      await range(
        reader,
        pointer.locationId,
        c.correlations,
        prefix,
        prefix + "\uffff",
        limit,
        out,
      );
      if (out.some((e) => !sameScope(e.scope, scope))) {
        return fail();
      }
      return out;
    },
    async correlateWindow(
      scope: ArchiveScope,
      kind: ArchiveCorrelation,
      value: string,
      start: string,
      end: string,
      limit: number,
      before?: ArchivePositionLike,
    ) {
      if (
        scope.installationId !== pointer.installationId ||
        !ARCHIVE_CORRELATIONS.includes(kind) ||
        typeof value !== "string" ||
        value.length > 1024 ||
        typeof start !== "string" ||
        typeof end !== "string" ||
        start > end ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 1001
      ) {
        return fail();
      }
      const c = await get();
      if (!c.correlations) {
        return [];
      }
      const prefix = relationPrefix(scope, kind, value);
      const low = `${prefix}${start}:`;
      let high = `${prefix}${end}:\uffff`;
      if (before) {
        high = [high, `${prefix}${before.occurredAt}:${before.id}`].sort()[0]!;
      }
      const out: ArchiveIndexEntry[] = [];
      await range(
        reader,
        pointer.locationId,
        c.correlations,
        low,
        high,
        limit + (before ? 1 : 0),
        out,
      );
      if (out.some((e) => !sameScope(e.scope, scope))) {
        return fail();
      }
      return out
        .filter(
          (e) =>
            !before ||
            e.occurredAt < before.occurredAt ||
            (e.occurredAt === before.occurredAt && e.id < before.id),
        )
        .slice(0, limit);
    },
    readMany,
    async read(entry: ArchiveIndexEntry) {
      return (await readMany([entry]))[0] ?? fail();
    },
  });
}
export async function writeArchiveBatch(
  writer: Writer,
  pointer: Omit<ArchivePointer, "catalog">,
  previous: ArchivePointer | undefined,
  rows: readonly ArchiveRecord[],
  deadline = Date.now() + 15000,
  contentRefs: ReadonlyMap<string, readonly string[]> = new Map(),
  protectedFiles?: ReadonlyMap<string, ArchiveFile>,
): Promise<ArchivePointer> {
  const backend = writer;
  const check = () => checkArchiveDeadline(deadline);
  writer = {
    read: async (...args) => {
      check();
      const r = await backend.read(...args);
      check();
      return r;
    },
    writeImmutable: async (...args) => {
      check();
      await backend.writeImmutable(...args);
      check();
    },
  };
  if (
    !uuidPattern.test(pointer.epoch) ||
    !uuidPattern.test(pointer.batchId) ||
    rows.length < 1 ||
    rows.length > ARCHIVE_BATCH_ROWS ||
    new Set(rows.map((r) => r.id)).size !== rows.length ||
    json(rows).byteLength > MAX_FILE / 2 ||
    rows.some((r) => r.installationId !== pointer.installationId)
  ) {
    return fail();
  }
  const directory = `epochs/${pointer.epoch}/jobs/${pointer.batchId}`;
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
      rowGroupSize: ARCHIVE_BATCH_ROWS,
      statistics: false,
    }),
  );
  if (bytes.byteLength > MAX_FILE) {
    return fail();
  }
  const segment = await archivePut(writer, pointer.locationId, directory, "parquet", bytes);
  const records = rows.map((r, ordinal) => ({
    scope: {
      installationId: r.installationId,
      namespaceId: r.namespaceId || null,
      agentId: r.agentId || null,
    },
    id: r.id,
    occurredAt: r.occurredAt,
    ordinal,
    recordSha256: rowDigest(r),
    ...(contentRefs.get(r.id)?.length ? { contentRefs: contentRefs.get(r.id)! } : {}),
    ...(protectedFiles
      ? { protectedFormat: 1 as const, protectedExpected: protectedFiles.has(r.id) }
      : {}),
    ...(protectedFiles?.has(r.id) ? { protected: protectedFiles.get(r.id)! } : {}),
  }));
  const idx: Index = {
    version: 1,
    installationId: pointer.installationId,
    segment,
    membership: membership(rows),
    records,
  };
  const index = await archivePut(writer, pointer.locationId, directory, "index", json(idx));
  await readSegment(
    writer,
    pointer.locationId,
    await archiveReadJson<Index>(writer, pointer.locationId, index, MAX_FILE),
  );
  const entries = records.map((r) => ({ ...r, index }));
  const old = previous ? await readCatalog(writer, previous) : undefined;
  const replaceIds = new Set<string>();
  if (previous && old) {
    const reader = createArchiveCatalogReader(writer, previous);
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      const prior = old.identities
        ? await reader.findIdentity(entry.id)
        : await reader.find(entry.scope, entry.id);
      if (prior && !sameScope(prior.scope, entry.scope)) {
        return fail();
      }
      if (prior) {
        if (
          prior.protectedFormat !== undefined ||
          !protectedFiles ||
          prior.recordSha256 !== entry.recordSha256 ||
          JSON.stringify(await reader.read(prior)) !== JSON.stringify(rows[i])
        ) {
          return fail();
        }
        replaceIds.add(entry.id);
      }
    }
  }
  const exact = await rootInsert(
    writer,
    pointer.locationId,
    directory,
    old?.exact,
    entries.map((e) => ({ key: exactKey(e.scope, e.id), value: e })),
    replaceIds,
  );
  let identities: Branch | undefined;
  if (!previous || old?.identities) {
    identities = await rootInsert(
      writer,
      pointer.locationId,
      directory,
      old?.identities,
      entries.map((e) => ({ key: archiveSha256(e.id), value: e })),
      replaceIds,
    );
  }
  const timeline = await rootInsert(
    writer,
    pointer.locationId,
    directory,
    old?.timeline,
    entries.map((e) => ({ key: timelineKey(e.scope, e.occurredAt, e.id), value: e })),
    replaceIds,
  );
  const relations: Pair[] = [];
  for (let i = 0; i < rows.length; i++) {
    let details: Record<string, unknown>;
    try {
      details = JSON.parse(rows[i]!.details) as Record<string, unknown>;
    } catch {
      return fail();
    }
    for (const kind of ARCHIVE_CORRELATIONS) {
      const value = details?.[kind];
      if (typeof value === "string" && value.length <= 1024) {
        const e = entries[i]!;
        relations.push({
          key: `${relationPrefix(e.scope, kind, value)}${e.occurredAt}:${e.id}`,
          value: e,
        });
      }
    }
    for (const ref of entries[i]!.contentRefs ?? []) {
      const e = entries[i]!;
      relations.push({
        key: `${relationPrefix(e.scope, "contentRef", ref)}${e.occurredAt}:${e.id}`,
        value: e,
      });
    }
    // HTTP completion records carry a digest, while runtime turns carry the
    // original turn ID. Index the verified digest as a relation as well.
    if (
      (rows[i]!.action === "openclaw.runtime.turn.started" ||
        rows[i]!.action === "openclaw.runtime.turn.completed") &&
      typeof details.turnId === "string"
    ) {
      const e = entries[i]!;
      const value = archiveSha256(`audit-chat-completion-v1:${details.turnId}`);
      relations.push({
        key: `${relationPrefix(e.scope, "completionIdHash", value)}${e.occurredAt}:${e.id}`,
        value: e,
      });
    }
  }
  const correlations = relations.length
    ? await rootInsert(
        writer,
        pointer.locationId,
        directory,
        old?.correlations,
        relations,
        replaceIds,
      )
    : old?.correlations;
  const catalog = await archivePut(
    writer,
    pointer.locationId,
    directory,
    "catalog",
    json({
      version: 1,
      installationId: pointer.installationId,
      epoch: pointer.epoch,
      generation: pointer.generation,
      batchId: pointer.batchId,
      exact,
      timeline,
      ...(identities ? { identities } : {}),
      ...(correlations ? { correlations } : {}),
    } satisfies Catalog),
  );
  const result = { ...pointer, catalog };
  await readCatalog(writer, result);
  return result;
}
