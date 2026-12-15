import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type pg from "pg";

/** Append only the metadata kept by migration 0147 for a retired revision. */
export async function insertRetiredRevision(pool: pg.Pool, previousId: string): Promise<string> {
  const id = `rev_${randomUUID()}`;
  const result = await pool.query(
    `INSERT INTO occ.agent_revisions
       (id, namespace_id, agent_id, revision_number, backend_id, admitted_spec,
        gateway_managed_mode, development, admitted_at)
     SELECT $1, namespace_id, agent_id, revision_number + 1, backend_id,
       jsonb_build_object(
         'retired', true,
         'configuration_id', admitted_spec->'configuration_id',
         'configuration_generation', admitted_spec->'configuration_generation',
         'harness', jsonb_build_object(
           'id', admitted_spec #> '{harness,id}',
           'version', admitted_spec #> '{harness,version}',
           'mode', admitted_spec #> '{harness,mode}')),
       gateway_managed_mode, development, now()
     FROM occ.agent_revisions WHERE id = $2`,
    [id, previousId],
  );
  assert.equal(result.rowCount, 1);
  return id;
}
