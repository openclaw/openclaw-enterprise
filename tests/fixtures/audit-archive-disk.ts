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
