import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import type { Pool } from "pg";

export async function verifyOffboardingFences(
  pool: Pool,
  installation: string,
  userId: string,
  deactivate: () => Promise<Response>,
  deleteOther: () => Promise<Response>,
) {
  const locker = await pool.connect();
  let pending: Promise<Response> | undefined;
  try {
    await locker.query("BEGIN");
    const sessions = await locker.query(
      "SELECT pg_backend_pid() AS pid FROM occ.session WHERE user_id=$1 FOR UPDATE",
      [userId],
    );
    assert.equal(sessions.rowCount, 1);
    pending = deactivate();
    let blocked = false;
    for (let attempt = 0; attempt < 100 && !blocked; attempt++) {
      const waiters = await pool.query(
        "SELECT EXISTS(SELECT FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))) AS blocked",
        [sessions.rows[0].pid],
      );
      blocked = waiters.rows[0].blocked;
      if (!blocked) {
        await delay(10);
      }
    }
    assert.ok(
      blocked,
      "Deactivation must reach session withdrawal before the other User is deleted",
    );
    assert.equal((await deleteOther()).status, 204);
    await locker.query("SELECT occ.hold_account_administration_policy($1)", [installation]);
  } finally {
    await locker.query("ROLLBACK");
    locker.release();
    if (pending) {
      assert.equal((await pending).status, 200);
    }
  }
  assert.equal(
    (await pool.query("SELECT FROM occ.session WHERE user_id=$1", [userId])).rowCount,
    0,
  );
}
