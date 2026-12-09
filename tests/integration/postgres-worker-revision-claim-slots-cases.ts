import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  gatewayStartupSourceDelivery,
  installTokenServiceDriver,
} from "../../apps/controller/src/composition/token-service.ts";
import {
  ControllerWorker,
  type ControllerWorkerOptions,
} from "../../apps/controller/src/worker.ts";
import type { ComputeDriver } from "../../packages/contracts/src/index.ts";
import { OpenClawController } from "../../packages/occ/src/index.ts";
import { createTestConfigurationDriver } from "../helpers/configuration-driver.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import { createTestKubernetesComputeDriver } from "../helpers/kubernetes-compute.ts";
import { createBackendWorkerDrivers } from "../helpers/postgres-backend-runtime.mjs";
import type { createWorkerRevisionFixtures } from "../helpers/postgres-worker-revision-fixture.mjs";
import { completedPasses } from "../helpers/postgres-worker-revision-queue.ts";
import { waitFor } from "../helpers/wait-for.ts";
import { auditEvent } from "./postgres-namespace-iam-fixture.ts";
import { seedActiveAndFailedNativeExposureRevisions } from "./postgres-worker-harness-exposure-queue-cases.ts";

type Setup = ReturnType<typeof createWorkerRevisionFixtures>["setup"];
type WorkerEvent = Parameters<NonNullable<ControllerWorkerOptions["emit"]>>[0];

// These cases run the real worker loop with `concurrency` above 1 against PostgreSQL and a test
// Compute Driver. They prove how the loop schedules and isolates passes, not that a real Compute
// Driver tolerates overlapping calls.

// With `concurrency` above 1 the worker runs one pass for each of several Agents at the same
// time, so a burst of deployments no longer waits for one serial loop. One Agent still has one
// pass at a time: the queue grants its next claim only after the current one ends.
export async function overlapPassesAcrossAgents(context: TestContext, setup: Setup) {
  const slots = 3;
  const fixture = await setup(context);
  const deployments: Awaited<ReturnType<typeof fixture.revision>>[] = [];
  for (let index = 0; index < slots; index += 1) {
    deployments.push((await fixture.admitInitialRevision(`slot-${index}`)).candidate);
  }
  const preparing = new Map<string, number>();
  const calls = new Map<string, number>();
  let widest = 0;
  let agentOverlapped = false;
  const everySlotPreparing = Promise.withResolvers<void>();
  const compute: ComputeDriver = {
    ...fixture.compute,
    async prepareRevision(revision, revisionContext) {
      const own = (preparing.get(revision.agentId) ?? 0) + 1;
      preparing.set(revision.agentId, own);
      agentOverlapped ||= own > 1;
      widest = Math.max(widest, preparing.size);
      if (preparing.size === slots) {
        everySlotPreparing.resolve();
      }
      try {
        // Each first pass stays in Compute until every slot has one there. A serial worker
        // never fills the slots: its first pass gives up, and the assertion below fails.
        await Promise.race([everySlotPreparing.promise, delay(5_000, undefined, { ref: false })]);
        everySlotPreparing.resolve();
        const call = (calls.get(revision.id) ?? 0) + 1;
        calls.set(revision.id, call);
        const observation = await fixture.compute.prepareRevision(revision, revisionContext);
        // The first pass ends pending, so the worker claims each Agent's Work a second time
        // while the other Agents' passes are still being claimed.
        return call === 1 ? { ...observation, ready: false } : observation;
      } finally {
        if (own === 1) {
          preparing.delete(revision.agentId);
        } else {
          preparing.set(revision.agentId, own - 1);
        }
      }
    },
  };
  const events: WorkerEvent[] = [];
  await fixture.start(compute, {
    concurrency: slots,
    pool: fixture.createWorkerPool(slots + 1),
    emit: (event) => events.push(event),
  });
  await Promise.all(deployments.map((candidate) => fixture.work(candidate, "succeeded")));
  assert.ok(
    events.some((event) => event.event === "worker.started" && event.concurrency === slots),
    "worker.started must report concurrency above 1",
  );
  assert.ok(
    events.some(
      (event) =>
        event.event === "worker.experimental-concurrency-warning" && event.concurrency === slots,
    ),
    "development worker above concurrency 1 must emit worker.experimental-concurrency-warning",
  );
  assert.equal(widest, slots, "every slot ran a pass for a different Agent at the same time");
  assert.equal(agentOverlapped, false, "one Agent never had two passes at the same time");
  for (const candidate of deployments) {
    assert.equal(calls.get(candidate.id), 2, "each deployment was prepared on two passes");
    const pointer = await fixture.activePointer({ id: candidate.agentId });
    assert.equal(pointer.rows[0]?.active_revision_id, candidate.id);
  }
}

// Each pass decides from its own record. Before claim slots, the worker kept that record in fields
// of its own: an overlapping pass would overwrite them, and a pass would then describe, refuse or
// stop a candidate from another pass's evidence.
export async function keepOverlappingPassEvidenceApart(context: TestContext, setup: Setup) {
  const steadyPreparing = Promise.withResolvers<void>();
  const failureLogged = Promise.withResolvers<void>();
  // Register before setup(context): node:test runs context.after hooks FIFO, so held Compute calls
  // must be released before fixture teardown awaits worker.stop().
  context.after(() => {
    steadyPreparing.resolve();
    failureLogged.resolve();
  });
  const fixture = await setup(context);
  const failing = await fixture.admitInitialRevision("lane-failing");
  const steadyOwner = await fixture.agent("lane-steady");
  const events: WorkerEvent[] = [];
  let steady: Awaited<ReturnType<typeof fixture.revision>> | undefined;
  let failed = false;
  const compute: ComputeDriver = {
    ...fixture.compute,
    async prepareRevision(revision, revisionContext) {
      if (revision.id === failing.candidate.id && !failed) {
        failed = true;
        // This pass has asked Compute to prepare its candidate. The other lane then claims a
        // second Agent's deployment and asks Compute to prepare that one, before this pass fails.
        steady = await fixture.revision(steadyOwner, 1);
        await steadyPreparing.promise;
        throw new Error("The cluster refused the candidate.");
      }
      if (revision.agentId === steadyOwner.id) {
        steadyPreparing.resolve();
        await failureLogged.promise;
      }
      return fixture.compute.prepareRevision(revision, revisionContext);
    },
    describePrepareRevisionFailure() {
      return { code: "KUBERNETES_PREPARATION_FAILED", stage: "prepare_revision" };
    },
  };
  await fixture.start(compute, {
    concurrency: 2,
    pool: fixture.createWorkerPool(3),
    emit: (event) => {
      events.push(event);
      if (event.event === "worker.compute-prepare-failed") {
        failureLogged.resolve();
      }
    },
  });
  await fixture.work(failing.candidate, "succeeded");
  assert.ok(steady, "the second Agent's deployment was admitted during the first pass");
  await fixture.work(steady, "succeeded");
  const diagnostics = events.filter(({ event }) => event === "worker.compute-prepare-failed");
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0]?.revisionId, failing.candidate.id);
  // The failed pass reports its own preparation, not the other lane's later one.
  assert.equal(diagnostics[0]?.candidatePreparationReached, true);
}

// Compute ends an optional in-pass wait early when other Work could be claimed (D221). An idle
// slot claims that Work itself, so the wait runs on; it ends when every slot is busy with
// claimable work (ignoring fenced rows), when due Namespace lifecycle work waits in the asking
// Agent's Namespace, or when a maintenance sweep hold is active.
export async function endOptionalWaitsOnlyWhenEverySlotIsBusy(context: TestContext, setup: Setup) {
  const { computeWorkWaiting } =
    await import("../../apps/controller/src/drivers/compute/operation-context.ts");
  const secondPreparing = Promise.withResolvers<void>();
  const releaseSecond = Promise.withResolvers<void>();
  // Register before setup(context) so FIFO context.after hooks release held calls before worker.stop().
  context.after(() => {
    secondPreparing.resolve();
    releaseSecond.resolve();
  });
  const fixture = await setup(context);
  const first = await fixture.admitInitialRevision("slot-waiting");
  const secondOwner = await fixture.agent("slot-claimed");
  const thirdOwner = await fixture.agent("slot-queued");
  const holdOwner = await fixture.agent("slot-sweep-hold");
  let second: Awaited<ReturnType<typeof fixture.revision>> | undefined;
  let secondFollowUp: Awaited<ReturnType<typeof fixture.revision>> | undefined;
  let third: Awaited<ReturnType<typeof fixture.revision>> | undefined;
  let endedDuringSweepHold = false;
  let wait:
    | {
        endedForDueNamespaceLifecycle: boolean;
        endedForIdleSlot: boolean;
        endedWhileNothingQueued: boolean;
        endedForFencedBacklog: boolean;
      }
    | undefined;
  let secondStarted = false;
  const compute: ComputeDriver = {
    ...fixture.compute,
    async prepareRevision(revision, revisionContext) {
      if (revision.agentId === secondOwner.id && !secondStarted) {
        secondStarted = true;
        secondPreparing.resolve();
        await releaseSecond.promise;
        return fixture.compute.prepareRevision(revision, revisionContext);
      }
      if (revision.agentId === holdOwner.id && !endedDuringSweepHold) {
        // Slot 2 is free and no other Work is queued; once sweepHoldMinIntervalMs elapses,
        // the dispatcher enters a sweep hold and optional waits must yield immediately.
        endedDuringSweepHold = await waitFor(
          "the active sweep hold to end an optional wait even with a free slot",
          async () => ((await computeWorkWaiting()) ? true : undefined),
          3_000,
        );
        return fixture.compute.prepareRevision(revision, revisionContext);
      }
      if (revision.id !== first.candidate.id || wait !== undefined) {
        return fixture.compute.prepareRevision(revision, revisionContext);
      }
      // While slot 2 is still free, a due Namespace lifecycle row in the asking Agent's Namespace
      // cannot use the free slot while this Agent holds it, so optional waits must yield promptly.
      const nsLifecycleKey = `namespace-wait-yield-${first.candidate.namespaceId}`;
      await fixture.state.transactWithQueue(async (_unit, queue) => {
        await queue.enqueue({
          idempotencyKey: nsLifecycleKey,
          namespaceId: first.candidate.namespaceId,
          namespaceTarget: "ready",
          actorId: fixture.actor.id,
          availableAt: new Date(0),
        });
      });
      const endedForDueNamespaceLifecycle = await computeWorkWaiting();
      await fixture.observerPool.query(
        "UPDATE occ.controller_work SET available_at = clock_timestamp() + interval '60 seconds' WHERE idempotency_key = $1",
        [nsLifecycleKey],
      );
      // The first Agent's pass waits, as for its node to pair. A second Agent deploys: the idle
      // slot claims that Work, so the wait is never asked to end for it.
      second = await fixture.revision(secondOwner, 1);
      let endedForIdleSlot = false;
      while (!secondStarted) {
        endedForIdleSlot ||= await computeWorkWaiting();
        await delay(5);
      }
      await secondPreparing.promise;
      // Both slots are busy, and no other Work is queued.
      const endedWhileNothingQueued = await computeWorkWaiting();
      // Queue another revision for the already-claimed second Agent: it is fenced behind slot 2,
      // so optional waits must ignore it even though every slot is busy.
      secondFollowUp = await fixture.revision(secondOwner, 2);
      const endedForFencedBacklog = await computeWorkWaiting();
      wait = {
        endedForDueNamespaceLifecycle,
        endedForIdleSlot,
        endedWhileNothingQueued,
        endedForFencedBacklog,
      };
      // A third Agent deploys while both slots are busy: its Work is claimable, so the wait ends.
      third = await fixture.revision(thirdOwner, 1);
      await waitFor("the wait to end for Work that no slot can claim", async () =>
        (await computeWorkWaiting()) ? true : undefined,
      );
      releaseSecond.resolve();
      return fixture.compute.prepareRevision(revision, revisionContext);
    },
  };
  await fixture.start(compute, {
    concurrency: 2,
    sweepHoldMinIntervalMs: 800,
    pool: fixture.createWorkerPool(3),
  });
  await fixture.work(first.candidate, "succeeded");
  assert.ok(
    second && secondFollowUp && third,
    "the later deployments were admitted during the first pass",
  );
  await Promise.all([fixture.work(secondFollowUp, "succeeded"), fixture.work(third, "succeeded")]);
  // With all earlier work drained and slot 2 free, admit one pass to observe sweep-hold yielding.
  const holdRevision = await fixture.revision(holdOwner, 1);
  await fixture.work(holdRevision, "succeeded");
  assert.deepEqual(
    { ...wait, endedDuringSweepHold },
    {
      endedForDueNamespaceLifecycle: true,
      endedForIdleSlot: false,
      endedWhileNothingQueued: false,
      endedForFencedBacklog: false,
      endedDuringSweepHold: true,
    },
  );
}

// A graceful shutdown aborts the pass of every slot and joins them all before it closes the
// worker's dependencies. Each interrupted Work keeps its claim until the lease expires.
export async function interruptEverySlotOnShutdown(context: TestContext, setup: Setup) {
  const { currentComputeAbortSignal } =
    await import("../../apps/controller/src/drivers/compute/operation-context.ts");
  const slots = 2;
  const fixture = await setup(context);
  const deployments: Awaited<ReturnType<typeof fixture.revision>>[] = [];
  for (let index = 0; index < slots; index += 1) {
    deployments.push((await fixture.admitInitialRevision(`slot-stopping-${index}`)).candidate);
  }
  const events: WorkerEvent[] = [];
  const signals: AbortSignal[] = [];
  const everySlotPreparing = Promise.withResolvers<void>();
  await fixture.start(
    {
      ...fixture.compute,
      async prepareRevision() {
        const signal = currentComputeAbortSignal();
        assert.ok(signal, "the worker passes its abort signal into Compute preparation");
        signals.push(signal);
        if (signals.length === slots) {
          everySlotPreparing.resolve();
        }
        // Compute answers only once the worker aborts the call.
        await new Promise<void>((aborted) => {
          signal.addEventListener("abort", () => aborted(), { once: true });
        });
        throw new Error("Kubernetes request aborted by the worker");
      },
    } satisfies ComputeDriver,
    {
      concurrency: slots,
      pool: fixture.createWorkerPool(slots + 1),
      emit: (event) => events.push(event),
    },
  );
  await everySlotPreparing.promise;
  await fixture.stop();
  assert.deepEqual(
    signals.map(({ aborted }) => aborted),
    [true, true],
  );
  const interrupted = events.filter(({ event }) => event === "worker.pass-interrupted");
  assert.deepEqual(
    new Set(interrupted.map(({ workId }) => workId)),
    new Set(deployments.map(({ idempotencyKey }) => idempotencyKey)),
  );
  assert.equal(events.at(-1)?.event, "worker.stopped");
  assert.equal(events.filter(({ event }) => event === "worker.error").length, 0);
  for (const candidate of deployments) {
    await fixture.work(candidate, "claimed");
  }
}

// The sweeps (Harness exposure withdrawal, connection revocation, credential client cleanup)
// were written for a serial worker and call Compute outside every pass. With lanes they still
// never overlap a pass, and a saturated queue still gets its sweep step (finding 1695).
export async function runSweepsBetweenPasses(context: TestContext, setup: Setup) {
  const fixture = await setup(context);
  const { active, failed } = await seedActiveAndFailedNativeExposureRevisions(fixture);
  // Deployments queued before the worker starts keep every lane's claims busy.
  const busy: Awaited<ReturnType<typeof fixture.revision>>[] = [];
  for (let index = 0; index < 24; index += 1) {
    busy.push((await fixture.admitInitialRevision(`busy-${index}`)).candidate);
  }
  const events: (WorkerEvent & { event?: string; workId?: string; outcome?: string })[] = [];
  const withdrawals: { revisionId: string; passesInFlight: number }[] = [];
  let preparing = 0;
  let widest = 0;
  let withdrawalActive = false;
  let enteredDuringWithdrawal = 0;
  let callSequence = 0;
  let firstPrepareOrder: number | undefined;
  let firstWithdrawalOrder: number | undefined;
  await fixture.start(
    {
      ...fixture.compute,
      async prepareRevision(revision, revisionContext) {
        callSequence += 1;
        firstPrepareOrder ??= callSequence;
        if (withdrawalActive) {
          enteredDuringWithdrawal += 1;
        }
        preparing += 1;
        widest = Math.max(widest, preparing);
        try {
          await delay(20);
          return await fixture.compute.prepareRevision(revision, revisionContext);
        } finally {
          preparing -= 1;
        }
      },
      async withdrawHarnessExposure(revision) {
        callSequence += 1;
        firstWithdrawalOrder ??= callSequence;
        const before = preparing;
        enteredDuringWithdrawal = 0;
        withdrawalActive = true;
        try {
          // Long enough for a lane that is free to claim Work and reach Compute.
          await delay(100);
          withdrawals.push({
            revisionId: revision.id,
            passesInFlight: before + preparing + enteredDuringWithdrawal,
          });
        } finally {
          withdrawalActive = false;
        }
      },
    } satisfies ComputeDriver,
    {
      concurrency: 3,
      sweepHoldMinIntervalMs: 60,
      pool: fixture.createWorkerPool(4),
      emit: (event) => events.push(event),
    },
  );
  await Promise.all(busy.map((candidate) => completedPasses(events, candidate)));
  await waitFor("both listed exposures to be withdrawn", async () =>
    withdrawals.length >= 2 ? true : undefined,
  );
  assert.ok(widest > 1, "the lanes ran passes at the same time");
  assert.ok(
    firstWithdrawalOrder !== undefined &&
      firstPrepareOrder !== undefined &&
      firstWithdrawalOrder < firstPrepareOrder,
    `startup sweep must run before first dispatch (withdrawal #${firstWithdrawalOrder}, prepare #${firstPrepareOrder})`,
  );
  assert.deepEqual(
    withdrawals.map(({ passesInFlight }) => passesInFlight),
    [0, 0],
    "no pass ran while a sweep step called Compute",
  );
  assert.deepEqual(
    new Set(withdrawals.map(({ revisionId }) => revisionId)),
    new Set([active.id, failed.id]),
  );
  const indices = (name: string) =>
    events.flatMap(({ event }, index) => (event === name ? [index] : []));
  const secondWithdrawal = indices("worker.harness-exposure-withdrawn")[1];
  const lastCompletion = indices("worker.completed").at(-1);
  assert.ok(secondWithdrawal !== undefined && lastCompletion !== undefined);
  // The second step ran while Work was still queued, not on the idle pass after the queue drained.
  assert.ok(
    secondWithdrawal < lastCompletion,
    `second withdrawal at ${secondWithdrawal}, last pass at ${lastCompletion}`,
  );
}

async function createProvisioningControllerAndAuth(
  fixture: Awaited<ReturnType<Setup>>,
  compute: ComputeDriver,
  exactConfig: ReturnType<typeof createTestConfigurationDriver>,
): Promise<{
  readonly controller: OpenClawController;
  readonly harnessAuth: { readonly method: "credential_source"; readonly sourceId: string };
}> {
  const runtime = createBackendWorkerDrivers(compute, []);
  const driversWithTokenService = {
    ...runtime,
    computeDriver: compute,
    secretDriver: fixture.secretDriver,
    installation: {
      ...runtime.installation,
      drivers: {
        ...runtime.installation.drivers,
        configuration: { ...runtime.installation.drivers.configuration, id: exactConfig.id },
        token_service: { id: "occ", implementation: "occ/token-service", configuration: {} },
      },
    },
  };
  const controller = new OpenClawController(fixture.installation, {
    state: fixture.state,
    gatewayStartupSourceDelivery: gatewayStartupSourceDelivery(driversWithTokenService),
  });
  const iam = fixture.controller.selectedDriver("iam");
  controller.registerDriver(iam);
  controller.selectDriver("iam", iam.id);
  controller.registerDriver(exactConfig);
  controller.selectDriver("configuration", exactConfig.id);
  controller.registerDriver(compute);
  controller.selectDriver("compute", compute.id);
  controller.registerDriver(fixture.secretDriver);
  controller.selectDriver("secret", fixture.secretDriver.id);
  await installTokenServiceDriver(controller, driversWithTokenService, fixture.state);
  const enrolled = await controller.createManagedCredentialSource(
    fixture.actor.id,
    fixture.namespace.id,
    {
      type: "static",
      name: `prov-key-${randomUUID()}`,
      lifecycleConfig: { settings: {} },
      providerPreset: "openai",
      secret: "worker-fixture-key",
    },
    (ref, phase) => ({
      ...auditEvent(
        fixture.installation.id,
        fixture.namespace.id,
        fixture.actor.id,
        "openclaw.credential_sources.create",
        ref,
      ),
      ...(phase ? { details: { phase } } : {}),
    }),
  );
  return {
    controller,
    harnessAuth: { method: "credential_source", sourceId: enrolled.id },
  };
}

function createInMemoryProvisioningCompute(
  id: string,
  base: ComputeDriver,
  overrides: Partial<ComputeDriver> = {},
): ComputeDriver {
  const driver = createTestKubernetesComputeDriver(id, { gatewayRuntime: true });
  const target = driver as unknown as Record<string, unknown>;
  for (const method of [
    "ensureNamespace",
    "deleteNamespace",
    "prepareRevision",
    "activateRevision",
    "stopRevision",
    "retireRevision",
  ] as const) {
    const fn = base[method];
    if (typeof fn === "function") {
      target[method] = fn.bind(base);
    }
  }
  target.preflight = async () => ({ warnings: [] });
  target.checkHealth = async () => ({ healthy: true });
  target.activateRevision = async () => ({ ready: true });
  target.provisionAgentRuntimeCredentials = async () => ({ transportConfigured: true });
  target.getAgentRuntimeCredentialStatus = async () => ({ transportConfigured: true });
  target.deleteAgentRuntimeCredentials = async () => {};
  Object.assign(target, overrides);
  return driver;
}

// Namespace lifecycle work and Agent work in the same Namespace must never overlap across lanes,
// even while sibling Agents in that Namespace run concurrently.
export async function fenceNamespaceAndAgentPassesInSameNamespace(
  context: TestContext,
  setup: Setup,
) {
  const namespaceEntered = Promise.withResolvers<void>();
  const releaseNamespace = Promise.withResolvers<void>();
  // Register before setup(context) so FIFO context.after hooks release held calls before worker.stop().
  context.after(() => {
    namespaceEntered.resolve();
    releaseNamespace.resolve();
  });
  const fixture = await setup(context);
  const exactConfig = createTestConfigurationDriver({
    id: "provisioning-fence-config",
    exact: true,
  });
  fixture.controller.registerDriver(exactConfig);
  fixture.controller.selectDriver("configuration", exactConfig.id);
  const provisioningCompute = createInMemoryProvisioningCompute(
    "provisioning-fence-compute",
    fixture.compute,
  );
  fixture.controller.registerDriver(provisioningCompute);
  fixture.controller.selectDriver("compute", provisioningCompute.id);
  const first = await fixture.admitInitialRevision("ns-fence-agent-1", {
    revision: {
      compute: {
        id: provisioningCompute.id,
        implementation: provisioningCompute.implementation,
      },
    },
  });
  const second = await fixture.admitInitialRevision("ns-fence-agent-2", {
    revision: {
      compute: {
        id: provisioningCompute.id,
        implementation: provisioningCompute.implementation,
      },
    },
  });
  const namespaceKey = `namespace:${fixture.namespace.id}:reconcile:ready:fence-check`;
  await fixture.state.transactWithQueue(async (_unit, queue) => {
    await queue.enqueue({
      idempotencyKey: namespaceKey,
      namespaceId: fixture.namespace.id,
      namespaceTarget: "ready",
      actorId: fixture.actor.id,
      availableAt: new Date(0),
    });
  });

  // Direct queue-level check with fenceNamespaceLifecycle: while sibling Agents in the same
  // Namespace claim concurrently, Namespace lifecycle work for that Namespace cannot be claimed
  // alongside them, a due Namespace lifecycle row pauses new Agent claims (anti-starvation), and
  // while Namespace lifecycle work holds a claim, sibling Agents stay blocked.
  const directQueue = new fixture.PostgresWorkQueue(fixture.workerPool, {
    leaseDurationMs: 5_000,
    maxAttempts: 5,
    controlPlaneAuditEnabled: false,
  });
  await fixture.observerPool.query(
    "UPDATE occ.controller_work SET available_at = clock_timestamp() + interval '60 seconds' WHERE idempotency_key = $1",
    [namespaceKey],
  );
  const firstClaim = await directQueue.claim({ fenceNamespaceLifecycle: true });
  assert.ok(firstClaim !== undefined);
  assert.equal(firstClaim.agentId, first.candidate.agentId);
  const secondClaim = await directQueue.claim({ fenceNamespaceLifecycle: true });
  assert.ok(secondClaim !== undefined);
  assert.equal(secondClaim.agentId, second.candidate.agentId);
  await fixture.observerPool.query(
    "UPDATE occ.controller_work SET available_at = to_timestamp(0) WHERE idempotency_key = $1",
    [namespaceKey],
  );
  assert.equal(
    await directQueue.claim({ fenceNamespaceLifecycle: true }),
    undefined,
    "Namespace lifecycle work must stay blocked while sibling Agents in the same Namespace hold claims",
  );
  await directQueue.defer(
    firstClaim,
    { code: "DEFER_1" },
    { delayMs: 60_000, recordEvidence: false },
  );
  await directQueue.defer(
    secondClaim,
    { code: "DEFER_2" },
    { delayMs: 60_000, recordEvidence: false },
  );

  // Anti-starvation check: even when both Agent rows are also due, a due Namespace lifecycle row
  // pauses new Agent claims and claims first.
  await fixture.observerPool.query(
    "UPDATE occ.controller_work SET available_at = to_timestamp(0) WHERE idempotency_key IN ($1, $2)",
    [first.candidate.idempotencyKey, second.candidate.idempotencyKey],
  );
  const namespaceClaim = await directQueue.claim({ fenceNamespaceLifecycle: true });
  assert.ok(namespaceClaim !== undefined);
  assert.equal(
    namespaceClaim.idempotencyKey,
    namespaceKey,
    "due Namespace lifecycle work must claim ahead of queued Agent work in the same Namespace",
  );
  assert.equal(
    await directQueue.claim({ fenceNamespaceLifecycle: true }),
    undefined,
    "Agent work must stay blocked while Namespace lifecycle work holds a claim",
  );
  await directQueue.defer(
    namespaceClaim,
    { code: "DEFER_NS" },
    { delayMs: 1, recordEvidence: false },
  );

  // Provisioning (`work_kind = 'provisioning'`) fences only against its own Agent
  // (`occ.agent_provisioning_work.agent_id`), never blocking or starving unrelated sibling Agents
  // in the same Namespace.
  const { controller: provisioningController, harnessAuth } =
    await createProvisioningControllerAndAuth(fixture, provisioningCompute, exactConfig);
  const provisioned = await provisioningController.provisionAgent(fixture.actor.id, {
    requestId: `req-fence-${randomUUID()}`,
    namespaceId: fixture.namespace.id,
    name: "prov-no-stall",
    executionMode: "dedicated",
    development: true,
    harnessAuth,
    configuration: {
      kind: "agent",
      values: createHarnessConfiguration("codex", "gpt-5"),
    },
  });
  const provisioningKey = provisioned.provisioning.workId;
  await fixture.observerPool.query(
    "UPDATE occ.controller_work SET available_at = clock_timestamp() + interval '60 seconds' WHERE idempotency_key = $1",
    [namespaceKey],
  );
  await fixture.observerPool.query(
    "UPDATE occ.controller_work SET available_at = to_timestamp(0) WHERE idempotency_key = $1",
    [provisioningKey],
  );
  await fixture.observerPool.query(
    "UPDATE occ.controller_work SET available_at = to_timestamp(1) WHERE idempotency_key IN ($1, $2)",
    [first.candidate.idempotencyKey, second.candidate.idempotencyKey],
  );
  const provisioningClaim = await directQueue.claim({ fenceNamespaceLifecycle: true });
  assert.ok(provisioningClaim !== undefined);
  assert.equal(provisioningClaim.idempotencyKey, provisioningKey);
  // While provisioning is claimed, an unrelated sibling Agent in the same Namespace stays claimable.
  const siblingClaim = await directQueue.claim({ fenceNamespaceLifecycle: true });
  assert.ok(
    siblingClaim !== undefined && siblingClaim.agentId !== undefined,
    "unrelated sibling Agent must stay claimable while provisioning holds a claim",
  );
  await directQueue.defer(
    siblingClaim,
    { code: "DEFER_SIBLING" },
    { delayMs: 1, recordEvidence: false },
  );
  await directQueue.defer(
    provisioningClaim,
    { code: "DEFER_PROV" },
    { delayMs: 1, recordEvidence: false },
  );
  // End-to-end worker check: create a real `provisioning` Namespace with a queued draft Agent
  // deletion in that same Namespace (`deleteAgent` ignores `namespace.status`). Hold the first
  // `ensureNamespace` Driver call past claim lease expiry and recovery to prove both active
  // Namespace/Agent exclusion and post-lease-loss Namespace settling exclusion (AC-4), while
  // sibling Agents in `fixture.namespace` still overlap concurrently.
  const provNamespace = await fixture.controller.createNamespace(fixture.actor.id, {
    name: `ns-fence-prov-${randomUUID()}`,
  });
  const provConfig = await provisioningController.createConfiguration(fixture.actor.id, {
    namespaceId: provNamespace.id,
    kind: "agent",
    values: { model: "openclaw-default" },
  });
  const provAgent = await provisioningController.createAgent(fixture.actor.id, {
    namespaceId: provNamespace.id,
    name: `prov-draft-${randomUUID()}`,
    configurationId: provConfig.id,
    executionMode: "embedded",
  });
  await provisioningController.deleteAgent(fixture.actor.id, provNamespace.id, provAgent.id);
  const provNsWorkRows = await fixture.observerPool.query<{ idempotency_key: string }>(
    "SELECT idempotency_key FROM occ.controller_work WHERE namespace_id = $1 AND namespace_target = 'ready'",
    [provNamespace.id],
  );
  const provNsWorkKey = provNsWorkRows.rows[0]?.idempotency_key;
  assert.ok(typeof provNsWorkKey === "string");
  const provDeleteWorkRows = await fixture.observerPool.query<{ idempotency_key: string }>(
    "SELECT idempotency_key FROM occ.controller_work WHERE namespace_id = $1 AND agent_id = $2",
    [provNamespace.id, provAgent.id],
  );
  const provDeleteWorkKey = provDeleteWorkRows.rows[0]?.idempotency_key;
  assert.ok(typeof provDeleteWorkKey === "string");
  await fixture.observerPool.query(
    "UPDATE occ.controller_work SET available_at = to_timestamp(0) WHERE idempotency_key = ANY($1::text[])",
    [[namespaceKey, provNsWorkKey, provDeleteWorkKey]],
  );
  let ensureNamespaceCalls = 0;
  let inProvNamespace = 0;
  let deleteAgentCalls = 0;
  let inProvAgentDelete = 0;
  let agentCalls = 0;
  let inAgent = 0;
  let widestAgents = 0;
  let overlappedNamespaceAndAgent = false;
  const workerCompute = createInMemoryProvisioningCompute(
    "provisioning-fence-compute",
    fixture.compute,
    {
      async ensureNamespace(namespace) {
        if (namespace.id === provNamespace.id) {
          ensureNamespaceCalls += 1;
          const call = ensureNamespaceCalls;
          inProvNamespace += 1;
          overlappedNamespaceAndAgent ||= inProvAgentDelete > 0;
          try {
            if (call === 1) {
              namespaceEntered.resolve();
              await releaseNamespace.promise;
              throw new Error("delayed ensureNamespace settled after lease loss");
            }
            return await fixture.compute.ensureNamespace(namespace);
          } finally {
            inProvNamespace -= 1;
          }
        }
        return await fixture.compute.ensureNamespace(namespace);
      },
      async deleteAgentRuntimeCredentials(binding) {
        if (binding.namespace.id === provNamespace.id) {
          deleteAgentCalls += 1;
          inProvAgentDelete += 1;
          overlappedNamespaceAndAgent ||= inProvNamespace > 0;
          try {
            await delay(20);
          } finally {
            inProvAgentDelete -= 1;
          }
        }
      },
      async prepareRevision(revision, revisionContext) {
        agentCalls += 1;
        inAgent += 1;
        widestAgents = Math.max(widestAgents, inAgent);
        try {
          await delay(120);
          return await fixture.compute.prepareRevision(revision, revisionContext);
        } finally {
          inAgent -= 1;
        }
      },
    },
  );
  await fixture.start(workerCompute, {
    concurrency: 3,
    pool: fixture.createWorkerPool(4),
    transformDrivers: (drivers) => ({
      ...drivers,
      configurationDriver: exactConfig,
      installation: {
        ...drivers.installation,
        drivers: {
          ...drivers.installation.drivers,
          configuration: { ...drivers.installation.drivers.configuration, id: exactConfig.id },
          token_service: { id: "occ", implementation: "occ/token-service", configuration: {} },
        },
      },
    }),
  });
  try {
    await namespaceEntered.promise;
    const nsClaimed = await fixture.work({ idempotencyKey: provNsWorkKey }, "claimed");
    assert.ok(typeof nsClaimed.claim_token === "string");
    await fixture.expireClaim({ idempotencyKey: provNsWorkKey }, nsClaimed.claim_token);
    await waitFor("expired Namespace lifecycle claim to recover back to queued", async () => {
      const rows = await fixture.observerPool.query(
        "SELECT state FROM occ.controller_work WHERE idempotency_key = $1",
        [provNsWorkKey],
      );
      return rows.rows[0]?.state === "queued" ? true : undefined;
    });
    // Make both the recovered Namespace row and the Agent deletion row immediately due while
    // ensureNamespace call 1 is still settling.
    await fixture.observerPool.query(
      "UPDATE occ.controller_work SET available_at = to_timestamp(0) WHERE idempotency_key = ANY($1::text[])",
      [[provNsWorkKey, provDeleteWorkKey]],
    );
    await delay(180);
    assert.equal(
      ensureNamespaceCalls,
      1,
      "no second ensureNamespace call may start while call 1 is still settling",
    );
    assert.equal(
      deleteAgentCalls,
      0,
      "no Agent deletion may start in a Namespace while its lifecycle call is still settling",
    );
    const deleteRow = await fixture.observerPool.query<{ state: string }>(
      "SELECT state FROM occ.controller_work WHERE idempotency_key = $1",
      [provDeleteWorkKey],
    );
    assert.equal(deleteRow.rows[0]?.state, "queued");
    assert.equal(overlappedNamespaceAndAgent, false);
  } finally {
    releaseNamespace.resolve();
  }
  await Promise.all([
    fixture.work({ id: provNamespace.id, idempotencyKey: provNsWorkKey }, "succeeded"),
    waitFor("draft Agent deletion to finish after Namespace lifecycle settles", async () =>
      (await fixture.state.read((view) =>
        view.agents.findAgent(provNamespace.id, provAgent.id),
      )) === undefined
        ? true
        : undefined,
    ),
    fixture.work({ id: fixture.namespace.id, idempotencyKey: namespaceKey }, "succeeded"),
    fixture.work({ idempotencyKey: provisioningKey }, "succeeded"),
    fixture.work(first.candidate, "succeeded"),
    fixture.work(second.candidate, "succeeded"),
  ]);
  assert.ok(ensureNamespaceCalls >= 2, "Namespace lifecycle settled and completed on retry");
  assert.ok(deleteAgentCalls >= 1, "Agent deletion ran after Namespace lifecycle settled");
  assert.equal(
    overlappedNamespaceAndAgent,
    false,
    "Namespace lifecycle and Agent passes in the same Namespace must never overlap",
  );
  assert.ok(agentCalls >= 3, "sibling and provisioned Agent deployments ran in Compute");
  assert.ok(widestAgents >= 2, "sibling Agents in the same Namespace overlapped concurrently");
}

// Even after a pass's claim lease expires and the dispatcher recovers the stale claim, no other
// slot in the same worker may start a conflicting Driver call for that Agent until the delayed
// call settles.
export async function keepSettlingPassExclusiveAfterLeaseExpiry(
  context: TestContext,
  setup: Setup,
) {
  const firstEntered = Promise.withResolvers<void>();
  const releaseFirst = Promise.withResolvers<void>();
  // Register before setup(context) so FIFO context.after hooks release held calls before worker.stop().
  context.after(() => {
    firstEntered.resolve();
    releaseFirst.resolve();
  });
  const fixture = await setup(context);
  // Queue a fast first Agent alongside `target` while the dispatcher recovers stale claims.
  const fast = (await fixture.admitInitialRevision("settling-fast")).candidate;
  const target = (await fixture.admitInitialRevision("settling-agent")).candidate;

  let activeTargetCalls = 0;
  let overlapped = false;
  let targetCallCount = 0;
  await fixture.start(
    {
      ...fixture.compute,
      async prepareRevision(revision, revisionContext) {
        if (revision.id !== target.id) {
          return await fixture.compute.prepareRevision(revision, revisionContext);
        }
        targetCallCount += 1;
        const call = targetCallCount;
        activeTargetCalls += 1;
        overlapped ||= activeTargetCalls > 1;
        try {
          if (call === 1) {
            firstEntered.resolve();
            // Stay in Compute past lease expiry and stale-claim recovery until released.
            await releaseFirst.promise;
            throw new Error("delayed first pass settled after lease loss");
          }
          return await fixture.compute.prepareRevision(revision, revisionContext);
        } finally {
          activeTargetCalls -= 1;
        }
      },
    } satisfies ComputeDriver,
    {
      concurrency: 3,
      pool: fixture.createWorkerPool(4),
    },
  );

  try {
    await fixture.work(fast, "succeeded");
    await firstEntered.promise;
    // Expire the active claim directly so the dispatcher recovers and requeues it while call 1 settles.
    const claimed = await fixture.work(target, "claimed");
    assert.ok(typeof claimed.claim_token === "string");
    await fixture.expireClaim(target, claimed.claim_token);
    await waitFor("dispatcher to recover the expired claim back to queued", async () => {
      const rows = await fixture.observerPool.query(
        "SELECT state FROM occ.controller_work WHERE idempotency_key = $1",
        [target.idempotencyKey],
      );
      return rows.rows[0]?.state === "queued" ? true : undefined;
    });
    // Clear recovery's randomized backoff so the recovered row is immediately due while call 1 is held.
    await fixture.observerPool.query(
      "UPDATE occ.controller_work SET available_at = to_timestamp(0) WHERE idempotency_key = $1",
      [target.idempotencyKey],
    );
    // Also enqueue a due Namespace lifecycle row in target's Namespace: after target's SQL claim
    // was recovered to queued, only the settling-Agent exclusion prevents this row from running
    // concurrently with call 1.
    const settlingNsKey = `settling-agent-ns-fence-${target.namespaceId}`;
    await fixture.state.transactWithQueue(async (_unit, queue) => {
      await queue.enqueue({
        idempotencyKey: settlingNsKey,
        namespaceId: target.namespaceId,
        namespaceTarget: "ready",
        actorId: fixture.actor.id,
        availableAt: new Date(0),
      });
    });
    // Give the dispatcher several poll intervals to prove no slot reclaims the settling Agent
    // or starts Namespace lifecycle work in its Namespace early.
    await delay(180);
    assert.equal(
      targetCallCount,
      1,
      "no other slot may enter Compute while the prior pass is still settling",
    );
    const nsRow = await fixture.observerPool.query<{ state: string }>(
      "SELECT state FROM occ.controller_work WHERE idempotency_key = $1",
      [settlingNsKey],
    );
    assert.equal(
      nsRow.rows[0]?.state,
      "queued",
      "no Namespace lifecycle row may start while an Agent pass in that Namespace is settling",
    );
    assert.equal(overlapped, false);
  } finally {
    releaseFirst.resolve();
  }

  const settlingNsKey = `settling-agent-ns-fence-${target.namespaceId}`;
  await Promise.all([
    fixture.work(target, "succeeded"),
    fixture.work({ id: target.namespaceId, idempotencyKey: settlingNsKey }, "succeeded"),
  ]);
  assert.equal(overlapped, false, "conflicting calls for one Agent must never overlap");
  assert.ok(
    targetCallCount >= 2,
    "once the delayed call settled, another pass completed the deployment",
  );
}

// Delayed provisioning (`work_kind = 'provisioning'`) writes runtime credentials for an existing
// Agent. Deleting that Agent cancels provisioning; even after its claim lease expires and the
// dispatcher recovers the stale claim, Agent deletion in that Namespace must wait until the delayed
// provisioning Driver call settles so a late write cannot recreate credentials after deletion.
export async function keepCancelledProvisioningSettlingBeforeAgentDeletion(
  context: TestContext,
  setup: Setup,
) {
  const provisioningEntered = Promise.withResolvers<string>();
  const releaseProvisioning = Promise.withResolvers<void>();
  // Register before setup(context) so FIFO context.after hooks release held calls before worker.stop().
  context.after(() => {
    provisioningEntered.resolve("");
    releaseProvisioning.resolve();
  });
  const fixture = await setup(context, { leaseDurationMs: 400 });

  let activeProvisioning = 0;
  let targetAgentId: string | undefined;
  let deletionCalled = false;
  let overlapped = false;
  const exactConfig = createTestConfigurationDriver({
    id: "provisioning-settling-config",
    exact: true,
  });
  fixture.controller.registerDriver(exactConfig);
  fixture.controller.selectDriver("configuration", exactConfig.id);
  const compute = createInMemoryProvisioningCompute(
    "provisioning-settling-compute",
    fixture.compute,
    {
      async getAgentRuntimeCredentialStatus() {
        return { transportConfigured: false };
      },
      async provisionAgentRuntimeCredentials(binding, credentials) {
        if (binding.agent.name !== "prov-settling-target") {
          return (
            (await fixture.compute.provisionAgentRuntimeCredentials?.(binding, credentials)) ?? {
              transportConfigured: true,
            }
          );
        }
        targetAgentId = binding.agent.id;
        activeProvisioning += 1;
        provisioningEntered.resolve(binding.agent.id);
        try {
          await releaseProvisioning.promise;
          throw new Error("delayed provisioning settled after cancellation and lease loss");
        } finally {
          activeProvisioning -= 1;
        }
      },
      async deleteAgentRuntimeCredentials(binding) {
        if (targetAgentId !== undefined && binding.agent.id === targetAgentId) {
          overlapped ||= activeProvisioning > 0;
          deletionCalled = true;
        }
        await fixture.compute.deleteAgentRuntimeCredentials?.(binding);
      },
    },
  );
  fixture.controller.registerDriver(compute);
  fixture.controller.selectDriver("compute", compute.id);
  const fast = (
    await fixture.admitInitialRevision("prov-settling-fast", {
      revision: { compute: { id: compute.id, implementation: compute.implementation } },
    })
  ).candidate;
  const { controller: provisioningController, harnessAuth } =
    await createProvisioningControllerAndAuth(fixture, compute, exactConfig);
  const provisioned = await provisioningController.provisionAgent(fixture.actor.id, {
    requestId: `req-${randomUUID()}`,
    namespaceId: fixture.namespace.id,
    name: "prov-settling-target",
    executionMode: "dedicated",
    development: true,
    harnessAuth,
    configuration: {
      kind: "agent",
      values: createHarnessConfiguration("codex", "gpt-5"),
    },
  });
  const provisioningWorkKey = provisioned.provisioning.workId;

  await fixture.start(compute, {
    concurrency: 3,
    pool: fixture.createWorkerPool(4),
    transformDrivers: (drivers) => ({
      ...drivers,
      configurationDriver: exactConfig,
      installation: {
        ...drivers.installation,
        drivers: {
          ...drivers.installation.drivers,
          configuration: { ...drivers.installation.drivers.configuration, id: exactConfig.id },
          token_service: { id: "occ", implementation: "occ/token-service", configuration: {} },
        },
      },
    }),
  });

  let deletionWorkKey: string | undefined;
  try {
    await fixture.work(fast, "succeeded");
    const provisionedAgentId = await provisioningEntered.promise;
    assert.ok(provisionedAgentId.length > 0, "provisioning created its target Agent");

    const claimed = await fixture.work({ idempotencyKey: provisioningWorkKey }, "claimed");
    assert.ok(typeof claimed.claim_token === "string");

    // Request deletion for the provisioning Agent; this cancels provisioning and queues deletion.
    const deletion = await fixture.requestDeletion({ id: provisionedAgentId });
    deletionWorkKey = deletion.idempotencyKey;

    // Wait past the 400 ms lease-based abandonment delay and make deletion immediately due while
    // the delayed provisioning Driver call is still settling in Compute.
    await fixture.expireClaim({ idempotencyKey: provisioningWorkKey }, claimed.claim_token);
    await delay(450);
    await fixture.observerPool.query(
      "UPDATE occ.controller_work SET available_at = to_timestamp(0) WHERE idempotency_key = $1",
      [deletionWorkKey],
    );
    await waitFor("dispatcher to recover the expired provisioning claim", async () => {
      const rows = await fixture.observerPool.query(
        "SELECT state FROM occ.controller_work WHERE idempotency_key = $1",
        [provisioningWorkKey],
      );
      return rows.rows[0]?.state !== "claimed" ? true : undefined;
    });

    // Give the dispatcher several poll intervals to prove deletion stays fenced while provisioning
    // is still settling in Compute.
    await delay(180);
    assert.equal(
      deletionCalled,
      false,
      "Agent deletion must not call Compute while cancelled provisioning is still settling",
    );
    assert.equal(overlapped, false);
  } finally {
    releaseProvisioning.resolve();
  }

  assert.ok(deletionWorkKey && targetAgentId);
  const deletedAgentId = targetAgentId;
  await waitFor("Agent deletion to finish once the delayed provisioning call settled", async () =>
    (await fixture.currentAgent({ id: deletedAgentId })) === undefined ? true : undefined,
  );
  assert.equal(overlapped, false, "Agent deletion must never overlap a settling provisioning pass");
  assert.equal(
    deletionCalled,
    true,
    "Agent deletion completed once the delayed provisioning call settled",
  );
}

// Per-pass worker state lives strictly in AsyncLocalStorage; reading it outside an active WorkPass
// store throws unconditionally at every concurrency level (one canonical path, no fallback).
export async function requireActiveWorkPassStore(context: TestContext, setup: Setup) {
  const fixture = await setup(context);
  for (const concurrency of [1, 3]) {
    const worker = new ControllerWorker({
      pool: fixture.workerPool,
      computeDriver: fixture.compute,
      concurrency,
      emit: () => {},
    });
    assert.throws(
      () => (worker as unknown as { readonly passOutcome: unknown }).passOutcome,
      /Worker pass state is unavailable outside an active WorkPass\./,
      `reading pass state outside a WorkPass must throw at concurrency ${concurrency}`,
    );
  }
}

// During a sweep hold, draining claim heartbeats refresh liveness up to sweepHoldTimeoutMs so
// legitimate long passes drain without false restarts, then stop refreshing so a stuck Driver
// call triggers a liveness restart instead of blocking claims and sweeps indefinitely.
export async function capHeartbeatLivenessDuringSweepHold(context: TestContext, setup: Setup) {
  const bothEntered = Promise.withResolvers<void>();
  const releaseSlow = Promise.withResolvers<void>();
  // Register before setup(context) so FIFO context.after hooks release held calls before worker.stop().
  context.after(() => {
    bothEntered.resolve();
    releaseSlow.resolve();
  });
  let progressTicks = 0;
  const fixture = await setup(context, {
    leaseDurationMs: 600,
    onProgress: async () => {
      progressTicks += 1;
    },
  });

  // Occupy every slot (2 of 2) with passes that stay stuck renewing leases. The dispatcher's timed
  // poll wake-up must still enter the sweep hold after sweepHoldMinIntervalMs, refresh liveness
  // from draining heartbeats up to sweepHoldTimeoutMs from hold start, and then stop refreshing
  // liveness past that budget while `trailing` stays queued behind the hold.
  const slowA = (await fixture.admitInitialRevision("hold-cap-slow-a")).candidate;
  const slowB = (await fixture.admitInitialRevision("hold-cap-slow-b")).candidate;
  const trailing = (await fixture.admitInitialRevision("hold-cap-trailing")).candidate;
  await fixture.observerPool.query(
    "UPDATE occ.controller_work SET available_at = clock_timestamp() + interval '400 milliseconds' WHERE idempotency_key = $1",
    [trailing.idempotencyKey],
  );

  const { currentComputeAbortSignal } =
    await import("../../apps/controller/src/drivers/compute/operation-context.ts");
  const { PostgresWorkQueue } = await import("../../packages/occ/src/state/postgres-work-queue.ts");
  const events: WorkerEvent[] = [];
  let stuckCount = 0;
  await fixture.start(
    {
      ...fixture.compute,
      async prepareRevision(revision, revisionContext) {
        if (revision.id === slowA.id || revision.id === slowB.id) {
          stuckCount += 1;
          if (stuckCount === 2) {
            bothEntered.resolve();
          }
          const signal = currentComputeAbortSignal();
          await new Promise<void>((resolve) => {
            void releaseSlow.promise.then(resolve);
            signal?.addEventListener("abort", () => resolve(), { once: true });
          });
          signal?.throwIfAborted();
        }
        return fixture.compute.prepareRevision(revision, revisionContext);
      },
    } satisfies ComputeDriver,
    {
      concurrency: 2,
      sweepHoldMinIntervalMs: 50,
      sweepHoldTimeoutMs: 1_500,
      pool: fixture.createWorkerPool(4),
      emit: (event) => events.push(event),
    },
  );

  try {
    await bothEntered.promise;
    // Wait past sweepHoldMinIntervalMs so the dispatcher's timed wake-up enters the sweep hold
    // while both slots are occupied and renewing leases.
    await delay(120);
    const ticksAtHoldStart = progressTicks;
    // Before the 1,500 ms hold timeout expires, draining heartbeats refresh liveness past the
    // 1,000 ms progress throttle.
    await waitFor(
      "draining heartbeat to refresh liveness during the bounded sweep hold",
      async () => (progressTicks > ticksAtHoldStart ? true : undefined),
      1_400,
    );
    // Confirm the trailing work stayed paused by the hold.
    const trailingRow = await fixture.observerPool.query(
      "SELECT state FROM occ.controller_work WHERE idempotency_key = $1",
      [trailing.idempotencyKey],
    );
    assert.equal(trailingRow.rows[0]?.state, "queued");

    // Wait past the 1,500 ms hold timeout, then verify heartbeats no longer refresh liveness.
    await delay(700);
    const ticksAfterCap = progressTicks;
    await delay(1_250);
    assert.equal(
      progressTicks,
      ticksAfterCap,
      "draining heartbeats must stop refreshing liveness once the sweep hold exceeds its timeout",
    );
    assert.equal(
      events.filter((event) => event.event === "worker.sweep-hold-timeout-warning").length,
      1,
      "supervised sweep hold must emit worker.sweep-hold-timeout-warning once when crossing timeout",
    );

    // Simulate a supervisor restart triggered by expired liveness: put slowB at maxAttempts (5),
    // stop the worker (keeping both claims until lease expiry), expire leases, and run recoverStale().
    await fixture.observerPool.query(
      "UPDATE occ.controller_work SET attempt_count = 5 WHERE idempotency_key = $1",
      [slowB.idempotencyKey],
    );
    await fixture.stop();
    await fixture.observerPool.query(
      "UPDATE occ.controller_work SET lease_expires_at = clock_timestamp() - interval '1 second' WHERE idempotency_key = ANY($1::text[])",
      [[slowA.idempotencyKey, slowB.idempotencyKey]],
    );
    const recoveryQueue = new PostgresWorkQueue(fixture.observerPool, {
      leaseDurationMs: 600,
      maxAttempts: 5,
    });
    const recovered = await recoveryQueue.recoverStale();
    assert.ok(
      recovered.failed.some((item) => item.idempotencyKey === slowB.idempotencyKey),
      "an interrupted claim already at maxAttempts must fail permanently on recovery",
    );
    const recoveredA = await recoveryQueue.findWork(slowA.idempotencyKey);
    const recoveredB = await recoveryQueue.findWork(slowB.idempotencyKey);
    assert.equal(recoveredA?.state, "queued");
    assert.equal(recoveredB?.state, "failed_permanent");
    assert.equal(recoveredB?.reasonCode, "LEASE_EXPIRED");
  } finally {
    releaseSlow.resolve();
  }
}

// Without a liveness probe (unsupervised development), a sweep hold that hits sweepHoldTimeoutMs
// without draining logs worker.sweep-hold-timeout-warning, skips that sweep step, and releases
// the hold so healthy slots continue dispatching instead of deadlocking indefinitely.
export async function releaseSweepHoldAfterTimeoutWithoutLivenessProbe(
  context: TestContext,
  setup: Setup,
) {
  const slowEntered = Promise.withResolvers<void>();
  const releaseSlow = Promise.withResolvers<void>();
  // Register before setup(context) so FIFO context.after hooks release held calls before worker.stop().
  context.after(() => {
    slowEntered.resolve();
    releaseSlow.resolve();
  });
  const fixture = await setup(context, { leaseDurationMs: 600 });

  const slow = (await fixture.admitInitialRevision("unsupervised-hold-slow")).candidate;
  const trailing = (await fixture.admitInitialRevision("unsupervised-hold-trailing")).candidate;
  await fixture.observerPool.query(
    "UPDATE occ.controller_work SET available_at = clock_timestamp() + interval '150 milliseconds' WHERE idempotency_key = $1",
    [trailing.idempotencyKey],
  );

  const events: WorkerEvent[] = [];
  await fixture.start(
    {
      ...fixture.compute,
      async prepareRevision(revision, revisionContext) {
        if (revision.id === slow.id) {
          slowEntered.resolve();
          await releaseSlow.promise;
        }
        return fixture.compute.prepareRevision(revision, revisionContext);
      },
    } satisfies ComputeDriver,
    {
      concurrency: 2,
      sweepHoldMinIntervalMs: 50,
      sweepHoldTimeoutMs: 250,
      pool: fixture.createWorkerPool(4),
      emit: (event) => events.push(event),
    },
  );

  try {
    await slowEntered.promise;
    // Once the 250 ms unsupervised sweep-hold timeout elapses, the dispatcher emits a warning,
    // releases the hold, and dispatches `trailing` on the free slot while `slow` is still stuck.
    await fixture.work(trailing, "succeeded");
    // Wait past sweepHoldMinIntervalMs again and admit another Agent while `slow` is still stuck:
    // no second hold may pause the healthy slot or emit another timeout warning until `slow` exits.
    await delay(80);
    const secondTrailing = (await fixture.admitInitialRevision("unsupervised-hold-trailing-2"))
      .candidate;
    await fixture.work(secondTrailing, "succeeded");
    assert.equal(
      events.filter((event) => event.event === "worker.sweep-hold-timeout-warning").length,
      1,
      "unsupervised sweep-hold timeout must emit worker.sweep-hold-timeout-warning once per stuck pass",
    );
  } finally {
    releaseSlow.resolve();
  }

  await fixture.work(slow, "succeeded");
}

// When a claimed pass catches a processing error inside runClaimedPass() and resolves `false`
// under concurrency > 1, the dispatcher must still enforce pollIntervalMs failure pacing before
// claiming more queued work on the released slot.
export async function paceClaimsAfterFailedPassResolvesFalse(context: TestContext, setup: Setup) {
  const failingEntered = Promise.withResolvers<void>();
  const blockerEntered = Promise.withResolvers<void>();
  const releaseFailing = Promise.withResolvers<void>();
  const releaseBlocker = Promise.withResolvers<void>();
  // Register before setup(context) so FIFO context.after hooks release held calls before worker.stop().
  context.after(() => {
    failingEntered.resolve();
    blockerEntered.resolve();
    releaseFailing.resolve();
    releaseBlocker.resolve();
  });
  const fixture = await setup(context, { leaseDurationMs: 5_000 });

  const failing = (await fixture.admitInitialRevision("pace-failing")).candidate;
  const blocker = (await fixture.admitInitialRevision("pace-blocker")).candidate;
  const pollIntervalMs = 350;

  let failingCalls = 0;
  let failedAt: number | undefined;
  let trailingId: string | undefined;
  let trailingEnteredAt: number | undefined;
  const failureObserved = Promise.withResolvers<number>();
  context.after(() => failureObserved.resolve(0));

  await fixture.start(
    {
      ...fixture.compute,
      async prepareRevision(revision, revisionContext) {
        if (revision.id === failing.id) {
          failingCalls += 1;
          if (failingCalls === 1) {
            failingEntered.resolve();
            await releaseFailing.promise;
          }
          return fixture.compute.prepareRevision(revision, revisionContext);
        }
        if (revision.id === blocker.id) {
          blockerEntered.resolve();
          await releaseBlocker.promise;
          return fixture.compute.prepareRevision(revision, revisionContext);
        }
        if (revision.id === trailingId && trailingEnteredAt === undefined) {
          trailingEnteredAt = performance.now();
        }
        return fixture.compute.prepareRevision(revision, revisionContext);
      },
    } satisfies ComputeDriver,
    {
      concurrency: 2,
      pollIntervalMs,
      pool: fixture.createWorkerPool(4),
      emit: (event) => {
        if (event.event === "worker.error" && failedAt === undefined) {
          failedAt = performance.now();
          failureObserved.resolve(failedAt);
        }
      },
    },
  );

  let trailing: Awaited<ReturnType<typeof fixture.admitInitialRevision>>["candidate"] | undefined;
  try {
    await Promise.all([failingEntered.promise, blockerEntered.promise]);
    // Both slots are now occupied; admit a due third Agent so the dispatcher would claim it
    // immediately on slot release unless failure pacing holds back the next claim.
    trailing = (await fixture.admitInitialRevision("pace-trailing")).candidate;
    trailingId = trailing.id;
    // Rotate failing's claim token in PostgreSQL so finalization throws WorkClaimLostError,
    // which runClaimedPass() catches, logs via reportPassError(), and resolves `false`.
    await fixture.observerPool.query(
      "UPDATE occ.controller_work SET claim_token = gen_random_uuid(), lease_expires_at = clock_timestamp() - interval '1 second' WHERE idempotency_key = $1",
      [failing.idempotencyKey],
    );
    releaseFailing.resolve();

    const observedFailedAt = await failureObserved.promise;
    assert.ok(observedFailedAt > 0, "failed pass must emit worker.error when resolving false");
    await fixture.work(trailing, "succeeded");
    assert.ok(
      trailingEnteredAt !== undefined,
      "queued trailing Agent must run after failure pacing elapses",
    );
    const elapsedMs = trailingEnteredAt - observedFailedAt;
    assert.ok(
      elapsedMs >= pollIntervalMs - 70,
      `dispatcher must observe pollIntervalMs (${pollIntervalMs} ms) failure pacing after a pass resolves false; claimed trailing after ${Math.round(elapsedMs)} ms`,
    );
  } finally {
    releaseFailing.resolve();
    releaseBlocker.resolve();
  }

  await Promise.all([fixture.work(blocker, "succeeded"), fixture.work(failing, "succeeded")]);
}
