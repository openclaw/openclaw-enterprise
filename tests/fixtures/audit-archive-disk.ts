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
