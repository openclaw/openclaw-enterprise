import type { PrivateSecretReceiptRepository } from "../ports/private-secret-receipts.ts";
import type { PostgresQueryClient } from "./postgres-work-queue.ts";

export function postgresPrivateSecretReceipts(
  client: PostgresQueryClient,
  lockForUpdate = false,
): PrivateSecretReceiptRepository {
  return {
    find: async (store, owner) => {
      const { rows } = await client.query(
        lockForUpdate
          ? "SELECT created_at, version FROM occ.private_secret_receipts WHERE store_id=$1 AND owner_id=$2 FOR UPDATE"
          : "SELECT created_at, version FROM occ.private_secret_receipts WHERE store_id=$1 AND owner_id=$2",
        [store, owner],
      );
      const row = rows[0] as { created_at: string; version: number } | undefined;
      return row && { createdAt: row.created_at, version: row.version };
    },
    save: async (store, owner, receipt) => {
      await client.query(
        `INSERT INTO occ.private_secret_receipts(store_id, owner_id, created_at, version)
         VALUES ($1,$2,$3,$4) ON CONFLICT (store_id,owner_id)
         DO UPDATE SET created_at=EXCLUDED.created_at, version=EXCLUDED.version`,
        [store, owner, receipt.createdAt, receipt.version],
      );
    },
  };
}
