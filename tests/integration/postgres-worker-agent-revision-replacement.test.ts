import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  KubernetesManifestPlatformDriver,
  digest,
} from "../../apps/controller/src/drivers/platform/manifest.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { after, type TestContext, type TestOptions } from "node:test";
import type { Agent, ComputeDriver } from "../../packages/contracts/src/index.ts";
import {
  ActivationPendingError,
  PostgresMetricsSnapshot,
  SandboxGatewayUnavailableError,
  SandboxRevisionUnsupportedError,
  type ControllerWorkState,
  type DeploymentStatusResult,
} from "../../packages/occ/src/index.ts";
import { createOccMetrics } from "../../apps/controller/src/metrics/index.ts";
import { requiresPostgres } from "../helpers/postgres-database.mjs";
import { resolveApprovedHarness } from "../../apps/controller/src/composition/production-harness.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import { waitFor } from "../helpers/wait-for.ts";
import { waitForAuditRows } from "../helpers/wait-for-audit.ts";
import { createWorkerRevisionFixtures } from "../helpers/postgres-worker-revision-fixture.mjs";
import { repositoryBoundary } from "../helpers/postgres-worker-revision-support.mjs";
import {
  completedPasses,
  deferWork,
  expireWorkLease,
  waitForWorkPass,
  waitForWorkStateDue,
} from "../helpers/postgres-worker-revision-queue.ts";
import {
  assertWorkEnds,
  countingExclusiveCompute,
  denyDeploy,
  failingStop,
  proxiedIAM,
  refusals,
  refusedStopWaits,
  startRefusedCandidate,
  type RevisionFixture,
  type WorkerEvent,
  type WorkIdentity,
} from "../helpers/postgres-worker-refused-candidate.ts";

// Exclusive replacement and refused candidates: predecessor stops across pending passes and
// maintenance, refused and self-failed exclusive candidates, refused deployments on shared
// Compute, predecessors that come back after the sweep, a refused wait's failed reads, a
// refusal lifted past the deadline, older shared or exclusive versions overtaken by a newer
// shared one that fails or activates, and older exclusive versions overtaken by a newer exclusive
// one that is refused before its sweep or sweeps them. Worker health is in the -health sibling, a refused
// candidate's stop and its wait in the -refused-stop and -refused-wait siblings, and redeploys
// whose predecessor stop yields in the -yielded-redeploy sibling; the lane runs the revision files
// at once. These files name the -replacement, -refused-stop, -refused-wait and -yielded-redeploy
// siblings only by suffix: CI Impact sends a test-only change to full CI when another file names
// that test.

type AgentIdentity = Pick<Agent, "id">;
type RevisionOptions = NonNullable<Parameters<RevisionFixture["revision"]>[2]>;
type AdmittedRevision = Awaited<ReturnType<RevisionFixture["revision"]>>;

type ReplacementFixture = Pick<
  RevisionFixture,
  | "actor"
  | "agent"
  | "compute"
  | "controller"
  | "copyActorGrants"
  | "currentAgent"
  | "namespace"
  | "observerPool"
  | "waitForAudit"
  | "PostgresWorkQueue"
  | "productionHarness"
  | "requestStop"
  | "revision"
  | "state"
  | "stop"
  | "work"
  | "workResult"
> & {
  activePointer(owner: AgentIdentity): Promise<{ rows: { active_revision_id: unknown }[] }>;
  expireClaim(work: Pick<WorkIdentity, "idempotencyKey">, token: string): Promise<unknown>;
  deploymentStatus(owner: AgentIdentity, candidate: AgentIdentity): Promise<DeploymentStatusResult>;
  start: Parameters<typeof startRefusedCandidate>[0]["start"];
};

type FixtureFactory = ReturnType<typeof createWorkerRevisionFixtures>;
type SetupOptions = NonNullable<Parameters<FixtureFactory["setup"]>[1]>;
const {
  setup,
  cleanup,
  revisionTest,
}: {
  setup(
    context: Pick<TestContext, "after">,
    options?: Pick<SetupOptions, "leaseDurationMs" | "maxAttempts" | "repoDriver" | "metrics">,
  ): Promise<ReplacementFixture>;
  cleanup: FixtureFactory["cleanup"];
  revisionTest(
    name: string,
    run: (fixture: ReplacementFixture) => Promise<void>,
    options?: TestOptions,
  ): void;
} = createWorkerRevisionFixtures(import.meta.url);
after(cleanup);

function required<Value>(value: Value | undefined, description: string): Value {
  assert.ok(value !== undefined, `missing ${description}`);
  return value;
}

async function activeRevisionId(fixture: ReplacementFixture, owner: AgentIdentity) {
  const { rows } = await fixture.activePointer(owner);
  const { active_revision_id: id } = required(rows[0], "persisted Agent row");
  assert.ok(id === null || typeof id === "string", "invalid persisted active revision ID");
  return id;
}

revisionTest(
  "exclusive replacement blocks overlap, supersedes old maintenance and recovers through a new revision",
  async (fixture) => {
    const owner = await fixture.agent("exclusive-workspace", { executionMode: "dedicated" });
    const running = new Set<string>();
    const prepared: string[] = [];
    let rejectStop = true;
    let stopFailures = 0;
    const compute: ComputeDriver = {
      ...fixture.compute,
      requiresStoppedPredecessors: () => true,
      async prepareRevision(revision) {
        // This Driver boundary represents a resource which cannot be held by
        // two revisions. PostgreSQL and the real worker own ordering and retries.
        assert.deepEqual(
          [...running].filter((id) => id !== revision.id),
          [],
        );
        running.add(revision.id);
        prepared.push(revision.id);
        return {
          ...(await fixture.compute.prepareRevision(revision)),
          ready: revision.revision !== 2,
        };
      },
      async stopRevision(revision) {
        const active = await fixture.currentAgent(owner);
        assert.ok(active);
        if (active.activeRevisionId === revision.id) {
          const replacement = await fixture.state.read((view) =>
            view.agents.findPredecessorReplacement(revision.namespaceId, revision.agentId),
          );
          assert.equal(replacement?.predecessorRevisionId, revision.id);
          assert.equal(
            replacement?.phase,
            "stopping",
            "stop intent must survive a worker restart before any external stop effect",
          );
        }
        if (rejectStop && running.has(revision.id)) {
          rejectStop = false;
          stopFailures += 1;
          throw new Error("resource release temporarily unavailable");
        }
        running.delete(revision.id);
      },
      async retireRevision(revision) {
        running.delete(revision.id);
      },
    };
    await fixture.start(compute, { convergenceTimeoutMs: 3_000 });
    const first = await fixture.revision(owner, 1);
    await fixture.work(first, "succeeded");
    const replacement = await fixture.revision(owner, 2);
    await waitFor("replacement preparation after predecessor release", async () =>
      running.has(replacement.id) ? true : undefined,
    );
    assert.equal(stopFailures, 1);
    const firstPreparations = prepared.filter((id) => id === first.id).length;
    const maintenance = await enqueueMaintenance(fixture, owner, first);
    await fixture.work(maintenance, "succeeded");
    assert.equal(prepared.filter((id) => id === first.id).length, firstPreparations);
    await fixture.work(replacement, "failed_permanent");
    assert.deepEqual([...running], [replacement.id]);
    const recovery = await fixture.revision(owner, 3);
    await fixture.work(recovery, "succeeded");
    assert.deepEqual([...running], [recovery.id]);
    const current = required(await fixture.currentAgent(owner), "persisted Agent");
    assert.equal(current.activeRevisionId, recovery.id);
  },
  // The file's first test, so its time includes waiting for the CI state lock behind the
  // other files' preparation (see the fixture).
  { timeout: 60_000 },
);

async function enqueueMaintenance(
  fixture: ReplacementFixture,
  owner: AgentIdentity,
  revision: AgentIdentity,
): Promise<WorkIdentity> {
  const maintenance = {
    id: revision.id,
    idempotencyKey: `agent_revision:${revision.id}:maintenance:${randomUUID()}`,
  };
  await fixture.state.transactWithQueue((_unit, queue) =>
    queue.enqueue({
      idempotencyKey: maintenance.idempotencyKey,
      namespaceId: fixture.namespace.id,
      agentId: owner.id,
      revisionId: revision.id,
      actorId: fixture.actor.id,
      availableAt: new Date(0),
    }),
  );
  return maintenance;
}

revisionTest(
  "a pre-stop replaceability refusal certifies the never-started candidate and keeps predecessor maintenance",
  async (fixture) => {
    const owner = await fixture.agent("replaceability-refused-maintenance", {
      executionMode: "dedicated",
    });
    // The predecessor's retained Sandbox (created before this change) still carries client
    // Pod template labels, so its Compute refuses replacement admission. The refusal fires
    // before the candidate is prepared or the predecessor is stopped.
    const predecessor: { id?: string } = {};
    const driver = countingExclusiveCompute(fixture);
    const compute: ComputeDriver = {
      ...driver.compute,
      assertRevisionReplaceable: async (revision) => {
        if (revision.id === predecessor.id) {
          throw new SandboxRevisionUnsupportedError("SANDBOX_RECREATION_REQUIRED", "test");
        }
      },
    };
    await fixture.start(compute);
    const first = await fixture.revision(owner, 1);
    predecessor.id = first.id;
    await fixture.work(first, "succeeded");
    const replacement = await fixture.revision(owner, 2);
    // The first pass refuses during replacement admission: the work fails permanently
    // without spending the attempt budget on retries the refusal cannot resolve.
    await fixture.work(replacement, "failed_permanent");
    const result = await fixture.workResult(replacement);
    assert.equal(
      required(result.rows[0], "persisted work outcome").reason_code,
      "SANDBOX_RECREATION_REQUIRED",
    );
    // The refusal predates candidate preparation and the predecessor stop: nothing was
    // dispatched, and the attempt records the candidate as never started so a later
    // runtime-successor check does not fence the serving predecessor.
    const attempt = await fixture.observerPool.query<{ candidate_not_started: boolean }>(
      "SELECT candidate_not_started FROM occ.controller_work_progress WHERE work_id = $1 ORDER BY occurred_at DESC, id DESC LIMIT 1",
      [replacement.idempotencyKey],
    );
    assert.equal(
      required(attempt.rows[0], "persisted work attempt").candidate_not_started,
      true,
      "the attempt records the candidate as never started",
    );
    assert.equal(driver.preparations(replacement), 0, "the candidate was never prepared");
    assert.equal(driver.count(first), 0, "the predecessor was never stopped");
    assert.deepEqual([...driver.running], [first.id], "the predecessor keeps serving");
    assert.equal(
      required(await fixture.currentAgent(owner), "persisted Agent").activeRevisionId,
      first.id,
    );
    // A maintenance pass on the still-serving predecessor must not be fenced by the
    // failed replacement: without the never-started record it would end with
    // SUCCESSOR_EXECUTION_ADMISSION_UNAVAILABLE.
    const maintenance = await enqueueMaintenance(fixture, owner, first);
    await fixture.work(maintenance, "succeeded");
    assert.deepEqual([...driver.running], [first.id], "the predecessor still serves");
  },
  { timeout: 60_000 },
);

revisionTest(
  "a replaceability refusal keeps never-started evidence across an older revision's sweep",
  async (fixture) => {
    const owner = await fixture.agent("replaceability-refused-history", {
      executionMode: "dedicated",
    });
    // The serving revision's retained Sandbox (created before this change) still carries
    // client Pod template labels; the retired predecessor's Sandbox is gone, so its
    // compatibility check passes and its sweep runs before the serving refusal.
    const labelled: { id?: string } = {};
    const driver = countingExclusiveCompute(fixture);
    const compute: ComputeDriver = {
      ...driver.compute,
      assertRevisionReplaceable: async (revision) => {
        if (revision.id === labelled.id) {
          throw new SandboxRevisionUnsupportedError("SANDBOX_RECREATION_REQUIRED", "test");
        }
      },
    };
    await fixture.start(compute);
    const first = await fixture.revision(owner, 1);
    await fixture.work(first, "succeeded");
    const second = await fixture.revision(owner, 2);
    labelled.id = second.id;
    await fixture.work(second, "succeeded");
    assert.deepEqual([...driver.running], [second.id]);
    // A Worker restart makes the successor deployment a fresh first claim. The sweep
    // visits the retired first revision before the serving one, and the refusal must
    // still find the never-started evidence after that unrelated cleanup.
    await fixture.stop();
    await fixture.start(compute);
    const third = await fixture.revision(owner, 3);
    await fixture.work(third, "failed_permanent");
    const result = await fixture.workResult(third);
    assert.equal(
      required(result.rows[0], "persisted work outcome").reason_code,
      "SANDBOX_RECREATION_REQUIRED",
    );
    const attempt = await fixture.observerPool.query<{ candidate_not_started: boolean }>(
      "SELECT candidate_not_started FROM occ.controller_work_progress WHERE work_id = $1 ORDER BY occurred_at DESC, id DESC LIMIT 1",
      [third.idempotencyKey],
    );
    assert.equal(
      required(attempt.rows[0], "persisted work attempt").candidate_not_started,
      true,
      "the attempt records the candidate as never started",
    );
    assert.equal(driver.preparations(third), 0, "the candidate was never prepared");
    assert.equal(driver.count(second), 0, "the serving predecessor was never stopped");
    assert.deepEqual([...driver.running], [second.id], "the serving predecessor keeps serving");
    // The failed successor must not fence the serving revision's maintenance.
    const maintenance = await enqueueMaintenance(fixture, owner, second);
    await fixture.work(maintenance, "succeeded");
    assert.deepEqual([...driver.running], [second.id], "the serving predecessor still serves");
  },
  { timeout: 60_000 },
);

revisionTest(
  "a pre-stop record does not reprepare the predecessor with changed Driver configuration",
  async (fixture) => {
    const owner = await fixture.agent("pre-stop-maintenance", { executionMode: "dedicated" });
    const driver = countingExclusiveCompute(fixture);
    await fixture.start(driver.compute);
    const first = await fixture.revision(owner, 1);
    await fixture.work(first, "succeeded");
    await fixture.stop();
    const candidate = await fixture.revision(owner, 2);
    // Keep the successor's Work out of the maintenance pass. Admission itself is
    // exercised by native-admin-access; this test isolates the real worker boundary.
    await fixture.observerPool.query(
      "UPDATE occ.controller_work SET available_at = clock_timestamp() + interval '1 hour' WHERE idempotency_key = $1",
      [candidate.idempotencyKey],
    );
    const record = (phase: "pre-stop" | "stopping") =>
      fixture.state.transact(async (unit) => {
        await unit.namespaces.lockNamespace(fixture.namespace.id);
        await unit.agents.lockAgent(fixture.namespace.id, owner.id);
        return unit.agents.recordPredecessorReplacement(fixture.namespace.id, owner.id, {
          predecessorRevisionId: first.id,
          candidateRevisionId: candidate.id,
          phase,
        });
      });
    const pending = await record("pre-stop");
    const before = driver.preparations(first);
    const maintenance = await enqueueMaintenance(fixture, owner, first);
    await fixture.start(driver.compute);
    await fixture.work(maintenance, "succeeded");
    assert.equal(
      driver.preparations(first),
      before,
      "maintenance must not roll the old runtime forward before stop",
    );
    assert.equal(driver.count(first), 0);

    await fixture.stop();
    const stopping = await record("stopping");
    assert.ok(pending);
    assert.ok(stopping);
    assert.equal(stopping.startedAt, pending.startedAt);
    assert.ok(stopping.stoppingAt);
    assert.deepEqual(await record("pre-stop"), stopping, "a retry must not reopen committed stop");
    const laterMaintenance = await enqueueMaintenance(fixture, owner, first);
    await fixture.start(driver.compute);
    await fixture.work(laterMaintenance, "succeeded");
    assert.equal(driver.preparations(first), before, "maintenance must not recreate stopped work");
  },
);

revisionTest(
  "new admission cannot revive a legacy predecessor after its replacement stopped it",
  async (fixture) => {
    const owner = await fixture.agent("legacy-stop-adoption", { executionMode: "dedicated" });
    const driver = countingExclusiveCompute(fixture, {
      ready: (revision) => revision.revision !== 2,
    });
    const compute = { ...driver.compute, id: "compute-legacy-stop-adoption" };
    fixture.controller.registerDriver(compute);
    fixture.controller.selectDriver("compute", compute.id);
    const admittedCompute = { id: compute.id, implementation: compute.implementation };
    await fixture.start(compute, { convergenceTimeoutMs: 1_000 });
    const first = await fixture.revision(owner, 1, { compute: admittedCompute });
    await fixture.work(first, "succeeded");
    const second = await fixture.revision(owner, 2, { compute: admittedCompute });
    await fixture.work(second, "failed_permanent");
    await fixture.stop();
    assert.equal((await fixture.currentAgent(owner))?.activeRevisionId, first.id);
    assert.deepEqual([...driver.running], [second.id]);
    // Migration adds NULL to the legacy state: R1 remains selected, but R2
    // already stopped it and retained its own runtime for diagnosis.
    await fixture.observerPool.query(
      "UPDATE occ.agents SET predecessor_replacement = NULL WHERE namespace_id = $1 AND id = $2",
      [fixture.namespace.id, owner.id],
    );
    const configuration = await fixture.controller.createConfiguration(fixture.actor.id, {
      namespaceId: fixture.namespace.id,
      kind: "agent",
      values: createHarnessConfiguration("codex", "gpt-4.1"),
    });
    await fixture.controller.updateAgent(fixture.actor.id, {
      namespaceId: fixture.namespace.id,
      agentId: owner.id,
      configurationId: configuration.id,
      gatewayManagedMode: false,
    });
    const third = await fixture.controller.deployAgent(
      fixture.actor.id,
      { development: true, namespaceId: fixture.namespace.id, agentId: owner.id },
      resolveApprovedHarness,
    );
    const adopted = await fixture.state.read((view) =>
      view.agents.findPredecessorReplacement(fixture.namespace.id, owner.id),
    );
    assert.notEqual(
      adopted?.phase,
      "pre-stop",
      "unknown legacy stop history must not reopen the serving boundary",
    );
    await fixture.observerPool.query(
      "UPDATE occ.controller_work SET available_at = clock_timestamp() + interval '1 hour' WHERE revision_id = $1",
      [third.id],
    );
    const before = driver.preparations(first);
    const maintenance = await enqueueMaintenance(fixture, owner, first);
    await fixture.start(compute);
    await fixture.work(maintenance, "succeeded");
    assert.equal(
      driver.preparations(first),
      before,
      "the absent legacy record is not proof that R1 still serves",
    );
    assert.deepEqual([...driver.running], [second.id]);
  },
);

revisionTest(
  "exclusive replacement stops each predecessor once across pending passes and maintenance",
  async (fixture) => {
    const owner = await fixture.agent("exclusive-sweep-once", { executionMode: "dedicated" });
    let pendingPasses = 4;
    const driver = countingExclusiveCompute(fixture, {
      ready: (revision) => revision.revision !== 2 || pendingPasses-- <= 0,
    });
    await fixture.start(driver.compute);
    const first = await fixture.revision(owner, 1);
    await fixture.work(first, "succeeded");
    const replacement = await fixture.revision(owner, 2);
    await fixture.work(replacement, "succeeded", 30_000);
    assert.ok(driver.preparations(replacement) >= 5, "the replacement must repeat pending passes");
    // Exactly one stop holds because the fixture lease (30 s) outlasts this pending
    // window; with a shorter lease the scheduled re-stop would add more.
    assert.equal(driver.count(first), 1, "pending passes must not repeat the predecessor stop");

    for (let index = 0; index < 2; index += 1) {
      await fixture.work(await enqueueMaintenance(fixture, owner, replacement), "succeeded");
    }
    assert.equal(driver.count(first), 1, "maintenance must not repeat the predecessor stop");

    const recovery = await fixture.revision(owner, 3);
    await fixture.work(recovery, "succeeded");
    assert.equal(driver.count(replacement), 1);
    assert.equal(driver.count(first), 1, "a recorded predecessor is skipped by later sweeps");
    assert.deepEqual([...driver.running], [recovery.id]);
  },
  { timeout: 60_000 },
);

// Finding 2040 (D28): an exclusive predecessor's stop goes through the Sandbox gateway (its
// Sandbox deletion detaches its credentials). While the gateway is down, the stop answers gRPC
// UNAVAILABLE, so the redeploy waits within the deadline instead of spending its attempt budget,
// with the candidate untouched and the predecessor still recorded active; the next pass repeats
// the stop. The outage holds until the test has seen more stops than the attempt budget (5).
revisionTest(
  "a Sandbox gateway outage during an exclusive predecessor's stop waits, then the redeploy activates",
  async (fixture) => {
    const owner = await fixture.agent("exclusive-gateway-outage", { executionMode: "dedicated" });
    const driver = countingExclusiveCompute(fixture);
    let held = false;
    let failedStops = 0;
    const events: WorkerEvent[] = [];
    await fixture.start(
      {
        ...driver.compute,
        async stopRevision(revision) {
          if (held) {
            failedStops += 1;
            throw new SandboxGatewayUnavailableError(
              "OpenShell GetSandbox failed with gRPC status 14.",
            );
          }
          return driver.compute.stopRevision(revision);
        },
      },
      { emit: (event) => events.push(event) },
    );
    const first = await fixture.revision(owner, 1);
    await fixture.work(first, "succeeded");
    held = true;
    const replacement = await fixture.revision(owner, 2);
    const waited = await waitFor(
      "more predecessor stops against the stopped gateway than the attempt budget",
      async () => {
        const { rows } = await fixture.observerPool.query<{
          state: ControllerWorkState;
          attempt_count: number;
        }>("SELECT state, attempt_count FROM occ.controller_work WHERE idempotency_key = $1", [
          replacement.idempotencyKey,
        ]);
        const work = required(rows[0], "persisted replacement work");
        assert.notEqual(work.state, "failed_permanent", "the outage spent the budget");
        return failedStops > 7 && work.state === "queued" ? work : undefined;
      },
      30_000,
    );
    assert.equal(waited.attempt_count, 0);
    assert.equal(driver.preparations(replacement), 0, "the candidate waits for the stop");
    assert.equal(
      required(await fixture.currentAgent(owner), "persisted Agent").activeRevisionId,
      first.id,
    );
    held = false;

    const succeeded = await fixture.work(replacement, "succeeded", 30_000);
    assert.equal(succeeded.attempt_count, 1);
    assert.equal(driver.count(first), 1);
    assert.deepEqual([...driver.running], [replacement.id]);
    assert.equal(
      required(await fixture.currentAgent(owner), "persisted Agent").activeRevisionId,
      replacement.id,
    );
    const outagePasses = events.filter(
      (event) =>
        event.event === "worker.completed" &&
        event.revisionId === replacement.id &&
        event.outcome !== "success",
    );
    assert.ok(outagePasses.length > 7, `saw ${outagePasses.length} outage passes`);
    assert.deepEqual(
      new Set(
        outagePasses.map(({ outcome, code, dependency, cause }) =>
          JSON.stringify({ outcome, code, dependency, cause }),
        ),
      ),
      new Set([
        JSON.stringify({
          outcome: "pending",
          code: "SANDBOX_GATEWAY_UNAVAILABLE",
          dependency: "sandbox_gateway",
          cause: "unavailable",
        }),
      ]),
    );
  },
  { timeout: 60_000 },
);

// Finding 990: exclusive replacement stops the active revision before its candidate's first
// pass. On Kubernetes the candidate then took over the Agent's Gateway, so when a later pass
// refused it because its actor lost `deploy`, its Pods kept answering chat with a deployment
// OCC had rejected while the recorded active revision had no workload. A refused candidate is
// stopped before its failure is published. A runtime that failed by itself (here a held model
// probe) keeps its Pods for diagnosis on its version's Logs tab. Either way the pointer still
// names the stopped predecessor: OCC never rolls back, and recovery is a new revision.
// "unsupported" is a refusal thrown by the pass itself rather than decided by its observation.
// A candidate that missed the convergence deadline or exhausted its retries failed by itself too.
const selfFailures = {
  held: "RUNTIME_MODEL_PROBE_FAILED",
  late: "CONVERGENCE_DEADLINE_EXCEEDED",
  retried: "DEPENDENCY_UNAVAILABLE",
};
for (const { failure, stopFailures = 0, convergenceTimeoutMs, maxAttempts } of [
  { failure: "revoked" },
  // A failed stop must not publish the refusal with the candidate still running: the work
  // waits, repeats the refusal and the stop, and the refusal keeps its code.
  { failure: "revoked", stopFailures: 1 },
  { failure: "unsupported", stopFailures: 1 },
  // A stop outage outlasts the attempt budget (here 2) and the convergence deadline: ending the
  // work then would leave the refused candidate serving with nothing left to stop it.
  { failure: "revoked", stopFailures: 3, convergenceTimeoutMs: 2_000, maxAttempts: 2 },
  { failure: "held" },
  { failure: "late", convergenceTimeoutMs: 2_000 },
  { failure: "retried", maxAttempts: 2 },
] satisfies {
  failure: "revoked" | "unsupported" | keyof typeof selfFailures;
  stopFailures?: number;
  convergenceTimeoutMs?: number;
  maxAttempts?: number;
}[]) {
  const refused = failure === "revoked" || failure === "unsupported";
  test(
    `a ${failure} exclusive candidate ${refused ? "is stopped" : "stays for diagnosis"} when its deployment fails${stopFailures === 0 ? "" : ` after ${stopFailures} failed stops`}`,
    { ...requiresPostgres, timeout: 60_000 },
    async (context) => {
      const fixture = await setup(context, maxAttempts === undefined ? {} : { maxAttempts });
      const events: WorkerEvent[] = [];
      const stop = failingStop({ limit: stopFailures });
      // The candidate's first pass starts its runtime but is not ready yet.
      const { owner, first, replacement, driver, admittedAt } = await startRefusedCandidate(
        fixture,
        `exclusive-failed-${failure}`,
        {
          refuse: failure,
          emit: (event) => events.push(event),
          stopRevision: stop.stopRevision,
          startOptions: convergenceTimeoutMs === undefined ? {} : { convergenceTimeoutMs },
        },
      );
      await fixture.work(replacement, "failed_permanent", 30_000);
      assert.equal(stop.failed.length, stopFailures);
      if (convergenceTimeoutMs !== undefined) {
        assert.ok(
          Date.now() - admittedAt > convergenceTimeoutMs,
          "the work outlasted the deadline",
        );
      }
      const result = await fixture.workResult(replacement);
      const code = refused ? refusals[failure] : selfFailures[failure];
      assert.equal(required(result.rows[0], "persisted work outcome").reason_code, code);
      // A thrown pass forgets the sweep record, so the retry repeats the idempotent stop. A
      // refusal whose stop failed retries only that stop, without sweeping again (finding 1034).
      const predecessorStops =
        failure === "retried" || (failure === "unsupported" && stopFailures === 0) ? 2 : 1;
      assert.equal(driver.count(first), predecessorStops, "replacement stopped the predecessor");
      if (refused) {
        assert.equal(driver.count(replacement), 1, "the refused candidate is stopped once");
        assert.deepEqual([...driver.running], [], "nothing serves the Agent");
        const waited = events.filter(
          ({ event, workId, refusal }) =>
            event === "worker.completed" &&
            workId === replacement.idempotencyKey &&
            refusal === code,
        );
        assert.deepEqual(
          waited.map(({ outcome, code }) => [outcome, code]),
          Array.from({ length: stopFailures }, () => ["pending", "REFUSED_CANDIDATE_STOP_PENDING"]),
        );
      } else {
        assert.equal(driver.count(replacement), 0, "the failed runtime stays for diagnosis");
        assert.deepEqual([...driver.running], [replacement.id]);
      }
      const active = await activeRevisionId(fixture, owner);
      assert.equal(active, first.id);
      if (failure === "unsupported") {
        // The refused stop counts as a sweep: the next deployment does not repeat it within the
        // lease (30 s here). Only this refusal leaves the Agent deployable; revoked keeps its deny.
        const recovery = await fixture.revision(owner, 3);
        await fixture.work(recovery, "succeeded");
        assert.equal(driver.count(replacement), 1, "the next sweep skips the stopped candidate");
      }
    },
  );
}

// Finding 1016: without exclusive replacement (Kubernetes declares it only for dedicated
// Harnesses; Docker and SSH not at all) a refused candidate was never stopped. On a first
// deployment it is the Agent's only runtime: on Kubernetes its embedded Gateway Pod kept its model
// key, secret environment and private state until a later deployment, stop or delete. It is now
// stopped before the refusal is published, waiting on a failed stop like an exclusive candidate.
// Beside an active revision a refused candidate is left alone: on Kubernetes the active revision
// keeps serving, and an embedded candidate may own the Agent's shared Gateway route, which its stop
// would delete. The next deployment retires it. (On Docker the candidate's preparation already
// replaced the Agent's gateway container; that redeploy shape is tracked separately.) A refusal
// decided before the work's first preparation leaves Compute untouched; see the Secret Driver and
// ServiceAccount issuance refusals in postgres-worker-agent-revision.test.mjs. "revoked" refuses on
// the second pass, before Compute, so only the first pass's recorded evidence shows the candidate
// was prepared; "unsupported" is refused by Compute itself on the first pass, before any evidence.
// Kubernetes declares exclusive replacement only for dedicated Harnesses.
const requiresStoppedPredecessors: NonNullable<ComputeDriver["requiresStoppedPredecessors"]> = (
  revision,
) => revision.harness.mode === "dedicated";

const sharedRefusals = {
  revoked: "AUTHORIZATION_DENIED",
  unsupported: "SANDBOX_HARNESS_UNSUPPORTED",
};
for (const { declares, shape, stopFailures = 0, refusal = "revoked" } of [
  { declares: true, shape: "first" },
  { declares: true, shape: "first", stopFailures: 1 },
  { declares: true, shape: "redeploy" },
  { declares: false, shape: "first" },
  { declares: false, shape: "first", refusal: "unsupported" },
  { declares: false, shape: "redeploy" },
] satisfies {
  declares: boolean;
  shape: "first" | "redeploy";
  stopFailures?: number;
  refusal?: keyof typeof sharedRefusals;
}[]) {
  const compute = declares ? "embedded Kubernetes-style" : "undeclared (Docker or SSH)";
  const code = sharedRefusals[refusal];
  test(
    `${refusal === "unsupported" ? "an" : "a"} ${refusal} ${shape === "first" ? "first deployment" : "redeploy"} on ${compute} Compute ${shape === "first" ? "is stopped" : "is not stopped"}${stopFailures === 0 ? "" : ` after ${stopFailures} failed stop`}`,
    { ...requiresPostgres, timeout: 60_000 },
    async (context) => {
      const fixture = await setup(context);
      const owner = await fixture.agent(`shared-${refusal}-${shape}-${declares}-${stopFailures}`);
      const candidateIdentity: { id?: string } = {};
      let candidatePasses = 0;
      let failedStops = 0;
      const running = new Set<string>();
      const stops = new Map<string, number>();
      const retires = new Map<string, number>();
      const counted = (counts: ReadonlyMap<string, number>, revision: AgentIdentity) =>
        counts.get(revision.id) ?? 0;
      const events: WorkerEvent[] = [];
      const effects: ("bind" | "prepare" | "stop")[] = [];
      await fixture.start(
        {
          ...fixture.compute,
          async bindAgent(binding) {
            effects.push("bind");
            await fixture.compute.bindAgent?.(binding);
          },
          ...(declares ? { requiresStoppedPredecessors } : {}),
          async prepareRevision(revision) {
            effects.push("prepare");
            running.add(revision.id);
            const observed = await fixture.compute.prepareRevision(revision);
            if (revision.id !== candidateIdentity.id) {
              return observed;
            }
            candidatePasses += 1;
            if (refusal === "unsupported") {
              // Compute started the runtime, then refused the revision in the same pass.
              throw new SandboxRevisionUnsupportedError("SANDBOX_HARNESS_UNSUPPORTED", "test");
            }
            if (candidatePasses === 1) {
              // The actor loses deploy authority after the candidate's runtime started; the
              // worker's recheck on the next pass refuses the deployment.
              await denyDeploy(fixture, owner);
            }
            return { ...observed, ready: false };
          },
          async stopRevision(revision) {
            effects.push("stop");
            if (revision.id === candidateIdentity.id && failedStops < stopFailures) {
              failedStops += 1;
              throw new Error("Kubernetes API temporarily unavailable");
            }
            stops.set(revision.id, counted(stops, revision) + 1);
            running.delete(revision.id);
          },
          async retireRevision(revision) {
            retires.set(revision.id, counted(retires, revision) + 1);
            running.delete(revision.id);
          },
        },
        { emit: (event) => events.push(event) },
      );
      let first: AdmittedRevision | undefined;
      if (shape === "redeploy") {
        first = await fixture.revision(owner, 1);
        await fixture.work(first, "succeeded");
      }
      const candidate = await fixture.revision(owner, shape === "first" ? 1 : 2);
      candidateIdentity.id = candidate.id;
      await assertWorkEnds(fixture, candidate, "failed_permanent", code);
      assert.equal(failedStops, stopFailures);
      const active = await activeRevisionId(fixture, owner);
      if (shape === "first") {
        assert.equal(active, null);
        assert.equal(counted(stops, candidate), 1, "the refused first deployment is stopped once");
        assert.deepEqual([...running], [], "nothing runs for the Agent");
        // Like Agent stop and retirement, each try binds the Agent first, even when this pass
        // refused before Compute and never bound it.
        assert.ok(
          effects.every((effect, index) => effect !== "stop" || effects[index - 1] === "bind"),
          effects.join(","),
        );
        // A failed stop publishes nothing: the work waits and keeps the refusal's code.
        const waited = events.filter(
          ({ event, workId, refusal }) =>
            event === "worker.completed" && workId === candidate.idempotencyKey && refusal === code,
        );
        assert.deepEqual(
          waited.map(({ outcome, code }) => [outcome, code]),
          Array.from({ length: stopFailures }, () => ["pending", "REFUSED_CANDIDATE_STOP_PENDING"]),
        );
      } else {
        assert.ok(first, "missing predecessor for the redeploy");
        assert.equal(active, first.id);
        assert.equal(counted(stops, candidate), 0, "the refused redeploy is not stopped");
        assert.equal(counted(stops, first) + counted(retires, first), 0, "the predecessor serves");
        assert.ok(running.has(first.id), "the predecessor still runs");
      }
    },
  );
}

test(
  "a predecessor that comes back after the sweep is stopped again",
  { ...requiresPostgres, timeout: 60_000 },
  async (context) => {
    for (const { leaseDurationMs, label, returns } of [
      // A late Compute effect makes the next pass fail, which forgets the record.
      { leaseDurationMs: 30_000, label: "failed-pass", returns: 1 },
      // A late effect keeps the candidate pending until one lease has elapsed.
      { leaseDurationMs: 1_000, label: "lease-restop", returns: 1 },
      // It comes back again after that re-stop; the next one follows two leases later.
      { leaseDurationMs: 1_000, label: "repeated-restop", returns: 2 },
    ]) {
      const fixture = await setup(context, { leaseDurationMs });
      const owner = await fixture.agent(`exclusive-resurrection-${label}`, {
        executionMode: "dedicated",
      });
      let resurrections = 0;
      const driver = countingExclusiveCompute(fixture, {
        async onPrepare(revision, overlap) {
          if (revision.revision !== 2) {
            return;
          }
          if (resurrections < returns && driver.count(first) > resurrections) {
            // Model a lost claim's late Compute write landing after each stop.
            resurrections += 1;
            driver.running.add(first.id);
          } else if (overlap.length > 0 && label === "failed-pass") {
            driver.running.delete(revision.id);
            throw new Error("predecessor still holds the exclusive resource");
          }
        },
      });
      await fixture.start(driver.compute);
      const first = await fixture.revision(owner, 1);
      await fixture.work(first, "succeeded");
      const replacement = await fixture.revision(owner, 2);
      await fixture.work(replacement, "succeeded", 30_000);
      assert.equal(resurrections, returns);
      assert.equal(
        driver.count(first),
        returns + 1,
        `${label}: the returned predecessor is stopped again`,
      );
      assert.deepEqual([...driver.running], [replacement.id]);
      const current = required(await fixture.currentAgent(owner), "persisted Agent");
      assert.equal(current.activeRevisionId, replacement.id);
      await fixture.stop();
    }
  },
);

// Finding 1041: an error in a waiting pass's first reads (its resources, or the stored refusal
// itself) was recorded as an ordinary retry. It spent an attempt, and its evidence hid the stored
// refusal, so the next pass prepared the candidate again; at the attempt limit the work failed
// DEPENDENCY_UNAVAILABLE with the candidate running and the refusal lost. The pass now reads the
// stored refusal again and retries its stop. If that read fails too, the claim is left to lease
// recovery, which keeps the refusal.
test(
  "a refused candidate's wait survives failures reading its stored refusal",
  { ...requiresPostgres, timeout: 120_000 },
  async (context) => {
    // Two attempts: on main the second failed read ended the work.
    const fixture = await setup(context, { maxAttempts: 2 });
    const events: WorkerEvent[] = [];
    let failedStops = 0;
    let stopping = false;
    let readFailures = 0;
    let injected = 0;
    const queue = fixture.PostgresWorkQueue.prototype;
    const findWorkAttempt = queue.findWorkAttempt;
    queue.findWorkAttempt = function (...args) {
      if (readFailures > 0 && new Error().stack?.includes("readRefusalWait")) {
        readFailures -= 1;
        injected += 1;
        return Promise.reject(new Error("canceling statement due to statement timeout"));
      }
      return findWorkAttempt.apply(this, args);
    };
    try {
      const { replacement, driver } = await startRefusedCandidate(fixture, "refused-wait-read", {
        refuse: "unsupported",
        emit: (event) => events.push(event),
        stopRevision: () => {
          if (stopping) {
            return undefined;
          }
          failedStops += 1;
          return Promise.reject(new Error("Pods did not terminate before the deadline"));
        },
      });
      await waitFor("two failed refused stops", async () => (failedStops >= 2 ? true : undefined));
      // The waits below make the candidate's queued stop retry due instead of waiting out its
      // doubling backoff; the worker still claims and runs every pass.
      // One failed read: the same pass reads the refusal again and retries the stop.
      let before = failedStops;
      readFailures = 1;
      await waitForWorkPass(
        "a failed read, then the stop retried",
        fixture,
        replacement,
        async () => (injected >= 1 && failedStops >= before + 1 ? true : undefined),
        30_000,
      );
      // Both reads fail: the pass leaves its claim, and lease recovery keeps the refusal.
      readFailures = 2;
      await waitForWorkPass(
        "two failed reads in one pass",
        fixture,
        replacement,
        async () => {
          const ended = await fixture.workResult(replacement);
          assert.equal(
            required(ended.rows[0], "persisted wait").reason_code,
            null,
            "the wait ended",
          );
          const left = events.some(
            ({ event, code, workId }) =>
              event === "worker.error" &&
              code === "WORKER_UNAVAILABLE" &&
              workId === replacement.idempotencyKey,
          );
          return injected >= 3 && left ? true : undefined;
        },
        30_000,
      );
      const claimed = await fixture.observerPool.query<{ claim_token: unknown }>(
        "SELECT claim_token FROM occ.controller_work WHERE idempotency_key = $1 AND state = 'claimed'",
        [replacement.idempotencyKey],
      );
      assert.equal(claimed.rowCount, 1, "the failed pass left its claim");
      before = failedStops;
      const { claim_token: claimToken } = required(claimed.rows[0], "persisted claim");
      assert.ok(typeof claimToken === "string" && claimToken.length > 0, "missing claim token");
      await fixture.expireClaim(replacement, claimToken);
      await waitForWorkPass(
        "the recovered wait retries the stop",
        fixture,
        replacement,
        async () => (failedStops >= before + 1 ? true : undefined),
        30_000,
      );
      stopping = true;
      await waitForWorkStateDue(fixture, replacement, "failed_permanent");
      const result = await fixture.workResult(replacement);
      assert.equal(
        required(result.rows[0], "persisted work outcome").reason_code,
        "SANDBOX_HARNESS_UNSUPPORTED",
      );
      assert.equal(driver.count(replacement), 1, "the refused candidate was stopped");
      assert.deepEqual([...driver.running], []);
      assert.equal(driver.preparations(replacement), 2, "no wait prepared the candidate again");
      await fixture.waitForAudit();
      const evidence = await fixture.observerPool.query<{
        code: string | null;
        refusal: string | null;
      }>(
        `SELECT details->>'reasonCode' AS code, details->>'refusal' AS refusal
           FROM occ.audit_events WHERE details->>'workId' = $1 ORDER BY occurred_at, id`,
        [replacement.idempotencyKey],
      );
      const codes = evidence.rows.map(({ code, refusal }) => `${code}:${refusal ?? ""}`);
      assert.ok(codes.includes("LEASE_EXPIRED:SANDBOX_HARNESS_UNSUPPORTED"), codes.join(" "));
      assert.ok(!codes.some((code) => code.startsWith("DEPENDENCY_UNAVAILABLE")), codes.join(" "));
    } finally {
      queue.findWorkAttempt = findWorkAttempt;
    }
  },
);

// Finding 1042: an authorization or backend refusal that lifted after the convergence deadline
// prepared its waiting candidate again, and the deadline then ended the work with that candidate
// running beside the stopped predecessor the active pointer still named. Past the deadline the
// lift now stops the candidate and publishes the deadline, waiting like a refusal if the stop
// fails.
test(
  "an authorization refusal lifted past the deadline stops its candidate",
  { ...requiresPostgres, timeout: 120_000 },
  async (context) => {
    const fixture = await setup(context);
    const events: WorkerEvent[] = [];
    let failedStops = 0;
    let lifted = false;
    let liftedAt = 0;
    let failedAfterLift = 0;
    let admitted = Infinity;
    let preparations: number | undefined;
    const started: { scenario?: Awaited<ReturnType<typeof startRefusedCandidate>> } = {};
    const scenario = await startRefusedCandidate(fixture, "refused-lifts-late", {
      refuse: "iam",
      emit: (event) => events.push(event),
      // On main the pass after the grant prepared it again, and it became ready too late.
      candidateReady: () => lifted && Date.now() - liftedAt > 1_500,
      stopRevision: () => {
        if (lifted && failedAfterLift >= 2) {
          return undefined;
        }
        failedStops += 1;
        if (lifted) {
          failedAfterLift += 1;
        } else if (failedStops >= 2 && Date.now() - admitted > 3_000) {
          // Granted during this pass's stop, after its denial: the next pass sees the grant.
          lifted = true;
          liftedAt = Date.now();
          const { scenario } = started;
          assert.ok(scenario, "missing deployment scenario at grant");
          preparations = scenario.driver.preparations(scenario.replacement);
        }
        return Promise.reject(new Error("Kubernetes API temporarily unavailable"));
      },
      startOptions: {
        convergenceTimeoutMs: 2_000,
        transformDrivers: proxiedIAM(async (iam, request) => {
          const decision = await iam.authorize(request);
          const { scenario } = started;
          const denied =
            !lifted &&
            request.action === "deploy" &&
            scenario !== undefined &&
            scenario.driver.preparations(scenario.replacement) > 0;
          return denied ? { ...decision, allowed: false } : decision;
        }),
      },
    });
    started.scenario = scenario;
    const { owner, first, replacement, driver } = scenario;
    admitted = Date.now();
    await waitFor("the grant past the deadline", async () => (lifted ? true : undefined), 30_000);
    // The passes after the grant retry the failed stop on its doubling backoff (about 4, 8 and
    // 16 s here). Make each queued retry due instead of waiting it out: the worker still claims
    // and runs every pass, and the deadline had already passed at the grant.
    await waitForWorkPass(
      "a wait on the deadline",
      fixture,
      replacement,
      async () =>
        refusedStopWaits(events, replacement).some(
          ({ refusal }) => refusal === "CONVERGENCE_DEADLINE_EXCEEDED",
        )
          ? true
          : undefined,
      30_000,
    );
    const waiting = await fixture.deploymentStatus(owner, replacement);
    const lastAttempt = waiting.progress?.lastAttempt;
    assert.ok(lastAttempt, "the refused stop still has a recorded attempt");
    assert.equal(lastAttempt.code, "REFUSED_CANDIDATE_STOP_PENDING");
    assert.equal(
      lastAttempt.message,
      "Deployment missed its convergence deadline; stopping the candidate before recording the failure. The controller will retry.",
    );
    await waitForWorkStateDue(fixture, replacement, "failed_permanent");
    const { rows } = await fixture.workResult(replacement);
    const result = required(rows[0], "persisted work outcome");
    assert.equal(result.reason_code, "CONVERGENCE_DEADLINE_EXCEEDED");
    assert.deepEqual(result.result_data, { timeoutMs: 2_000 });
    assert.equal(driver.preparations(replacement), preparations, "not prepared after the grant");
    assert.equal(failedAfterLift, 2);
    assert.equal(driver.count(replacement), 1, "the candidate was stopped");
    assert.ok(!driver.running.has(replacement.id));
    assert.ok(!driver.running.has(first.id), "the sweep had stopped the predecessor");
    const active = await activeRevisionId(fixture, owner);
    assert.equal(active, first.id);
    // The waits after the grant name the deadline they will publish.
    const waits = refusedStopWaits(events, replacement).map(({ refusal }) => refusal);
    const lateWaits = waits.slice(waits.indexOf("CONVERGENCE_DEADLINE_EXCEEDED"));
    assert.deepEqual(lateWaits, ["CONVERGENCE_DEADLINE_EXCEEDED", "CONVERGENCE_DEADLINE_EXCEEDED"]);
  },
);

// Finding 3066: shared Compute keeps one runtime per Agent (the embedded Kubernetes Gateway
// Deployment). A newer candidate takes it over, and the Kubernetes Driver then reports the older
// version not ready: it never rolls the Deployment back. The older version was superseded only
// once the newer one activated. When the newer one failed (a double Deploy whose second version
// fails its startup model check), the older one polled for the whole convergence deadline and
// failed CONVERGENCE_DEADLINE_EXCEEDED, though its runtime was gone.
// This Compute models that Gateway: a version writes it unless it carries a later version, and,
// as on Kubernetes, stopping a version deletes it only while that version holds it. `outcomes`
// sets a version's readiness once it holds the Gateway: "pending" (the default), "ready",
// "probe-failed" (a held model-probe failure), or "refused" (Compute refuses every pass after
// the first, which wrote the Gateway). A dedicated version also starts its own Harness
// (`harnesses`), which only its stop or retirement removes; `stops` counts stops per version.
// A promise in `gates` holds the next pass of the version with that number until it settles.
// `failingStops` maps a version ID to the number of its next stops that throw before acting.
function sharedGatewayCompute(fixture: Pick<ReplacementFixture, "compute">) {
  const gateway = new Map<string, number>();
  const passes = new Map<string, number>();
  const outcomes = new Map<string, "pending" | "ready" | "probe-failed" | "refused">();
  const removedBy: string[] = [];
  const harnesses = new Set<string>();
  const stops = new Map<string, number>();
  const gates = new Map<number, Promise<void>>();
  const failingStops = new Map<string, number>();
  const compute: ComputeDriver = {
    ...fixture.compute,
    requiresStoppedPredecessors,
    async prepareRevision(revision) {
      const gate = gates.get(revision.revision);
      if (gate !== undefined) {
        gates.delete(revision.revision);
        await gate;
      }
      const pass = (passes.get(revision.id) ?? 0) + 1;
      passes.set(revision.id, pass);
      const observed = await fixture.compute.prepareRevision(revision);
      const outcome = outcomes.get(revision.id) ?? "pending";
      if (outcome === "refused" && pass > 1) {
        throw new SandboxRevisionUnsupportedError("SANDBOX_HARNESS_UNSUPPORTED", "test");
      }
      if (revision.revision < (gateway.get(revision.agentId) ?? 0)) {
        return { ...observed, ready: false };
      }
      gateway.set(revision.agentId, revision.revision);
      if (revision.harness.mode === "dedicated") {
        harnesses.add(revision.id);
      }
      if (outcome === "ready") {
        return observed;
      }
      return {
        ...observed,
        ready: false,
        ...(outcome === "probe-failed"
          ? {
              runtimeFailure: {
                component: "gateway",
                check: "model-probe",
                checkedAt: "2026-10-31T20:09:54.000Z",
                code: "MODEL_PROBE_FAILED",
                cause: { kind: "PROBE_STATUS", detail: "rate_limit" },
              },
            }
          : {}),
      };
    },
    async stopRevision(revision) {
      const failing = failingStops.get(revision.id) ?? 0;
      if (failing > 0) {
        failingStops.set(revision.id, failing - 1);
        throw new Error("Kubernetes API temporarily unavailable");
      }
      await fixture.compute.stopRevision(revision);
      stops.set(revision.id, (stops.get(revision.id) ?? 0) + 1);
      harnesses.delete(revision.id);
      if (gateway.get(revision.agentId) === revision.revision) {
        gateway.delete(revision.agentId);
        removedBy.push(revision.id);
      }
    },
    async retireRevision(revision) {
      await fixture.compute.retireRevision(revision);
      harnesses.delete(revision.id);
    },
  };
  return {
    compute,
    gateway,
    outcomes,
    removedBy,
    harnesses,
    gates,
    failingStops,
    passes: (revision: AgentIdentity) => passes.get(revision.id) ?? 0,
    stops: (revision: AgentIdentity) => stops.get(revision.id) ?? 0,
  };
}

async function workState(
  fixture: Pick<ReplacementFixture, "observerPool">,
  work: Pick<WorkIdentity, "idempotencyKey">,
) {
  const { rows } = await fixture.observerPool.query<{ state: ControllerWorkState }>(
    "SELECT state FROM occ.controller_work WHERE idempotency_key = $1",
    [work.idempotencyKey],
  );
  return required(rows[0], "persisted work").state;
}

// An older version that holds the Agent's shared Gateway and is not ready yet.
async function pendingOlderVersion(
  fixture: ReplacementFixture,
  label: string,
  driver: ReturnType<typeof sharedGatewayCompute>,
  options: RevisionOptions = {},
) {
  const owner = await fixture.agent(label);
  const older = await fixture.revision(owner, 1, options);
  await waitFor("the older version's first preparation", async () =>
    driver.passes(older) > 0 ? true : undefined,
  );
  return { owner, older };
}

// Each case below runs with an older shared (embedded) version and with an older exclusive
// (dedicated) one, as when the Agent switched from dedicated to embedded execution between two
// deploys. The newer versions are always embedded. Kubernetes declares exclusive replacement only
// for dedicated Harnesses, so an exclusive older version is decided by the successor check: it
// first finishes its predecessor stops, then stops its own Harness, which the newer embedded
// version never stops (finding 3068).
const olderShapes = {
  shared: {},
  exclusive: { harness: { id: "openclaw", version: "1.0.0", mode: "dedicated" } },
} satisfies Record<"shared" | "exclusive", RevisionOptions>;

for (const [shape, options] of Object.entries(olderShapes)) {
  revisionTest(
    `an older ${shape} version overtaken by a newer version that fails is superseded at once`,
    async (fixture) => {
      const driver = sharedGatewayCompute(fixture);
      // The default 15-minute deadline: on main the older version stayed pending past this test.
      await fixture.start(driver.compute);
      const { owner, older } = await pendingOlderVersion(
        fixture,
        `${shape}-overtaken`,
        driver,
        options,
      );
      assert.equal(driver.harnesses.has(older.id), shape === "exclusive");
      const newer = await fixture.revision(owner, 2);
      driver.outcomes.set(newer.id, "probe-failed");
      await assertWorkEnds(fixture, newer, "failed_permanent", "RUNTIME_MODEL_PROBE_FAILED");
      const olderPasses = driver.passes(older);
      // Versions of one Agent serialize, so the older version's next pass follows the newer
      // version's failure. It ends superseded before Compute prepares it again.
      await assertWorkEnds(fixture, older, "succeeded", "REVISION_SUPERSEDED");
      assert.equal(driver.passes(older), olderPasses, "no preparation after the newer one failed");
      assert.equal(driver.gateway.get(owner.id), newer.revision, "the newer version keeps it");
      assert.deepEqual(driver.removedBy, [], "the newer version's Gateway stays for diagnosis");
      // Nothing routes to the exclusive version's Harness any more, and the embedded version
      // never stops it, so the superseded version stops it itself.
      assert.equal(driver.stops(older), shape === "exclusive" ? 1 : 0);
      assert.deepEqual([...driver.harnesses], []);
      const active = await activeRevisionId(fixture, owner);
      assert.equal(active, null);
      const superseded = await waitForAuditRows(
        fixture.waitForAudit,
        "superseded revision audit",
        async () => {
          const result = await fixture.observerPool.query<{ successor: string | null }>(
            `SELECT details->>'activeRevisionId' AS successor FROM occ.audit_events
             WHERE resource_id = $1 AND action = 'openclaw.agents.lifecycle.supersede'`,
            [older.id],
          );
          return result.rows.length > 0 ? result : undefined;
        },
      );
      assert.deepEqual(superseded.rows, [{ successor: newer.id }]);
      // The Versions list shows the older version superseded (neutral in the console), not a
      // deadline failure that points at logs it never had.
      const listed = await fixture.controller.listRevisions(
        fixture.actor.id,
        fixture.namespace.id,
        owner.id,
      );
      assert.deepEqual(
        listed.revisions.map(({ id, deploymentErrorCode }) => [id, deploymentErrorCode]),
        [
          [newer.id, "RUNTIME_MODEL_PROBE_FAILED"],
          [older.id, "REVISION_SUPERSEDED"],
        ],
      );
    },
  );

  revisionTest(
    `an older ${shape} version waits while the newer version is pending and ends superseded once it activates`,
    async (fixture) => {
      const driver = sharedGatewayCompute(fixture);
      await fixture.start(driver.compute);
      const { owner, older } = await pendingOlderVersion(
        fixture,
        `${shape}-newer-pending`,
        driver,
        options,
      );
      const newer = await fixture.revision(owner, 2);
      await waitFor("the newer version's preparation", async () =>
        driver.passes(newer) > 0 ? true : undefined,
      );
      // A pending newer version may still fail or activate: the older one keeps waiting.
      const waited = driver.passes(older);
      await waitFor("three older passes while the newer version is pending", async () =>
        driver.passes(older) >= waited + 3 ? true : undefined,
      );
      assert.notEqual(await workState(fixture, older), "succeeded");
      assert.notEqual(await workState(fixture, older), "failed_permanent");
      assert.equal(driver.stops(older), 0);
      // Once it activates, the active pointer supersedes the older version, as before, and the
      // activation retires it.
      driver.outcomes.set(newer.id, "ready");
      await fixture.work(newer, "succeeded");
      await assertWorkEnds(fixture, older, "succeeded", "REVISION_SUPERSEDED");
      const active = await activeRevisionId(fixture, owner);
      assert.equal(active, newer.id);
      assert.deepEqual([...driver.harnesses], []);
    },
  );

  // Only the newest version counts: a still newer one may have replaced or removed the runtime.
  // Here it is refused before Compute, so the held Gateway stays, yet the older version keeps
  // its main behavior and ends at its deadline.
  revisionTest(
    `an older ${shape} version is not superseded through a held version that is not the newest`,
    async (fixture) => {
      const driver = sharedGatewayCompute(fixture);
      const events: WorkerEvent[] = [];
      await fixture.start(driver.compute, {
        convergenceTimeoutMs: 6_000,
        emit: (event) => events.push(event),
      });
      const { owner, older } = await pendingOlderVersion(
        fixture,
        `${shape}-not-newest`,
        driver,
        options,
      );
      // Hold the second version's first pass until a third version is admitted.
      const gate = Promise.withResolvers<void>();
      driver.gates.set(2, gate.promise);
      let newer: AdmittedRevision;
      let newest: AdmittedRevision;
      try {
        newer = await fixture.revision(owner, 2);
        await waitFor("the second version's held pass", async () =>
          driver.gates.has(2) ? undefined : true,
        );
        const requester = `not-newest-requester-${randomUUID()}`;
        await fixture.copyActorGrants(requester, { withoutActions: ["deploy"] });
        newest = await fixture.revision(owner, 3, { actorId: requester });
        driver.outcomes.set(newer.id, "probe-failed");
      } finally {
        gate.resolve();
      }
      await assertWorkEnds(fixture, newer, "failed_permanent", "RUNTIME_MODEL_PROBE_FAILED");
      await assertWorkEnds(fixture, newest, "failed_permanent", "AUTHORIZATION_DENIED");
      assert.equal(driver.gateway.get(owner.id), newer.revision);
      // The older version was checked after the held failure, before its deadline...
      await waitFor("an older pass after the held failure", async () => {
        const failedAt = events.findIndex(
          ({ event, workId, outcome, code }) =>
            event === "worker.completed" &&
            workId === newer.idempotencyKey &&
            outcome === "permanent" &&
            code === "RUNTIME_MODEL_PROBE_FAILED",
        );
        return failedAt >= 0 &&
          events
            .slice(failedAt + 1)
            .some(
              ({ event, workId, outcome }) =>
                event === "worker.completed" &&
                workId === older.idempotencyKey &&
                outcome === "pending",
            )
          ? true
          : undefined;
      });
      // ...and still ends at it, with its Harness left as on main.
      await assertWorkEnds(fixture, older, "failed_permanent", "CONVERGENCE_DEADLINE_EXCEEDED");
      assert.equal(driver.stops(older), 0);
      assert.equal(driver.harnesses.has(older.id), shape === "exclusive");
    },
  );

  // The three controls below keep the older version's main behavior when the newer version
  // ended without leaving its runtime in place. Superseding the older version there would leave
  // its running Gateway with no active version (findings 990 and 1016), or the Agent with
  // nothing.
  revisionTest(
    `an older ${shape} version still activates after a newer version is refused before Compute`,
    async (fixture) => {
      const driver = sharedGatewayCompute(fixture);
      await fixture.start(driver.compute);
      const { owner, older } = await pendingOlderVersion(
        fixture,
        `${shape}-refused-early`,
        driver,
        options,
      );
      // The newer version's deployer lacks `deploy`, so the worker refuses it before Compute.
      // It never writes the Gateway, and with no preparation there is nothing to stop.
      const requester = `refused-early-requester-${randomUUID()}`;
      await fixture.copyActorGrants(requester, { withoutActions: ["deploy"] });
      const newer = await fixture.revision(owner, 2, { actorId: requester });
      await assertWorkEnds(fixture, newer, "failed_permanent", "AUTHORIZATION_DENIED");
      assert.equal(driver.passes(newer), 0, "the refused version never reached Compute");
      assert.equal(driver.gateway.get(owner.id), older.revision);
      // The older version still holds the Gateway and activates once it is ready.
      driver.outcomes.set(older.id, "ready");
      await fixture.work(older, "succeeded");
      const active = await activeRevisionId(fixture, owner);
      assert.equal(active, older.id);
      assert.equal(driver.stops(older), 0);
    },
  );

  revisionTest(
    `an older ${shape} version still activates after a newer first deployment is refused and stopped`,
    async (fixture) => {
      const driver = sharedGatewayCompute(fixture);
      await fixture.start(driver.compute);
      const { owner, older } = await pendingOlderVersion(
        fixture,
        `${shape}-refused-stopped`,
        driver,
        options,
      );
      // The newer version writes the Gateway on its first pass, then Compute refuses it. No
      // version is active, so the worker stops the refused candidate, which deletes the Gateway.
      const newer = await fixture.revision(owner, 2);
      driver.outcomes.set(newer.id, "refused");
      await assertWorkEnds(fixture, newer, "failed_permanent", "SANDBOX_HARNESS_UNSUPPORTED");
      assert.deepEqual(
        driver.removedBy,
        [newer.id],
        "the refused version's stop removed the Gateway",
      );
      // The older version writes the Gateway again and activates once it is ready.
      driver.outcomes.set(older.id, "ready");
      await fixture.work(older, "succeeded");
      const active = await activeRevisionId(fixture, owner);
      assert.equal(active, older.id);
      assert.equal(driver.gateway.get(owner.id), older.revision);
      assert.equal(driver.stops(older), 0);
    },
  );

  test(
    `an older ${shape} version still activates after a newer version with Git fails with a held code and is retired`,
    requiresPostgres,
    async (context) => {
      const repository = repositoryBoundary();
      const fixture = await setup(context, { repoDriver: repository.driver });
      const driver = sharedGatewayCompute(fixture);
      await fixture.start(driver.compute);
      const { owner, older } = await pendingOlderVersion(
        fixture,
        `${shape}-git-retired`,
        driver,
        options,
      );
      // The newer version has repository credentials. It writes the Gateway and fails its
      // startup model check, a held failure that the deployment itself keeps for diagnosis.
      // Because it has repository credentials, the same failure also queues its runtime
      // retirement, which stops it and, as on Kubernetes, deletes the Gateway it holds.
      const newer = await fixture.revision(owner, 2, {
        repositoryCredentials: repository.snapshot,
      });
      driver.outcomes.set(newer.id, "probe-failed");
      await assertWorkEnds(fixture, newer, "failed_permanent", "RUNTIME_MODEL_PROBE_FAILED");
      await waitFor("the newer version's retirement to remove the Gateway", async () =>
        driver.removedBy.includes(newer.id) ? true : undefined,
      );
      assert.deepEqual(driver.removedBy, [newer.id]);
      const retirement = await fixture.observerPool.query<Record<string, unknown>>(
        "SELECT state FROM occ.controller_work WHERE revision_id = $1 AND idempotency_key LIKE $2",
        [newer.id, `agent_revision:${newer.id}:repository_cleanup:retire:%`],
      );
      assert.equal(retirement.rowCount, 1, "the held failure queued the runtime retirement");
      // Superseding the older version here would leave the Agent with nothing running. Instead
      // it writes the Gateway again and activates once it is ready, as on main.
      driver.outcomes.set(older.id, "ready");
      await fixture.work(older, "succeeded");
      const active = await activeRevisionId(fixture, owner);
      assert.equal(active, older.id);
      assert.equal(driver.gateway.get(owner.id), older.revision);
      assert.equal(driver.stops(older), 0);
    },
  );
}

// The active version is left to its maintenance: superseding or stopping it would take down the
// recorded selection, and its own pass keeps failing and retrying as before.
revisionTest(
  "an active exclusive version keeps its maintenance when a newer embedded version fails with a held code",
  async (fixture) => {
    const driver = sharedGatewayCompute(fixture);
    await fixture.start(driver.compute, { convergenceTimeoutMs: 3_000 });
    const owner = await fixture.agent("exclusive-active-held");
    const active = await fixture.revision(owner, 1, olderShapes.exclusive);
    driver.outcomes.set(active.id, "ready");
    await fixture.work(active, "succeeded");
    const newer = await fixture.revision(owner, 2);
    driver.outcomes.set(newer.id, "probe-failed");
    await assertWorkEnds(fixture, newer, "failed_permanent", "RUNTIME_MODEL_PROBE_FAILED");
    const before = driver.passes(active);
    // The maintenance pass reaches Compute, which reports it not ready while the newer version
    // holds the Gateway, so it ends at its deadline without a stop.
    const maintenance = await enqueueMaintenance(fixture, owner, active);
    await assertWorkEnds(fixture, maintenance, "failed_permanent", "CONVERGENCE_DEADLINE_EXCEEDED");
    assert.ok(driver.passes(active) > before, "the maintenance pass prepared the active version");
    assert.equal(driver.stops(active), 0);
    assert.ok(driver.harnesses.has(active.id));
    assert.equal(await activeRevisionId(fixture, owner), active.id);
  },
);

/** A newer exclusive version whose deployer lacks `deploy`: the worker refuses it before Compute. */
async function refusedExclusiveVersion(
  fixture: ReplacementFixture,
  driver: ReturnType<typeof sharedGatewayCompute>,
  owner: Readonly<Agent>,
  number: number,
  shape: RevisionOptions = olderShapes.exclusive,
) {
  const requester = `refused-exclusive-requester-${randomUUID()}`;
  await fixture.copyActorGrants(requester, { withoutActions: ["deploy"] });
  const refused = await fixture.revision(owner, number, {
    ...shape,
    actorId: requester,
  });
  await assertWorkEnds(fixture, refused, "failed_permanent", "AUTHORIZATION_DENIED");
  assert.equal(driver.passes(refused), 0, "the refused version never reached its sweep");
  return refused;
}

// Finding 3075: a newer exclusive version stops an older one only if its own pass reaches its
// predecessor sweep. One refused before then still supersedes the older version, which on main
// kept its Harness and the Gateway it held, serving a version OCC never selected, until a later
// activation, Agent stop or delete. The superseded version now stops itself, once: a failed stop
// fails that pass and the next pass repeats it, and the next deployment's sweep within the lease
// does not stop it again. The selected version (the redeploy's first) is not stopped again.
for (const { shape, stopFailures = 0 } of [
  { shape: "first" },
  { shape: "redeploy" },
  { shape: "first", stopFailures: 1 },
] satisfies { shape: "first" | "redeploy"; stopFailures?: number }[]) {
  revisionTest(
    `an older exclusive ${shape === "first" ? "first deployment" : "redeploy"} superseded by a newer exclusive version refused before Compute stops its own runtime${stopFailures === 0 ? "" : " after a failed stop"}`,
    async (fixture) => {
      const driver = sharedGatewayCompute(fixture);
      const events: WorkerEvent[] = [];
      await fixture.start(driver.compute, { emit: (event) => events.push(event) });
      const owner = await fixture.agent(`exclusive-refused-successor-${shape}-${stopFailures}`);
      let serving: AdmittedRevision | undefined;
      if (shape === "redeploy") {
        serving = await fixture.revision(owner, 1, olderShapes.exclusive);
        driver.outcomes.set(serving.id, "ready");
        await fixture.work(serving, "succeeded");
      }
      // The older version swept the serving one, then wrote the Gateway and started its Harness;
      // it is not ready yet.
      const older = await fixture.revision(
        owner,
        serving === undefined ? 1 : 2,
        olderShapes.exclusive,
      );
      driver.failingStops.set(older.id, stopFailures);
      await waitFor("the older version's first preparation", async () =>
        driver.passes(older) > 0 ? true : undefined,
      );
      const newer = await refusedExclusiveVersion(fixture, driver, owner, older.revision + 1);
      const olderPasses = driver.passes(older);
      await assertWorkEnds(fixture, older, "succeeded", "REVISION_SUPERSEDED");
      assert.equal(driver.passes(older), olderPasses, "no preparation after the newer refusal");
      // Nothing else stops the superseded version: it stopped its Harness and the Gateway it held.
      assert.equal(driver.stops(older), 1);
      assert.deepEqual([...driver.harnesses], []);
      assert.equal(driver.gateway.has(owner.id), false);
      assert.deepEqual(
        driver.removedBy,
        serving === undefined ? [older.id] : [serving.id, older.id],
      );
      const codes = (await completedPasses(events, older)).map(({ code }) => code);
      assert.equal(codes.includes("DEPENDENCY_UNAVAILABLE"), stopFailures > 0, codes.join(", "));
      // The pointer still names the selected version, whose runtime the older version's sweep
      // stopped once: OCC never rolls back, and recovery is a new version.
      assert.equal(await activeRevisionId(fixture, owner), serving?.id ?? null);
      if (serving !== undefined) {
        assert.equal(driver.stops(serving), 1);
      }
      const recovery = await fixture.revision(owner, newer.revision + 1, olderShapes.exclusive);
      driver.outcomes.set(recovery.id, "ready");
      await fixture.work(recovery, "succeeded");
      assert.equal(driver.stops(older), 1, "the recovery's sweep skipped the stopped version");
      assert.deepEqual([...driver.harnesses], [recovery.id]);
      assert.equal(await activeRevisionId(fixture, owner), recovery.id);
    },
  );
}

// Finding 3080 (review nit): the superseded version closes its repository credential sessions
// before it stops its runtime, as a newer version's sweep does, so the stopped Harness is not
// left the only holder of a live session. Superseding a version with repository credentials also
// queues its runtime retirement (`repository_cleanup:retire:`), which runs its session cleanup
// again (nothing is left to close) and repeats the stop once the version has ended superseded. Whether that second stop ran before
// the superseded work was observed depended on timing (finding 3089), so the case waits for the
// retirement and tells the stops apart by the state of the version's own work at each stop.
test(
  "an older exclusive version with repository credentials superseded by a refused newer exclusive version closes its sessions before its own stop",
  requiresPostgres,
  async (context) => {
    const repository = repositoryBoundary();
    const fixture = await setup(context, { repoDriver: repository.driver });
    const driver = sharedGatewayCompute(fixture);
    // Kubernetes admits repository credentials for a dedicated Codex Harness, which declares
    // exclusive replacement, as well as for embedded OpenClaw.
    driver.compute.validateRepositoryCredentials = (harness, sandboxDriverId) => {
      assert.deepEqual([harness.id, harness.mode], ["codex", "dedicated"]);
      assert.equal(sandboxDriverId, undefined);
    };
    const closes = () => repository.calls.filter(({ operation }) => operation === "close").length;
    // Each stop records the closes made before it and the state of the version's own deployment
    // work: "claimed" while its own pass runs, "succeeded" once it ended superseded.
    const stopsAt = new Map<string, { closed: number; own: ControllerWorkState }[]>();
    const stop = driver.compute.stopRevision;
    driver.compute.stopRevision = async (revision) => {
      const closed = closes();
      const own = await workState(fixture, {
        idempotencyKey: `agent_revision:${revision.id}:reconcile`,
      });
      stopsAt.set(revision.id, [...(stopsAt.get(revision.id) ?? []), { closed, own }]);
      return stop(revision);
    };
    await fixture.start(driver.compute);
    const owner = await fixture.agent("exclusive-refused-successor-git", {
      executionMode: "dedicated",
    });
    const codex = {
      harness: { ...fixture.productionHarness, mode: "dedicated" },
    } satisfies RevisionOptions;
    const older = await fixture.revision(owner, 1, {
      ...codex,
      repositoryCredentials: repository.snapshot,
    });
    await waitFor("the older version's first preparation", async () =>
      driver.passes(older) > 0 ? true : undefined,
    );
    assert.ok(repository.calls.some(({ operation }) => operation === "open"));
    assert.equal(closes(), 0);
    await refusedExclusiveVersion(fixture, driver, owner, 2, codex);
    await assertWorkEnds(fixture, older, "succeeded", "REVISION_SUPERSEDED");
    await waitFor("the superseded version's runtime retirement", async () => {
      const retirement = await fixture.observerPool.query<{ state: ControllerWorkState }>(
        "SELECT state FROM occ.controller_work WHERE revision_id = $1 AND idempotency_key LIKE $2",
        [older.id, `agent_revision:${older.id}:repository_cleanup:retire:%`],
      );
      return retirement.rows[0]?.state === "succeeded" ? true : undefined;
    });
    // Its own pass stopped it after closing its one session; the retirement stopped it again
    // after the version ended superseded, with nothing left to close.
    assert.deepEqual(stopsAt.get(older.id), [
      { closed: 1, own: "claimed" },
      { closed: 1, own: "succeeded" },
    ]);
    assert.deepEqual([...driver.harnesses], []);
  },
);

// The selected version is never stopped by its own superseded pass. A newer exclusive admission
// supersedes its maintenance before Compute effects, even when that version is refused before its
// sweep, and the selected version keeps serving.
revisionTest(
  "an active exclusive version's maintenance superseded by a refused newer exclusive version keeps its runtime",
  async (fixture) => {
    const driver = sharedGatewayCompute(fixture);
    await fixture.start(driver.compute);
    const owner = await fixture.agent("exclusive-active-refused-successor");
    const active = await fixture.revision(owner, 1, olderShapes.exclusive);
    driver.outcomes.set(active.id, "ready");
    await fixture.work(active, "succeeded");
    await refusedExclusiveVersion(fixture, driver, owner, 2);
    const passes = driver.passes(active);
    const maintenance = await enqueueMaintenance(fixture, owner, active);
    await assertWorkEnds(fixture, maintenance, "succeeded", "REVISION_SUPERSEDED");
    assert.equal(driver.passes(active), passes, "maintenance did not prepare it");
    assert.equal(driver.stops(active), 0);
    assert.deepEqual([...driver.harnesses], [active.id]);
    assert.equal(driver.gateway.get(owner.id), active.revision);
    assert.equal(await activeRevisionId(fixture, owner), active.id);
  },
);

// An older shared (embedded) version superseded the same way is left alone beside an active
// version, as a refused shared candidate is: on Kubernetes it may hold the Agent's shared Gateway,
// which its stop would delete. The next deployment that activates retires it.
revisionTest(
  "an older shared version superseded by a refused newer exclusive version is not stopped beside an active version",
  async (fixture) => {
    const driver = sharedGatewayCompute(fixture);
    await fixture.start(driver.compute);
    const owner = await fixture.agent("shared-refused-successor");
    const active = await fixture.revision(owner, 1);
    driver.outcomes.set(active.id, "ready");
    await fixture.work(active, "succeeded");
    const older = await fixture.revision(owner, 2);
    await waitFor("the older version's first preparation", async () =>
      driver.passes(older) > 0 ? true : undefined,
    );
    await refusedExclusiveVersion(fixture, driver, owner, 3);
    await assertWorkEnds(fixture, older, "succeeded", "REVISION_SUPERSEDED");
    assert.equal(driver.stops(older), 0);
    assert.equal(driver.stops(active), 0);
    assert.equal(driver.gateway.get(owner.id), older.revision);
    assert.deepEqual(driver.removedBy, []);
    assert.equal(await activeRevisionId(fixture, owner), active.id);
  },
);

// Finding 3075 control: a newer exclusive version that reaches its sweep stops the older version
// itself. The older version's own pass then skips its stop, or stops first and spares the sweep,
// so the older version stops once. Its stop never touches the newer version's Gateway or Harness,
// while the newer version is pending or after it activates.
revisionTest(
  "an older exclusive version swept by a pending newer exclusive version stops once and leaves the newer runtime",
  async (fixture) => {
    const driver = sharedGatewayCompute(fixture);
    await fixture.start(driver.compute);
    const { owner, older } = await pendingOlderVersion(
      fixture,
      "exclusive-swept",
      driver,
      olderShapes.exclusive,
    );
    // Hold the older version's next pass until the newer version is admitted: the newer version's
    // first pass, due at once, then usually sweeps it before the older version's next pass.
    const gate = Promise.withResolvers<void>();
    driver.gates.set(older.revision, gate.promise);
    let newer: AdmittedRevision;
    try {
      await waitFor("the older version's held pass", async () =>
        driver.gates.has(older.revision) ? undefined : true,
      );
      newer = await fixture.revision(owner, 2, olderShapes.exclusive);
    } finally {
      gate.resolve();
    }
    await assertWorkEnds(fixture, older, "succeeded", "REVISION_SUPERSEDED");
    await waitFor("the newer version's preparation", async () =>
      driver.passes(newer) > 0 ? true : undefined,
    );
    assert.equal(driver.stops(older), 1);
    assert.deepEqual(driver.removedBy, [older.id]);
    assert.equal(driver.gateway.get(owner.id), newer.revision);
    assert.deepEqual([...driver.harnesses], [newer.id]);
    assert.notEqual(await workState(fixture, newer), "succeeded", "the newer version is pending");
    driver.outcomes.set(newer.id, "ready");
    await fixture.work(newer, "succeeded");
    assert.equal(driver.stops(older), 1);
    assert.deepEqual(driver.removedBy, [older.id]);
    assert.deepEqual([...driver.harnesses], [newer.id]);
    assert.equal(await activeRevisionId(fixture, owner), newer.id);
  },
);

revisionTest(
  "a stop during preparation prevents activation before a later deployment",
  async (fixture) => {
    const owner = await fixture.agent("restart-preparation-race", { executionMode: "dedicated" });
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const preparing = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const activated: string[] = [];
    const driver = countingExclusiveCompute(fixture, {
      onPrepare: async (revision) => {
        if (revision.revision === 1) {
          entered();
          await blocked;
        }
      },
    });
    const compute: ComputeDriver = {
      ...driver.compute,
      id: "restart-preparation-race",
      async activateRevision(revision, context) {
        activated.push(revision.id);
        await driver.compute.activateRevision?.(revision, context);
      },
    };
    fixture.controller.registerDriver(compute);
    fixture.controller.selectDriver("compute", compute.id);
    const configuration = await fixture.controller.createConfiguration(fixture.actor.id, {
      namespaceId: fixture.namespace.id,
      kind: "agent",
      values: createHarnessConfiguration("codex", "gpt-4.1"),
    });
    await fixture.controller.updateAgent(fixture.actor.id, {
      namespaceId: fixture.namespace.id,
      agentId: owner.id,
      configurationId: configuration.id,
      gatewayManagedMode: false,
    });
    const deploy = () =>
      fixture.controller.deployAgent(
        fixture.actor.id,
        { development: true, namespaceId: fixture.namespace.id, agentId: owner.id },
        resolveApprovedHarness,
      );
    const first = await deploy();
    await fixture.start(compute);
    try {
      await preparing;
      // Stop while Compute is preparing. Desired stopped state must prevent activation.
      // A later deployment starts a new workload; Stop no longer fences that startup.
      await fixture.controller.stopAgent(fixture.actor.id, fixture.namespace.id, owner.id);
      release();
      await fixture.work(
        { id: first.id, idempotencyKey: `agent_revision:${first.id}:reconcile` },
        "succeeded",
      );
      assert.equal(activated.includes(first.id), false);
      assert.equal((await fixture.currentAgent(owner))?.desiredRuntimeState, "stopped");
      const successor = await deploy();
      await fixture.work(
        { id: successor.id, idempotencyKey: `agent_revision:${successor.id}:reconcile` },
        "succeeded",
      );
      assert.equal(activated.includes(first.id), false);
      assert.equal((await fixture.currentAgent(owner))?.activeRevisionId, successor.id);
    } finally {
      release();
    }
  },
);

// The transport pauses activation. The real controller and PostgreSQL Worker
// own authorization, publication, claim recovery, and exact revision cleanup.
for (const phase of [
  "deferred before stop",
  "published",
  "activation retry",
  "failed before publication",
  "maintenance after Stop",
  "registration removed before startup",
  "unpublished candidate superseded",
  "lease lost before stop",
  "detach lease lost before stop",
  "retargeted replacement lease lost",
  "retargeted detach lease lost",
  "lost activation recovery",
  "failed recovery completion",
  "lost detach recovery",
  "Stop before publication",
  "delete before publication",
  "superseded before preflight failure",
] as const) {
  test(`Platform replacement and cleanup: ${phase}`, requiresPostgres, async (t) => {
    const pendingTeardown =
      phase === "Stop before publication" || phase === "delete before publication";
    const failedCompletion = phase === "failed recovery completion";
    const lostActivation =
      failedCompletion || phase === "lost activation recovery" || phase === "lost detach recovery";
    const metrics = lostActivation
      ? createOccMetrics("worker", () =>
          new PostgresMetricsSnapshot(fixture.observerPool).collect(),
        )
      : undefined;
    const fixture = await setup(t, {
      maxAttempts: lostActivation ? 1 : 2,
      ...(metrics && { metrics }),
    });
    const owner = await fixture.agent("platform-detach", { executionMode: "dedicated" });
    const { controller, namespace, actor } = fixture;
    const target = { namespaceId: namespace.id, agentId: owner.id };
    if (phase === "activation retry") {
      // Give the fixture's IAM Principal a guarded human account. Disabling
      // it leaves all bindings intact, so a deploy-only check would pass.
      await fixture.observerPool.query(
        `INSERT INTO occ."user" (id,name,email,created_at,updated_at)
         VALUES ($1,'Deployer',$2,clock_timestamp(),clock_timestamp())`,
        [actor.subject, `deployer-${randomUUID()}@example.test`],
      );
      await fixture.observerPool.query(
        `INSERT INTO occ.human_authentication_accounts(user_id,installation_id,principal_id)
         SELECT $1,id,$2 FROM occ.installation`,
        [actor.subject, actor.id],
      );
    }
    const directory = mkdtempSync(join(tmpdir(), "platform-detach-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const manifestPath = join(directory, "reports.yaml");
    writeFileSync(
      manifestPath,
      "version: 1\ngateway:\n  env:\n    - {name: REPORT_REGION, value: east}\n",
      { mode: 0o600 },
    );
    const registration = new KubernetesManifestPlatformDriver({ id: "reports", manifestPath });
    const replacement = new KubernetesManifestPlatformDriver({ id: "reports-next", manifestPath });
    controller.installPlatformDrivers([registration, replacement]);
    const driver = countingExclusiveCompute(fixture, {
      ready: (revision) =>
        !pendingTeardown &&
        (phase !== "unpublished candidate superseded" || revision.revision !== 2),
      onPrepare(revision) {
        if (phase === "failed before publication" && revision.revision === 2) {
          throw new SandboxRevisionUnsupportedError("SANDBOX_HARNESS_UNSUPPORTED", "test");
        }
      },
    });
    let reachedPublication = false;
    const recovery = new fixture.PostgresWorkQueue(fixture.observerPool, {
      maxAttempts: 1,
      random: () => 0,
    });
    const compute: ComputeDriver = {
      ...driver.compute,
      id: "platform-replacement",
      validatePlatform() {},
      async admitPlatform(_namespaceId, inputs) {
        return inputs.map((input) => ({
          ...input,
          digest: digest(input.manifest),
          configMaps: [],
        }));
      },
      async activateRevision(revision, context) {
        if (lostActivation && revision.revision === 2) {
          if (failedCompletion && reachedPublication) {
            await driver.compute.activateRevision?.(revision, context);
            return;
          }
          reachedPublication = true;
          // Expire the real deployment claim after publication, before activation.
          // Repeat on the one extra attempt granted to a published deployment.
          assert.equal(await activeRevisionId(fixture, owner), revision.id);
          await expireWorkLease(fixture.observerPool, {
            key: `agent_revision:${revision.id}:reconcile`,
            state: "claimed",
          });
          await recovery.recoverStale();
          return;
        }
        if (revision.revision === 2 && !reachedPublication) {
          assert.equal(await activeRevisionId(fixture, owner), revision.id);
          reachedPublication = true;
          if (phase === "activation retry") {
            const disabled = await fixture.observerPool.query(
              "UPDATE occ.human_authentication_accounts SET disabled=true WHERE principal_id=$1",
              [actor.id],
            );
            assert.equal(disabled.rowCount, 1);
            throw new ActivationPendingError(
              "WORKSPACE_NODE_BINDING_PENDING",
              "Waiting for the workspace node.",
            );
          }
          await denyDeploy(fixture, owner);
          await context?.authorizePlatform?.();
        }
        await driver.compute.activateRevision?.(revision, context);
      },
    };
    controller.registerDriver(compute);
    controller.selectDriver("compute", compute.id);
    const configuration = await controller.createConfiguration(actor.id, {
      namespaceId: namespace.id,
      kind: "agent",
      values: createHarnessConfiguration("codex", "gpt-4.1"),
    });
    const deploy = async (platformDrivers: string[]) => {
      await controller.updateAgent(actor.id, {
        ...target,
        configurationId: configuration.id,
        platformDrivers,
      });
      const revision = await controller.deployAgent(
        actor.id,
        { ...target, development: true },
        resolveApprovedHarness,
      );
      return { id: revision.id, idempotencyKey: `agent_revision:${revision.id}:reconcile` };
    };
    const start = (platformDrivers = [registration, replacement]) =>
      fixture.start(compute, {
        transformDrivers: (drivers) => ({ ...drivers, platformDrivers }),
      });
    const first = await deploy([registration.id]);
    const checkCleanup = async (
      revision = first,
      id = registration.id,
      expectedActor = actor.id,
    ) => {
      const events = await waitForAuditRows(
        fixture.waitForAudit,
        "confirmed Platform stop",
        async () => {
          const { rows } = await fixture.observerPool.query(
            `SELECT actor_id,namespace_id,resource_kind,outcome,details->'platformDrivers' AS drivers
           FROM occ.audit_events WHERE resource_id=$1 AND action='openclaw.agents.platform.cleanup'`,
            [revision.id],
          );
          return rows.length ? rows : undefined;
        },
      );
      assert.deepEqual(events, [
        {
          actor_id: expectedActor,
          namespace_id: namespace.id,
          resource_kind: "agent_revision",
          outcome: "success",
          drivers: [id],
        },
      ]);
    };
    await start();
    if (pendingTeardown) {
      await waitFor("first Gateway waiting for readiness", async () =>
        driver.running.has(first.id) ? true : undefined,
      );
      await fixture.stop();
      assert.equal(await activeRevisionId(fixture, owner), null);
      // A newer, unstarted admission cannot hide the unready workload.
      // A different operator owns teardown even when the deployment runs later.
      const newer = await deploy([]);
      await deferWork(fixture.observerPool, newer.idempotencyKey);
      const operator = `operator-${randomUUID()}`;
      await fixture.copyActorGrants(operator, { withoutActions: ["deploy"] });
      await deferWork(fixture.observerPool, first.idempotencyKey);
      if (phase === "delete before publication") {
        await controller.deleteAgent(operator, namespace.id, owner.id);
        await start();
        await waitFor("unpublished Agent deletion", async () =>
          (await fixture.currentAgent(owner)) === undefined ? true : undefined,
        );
        assert.equal(driver.running.has(first.id), false);
        await checkCleanup(first, registration.id, operator);
        return;
      }
      await controller.stopAgent(operator, namespace.id, owner.id);
      await start();
      await waitFor(
        "operator stopped candidate",
        async () => !driver.running.has(first.id) || undefined,
      );
      await waitForWorkStateDue(fixture, first, "succeeded");
      await fixture.work(await fixture.requestStop(owner), "succeeded");
      await checkCleanup(first, registration.id, operator);
      return;
    }
    await fixture.work(first, "succeeded");
    await fixture.stop();
    const retargeted =
      phase === "retargeted replacement lease lost" || phase === "retargeted detach lease lost";
    if (
      retargeted ||
      phase === "lease lost before stop" ||
      phase === "detach lease lost before stop"
    ) {
      // Admission can retarget the serving revision's handoff while the Worker
      // is offline. Expire the middle claim before the last candidate runs.
      const detach =
        phase === "detach lease lost before stop" || phase === "retargeted detach lease lost";
      const candidate = await deploy(detach ? [] : [replacement.id]);
      const latest = retargeted ? await deploy([replacement.id]) : undefined;
      if (latest) {
        await deferWork(fixture.observerPool, latest.idempotencyKey);
      }
      const claim = required(await recovery.claim(), "unpublished replacement");
      assert.equal(claim.idempotencyKey, candidate.idempotencyKey);
      await fixture.expireClaim(claim, claim.claimToken);
      assert.equal((await recovery.recoverStale()).failedPermanent, 1);
      const before = driver.preparations(first);
      await start([registration]);
      if (!detach) {
        await checkCleanup(candidate, replacement.id);
      }
      if (latest) {
        // A missing registration rejects the newest deployment before stop.
        await waitForWorkStateDue(fixture, latest, "failed_permanent");
      }
      const repair = await enqueueMaintenance(fixture, owner, first);
      await fixture.work(repair, "succeeded");
      assert.ok(driver.preparations(first) > before);
      assert.equal(driver.count(first), 0);
      assert.equal(await activeRevisionId(fixture, owner), first.id);
      return;
    }
    if (lostActivation) {
      const detach = phase === "lost detach recovery";
      const candidate = await deploy(detach ? [] : [replacement.id]);
      if (failedCompletion) {
        // Interrupt the completion write only for this deployment. The real
        // transaction rolls back and the Worker exhausts the recovery attempt.
        const queue = fixture.PostgresWorkQueue.prototype;
        const complete = queue.complete;
        t.after(() => {
          queue.complete = complete;
        });
        queue.complete = function (claim, result) {
          if (
            claim.idempotencyKey === candidate.idempotencyKey &&
            result?.code === "REVISION_ALREADY_ACTIVE"
          ) {
            return Promise.reject(new Error("Completion write unavailable."));
          }
          return complete.call(this, claim, result);
        };
      }
      await start();
      const failure = failedCompletion ? "DEPENDENCY_UNAVAILABLE" : "LEASE_EXPIRED";
      await assertWorkEnds(fixture, candidate, "failed_permanent", failure, { due: true });
      const progress = await fixture.observerPool.query(
        "SELECT reason_code FROM occ.controller_work_progress WHERE work_id=$1 ORDER BY occurred_at",
        [candidate.idempotencyKey],
      );
      assert.deepEqual(
        progress.rows.slice(-2).map((r) => r.reason_code),
        ["ACTIVE_REVISION_RECOVERY", failure],
      );
      await waitFor("failed published candidate to drain", async () =>
        (await activeRevisionId(fixture, owner)) === null ? true : undefined,
      );
      assert.equal(driver.running.has(candidate.id), false);
      assert.equal((await fixture.currentAgent(owner))?.desiredRuntimeState, "stopped");
      await checkCleanup();
      if (!detach) {
        await checkCleanup(candidate, replacement.id);
      }
      // The deployment failed, but the subsequent release completed.
      await fixture.stop();
      assert.match(
        await required(metrics, "recovery metrics").exposition(),
        /occ_reconciliation_attempts_total\{[^\n]*work_kind="agent_credential_withdrawal"[^\n]*outcome="success"[^\n]*\} 1(?:\n|$)/,
      );
      return;
    }
    if (phase === "superseded before preflight failure") {
      // Both requests arrived offline. B observes C before C gets a turn.
      // C cannot launch without its registration, so A must remain repairable.
      const middle = await deploy([registration.id]);
      const latest = await deploy([replacement.id]);
      await deferWork(fixture.observerPool, latest.idempotencyKey);
      await start([registration]);
      await assertWorkEnds(fixture, middle, "succeeded", "REVISION_SUPERSEDED");
      assert.equal(driver.count(middle), 1);
      await waitForWorkStateDue(fixture, latest, "failed_permanent");
      const before = driver.preparations(first);
      await fixture.work(await enqueueMaintenance(fixture, owner, first), "succeeded");
      assert.ok(driver.preparations(first) > before);
      assert.equal(driver.count(first), 0);
      assert.equal(await activeRevisionId(fixture, owner), first.id);
      return;
    }
    if (phase === "registration removed before startup") {
      // Only the Worker loses the new registration. Admission succeeded and
      // the old registration still supports repair after retries run out.
      const candidate = await deploy([replacement.id]);
      await start([registration]);
      await waitForWorkStateDue(fixture, candidate, "failed_permanent");
      assert.equal(driver.preparations(candidate), 0);
      const before = driver.preparations(first);
      const repair = await enqueueMaintenance(fixture, owner, first);
      await fixture.work(repair, "succeeded");
      assert.ok(driver.preparations(first) > before);
      assert.equal(driver.count(first), 0);
      assert.equal(await activeRevisionId(fixture, owner), first.id);
      return;
    }
    if (phase === "unpublished candidate superseded") {
      const candidate = await deploy([replacement.id]);
      await start();
      await waitFor("candidate waiting for readiness", async () =>
        driver.running.has(candidate.id) ? true : undefined,
      );
      await fixture.stop();
      const successor = await deploy([]);
      // Let the candidate observe the new admission before the successor's
      // sweep, so the superseded claim owns its own confirmed stop.
      await deferWork(fixture.observerPool, successor.idempotencyKey);
      await start();
      await assertWorkEnds(fixture, candidate, "succeeded", "REVISION_SUPERSEDED");
      assert.equal(driver.running.has(candidate.id), false);
      await checkCleanup(candidate, replacement.id);
      await waitForWorkStateDue(fixture, successor, "succeeded");
      assert.equal(await activeRevisionId(fixture, owner), successor.id);
      await checkCleanup(candidate, replacement.id);
      await checkCleanup();
      return;
    }
    if (phase === "maintenance after Stop") {
      // Losing deploy authority does not revoke operate. A queued maintenance
      // tick must not turn the completed Stop into another withdrawal.
      await denyDeploy(fixture, owner);
      await controller.stopAgent(actor.id, namespace.id, owner.id);
      await start();
      await waitFor("authorized Stop", async () =>
        (await activeRevisionId(fixture, owner)) === null ? true : undefined,
      );
      const tick = await enqueueMaintenance(fixture, owner, first);
      await fixture.work(tick, "succeeded");
      assert.equal(
        (await fixture.workResult(tick)).rows[0]?.reason_code,
        "REVISION_MAINTENANCE_SUPERSEDED",
      );
      assert.equal(
        (
          await fixture.observerPool.query(
            "SELECT 1 FROM occ.controller_work WHERE revision_id=$1 AND agent_target='credentials_withdrawn'",
            [first.id],
          )
        ).rows.length,
        0,
      );
      await checkCleanup();
      return;
    }
    const detach = await deploy([]);
    if (phase === "deferred before stop") {
      // The original claim lost its first-attempt marker during an outage.
      const queue = new fixture.PostgresWorkQueue(fixture.observerPool);
      const claim = required(await queue.claim(), "first detach claim");
      assert.equal(claim.idempotencyKey, detach.idempotencyKey);
      await queue.defer(claim, { code: "PLATFORM_AUTHORITY_PENDING" }, { delayMs: 1 });
      await denyDeploy(fixture, owner);
    }
    await start();
    await fixture.work(detach, "failed_permanent");
    if (phase === "failed before publication") {
      // A failed replacement leaves the original pointer in place. The stop
      // must already be audited, even if a new Worker repeats that stop.
      assert.equal(reachedPublication, false);
      assert.equal(await activeRevisionId(fixture, owner), first.id);
      assert.ok(driver.count(first) > 0);
      // The pointer still names the predecessor, but the handoff already
      // reached stopping. Failed deployment must not resurrect it.
      const repairs = driver.preparations(first);
      const tick = await enqueueMaintenance(fixture, owner, first);
      const pass = await waitFor("maintenance after confirmed stop", () =>
        fixture.state.read((view) => view.operations.findWorkAttempt(tick.idempotencyKey)),
      );
      assert.equal(pass.code, "SUCCESSOR_EXECUTION_ADMISSION_UNAVAILABLE");
      assert.equal(driver.preparations(first), repairs);
      await checkCleanup();
      await fixture.stop();
      const next = await deploy([]);
      await start();
      await fixture.work(next, "succeeded");
      assert.equal(await activeRevisionId(fixture, owner), next.id);
      await checkCleanup();
      return;
    }
    assert.equal(
      (await fixture.workResult(detach)).rows[0]?.reason_code,
      phase === "activation retry" ? "ACTOR_REVOKED" : "AUTHORIZATION_DENIED",
    );
    if (phase === "deferred before stop") {
      const before = driver.preparations(first);
      await fixture.work(await enqueueMaintenance(fixture, owner, first), "succeeded");
      assert.ok(driver.preparations(first) > before);
      assert.equal(await activeRevisionId(fixture, owner), first.id);
      assert.equal(driver.count(first), 0);
    } else {
      assert.ok(reachedPublication);
      await waitFor("denied published detach to drain", async () =>
        (await activeRevisionId(fixture, owner)) === null ? true : undefined,
      );
      assert.equal(driver.running.has(detach.id), false);
      assert.equal((await fixture.currentAgent(owner))?.desiredRuntimeState, "stopped");
    }
  });
}
