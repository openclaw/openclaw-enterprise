import assert from "node:assert/strict";
import type { Pool } from "pg";
import { Type, type Static, type TSchema } from "typebox";
import { Check } from "typebox/value";
import { IAMPermissionSchema } from "../../packages/contracts/src/api/resources.ts";
import type { ControllerWorkState } from "../../packages/occ/src/index.ts";
import type { RevisionFixture } from "../helpers/postgres-worker-refused-candidate.ts";

export const workState = Type.Union([
  Type.Literal("queued"),
  Type.Literal("claimed"),
  Type.Literal("succeeded"),
  Type.Literal("failed_permanent"),
]) satisfies TSchema;
const nullableText = Type.Union([Type.String(), Type.Null()]);
const attempts = Type.Integer({ minimum: 0 });
const sourceIds = Type.Array(Type.String());

export const workKey = Type.Object({ idempotency_key: Type.String() });
export const workKeyAndState = Type.Object({ ...workKey.properties, state: workState });
export const workKeyStateAndAttempts = Type.Object({
  ...workKeyAndState.properties,
  attempt_count: attempts,
});
export const workStateAndReason = Type.Object({ state: workState, reason_code: nullableText });
export const workStateAndActor = Type.Object({
  state: workState,
  actor_id: Type.String(),
  attempt_count: attempts,
});
export const workAttempt = Type.Object({
  ...workStateAndActor.properties,
  ...workKey.properties,
});
const workSnapshot = Type.Object({
  state: workState,
  claim_token: nullableText,
  attempt_count: attempts,
});
const maintenanceRow = Type.Object({
  ...workKey.properties,
  actor_id: Type.String(),
  attempt_count: attempts,
});
const outcomeRow = Type.Object({
  reason_code: nullableText,
  result_data: Type.Union([Type.Record(Type.String(), Type.Unknown()), Type.Null()]),
});
export const workDelay = Type.Object({
  ...workKey.properties,
  delay_ms: Type.Union([Type.String({ pattern: "^-?[0-9]+(?:\\.[0-9]+)?$" }), Type.Number()]),
});
export const counter = Type.Object({ count: Type.Integer({ minimum: 0 }) });
export const stopActorBinding = Type.Object({
  id: Type.String(),
  namespace_id: nullableText,
  resource_kind: nullableText,
  resource_id: nullableText,
  permissions: Type.Array(IAMPermissionSchema),
});
const auditKind = Type.Union([Type.Literal("mutation"), Type.Literal("authorization_denial")]);
const auditOutcome = Type.Union([
  Type.Literal("success"),
  Type.Literal("failure"),
  Type.Literal("denied"),
]);
export const withdrawalFields = {
  kind: auditKind,
  actor_id: Type.String(),
  outcome: auditOutcome,
  reason_code: nullableText,
  revision_id: nullableText,
  resource_id: nullableText,
  sources: Type.Union([sourceIds, Type.Null()]),
};

export function required<Value>(value: Value | undefined, description: string): Value {
  assert.ok(value !== undefined, description);
  return value;
}

export function checkProjection<Schema extends TSchema>(
  schema: Schema,
  row: unknown,
  description: string,
): Static<Schema> {
  assert.ok(Check(schema, row), `Unexpected ${description} projection`);
  return row;
}

export async function readRows<Schema extends TSchema>(
  pool: Pick<Pool, "query">,
  schema: Schema,
  sql: string,
  parameters: unknown[],
): Promise<Static<Schema>[]> {
  const { rows } = await pool.query<Record<string, unknown>>(sql, parameters);
  return rows.map((row) => checkProjection(schema, row, "PostgreSQL row"));
}

export async function readWork(
  fixture: RevisionFixture,
  work: Parameters<RevisionFixture["work"]>[0],
  state: ControllerWorkState,
  timeout?: Parameters<RevisionFixture["work"]>[2],
) {
  return checkProjection(workSnapshot, await fixture.work(work, state, timeout), "work");
}

export async function readWorkResult(
  fixture: RevisionFixture,
  work: Parameters<RevisionFixture["workResult"]>[0],
) {
  const { rows } = await fixture.workResult(work);
  return checkProjection(outcomeRow, required(rows[0], "missing work result"), "work result");
}

export function readMaintenanceResult(row: unknown) {
  return checkProjection(maintenanceRow, row, "maintenance work");
}
