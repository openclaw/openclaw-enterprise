import assert from "node:assert/strict";
import test from "node:test";
import type { Pool } from "pg";

import { resolveApprovedHarness } from "../../apps/controller/src/composition/production-harness.ts";
import {
  AgentDeploymentStatusResponse,
  AgentProvisioningStatusResponse,
} from "../../packages/contracts/src/api/resources.ts";
import {
  type ClaimedWork,
  OpenClawController,
  WorkClaimLostError,
} from "../../packages/occ/src/index.ts";
import { requiresPostgres } from "../helpers/postgres-database.mjs";
import { waitForLockWaiter } from "../helpers/postgres-locks.ts";
import { waitFor, waitUntil } from "../helpers/wait-for.ts";
import { admitProvisioning, createFixture, required } from "./postgres-agent-provisioning-setup.ts";

async function completeBehindProvisioningLock(
  pool: Pool,
  controller: OpenClawController,
  claim: ClaimedWork,
  release: "before-expiry" | "after-expiry",
) {
  const holder = await pool.connect();
  let settled: Promise<unknown> | undefined;
  try {
    // Lock only the job. An unchanged row need not cause PostgreSQL to retest an UPDATE filter.
    await holder.query("BEGIN");
    const locked = await holder.query<{ pid: number }>(
      `SELECT pg_backend_pid() AS pid FROM occ.agent_provisioning_work
       WHERE work_id = $1 FOR UPDATE`,
      [claim.idempotencyKey],
    );
    const holderPid = required(locked.rows[0]).pid;
    const completion = controller.processAgentProvisioning(claim, resolveApprovedHarness);
    settled = completion.catch(() => {});
    const waiter = await waitForLockWaiter(pool, holderPid, "completion to wait on provisioning");
    const blockedLease = async () => {
      const result = await pool.query<{ live: boolean; expiry: string }>(
        `SELECT lease_expires_at > clock_timestamp() AS live, lease_expires_at::text AS expiry
         FROM occ.controller_work
         WHERE idempotency_key = $1 AND claim_token = $2::uuid AND state = 'claimed'
           AND $3::int = ANY(pg_blocking_pids($4))`,
        [claim.idempotencyKey, claim.claimToken, holderPid, waiter],
      );
      return required(result.rows[0], "the same claimed attempt must still be blocked");
    };
    const lease = await blockedLease();
    assert.equal(lease.live, true, "the wait must start before database lease expiry");
    const available = await pool.query(
      "SELECT 1 FROM occ.controller_work WHERE idempotency_key = $1 FOR UPDATE SKIP LOCKED",
      [claim.idempotencyKey],
    );
    assert.equal(available.rowCount, 0, "completion must already hold the work row");
    if (release === "after-expiry") {
      await waitUntil("the blocked claim to expire", async () => !(await blockedLease()).live);
    }
    await holder.query("COMMIT");
    if (release === "before-expiry") {
      // Completion can already have cleared the lease. Compare with the exact stored timestamp.
      const clock = await holder.query<{ live: boolean }>(
        "SELECT clock_timestamp() < $1::timestamptz AS live",
        [lease.expiry],
      );
      assert.equal(clock.rows[0]?.live, true);
    }
    return completion;
  } finally {
    // On assertion failure, close the transaction before waiting for the controller to finish.
    holder.release(true);
    await settled;
  }
}

// Claim and recovery scan the whole queue. Keep this case alone in the lane's per-file
// database so even a failed assertion cannot leave an expired claim for another worker.
test(
  "Agent provisioning loses its claim when the deployment success checkpoint waits past expiry",
  { ...requiresPostgres, timeout: 90_000 },
  async (context) => {
    // The worker also runs during Namespace bootstrap. Watch only after admission, then
    // stop on deployment success before the next provisioning pass.
    const watch: { namespaceId?: string; deployedRevisionId?: string } = {};
    const fixture = await createFixture(context, {
      stopWorkerAfter(event) {
        if (
          event.event === "worker.completed" &&
          watch.namespaceId !== undefined &&
          event.namespaceId === watch.namespaceId &&
          typeof event.revisionId === "string" &&
          event.workId === `agent_revision:${event.revisionId}:reconcile` &&
          event.outcome === "success"
        ) {
          watch.deployedRevisionId = event.revisionId;
          return true;
        }
        return false;
      },
    });
    const { pool, state } = fixture;
    const { namespace, provisioning } = await admitProvisioning(fixture);
    watch.namespaceId = namespace.id;
    const { workId, url } = provisioning;
    // Namespace bootstrap runs the worker first. Only the admitted job should still be pending.
    const pending = await pool.query<{ idempotency_key: string }>(
      "SELECT idempotency_key FROM occ.controller_work WHERE state IN ('queued', 'claimed')",
    );
    assert.deepEqual(pending.rows, [{ idempotency_key: workId }]);
    await fixture.startWorker();
    const revisionId = await waitFor(
      "first deployment to succeed",
      () => watch.deployedRevisionId,
      30_000,
    );
    await fixture.stopWorker();
    const readJob = async () =>
      required(await state.read((view) => view.provisioning.findWithWork(workId)));
    const handoff = await readJob();
    const agentId = required(handoff.record.agentId);
    assert.equal(handoff.record.status, "running");
    assert.equal(handoff.record.completedPhase, "handoff");
    assert.equal(handoff.record.revisionId, revisionId);
    assert.equal(handoff.work?.state, "queued");
    const deployment = await fixture.requestChecked(
      AgentDeploymentStatusResponse,
      "GET",
      `/namespaces/${namespace.id}/agents/${agentId}/deployments/${revisionId}`,
    );
    assert.equal(deployment.data.status, "succeeded");

    const installation = required(await state.loadInstallation());
    const controller = new OpenClawController(installation, { state });
    const status = async () =>
      (await fixture.requestChecked(AgentProvisioningStatusResponse, "GET", url)).data;
    const claim = (leaseDurationMs: number) =>
      waitFor<ClaimedWork>("provisioning to become due", () =>
        state.transactWithQueue(
          async (_unit, queue) => {
            const attempt = await queue.claim();
            if (attempt) {
              assert.equal(attempt.idempotencyKey, workId);
              assert.ok(attempt.auditAttemptId);
            }
            return attempt;
          },
          { leaseDurationMs, controlPlaneAuditEnabled: true },
        ),
      );
    const successAudits = async () => {
      // Absence is meaningful only after the post-commit writer has drained without losses.
      await waitUntil("audit delivery", () => state.auditDelivery.health().queuedEvents === 0);
      assert.equal(state.auditDelivery.health().state, "healthy");
      const result = await pool.query<{ checkpoints: number; completions: string[] }>(
        `SELECT count(*) FILTER (WHERE action = 'openclaw.agents.provision.checkpoint'
                  AND details->>'phase' = 'handoff')::int AS checkpoints,
                COALESCE(array_agg(details->>'attemptId') FILTER (
                  WHERE action = 'openclaw.controller_work.completed'
                ), ARRAY[]::text[]) AS completions
         FROM occ.audit_events WHERE details->>'workId' = $1 AND outcome = 'success'`,
        [workId],
      );
      return required(result.rows[0]);
    };

    try {
      // Admission already wrote one handoff checkpoint, but did not complete provisioning.
      const admissionAudit = { checkpoints: 1, completions: [] };
      assert.deepEqual(await successAudits(), admissionAudit);
      const stale = await claim(3_000);
      const before = await readJob();
      await assert.rejects(
        completeBehindProvisioningLock(pool, controller, stale, "after-expiry"),
        WorkClaimLostError,
      );
      // Only the computed lease liveness changes. Even the deferred progress must survive.
      assert.deepEqual(await readJob(), {
        record: before.record,
        work: { ...before.work, leaseActive: false },
      });
      assert.deepEqual(await successAudits(), admissionAudit);
      assert.equal((await status()).status, "queued");

      // Recovery is also the positive control: release the same lock while the new claim lives.
      const recovery = await state.transactWithQueue((_unit, queue) => queue.recoverStale());
      assert.equal(recovery.requeued, 1);
      assert.equal((await readJob()).work?.state, "queued");
      const fresh = await claim(30_000);
      assert.ok(fresh.claimToken !== stale.claimToken);
      assert.notEqual(fresh.auditAttemptId, stale.auditAttemptId);
      const result = await completeBehindProvisioningLock(pool, controller, fresh, "before-expiry");
      assert.deepEqual(result, { outcome: "succeeded", revisionId });
      const completed = await readJob();
      assert.equal(completed.record.status, "succeeded");
      assert.equal(completed.record.revisionId, revisionId);
      assert.equal(completed.work?.state, "succeeded");
      assert.equal(completed.work?.reasonCode, "PROVISIONING_HANDOFF");
      assert.deepEqual(await successAudits(), {
        checkpoints: 2,
        completions: [fresh.auditAttemptId],
      });
      const observed = await status();
      assert.equal(observed.status, "succeeded");
      assert.equal(observed.revisionId, revisionId);
    } finally {
      await state.auditDelivery.close();
    }
  },
);
