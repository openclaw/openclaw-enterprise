import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Client } from "pg";

import { PostgresWorkQueue, WorkClaimLostError } from "../../packages/occ/src/index.ts";

type Database = { app: Client };

/** These are real predecessor queue and placement rows, not Kubernetes evidence. */
export async function seedGatewayContinuationPredecessor(db: Database) {
  const namespace = "ns_" + randomUUID();
  await db.app.query(
    "INSERT INTO occ.namespaces(id,name,status,created_at) VALUES ($1,$2,'ready',now())",
    [namespace, "Continuation upgrade " + randomUUID()],
  );
  const queue = new PostgresWorkQueue(db.app);

  async function dispatch() {
    const key = "ivc_" + (randomUUID() + randomUUID()).replaceAll("-", "");
    const claim = { idempotencyKey: key, claimToken: randomUUID() };
    // Pin this synthetic claim to its own row. A general claim could select
    // unrelated lifecycle work seeded by the surrounding compatibility case.
    await db.app.query(
      `INSERT INTO occ.controller_work(idempotency_key,namespace_id,actor_id,work_kind,
         backup_version,gateway_image_digest,state,created_at,updated_at,available_at,
         attempt_count,claim_token,lease_expires_at,audit_attempt_id)
       VALUES ($1,$2,'upgrade-fixture','gateway_version','2026.12.6',$3,
         'claimed',now(),now(),now(),1,$4,now()+interval '1 hour',$5)`,
      [key, namespace, "sha256:" + "a".repeat(64), claim.claimToken, randomUUID()],
    );
    const placement = "fixture:" + randomUUID();
    const uid = randomUUID();
    await queue.startGatewayVersion(claim, placement);
    await queue.recordGatewayVersionCreation(claim, uid);
    return { claim, placement, uid };
  }

  const completed = await dispatch();
  await queue.complete(completed.claim, {
    code: "GATEWAY_VERSION_CHECKED",
    gatewayPackageVersion: "2026.12.14",
  });
  const active = await dispatch();
  const snapshot = async (target: Database) =>
    (
      await target.app.query(
        `SELECT to_jsonb(w) AS work, to_jsonb(p) AS placement
       FROM occ.controller_work w LEFT JOIN occ.gateway_version_placements p
         ON p.work_id=w.idempotency_key WHERE w.namespace_id=$1 ORDER BY w.idempotency_key`,
        [namespace],
      )
    ).rows;
  const previous = await snapshot(db);
  assert.equal(previous.length, 2);
  for (const [stored, state] of [
    [completed, "succeeded"],
    [active, "claimed"],
  ] as const) {
    const row = previous.find(
      (value) => value.work.idempotency_key === stored.claim.idempotencyKey,
    );
    assert.equal(row?.work.state, state);
    assert.equal(row.work.gateway_version_started, true);
    assert.equal(row.work.gateway_creation_resolved, true);
    assert.equal(row.work.gateway_creation_receipt, stored.uid);
    assert.equal(row.work.gateway_package_version, state === "succeeded" ? "2026.12.14" : null);
    assert.equal(row.work.claim_token, state === "claimed" ? stored.claim.claimToken : null);
    assert.deepEqual(row.placement, {
      work_id: stored.claim.idempotencyKey,
      receipt: stored.placement,
    });
  }

  return {
    async predecessor(target: Database) {
      assert.deepEqual(await snapshot(target), previous);
      assert.deepEqual(
        (
          await target.app.query(
            `SELECT to_regclass('occ.gateway_version_continuations') IS NULL
            AND to_regprocedure('occ.bind_gateway_version_continuation()') IS NULL
            AND to_regprocedure('occ.require_gateway_version_defer()') IS NULL
            AND NOT EXISTS (SELECT FROM pg_trigger WHERE tgrelid='occ.controller_work'::regclass
                AND tgname='controller_work_gateway_version_continuation') AS absent`,
          )
        ).rows,
        [{ absent: true }],
      );
    },
    async upgraded(target: Database) {
      assert.deepEqual(await snapshot(target), previous);
      assert.equal(
        (await target.app.query("SELECT 1 FROM occ.gateway_version_continuations")).rowCount,
        0,
      );
      const upgradedQueue = new PostgresWorkQueue(target.app);
      // The original claim is still live on the original placement, but 0167
      // could not record a Pod or a deliberate defer. Neither can be inferred.
      assert.equal(await upgradedQueue.gatewayVersionPlacement(active.claim), active.placement);
      assert.equal(await upgradedQueue.gatewayReleasedIdentity(active.claim), undefined);
      assert.equal(await upgradedQueue.takeGatewayContinuation(active.claim), undefined);
      await assert.rejects(upgradedQueue.saveGatewayContinuation(active.claim), WorkClaimLostError);
      assert.deepEqual(await snapshot(target), previous);
    },
  };
}
