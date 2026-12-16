import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { withPool } from "./postgres-database.mjs";

// Test policy fixture. The application role cannot write Restrictions.
export async function restrictAgent(
  migrationUrl: string,
  namespaceId: string,
  agentId: string,
  action: "read" | "read_audit" | "read_audit_content",
) {
  const id = `restriction_${randomUUID()}`;
  await withPool(migrationUrl, async (pool) => {
    await pool.query(
      "INSERT INTO occ.iam_restrictions(id,namespace_id,action,resource_kind,resource_id) VALUES($1,$2,$3,'agent',$4)",
      [id, namespaceId, action, agentId],
    );
  });
  return () =>
    withPool(migrationUrl, async (pool) => {
      const removed = await pool.query("DELETE FROM occ.iam_restrictions WHERE id=$1", [id]);
      assert.equal(removed.rowCount, 1);
    });
}
