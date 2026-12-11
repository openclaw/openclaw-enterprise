import assert from "node:assert/strict";
import test from "node:test";

import { ObserverWorker } from "../../apps/controller/src/worker/observer.ts";
import type { ComputeDriver, ObserverExecutor } from "../../packages/contracts/src/index.ts";
import type { ClaimedWork, OpenClawController } from "../../packages/occ/src/index.ts";
import { WorkClaimLostError } from "../../packages/occ/src/index.ts";
import { createDevelopmentComputeDriver } from "../helpers/development.ts";

test("Observer worker refuses Compute without observer execution", () => {
  const compute = createDevelopmentComputeDriver();
  assert.throws(
    () => new ObserverWorker({ compute }),
    /selected Compute Driver cannot execute observers/,
  );
});

function observerExecutor(): ObserverExecutor {
  return {
    backendVersion: "docker-observer-container-v1",
    async resolveTarget() {
      return assert.fail("Delegation test must not execute resolveTarget.");
    },
    async createObserver() {
      return assert.fail("Delegation test must not execute createObserver.");
    },
    async reconcileObserverCreation() {
      return assert.fail("Delegation test must not execute reconciliation.");
    },
    async awaitReadiness() {
      return assert.fail("Delegation test must not execute readiness.");
    },
    async observe() {
      return assert.fail("Delegation test must not execute observation.");
    },
    async cleanup() {
      return assert.fail("Delegation test must not execute cleanup.");
    },
  };
}

test("Observer worker delegates one claimed pass with its Compute executor", async () => {
  const executor = observerExecutor();
  let factoryCalls = 0;
  const base = createDevelopmentComputeDriver();
  const compute: ComputeDriver = Object.freeze({
    ...base,
    createObserverExecutor() {
      factoryCalls += 1;
      return executor;
    },
  });
  const now = new Date("2026-11-26T10:00:00.000Z");
  const claim: ClaimedWork = {
    kind: "observer",
    idempotencyKey: "observer:delegation",
    namespaceId: "namespace-observer",
    agentId: "agent-observer",
    revisionId: "revision-observer",
    actorId: "actor-observer",
    state: "claimed",
    availableAt: now,
    attemptCount: 1,
    claimToken: "00000000-0000-4000-8000-000000000001",
    leaseExpiresAt: new Date("2026-11-26T10:01:00.000Z"),
    ageMs: 1,
    createdAt: now,
    updatedAt: now,
  };
  let delegated = false;
  const controller: Pick<OpenClawController, "processObserverInvocation"> = {
    async processObserverInvocation(gotClaim, options) {
      delegated = true;
      assert.equal(gotClaim, claim);
      assert.equal(options.executor, executor);
      return Object.freeze({ outcome: "succeeded" as const });
    },
  };
  const worker = new ObserverWorker({ compute, controller });
  assert.equal(factoryCalls, 1);
  const outcome = await worker.process(claim);
  assert.equal(delegated, true);
  assert.deepEqual(outcome, { outcome: "succeeded" });
  assert.equal(factoryCalls, 1);
  await assert.rejects(worker.claim(), /observer worker queue is unavailable/);
});

const unexpectedSettlement = {
  async complete() {
    return assert.fail("Heartbeat test must not complete work.");
  },
  async defer() {
    return assert.fail("Heartbeat test must not defer work.");
  },
  async retry() {
    return assert.fail("Heartbeat test must not retry work.");
  },
  async fail() {
    return assert.fail("Heartbeat test must not fail work.");
  },
};

test("Observer worker refuses executor effects after claim renewal is lost", async () => {
  const executor = observerExecutor();
  const base = createDevelopmentComputeDriver();
  const compute: ComputeDriver = Object.freeze({
    ...base,
    createObserverExecutor: () => executor,
  });
  const now = new Date("2026-11-26T10:00:00.000Z");
  const claim: ClaimedWork = {
    kind: "observer",
    idempotencyKey: "observer:claim-lost",
    namespaceId: "namespace-observer",
    agentId: "agent-observer",
    revisionId: "revision-observer",
    actorId: "actor-observer",
    state: "claimed",
    availableAt: now,
    attemptCount: 1,
    claimToken: "00000000-0000-4000-8000-000000000002",
    leaseExpiresAt: new Date("2026-11-26T10:01:00.000Z"),
    ageMs: 1,
    createdAt: now,
    updatedAt: now,
  };
  let controllerCalled = false;
  const controller: Pick<OpenClawController, "processObserverInvocation"> = {
    async processObserverInvocation() {
      controllerCalled = true;
      return Object.freeze({ outcome: "succeeded" as const });
    },
  };
  const queue = {
    async claim() {
      return assert.fail("Claim-loss test must not claim work.");
    },
    ...unexpectedSettlement,
    async heartbeat() {
      return undefined;
    },
  };
  const worker = new ObserverWorker({ compute, controller, queue });
  await assert.rejects(worker.process(claim), WorkClaimLostError);
  assert.equal(controllerCalled, false);
});

test("Observer worker runEffect carries owner cancellation after claim renewal", async () => {
  const executor = observerExecutor();
  const base = createDevelopmentComputeDriver();
  const compute: ComputeDriver = Object.freeze({
    ...base,
    createObserverExecutor: () => executor,
  });
  const now = new Date("2026-11-26T10:00:00.000Z");
  const claim: ClaimedWork = {
    kind: "observer",
    idempotencyKey: "observer:cancel-effect",
    namespaceId: "namespace-observer",
    agentId: "agent-observer",
    revisionId: "revision-observer",
    actorId: "actor-observer",
    state: "claimed",
    availableAt: now,
    attemptCount: 1,
    claimToken: "00000000-0000-4000-8000-000000000003",
    leaseExpiresAt: new Date("2026-11-26T10:01:00.000Z"),
    ageMs: 1,
    createdAt: now,
    updatedAt: now,
  };
  const owner = new AbortController();
  let heartbeatCalls = 0;
  const queue = {
    async claim() {
      return assert.fail("Cancellation test must not claim work.");
    },
    ...unexpectedSettlement,
    async heartbeat() {
      heartbeatCalls += 1;
      return claim;
    },
  };
  let effectSignal: AbortSignal | undefined;
  const controller: Pick<OpenClawController, "processObserverInvocation"> = {
    async processObserverInvocation(_claim, options) {
      assert.ok(options.runEffect);
      return options.runEffect(async (signal) => {
        effectSignal = signal;
        owner.abort();
        await Promise.resolve();
        signal.throwIfAborted();
        return Object.freeze({ outcome: "succeeded" as const });
      });
    },
  };
  const worker = new ObserverWorker({ compute, controller, queue, signal: owner.signal });
  await assert.rejects(worker.process(claim));
  assert.equal(heartbeatCalls, 2);
  assert.equal(effectSignal?.aborted, true);
});

test("Observer worker renews a live claim while an executor effect remains pending", async () => {
  const executor = observerExecutor();
  const base = createDevelopmentComputeDriver();
  const compute: ComputeDriver = Object.freeze({
    ...base,
    createObserverExecutor: () => executor,
  });
  const now = new Date("2026-11-26T10:00:00.000Z");
  const claim: ClaimedWork = {
    kind: "observer",
    idempotencyKey: "observer:periodic-renewal",
    namespaceId: "namespace-observer",
    agentId: "agent-observer",
    revisionId: "revision-observer",
    actorId: "actor-observer",
    state: "claimed",
    availableAt: now,
    attemptCount: 1,
    claimToken: "00000000-0000-4000-8000-000000000004",
    leaseExpiresAt: new Date("2026-11-26T10:01:00.000Z"),
    ageMs: 1,
    createdAt: now,
    updatedAt: now,
  };
  let heartbeatCalls = 0;
  let releaseEffect!: () => void;
  const effectReleased = new Promise<void>((resolve) => {
    releaseEffect = resolve;
  });
  const queue = {
    async claim() {
      return assert.fail("Periodic-renewal test must not claim work.");
    },
    ...unexpectedSettlement,
    async complete() {},
    async heartbeat() {
      heartbeatCalls += 1;
      if (heartbeatCalls >= 3) {
        releaseEffect();
      }
      return claim;
    },
  };
  const controller: Pick<OpenClawController, "processObserverInvocation"> = {
    async processObserverInvocation(_claim, options) {
      assert.ok(options.runEffect);
      await options.runEffect(async () => {
        await effectReleased;
      });
      return Object.freeze({ outcome: "succeeded" as const });
    },
  };
  const worker = new ObserverWorker({
    compute,
    controller,
    queue,
    leaseDurationMs: 30,
  });
  const outcome = await worker.process(claim);
  assert.deepEqual(outcome, { outcome: "succeeded" });
  assert.ok(heartbeatCalls >= 3);
});

test("Observer worker aborts a pending executor effect when periodic renewal loses the claim", async () => {
  const executor = observerExecutor();
  const base = createDevelopmentComputeDriver();
  const compute: ComputeDriver = Object.freeze({
    ...base,
    createObserverExecutor: () => executor,
  });
  const now = new Date("2026-11-26T10:00:00.000Z");
  const claim: ClaimedWork = {
    kind: "observer",
    idempotencyKey: "observer:periodic-claim-lost",
    namespaceId: "namespace-observer",
    agentId: "agent-observer",
    revisionId: "revision-observer",
    actorId: "actor-observer",
    state: "claimed",
    availableAt: now,
    attemptCount: 1,
    claimToken: "00000000-0000-4000-8000-000000000005",
    leaseExpiresAt: new Date("2026-11-26T10:01:00.000Z"),
    ageMs: 1,
    createdAt: now,
    updatedAt: now,
  };
  let heartbeatCalls = 0;
  const queue = {
    async claim() {
      return assert.fail("Periodic-loss test must not claim work.");
    },
    ...unexpectedSettlement,
    async heartbeat() {
      heartbeatCalls += 1;
      return heartbeatCalls < 3 ? claim : undefined;
    },
  };
  let effectAborted = false;
  const controller: Pick<OpenClawController, "processObserverInvocation"> = {
    async processObserverInvocation(_claim, options) {
      assert.ok(options.runEffect);
      await options.runEffect(
        (signal) =>
          new Promise<void>((_resolve, reject) => {
            signal.addEventListener(
              "abort",
              () => {
                effectAborted = true;
                reject(signal.reason);
              },
              { once: true },
            );
          }),
      );
      return Object.freeze({ outcome: "succeeded" as const });
    },
  };
  const worker = new ObserverWorker({
    compute,
    controller,
    queue,
    leaseDurationMs: 30,
  });
  await assert.rejects(worker.process(claim), WorkClaimLostError);
  assert.equal(heartbeatCalls, 3);
  assert.equal(effectAborted, true);
});

test("Observer worker settles controller outcomes through observer queue semantics", async () => {
  const executor = observerExecutor();
  const base = createDevelopmentComputeDriver();
  const compute: ComputeDriver = Object.freeze({
    ...base,
    createObserverExecutor: () => executor,
  });
  const now = new Date("2026-11-26T10:00:00.000Z");
  const outcomes = [
    { outcome: "succeeded" as const },
    { outcome: "pending" as const, code: "OBSERVER_PENDING" },
    { outcome: "retry" as const, code: "OBSERVER_RETRY" },
    { outcome: "permanent" as const, code: "OBSERVER_PERMANENT" },
  ];
  const settlements: unknown[] = [];
  let next = 0;
  const queue = {
    async claim() {
      return assert.fail("Settlement test must not claim work.");
    },
    async heartbeat(claim: ClaimedWork) {
      return claim;
    },
    async complete(claim: ClaimedWork) {
      settlements.push(["complete", claim.idempotencyKey]);
    },
    async defer(claim: ClaimedWork, pending: { readonly code: string }) {
      settlements.push(["defer", claim.idempotencyKey, pending.code]);
    },
    async retry(
      claim: ClaimedWork,
      failure: { readonly code: string },
      options: { readonly observerSettlement?: true },
    ) {
      settlements.push(["retry", claim.idempotencyKey, failure.code, options]);
      return claim;
    },
    async fail(
      claim: ClaimedWork,
      failure: { readonly code: string },
      options: { readonly observerSettlement?: true },
    ) {
      settlements.push(["fail", claim.idempotencyKey, failure.code, options]);
    },
  };
  const controller: Pick<OpenClawController, "processObserverInvocation"> = {
    async processObserverInvocation() {
      return outcomes[next++]!;
    },
  };
  const worker = new ObserverWorker({ compute, controller, queue });
  for (let index = 0; index < outcomes.length; index += 1) {
    const claim: ClaimedWork = {
      kind: "observer",
      idempotencyKey: `observer:settlement:${index}`,
      namespaceId: "namespace-observer",
      agentId: "agent-observer",
      revisionId: "revision-observer",
      actorId: "actor-observer",
      state: "claimed",
      availableAt: now,
      attemptCount: 1,
      claimToken: `00000000-0000-4000-8000-00000000000${index + 6}`,
      leaseExpiresAt: new Date("2026-11-26T10:01:00.000Z"),
      ageMs: 1,
      createdAt: now,
      updatedAt: now,
    };
    await worker.process(claim);
  }
  assert.deepEqual(settlements, [
    ["complete", "observer:settlement:0"],
    ["defer", "observer:settlement:1", "OBSERVER_PENDING"],
    ["retry", "observer:settlement:2", "OBSERVER_RETRY", { observerSettlement: true }],
    ["fail", "observer:settlement:3", "OBSERVER_PERMANENT", { observerSettlement: true }],
  ]);
});

test("Observer worker start claims its lane and stopLoop prevents another claim", async () => {
  const executor = observerExecutor();
  const base = createDevelopmentComputeDriver();
  const compute: ComputeDriver = Object.freeze({
    ...base,
    createObserverExecutor: () => executor,
  });
  let claimCalls = 0;
  const queue = {
    ...unexpectedSettlement,
    async claim() {
      claimCalls += 1;
      return undefined;
    },
    async heartbeat() {
      return assert.fail("Empty-loop test must not heartbeat.");
    },
  };
  const controller: Pick<OpenClawController, "processObserverInvocation"> = {
    async processObserverInvocation() {
      return assert.fail("Empty-loop test must not process work.");
    },
  };
  const worker = new ObserverWorker({
    compute,
    controller,
    queue,
    pollIntervalMs: 30_000,
  });
  await worker.start();
  while (claimCalls === 0) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  await worker.stopLoop();
  const stoppedAt = claimCalls;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(claimCalls, stoppedAt);
});

test("Observer worker stopLoop aborts an in-flight effect without settling it", async () => {
  const executor = observerExecutor();
  const base = createDevelopmentComputeDriver();
  const compute: ComputeDriver = Object.freeze({
    ...base,
    createObserverExecutor: () => executor,
  });
  const now = new Date("2026-11-26T10:00:00.000Z");
  const claim: ClaimedWork = {
    kind: "observer",
    idempotencyKey: "observer:shutdown-effect",
    namespaceId: "namespace-observer",
    agentId: "agent-observer",
    revisionId: "revision-observer",
    actorId: "actor-observer",
    state: "claimed",
    availableAt: now,
    attemptCount: 1,
    claimToken: "00000000-0000-4000-8000-000000000010",
    leaseExpiresAt: new Date("2026-11-26T10:01:00.000Z"),
    ageMs: 1,
    createdAt: now,
    updatedAt: now,
  };
  let claimed = false;
  let effectStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    effectStarted = resolve;
  });
  let effectAborted = false;
  const queue = {
    ...unexpectedSettlement,
    async claim() {
      if (claimed) {
        return undefined;
      }
      claimed = true;
      return claim;
    },
    async heartbeat() {
      return claim;
    },
  };
  const controller: Pick<OpenClawController, "processObserverInvocation"> = {
    async processObserverInvocation(_claim, options) {
      assert.ok(options.runEffect);
      await options.runEffect(
        (signal) =>
          new Promise<void>((_resolve, reject) => {
            effectStarted();
            signal.addEventListener(
              "abort",
              () => {
                effectAborted = true;
                reject(signal.reason);
              },
              { once: true },
            );
          }),
      );
      return Object.freeze({ outcome: "succeeded" as const });
    },
  };
  const worker = new ObserverWorker({
    compute,
    controller,
    queue,
    pollIntervalMs: 30_000,
    leaseDurationMs: 30_000,
  });
  await worker.start();
  await started;
  await worker.stopLoop();
  assert.equal(effectAborted, true);
});
