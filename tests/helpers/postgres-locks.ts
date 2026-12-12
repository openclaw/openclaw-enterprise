import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import type { Pool } from "pg";
import type { PostgresPlatformState } from "../../packages/occ/src/index.ts";
import { waitFor, within } from "./wait-for.ts";

class RollbackChildInsert extends Error {}

/**
 * Runs `work` while another transaction holds an uncommitted child row of a Namespace: Agent
 * stop work written by the operation repository, as `stopAgent` writes it. PostgreSQL's
 * foreign-key check for that row holds FOR KEY SHARE on the Namespace row. controller_work
 * defers its Agent and revision foreign keys to commit, so no Agent row is locked. The insert
 * must finish within five seconds, so a call whose `work` does nothing checks that the insert
 * does not wait. The transaction then rolls back: `stopAgent` commits this row only together
 * with desiredRuntimeState "stopped", which these lock checks do not need.
 */
export async function withNamespaceChildInsert<T>(
  t: Pick<TestContext, "after">,
  state: PostgresPlatformState,
  owner: { readonly namespaceId: string; readonly agentId: string; readonly actorId: string },
  work: () => Promise<T>,
): Promise<T> {
  const inserted = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const settled = state
    .transact(async (unit) => {
      await unit.operations.append({
        kind: "agent",
        action: "reconcile",
        target: "stopped",
        namespaceId: owner.namespaceId,
        resourceId: owner.agentId,
        actorId: owner.actorId,
        operationId: randomUUID(),
      });
      inserted.resolve();
      await release.promise;
      throw new RollbackChildInsert();
    })
    .catch((error: unknown) => {
      if (!(error instanceof RollbackChildInsert)) {
        throw error;
      }
    });
  // Release on every path: if the insert waits and times out, it must still roll back as soon as
  // the caller frees the lock it waits for, so later pool shutdown does not wait on it.
  t.after(() => settled.catch(() => {}));
  let result: T;
  try {
    await within(
      Promise.race([inserted.promise, settled]),
      "child insert referencing the Namespace",
      5_000,
    );
    result = await work();
  } finally {
    release.resolve();
  }
  await settled;
  return result;
}

type WaitDescription = Parameters<typeof waitFor>[0];
type WaitOptions = Parameters<typeof waitFor>[2];

interface WaiterOptions {
  count?: number;
  queryLike?: string;
  timeoutMs?: number;
  intervalMs?: number;
}

interface NamespaceLockProbe {
  waitForBlocked(description: string, options?: WaiterOptions): Promise<number>;
  assertNotHeld(sql: string, params: unknown[], message: string): Promise<void>;
}

// Observe the real lock graph on a connection separate from the holder and waiters.
// Return the lowest matching PID once at least count sessions are waiting.
export function waitForLockWaiter(
  pool: Pool,
  holderPid: number,
  description: WaitDescription,
  { count = 1, queryLike, ...options }: WaiterOptions = {},
): Promise<number> {
  return waitFor<number>(
    description,
    async () => {
      const waiting = await pool.query<{ pid: number }>(
        `SELECT pid FROM pg_stat_activity
         WHERE $1 = ANY(pg_blocking_pids(pid)) AND ($2::text IS NULL OR query LIKE $2)
         ORDER BY pid`,
        [holderPid, queryLike ?? null],
      );
      return (waiting.rowCount ?? 0) >= count ? waiting.rows[0]?.pid : undefined;
    },
    options,
  );
}

// Return the first holder in the order pg_blocking_pids reports.
export function waitForLockHolder(
  pool: Pool,
  waiterPid: number,
  description: WaitDescription,
  options?: WaitOptions,
): Promise<number> {
  return waitFor<number>(
    description,
    async () => {
      const holders = await pool.query<{ pids: number[] }>("SELECT pg_blocking_pids($1) AS pids", [
        waiterPid,
      ]);
      return holders.rows[0]?.pids[0];
    },
    options,
  );
}

// Hold a Namespace row while the probe checks a Namespace-first path. Once the tested
// transaction waits on that row, the holder can use FOR UPDATE NOWAIT to check whether
// the waiter took a later lock out of order.
export async function withNamespaceLockHeld<T>(
  pool: Pool,
  namespaceId: string,
  probe: (lock: NamespaceLockProbe) => Promise<T>,
): Promise<T> {
  const holder = await pool.connect();
  let failed = false;
  try {
    await holder.query("BEGIN");
    const backend = await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    const current = backend.rows[0];
    assert.ok(current);
    await holder.query("SELECT id FROM occ.namespaces WHERE id = $1 FOR NO KEY UPDATE", [
      namespaceId,
    ]);
    const result = await probe({
      waitForBlocked: (description, options) =>
        waitForLockWaiter(pool, current.pid, description, options),
      assertNotHeld: (sql, params, message) =>
        assert.doesNotReject(holder.query(sql, params), message),
    });
    await holder.query("ROLLBACK");
    return result;
  } catch (error) {
    failed = true;
    await holder.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    holder.release(failed);
  }
}
