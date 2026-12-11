import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { ObserverWorker, createObserverWorker } from "../../apps/controller/src/worker/observer.ts";
import { ObserverExecutorFailure } from "../../packages/contracts/src/index.ts";
import type { ComputeDriver, ObserverExecutor } from "../../packages/contracts/src/index.ts";
import { PostgresWorkQueue } from "../../packages/occ/src/index.ts";
import {
  createBackendController,
  createBackendFixture,
  requiresPostgres,
} from "../helpers/postgres-backend-state.mjs";
import { claimIsolatedWork } from "../helpers/postgres-work-claim.ts";
import { createDevelopmentComputeDriver } from "../helpers/development.ts";

type BackendFixture = Awaited<ReturnType<typeof createBackendFixture>>;

function createTargetResolutionExecutor(): ObserverExecutor {
  return {
    backendVersion: "docker-observer-container-v1",
    async resolveTarget(context) {
      return Object.freeze({
        targetContainerId: "c".repeat(64),
        namespaceNetworkId: "d".repeat(64),
        targetIdentity: context.targetRole + "-runtime-v1",
        observedAt: "2026-11-22T17:00:00.000Z",
      });
    },
    async createObserver() {
      return assert.fail("Target-resolution test must not create an observer.");
    },
    async reconcileObserverCreation() {
      return assert.fail("Target-resolution test must not reconcile observer creation.");
    },
    async awaitReadiness() {
      return assert.fail("Target-resolution test must not await observer readiness.");
    },
    async observe() {
      return assert.fail("Target-resolution test must not observe traffic.");
    },
    async cleanup() {
      return assert.fail("Target-resolution test must not perform observer cleanup.");
    },
  };
}
function createUnavailableTargetExecutor() {
  const calls: string[] = [];
  const executor: ObserverExecutor = {
    backendVersion: "docker-observer-container-v1",
    async resolveTarget() {
      calls.push("resolveTarget");
      throw new ObserverExecutorFailure({
        phase: "target_resolution",
        kind: "unavailable",
        code: "OBSERVER_TARGET_UNAVAILABLE",
      });
    },
    async createObserver() {
      return assert.fail("Unavailable-target test must not create an observer.");
    },
    async reconcileObserverCreation() {
      return assert.fail("Unavailable-target test must not reconcile observer creation.");
    },
    async awaitReadiness() {
      return assert.fail("Unavailable-target test must not await observer readiness.");
    },
    async observe() {
      return assert.fail("Unavailable-target test must not observe traffic.");
    },
    async cleanup() {
      return assert.fail("Unavailable-target test must not perform observer cleanup.");
    },
  };
  return { calls, executor };
}

function createObserverCreationExecutor(
  reconciliation: "created" | "unresolved" = "created",
  capture?: Readonly<{ observedAt: string; queryName: string; queryType: number }>,
  creation: "created" | "uncertain" = "created",
) {
  const captures = capture === undefined ? [] : [capture];
  const captureBytes = new TextEncoder().encode(
    captures.map((record) => JSON.stringify({ type: "capture", ...record }) + "\n").join(""),
  );
  const calls: string[] = [];
  const executor: ObserverExecutor = {
    backendVersion: "docker-observer-container-v1",
    async resolveTarget(context) {
      calls.push("resolveTarget");
      return Object.freeze({
        targetContainerId: "c".repeat(64),
        namespaceNetworkId: "d".repeat(64),
        targetIdentity: context.targetRole + "-runtime-v1",
        observedAt: "2026-11-22T17:00:00.000Z",
      });
    },
    async createObserver() {
      calls.push("createObserver");
      if (creation === "uncertain") {
        throw new Error("Observer creation outcome is uncertain.");
      }
      return Object.freeze({
        observerContainerId: "e".repeat(64),
        createdAt: "2026-11-22T17:00:01.000Z",
      });
    },
    async reconcileObserverCreation() {
      calls.push("reconcileObserverCreation");
      if (reconciliation === "unresolved") {
        return Object.freeze({ outcome: "unresolved" as const });
      }
      return Object.freeze({
        outcome: "created" as const,
        observer: Object.freeze({
          observerContainerId: "e".repeat(64),
          createdAt: "2026-11-22T17:00:01.000Z",
        }),
      });
    },
    async awaitReadiness(_context, target) {
      calls.push("awaitReadiness");
      return Object.freeze({
        targetContainerId: target.targetContainerId,
        interfaceName: "eth0",
        filterIdentity: "dns-filter-v1",
        readyAt: "2026-11-22T17:00:02.000Z",
      });
    },
    async observe() {
      calls.push("observe");
      return Object.freeze({
        captures,
        captureBytes: captureBytes,
        terminal: Object.freeze({
          startedAt: "2026-11-22T17:00:02.000Z",
          captureDeadlineAt: "2026-11-22T17:01:02.000Z",
          captureStoppedAt: "2026-11-22T17:00:03.000Z",
          terminalCompletedAt: "2026-11-22T17:00:04.000Z",
          startOutcome: "succeeded",
          stopOutcome: "succeeded",
          boundsReached: [],
          capturedRecordCount: captures.length,
          encodedOutputBytes: captureBytes.byteLength,
        }),
      });
    },
    async cleanup() {
      calls.push("cleanup");
      return Object.freeze({
        terminationRequestedAt: "2026-11-22T17:00:04.000Z",
        graceDeadline: "2026-11-22T17:00:09.000Z",
        forceRemovalOutcome: "not_required",
        absenceVerifiedAt: "2026-11-22T17:00:09.000Z",
        targetTeardownAuthorized: true,
      });
    },
  };
  return Object.freeze({ executor, calls });
}

async function admitObserverInvocation(
  fixture: BackendFixture,
  target: Readonly<{ namespaceId: string; agentId: string; revisionId: string }>,
) {
  const workId = "observer:" + randomUUID();
  const qualification = {
    qualificationId: "qualification-v1",
    backendVersion: "docker-observer-container-v1",
    imageQualificationId: "observer-image-v1",
    evidenceContractId: "observer-evidence-v1",
    securityProfileId: "observer-security-v1",
    maximumDurationMs: 60_000,
    maximumCapturedRecords: 100,
    maximumEncodedOutputBytes: 100_000,
    maximumCancellationGraceMs: 5_000,
  };
  const digest = "sha256:" + "a".repeat(64);
  const created = await fixture.state.transact((unit) =>
    unit.observer.create(
      {
        workId,
        namespaceId: target.namespaceId,
        agentId: target.agentId,
        revisionId: target.revisionId,
        actorId: fixture.actor.id,
        requestId: "request-" + randomUUID(),
        requestFingerprint: "b".repeat(64),
        targetRole: "agent",
        plan: {
          backendVersion: qualification.backendVersion,
          image: {
            reference: "observer.test/runtime@" + digest,
            digest,
            qualificationId: qualification.imageQualificationId,
          },
          observationScope: {
            kind: "dns",
            interfaceName: "eth0",
            filterIdentity: "dns-filter-v1",
          },
          limits: {
            maximumDurationMs: 60_000,
            maximumCapturedRecords: 100,
            maximumEncodedOutputBytes: 100_000,
          },
          cancellation: { kind: "claim_abort", gracePeriodMs: 5_000 },
          evidenceDestination: {
            contractId: qualification.evidenceContractId,
            destinationId: "observer-evidence-destination-v1",
          },
          cleanupPolicy: "observer_first",
          securityProfile: {
            profileId: qualification.securityProfileId,
            capabilities: ["NET_RAW"],
            privileged: false,
          },
        },
      },
      qualification,
    ),
  );
  assert.equal(created.replayed, false);
  assert.equal(created.record.completedPhase, "admitted");
  return workId;
}

async function createObserverTarget(fixture: BackendFixture) {
  const createdAt = new Date().toISOString();
  const namespaceId = "ns_" + randomUUID();
  const configurationId = "cfg_" + randomUUID();
  const agentId = "agt_" + randomUUID();
  const revisionId = "rev_" + randomUUID();

  await fixture.state.transact(async (unit) => {
    await unit.namespaces.createNamespace({
      id: namespaceId,
      name: "observer-worker-" + randomUUID(),
      status: "ready",
      createdAt,
    });
    await unit.configurations.createConfiguration({
      id: configurationId,
      namespaceId,
      kind: "agent",
      generation: 1,
      createdAt,
    });
    const agent = await unit.agents.createAgent({
      id: agentId,
      namespaceId,
      name: "Observer worker target",
      configurationId,
      backendId: null,
      harnessAuth: { method: "runtime" },
      executionMode: "embedded",
      servicePrincipalId: "service-agent-" + agentId,
      desiredRuntimeState: "stopped",
      status: "active",
      createdAt,
    });
    await unit.revisions.createRevision({
      id: revisionId,
      namespaceId,
      agentId,
      revision: 1,
      backendId: null,
      gatewayManagedMode: agent.gatewayManagedMode,
      configurationId,
      configurationKind: "agent",
      configurationGeneration: 1,
      configuration: { agents: { defaults: { model: "test/model" } } },
      harness: {
        id: "openclaw",
        version: "1.0.0",
        mode: "embedded",
        overrides: {},
        configuration: {},
      },
      compute: { id: "compute-observer-worker", implementation: "deterministic-test" },
      executionAdmission: { version: 2, mode: "unprotected" },
      harnessAuth: { method: "runtime" },
      servicePrincipalId: "service-agent-" + agentId,
      createdAt,
    });
  });

  const namespace = { id: namespaceId };
  fixture.track(namespace);
  return Object.freeze({ namespaceId, agentId, revisionId });
}

test(
  "PostgreSQL observer worker fixture persists an exact owned target revision",
  requiresPostgres,
  async (context) => {
    const fixture = await createBackendFixture(context);
    const target = await createObserverTarget(fixture);
    const revision = await fixture.state.read((unit) =>
      unit.revisions.findRevision(target.namespaceId, target.agentId, target.revisionId),
    );
    assert.ok(revision);
    assert.equal(revision.id, target.revisionId);
    await fixture.cleanup({ id: target.namespaceId });
  },
);

test(
  "PostgreSQL production observer composition owns persisted Installation and observer queue",
  requiresPostgres,
  async (context) => {
    const fixture = await createBackendFixture(context);
    const target = await createObserverTarget(fixture);
    const workId = await admitObserverInvocation(fixture, target);
    const executor = createTargetResolutionExecutor();
    const base = createDevelopmentComputeDriver();
    const compute: ComputeDriver = Object.freeze({
      ...base,
      createObserverExecutor: () => executor,
    });
    const worker = await createObserverWorker({
      pool: fixture.pool,
      compute,
      leaseDurationMs: 30_000,
    });
    const claim = await worker.claim();
    assert.ok(claim, "production observer composition must claim admitted observer work");
    assert.equal(claim.kind, "observer");
    assert.equal(claim.idempotencyKey, workId);
    await fixture.cleanup({ id: target.namespaceId });
  },
);

test(
  "PostgreSQL observer worker claims only its admitted observer lane",
  requiresPostgres,
  async (context) => {
    const fixture = await createBackendFixture(context);
    const controller = createBackendController(fixture, { nativeWorkerSupport: "custom-image" });
    const target = await createObserverTarget(fixture);
    const workId = await admitObserverInvocation(fixture, target);
    const executor = createTargetResolutionExecutor();
    const base = createDevelopmentComputeDriver();
    const compute: ComputeDriver = Object.freeze({
      ...base,
      createObserverExecutor: () => executor,
    });
    const worker = new ObserverWorker({ compute, controller, pool: fixture.pool });
    const claim = await worker.claim();
    assert.ok(claim, "the observer worker must claim admitted observer work");
    assert.equal(claim.kind, "observer");
    assert.equal(claim.idempotencyKey, workId);
    await fixture.cleanup({ id: target.namespaceId });
  },
);

test(
  "PostgreSQL observer worker advances exactly one admitted invocation through target resolution",
  requiresPostgres,
  async (context) => {
    const fixture = await createBackendFixture(context);
    const controller = createBackendController(fixture, { nativeWorkerSupport: "custom-image" });
    const target = await createObserverTarget(fixture);
    const workId = await admitObserverInvocation(fixture, target);
    const claim = await claimIsolatedWork(fixture.pool, { workId });
    assert.ok(claim, "the admitted observer invocation must be claimed from the queue");
    assert.equal(claim.idempotencyKey, workId);

    const outcome = await controller.processObserverInvocation(claim, {
      executor: createTargetResolutionExecutor(),
    });
    assert.deepEqual(outcome, {
      outcome: "pending",
      code: "OBSERVER_TARGET_RESOLVED",
    });

    const resolved = await fixture.state.read((unit) => unit.observer.findByWorkId(workId));
    assert.ok(resolved);
    assert.equal(resolved.completedPhase, "target_resolved");
    assert.equal(resolved.status, "running");
    assert.deepEqual(resolved.progress.targetResolution, {
      targetContainerId: "c".repeat(64),
      namespaceNetworkId: "d".repeat(64),
      targetIdentity: "agent-runtime-v1",
      observedAt: "2026-11-22T17:00:00.000Z",
    });
    assert.equal(resolved.progress.observer, undefined);
    assert.equal(resolved.progress.readiness, undefined);
    assert.equal(resolved.progress.terminal, undefined);
    assert.equal(resolved.progress.cleanup, undefined);

    await fixture.state.transact((unit) =>
      unit.observer.cancel(
        claim,
        {
          completedPhase: "cleanup",
          status: "cancelled",
          progress: {
            ...resolved.progress,
            observerAbsence: {
              reason: "observer_not_created",
              absenceVerifiedAt: new Date().toISOString(),
              targetTeardownAuthorized: true,
            },
          },
        },
        {
          code: "OBSERVER_TEST_SETTLED_AFTER_TARGET_RESOLUTION",
          message: "The inert target-resolution test created no observer.",
        },
      ),
    );

    await fixture.cleanup({ id: target.namespaceId });
  },
);

test(
  "PostgreSQL observer target unavailability returns retry without advancing invocation",
  requiresPostgres,
  async (context) => {
    const fixture = await createBackendFixture(context);
    const controller = createBackendController(fixture, { nativeWorkerSupport: "custom-image" });
    const target = await createObserverTarget(fixture);
    const workId = await admitObserverInvocation(fixture, target);
    const claim = await claimIsolatedWork(fixture.pool, { workId });
    assert.ok(claim, "the admitted observer invocation must be claimed from the queue");

    const unavailable = createUnavailableTargetExecutor();
    const outcome = await controller.processObserverInvocation(claim, {
      executor: unavailable.executor,
    });
    assert.deepEqual(outcome, {
      outcome: "retry",
      code: "OBSERVER_TARGET_UNAVAILABLE",
    });
    assert.deepEqual(unavailable.calls, ["resolveTarget"]);

    const pending = await fixture.state.read((unit) => unit.observer.findByWorkId(workId));
    assert.ok(pending);
    assert.equal(pending.completedPhase, "admitted");
    assert.equal(pending.status, "queued");
    assert.deepEqual(pending.progress, {});

    await fixture.cleanup({ id: target.namespaceId });
  },
);
test(
  "PostgreSQL observer target refusal is not converted to unavailable retry",
  requiresPostgres,
  async (context) => {
    const fixture = await createBackendFixture(context);
    const controller = createBackendController(fixture, { nativeWorkerSupport: "custom-image" });
    const target = await createObserverTarget(fixture);
    const workId = await admitObserverInvocation(fixture, target);
    const claim = await claimIsolatedWork(fixture.pool, { workId });
    assert.ok(claim, "the admitted observer invocation must be claimed from the queue");

    const refused = createUnavailableTargetExecutor();
    refused.executor.resolveTarget = async () => {
      refused.calls.push("resolveTarget");
      throw new ObserverExecutorFailure({
        phase: "target_resolution",
        kind: "refused",
        code: "OBSERVER_TARGET_REFUSED",
      });
    };
    await assert.rejects(
      controller.processObserverInvocation(claim, { executor: refused.executor }),
      (error: unknown) =>
        error instanceof ObserverExecutorFailure &&
        error.phase === "target_resolution" &&
        error.kind === "refused" &&
        error.code === "OBSERVER_TARGET_REFUSED",
    );
    assert.deepEqual(refused.calls, ["resolveTarget"]);

    await fixture.cleanup({ id: target.namespaceId });
  },
);
test(
  "PostgreSQL observer worker persists dispatch before one create effect and advances without replay",
  requiresPostgres,
  async (context) => {
    const fixture = await createBackendFixture(context);
    const controller = createBackendController(fixture, { nativeWorkerSupport: "custom-image" });
    const target = await createObserverTarget(fixture);
    const workId = await admitObserverInvocation(fixture, target);
    const claim = await claimIsolatedWork(fixture.pool, { workId });
    assert.ok(claim, "the admitted observer invocation must be claimed from the queue");
    const inert = createObserverCreationExecutor("unresolved");
    const resolved = await controller.processObserverInvocation(claim, {
      executor: inert.executor,
    });
    assert.deepEqual(resolved, { outcome: "pending", code: "OBSERVER_TARGET_RESOLVED" });
    const dispatched = await controller.processObserverInvocation(claim, {
      executor: inert.executor,
    });
    assert.deepEqual(dispatched, { outcome: "pending", code: "OBSERVER_CREATED" });
    const persisted = await fixture.state.read((unit) => unit.observer.findByWorkId(workId));
    assert.ok(persisted);
    assert.equal(persisted.completedPhase, "observer_created");
    assert.equal(persisted.status, "running");
    assert.equal(persisted.progress.observerCreateDispatch?.invocationId, workId);
    assert.match(persisted.progress.observerCreateDispatch?.dispatchedAt ?? "", /Z$/);
    assert.equal(persisted.progress.retryResume, undefined);
    assert.deepEqual(persisted.progress.observer, {
      observerContainerId: "e".repeat(64),
      createdAt: "2026-11-22T17:00:01.000Z",
    });
    assert.deepEqual(inert.calls, ["resolveTarget", "createObserver"]);
    await fixture.cleanup({ id: target.namespaceId });
  },
);

test(
  "PostgreSQL observer worker reconciles uncertain creation without redispatch",
  requiresPostgres,
  async (context) => {
    const fixture = await createBackendFixture(context);
    const controller = createBackendController(fixture, { nativeWorkerSupport: "custom-image" });
    const target = await createObserverTarget(fixture);
    const workId = await admitObserverInvocation(fixture, target);
    const claim = await claimIsolatedWork(fixture.pool, { workId });
    assert.ok(claim, "the admitted observer invocation must be claimed from the queue");
    const runtime = createObserverCreationExecutor("created", undefined, "uncertain");

    const resolved = await controller.processObserverInvocation(claim, {
      executor: runtime.executor,
    });
    assert.deepEqual(resolved, { outcome: "pending", code: "OBSERVER_TARGET_RESOLVED" });
    await assert.rejects(
      controller.processObserverInvocation(claim, { executor: runtime.executor }),
      /Observer creation outcome is uncertain/,
    );

    const dispatched = await fixture.state.read((unit) => unit.observer.findByWorkId(workId));
    assert.ok(dispatched);
    assert.equal(dispatched.completedPhase, "target_resolved");
    assert.equal(dispatched.progress.observerCreateDispatch?.invocationId, workId);
    assert.deepEqual(dispatched.progress.retryResume, {
      failedPhase: "observer_created",
      resumeFrom: "observer_creation_reconciliation",
    });
    assert.equal(dispatched.progress.observer, undefined);
    assert.deepEqual(runtime.calls, ["resolveTarget", "createObserver"]);

    const reconciled = await controller.processObserverInvocation(claim, {
      executor: runtime.executor,
    });
    assert.deepEqual(reconciled, { outcome: "pending", code: "OBSERVER_CREATED" });
    assert.deepEqual(runtime.calls, [
      "resolveTarget",
      "createObserver",
      "reconcileObserverCreation",
    ]);
    const created = await fixture.state.read((unit) => unit.observer.findByWorkId(workId));
    assert.ok(created);
    assert.equal(created.completedPhase, "observer_created");
    assert.equal(created.progress.retryResume, undefined);
    assert.ok(created.progress.observer);

    await fixture.cleanup({ id: target.namespaceId });
  },
);

test(
  "PostgreSQL observer worker advances exactly one target-resolved invocation through observer creation",
  requiresPostgres,
  async (context) => {
    const fixture = await createBackendFixture(context);
    const controller = createBackendController(fixture, { nativeWorkerSupport: "custom-image" });
    const target = await createObserverTarget(fixture);
    const workId = await admitObserverInvocation(fixture, target);
    const claim = await claimIsolatedWork(fixture.pool, { workId });
    assert.ok(claim, "the admitted observer invocation must be claimed from the queue");
    assert.equal(claim.idempotencyKey, workId);

    const inert = createObserverCreationExecutor();
    const resolvedOutcome = await controller.processObserverInvocation(claim, {
      executor: inert.executor,
    });
    assert.deepEqual(resolvedOutcome, {
      outcome: "pending",
      code: "OBSERVER_TARGET_RESOLVED",
    });

    const createdOutcome = await controller.processObserverInvocation(claim, {
      executor: inert.executor,
    });
    assert.deepEqual(createdOutcome, {
      outcome: "pending",
      code: "OBSERVER_CREATED",
    });

    const created = await fixture.state.read((unit) => unit.observer.findByWorkId(workId));
    assert.ok(created);
    assert.equal(created.completedPhase, "observer_created");
    assert.equal(created.status, "running");
    assert.deepEqual(created.progress.observer, {
      observerContainerId: "e".repeat(64),
      createdAt: "2026-11-22T17:00:01.000Z",
    });
    assert.equal(created.progress.readiness, undefined);
    assert.equal(created.progress.terminal, undefined);
    assert.equal(created.progress.cleanup, undefined);
    assert.deepEqual(inert.calls, ["resolveTarget", "createObserver"]);

    for (const expectedCode of ["OBSERVER_READY", "OBSERVER_TERMINAL"]) {
      const outcome = await controller.processObserverInvocation(claim, {
        executor: inert.executor,
      });
      assert.deepEqual(outcome, { outcome: "pending", code: expectedCode });
    }

    const completed = await controller.processObserverInvocation(claim, {
      executor: inert.executor,
    });
    assert.deepEqual(completed, { outcome: "succeeded" });

    const settled = await fixture.state.read((unit) => unit.observer.findByWorkId(workId));
    assert.ok(settled);
    assert.equal(settled.completedPhase, "cleanup");
    assert.equal(settled.status, "succeeded");
    assert.deepEqual(inert.calls, [
      "resolveTarget",
      "createObserver",
      "awaitReadiness",
      "observe",
      "cleanup",
    ]);

    await fixture.cleanup({ id: target.namespaceId });
  },
);

test(
  "PostgreSQL observer worker advances exactly one observer-created invocation through readiness",
  requiresPostgres,
  async (context) => {
    const fixture = await createBackendFixture(context);
    const controller = createBackendController(fixture, { nativeWorkerSupport: "custom-image" });
    const target = await createObserverTarget(fixture);
    const workId = await admitObserverInvocation(fixture, target);
    const claim = await claimIsolatedWork(fixture.pool, { workId });
    assert.ok(claim, "the admitted observer invocation must be claimed from the queue");
    assert.equal(claim.idempotencyKey, workId);

    const inert = createObserverCreationExecutor();
    for (const expectedCode of ["OBSERVER_TARGET_RESOLVED", "OBSERVER_CREATED", "OBSERVER_READY"]) {
      const outcome = await controller.processObserverInvocation(claim, {
        executor: inert.executor,
      });
      assert.deepEqual(outcome, { outcome: "pending", code: expectedCode });
    }

    const ready = await fixture.state.read((unit) => unit.observer.findByWorkId(workId));
    assert.ok(ready);
    assert.equal(ready.completedPhase, "ready");
    assert.equal(ready.status, "running");
    assert.deepEqual(ready.progress.readiness, {
      targetContainerId: "c".repeat(64),
      interfaceName: "eth0",
      filterIdentity: "dns-filter-v1",
      readyAt: "2026-11-22T17:00:02.000Z",
    });
    assert.equal(ready.progress.terminal, undefined);
    assert.equal(ready.progress.cleanup, undefined);
    assert.deepEqual(inert.calls, ["resolveTarget", "createObserver", "awaitReadiness"]);

    const terminalOutcome = await controller.processObserverInvocation(claim, {
      executor: inert.executor,
    });
    assert.deepEqual(terminalOutcome, {
      outcome: "pending",
      code: "OBSERVER_TERMINAL",
    });
    const terminalRecord = await fixture.state.read((unit) => unit.observer.findByWorkId(workId));
    assert.ok(terminalRecord);
    assert.equal(terminalRecord.completedPhase, "terminal");
    const captureEvidence = await fixture.state.read((unit) =>
      unit.observer.findCaptureEvidence(workId),
    );
    assert.ok(captureEvidence, "terminal checkpoint must persist capture evidence atomically");
    assert.equal(captureEvidence.workId, workId);
    assert.equal(captureEvidence.contractId, "observer-evidence-v1");
    assert.equal(captureEvidence.destinationId, "observer-evidence-destination-v1");
    assert.deepEqual(captureEvidence.captures, []);
    assert.equal(captureEvidence.captureBytes.byteLength, 0);

    const completed = await controller.processObserverInvocation(claim, {
      executor: inert.executor,
    });
    assert.deepEqual(completed, { outcome: "succeeded" });

    const settled = await fixture.state.read((unit) => unit.observer.findByWorkId(workId));
    assert.ok(settled);
    assert.equal(settled.completedPhase, "cleanup");
    assert.equal(settled.status, "succeeded");
    assert.deepEqual(inert.calls, [
      "resolveTarget",
      "createObserver",
      "awaitReadiness",
      "observe",
      "cleanup",
    ]);
    await fixture.cleanup({ id: target.namespaceId });
  },
);

test(
  "PostgreSQL observer terminal checkpoint rejects out-of-bounds capture evidence atomically",
  requiresPostgres,
  async (context) => {
    const fixture = await createBackendFixture(context);
    const controller = createBackendController(fixture, { nativeWorkerSupport: "custom-image" });
    const target = await createObserverTarget(fixture);
    const workId = await admitObserverInvocation(fixture, target);
    const claim = await claimIsolatedWork(fixture.pool, { workId });
    assert.ok(claim);
    const runtime = createObserverCreationExecutor();
    for (const expectedCode of ["OBSERVER_TARGET_RESOLVED", "OBSERVER_CREATED", "OBSERVER_READY"]) {
      const outcome = await controller.processObserverInvocation(claim, {
        executor: runtime.executor,
      });
      assert.deepEqual(outcome, { outcome: "pending", code: expectedCode });
    }
    const ready = await fixture.state.read((unit) => unit.observer.findByWorkId(workId));
    assert.ok(ready);
    assert.equal(ready.completedPhase, "ready");
    const captures = Object.freeze(
      Array.from({ length: 101 }, (_, index) =>
        Object.freeze({
          observedAt: "2026-11-22T17:00:03.000Z",
          queryName: `example-${index}.com.`,
          queryType: 1,
        }),
      ),
    );
    const captureBytes = new TextEncoder().encode(
      captures.map((capture) => JSON.stringify({ type: "capture", ...capture }) + "\n").join(""),
    );
    const terminal = Object.freeze({
      startedAt: "2026-11-22T17:00:02.000Z",
      captureDeadlineAt: "2026-11-22T17:01:02.000Z",
      captureStoppedAt: "2026-11-22T17:00:03.000Z",
      terminalCompletedAt: "2026-11-22T17:00:04.000Z",
      startOutcome: "succeeded" as const,
      stopOutcome: "succeeded" as const,
      boundsReached: ["record_count"] as const,
      capturedRecordCount: captures.length,
      encodedOutputBytes: captureBytes.byteLength,
    });
    await assert.rejects(
      fixture.state.transact((unit) =>
        unit.observer.checkpoint(claim, {
          completedPhase: "terminal",
          status: "running",
          progress: { ...ready.progress, terminal },
          captureEvidence: {
            contractId: "observer-evidence-v1",
            destinationId: "observer-evidence-destination-v1",
            captures,
            captureBytes,
          },
        }),
      ),
      { name: "ScopeViolationError" },
    );
    const unchanged = await fixture.state.read((unit) => unit.observer.findByWorkId(workId));
    const evidence = await fixture.state.read((unit) => unit.observer.findCaptureEvidence(workId));
    assert.ok(unchanged);
    assert.equal(unchanged.completedPhase, "ready");
    assert.equal(unchanged.status, "running");
    assert.equal(unchanged.progress.terminal, undefined);
    assert.equal(evidence, undefined);
    await fixture.cleanup({ id: target.namespaceId });
  },
);
test(
  "PostgreSQL observer terminal checkpoint persists nonempty canonical capture evidence",
  requiresPostgres,
  async (context) => {
    const fixture = await createBackendFixture(context);
    const controller = createBackendController(fixture, { nativeWorkerSupport: "custom-image" });
    const target = await createObserverTarget(fixture);
    const workId = await admitObserverInvocation(fixture, target);
    const claim = await claimIsolatedWork(fixture.pool, { workId });
    assert.ok(claim);
    const capture = Object.freeze({
      observedAt: "2026-11-22T17:00:03.000Z",
      queryName: "example.com.",
      queryType: 1,
    });
    const runtime = createObserverCreationExecutor("created", capture);
    for (const expectedCode of [
      "OBSERVER_TARGET_RESOLVED",
      "OBSERVER_CREATED",
      "OBSERVER_READY",
      "OBSERVER_TERMINAL",
    ]) {
      const outcome = await controller.processObserverInvocation(claim, {
        executor: runtime.executor,
      });
      assert.deepEqual(outcome, { outcome: "pending", code: expectedCode });
    }
    const terminal = await fixture.state.read((unit) => unit.observer.findByWorkId(workId));
    const evidence = await fixture.state.read((unit) => unit.observer.findCaptureEvidence(workId));
    assert.ok(terminal);
    assert.ok(evidence);
    assert.equal(terminal.completedPhase, "terminal");
    assert.deepEqual(evidence.captures, [capture]);
    const expectedBytes = new TextEncoder().encode(
      JSON.stringify({ type: "capture", ...capture }) + "\n",
    );
    assert.deepEqual(new Uint8Array(evidence.captureBytes), expectedBytes);
    assert.equal(terminal.progress.terminal?.capturedRecordCount, 1);
    assert.equal(terminal.progress.terminal?.encodedOutputBytes, expectedBytes.byteLength);
    await fixture.cleanup({ id: target.namespaceId });
  },
);

test(
  "PostgreSQL observer worker advances exactly one ready invocation through terminal observation",
  requiresPostgres,
  async (context) => {
    const fixture = await createBackendFixture(context);
    const controller = createBackendController(fixture, { nativeWorkerSupport: "custom-image" });
    const target = await createObserverTarget(fixture);
    const workId = await admitObserverInvocation(fixture, target);
    const claim = await claimIsolatedWork(fixture.pool, { workId });
    assert.ok(claim, "the admitted observer invocation must be claimed from the queue");
    assert.equal(claim.idempotencyKey, workId);

    const inert = createObserverCreationExecutor();
    for (const expectedCode of [
      "OBSERVER_TARGET_RESOLVED",
      "OBSERVER_CREATED",
      "OBSERVER_READY",
      "OBSERVER_TERMINAL",
    ]) {
      const outcome = await controller.processObserverInvocation(claim, {
        executor: inert.executor,
      });
      assert.deepEqual(outcome, { outcome: "pending", code: expectedCode });
    }

    const terminal = await fixture.state.read((unit) => unit.observer.findByWorkId(workId));
    assert.ok(terminal);
    assert.equal(terminal.completedPhase, "terminal");
    assert.equal(terminal.status, "running");
    assert.deepEqual(terminal.progress.terminal, {
      startedAt: "2026-11-22T17:00:02.000Z",
      captureDeadlineAt: "2026-11-22T17:01:02.000Z",
      captureStoppedAt: "2026-11-22T17:00:03.000Z",
      terminalCompletedAt: "2026-11-22T17:00:04.000Z",
      startOutcome: "succeeded",
      stopOutcome: "succeeded",
      boundsReached: [],
      capturedRecordCount: 0,
      encodedOutputBytes: 0,
    });
    assert.equal(terminal.progress.cleanup, undefined);
    assert.deepEqual(inert.calls, ["resolveTarget", "createObserver", "awaitReadiness", "observe"]);

    const completed = await controller.processObserverInvocation(claim, {
      executor: inert.executor,
    });
    assert.deepEqual(completed, { outcome: "succeeded" });

    const settled = await fixture.state.read((unit) => unit.observer.findByWorkId(workId));
    assert.ok(settled);
    assert.equal(settled.completedPhase, "cleanup");
    assert.equal(settled.status, "succeeded");
    assert.deepEqual(inert.calls, [
      "resolveTarget",
      "createObserver",
      "awaitReadiness",
      "observe",
      "cleanup",
    ]);

    await fixture.cleanup({ id: target.namespaceId });
  },
);

test(
  "PostgreSQL observer worker settles exactly one terminal invocation through ordinary cleanup",
  requiresPostgres,
  async (context) => {
    const fixture = await createBackendFixture(context);
    const controller = createBackendController(fixture, { nativeWorkerSupport: "custom-image" });
    const target = await createObserverTarget(fixture);
    const workId = await admitObserverInvocation(fixture, target);
    const claim = await claimIsolatedWork(fixture.pool, { workId });
    assert.ok(claim, "the admitted observer invocation must be claimed from the queue");
    assert.equal(claim.idempotencyKey, workId);

    const inert = createObserverCreationExecutor();
    for (const expectedCode of [
      "OBSERVER_TARGET_RESOLVED",
      "OBSERVER_CREATED",
      "OBSERVER_READY",
      "OBSERVER_TERMINAL",
    ]) {
      const outcome = await controller.processObserverInvocation(claim, {
        executor: inert.executor,
      });
      assert.deepEqual(outcome, { outcome: "pending", code: expectedCode });
    }

    const terminal = await fixture.state.read((unit) => unit.observer.findByWorkId(workId));
    assert.ok(terminal);
    assert.equal(terminal.completedPhase, "terminal");
    assert.equal(terminal.status, "running");
    assert.equal(terminal.progress.cleanup, undefined);
    assert.deepEqual(inert.calls, ["resolveTarget", "createObserver", "awaitReadiness", "observe"]);

    const completed = await controller.processObserverInvocation(claim, {
      executor: inert.executor,
    });
    assert.deepEqual(completed, { outcome: "succeeded" });

    const cleaned = await fixture.state.read((unit) => unit.observer.findByWorkId(workId));
    assert.ok(cleaned);
    assert.equal(cleaned.completedPhase, "cleanup");
    assert.equal(cleaned.status, "succeeded");
    assert.deepEqual(cleaned.progress.cleanup, {
      terminationRequestedAt: "2026-11-22T17:00:04.000Z",
      graceDeadline: "2026-11-22T17:00:09.000Z",
      forceRemovalOutcome: "not_required",
      absenceVerifiedAt: "2026-11-22T17:00:09.000Z",
      targetTeardownAuthorized: true,
    });
    assert.deepEqual(inert.calls, [
      "resolveTarget",
      "createObserver",
      "awaitReadiness",
      "observe",
      "cleanup",
    ]);

    await fixture.cleanup({ id: target.namespaceId });
  },
);

test(
  "PostgreSQL observer invocation cancels before observer creation with verified absence only",
  requiresPostgres,
  async (context) => {
    const fixture = await createBackendFixture(context);
    const target = await createObserverTarget(fixture);
    const workId = await admitObserverInvocation(fixture, target);
    const claim = await claimIsolatedWork(fixture.pool, { workId });
    assert.ok(claim, "the admitted observer invocation must be claimed from the queue");
    assert.equal(claim.idempotencyKey, workId);

    const cancelled = await fixture.state.transact((unit) =>
      unit.observer.cancel(
        claim,
        {
          completedPhase: "cleanup",
          status: "cancelled",
          progress: {
            observerAbsence: {
              reason: "observer_not_created",
              absenceVerifiedAt: "2026-11-22T17:00:00.000Z",
              targetTeardownAuthorized: true,
            },
          },
        },
        {
          code: "OBSERVER_CANCELLED_BEFORE_CREATION",
          message: "Observer was not created.",
        },
      ),
    );

    assert.equal(cancelled.completedPhase, "cleanup");
    assert.equal(cancelled.status, "cancelled");
    assert.deepEqual(cancelled.progress.observerAbsence, {
      reason: "observer_not_created",
      absenceVerifiedAt: "2026-11-22T17:00:00.000Z",
      targetTeardownAuthorized: true,
    });
    assert.equal(cancelled.progress.targetResolution, undefined);
    assert.equal(cancelled.progress.observer, undefined);
    assert.equal(cancelled.progress.readiness, undefined);
    assert.equal(cancelled.progress.terminal, undefined);
    assert.equal(cancelled.progress.cleanup, undefined);
    assert.equal(cancelled.progress.retryResume, undefined);

    await fixture.cleanup({ id: target.namespaceId });
  },
);

test(
  "PostgreSQL observer invocation fails permanently before observer creation with verified absence only",
  requiresPostgres,
  async (context) => {
    const fixture = await createBackendFixture(context);
    const target = await createObserverTarget(fixture);
    const workId = await admitObserverInvocation(fixture, target);
    const claim = await claimIsolatedWork(fixture.pool, { workId });
    assert.ok(claim, "the admitted observer invocation must be claimed from the queue");
    assert.equal(claim.idempotencyKey, workId);

    const failed = await fixture.state.transact((unit) =>
      unit.observer.recordFailure(
        claim,
        {
          completedPhase: "cleanup",
          status: "failed",
          progress: {
            observerAbsence: {
              reason: "observer_not_created",
              absenceVerifiedAt: "2026-11-22T17:00:00.000Z",
              targetTeardownAuthorized: true,
            },
          },
        },
        {
          disposition: "permanent",
          code: "OBSERVER_FAILED_BEFORE_CREATION",
          message: "Observer creation did not occur.",
        },
      ),
    );

    assert.equal(failed.completedPhase, "cleanup");
    assert.equal(failed.status, "failed");
    assert.deepEqual(failed.progress.observerAbsence, {
      reason: "observer_not_created",
      absenceVerifiedAt: "2026-11-22T17:00:00.000Z",
      targetTeardownAuthorized: true,
    });
    assert.equal(failed.progress.targetResolution, undefined);
    assert.equal(failed.progress.observer, undefined);
    assert.equal(failed.progress.readiness, undefined);
    assert.equal(failed.progress.terminal, undefined);
    assert.equal(failed.progress.cleanup, undefined);
    assert.equal(failed.progress.retryResume, undefined);

    await fixture.cleanup({ id: target.namespaceId });
  },
);

test(
  "PostgreSQL observer invocation retries from verified pre-creation absence to target resolution",
  requiresPostgres,
  async (context) => {
    const fixture = await createBackendFixture(context);
    const controller = createBackendController(fixture, { nativeWorkerSupport: "custom-image" });
    const target = await createObserverTarget(fixture);
    const workId = await admitObserverInvocation(fixture, target);
    const claim = await claimIsolatedWork(fixture.pool, { workId });
    assert.ok(claim, "the admitted observer invocation must be claimed from the queue");
    assert.equal(claim.idempotencyKey, workId);

    const retried = await fixture.state.transact((unit) =>
      unit.observer.recordFailure(
        claim,
        {
          completedPhase: "cleanup",
          status: "running",
          progress: {
            observerAbsence: {
              reason: "observer_not_created",
              absenceVerifiedAt: "2026-11-22T17:00:00.000Z",
              targetTeardownAuthorized: true,
            },
            retryResume: {
              failedPhase: "admitted",
              resumeFrom: "target_resolution",
            },
          },
        },
        {
          disposition: "retry",
          code: "OBSERVER_RETRY_BEFORE_CREATION",
          message: "Retry observer execution after verified absence.",
        },
      ),
    );

    assert.equal(retried.completedPhase, "cleanup");
    assert.equal(retried.status, "running");
    assert.deepEqual(retried.progress.observerAbsence, {
      reason: "observer_not_created",
      absenceVerifiedAt: "2026-11-22T17:00:00.000Z",
      targetTeardownAuthorized: true,
    });
    assert.deepEqual(retried.progress.retryResume, {
      failedPhase: "admitted",
      resumeFrom: "target_resolution",
    });
    assert.equal(retried.progress.targetResolution, undefined);
    assert.equal(retried.progress.observer, undefined);
    assert.equal(retried.progress.readiness, undefined);
    assert.equal(retried.progress.terminal, undefined);
    assert.equal(retried.progress.cleanup, undefined);

    await fixture.pool.query(
      "UPDATE occ.controller_work SET available_at = clock_timestamp(), updated_at = clock_timestamp() WHERE idempotency_key = $1 AND work_kind = $2 AND state = $3",
      [workId, "observer", "queued"],
    );

    const resumedClaim = await claimIsolatedWork(fixture.pool, { workId });
    assert.ok(resumedClaim, "the retryable observer invocation must return to the queue");
    assert.equal(resumedClaim.idempotencyKey, workId);

    const inert = createObserverCreationExecutor();
    const resumed = await controller.processObserverInvocation(resumedClaim, {
      executor: inert.executor,
    });
    assert.deepEqual(resumed, {
      outcome: "pending",
      code: "OBSERVER_TARGET_RESOLVED",
    });

    const reset = await fixture.state.read((unit) => unit.observer.findByWorkId(workId));
    assert.ok(reset);
    assert.equal(reset.completedPhase, "target_resolved");
    assert.equal(reset.status, "running");
    assert.deepEqual(reset.progress, {
      targetResolution: {
        targetContainerId: "c".repeat(64),
        namespaceNetworkId: "d".repeat(64),
        targetIdentity: "agent-runtime-v1",
        observedAt: "2026-11-22T17:00:00.000Z",
      },
    });
    assert.deepEqual(inert.calls, ["resolveTarget"]);

    for (const expectedCode of ["OBSERVER_CREATED", "OBSERVER_READY", "OBSERVER_TERMINAL"]) {
      const outcome = await controller.processObserverInvocation(resumedClaim, {
        executor: inert.executor,
      });
      assert.deepEqual(outcome, { outcome: "pending", code: expectedCode });
    }

    const completed = await controller.processObserverInvocation(resumedClaim, {
      executor: inert.executor,
    });
    assert.deepEqual(completed, { outcome: "succeeded" });
    assert.deepEqual(inert.calls, [
      "resolveTarget",
      "createObserver",
      "awaitReadiness",
      "observe",
      "cleanup",
    ]);

    await fixture.cleanup({ id: target.namespaceId });
  },
);

test(
  "PostgreSQL observer retry-resumed target unavailability remains retryable after verified absence",
  requiresPostgres,
  async (context) => {
    const fixture = await createBackendFixture(context);
    const controller = createBackendController(fixture, { nativeWorkerSupport: "custom-image" });
    const target = await createObserverTarget(fixture);
    const workId = await admitObserverInvocation(fixture, target);
    const claim = await claimIsolatedWork(fixture.pool, { workId });
    assert.ok(claim, "the admitted observer invocation must be claimed from the queue");

    const retried = await fixture.state.transact((unit) =>
      unit.observer.recordFailure(
        claim,
        {
          completedPhase: "cleanup",
          status: "running",
          progress: {
            observerAbsence: {
              reason: "observer_not_created",
              absenceVerifiedAt: "2026-11-22T17:00:00.000Z",
              targetTeardownAuthorized: true,
            },
            retryResume: {
              failedPhase: "admitted",
              resumeFrom: "target_resolution",
            },
          },
        },
        {
          disposition: "retry",
          code: "OBSERVER_RETRY_BEFORE_CREATION",
          message: "Retry observer execution after verified absence.",
        },
      ),
    );

    await fixture.pool.query(
      "UPDATE occ.controller_work SET available_at = clock_timestamp(), updated_at = clock_timestamp() WHERE idempotency_key = $1 AND work_kind = $2 AND state = $3",
      [workId, "observer", "queued"],
    );
    const resumedClaim = await claimIsolatedWork(fixture.pool, { workId });
    assert.ok(resumedClaim, "the retryable observer invocation must return to the queue");

    const unavailable = createUnavailableTargetExecutor();
    const outcome = await controller.processObserverInvocation(resumedClaim, {
      executor: unavailable.executor,
    });
    assert.deepEqual(outcome, {
      outcome: "retry",
      code: "OBSERVER_TARGET_UNAVAILABLE",
    });
    assert.deepEqual(unavailable.calls, ["resolveTarget"]);

    const unchanged = await fixture.state.read((unit) => unit.observer.findByWorkId(workId));
    assert.ok(unchanged);
    assert.equal(unchanged.completedPhase, "cleanup");
    assert.equal(unchanged.status, "running");
    assert.deepEqual(unchanged.progress, retried.progress);
    assert.equal(unchanged.progress.targetResolution, undefined);

    await fixture.cleanup({ id: target.namespaceId });
  },
);
test(
  "PostgreSQL observer invocation defers failed cleanup and resumes cleanup only",
  requiresPostgres,
  async (context) => {
    const fixture = await createBackendFixture(context);
    const controller = createBackendController(fixture, { nativeWorkerSupport: "custom-image" });
    const target = await createObserverTarget(fixture);
    const workId = await admitObserverInvocation(fixture, target);
    const claim = await claimIsolatedWork(fixture.pool, { workId });
    assert.ok(claim, "the admitted observer invocation must be claimed from the queue");
    assert.equal(claim.idempotencyKey, workId);

    const inert = createObserverCreationExecutor();
    for (const expectedCode of [
      "OBSERVER_TARGET_RESOLVED",
      "OBSERVER_CREATED",
      "OBSERVER_READY",
      "OBSERVER_TERMINAL",
    ]) {
      const outcome = await controller.processObserverInvocation(claim, {
        executor: inert.executor,
      });
      assert.deepEqual(outcome, { outcome: "pending", code: expectedCode });
    }

    const terminal = await fixture.state.read((unit) => unit.observer.findByWorkId(workId));
    assert.ok(terminal);
    assert.equal(terminal.completedPhase, "terminal");
    assert.equal(terminal.status, "running");
    assert.equal(terminal.progress.cleanup, undefined);
    const terminalCaptureEvidence = await fixture.state.read((unit) =>
      unit.observer.findCaptureEvidence(workId),
    );
    assert.ok(terminalCaptureEvidence);
    assert.equal(terminalCaptureEvidence.contractId, "observer-evidence-v1");
    assert.equal(terminalCaptureEvidence.destinationId, "observer-evidence-destination-v1");
    assert.deepEqual(terminalCaptureEvidence.captures, []);
    assert.equal(terminalCaptureEvidence.captureBytes.byteLength, 0);

    const deferred = await fixture.state.transact((unit) =>
      unit.observer.recordFailure(
        claim,
        {
          completedPhase: "terminal",
          status: "running",
          progress: {
            ...terminal.progress,
            retryResume: {
              failedPhase: "cleanup",
              resumeFrom: "cleanup",
            },
          },
        },
        {
          disposition: "defer",
          code: "OBSERVER_CLEANUP_DEFERRED",
          message: "Observer cleanup remains pending.",
          delayMs: 1,
        },
      ),
    );

    assert.equal(deferred.completedPhase, "terminal");
    assert.equal(deferred.status, "running");
    assert.deepEqual(deferred.progress.retryResume, {
      failedPhase: "cleanup",
      resumeFrom: "cleanup",
    });
    assert.equal(deferred.progress.cleanup, undefined);
    assert.deepEqual(inert.calls, ["resolveTarget", "createObserver", "awaitReadiness", "observe"]);

    await fixture.pool.query(
      "UPDATE occ.controller_work SET available_at = clock_timestamp(), updated_at = clock_timestamp() WHERE idempotency_key = $1 AND work_kind = $2 AND state = $3",
      [workId, "observer", "queued"],
    );

    const resumedClaim = await claimIsolatedWork(fixture.pool, { workId });
    assert.ok(resumedClaim, "the deferred observer cleanup must return to the queue");
    assert.equal(resumedClaim.idempotencyKey, workId);

    const completed = await controller.processObserverInvocation(resumedClaim, {
      executor: inert.executor,
    });
    assert.deepEqual(completed, { outcome: "succeeded" });

    const cleaned = await fixture.state.read((unit) => unit.observer.findByWorkId(workId));
    assert.ok(cleaned);
    assert.equal(cleaned.completedPhase, "cleanup");
    assert.equal(cleaned.status, "succeeded");
    const cleanedCaptureEvidence = await fixture.state.read((unit) =>
      unit.observer.findCaptureEvidence(workId),
    );
    assert.deepEqual(cleanedCaptureEvidence, terminalCaptureEvidence);
    assert.deepEqual(inert.calls, [
      "resolveTarget",
      "createObserver",
      "awaitReadiness",
      "observe",
      "cleanup",
    ]);

    await fixture.cleanup({ id: target.namespaceId });
  },
);
test(
  "PostgreSQL observer worker rejects an expired claim before any executor effect",
  requiresPostgres,
  async (context) => {
    const fixture = await createBackendFixture(context);
    const controller = createBackendController(fixture, {
      nativeWorkerSupport: "custom-image",
    });
    const target = await createObserverTarget(fixture);
    const workId = await admitObserverInvocation(fixture, target);
    const claim = await claimIsolatedWork(fixture.pool, { workId });

    assert.ok(claim, "the admitted observer invocation must be claimed from the queue");
    assert.equal(claim.idempotencyKey, workId);

    const expired = await fixture.pool.query(
      "UPDATE occ.controller_work SET lease_expires_at = clock_timestamp() - interval '1 second', updated_at = clock_timestamp() WHERE idempotency_key = $1 AND work_kind = $2 AND state = $3 AND claim_token = $4::uuid",
      [workId, "observer", "claimed", claim.claimToken],
    );
    assert.equal(expired.rowCount, 1, "test must expire exactly its observer claim");

    const calls: string[] = [];
    const executor: ObserverExecutor = {
      backendVersion: "docker-observer-container-v1",

      async resolveTarget() {
        calls.push("resolveTarget");
        return assert.fail("expired observer claim must not resolve a target");
      },

      async createObserver() {
        calls.push("createObserver");
        return assert.fail("expired observer claim must not create an observer");
      },
      async reconcileObserverCreation() {
        calls.push("reconcileObserverCreation");
        return assert.fail("expired observer claim must not reconcile observer creation");
      },
      async awaitReadiness() {
        calls.push("awaitReadiness");
        return assert.fail("expired observer claim must not await readiness");
      },

      async observe() {
        calls.push("observe");
        return assert.fail("expired observer claim must not observe traffic");
      },

      async cleanup() {
        calls.push("cleanup");
        return assert.fail("expired observer claim must not perform cleanup");
      },
    };

    await assert.rejects(
      controller.processObserverInvocation(claim, { executor }),
      /exact persisted controller work/,
    );

    assert.deepEqual(calls, []);

    const unchanged = await fixture.state.read((unit) => unit.observer.findByWorkId(workId));

    assert.ok(unchanged);
    assert.equal(unchanged.completedPhase, "admitted");
    assert.equal(unchanged.status, "queued");
    assert.deepEqual(unchanged.progress, {});

    const restored = await fixture.pool.query(
      "UPDATE occ.controller_work SET state = $2, claim_token = NULL, lease_expires_at = NULL, updated_at = clock_timestamp() WHERE idempotency_key = $1 AND work_kind = $3 AND state = $4 AND claim_token = $5::uuid",
      [workId, "queued", "observer", "claimed", claim.claimToken],
    );

    assert.equal(restored.rowCount, 1, "test must restore exactly its observer work item");

    await fixture.cleanup({ id: target.namespaceId });
  },
);

test(
  "PostgreSQL observer terminal checkpoint loses neither lifecycle nor capture atomicity on expired claim",
  requiresPostgres,
  async (context) => {
    const fixture = await createBackendFixture(context);
    const controller = createBackendController(fixture, { nativeWorkerSupport: "custom-image" });
    const target = await createObserverTarget(fixture);
    const workId = await admitObserverInvocation(fixture, target);
    const claim = await claimIsolatedWork(fixture.pool, { workId });
    assert.ok(claim);

    const runtime = createObserverCreationExecutor();
    for (const expectedCode of ["OBSERVER_TARGET_RESOLVED", "OBSERVER_CREATED", "OBSERVER_READY"]) {
      const outcome = await controller.processObserverInvocation(claim, {
        executor: runtime.executor,
      });
      assert.deepEqual(outcome, { outcome: "pending", code: expectedCode });
    }

    const ready = await fixture.state.read((unit) => unit.observer.findByWorkId(workId));
    assert.ok(ready);
    assert.equal(ready.completedPhase, "ready");
    assert.equal(ready.progress.terminal, undefined);
    assert.equal(
      await fixture.state.read((unit) => unit.observer.findCaptureEvidence(workId)),
      undefined,
    );

    const expired = await fixture.pool.query(
      "UPDATE occ.controller_work SET lease_expires_at = clock_timestamp() - interval '1 second', updated_at = clock_timestamp() WHERE idempotency_key = $1 AND work_kind = $2 AND state = $3 AND claim_token = $4::uuid",
      [workId, "observer", "claimed", claim.claimToken],
    );
    assert.equal(expired.rowCount, 1);

    await assert.rejects(
      controller.processObserverInvocation(claim, { executor: runtime.executor }),
    );

    const unchanged = await fixture.state.read((unit) => unit.observer.findByWorkId(workId));
    const evidence = await fixture.state.read((unit) => unit.observer.findCaptureEvidence(workId));
    assert.ok(unchanged);
    assert.equal(unchanged.completedPhase, "ready");
    assert.equal(unchanged.progress.terminal, undefined);
    assert.equal(evidence, undefined);
    assert.deepEqual(runtime.calls, ["resolveTarget", "createObserver", "awaitReadiness"]);

    const restored = await fixture.pool.query(
      "UPDATE occ.controller_work SET state = $2, claim_token = NULL, lease_expires_at = NULL, updated_at = clock_timestamp() WHERE idempotency_key = $1 AND work_kind = $3 AND state = $4 AND claim_token = $5::uuid",
      [workId, "queued", "observer", "claimed", claim.claimToken],
    );
    assert.equal(restored.rowCount, 1);

    await fixture.cleanup({ id: target.namespaceId });
  },
);
test(
  "PostgreSQL observer worker aborts in-flight observation on claim loss without terminal persistence",
  requiresPostgres,
  async (context) => {
    const fixture = await createBackendFixture(context);
    const controller = createBackendController(fixture, { nativeWorkerSupport: "custom-image" });
    const target = await createObserverTarget(fixture);
    const workId = await admitObserverInvocation(fixture, target);
    const claim = await claimIsolatedWork(fixture.pool, { workId });
    assert.ok(claim);
    const setup = createObserverCreationExecutor();
    for (const expectedCode of ["OBSERVER_TARGET_RESOLVED", "OBSERVER_CREATED", "OBSERVER_READY"]) {
      const outcome = await controller.processObserverInvocation(claim, {
        executor: setup.executor,
      });
      assert.deepEqual(outcome, { outcome: "pending", code: expectedCode });
    }
    const ready = await fixture.state.read((unit) => unit.observer.findByWorkId(workId));
    assert.ok(ready);
    assert.equal(ready.completedPhase, "ready");
    let observationStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      observationStarted = resolve;
    });
    let observationAborted = false;
    const executor: ObserverExecutor = {
      ...setup.executor,
      async observe(_context, _target, _observer, _readiness, signal) {
        setup.calls.push("observe");
        observationStarted();
        return await new Promise((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              observationAborted = true;
              reject(signal.reason);
            },
            { once: true },
          );
        });
      },
    };
    const base = createDevelopmentComputeDriver();
    const compute: ComputeDriver = Object.freeze({
      ...base,
      createObserverExecutor: () => executor,
    });
    const worker = new ObserverWorker({
      compute,
      controller,
      pool: fixture.pool,
      leaseDurationMs: 90,
    });
    const processing = worker.process(claim);
    await started;
    const expired = await fixture.pool.query(
      `UPDATE occ.controller_work SET lease_expires_at = clock_timestamp() - interval '1 second', updated_at = clock_timestamp() WHERE idempotency_key = $1 AND work_kind = $2 AND state = $3 AND claim_token = $4::uuid`,
      [workId, "observer", "claimed", claim.claimToken],
    );
    assert.equal(expired.rowCount, 1);
    await assert.rejects(processing, { name: "WorkClaimLostError" });
    assert.equal(observationAborted, true);
    const unchanged = await fixture.state.read((unit) => unit.observer.findByWorkId(workId));
    const evidence = await fixture.state.read((unit) => unit.observer.findCaptureEvidence(workId));
    assert.ok(unchanged);
    assert.equal(unchanged.completedPhase, "ready");
    assert.equal(unchanged.status, "running");
    assert.equal(unchanged.progress.terminal, undefined);
    assert.equal(evidence, undefined);
    assert.deepEqual(setup.calls, ["resolveTarget", "createObserver", "awaitReadiness", "observe"]);
    const recoveryQueue = new PostgresWorkQueue(fixture.pool, {
      workKind: "observer",
      maxAttempts: 2,
      random: () => 0,
    });
    const recovered = await recoveryQueue.recoverStale();
    assert.equal(recovered.recovered, 1);
    assert.equal(recovered.requeued, 1);
    assert.equal(recovered.failedPermanent, 0);
    const replayClaim = await recoveryQueue.claim();
    assert.ok(replayClaim, "recovered observation work must be claimable again");
    assert.equal(replayClaim.idempotencyKey, workId);
    assert.notEqual(replayClaim.claimToken, claim.claimToken);
    assert.equal(replayClaim.attemptCount, claim.attemptCount + 1);
    const replayCapture = Object.freeze({
      observedAt: "2026-11-22T17:00:05.000Z",
      queryName: "replay-only.example.",
      queryType: 28,
    });
    const replay = createObserverCreationExecutor("created", replayCapture);
    const replayCompute: ComputeDriver = Object.freeze({
      ...base,
      createObserverExecutor: () => replay.executor,
    });
    const replayWorker = new ObserverWorker({
      compute: replayCompute,
      controller,
      pool: fixture.pool,
      leaseDurationMs: 30_000,
    });
    const replayOutcome = await replayWorker.process(replayClaim);
    assert.deepEqual(replayOutcome, { outcome: "pending", code: "OBSERVER_TERMINAL" });
    assert.deepEqual(replay.calls, ["observe"]);
    const replayTerminal = await fixture.state.read((unit) => unit.observer.findByWorkId(workId));
    const replayEvidence = await fixture.state.read((unit) =>
      unit.observer.findCaptureEvidence(workId),
    );
    assert.ok(replayTerminal);
    assert.ok(replayEvidence);
    assert.equal(replayTerminal.completedPhase, "terminal");
    assert.equal(replayTerminal.status, "running");
    assert.deepEqual(replayEvidence.captures, [replayCapture]);
    const replayBytes = new TextEncoder().encode(
      JSON.stringify({ type: "capture", ...replayCapture }) + "\n",
    );
    assert.deepEqual(new Uint8Array(replayEvidence.captureBytes), replayBytes);
    assert.equal(replayTerminal.progress.terminal?.capturedRecordCount, 1);
    assert.equal(replayTerminal.progress.terminal?.encodedOutputBytes, replayBytes.byteLength);
    assert.equal(replayTerminal.progress.cleanup, undefined);
    await fixture.cleanup({ id: target.namespaceId });
  },
);
test(
  "PostgreSQL observer observation retry exhaustion hands off to cleanup only",
  requiresPostgres,
  async (context) => {
    const fixture = await createBackendFixture(context);
    const controller = createBackendController(fixture, { nativeWorkerSupport: "custom-image" });
    const target = await createObserverTarget(fixture);
    const workId = await admitObserverInvocation(fixture, target);
    const claim = await claimIsolatedWork(fixture.pool, { workId });
    assert.ok(claim);
    const setup = createObserverCreationExecutor();
    for (const expectedCode of ["OBSERVER_TARGET_RESOLVED", "OBSERVER_CREATED", "OBSERVER_READY"]) {
      const outcome = await controller.processObserverInvocation(claim, {
        executor: setup.executor,
      });
      assert.deepEqual(outcome, { outcome: "pending", code: expectedCode });
    }
    const ready = await fixture.state.read((unit) => unit.observer.findByWorkId(workId));
    assert.ok(ready);
    assert.equal(ready.completedPhase, "ready");
    let observationStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      observationStarted = resolve;
    });
    let observationAborted = false;
    const executor: ObserverExecutor = {
      ...setup.executor,
      async observe(_context, _target, _observer, _readiness, signal) {
        setup.calls.push("observe");
        observationStarted();
        return await new Promise((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              observationAborted = true;
              reject(signal.reason);
            },
            { once: true },
          );
        });
      },
    };
    const base = createDevelopmentComputeDriver();
    const compute: ComputeDriver = Object.freeze({
      ...base,
      createObserverExecutor: () => executor,
    });
    const worker = new ObserverWorker({
      compute,
      controller,
      pool: fixture.pool,
      leaseDurationMs: 90,
    });
    const processing = worker.process(claim);
    await started;
    const expired = await fixture.pool.query(
      `UPDATE occ.controller_work SET lease_expires_at = clock_timestamp() - interval '1 second', updated_at = clock_timestamp() WHERE idempotency_key = $1 AND work_kind = $2 AND state = $3 AND claim_token = $4::uuid`,
      [workId, "observer", "claimed", claim.claimToken],
    );
    assert.equal(expired.rowCount, 1);
    await assert.rejects(processing, { name: "WorkClaimLostError" });
    assert.equal(observationAborted, true);
    const unchanged = await fixture.state.read((unit) => unit.observer.findByWorkId(workId));
    const evidence = await fixture.state.read((unit) => unit.observer.findCaptureEvidence(workId));
    assert.ok(unchanged);
    assert.equal(unchanged.completedPhase, "ready");
    assert.equal(unchanged.status, "running");
    assert.equal(unchanged.progress.terminal, undefined);
    assert.equal(evidence, undefined);
    assert.deepEqual(setup.calls, ["resolveTarget", "createObserver", "awaitReadiness", "observe"]);
    const recoveryQueue = new PostgresWorkQueue(fixture.pool, {
      workKind: "observer",
      maxAttempts: 2,
      random: () => 0,
    });
    const recovered = await recoveryQueue.recoverStale();
    assert.equal(recovered.recovered, 1);
    assert.equal(recovered.requeued, 1);
    assert.equal(recovered.failedPermanent, 0);
    const replayClaim = await recoveryQueue.claim();
    assert.ok(replayClaim, "recovered observation work must be claimable again");
    assert.equal(replayClaim.idempotencyKey, workId);
    assert.notEqual(replayClaim.claimToken, claim.claimToken);
    assert.equal(replayClaim.attemptCount, claim.attemptCount + 1);
    let secondObservationStarted!: () => void;
    const secondStarted = new Promise<void>((resolve) => {
      secondObservationStarted = resolve;
    });
    let secondObservationAborted = false;
    const secondExecutor: ObserverExecutor = {
      ...setup.executor,
      async observe(_context, _target, _observer, _readiness, signal) {
        setup.calls.push("observe");
        secondObservationStarted();
        return await new Promise((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              secondObservationAborted = true;
              reject(signal.reason);
            },
            { once: true },
          );
        });
      },
    };
    const secondCompute: ComputeDriver = Object.freeze({
      ...base,
      createObserverExecutor: () => secondExecutor,
    });
    const secondWorker = new ObserverWorker({
      compute: secondCompute,
      controller,
      pool: fixture.pool,
      leaseDurationMs: 90,
    });
    const secondProcessing = secondWorker.process(replayClaim);
    await secondStarted;
    const secondExpired = await fixture.pool.query(
      `UPDATE occ.controller_work SET lease_expires_at = clock_timestamp() - interval '1 second', updated_at = clock_timestamp() WHERE idempotency_key = $1 AND work_kind = $2 AND state = $3 AND claim_token = $4::uuid`,
      [workId, "observer", "claimed", replayClaim.claimToken],
    );
    assert.equal(secondExpired.rowCount, 1);
    await assert.rejects(secondProcessing, { name: "WorkClaimLostError" });
    assert.equal(secondObservationAborted, true);
    assert.deepEqual(setup.calls, [
      "resolveTarget",
      "createObserver",
      "awaitReadiness",
      "observe",
      "observe",
    ]);
    const exhaustedRecovery = await recoveryQueue.recoverStale();
    assert.equal(exhaustedRecovery.recovered, 1);
    assert.equal(exhaustedRecovery.requeued, 1);
    assert.equal(exhaustedRecovery.failedPermanent, 0);
    const handedOff = await fixture.state.read((unit) => unit.observer.findByWorkId(workId));
    const handedOffEvidence = await fixture.state.read((unit) =>
      unit.observer.findCaptureEvidence(workId),
    );
    assert.ok(handedOff);
    assert.equal(handedOff.completedPhase, "ready");
    assert.equal(handedOff.status, "running");
    assert.deepEqual(handedOff.progress.observationExhaustion?.reason, "attempts_exhausted");
    assert.equal(typeof handedOff.progress.observationExhaustion?.exhaustedAt, "string");
    assert.equal(handedOff.progress.terminal, undefined);
    assert.equal(handedOff.progress.cleanup, undefined);
    assert.equal(handedOffEvidence, undefined);
    const handedOffWork = await recoveryQueue.findWork(workId);
    assert.ok(handedOffWork);
    assert.equal(handedOffWork.state, "queued");
    assert.equal(handedOffWork.attemptCount, 1);
    const cleanupClaim = await recoveryQueue.claim();
    assert.ok(cleanupClaim, "exhausted observation work must reserve one cleanup claim");
    assert.equal(cleanupClaim.idempotencyKey, workId);
    assert.equal(cleanupClaim.attemptCount, 2);
    const cleanupOnlyCalls: string[] = [];
    const cleanupExecutor: ObserverExecutor = {
      ...setup.executor,
      async observe() {
        assert.fail("exhausted observation work must not observe again");
      },
      async cleanup(context, targetResolution, observer, signal) {
        cleanupOnlyCalls.push("cleanup");
        return setup.executor.cleanup(context, targetResolution, observer, signal);
      },
    };
    const cleanupCompute: ComputeDriver = Object.freeze({
      ...base,
      createObserverExecutor: () => cleanupExecutor,
    });
    const cleanupWorker = new ObserverWorker({
      compute: cleanupCompute,
      controller,
      pool: fixture.pool,
      leaseDurationMs: 30_000,
    });
    const cleanupOutcome = await cleanupWorker.process(cleanupClaim);
    assert.deepEqual(cleanupOutcome, {
      outcome: "settled",
      code: "OBSERVER_OBSERVATION_ATTEMPTS_EXHAUSTED",
    });
    assert.deepEqual(cleanupOnlyCalls, ["cleanup"]);
    const settled = await fixture.state.read((unit) => unit.observer.findByWorkId(workId));
    const settledEvidence = await fixture.state.read((unit) =>
      unit.observer.findCaptureEvidence(workId),
    );
    const settledWork = await recoveryQueue.findWork(workId);
    assert.ok(settled);
    assert.ok(settledWork);
    assert.equal(settled.completedPhase, "cleanup");
    assert.equal(settled.status, "failed");
    assert.equal(settled.progress.observationExhaustion?.reason, "attempts_exhausted");
    assert.ok(settled.progress.cleanup);
    assert.equal(settled.progress.terminal, undefined);
    assert.equal(settledEvidence, undefined);
    assert.equal(settledWork.state, "failed_permanent");
    assert.equal(settledWork.attemptCount, 2);
    assert.equal(settledWork.claimToken, undefined);
    assert.equal(settledWork.leaseExpiresAt, undefined);
    assert.ok(settledWork.completedAt);
    assert.equal(settledWork.reasonCode, "OBSERVER_OBSERVATION_ATTEMPTS_EXHAUSTED");
    await fixture.cleanup({ id: target.namespaceId });
  },
);
test(
  "PostgreSQL exhausted observer cleanup claim loss requeues cleanup only",
  requiresPostgres,
  async (context) => {
    const fixture = await createBackendFixture(context);
    const controller = createBackendController(fixture, { nativeWorkerSupport: "custom-image" });
    const target = await createObserverTarget(fixture);
    const workId = await admitObserverInvocation(fixture, target);
    const claim = await claimIsolatedWork(fixture.pool, { workId });
    assert.ok(claim);
    const setup = createObserverCreationExecutor();
    for (const expectedCode of ["OBSERVER_TARGET_RESOLVED", "OBSERVER_CREATED", "OBSERVER_READY"]) {
      const outcome = await controller.processObserverInvocation(claim, {
        executor: setup.executor,
      });
      assert.deepEqual(outcome, { outcome: "pending", code: expectedCode });
    }
    const ready = await fixture.state.read((unit) => unit.observer.findByWorkId(workId));
    assert.ok(ready);
    assert.equal(ready.completedPhase, "ready");
    let observationStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      observationStarted = resolve;
    });
    let observationAborted = false;
    const executor: ObserverExecutor = {
      ...setup.executor,
      async observe(_context, _target, _observer, _readiness, signal) {
        setup.calls.push("observe");
        observationStarted();
        return await new Promise((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              observationAborted = true;
              reject(signal.reason);
            },
            { once: true },
          );
        });
      },
    };
    const base = createDevelopmentComputeDriver();
    const compute: ComputeDriver = Object.freeze({
      ...base,
      createObserverExecutor: () => executor,
    });
    const worker = new ObserverWorker({
      compute,
      controller,
      pool: fixture.pool,
      leaseDurationMs: 90,
    });
    const processing = worker.process(claim);
    await started;
    const expired = await fixture.pool.query(
      `UPDATE occ.controller_work SET lease_expires_at = clock_timestamp() - interval '1 second', updated_at = clock_timestamp() WHERE idempotency_key = $1 AND work_kind = $2 AND state = $3 AND claim_token = $4::uuid`,
      [workId, "observer", "claimed", claim.claimToken],
    );
    assert.equal(expired.rowCount, 1);
    await assert.rejects(processing, { name: "WorkClaimLostError" });
    assert.equal(observationAborted, true);
    const unchanged = await fixture.state.read((unit) => unit.observer.findByWorkId(workId));
    const evidence = await fixture.state.read((unit) => unit.observer.findCaptureEvidence(workId));
    assert.ok(unchanged);
    assert.equal(unchanged.completedPhase, "ready");
    assert.equal(unchanged.status, "running");
    assert.equal(unchanged.progress.terminal, undefined);
    assert.equal(evidence, undefined);
    assert.deepEqual(setup.calls, ["resolveTarget", "createObserver", "awaitReadiness", "observe"]);
    const recoveryQueue = new PostgresWorkQueue(fixture.pool, {
      workKind: "observer",
      maxAttempts: 2,
      random: () => 0,
    });
    const recovered = await recoveryQueue.recoverStale();
    assert.equal(recovered.recovered, 1);
    assert.equal(recovered.requeued, 1);
    assert.equal(recovered.failedPermanent, 0);
    const replayClaim = await recoveryQueue.claim();
    assert.ok(replayClaim, "recovered observation work must be claimable again");
    assert.equal(replayClaim.idempotencyKey, workId);
    assert.notEqual(replayClaim.claimToken, claim.claimToken);
    assert.equal(replayClaim.attemptCount, claim.attemptCount + 1);
    let secondObservationStarted!: () => void;
    const secondStarted = new Promise<void>((resolve) => {
      secondObservationStarted = resolve;
    });
    let secondObservationAborted = false;
    const secondExecutor: ObserverExecutor = {
      ...setup.executor,
      async observe(_context, _target, _observer, _readiness, signal) {
        setup.calls.push("observe");
        secondObservationStarted();
        return await new Promise((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              secondObservationAborted = true;
              reject(signal.reason);
            },
            { once: true },
          );
        });
      },
    };
    const secondCompute: ComputeDriver = Object.freeze({
      ...base,
      createObserverExecutor: () => secondExecutor,
    });
    const secondWorker = new ObserverWorker({
      compute: secondCompute,
      controller,
      pool: fixture.pool,
      leaseDurationMs: 90,
    });
    const secondProcessing = secondWorker.process(replayClaim);
    await secondStarted;
    const secondExpired = await fixture.pool.query(
      `UPDATE occ.controller_work SET lease_expires_at = clock_timestamp() - interval '1 second', updated_at = clock_timestamp() WHERE idempotency_key = $1 AND work_kind = $2 AND state = $3 AND claim_token = $4::uuid`,
      [workId, "observer", "claimed", replayClaim.claimToken],
    );
    assert.equal(secondExpired.rowCount, 1);
    await assert.rejects(secondProcessing, { name: "WorkClaimLostError" });
    assert.equal(secondObservationAborted, true);
    assert.deepEqual(setup.calls, [
      "resolveTarget",
      "createObserver",
      "awaitReadiness",
      "observe",
      "observe",
    ]);
    const exhaustedRecovery = await recoveryQueue.recoverStale();
    assert.equal(exhaustedRecovery.recovered, 1);
    assert.equal(exhaustedRecovery.requeued, 1);
    assert.equal(exhaustedRecovery.failedPermanent, 0);
    const handedOff = await fixture.state.read((unit) => unit.observer.findByWorkId(workId));
    const handedOffEvidence = await fixture.state.read((unit) =>
      unit.observer.findCaptureEvidence(workId),
    );
    assert.ok(handedOff);
    assert.equal(handedOff.completedPhase, "ready");
    assert.equal(handedOff.status, "running");
    assert.deepEqual(handedOff.progress.observationExhaustion?.reason, "attempts_exhausted");
    assert.equal(typeof handedOff.progress.observationExhaustion?.exhaustedAt, "string");
    assert.equal(handedOff.progress.terminal, undefined);
    assert.equal(handedOff.progress.cleanup, undefined);
    assert.equal(handedOffEvidence, undefined);
    const handedOffWork = await recoveryQueue.findWork(workId);
    assert.ok(handedOffWork);
    assert.equal(handedOffWork.state, "queued");
    assert.equal(handedOffWork.attemptCount, 1);
    const cleanupClaim = await recoveryQueue.claim();
    assert.ok(cleanupClaim, "exhausted observation work must reserve a cleanup claim");
    assert.equal(cleanupClaim.idempotencyKey, workId);
    assert.equal(cleanupClaim.attemptCount, 2);
    let cleanupStarted!: () => void;
    const cleanupStart = new Promise<void>((resolve) => {
      cleanupStarted = resolve;
    });
    let cleanupAborted = false;
    const cleanupLossCalls: string[] = [];
    const cleanupLossExecutor: ObserverExecutor = {
      ...setup.executor,
      async observe() {
        assert.fail("exhausted observation cleanup recovery must never observe again");
      },
      async cleanup(_context, _target, _observer, signal) {
        cleanupLossCalls.push("cleanup");
        cleanupStarted();
        return await new Promise((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              cleanupAborted = true;
              reject(signal.reason);
            },
            { once: true },
          );
        });
      },
    };
    const cleanupLossCompute: ComputeDriver = Object.freeze({
      ...base,
      createObserverExecutor: () => cleanupLossExecutor,
    });
    const cleanupLossWorker = new ObserverWorker({
      compute: cleanupLossCompute,
      controller,
      pool: fixture.pool,
      leaseDurationMs: 90,
    });
    const cleanupProcessing = cleanupLossWorker.process(cleanupClaim);
    await cleanupStart;
    const cleanupExpired = await fixture.pool.query(
      `UPDATE occ.controller_work SET lease_expires_at = clock_timestamp() - interval '1 second', updated_at = clock_timestamp() WHERE idempotency_key = $1 AND work_kind = $2 AND state = $3 AND claim_token = $4::uuid`,
      [workId, "observer", "claimed", cleanupClaim.claimToken],
    );
    assert.equal(cleanupExpired.rowCount, 1);
    await assert.rejects(cleanupProcessing, { name: "WorkClaimLostError" });
    assert.equal(cleanupAborted, true);
    assert.deepEqual(cleanupLossCalls, ["cleanup"]);
    const afterCleanupLoss = await fixture.state.read((unit) => unit.observer.findByWorkId(workId));
    const afterCleanupLossEvidence = await fixture.state.read((unit) =>
      unit.observer.findCaptureEvidence(workId),
    );
    assert.ok(afterCleanupLoss);
    assert.equal(afterCleanupLoss.completedPhase, "ready");
    assert.equal(afterCleanupLoss.status, "running");
    assert.deepEqual(
      afterCleanupLoss.progress.observationExhaustion,
      handedOff.progress.observationExhaustion,
    );
    assert.equal(afterCleanupLoss.progress.terminal, undefined);
    assert.equal(afterCleanupLoss.progress.cleanup, undefined);
    assert.equal(afterCleanupLossEvidence, undefined);
    const cleanupRecovery = await recoveryQueue.recoverStale();
    assert.equal(cleanupRecovery.recovered, 1);
    assert.equal(cleanupRecovery.requeued, 1);
    assert.equal(cleanupRecovery.failedPermanent, 0);
    const recoveredCleanup = await fixture.state.read((unit) => unit.observer.findByWorkId(workId));
    const recoveredCleanupWork = await recoveryQueue.findWork(workId);
    assert.ok(recoveredCleanup);
    assert.ok(recoveredCleanupWork);
    assert.equal(recoveredCleanup.completedPhase, "ready");
    assert.equal(recoveredCleanup.status, "running");
    assert.deepEqual(
      recoveredCleanup.progress.observationExhaustion,
      handedOff.progress.observationExhaustion,
    );
    assert.equal(recoveredCleanup.progress.terminal, undefined);
    assert.equal(recoveredCleanup.progress.cleanup, undefined);
    assert.equal(recoveredCleanupWork.state, "queued");
    assert.equal(recoveredCleanupWork.attemptCount, 1);
    const replacementCleanupClaim = await recoveryQueue.claim();
    assert.ok(replacementCleanupClaim, "lost exhaustion cleanup must remain claimable");
    assert.equal(replacementCleanupClaim.idempotencyKey, workId);
    assert.notEqual(replacementCleanupClaim.claimToken, cleanupClaim.claimToken);
    assert.equal(replacementCleanupClaim.attemptCount, 2);
    const replacementCalls: string[] = [];
    const replacementExecutor: ObserverExecutor = {
      ...setup.executor,
      async observe() {
        assert.fail("recovered exhausted cleanup must never observe again");
      },
      async cleanup(context, targetResolution, observer, signal) {
        replacementCalls.push("cleanup");
        return setup.executor.cleanup(context, targetResolution, observer, signal);
      },
    };
    const replacementCompute: ComputeDriver = Object.freeze({
      ...base,
      createObserverExecutor: () => replacementExecutor,
    });
    const replacementWorker = new ObserverWorker({
      compute: replacementCompute,
      controller,
      pool: fixture.pool,
      leaseDurationMs: 30_000,
    });
    const replacementOutcome = await replacementWorker.process(replacementCleanupClaim);
    assert.deepEqual(replacementOutcome, {
      outcome: "settled",
      code: "OBSERVER_OBSERVATION_ATTEMPTS_EXHAUSTED",
    });
    assert.deepEqual(replacementCalls, ["cleanup"]);
    const finallySettled = await fixture.state.read((unit) => unit.observer.findByWorkId(workId));
    const finallySettledEvidence = await fixture.state.read((unit) =>
      unit.observer.findCaptureEvidence(workId),
    );
    const finallySettledWork = await recoveryQueue.findWork(workId);
    assert.ok(finallySettled);
    assert.ok(finallySettledWork);
    assert.equal(finallySettled.completedPhase, "cleanup");
    assert.equal(finallySettled.status, "failed");
    assert.deepEqual(
      finallySettled.progress.observationExhaustion,
      handedOff.progress.observationExhaustion,
    );
    assert.ok(finallySettled.progress.cleanup);
    assert.equal(finallySettled.progress.terminal, undefined);
    assert.equal(finallySettledEvidence, undefined);
    assert.equal(finallySettledWork.state, "failed_permanent");
    assert.equal(finallySettledWork.attemptCount, 2);
    assert.equal(finallySettledWork.reasonCode, "OBSERVER_OBSERVATION_ATTEMPTS_EXHAUSTED");
    await fixture.cleanup({ id: target.namespaceId });
  },
);
