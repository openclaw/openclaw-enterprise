import assert from "node:assert/strict";
import test, { after, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { ComputeDriver, IAMDriver } from "../../packages/contracts/src/index.ts";
import {
  PersistedStateInvalidError,
  PostgresPlatformState,
  TransientDependencyError,
  type PlatformReadView,
} from "../../packages/occ/src/index.ts";
import {
  ComputeStopYieldedError,
  computeStopShouldYield,
} from "../../apps/controller/src/drivers/compute/operation-context.ts";
import { requiresPostgres } from "../helpers/postgres-database.mjs";
import { waitFor } from "../helpers/wait-for.ts";
import { createWorkerRevisionFixtures } from "../helpers/postgres-worker-revision-fixture.mjs";
import {
  completedPasses,
  expireWorkLease,
  waitForWorkPass,
  waitForWorkStateDue,
} from "../helpers/postgres-worker-revision-support.mjs";
import {
  assertWorkEnds,
  denyDeploy,
  failingStop,
  proxiedIAM,
  refusals,
  refusedStopWaits,
  startRefusedCandidate,
  waitForRefusedStopWaits,
  type RevisionFixture,
  type WorkerEvent,
} from "../helpers/postgres-worker-refused-candidate.ts";

// A stored refusal's wait on its candidate's stop: it retries only the stop, is published while a
// yielding stop competes with due work, survives failures before the stop past the deadline,
// deploys or keeps its refusal when the refusal lifts, finishes the stop when superseded, and keeps
// waiting across lost claims and graceful restarts. The stop's own status and backoff, and its
// yields to other Work, are in the -refused-stop sibling, so waits here on the stop's retries
// make each retry due instead of waiting out that backoff. The lane runs the revision files at
// once. These files name the -replacement, -refused-stop and -refused-wait siblings only by
// suffix: CI Impact sends a test-only change to full CI when another file names that test.

const { setup, cleanup, revisionTest } = createWorkerRevisionFixtures(import.meta.url);
after(cleanup);

type Revision = Parameters<ComputeDriver["stopRevision"]>[0];

// For assertWorkEnds: make the work's queued retries due while waiting for it to end.
const due = { due: true };

// Finding 1034: a refusal decided inside Compute's preparation (here an unsupported Sandbox) was
// reached again by re-running the whole pass, so every wait on its stop swept the predecessors
// and re-prepared the refused candidate (on Kubernetes its route, Service, credentials and Gateway
// Deployment). The stored refusal now retries only its stop. A refusal decided before Compute
// (revoked) never prepared it again. Finding 2199: a revision admitted with an unqualified Git
// sender (unqualified) fails at once, not at the convergence deadline; finding 2204: so does a
// Git plan with no delivery profile (undeliverable).
for (const refuse of ["revoked", "unsupported", "unqualified", "undeliverable"] as const) {
  revisionTest(
    `a ${refuse} candidate's stored refusal retries only its stop`,
    async (fixture: RevisionFixture) => {
      const stop = failingStop({ limit: 3 });
      const { first, replacement, driver } = await startRefusedCandidate(
        fixture,
        `refused-only-stop-${refuse}`,
        { refuse, stopRevision: stop.stopRevision },
      );
      await assertWorkEnds(fixture, replacement, "failed_permanent", refusals[refuse], due);
      assert.equal(stop.failed.length, 3);
      assert.equal(driver.count(replacement), 1, "the refused candidate was stopped");
      assert.deepEqual([...driver.running], []);
      // The first pass started the runtime; any other refusal was decided by the second.
      assert.equal(driver.preparations(replacement), refuse === "revoked" ? 1 : 2);
      assert.equal(driver.count(first), 1, "the waits did not sweep the predecessor again");
    },
    { timeout: 60_000 },
  );
}

// Finding 1034: a Kubernetes stop waits for the candidate's Pods to terminate and yields when
// other Work is due. Re-preparing the candidate on every wait recreated its Pods, so under a busy
// queue the stop yielded on every pass, never finished, and the refusal was never published. Here
// the candidate's Pods terminate 3 s after its latest preparation, and another Agent's deployment
// that never becomes ready keeps the queue busy.
revisionTest(
  "a refusal decided inside Compute is published while a yielding stop competes with due work",
  async (fixture: RevisionFixture) => {
    const stats = { starts: 0, yields: 0 };
    let preparedAt = 0;
    let seenPreparations = 0;
    let otherId: string | undefined = undefined;
    const { replacement, driver } = await startRefusedCandidate(fixture, "refused-busy-yield", {
      refuse: "unsupported",
      ready: (revision) => revision.id !== otherId,
      stopRevision: (revision) =>
        (async () => {
          stats.starts += 1;
          let checked: number | undefined;
          for (;;) {
            const preparations = driver.preparations(revision);
            if (preparations !== seenPreparations) {
              // Compute recreated the candidate's Pods since the last stop.
              seenPreparations = preparations;
              preparedAt = Date.now();
            }
            if (Date.now() - preparedAt >= 3_000) {
              return driver.compute.stopRevision(revision);
            }
            if (checked === undefined || Date.now() - checked >= 1_000) {
              checked = Date.now();
              if (await computeStopShouldYield()) {
                stats.yields += 1;
                throw new ComputeStopYieldedError("The workload Pods are still terminating.");
              }
            }
            await delay(100);
          }
        })(),
    });
    const other = await fixture.agent("refused-busy-yield-other", { executionMode: "dedicated" });
    otherId = (await fixture.revision(other, 1)).id;
    await assertWorkEnds(fixture, replacement, "failed_permanent", "SANDBOX_HARNESS_UNSUPPORTED");
    assert.ok(!driver.running.has(replacement.id), "the refused candidate was stopped");
    assert.equal(driver.preparations(replacement), 2, `stops: ${JSON.stringify(stats)}`);
    await fixture.stop();
  },
  { timeout: 60_000 },
);

// Finding 1033: the wait on a refused candidate's stop outlasts the convergence deadline and the
// attempt budget, but each wait re-ran the pass, which could fail before it reached the refusal
// again: past the deadline a transient dependency failure ended the work with its own code, and
// ordinary errors spent the attempts and ended it DEPENDENCY_UNAVAILABLE. Either way the candidate
// kept running and its refusal was lost. A pass that fails before retrying the stored refusal's
// stop now retries that stop instead. Here the worker's IAM checks fail.
for (const mode of ["transient", "generic"]) {
  test(
    `a refused candidate's wait survives ${mode} failures before its stop past the deadline`,
    { ...requiresPostgres, timeout: 90_000 },
    async (context) => {
      // Two attempts: on main the second ordinary failure ended the work.
      const fixture = await setup(context, { maxAttempts: 2 });
      const events: WorkerEvent[] = [];
      const stop = failingStop({ message: "Pods did not terminate before the deadline" });
      let failIAM = false;
      let iamFailures = 0;
      const { replacement, driver } = await startRefusedCandidate(fixture, `refused-wait-${mode}`, {
        refuse: "unsupported",
        emit: (event) => events.push(event),
        stopRevision: stop.stopRevision,
        startOptions: {
          convergenceTimeoutMs: 2_000,
          transformDrivers: proxiedIAM(
            async (iam: IAMDriver, request: Parameters<IAMDriver["authorize"]>[0]) => {
              if (!failIAM) {
                return iam.authorize(request);
              }
              iamFailures += 1;
              throw mode === "transient"
                ? new TransientDependencyError(
                    "kubernetes_api",
                    "unavailable",
                    "The Kubernetes API answered HTTP 503.",
                  )
                : new Error("IAM state temporarily unavailable");
            },
          ),
        },
      });
      const admitted = Date.now();
      await waitFor(
        "two failed refused stops past the deadline",
        async () => (stop.failed.length >= 2 && Date.now() - admitted > 2_500 ? true : undefined),
        30_000,
      );
      failIAM = true;
      const before = stop.failed.length;
      await waitForWorkPass(
        "two failed passes, each retrying the stop",
        fixture,
        replacement,
        async () => (iamFailures >= 2 && stop.failed.length >= before + 2 ? true : undefined),
        45_000,
      );
      stop.succeed();
      await assertWorkEnds(
        fixture,
        replacement,
        "failed_permanent",
        "SANDBOX_HARNESS_UNSUPPORTED",
        due,
      );
      assert.equal(driver.count(replacement), 1, "the refused candidate was stopped");
      assert.deepEqual([...driver.running], []);
      assert.equal(driver.preparations(replacement), 2);
      // Every pass waited with the refusal; none ended with the IAM failure's code.
      const ended = (await completedPasses(events, replacement, "permanent")).filter(
        ({ outcome }) => outcome !== "pending",
      );
      assert.deepEqual(
        ended.map(({ code }) => code),
        ["SANDBOX_HARNESS_UNSUPPORTED"],
      );
    },
  );
}

// Finding 1801: a row the pass cannot decode fails its first reads with an error that lease
// recovery treated as an outage. An unreadable Agent (here its saved plugins) also failed the
// stored refusal's reread, which left the claim to lease recovery; an unreadable AgentRevision
// let the reread restore the wait, whose stop failed reading it. Either way recovery kept the
// wait and refunded its attempt, so the pass failed again every lease, forever. Like an invalid
// scope, an unreadable row cannot recover by itself: it stays an ordinary retry that the attempt
// limit ends. The last attempt's own result cannot lock an unreadable Agent either, so its lease
// expires; the injected revision failure (below) leaves that result readable. Transient failures
// keep the wait (above, and finding 1041 in -replacement).
for (const [row, code] of [
  ["Agent", "LEASE_EXPIRED"],
  ["AgentRevision", "DEPENDENCY_UNAVAILABLE"],
] as const) {
  test(
    `a refused candidate's wait over an unreadable ${row} ends at the attempt limit`,
    { ...requiresPostgres, timeout: 90_000 },
    async (context) => {
      const fixture = await setup(context, { maxAttempts: 2, leaseDurationMs: 5_000 });
      const events: WorkerEvent[] = [];
      const stop = failingStop();
      const { owner, replacement } = await startRefusedCandidate(
        fixture,
        `refused-unreadable-${row.toLowerCase()}`,
        {
          refuse: "unsupported",
          emit: (event) => events.push(event),
          stopRevision: stop.stopRevision,
        },
      );
      await waitForRefusedStopWaits(events, replacement, 1);
      const restore =
        row === "Agent" ? await unreadableAgent(fixture, owner) : unreadableRevision(replacement);
      try {
        await assertWorkEnds(fixture, replacement, "failed_permanent", code);
        assert.ok(
          !events.some(
            ({ event, code, workId }) =>
              event === "worker.error" &&
              code === "WORKER_UNAVAILABLE" &&
              workId === replacement.idempotencyKey,
          ),
          "no failed reread left the claim to lease recovery",
        );
      } finally {
        restore();
      }
    },
  );
}

// The stop reads only the candidate's Namespace, Agent and revision, so an unreadable active
// revision fails the pass's first reads but keeps the wait: on an exclusive Compute an ordinary
// retry would end the work with the candidate running and its refusal lost (finding 1041).
test(
  "a refused candidate's wait over an unreadable active revision still stops the candidate",
  { ...requiresPostgres, timeout: 90_000 },
  async (context) => {
    const fixture = await setup(context, { maxAttempts: 2, leaseDurationMs: 5_000 });
    const events: WorkerEvent[] = [];
    const stop = failingStop();
    const { first, replacement, driver } = await startRefusedCandidate(
      fixture,
      "refused-unreadable-active",
      {
        refuse: "unsupported",
        emit: (event) => events.push(event),
        stopRevision: stop.stopRevision,
      },
    );
    await waitForRefusedStopWaits(events, replacement, 1);
    const restore = unreadableRevision(first);
    try {
      const before = stop.failed.length;
      await waitForWorkPass(
        "two more failed refused stops",
        fixture,
        replacement,
        async () => (stop.failed.length >= before + 2 ? true : undefined),
        30_000,
      );
      stop.succeed();
      await assertWorkEnds(
        fixture,
        replacement,
        "failed_permanent",
        "SANDBOX_HARNESS_UNSUPPORTED",
        due,
      );
      assert.ok(!driver.running.has(replacement.id), "the refused candidate was stopped");
    } finally {
      restore();
    }
  },
);

/** Makes the Agent's row unreadable: the column only checks for an object, the reader each entry. */
async function unreadableAgent(
  fixture: RevisionFixture,
  owner: Pick<Awaited<ReturnType<RevisionFixture["agent"]>>, "id">,
) {
  await fixture.observerPool.query(
    `UPDATE occ.agents SET plugins = '{"entries": "unreadable"}'::jsonb,
       plugin_driver = '{"id": "occ-plugin", "implementation": "occ/openclaw-plugin"}'::jsonb
     WHERE id = $1`,
    [owner.id],
  );
  return () => {};
}

/**
 * Admitted revisions are immutable, so the reader's refusal (an older admission a newer controller
 * no longer decodes) is injected at every `findRevision` of `revision`. Returns its undo.
 */
function unreadableRevision(revision: Pick<Revision, "id">) {
  const read = PostgresPlatformState.prototype.read;
  PostgresPlatformState.prototype.read = function <T>(
    work: (view: PlatformReadView) => Promise<T>,
  ): Promise<T> {
    return (read<T>).call(this, (view) =>
      work({
        ...view,
        revisions: {
          ...view.revisions,
          async findRevision(namespaceId, agentId, revisionId) {
            if (revisionId === revision.id) {
              throw new PersistedStateInvalidError("Persisted AgentRevision summary is invalid.");
            }
            return view.revisions.findRevision(namespaceId, agentId, revisionId);
          },
        },
      }),
    );
  };
  return () => {
    PostgresPlatformState.prototype.read = read;
  };
}

// Finding 1033 keeps one exception: authorization and backend refusals are decided again before
// the stored refusal's stop, so once `deploy` is granted again the deployment continues as before.
// A refusal Compute decided is not prepared again, so it is published once its stop succeeds.
for (const refuse of ["revoked", "unsupported"]) {
  revisionTest(
    `a ${refuse} candidate whose refusal lifts during its wait ${refuse === "revoked" ? "deploys" : "keeps its refusal"}`,
    async (fixture: RevisionFixture) => {
      const stop = failingStop();
      let lifted = false;
      let scenario: Awaited<ReturnType<typeof startRefusedCandidate>> | undefined = undefined;
      scenario = await startRefusedCandidate(fixture, `refused-lifts-${refuse}`, {
        // "iam": the IAM Driver below denies `deploy` once the candidate's runtime started.
        refuse: refuse === "revoked" ? "iam" : "unsupported",
        refusing: () => !lifted,
        candidateReady: () => lifted,
        stopRevision: stop.stopRevision,
        startOptions: {
          transformDrivers: proxiedIAM(
            async (iam: IAMDriver, request: Parameters<IAMDriver["authorize"]>[0]) => {
              const decision = await iam.authorize(request);
              const denied =
                refuse === "revoked" &&
                !lifted &&
                request.action === "deploy" &&
                scenario !== undefined &&
                scenario.driver.preparations(scenario.replacement) > 0;
              return denied ? { ...decision, allowed: false } : decision;
            },
          ),
        },
      });
      const { owner, replacement, driver } = scenario;
      await waitForWorkPass(
        "two failed refused stops",
        fixture,
        replacement,
        async () => (stop.failed.length >= 2 ? true : undefined),
        30_000,
      );
      lifted = true;
      // Only the unsupported candidate's stop succeeds. A revoked candidate's never does, so a
      // pass denied just before the grant cannot publish its refusal.
      if (refuse === "unsupported") {
        stop.succeed();
      }
      if (refuse === "revoked") {
        await waitForWorkStateDue(fixture, replacement, "succeeded");
        const active = await fixture.activePointer(owner);
        const activeRow: unknown = active.rows[0];
        assert.ok(
          typeof activeRow === "object" && activeRow !== null && "active_revision_id" in activeRow,
        );
        assert.equal(activeRow.active_revision_id, replacement.id);
        assert.ok(driver.running.has(replacement.id), "the deployment kept its candidate");
      } else {
        await assertWorkEnds(
          fixture,
          replacement,
          "failed_permanent",
          "SANDBOX_HARNESS_UNSUPPORTED",
          due,
        );
        assert.equal(driver.count(replacement), 1, "the refused candidate was stopped");
        assert.equal(driver.preparations(replacement), 2);
      }
    },
    { timeout: 60_000 },
  );
}

// Finding 1004: a refusal decided after the check for a newer revision (here a Sandbox that
// cannot run the revision; also lost repository authority or a Secret problem) waits on its
// stop like any refusal. Once a newer revision was admitted, its next pass finished as
// REVISION_SUPERSEDED without the stop, leaving the refused candidate to the newer deployment's
// sweep, which gives up at its own deadline. The superseded pass now finishes the stop first.
test(
  "a refused candidate superseded while its stop fails is stopped before it completes",
  { ...requiresPostgres, timeout: 120_000 },
  async (context) => {
    // The newer revision's own sweep fails on the same stop and retries until it succeeds.
    const fixture = await setup(context, { maxAttempts: 20 });
    const events: WorkerEvent[] = [];
    const stop = failingStop();
    const { owner, replacement, driver } = await startRefusedCandidate(
      fixture,
      "refused-superseded",
      {
        refuse: "unsupported",
        emit: (event) => events.push(event),
        stopRevision: stop.stopRevision,
      },
    );
    await waitForRefusedStopWaits(events, replacement, 1);
    const newer = await fixture.revision(owner, 3);
    const admitted = events.length;
    // A pass already running at admission may finish after it, so the second pass after the
    // admission is the first that surely saw the newer revision. Both keep waiting on the stop.
    const passes = () =>
      events
        .slice(admitted)
        .filter(
          ({ event, workId }) =>
            event === "worker.completed" && workId === replacement.idempotencyKey,
        );
    await waitForWorkPass(
      "two candidate passes after the newer admission, or its end",
      fixture,
      replacement,
      async () =>
        passes().length >= 2 || passes().some(({ outcome }) => outcome !== "pending")
          ? true
          : undefined,
    );
    assert.deepEqual(
      passes().map(({ outcome, code, refusal }) => [outcome, code, refusal]),
      passes().map(() => [
        "pending",
        "REFUSED_CANDIDATE_STOP_PENDING",
        "SANDBOX_HARNESS_UNSUPPORTED",
      ]),
    );
    assert.ok(driver.running.has(replacement.id), "the stop has not succeeded yet");
    stop.succeed();
    await assertWorkEnds(fixture, replacement, "succeeded", "REVISION_SUPERSEDED", due);
    assert.ok(!driver.running.has(replacement.id), "the refused candidate was stopped");
    // The refused stop counts as the superseded version's own stop (finding 3075), which it
    // does not repeat, and the newer sweep skips it within the lease.
    assert.equal(driver.count(replacement), 1);
    // Its sweep retried on the queue's growing backoff while the stop failed. Each failed sweep
    // spent an attempt, so its retry is made due only now that the stop succeeds.
    await waitForWorkStateDue(fixture, newer, "succeeded");
    assert.equal(driver.count(replacement), 1);
  },
);

// A superseded pass skips the refused stop when this process stopped the candidate within the
// last lease, here the newer revision's sweep.
revisionTest(
  "a superseded refused candidate that the newer sweep stopped is not stopped again",
  async (fixture: RevisionFixture) => {
    const events: WorkerEvent[] = [];
    const stop = failingStop();
    const { owner, replacement, driver } = await startRefusedCandidate(fixture, "refused-swept", {
      refuse: "unsupported",
      emit: (event) => events.push(event),
      stopRevision: stop.stopRevision,
    });
    // After three failed stops the candidate's next pass is at least 2 s away, so the newer
    // revision's first pass usually sweeps it first. Stops succeed only once the newer revision
    // exists: an earlier candidate pass would publish its refusal instead of superseding.
    await waitForRefusedStopWaits(events, replacement, 3);
    const newer = await fixture.revision(owner, 3);
    stop.succeed();
    await fixture.work(newer, "succeeded");
    assert.equal(driver.count(replacement), 1, "the newer sweep stopped the candidate");
    await assertWorkEnds(fixture, replacement, "succeeded", "REVISION_SUPERSEDED");
    assert.equal(driver.count(replacement), 1, "the superseded pass did not repeat the stop");
  },
  { timeout: 60_000 },
);

// Finding 1010: the refused-stop wait has no attempt limit, but a claim lost during it spent one.
// A restart whose lease runs out while the stop blocks (a Pod-termination wait; also a crash)
// loses the claim, so a few rollouts ended the work LEASE_EXPIRED with the refused candidate
// still running and its refusal unrecorded. Recovery now refunds that attempt and keeps the
// refusal, which deployment status names. Finding 1021: a graceful restart during the FIRST stop,
// before any wait evidence, still spent an attempt; the shutdown now defers the work as
// REFUSED_CANDIDATE_STOP_PENDING while its lease holds. Exclusive replacement and a shared first
// deployment reach the stop the same way.
for (const shape of ["exclusive", "shared"] as const) {
  for (const restart of ["lost", "graceful"] as const) {
    const label =
      shape === "exclusive" ? "exclusive candidate" : "first deployment on shared Compute";
    test(
      restart === "lost"
        ? `a refused ${label} keeps waiting on its stop across lost claims`
        : `a refused ${label} keeps waiting on its first stop across graceful restarts`,
      { ...requiresPostgres, timeout: 120_000 },
      async (context) => {
        await refusedStopRestarts(context, shape, restart);
      },
    );
  }
}

async function refusedStopRestarts(
  context: TestContext,
  shape: "exclusive" | "shared",
  restart: "lost" | "graceful",
) {
  // On main the second restart exhausted these two attempts.
  const restarts = 3;
  const fixture = await setup(context, { maxAttempts: 2 });
  const owner = await fixture.agent(
    `refused-${restart}-${shape}`,
    shape === "exclusive" ? { executionMode: "dedicated" } : {},
  );
  // A lost-claim run first fails one stop, so its recovered claims follow wait evidence; a
  // graceful run blocks from the first stop on.
  const failedStops = restart === "lost" ? 1 : 0;
  let candidateId: string | undefined = undefined;
  let candidatePasses = 0;
  let stopCalls = 0;
  let release: (() => void) | undefined;
  const events: WorkerEvent[] = [];
  const compute: ComputeDriver = {
    ...fixture.compute,
    ...(shape === "exclusive" ? { requiresStoppedPredecessors: () => true } : {}),
    async prepareRevision(revision) {
      const observed = await fixture.compute.prepareRevision(revision);
      if (revision.id !== candidateId) {
        return observed;
      }
      candidatePasses += 1;
      if (candidatePasses === 1) {
        // The actor loses deploy authority after the runtime started; the next pass refuses.
        await denyDeploy(fixture, owner);
      }
      return { ...observed, ready: false };
    },
    async stopRevision(revision) {
      if (revision.id === candidateId) {
        stopCalls += 1;
        if (stopCalls <= failedStops) {
          // The work waits as REFUSED_CANDIDATE_STOP_PENDING.
          throw new Error("Kubernetes API temporarily unavailable");
        }
        if (stopCalls <= failedStops + restarts) {
          // A Pod-termination wait that outlasts the controller's shutdown.
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          throw new Error("Pods did not terminate before the controller stopped");
        }
      }
    },
    async retireRevision() {},
  };
  await fixture.start(compute, { emit: (event) => events.push(event) });
  if (shape === "exclusive") {
    await fixture.work(await fixture.revision(owner, 1), "succeeded");
  }
  const candidate = await fixture.revision(owner, shape === "exclusive" ? 2 : 1);
  candidateId = candidate.id;
  const expireLease = () =>
    expireWorkLease(fixture.observerPool, { key: candidate.idempotencyKey, state: "claimed" });
  for (let count = 1; count <= restarts; count += 1) {
    const ended = await waitForWorkPass(
      `refused stop ${count + failedStops} to block, or the work to end`,
      fixture,
      candidate,
      async () => {
        if (release !== undefined) {
          return { blocked: true };
        }
        const { rows } = await fixture.workResult(candidate);
        const row: unknown = rows[0];
        if (row === undefined) {
          return undefined;
        }
        assert.ok(typeof row === "object" && row !== null && "reason_code" in row);
        return row.reason_code !== null ? row : undefined;
      },
      30_000,
    );
    assert.deepEqual(ended, { blocked: true }, `the work ended before restart ${count}`);
    if (restart === "lost") {
      // The lease runs out before the shutdown ends the stop, so the pass loses its claim.
      await expireLease();
    }
    const stopped = fixture.stop();
    assert.ok(release);
    release();
    release = undefined;
    await stopped;
    if (restart === "lost") {
      // The next controller's recovery, run here so status shows it before the next claim.
      const recovery = new fixture.PostgresWorkQueue(fixture.observerPool, {
        observeAudit: (observation) => fixture.state.observeWorkAudit(observation),
        maxAttempts: 2,
      });
      assert.equal((await recovery.recoverStale()).recovered, 1);
      const status = await fixture.deploymentStatus(owner, candidate);
      assert.ok(status.progress?.lastAttempt);
      assert.equal(status.progress.lastAttempt.code, "LEASE_EXPIRED");
      assert.equal(
        status.progress.lastAttempt.message,
        "Deployment refused (AUTHORIZATION_DENIED); the previous worker claim expired before the refused version was stopped. The controller will retry.",
      );
    } else {
      // The shutdown released the claim with its refusal; on main it stayed claimed.
      const { rows } = await fixture.observerPool.query(
        "SELECT state, attempt_count FROM occ.controller_work WHERE idempotency_key = $1",
        [candidate.idempotencyKey],
      );
      assert.deepEqual(rows[0], { state: "queued", attempt_count: 0 });
      const status = await fixture.deploymentStatus(owner, candidate);
      assert.ok(status.progress?.lastAttempt);
      assert.equal(status.progress.lastAttempt.code, "REFUSED_CANDIDATE_STOP_PENDING");
      assert.match(
        status.progress.lastAttempt.message,
        /^Deployment refused \(AUTHORIZATION_DENIED\)/u,
      );
      // A claim that main left behind is recovered like a lost one.
      await expireLease();
    }
    await fixture.start(compute, { emit: (event) => events.push(event) });
  }
  await assertWorkEnds(fixture, candidate, "failed_permanent", "AUTHORIZATION_DENIED", due);
  assert.equal(
    stopCalls,
    failedStops + restarts + 1,
    "the refusal was recorded after the stop succeeded",
  );
  // A lost claimant may still write after the stop. Only the clean retry can
  // certify retirement for another deployment waiting to use startup credentials.
  const queue = new fixture.PostgresWorkQueue(fixture.observerPool);
  const terminal = await queue.findWorkAttempt(candidate.idempotencyKey);
  assert.equal(terminal?.candidateStopped, restart === "lost" ? undefined : true);
  // A shutdown's deferral logs why the stop ended, not a lost claim.
  assert.deepEqual(
    refusedStopWaits(events, candidate).map(({ cause }: WorkerEvent) => cause),
    restart === "lost" ? ["Error"] : Array.from({ length: restarts }, () => "WorkerStopping"),
  );
  await fixture.waitForAudit();
  const evidence = await fixture.observerPool.query(
    `SELECT details->>'reasonCode' AS code, details->>'refusal' AS refusal FROM occ.audit_events
     WHERE details->>'workId' = $1 AND details->>'reasonCode' IN ('LEASE_EXPIRED',
       'REFUSED_CANDIDATE_STOP_PENDING')
     ORDER BY occurred_at, id`,
    [candidate.idempotencyKey],
  );
  assert.deepEqual(
    evidence.rows,
    Array.from({ length: failedStops + restarts }, (_, index) => ({
      code:
        index < failedStops || restart === "graceful"
          ? "REFUSED_CANDIDATE_STOP_PENDING"
          : "LEASE_EXPIRED",
      refusal: "AUTHORIZATION_DENIED",
    })),
    "each interrupted stop keeps the refusal it waits to publish",
  );
}
