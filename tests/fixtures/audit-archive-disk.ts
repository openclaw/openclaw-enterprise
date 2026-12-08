import type pg from "pg";
import {
  createArchiveCatalogReader,
  createArchiveReader,
  loadArchivePointer,
} from "../../packages/occ/src/index.ts";

/** Open the real files published by a State worker against a disposable PostgreSQL fixture. */
export async function publishedAuditArchiveDisk(
  client: Pick<pg.PoolClient, "query">,
  installationId: string,
  locationId: string,
  directory: string,
) {
  const pointer = await loadArchivePointer(client, installationId);
  if (!pointer || pointer.locationId !== locationId) {
    throw new Error("The archive fixture has no published generation at the expected location.");
  }
  return {
    pointer,
    catalog: createArchiveCatalogReader(createArchiveReader({ [locationId]: directory }), pointer),
  };
}

/** Recreate the original archive catalog shape from real worker files, including its original correlation index. */
export async function legacyAuditArchiveCatalog(
  directory: string,
  pointer: import("../../packages/occ/src/index.ts").ArchivePointer,
  turnIds: ReadonlySet<string>,
) {
  const { createArchiveWriter } = await import("../../packages/occ/src/index.ts");
  const { createHash } = await import("node:crypto");
  const writer = createArchiveWriter({ [pointer.locationId]: directory });
  type File = { key: string; sha256: string };
  type Branch = { min: string; max: string; file: File };
  type Pair = { key: string; value: { id: string } };
  const read = async (file: File) =>
    JSON.parse(
      Buffer.from(await writer.read(pointer.locationId, file.key, 8 * 1024 * 1024)).toString(),
    ) as Record<string, unknown>;
  const put = async (value: unknown, suffix: string): Promise<File> => {
    const bytes = Buffer.from(JSON.stringify(value));
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const key = `${pointer.catalog.key.slice(0, pointer.catalog.key.lastIndexOf("/"))}/${sha256}.${suffix}`;
    try {
      await writer.writeImmutable(pointer.locationId, key, bytes);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) {
        throw error;
      }
    }
    return { key, sha256 };
  };
  const rewrite = async (branch: Branch): Promise<Branch | undefined> => {
    const node = await read(branch.file);
    if (Array.isArray(node.leaf)) {
      const leaf = (node.leaf as Pair[]).filter(
        (pair) => !(pair.key.includes(":completionIdHash:") && turnIds.has(pair.value.id)),
      );
      return leaf.length
        ? { min: leaf[0]!.key, max: leaf.at(-1)!.key, file: await put({ leaf }, "node") }
        : undefined;
    }
    const children = (await Promise.all((node.children as Branch[]).map(rewrite))).filter(
      (child): child is Branch => Boolean(child),
    );
    return children.length
      ? { min: children[0]!.min, max: children.at(-1)!.max, file: await put({ children }, "node") }
      : undefined;
  };
  const catalog = await read(pointer.catalog);
  delete catalog.identities;
  if (catalog.correlations) {
    catalog.correlations = await rewrite(catalog.correlations as Branch);
  }
  return { ...pointer, catalog: await put(catalog, "catalog") };
}

/** Recreate PR 4 entries whose indexes carried refs but no protected format or manifests. */
export async function legacyProtectedArchiveEntries(
  directory: string,
  pointer: import("../../packages/occ/src/index.ts").ArchivePointer,
  ids: ReadonlySet<string>,
) {
  const { createArchiveWriter } = await import("../../packages/occ/src/index.ts");
  const { createHash } = await import("node:crypto");
  const writer = createArchiveWriter({ [pointer.locationId]: directory });
  type File = { key: string; sha256: string };
  type Branch = { min: string; max: string; file: File };
  type Entry = import("../../packages/occ/src/index.ts").ArchiveIndexEntry;
  type Pair = { key: string; value: Entry };
  const read = async (file: File) =>
    JSON.parse(
      Buffer.from(await writer.read(pointer.locationId, file.key, 8 * 1024 * 1024)).toString(),
    );
  const put = async (value: unknown, suffix: string): Promise<File> => {
    const bytes = Buffer.from(JSON.stringify(value));
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const key = `${pointer.catalog.key.slice(0, pointer.catalog.key.lastIndexOf("/"))}/${sha256}.${suffix}`;
    try {
      await writer.writeImmutable(pointer.locationId, key, bytes);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) {
        throw error;
      }
    }
    return { key, sha256 };
  };
  const strip = <
    T extends {
      id: string;
      protectedFormat?: number;
      protectedExpected?: boolean;
      protected?: File;
    },
  >(
    entry: T,
  ): T => {
    if (!ids.has(entry.id)) {
      return entry;
    }
    const {
      protectedFormat: _format,
      protectedExpected: _expected,
      protected: _file,
      ...rest
    } = entry;
    return rest as T;
  };
  const indexes = new Map<string, File>();
  const collect = async (branch: Branch): Promise<void> => {
    const node = await read(branch.file);
    if (node.leaf) {
      for (const pair of node.leaf as Pair[]) {
        if (!ids.has(pair.value.id) || indexes.has(pair.value.index.key)) {
          continue;
        }
        const index = await read(pair.value.index);
        index.records = index.records.map(strip);
        indexes.set(pair.value.index.key, await put(index, "index"));
      }
    } else {
      for (const child of node.children as Branch[]) {
        await collect(child);
      }
    }
  };
  const rewrite = async (branch: Branch): Promise<Branch> => {
    const node = await read(branch.file);
    if (node.leaf) {
      node.leaf = (node.leaf as Pair[]).map((pair) => ({
        ...pair,
        value: {
          ...strip(pair.value),
          index: indexes.get(pair.value.index.key) ?? pair.value.index,
        },
      }));
    } else {
      node.children = await Promise.all((node.children as Branch[]).map(rewrite));
    }
    return { min: branch.min, max: branch.max, file: await put(node, "node") };
  };
  const catalog = await read(pointer.catalog);
  await collect(catalog.exact);
  for (const key of ["exact", "timeline", "identities", "correlations"]) {
    if (catalog[key]) {
      catalog[key] = await rewrite(catalog[key]);
    }
  }
  return { ...pointer, catalog: await put(catalog, "catalog") };
}
