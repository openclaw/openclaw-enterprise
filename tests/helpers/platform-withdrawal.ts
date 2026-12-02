import assert from "node:assert/strict";
import type { Pool } from "pg";
import type { Installation } from "../../packages/contracts/src/index.ts";
import type { PlatformStateStore } from "../../packages/occ/src/index.ts";
import { settlePlatformWithdrawal } from "../../apps/controller/src/worker/platform-withdrawal.ts";
import { seedPlatformState } from "../conformance/platform-state-contract-fixture.ts";

export async function verifyPlatformWithdrawal(
  store: PlatformStateStore,
  installed?: Installation,
  pool?: Pool,
) {
  let installation = installed;
  for (const scenario of ["pending", "shared", "active", "stop", "alone", "failed"] as const) {
    if (scenario === "failed" && !pool) {
      continue;
    }
    const seed = await seedPlatformState(store, installation);
    installation = seed.installation;
    const { namespace, agent, revision } = seed;
    const scope = [namespace.id, agent.id] as const;
    // Force the newer UUID to sort before the predecessor. Revision numbers
    // determine the order even when admission timestamps are identical.
    const next = {
      ...revision,
      id: "rev_00000000-0000-4000-8000-" + revision.id.slice(-12),
      revision: 2,
    };
    await store.transact(async (unit) => {
      await unit.agents.transitionAgentDesiredRuntimeState(...scope, "stopped", "running");
      await unit.agents.compareAndSetActiveRevision(...scope, undefined, revision.id);
    });

    // External cleanup of the old revision is in progress. Admission can commit
    // another deployment before cleanup takes the Agent lock again.
    if (scenario !== "alone") {
      await store.transact(async (unit) => {
        await unit.namespaces.lockNamespace(namespace.id);
        await unit.agents.lockAgent(...scope);
        await unit.revisions.createRevision(next);
        if (scenario !== "shared") {
          await unit.agents.recordPredecessorReplacement(...scope, {
            predecessorRevisionId: revision.id,
            candidateRevisionId: next.id,
            phase: "pre-stop",
          });
        }
        await unit.operations.append({ ...seed.operation, resourceId: next.id });
        await unit.agents.transitionAgentDesiredRuntimeState(...scope, "running", "running");
        if (scenario === "active") {
          await unit.agents.compareAndSetActiveRevision(...scope, revision.id, next.id);
        } else if (scenario === "stop") {
          await unit.agents.transitionAgentDesiredRuntimeState(...scope, "running", "stopped");
        }
      });
    }
    if (scenario === "failed" && pool) {
      // Deployment failure changes the operation result. It does not issue a Stop.
      const ended = await pool.query(
        `UPDATE occ.controller_work SET state = 'failed_permanent', completed_at = clock_timestamp(),
           reason_code = 'AUTHORIZATION_DENIED', attempt_count = 1
         WHERE idempotency_key = $1 AND state = 'queued'`,
        [`agent_revision:${next.id}:reconcile`],
      );
      assert.equal(ended.rowCount, 1);
    }
    await store.transact(async (unit) => {
      await unit.namespaces.lockNamespace(namespace.id);
      await unit.agents.lockAgent(...scope);
      await settlePlatformWithdrawal(unit, revision);
    });
    const saved = await store.read((view) => view.agents.findAgent(...scope));
    assert.equal(saved?.activeRevisionId, scenario === "active" ? next.id : undefined, scenario);
    assert.equal(
      saved?.desiredRuntimeState,
      scenario === "alone" || scenario === "stop" ? "stopped" : "running",
      scenario,
    );
    if (scenario === "pending") {
      const replacement = await store.read((view) =>
        view.agents.findPredecessorReplacement(...scope),
      );
      assert.equal(replacement?.candidateRevisionId, next.id);
      const activated = await store.transact((unit) =>
        unit.agents.compareAndSetActiveRevision(...scope, undefined, next.id),
      );
      assert.equal(activated?.activeRevisionId, next.id);
    }
  }
}
