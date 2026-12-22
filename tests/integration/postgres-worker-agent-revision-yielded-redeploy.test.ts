import assert from "node:assert/strict";
import test, { after, type TestContext, type TestOptions } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { QueryResult } from "pg";
import type {
  Agent,
  AgentRevision,
  ComputeDriver,
  IAMDriver,
  RevisionHarnessDescriptor,
} from "../../packages/contracts/src/index.ts";
import type { ControllerWorkerOptions } from "../../apps/controller/src/worker.ts";
import {
  ComputeStopYieldedError,
  computeStopShouldYield,
  computeWorkWaiting,
} from "../../apps/controller/src/drivers/compute/operation-context.ts";
import {
  SandboxRevisionUnsupportedError,
  TransientDependencyError,
} from "../../packages/occ/src/index.ts";
import { requiresPostgres } from "../helpers/postgres-database.mjs";
import { waitFor } from "../helpers/wait-for.ts";
import { waitForAuditRows } from "../helpers/wait-for-audit.ts";
import { createWorkerRevisionFixtures } from "../helpers/postgres-worker-revision-fixture.mjs";
import { completedPasses } from "../helpers/postgres-worker-revision-support.mjs";
import type { WorkResultRow } from "../helpers/postgres-worker-revision-scenarios.ts";
import {
  assertWorkEnds,
  denyDeploy,
  proxiedIAM,
} from "../helpers/postgres-worker-refused-candidate.ts";

// Exclusive redeploys whose predecessor stop yields during its Gateway drain: the replacement
// waits for the drain, newer, refused and held embedded deployments supersede it, an Agent stop
// overtakes it, and lease recovery grants its last attempt one more. A superseded version's own
// stop yields during its drain the same way. Other exclusive replacement
// and refused candidate cases are in the -replacement sibling; the lane runs the revision files at
// once.
// These files name the -replacement and -yielded-redeploy siblings only by suffix: CI Impact sends
// a test-only change to full CI when another file names that test.

const fixtures = createWorkerRevisionFixtures(import.meta.url);
type RawFixture = Awaited<ReturnType<typeof fixtures.setup>>;
type WorkIdentity = { id: string; idempotencyKey: string };
type WorkRow = { state: string; claim_token: string | null; attempt_count: number };
type WorkerEvent = Readonly<Record<string, unknown>> & {
  event?: string;
  workId?: string;
  outcome?: string;
  code?: string;
  stopYields?: number;
};
function checkedWorkerEvent<T extends Readonly<Record<string, unknown>>>(
  event: T,
): T & WorkerEvent {
  for (const key of ["event", "workId", "outcome", "code"]) {
    assert.ok(event[key] === undefined || typeof event[key] === "string", `invalid worker ${key}`);
  }
  assert.ok(
    event.stopYields === undefined || typeof event.stopYields === "number",
    "invalid stop yield count",
  );
  return event;
}
type Fixture = Omit<
  RawFixture,
  "compute" | "start" | "revision" | "work" | "workResult" | "requestStop" | "activePointer"
> & {
  work: (candidate: WorkIdentity, expected: string, timeoutMs?: number) => Promise<WorkRow>;
  workResult: (
    candidate: Pick<WorkIdentity, "idempotencyKey">,
  ) => Promise<QueryResult<WorkResultRow>>;
  requestStop: (owner: Pick<Agent, "id">) => Promise<WorkIdentity>;
  activePointer: (
    owner: Pick<Agent, "id">,
  ) => Promise<QueryResult<{ active_revision_id: string | null }>>;
  compute: ComputeDriver;
  start: (
    compute: ComputeDriver,
    options?: Omit<NonNullable<Parameters<RawFixture["start"]>[1]>, "transformDrivers"> &
      Pick<ControllerWorkerOptions, "convergenceTimeoutMs"> & {
        transformDrivers?: (
          drivers: NonNullable<ControllerWorkerOptions["drivers"]>,
        ) => NonNullable<ControllerWorkerOptions["drivers"]> | undefined;
      },
  ) => ReturnType<RawFixture["start"]>;
  revision: (
    owner: Agent,
    number: number,
    options?: { harness?: RevisionHarnessDescriptor; workAge?: string },
  ) => Promise<AgentRevision & WorkIdentity>;
};
const setup = fixtures.setup as (
  context: TestContext,
  options?: Parameters<typeof fixtures.setup>[1],
) => Promise<Fixture>;
const revisionTest = fixtures.revisionTest as (
  name: string,
  run: (fixture: Fixture, context: TestContext) => Promise<void>,
  options?: TestOptions,
) => void;
after(fixtures.cleanup);

function required<T>(value: T | null | undefined): T {
  assert.ok(value !== null && value !== undefined);
  return value;
}

// Finding 1090: on exclusive replacement (Kubernetes dedicated), a redeploy's stop of its
// predecessor held the serial worker for the predecessor Gateway's whole drain (up to about
// 340 s). That drain now yields to due Work like a stopped Agent's. This exclusive Compute
// simulates it: a running revision's Gateway drains for `drainMs` from its first stop call, the
// wait ends with ComputeStopYieldedError when the worker allows it, and the Harness stops only
// after the drain. `overlaps` records any preparation while another revision of the same Agent
// still has a Harness: the RWO workspace and Gateway SQLite volumes would be mounted twice.
// `busy` revisions never become ready, so their deployments keep Work due. With `holdMs`, each of
// their passes first holds an optional wait (like the D221 binding ack) for up to `holdMs`, ending
// it once other Work is due; `holds` records how long each one took. A revision is also busy when
// its Agent's ID is in `busy`. `stoppedAt` records when each stop first ran and when it stopped
// the Harness. A stop for which `failStop`
// resolves true throws before it does anything. `exclusive` decides which revisions declare
// exclusive replacement (all by default), and a revision for which `heldFailure` returns true
// reports a held model-probe failure.
type DrainOptions = {
  drainMs: number;
  holdMs?: number | undefined;
  failStop?: ((revision: AgentRevision) => Promise<boolean>) | undefined;
  exclusive?: ((revision: AgentRevision) => boolean) | undefined;
  heldFailure?: ((revision: AgentRevision) => boolean) | undefined;
};
function drainingExclusiveCompute(
  fixture: Fixture,
  {
    drainMs,
    holdMs,
    failStop = async () => false,
    exclusive = () => true,
    heldFailure = () => false,
  }: DrainOptions,
) {
  const running = new Map<string, string>();
  const busy = new Set<string>();
  const prepared: string[] = [];
  const overlaps: [string, string][] = [];
  const harnessStops: string[] = [];
  const drains = new Map<string, number>();
  const pointers = new Set<string | null>();
  const stopCalls = new Map<string, number>();
  const stoppedAt = new Map<string, { started: number; harness?: number }>();
  const holds: number[] = [];
  const isBusy = (revision: AgentRevision) => busy.has(revision.id) || busy.has(revision.agentId);
  let yields = 0;
  const compute: ComputeDriver = {
    ...fixture.compute,
    requiresStoppedPredecessors: exclusive,
    async prepareRevision(revision) {
      for (const [id, agentId] of running) {
        if (id !== revision.id && agentId === revision.agentId) {
          overlaps.push([revision.id, id]);
        }
      }
      running.set(revision.id, revision.agentId);
      prepared.push(revision.id);
      if (holdMs !== undefined && isBusy(revision)) {
        const started = Date.now();
        while (Date.now() - started < holdMs && !(await computeWorkWaiting())) {
          await delay(100);
        }
        holds.push(Date.now() - started);
      }
      const observation = await fixture.compute.prepareRevision(revision);
      if (heldFailure(revision)) {
        return {
          ...observation,
          ready: false,
          runtimeFailure: {
            component: "gateway",
            check: "model-probe",
            checkedAt: "2026-10-31T20:09:54.000Z",
            code: "MODEL_PROBE_FAILED",
            cause: { kind: "PROBE_STATUS", detail: "rate_limit" },
          },
        };
      }
      return isBusy(revision) ? { ...observation, ready: false } : observation;
    },
    async stopRevision(revision) {
      stopCalls.set(revision.id, (stopCalls.get(revision.id) ?? 0) + 1);
      if (await failStop(revision)) {
        throw new Error("Kubernetes API temporarily unavailable");
      }
      if (!running.has(revision.id)) {
        return;
      }
      if (!drains.has(revision.id)) {
        drains.set(revision.id, Date.now() + drainMs);
        stoppedAt.set(revision.id, { started: Date.now() });
      }
      const drainEndsAt = drains.get(revision.id);
      assert.ok(drainEndsAt !== undefined);
      while (Date.now() < drainEndsAt) {
        const agent = await fixture.currentAgent({ id: revision.agentId });
        pointers.add(agent?.activeRevisionId ?? null);
        if (await computeStopShouldYield("gateway")) {
          yields += 1;
          throw new ComputeStopYieldedError(
            "The AgentRevision workload Pods are still terminating; other work is waiting.",
          );
        }
        await delay(100);
      }
      running.delete(revision.id);
      harnessStops.push(revision.id);
      const stop = stoppedAt.get(revision.id);
      assert.ok(stop);
      stoppedAt.set(revision.id, { ...stop, harness: Date.now() });
    },
    async retireRevision(revision) {
      running.delete(revision.id);
    },
  };
  return {
    compute,
    running,
    busy,
    prepared,
    overlaps,
    harnessStops,
    pointers,
    holds,
    stoppedAt: (revision: Pick<AgentRevision, "id">) => stoppedAt.get(revision.id),
    stopCalls: (revision: Pick<AgentRevision, "id">) => stopCalls.get(revision.id) ?? 0,
    yields: () => yields,
  };
}

function runningFor(driver: ReturnType<typeof drainingExclusiveCompute>, owner: { id: string }) {
  return [...driver.running].filter(([, agentId]) => agentId === owner.id).map(([id]) => id);
}

function workPasses<T extends WorkerEvent>(events: readonly T[], work: { idempotencyKey: string }) {
  return events.filter(
    ({ event, workId }) => event === "worker.completed" && workId === work.idempotencyKey,
  );
}

async function persistedPredecessorStoppingAtMs(
  fixture: Fixture,
  owner: Agent,
  predecessor: WorkIdentity,
  candidate: WorkIdentity,
): Promise<number> {
  const { rows } = await fixture.observerPool.query<{ stopping_at_ms: number | null }>(
    `SELECT floor(extract(epoch FROM (predecessor_replacement->>'stoppingAt')::timestamptz)
                * 1000)::double precision AS stopping_at_ms
     FROM occ.agents
     WHERE namespace_id = $1 AND id = $2
       AND predecessor_replacement->>'predecessorRevisionId' = $3
       AND predecessor_replacement->>'candidateRevisionId' = $4
       AND predecessor_replacement->>'phase' = 'stopping'`,
    [owner.namespaceId, owner.id, predecessor.id, candidate.id],
  );
  const stoppingAtMs = required(required(rows[0]).stopping_at_ms);
  assert.ok(Number.isSafeInteger(stoppingAtMs) && stoppingAtMs > 0);
  return stoppingAtMs;
}

/**
 * An exclusive Agent whose first revision serves, another Agent's deployment that keeps Work due,
 * and a redeploy whose first pass yields its predecessor stop. `drainMs` is the first revision's
 * Gateway drain; `holdMs`, `failStop`, `exclusive`, `heldFailure` and `start` (worker options)
 * are optional.
 */
async function yieldedRedeploy(
  fixture: Fixture,
  label: string,
  {
    drainMs,
    holdMs,
    failStop,
    exclusive,
    heldFailure,
    start = {},
  }: DrainOptions & { start?: Parameters<Fixture["start"]>[1] },
) {
  const owner = await fixture.agent(label, { executionMode: "dedicated" });
  const driver = drainingExclusiveCompute(fixture, {
    drainMs,
    holdMs,
    failStop,
    exclusive,
    heldFailure,
  });
  const events: (WorkerEvent & { at: number })[] = [];
  await fixture.start(driver.compute, {
    ...start,
    emit: (event) => events.push(checkedWorkerEvent({ ...event, at: Date.now() })),
  });
  const first = await fixture.revision(owner, 1);
  await fixture.work(first, "succeeded");
  const busy = await fixture.revision(await fixture.agent(`${label}-busy`), 1);
  driver.busy.add(busy.id);
  const requestedAt = Date.now();
  const replacement = await fixture.revision(owner, 2);
  const yielded = await waitFor("the predecessor stop to yield", async () =>
    workPasses(events, replacement).find(({ code }) => code === "PREDECESSOR_STOP_YIELDED"),
  );
  return { owner, driver, events, first, busy, replacement, yielded, requestedAt };
}

revisionTest(
  "a redeploy's predecessor stop yields during its Gateway drain and the replacement starts after it",
  async (fixture) => {
    const { owner, driver, events, first, busy, replacement, yielded, requestedAt } =
      await yieldedRedeploy(fixture, "drain-predecessor", { drainMs: 6_000 });
    assert.equal(yielded.outcome, "pending");
    const stoppingAtMs = await persistedPredecessorStoppingAtMs(fixture, owner, first, replacement);
    const firstPasses = await completedPasses(events, first);
    assert.ok(firstPasses.every((pass) => !Object.hasOwn(pass, "predecessorStoppingAtMs")));
    // Deployment status says what the replacement waits for.
    const waiting = await fixture.deploymentStatus(owner, replacement);
    assert.equal(waiting.progress?.lastAttempt?.code, "PREDECESSOR_STOP_YIELDED");
    // The other Agent's deployment runs while the replacement waits for the drain.
    const otherPass = await waitFor(
      "another Agent's pass while the replacement is deferred",
      async () => workPasses(events, busy).find(({ at }) => at > yielded.at),
    );
    assert.equal(Object.hasOwn(otherPass, "predecessorStoppingAtMs"), false);
    const done = await fixture.work(replacement, "succeeded", 30_000);
    // Bounded by the drain, not by full waits of its own; yields refund their attempt.
    assert.ok(Date.now() - requestedAt < 6_000 + 20_000, `${Date.now() - requestedAt} ms`);
    assert.ok(done.attempt_count <= 1, `attempts ${done.attempt_count}`);
    // Hard invariant: the replacement was prepared only after the predecessor's Harness stopped,
    // and the predecessor's stop resumed its drain rather than restarting it (one Harness stop).
    assert.deepEqual(driver.overlaps, []);
    assert.deepEqual(driver.harnessStops, [first.id]);
    assert.ok(driver.yields() >= 1);
    assert.ok(driver.prepared.indexOf(replacement.id) > driver.prepared.lastIndexOf(first.id));
    // While the drain yielded, the pointer still named the predecessor; then the replacement.
    assert.deepEqual([...driver.pointers], [first.id]);
    assert.equal(required(await fixture.currentAgent(owner)).activeRevisionId, replacement.id);
    const passes = await completedPasses(events, replacement);
    assert.ok(passes.every(({ code }) => code !== "DEPENDENCY_UNAVAILABLE"));
    // Both lines report the original committed stop timestamp, even though the second pass resumes
    // the drain. The yields are throttled and the completion carries their count.
    assert.deepEqual(
      passes.map(({ code, stopYields, predecessorStoppingAtMs }) => [
        code,
        stopYields,
        predecessorStoppingAtMs,
      ]),
      [
        ["PREDECESSOR_STOP_YIELDED", 1, stoppingAtMs],
        ["REVISION_ACTIVATED", driver.yields(), stoppingAtMs],
      ],
    );
  },
);

revisionTest(
  "a newer deployment admitted while a predecessor stop is yielded supersedes it and starts last",
  async (fixture) => {
    const { owner, driver, first, replacement } = await yieldedRedeploy(
      fixture,
      "drain-predecessor-third",
      { drainMs: 8_000 },
    );
    const third = await fixture.revision(owner, 3);
    await Promise.all([
      fixture.work(third, "succeeded", 30_000),
      fixture.work(replacement, "succeeded", 30_000),
    ]);
    assert.equal(
      required((await fixture.workResult(replacement)).rows[0]).reason_code,
      "REVISION_SUPERSEDED",
    );
    // Nothing slipped in: the yielded replacement never started, and the newer revision started
    // only once the predecessor's Harness was gone.
    assert.deepEqual(driver.overlaps, []);
    assert.ok(!driver.prepared.includes(replacement.id), driver.prepared.join(","));
    assert.deepEqual(driver.harnessStops, [first.id]);
    assert.deepEqual(runningFor(driver, owner), [third.id]);
    assert.equal(required(await fixture.currentAgent(owner)).activeRevisionId, third.id);
  },
);

revisionTest(
  "a yielded redeploy superseded by a deployment refused before Compute finishes its predecessor stop",
  async (fixture) => {
    const { owner, driver, first, replacement } = await yieldedRedeploy(
      fixture,
      "drain-predecessor-handoff",
      { drainMs: 4_000 },
    );
    // The newer deployment is refused before its pass reaches the predecessor sweep.
    const refused = await fixture.revision(owner, 3, {
      harness: { ...fixture.productionHarness, mode: "dedicated", version: "0.0.0-unapproved" },
    });
    await assertWorkEnds(fixture, refused, "failed_permanent", "HARNESS_DESCRIPTOR_MISMATCH");
    await assertWorkEnds(fixture, replacement, "succeeded", "REVISION_SUPERSEDED");
    // The superseded work finished the stop it started, so no Harness is left without its
    // Gateway; nothing else would stop it until a later deployment, stop or delete.
    assert.deepEqual(driver.harnessStops, [first.id]);
    assert.deepEqual(runningFor(driver, owner), []);
    assert.ok(!driver.prepared.includes(replacement.id));
    assert.ok(!driver.prepared.includes(refused.id));
    assert.deepEqual(driver.overlaps, []);
    assert.equal(
      required((await fixture.activePointer(owner)).rows[0]).active_revision_id,
      first.id,
    );
  },
);

revisionTest(
  "a redeploy refused while its predecessor stop is yielded finishes that stop before it fails",
  async (fixture) => {
    const { owner, driver, first, replacement } = await yieldedRedeploy(
      fixture,
      "drain-predecessor-refused",
      { drainMs: 4_000 },
    );
    // The deploying actor loses deploy; the next pass refuses the replacement.
    await denyDeploy(fixture, owner);
    await assertWorkEnds(fixture, replacement, "failed_permanent", "AUTHORIZATION_DENIED");
    // The predecessor whose Gateway was already removed is stopped before the failure is
    // published, as when its stop never yielded, so its Harness does not keep the workspace.
    assert.deepEqual(driver.harnessStops, [first.id]);
    assert.deepEqual(runningFor(driver, owner), []);
    assert.ok(!driver.prepared.includes(replacement.id));
    assert.deepEqual(driver.overlaps, []);
    // Nothing serves until a new revision activates; the pointer still names the predecessor.
    assert.equal(
      required((await fixture.activePointer(owner)).rows[0]).active_revision_id,
      first.id,
    );
  },
);

// Finding 3068: the Agent switches to embedded execution while a dedicated redeploy's predecessor
// stop is yielded. The embedded version has no exclusive replacement, so it stops nothing; it
// fails its startup model check and keeps its runtime for diagnosis, so the redeploy could never
// become ready. The redeploy ends superseded, but first finishes the predecessor stop it started
// (finding 1090), then stops its own runtime, which the embedded version never would.
revisionTest(
  "a yielded redeploy overtaken by an embedded version with a held failure finishes its predecessor stop, then ends superseded",
  async (fixture) => {
    const { owner, driver, first, replacement } = await yieldedRedeploy(
      fixture,
      "drain-predecessor-held",
      {
        drainMs: 8_000,
        exclusive: (revision) => revision.harness.mode === "dedicated",
        heldFailure: (revision) => revision.revision === 3,
      },
    );
    // With the embedded version holding the Agent's Gateway, the redeploy never becomes ready.
    driver.busy.add(replacement.id);
    const embedded = await fixture.revision(owner, 3, {
      harness: { id: "openclaw", version: "1.0.0", mode: "embedded" },
    });
    await assertWorkEnds(fixture, embedded, "failed_permanent", "RUNTIME_MODEL_PROBE_FAILED");
    const replacementStopsAtFailure = driver.stopCalls(replacement);
    await assertWorkEnds(fixture, replacement, "succeeded", "REVISION_SUPERSEDED");
    // The predecessor's Harness stopped after its drain, so it was not left without its
    // Gateway; the redeploy was never prepared, and it stopped its own runtime once.
    assert.deepEqual(driver.harnessStops, [first.id]);
    assert.ok(!driver.prepared.includes(replacement.id), driver.prepared.join(","));
    assert.equal(replacementStopsAtFailure, 0);
    assert.equal(driver.stopCalls(replacement), 1);
    assert.deepEqual(runningFor(driver, owner), [embedded.id]);
    // Only the embedded version, which never sweeps, started beside a draining Harness.
    assert.ok(
      driver.overlaps.every(([id]) => id === embedded.id),
      JSON.stringify(driver.overlaps),
    );
    assert.equal(
      required((await fixture.activePointer(owner)).rows[0]).active_revision_id,
      first.id,
    );
  },
);

// Finding 1109: an Agent stop admitted while a redeploy's predecessor stop is yielded makes the
// redeploy's next pass end REVISION_STOPPED. It finishes the predecessor stop it started first,
// so the predecessor's Harness does not depend on the Agent-stop work alone, which re-decides
// `operate` on every pass and here fails. A failure of that stop retries it, as for the
// redeploy's own stop, instead of ending stopped with the predecessor half stopped.
for (const failing of [false, true]) {
  revisionTest(
    failing
      ? "a yielded redeploy overtaken by an Agent stop retries a failed predecessor stop before it ends stopped"
      : "a yielded redeploy overtaken by an Agent stop finishes its predecessor stop before it ends stopped",
    async (fixture) => {
      const authorization: { operateDenied?: string } = {};
      let failOnce = failing;
      const { owner, driver, events, first, replacement } = await yieldedRedeploy(
        fixture,
        `drain-predecessor-stopped-${failing}`,
        {
          drainMs: 10_000,
          // The first stop of the predecessor once the Agent is stopped fails.
          failStop: async (revision) => {
            if (
              !failOnce ||
              revision.revision !== 1 ||
              (await fixture.currentAgent({ id: revision.agentId }))?.desiredRuntimeState !==
                "stopped"
            ) {
              return false;
            }
            failOnce = false;
            return true;
          },
          start: {
            transformDrivers: proxiedIAM(
              async (iam: IAMDriver, request: Parameters<IAMDriver["authorize"]>[0]) => {
                const decision = await iam.authorize(request);
                return request.action === "operate" &&
                  request.resource.id === authorization.operateDenied
                  ? { ...decision, allowed: false }
                  : decision;
              },
            ),
          },
        },
      );
      // The stop is admitted, but the worker's per-pass check refuses the Agent-stop work.
      authorization.operateDenied = owner.id;
      const stop = await fixture.requestStop(owner);
      await assertWorkEnds(fixture, stop, "failed_permanent", "AUTHORIZATION_DENIED");
      await assertWorkEnds(fixture, replacement, "succeeded", "REVISION_STOPPED");
      // Hard invariant: nothing prepared the replacement, and the predecessor whose Gateway the
      // redeploy removed ended fully stopped, by the redeploy's own work.
      assert.ok(!driver.prepared.includes(replacement.id), driver.prepared.join(","));
      assert.deepEqual(driver.overlaps, []);
      assert.deepEqual(driver.harnessStops, [first.id]);
      assert.deepEqual(runningFor(driver, owner), []);
      // A stop keeps the pointer and the workspace; only a deployment moves the pointer.
      assert.equal(
        required((await fixture.activePointer(owner)).rows[0]).active_revision_id,
        first.id,
      );
      // Its finishing drain yielded like the stopped Agent's own drain, not as a deployment
      // waiting to start: deployment status read AGENT_STOP_YIELDED meanwhile.
      const codes = (await completedPasses(events, replacement)).map(({ code }) => code);
      assert.equal(codes.at(-1), "REVISION_STOPPED");
      assert.equal(codes.includes("DEPENDENCY_UNAVAILABLE"), failing, codes.join(", "));
      assert.equal(failOnce, false);
      if (failing) {
        return;
      }
      const evidence = await waitForAuditRows(
        fixture.waitForAudit,
        "yielded redeploy audit records",
        async () => {
          const result = await fixture.observerPool.query<{ reason_code: string }>(
            `SELECT details->>'reasonCode' AS reason_code FROM occ.audit_events
             WHERE kind = 'mutation' AND action = 'reconcile' AND details->>'workId' = $1
             ORDER BY occurred_at, id`,
            [replacement.idempotencyKey],
          );
          return result.rows.filter(({ reason_code: code }) => code.endsWith("_YIELDED")).length >=
            2
            ? result
            : undefined;
        },
      );
      assert.deepEqual(
        evidence.rows
          .map(({ reason_code: code }) => code)
          .filter((code) => code.endsWith("_YIELDED")),
        ["PREDECESSOR_STOP_YIELDED", "AGENT_STOP_YIELDED"],
      );
    },
  );
}

// Finding 1108: once a redeploy's predecessor stop yielded, another Agent's optional in-pass wait
// (here a 20 s hold, like the D221 binding ack) still ends when the redeploy is due: the redeploy's
// next pass may be its whole deployment. Only a Gateway drain does not end for it.
revisionTest(
  "another Agent's optional wait ends for a yielded redeploy, which starts soon after its drain",
  async (fixture) => {
    const { owner, driver, first, replacement, requestedAt } = await yieldedRedeploy(
      fixture,
      "drain-predecessor-hold",
      { drainMs: 3_000, holdMs: 20_000 },
    );
    await fixture.work(replacement, "succeeded", 30_000);
    // Bounded by the drain and a few rechecks, not by the other Agent's 20 s holds.
    const elapsed = Date.now() - requestedAt;
    assert.ok(elapsed < 3_000 + 12_000, `${elapsed} ms, holds ${driver.holds.join(", ")}`);
    assert.deepEqual(driver.overlaps, []);
    assert.deepEqual(driver.harnessStops, [first.id]);
    assert.equal(required(await fixture.currentAgent(owner)).activeRevisionId, replacement.id);
  },
);

revisionTest(
  "a redeploy refused before stopping its predecessor leaves the serving revision running",
  async (fixture) => {
    const owner = await fixture.agent("drain-predecessor-early", { executionMode: "dedicated" });
    const driver = drainingExclusiveCompute(fixture, { drainMs: 4_000 });
    const events: WorkerEvent[] = [];
    await fixture.start(driver.compute, {
      emit: (event) => events.push(checkedWorkerEvent(event)),
    });
    const first = await fixture.revision(owner, 1);
    await fixture.work(first, "succeeded");
    await denyDeploy(fixture, owner);
    const replacement = await fixture.revision(owner, 2);
    await assertWorkEnds(fixture, replacement, "failed_permanent", "AUTHORIZATION_DENIED");
    const passes = await completedPasses(events, replacement, "permanent");
    const refusal = required(passes.find(({ code }) => code === "AUTHORIZATION_DENIED"));
    assert.equal(Object.hasOwn(refusal, "predecessorStoppingAtMs"), false);
    assert.equal(driver.stopCalls(first), 0, "the serving revision is not stopped");
    assert.ok(driver.running.has(first.id));
    assert.equal(
      required((await fixture.activePointer(owner)).rows[0]).active_revision_id,
      first.id,
    );
  },
);

// Issue 8997: a Compute Driver can compare the candidate with the workload that the Agent retains
// while the predecessor still serves from it. The Worker asks before the stop. A refusal fails
// the deployment with the Driver's code, and the Agent stays available.
revisionTest(
  "a redeploy that the retained workload refuses leaves the serving revision running",
  async (fixture) => {
    const owner = await fixture.agent("retained-refused", { executionMode: "dedicated" });
    const driver = drainingExclusiveCompute(fixture, { drainMs: 4_000 });
    const verified: string[] = [];
    await fixture.start({
      ...driver.compute,
      async verifyRetainedWorkload(revision) {
        verified.push(revision.id);
        throw new SandboxRevisionUnsupportedError(
          "SANDBOX_WORKLOAD_IMMUTABLE",
          "The retained workload has other sizing.",
        );
      },
    });
    const first = await fixture.revision(owner, 1);
    // A first deployment has no earlier revision, so the Worker does not ask.
    await fixture.work(first, "succeeded");
    assert.deepEqual(verified, []);
    const replacement = await fixture.revision(owner, 2);
    await assertWorkEnds(fixture, replacement, "failed_permanent", "SANDBOX_WORKLOAD_IMMUTABLE");
    assert.deepEqual(verified, [replacement.id]);
    assert.equal(driver.stopCalls(first), 0, "the serving revision is not stopped");
    assert.deepEqual(runningFor(driver, owner), [first.id]);
    assert.deepEqual(driver.prepared, [first.id], "the refused candidate is never prepared");
    assert.equal(
      required((await fixture.activePointer(owner)).rows[0]).active_revision_id,
      first.id,
    );
    const { error } = await fixture.deploymentStatus(owner, replacement);
    assert.equal(error?.code, "SANDBOX_WORKLOAD_IMMUTABLE");
  },
);

// The comparison reads the Sandbox gateway. While that read fails, the Worker must not stop the
// predecessor: the Agent keeps serving, and the redeploy continues when the gateway answers.
revisionTest(
  "a redeploy keeps its predecessor running while the retained workload cannot be read",
  async (fixture) => {
    const owner = await fixture.agent("retained-unread", { executionMode: "dedicated" });
    const driver = drainingExclusiveCompute(fixture, { drainMs: 500 });
    // Each entry is the number of predecessor stop calls when the Worker asked for the redeploy.
    const stopsWhenAsked: number[] = [];
    await fixture.start({
      ...driver.compute,
      async verifyRetainedWorkload() {
        // Until the redeploy passes this check, only the predecessor was prepared.
        stopsWhenAsked.push(
          driver.prepared.reduce((calls, id) => calls + driver.stopCalls({ id }), 0),
        );
        if (stopsWhenAsked.length === 1) {
          throw new TransientDependencyError(
            "sandbox_gateway",
            "unavailable",
            "The Sandbox gateway is unavailable.",
          );
        }
      },
    });
    const first = await fixture.revision(owner, 1);
    await fixture.work(first, "succeeded");
    const replacement = await fixture.revision(owner, 2);
    await fixture.work(replacement, "succeeded", 30_000);
    // The Worker asked before any stop, and asked again because the first read stopped nothing.
    assert.deepEqual(stopsWhenAsked.slice(0, 2), [0, 0]);
    assert.deepEqual(driver.overlaps, []);
    assert.deepEqual(driver.harnessStops, [first.id]);
    assert.equal(required(await fixture.currentAgent(owner)).activeRevisionId, replacement.id);
  },
);

// Finding 1107: a yielded redeploy whose worker crashes on its last attempt is not ended by lease
// recovery in SQL, which would leave the predecessor's Harness and workspace with no Gateway and
// nothing to stop them. Recovery grants one more attempt, and that pass finishes the stop.
for (const refused of [false, true]) {
  test(
    refused
      ? "a yielded redeploy refused on the extra attempt after its last claim expired finishes its predecessor stop"
      : "a yielded redeploy whose last claim expires gets one more attempt, which finishes its predecessor stop",
    { ...requiresPostgres, timeout: 60_000 },
    async (context) => {
      const fixture = await setup(context, { maxAttempts: 1 });
      const { owner, driver, first, replacement } = await yieldedRedeploy(
        fixture,
        `drain-predecessor-crash-${refused}`,
        { drainMs: 8_000 },
      );
      // The worker dies during the deployment's last (only) attempt; its claim expires.
      await fixture.stop();
      const stoppingAtMs = await persistedPredecessorStoppingAtMs(
        fixture,
        owner,
        first,
        replacement,
      );
      await fixture.observerPool.query(
        `UPDATE occ.controller_work
         SET state = 'claimed', attempt_count = 1,
           claim_token = COALESCE(claim_token, gen_random_uuid()),
           lease_expires_at = clock_timestamp() - interval '1 second'
         WHERE idempotency_key = $1`,
        [replacement.idempotencyKey],
      );
      const queue = new fixture.PostgresWorkQueue(fixture.observerPool, {
        leaseDurationMs: 30_000,
        maxAttempts: 1,
        random: () => 0,
      });
      await queue.recoverStale();
      const row = await fixture.observerPool.query(
        "SELECT state, attempt_count FROM occ.controller_work WHERE idempotency_key = $1",
        [replacement.idempotencyKey],
      );
      assert.deepEqual(row.rows[0], { state: "queued", attempt_count: 0 });
      if (refused) {
        await denyDeploy(fixture, owner);
      }
      const events: WorkerEvent[] = [];
      await fixture.start(driver.compute, {
        emit: (event) => events.push(checkedWorkerEvent(event)),
      });
      if (refused) {
        await assertWorkEnds(fixture, replacement, "failed_permanent", "AUTHORIZATION_DENIED");
      } else {
        await assertWorkEnds(fixture, replacement, "succeeded", "REVISION_ACTIVATED");
      }
      // A fresh Worker has no deployment timing cache. Its terminal line still reports the time
      // that the prior Worker committed, including when it resumes the stop to finish a refusal.
      const passes = await completedPasses(events, replacement, refused ? "permanent" : "success");
      assert.equal(required(passes.at(-1)).predecessorStoppingAtMs, stoppingAtMs);
      // Hard invariant: the predecessor's Harness stopped once, before anything prepared the
      // replacement, and no Harness is left without its Gateway.
      assert.deepEqual(driver.overlaps, []);
      assert.deepEqual(driver.harnessStops, [first.id]);
      assert.deepEqual(runningFor(driver, owner), refused ? [] : [replacement.id]);
      assert.equal(
        required((await fixture.activePointer(owner)).rows[0]).active_revision_id,
        refused ? first.id : replacement.id,
      );
    },
  );
}

/**
 * A dedicated first deployment that runs (it holds the Agent's Gateway) but never becomes ready,
 * so OCC never selects it, beside another Agent's deployment that keeps Work due. `start` holds
 * worker options.
 */
async function unselectedVersion(
  fixture: Fixture,
  label: string,
  { drainMs, start = {} }: { drainMs: number; start?: Parameters<Fixture["start"]>[1] },
) {
  const owner = await fixture.agent(label, { executionMode: "dedicated" });
  const driver = drainingExclusiveCompute(fixture, { drainMs });
  const events: (WorkerEvent & { at: number })[] = [];
  await fixture.start(driver.compute, {
    ...start,
    emit: (event) => events.push(checkedWorkerEvent({ ...event, at: Date.now() })),
  });
  const busyOwner = await fixture.agent(`${label}-busy`);
  driver.busy.add(busyOwner.id);
  const busy = await fixture.revision(busyOwner, 1);
  driver.busy.add(owner.id);
  return { owner, driver, events, busy };
}

function pendingPass<T extends WorkerEvent>(
  events: readonly T[],
  work: { idempotencyKey: string },
) {
  return workPasses(events, work).find(({ outcome }) => outcome === "pending");
}

// Finding 3080: a superseded, inactive dedicated version stops its own runtime (finding 3075).
// When it holds the Gateway with a turn in flight, that stop waits for the Gateway's drain. It
// now yields to due Work like the newer version's sweep, instead of holding the serial worker
// (every Agent's work) for the whole drain. Here the newer version's sweep starts the drain and
// yields under load (or the older version's own pass starts it first); the older version's own
// pass then yields as SUPERSEDED_STOP_YIELDED. That is not PREDECESSOR_STOP_YIELDED, whose later
// pass would stop every earlier version, which this stop never swept. A later pass finishes the
// stop once the drain is over, and the older version ends superseded.
revisionTest(
  "a superseded inactive version's own stop yields during its Gateway drain, then finishes before it ends superseded",
  async (fixture) => {
    const { owner, driver, events, busy } = await unselectedVersion(fixture, "drain-superseded", {
      drainMs: 8_000,
    });
    const older = await fixture.revision(owner, 1);
    await waitFor("the older version's unready pass", async () => pendingPass(events, older));
    driver.busy.delete(owner.id);
    driver.busy.add(older.id);
    const newer = await fixture.revision(owner, 2);
    const yielded = await waitFor("the older version's pass after the newer admission", async () =>
      workPasses(events, older).find(
        ({ code }) =>
          code !== undefined &&
          ["SUPERSEDED_STOP_YIELDED", "REVISION_SUPERSEDED", "PREDECESSOR_STOP_YIELDED"].includes(
            code,
          ),
      ),
    );
    assert.equal(yielded.code, "SUPERSEDED_STOP_YIELDED");
    assert.equal(yielded.outcome, "pending");
    // Deployment status says what the older version waits for.
    const waiting = await fixture.deploymentStatus(owner, older);
    assert.equal(waiting.progress?.lastAttempt?.code, "SUPERSEDED_STOP_YIELDED");
    // The other Agent's deployment runs while the older version's drain is still pending.
    await waitFor(
      "another Agent's pass after the older version's yield",
      async () =>
        workPasses(events, busy).find(({ at }) => at > yielded.at) ??
        (driver.stoppedAt(older)?.harness === undefined ? undefined : null),
    );
    await assertWorkEnds(fixture, older, "succeeded", "REVISION_SUPERSEDED");
    await fixture.work(newer, "succeeded", 30_000);
    const harness = required(driver.stoppedAt(older)?.harness);
    assert.ok(
      workPasses(events, busy).some(({ at }) => at > yielded.at && at < harness),
      "another Agent's work ran during the older version's drain",
    );
    // Hard invariants: the older version's Harness stopped once, after the drain, and the newer
    // version was prepared only after it; the older version was never selected.
    assert.deepEqual(driver.overlaps, []);
    assert.deepEqual(driver.harnessStops, [older.id]);
    assert.deepEqual(runningFor(driver, owner), [newer.id]);
    assert.deepEqual([...driver.pointers], [null]);
    assert.equal(required(await fixture.currentAgent(owner)).activeRevisionId, newer.id);
    // The yields are throttled like a stopped Agent's, refund their attempt, and the completion
    // carries their count.
    const passes = (await completedPasses(events, older)).filter(({ at }) => at >= yielded.at);
    assert.ok(passes.every(({ code }) => code !== "DEPENDENCY_UNAVAILABLE"));
    assert.deepEqual(required(passes[0]).stopYields, 1);
    const lastPass = required(passes.at(-1));
    assert.equal(lastPass.code, "REVISION_SUPERSEDED");
    assert.ok(required(lastPass.stopYields) >= 1, JSON.stringify(lastPass));
    assert.deepEqual(
      [...new Set(passes.slice(0, -1).map(({ code }) => code))],
      ["SUPERSEDED_STOP_YIELDED"],
    );
  },
);

// Work past the convergence deadline keeps the full bounded wait, as a stopped Agent's stop does
// (finding 1088): a drain that never ends could otherwise defer it forever. The older version's
// work is older than the restarted worker's deadline; the newer version is refused before its
// sweep, so only the older version's own pass stops it. That pass waits out the drain: no other
// Agent's work runs meanwhile, and the stop runs once.
revisionTest(
  "a superseded inactive version past the convergence deadline waits out its Gateway drain",
  async (fixture) => {
    const { owner, driver, events, busy } = await unselectedVersion(
      fixture,
      "drain-superseded-late",
      {
        drainMs: 3_000,
        start: { convergenceTimeoutMs: 3_600_000 },
      },
    );
    const older = await fixture.revision(owner, 1, { workAge: "600 seconds" });
    await waitFor("the older version's unready pass", async () => pendingPass(events, older));
    // The worker restarts. A pass it was running when it stopped keeps its claim until the lease
    // ends; expire those claims, as after a crash, so both Agents' work is due again at once.
    await fixture.stop();
    await fixture.observerPool.query(
      `UPDATE occ.controller_work SET lease_expires_at = clock_timestamp() - interval '1 second'
       WHERE namespace_id = $1 AND state = 'claimed'`,
      [fixture.namespace.id],
    );
    const refused = await fixture.revision(owner, 2, {
      harness: { ...fixture.productionHarness, mode: "dedicated", version: "0.0.0-unapproved" },
    });
    const restartedAt = Date.now();
    await fixture.start(driver.compute, {
      convergenceTimeoutMs: 300_000,
      emit: (event) => events.push(checkedWorkerEvent({ ...event, at: Date.now() })),
    });
    await assertWorkEnds(fixture, refused, "failed_permanent", "HARNESS_DESCRIPTOR_MISMATCH");
    await assertWorkEnds(fixture, older, "succeeded", "REVISION_SUPERSEDED");
    const { started, harness: stoppedHarness } = required(driver.stoppedAt(older));
    const harness = required(stoppedHarness);
    assert.ok(started > restartedAt);
    assert.equal(driver.stopCalls(older), 1);
    assert.deepEqual(driver.harnessStops, [older.id]);
    assert.deepEqual(runningFor(driver, owner), []);
    const codes = workPasses(events, older)
      .filter(({ at }) => at > restartedAt)
      .map(({ code }) => code);
    assert.deepEqual(codes, ["REVISION_SUPERSEDED"]);
    // The other Agent's young deployment stayed due, yet none of its passes ended during the
    // drain: the serial worker waited for it.
    await waitFor("another Agent's pass after the drain", async () =>
      workPasses(events, busy).find(({ at }) => at > harness),
    );
    assert.ok(
      !workPasses(events, busy).some(({ at }) => at > started && at < harness),
      "no other work ran during the drain",
    );
  },
);
