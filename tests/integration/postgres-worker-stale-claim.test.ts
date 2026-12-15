import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, connect, type Socket } from "node:net";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { Pool } from "pg";

import { PRODUCTION_HARNESS_DESCRIPTOR } from "../../apps/controller/src/composition/production-harness.ts";
import { currentComputeAbortSignal } from "../../apps/controller/src/drivers/compute/operation-context.ts";
import { CodexPluginDriver } from "../../apps/controller/src/drivers/plugin/index.ts";
import { createOccMetrics } from "../../apps/controller/src/metrics/index.ts";
import {
  createControllerWorker,
  workerDatabasePoolOptions,
  type ControllerWorker,
  type ControllerWorkerOptions,
} from "../../apps/controller/src/worker.ts";
import type {
  Agent,
  AgentRevision,
  ComputeDriver,
  Namespace,
  PluginRevisionState,
} from "../../packages/contracts/src/index.ts";
import { createPostgresPool, PostgresMetricsSnapshot } from "../../packages/occ/src/index.ts";
import { PostgresPlatformState } from "../../packages/occ/src/state/postgres-state.ts";
import {
  PostgresWorkQueue,
  type ClaimedWork,
  type ControllerWorkState,
} from "../../packages/occ/src/state/postgres-work-queue.ts";
import { deferred } from "../helpers/deferred.ts";
import { createDevelopmentComputeDriver } from "../helpers/development.ts";
import { authorizedPrincipal } from "../helpers/development-iam-state.ts";
import { createBackendWorkerDrivers } from "../helpers/postgres-backend-runtime.mjs";
import { ensureInstallation } from "../helpers/postgres-backend-state.ts";
import { databaseUrl, requiresPostgres } from "../helpers/postgres-database.mjs";
import { callbackGate, waitFor } from "../helpers/wait-for.ts";
import { expireWorkLease } from "../helpers/postgres-worker-revision-queue.ts";
import { asRecord } from "../../packages/utils/src/index.ts";
import { createResources, revisionWork } from "./postgres-queue-recovery-fixture.ts";
import { createRepositoryRevision } from "./postgres-repository-cleanup-fixture.ts";
import { observePluginTerminalRow } from "./postgres-worker-agent-revision-plugin-cases.ts";

type WorkerEvent = Parameters<NonNullable<ControllerWorkerOptions["emit"]>>[0];

interface ClaimRow {
  state: ControllerWorkState;
  claim_token: string | null;
  attempt_count: number;
}

interface NamespaceWorkRow {
  status: Namespace["status"];
  state: ControllerWorkState;
  attempt_count: number;
}

interface WorkResultRow {
  state: ControllerWorkState;
  reason_code: string | null;
  result_data: unknown;
}

async function bootstrapWorkerActor(state: PostgresPlatformState) {
  await ensureInstallation(state, "worker-stale-claim");
  const actor = authorizedPrincipal(await state.loadNativeIAMState(), [["create", "namespace"]]);
  assert.ok(actor, "persisted IAM must contain an unrestricted Namespace-create Principal");
  return actor.id;
}

function namespaceWork(name: string) {
  const namespace: Namespace = {
    id: `ns_${randomUUID()}`,
    name: `${name}-${randomUUID()}`,
    status: "provisioning",
    createdAt: new Date().toISOString(),
  };
  return { namespace, idempotencyKey: `namespace:${namespace.id}:reconcile:ready` };
}

async function enqueueNamespace(
  state: PostgresPlatformState,
  { namespace, idempotencyKey }: ReturnType<typeof namespaceWork>,
  actorId: string,
) {
  await state.transactWithQueue(async (unit, queue) => {
    await unit.namespaces.createNamespace(namespace);
    await queue.enqueue({
      idempotencyKey,
      namespaceId: namespace.id,
      namespaceTarget: "ready",
      actorId,
      availableAt: new Date(0),
    });
  });
}

async function waitForNamespaceConvergence(
  description: string,
  pool: Pool,
  { namespace, idempotencyKey }: ReturnType<typeof namespaceWork>,
) {
  return waitFor(description, async () => {
    const {
      rows: [current],
    } = await pool.query<NamespaceWorkRow>(
      `SELECT namespaces.status, work.state, work.attempt_count
       FROM occ.namespaces AS namespaces
       JOIN occ.controller_work AS work ON work.namespace_id = namespaces.id
       WHERE namespaces.id = $1 AND work.idempotency_key = $2`,
      [namespace.id, idempotencyKey],
    );
    return current?.status === "ready" && current.state === "succeeded" ? current : undefined;
  });
}

// Business convergence can precede the independent audit commit. Require exactly
// one successful observation, even if an expired worker later finishes Compute.
async function assertLifecycleObservation(pool: Pool, namespaceId: string) {
  const rows = await waitFor("the fresh claim's lifecycle observation", async () => {
    const { rows } = await pool.query<{ outcome: string }>(
      `SELECT outcome FROM occ.audit_events
       WHERE resource_id = $1 AND action = 'openclaw.namespaces.lifecycle.ensure'`,
      [namespaceId],
    );
    return rows.length ? rows : undefined;
  });
  assert.deepEqual(rows, [{ outcome: "success" }]);
}

async function waitForClaimExpiry(description: string, pool: Pool, key: string, timeoutMs: number) {
  await waitFor(
    description,
    async () => {
      const {
        rows: [claim],
      } = await pool.query<{ expired: boolean }>(
        `SELECT lease_expires_at <= clock_timestamp() AS expired
       FROM occ.controller_work WHERE idempotency_key = $1 AND state = 'claimed'`,
        [key],
      );
      return claim?.expired === true ? true : undefined;
    },
    timeoutMs,
  );
}

async function readFirstClaim(pool: Pool, key: string) {
  const {
    rows: [claim],
  } = await pool.query<ClaimRow>(
    `SELECT state, claim_token, attempt_count
     FROM occ.controller_work WHERE idempotency_key = $1`,
    [key],
  );
  assert.ok(claim);
  assert.equal(claim.state, "claimed");
  assert.equal(claim.attempt_count, 1);
  assert.ok(claim.claim_token);
  return claim.claim_token;
}

function observeWarnings() {
  const warnings: Error[] = [];
  const onWarning = (warning: Error) => warnings.push(warning);
  process.on("warning", onWarning);
  return { warnings, stop: () => process.off("warning", onWarning) };
}

// A TCP relay between one pool and PostgreSQL. `silence()` keeps every connection open but
// forwards nothing, like a failover or partition that drops packets without a reset: queries
// are sent and never answered. `hold()` still forwards queries, so PostgreSQL runs them, but
// keeps their answers until `release()`, like a slow network or a busy worker host.
// `reset()` closes every connection.
async function startDatabaseRelay(url: string) {
  const target = new URL(url);
  const sockets = new Set<Socket>();
  let silent = false;
  let held: (() => void)[] | undefined;
  const server = createServer((client) => {
    const upstream = connect(Number(target.port || 5432), target.hostname);
    for (const [from, to] of [
      [client, upstream],
      [upstream, client],
    ] as const) {
      sockets.add(from);
      from.on("data", (chunk: Buffer) => {
        if (silent) {
          return;
        }
        if (held !== undefined && from === upstream) {
          held.push(() => {
            to.write(chunk);
          });
          return;
        }
        to.write(chunk);
      });
      from.on("error", () => to.destroy());
      from.on("close", () => to.destroy());
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const relayed = new URL(url);
  relayed.hostname = "127.0.0.1";
  relayed.port = String(address.port);
  return {
    url: relayed.href,
    silence() {
      silent = true;
    },
    hold() {
      held ??= [];
    },
    release() {
      const writes = held ?? [];
      held = undefined;
      for (const write of writes) {
        write();
      }
    },
    async reset() {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function codexPluginRevisionState(pluginId: string): PluginRevisionState {
  return {
    driver: { id: "codex-plugin", implementation: "occ/codex-plugin" },
    plugins: {
      [pluginId]: {
        enabled: true,
        toolDefaults: { approval: "provider_default" },
      },
    },
  };
}

async function startWithHeldClaim(
  context: TestContext,
  worker: ControllerWorker,
  idempotencyKey: string,
  release: Promise<void>,
) {
  const claimed = callbackGate<ClaimedWork>("the requested claim to commit");
  // Delay delivery of the real, committed claim until stop() is waiting for the loop.
  const claim = PostgresWorkQueue.prototype.claim;
  const held = context.mock.method(
    PostgresWorkQueue.prototype,
    "claim",
    async function (this: PostgresWorkQueue, ...args: Parameters<typeof claim>) {
      const result = await claim.apply(this, args);
      if (result?.idempotencyKey === idempotencyKey) {
        claimed.resolve(result);
        await release;
      }
      return result;
    },
  );
  await worker.start();
  const result = await claimed.reached();
  held.mock.restore();
  return result;
}

async function stopDuringNamespaceClaim(context: TestContext, maxAttempts: number) {
  const observerPool = new Pool({ connectionString: databaseUrl });
  const state = new PostgresPlatformState(observerPool);
  const work = namespaceWork("worker-stop-during-claim");
  const { idempotencyKey } = work;
  const release = deferred();
  const workers: ControllerWorker[] = [];
  let stopped = Promise.resolve();
  context.after(async () => {
    release.resolve();
    await stopped;
    for (const worker of workers) {
      await worker.stop();
    }
    await observerPool.end();
  });
  await enqueueNamespace(state, work, await bootstrapWorkerActor(state));

  const calls: string[] = [];
  const compute = createDevelopmentComputeDriver();
  function newWorker(holdCompute?: Promise<void>) {
    const worker = createControllerWorker({
      pool: new Pool({ connectionString: databaseUrl }),
      pollIntervalMs: 20,
      leaseDurationMs: 30_000,
      maxAttempts,
      computeDriver: {
        ...compute,
        async ensureNamespace(candidate) {
          calls.push(candidate.id);
          await holdCompute;
          return compute.ensureNamespace(candidate);
        },
      },
    });
    workers.push(worker);
    return worker;
  }
  const first = newWorker();
  const original = await startWithHeldClaim(context, first, idempotencyKey, release.promise);
  assert.equal(original.attemptCount, 1);
  assert.ok(original.auditAttemptId);
  stopped = first.stop();
  return {
    observerPool,
    work,
    original,
    calls,
    newWorker,
    async deliverClaim() {
      release.resolve();
      await stopped;
    },
  };
}

test(
  "a worker stopped while claiming a Namespace leaves its only attempt for the next worker",
  requiresPostgres,
  async (context) => {
    const { observerPool, work, original, calls, newWorker, deliverClaim } =
      await stopDuringNamespaceClaim(context, 1);
    const { namespace, idempotencyKey } = work;
    await deliverClaim();
    const returned = await observerPool.query(
      `SELECT namespaces.status, work.state, work.attempt_count, work.claim_token, work.lease_expires_at
       FROM occ.controller_work AS work JOIN occ.namespaces AS namespaces ON namespaces.id = work.namespace_id
       WHERE work.idempotency_key = $1`,
      [idempotencyKey],
    );
    assert.deepEqual(returned.rows, [
      {
        status: "provisioning",
        state: "queued",
        attempt_count: 0,
        claim_token: null,
        lease_expires_at: null,
      },
    ]);
    assert.deepEqual(calls, []);
    // The deferral belongs to the claim but must not publish a reconciliation outcome.
    const evidence = await observerPool.query(
      `SELECT action, details->>'reasonCode' AS code, details->>'attemptId' AS attempt
       FROM occ.audit_events WHERE details->>'workId' = $1 ORDER BY occurred_at, id`,
      [idempotencyKey],
    );
    assert.deepEqual(evidence.rows, [
      {
        action: "openclaw.controller_work.claimed",
        code: "WORK_CLAIMED",
        attempt: original.auditAttemptId,
      },
      {
        action: "openclaw.controller_work.deferred",
        code: "WORKER_STOPPING",
        attempt: original.auditAttemptId,
      },
    ]);

    await newWorker().start();
    const completed = await waitForNamespaceConvergence(
      "the successor to finish on its first attempt",
      observerPool,
      work,
    );
    assert.equal(completed.attempt_count, 1);
    assert.deepEqual(calls, [namespace.id]);
  },
);

test(
  "a stopping worker cannot return a Namespace claim after another worker takes it",
  requiresPostgres,
  async (context) => {
    const { observerPool, work, original, calls, newWorker, deliverClaim } =
      await stopDuringNamespaceClaim(context, 2);
    // Let a second worker recover the expired lease and enter Compute before the first
    // sees its stale token. Keep the successor's claim live while the first worker stops.
    const expired = await expireWorkLease(observerPool, {
      key: work.idempotencyKey,
      claimToken: original.claimToken,
    });
    assert.equal(expired.rowCount, 1);
    const finishCompute = deferred();
    try {
      await newWorker(finishCompute.promise).start();
      await waitFor("the successor to enter Compute", () =>
        calls.includes(work.namespace.id) ? true : undefined,
      );
      const queue = new PostgresWorkQueue(observerPool);
      const successor = await queue.findWork(work.idempotencyKey);
      assert.ok(successor?.claimToken);
      assert.notEqual(successor.claimToken, original.claimToken);

      await deliverClaim();
      const stillOwned = await queue.findWork(work.idempotencyKey);
      assert.ok(stillOwned);
      assert.equal(stillOwned.state, "claimed");
      assert.equal(stillOwned.claimToken, successor.claimToken);
      assert.equal(stillOwned.attemptCount, 2);
      const deferredAudit = await observerPool.query(
        `SELECT 1 FROM occ.audit_events WHERE action = 'openclaw.controller_work.deferred'
         AND details->>'attemptId' = $1`,
        [original.auditAttemptId],
      );
      assert.equal(deferredAudit.rowCount, 0);
    } finally {
      finishCompute.resolve();
    }
    const completed = await waitForNamespaceConvergence(
      "the successor to finish its own claim",
      observerPool,
      work,
    );
    assert.equal(completed.attempt_count, 2);
    assert.deepEqual(calls, [work.namespace.id]);
  },
);

for (const { name, maxAttempts, atCap } of [
  {
    name: "a stopping worker leaves capped repository cleanup to lease recovery",
    maxAttempts: 1,
    atCap: true,
  },
  {
    name: "a stopping worker returns the new attempt for repository cleanup below the cap",
    maxAttempts: 3,
    atCap: false,
  },
]) {
  test(name, requiresPostgres, async (context) => {
    const pool = new Pool({ connectionString: databaseUrl });
    const state = new PostgresPlatformState(pool);
    const queue = new PostgresWorkQueue(pool, { maxAttempts, random: () => 0 });
    const workers: ControllerWorker[] = [];
    const release = deferred();
    context.after(async () => {
      release.resolve();
      for (const worker of workers) {
        await worker.stop();
      }
      await pool.end();
    });

    // Failing a deployment with an admitted repository queues its runtime retirement,
    // even if preparation failed before opening a session.
    const actorId = await bootstrapWorkerActor(state);
    const {
      namespaceId,
      agents: [agentId],
    } = await createResources(pool);
    assert.ok(agentId);
    const { revisionId } = await createRepositoryRevision(pool, namespaceId, agentId, [undefined]);
    const key = `agent_revision:${revisionId}:reconcile`;
    await queue.enqueue({ ...revisionWork(namespaceId, key, agentId, revisionId), actorId });
    const deploy = await queue.claim();
    assert.ok(deploy);
    assert.equal(deploy.idempotencyKey, key);
    await queue.fail(deploy, { code: "HARNESS_CREDENTIAL_BOOTSTRAP_FAILED" });
    const cleanup = await queue.claim();
    assert.ok(cleanup);
    assert.match(cleanup.idempotencyKey, /^agent_revision:[^:]+:repository_cleanup:retire:/);
    assert.equal(cleanup.revisionId, revisionId);
    await queue.retry(cleanup, { code: "DEPENDENCY_UNAVAILABLE" });
    assert.equal((await queue.findWork(cleanup.idempotencyKey))?.attemptCount, 1);

    const revision = await state.read((view) =>
      view.revisions.findRevision(namespaceId, agentId, revisionId),
    );
    assert.ok(revision);
    const stops: string[] = [];
    const compute = {
      ...createDevelopmentComputeDriver(),
      id: revision.compute.id,
      implementation: revision.compute.implementation,
      async stopRevision(candidate: Readonly<AgentRevision>) {
        stops.push(candidate.id);
      },
    };
    function newWorker() {
      const worker = createControllerWorker({
        pool: new Pool({ connectionString: databaseUrl }),
        pollIntervalMs: 20,
        leaseDurationMs: 30_000,
        maxAttempts,
        computeDriver: compute,
      });
      workers.push(worker);
      return worker;
    }
    const first = newWorker();
    const original = await startWithHeldClaim(
      context,
      first,
      cleanup.idempotencyKey,
      release.promise,
    );
    assert.equal(original.attemptCount, atCap ? 1 : 2);
    assert.ok(original.auditAttemptId);
    const stopping = first.stop();
    release.resolve();
    await stopping;

    const saved = await queue.findWork(cleanup.idempotencyKey);
    assert.ok(saved);
    assert.equal(saved.state, atCap ? "claimed" : "queued");
    assert.equal(saved.claimToken, atCap ? original.claimToken : undefined);
    assert.deepEqual(saved.leaseExpiresAt, atCap ? original.leaseExpiresAt : undefined);
    assert.equal(saved.attemptCount, 1);
    assert.deepEqual(stops, []);
    const evidence = await pool.query(
      `SELECT action FROM occ.audit_events WHERE details->>'attemptId' = $1
       AND details->>'reasonCode' = 'WORKER_STOPPING'`,
      [original.auditAttemptId],
    );
    assert.deepEqual(evidence.rows, atCap ? [] : [{ action: "openclaw.controller_work.deferred" }]);

    if (atCap) {
      const expired = await expireWorkLease(pool, {
        key: cleanup.idempotencyKey,
        claimToken: original.claimToken,
      });
      assert.equal(expired.rowCount, 1);
    }
    await newWorker().start();
    const completed = await waitFor("the successor to retire the failed revision", async () => {
      const current = await queue.findWork(cleanup.idempotencyKey);
      return current?.state === "succeeded" ? current : undefined;
    });
    assert.equal(completed.attemptCount, atCap ? 1 : 2);
    assert.deepEqual(stops, [revisionId]);
  });
}

test(
  "a worker that loses its claim during Compute cannot publish Namespace status, lifecycle audit, or completion",
  requiresPostgres,
  async (context) => {
    const observerPool = new Pool({ connectionString: databaseUrl, max: 8 });
    const workerPool = new Pool({ connectionString: databaseUrl, max: 8 });
    const state = new PostgresPlatformState(observerPool);
    const actorId = await bootstrapWorkerActor(state);

    const work = namespaceWork("worker-stale-claim");
    const { namespace, idempotencyKey } = work;
    await enqueueNamespace(state, work, actorId);

    const releaseStaleEffect = deferred();
    const calls: string[] = [];
    const events: WorkerEvent[] = [];
    const developmentCompute = createDevelopmentComputeDriver();
    const snapshot = new PostgresMetricsSnapshot(observerPool);
    const metrics = createOccMetrics("worker", () => snapshot.collect());
    const worker = createControllerWorker({
      metrics,
      pool: workerPool,
      pollIntervalMs: 20,
      leaseDurationMs: 30_000,
      maxAttempts: 5,
      computeDriver: {
        ...developmentCompute,
        async ensureNamespace(candidate) {
          calls.push(candidate.id);
          if (
            candidate.id === namespace.id &&
            calls.filter((id) => id === namespace.id).length === 1
          ) {
            await releaseStaleEffect.promise;
          }
          return developmentCompute.ensureNamespace(candidate);
        },
      },
      emit(event) {
        events.push(event);
      },
    });

    context.after(async () => {
      releaseStaleEffect.resolve();
      await worker.stop();
      await observerPool.end();
    });
    await worker.start();
    await waitFor("the real worker to enter its blocking ComputeDriver effect", async () =>
      calls.includes(namespace.id) ? true : undefined,
    );

    const originalClaimToken = await readFirstClaim(observerPool, idempotencyKey);

    await expireWorkLease(observerPool, {
      key: idempotencyKey,
      claimToken: originalClaimToken,
    });
    const recoveryQueue = new PostgresWorkQueue(observerPool, {
      leaseDurationMs: 30_000,
      maxAttempts: 5,
      random: () => 0,
    });
    const recovery = await recoveryQueue.recoverStale();
    assert.ok(recovery.recovered >= 1);
    const recovered = await recoveryQueue.claim();
    assert.ok(recovered, "the recovered lifecycle operation must have a fresh active claim");
    assert.equal(recovered.idempotencyKey, idempotencyKey);
    assert.equal(recovered.attemptCount, 2);
    assert.notEqual(recovered.claimToken, originalClaimToken);

    releaseStaleEffect.resolve();
    await waitFor("the stale worker's claim-loss error", async () =>
      events.find(({ event, code }) => event === "worker.error" && code === "CLAIM_LOST"),
    );
    assert.match(
      await metrics.exposition(),
      /occ_reconciliation_attempts_total\{[^\n]*outcome="claim_lost"[^\n]*\} 1/,
    );

    const unchangedNamespace = await observerPool.query<{
      status: Namespace["status"];
      deleted_at: Date | null;
    }>("SELECT status, deleted_at FROM occ.namespaces WHERE id = $1", [namespace.id]);
    assert.deepEqual(unchangedNamespace.rows, [{ status: "provisioning", deleted_at: null }]);

    const unchangedClaim = await observerPool.query<ClaimRow & { completed_at: Date | null }>(
      `SELECT state, claim_token, attempt_count, completed_at
       FROM occ.controller_work WHERE idempotency_key = $1`,
      [idempotencyKey],
    );
    assert.deepEqual(unchangedClaim.rows, [
      {
        state: "claimed",
        claim_token: recovered.claimToken,
        attempt_count: 2,
        completed_at: null,
      },
    ]);

    const staleEffects = await observerPool.query<{ action: string; reason: string | null }>(
      `SELECT action, details->>'reasonCode' AS reason
       FROM occ.audit_events
       WHERE resource_id = $1
         AND (action = 'openclaw.namespaces.lifecycle.ensure'
              OR details->>'reasonCode' = 'RECONCILE_SUCCEEDED')`,
      [namespace.id],
    );
    assert.equal(staleEffects.rowCount, 0, "the expired worker must publish no lifecycle effect");
    assert.equal(calls.filter((id) => id === namespace.id).length, 1);

    await recoveryQueue.retry(recovered, { code: "TEST_RECOVERY_HANDOFF" });
    await waitForNamespaceConvergence(
      "a fresh worker claim to converge the Namespace",
      observerPool,
      work,
    );

    assert.equal(calls.filter((id) => id === namespace.id).length, 2);
    await assertLifecycleObservation(observerPool, namespace.id);
  },
);

test(
  "a worker whose lease renewal is never answered stops its Compute effect once the lease runs out",
  requiresPostgres,
  async (context) => {
    const leaseDurationMs = 1_500;
    const observerPool = new Pool({ connectionString: databaseUrl, max: 8 });
    assert.ok(databaseUrl);
    const relay = await startDatabaseRelay(databaseUrl);
    // Use the production pool: resetting the relay drops idle clients as well as active queries.
    const workerPool = await createPostgresPool(relay.url, {
      max: 4,
      ...workerDatabasePoolOptions(60_000),
    });
    const state = new PostgresPlatformState(observerPool);
    const actorId = await bootstrapWorkerActor(state);

    const work = namespaceWork("worker-silent-lease");
    const { namespace, idempotencyKey } = work;
    await enqueueNamespace(state, work, actorId);

    const events: WorkerEvent[] = [];
    let effectSignal: AbortSignal | undefined;
    let stoppedAt: number | undefined;
    const developmentCompute = createDevelopmentComputeDriver();
    const worker = createControllerWorker({
      pool: workerPool,
      pollIntervalMs: 20,
      leaseDurationMs,
      maxAttempts: 5,
      computeDriver: {
        ...developmentCompute,
        // Like the shipped Drivers, this long Compute effect keeps writing until the
        // worker's claim-owned signal tells it the claim is gone.
        async ensureNamespace() {
          const signal = currentComputeAbortSignal();
          assert.ok(signal, "Compute must receive the claim-owned signal");
          effectSignal = signal;
          await new Promise<void>((resolve) => {
            signal.addEventListener("abort", () => resolve(), { once: true });
          });
          stoppedAt = Date.now();
          const reason: unknown = signal.reason;
          throw reason;
        },
      },
      emit(event) {
        events.push(event);
      },
    });

    const recoveryQueue = new PostgresWorkQueue(observerPool, {
      leaseDurationMs: 30_000,
      maxAttempts: 5,
      random: () => 0,
    });
    const recovery: { takeover?: ClaimedWork } = {};
    context.after(async () => {
      await relay.reset();
      await worker.stop();
      await workerPool.end().catch(() => {});
      // Leave no claimed work behind for later tests that share this database.
      if (recovery.takeover !== undefined) {
        await recoveryQueue.complete(recovery.takeover);
      }
      await observerPool.end();
    });
    await worker.start();
    const signal = await waitFor(
      "the worker to enter its Compute effect",
      async () => effectSignal,
    );

    // The worker's database path goes silent: its next renewal is sent and never answered,
    // so its lease runs out while Compute still runs.
    relay.silence();
    await waitForClaimExpiry(
      "the silent worker's lease to expire",
      observerPool,
      idempotencyKey,
      leaseDurationMs * 4,
    );
    // A healthy worker recovers the expired claim and becomes the owner.
    assert.ok((await recoveryQueue.recoverStale()).recovered >= 1);
    const claimed = await waitFor("the healthy worker's fresh claim", () => recoveryQueue.claim());
    assert.equal(claimed.idempotencyKey, idempotencyKey);
    recovery.takeover = claimed;
    const takeoverAt = Date.now();

    // The silent worker cannot learn about the takeover, so it must stop on its own once
    // its last confirmed lease runs out. Otherwise it keeps writing beside the new owner
    // until the 60 s database timeout.
    const stopped = await waitFor(
      "the silent worker to stop its Compute effect",
      async () => stoppedAt,
      1_000,
    );
    assert.equal(asRecord(signal.reason)?.name, "WorkClaimLostError");
    assert.ok(
      stopped <= takeoverAt + 250,
      `the stale effect stopped ${stopped - takeoverAt} ms after the takeover`,
    );

    // Once its connections fail, the stale worker reports the lost claim and publishes nothing.
    await relay.reset();
    await waitFor("the stale worker's claim-loss error", async () =>
      events.find(({ event, code }) => event === "worker.error" && code === "CLAIM_LOST"),
    );
    const current = await observerPool.query<
      Pick<NamespaceWorkRow, "status" | "state"> & Pick<ClaimRow, "claim_token">
    >(
      `SELECT namespaces.status, work.state, work.claim_token
       FROM occ.namespaces AS namespaces
       JOIN occ.controller_work AS work ON work.namespace_id = namespaces.id
       WHERE namespaces.id = $1 AND work.idempotency_key = $2`,
      [namespace.id, idempotencyKey],
    );
    assert.deepEqual(current.rows, [
      { status: "provisioning", state: "claimed", claim_token: claimed.claimToken },
    ]);
  },
);

test(
  "a worker whose lease renewal answers after the lease drops the claim before its Compute effect",
  requiresPostgres,
  async (context) => {
    const leaseDurationMs = 30_000;
    const observerPool = new Pool({ connectionString: databaseUrl, max: 8 });
    const workerPool = new Pool({ connectionString: databaseUrl, max: 4 });
    const state = new PostgresPlatformState(observerPool);
    const actorId = await bootstrapWorkerActor(state);

    const work = namespaceWork("worker-late-renewal");
    const { namespace, idempotencyKey } = work;

    // The worker's clock runs on: each renewal of the work's first attempt succeeds but
    // answers 2.6 s after the lease it confirmed ran out, like a loaded host (finding 2137).
    // Nothing really waits, so the database lease stays valid throughout.
    const realNow = performance.now.bind(performance);
    const ownNow = Object.getOwnPropertyDescriptor(performance, "now");
    let skewMs = 0;
    performance.now = () => realNow() + skewMs;
    const heartbeat = PostgresWorkQueue.prototype.heartbeat;
    let lateRenewals = 0;
    PostgresWorkQueue.prototype.heartbeat = async function (claim) {
      const renewed = await heartbeat.call(this, claim);
      if (
        claim.idempotencyKey === idempotencyKey &&
        "attemptCount" in claim &&
        claim.attemptCount === 1
      ) {
        lateRenewals += 1;
        skewMs += leaseDurationMs + 2_558;
      }
      return renewed;
    };
    const { warnings, stop: stopObservingWarnings } = observeWarnings();
    let stopWorker = () => workerPool.end();
    context.after(async () => {
      try {
        await stopWorker();
      } finally {
        PostgresWorkQueue.prototype.heartbeat = heartbeat;
        if (ownNow === undefined) {
          Reflect.deleteProperty(performance, "now");
        } else {
          Object.defineProperty(performance, "now", ownNow);
        }
        stopObservingWarnings();
        await observerPool.end();
      }
    });

    const calls: string[] = [];
    const events: WorkerEvent[] = [];
    const developmentCompute = createDevelopmentComputeDriver();
    const worker = createControllerWorker({
      pool: workerPool,
      pollIntervalMs: 20,
      leaseDurationMs,
      maxAttempts: 5,
      computeDriver: {
        ...developmentCompute,
        async ensureNamespace(candidate) {
          calls.push(candidate.id);
          return developmentCompute.ensureNamespace(candidate);
        },
      },
      emit(event) {
        events.push(event);
      },
    });

    stopWorker = () => worker.stop();

    await enqueueNamespace(state, work, actorId);
    await worker.start();

    // On the old code the negative timer fired a tick later, after Compute had started.
    await waitFor("the worker to act on the late renewal", async () =>
      lateRenewals > 0 && (calls.length > 0 || events.some(({ event }) => event === "worker.error"))
        ? true
        : undefined,
    );
    await setImmediate();
    // No timer was armed with the negative remainder, and Compute never ran on the claim.
    assert.deepEqual(
      warnings
        .filter(({ name }) => name === "TimeoutNegativeWarning")
        .map(({ message }) => message),
      [],
    );
    assert.deepEqual(calls, []);
    assert.deepEqual(
      events.find(({ event }) => event === "worker.error"),
      {
        event: "worker.error",
        code: "CLAIM_LOST",
        workId: idempotencyKey,
        attempt: 1,
        operation: "namespace.ensure",
        cause: "CLAIM_RENEWAL_LATE",
      },
    );
    const late = events.filter(({ event }) => event === "worker.claim-renewal-warning");
    assert.equal(late.length, 1);
    assert.deepEqual(
      { ...late[0], durationMs: undefined },
      {
        event: "worker.claim-renewal-warning",
        workId: idempotencyKey,
        attempt: 1,
        operation: "namespace.ensure",
        code: "CLAIM_RENEWAL_LATE",
        durationMs: undefined,
      },
    );
    const durationMs = late[0]?.durationMs;
    assert.ok(typeof durationMs === "number");
    assert.ok(durationMs > leaseDurationMs, `durationMs ${durationMs}`);

    // The claim stays with lease recovery; once it expires the work runs again and converges.
    await expireWorkLease(observerPool, { key: idempotencyKey, state: "claimed" });
    await waitForNamespaceConvergence(
      "the recovered work to converge the Namespace",
      observerPool,
      work,
    );
    assert.deepEqual(calls, [namespace.id]);
  },
);

// PostgreSQL renews at once. Hold the reply until takeover, or release the first interval
// reply as soon as the worker gives up locally, while the database lease can still be live.
async function heldRenewalHandoff(
  context: TestContext,
  stage: "initial" | "interval" | "interval-before-takeover",
) {
  const leaseDurationMs = 1_500;
  const observerPool = new Pool({ connectionString: databaseUrl, max: 8 });
  assert.ok(databaseUrl);
  const relay = await startDatabaseRelay(databaseUrl);
  const stalePool = await createPostgresPool(relay.url, {
    max: 4,
    ...workerDatabasePoolOptions(60_000),
  });
  const ownerPool = new Pool({ connectionString: databaseUrl, max: 4 });
  const state = new PostgresPlatformState(observerPool);
  const actorId = await bootstrapWorkerActor(state);
  const work = namespaceWork("worker-held-renewal");
  const { namespace, idempotencyKey } = work;

  // The namespace pass renews once before its effect without a timer, then again inside the
  // effect's claim heartbeat; the "initial" stage holds that second renewal.
  const heartbeat = PostgresWorkQueue.prototype.heartbeat;
  let renewals = 0;
  let effectEntered = false;
  let heldAt: number | undefined;
  PostgresWorkQueue.prototype.heartbeat = function (claim) {
    if (
      claim.idempotencyKey === idempotencyKey &&
      "attemptCount" in claim &&
      claim.attemptCount === 1
    ) {
      renewals += 1;
      if (heldAt === undefined && (stage === "initial" ? renewals === 2 : effectEntered)) {
        relay.hold();
        heldAt = Date.now();
      }
    }
    return heartbeat.call(this, claim);
  };
  const { warnings, stop: stopObservingWarnings } = observeWarnings();
  const workers: ControllerWorker[] = [];
  context.after(async () => {
    try {
      relay.release();
      for (const worker of workers) {
        await worker.stop();
      }
    } finally {
      PostgresWorkQueue.prototype.heartbeat = heartbeat;
      stopObservingWarnings();
      await relay.reset();
      await stalePool.end().catch(() => {});
      await observerPool.end();
    }
  });

  const calls: { worker: "stale" | "owner"; at: number }[] = [];
  const staleEvents: WorkerEvent[] = [];
  let staleStoppedAt: number | undefined;
  const developmentCompute = createDevelopmentComputeDriver();
  const workerFor = (
    name: "stale" | "owner",
    pool: ControllerWorkerOptions["pool"],
    events?: WorkerEvent[],
  ) =>
    createControllerWorker({
      pool,
      // Keep the old worker from reclaiming expired work while we inspect its last renewal.
      pollIntervalMs:
        name === "stale" && stage === "interval-before-takeover" ? leaseDurationMs * 4 : 20,
      leaseDurationMs,
      maxAttempts: 5,
      computeDriver: {
        ...developmentCompute,
        async ensureNamespace(candidate) {
          calls.push({ worker: name, at: Date.now() });
          if (name === "stale" && stage !== "initial") {
            // Like the shipped Drivers, this effect runs until the claim-owned signal ends it.
            const signal = currentComputeAbortSignal();
            assert.ok(signal, "Compute must receive the claim-owned signal");
            effectEntered = true;
            await new Promise<void>((resolve) => {
              signal.addEventListener("abort", () => resolve(), { once: true });
            });
            staleStoppedAt = Date.now();
            const reason: unknown = signal.reason;
            throw reason;
          }
          return developmentCompute.ensureNamespace(candidate);
        },
      },
      emit(event) {
        events?.push(event);
      },
    });

  await enqueueNamespace(state, work, actorId);
  const stale = workerFor("stale", stalePool, staleEvents);
  workers.push(stale);
  await stale.start();
  await waitFor("the stale worker's held renewal", async () => heldAt);

  const releaseAndWaitForLoss = () => {
    relay.release();
    return waitFor("the stale worker's claim-loss error", async () =>
      staleEvents.find(({ event }) => event === "worker.error"),
    );
  };
  let earlyLoss: WorkerEvent | undefined;
  if (stage === "interval-before-takeover") {
    await waitFor("Compute to stop on local lease loss", async () => staleStoppedAt);
    const readExpiry = async () => {
      const { rows } = await observerPool.query<{ expiry: string }>(
        `SELECT lease_expires_at::text AS expiry FROM occ.controller_work
         WHERE idempotency_key = $1 AND state = 'claimed' AND attempt_count = 1`,
        [idempotencyKey],
      );
      assert.ok(rows[0]);
      return rows[0].expiry;
    };
    const expiry = await readExpiry();
    const sent = renewals;
    earlyLoss = await releaseAndWaitForLoss();
    await stale.stop();
    assert.equal(await readExpiry(), expiry, "queued heartbeats must not delay recovery");
    assert.equal(renewals, sent, "no renewal may start after local claim loss");
  }

  // PostgreSQL ran the held renewal, so its lease runs out one lease after it; then a healthy
  // worker recovers the claim and finishes the work.
  await waitForClaimExpiry(
    "the held claim's lease to expire",
    observerPool,
    idempotencyKey,
    leaseDurationMs * 4,
  );
  const owner = workerFor("owner", ownerPool);
  workers.push(owner);
  await owner.start();
  const finished = await waitForNamespaceConvergence(
    "the new owner to converge the Namespace",
    observerPool,
    work,
  );
  assert.equal(finished.attempt_count, 2);

  const lost = earlyLoss ?? (await releaseAndWaitForLoss());
  await setImmediate();
  assert.deepEqual(
    warnings.filter(({ name }) => name === "TimeoutNegativeWarning").map(({ message }) => message),
    [],
  );
  await assertLifecycleObservation(observerPool, namespace.id);
  return { calls, lost, staleEvents, staleStoppedAt, idempotencyKey, leaseDurationMs };
}

test(
  "queued heartbeats do not extend a claim after the worker stops Compute on lease loss",
  requiresPostgres,
  async (context) => {
    const { calls, lost } = await heldRenewalHandoff(context, "interval-before-takeover");
    assert.equal(lost.cause, "CLAIM_LEASE_LAPSED");
    assert.deepEqual(
      calls.map(({ worker }) => worker),
      ["stale", "owner"],
    );
  },
);

test(
  "a stale worker whose held renewal succeeds after a takeover starts no Compute effect",
  requiresPostgres,
  async (context) => {
    const { calls, lost, staleEvents, idempotencyKey, leaseDurationMs } = await heldRenewalHandoff(
      context,
      "initial",
    );
    assert.deepEqual(
      calls.map(({ worker }) => worker),
      ["owner"],
    );
    assert.deepEqual(lost, {
      event: "worker.error",
      code: "CLAIM_LOST",
      workId: idempotencyKey,
      attempt: 1,
      operation: "namespace.ensure",
      cause: "CLAIM_RENEWAL_LATE",
    });
    const late = staleEvents.filter(({ event }) => event === "worker.claim-renewal-warning");
    assert.equal(late.length, 1);
    const durationMs = late[0]?.durationMs;
    assert.ok(typeof durationMs === "number");
    assert.ok(durationMs > leaseDurationMs, `durationMs ${durationMs}`);
  },
);

test(
  "a stale worker whose held interval renewal succeeds after a takeover stopped its effect first",
  requiresPostgres,
  async (context) => {
    const { calls, lost, staleEvents, staleStoppedAt, idempotencyKey } = await heldRenewalHandoff(
      context,
      "interval",
    );
    assert.deepEqual(
      calls.map(({ worker }) => worker),
      ["stale", "owner"],
    );
    const ownerStartedAt = calls[1]?.at;
    assert.ok(ownerStartedAt !== undefined, "the new owner must enter Compute");
    assert.ok(staleStoppedAt !== undefined, "the stale effect must stop");
    assert.ok(
      staleStoppedAt <= ownerStartedAt,
      `the stale effect stopped ${staleStoppedAt - ownerStartedAt} ms after the new owner started`,
    );
    assert.deepEqual(lost, {
      event: "worker.error",
      code: "CLAIM_LOST",
      workId: idempotencyKey,
      attempt: 1,
      operation: "namespace.ensure",
      cause: "CLAIM_LEASE_LAPSED",
    });
    // The answer came after the claim was already given up; it re-arms and logs nothing.
    assert.equal(
      staleEvents.filter(({ event }) => event === "worker.claim-renewal-warning").length,
      0,
    );
  },
);

test(
  "a worker that loses its claim before committing plugin warnings cannot write them",
  requiresPostgres,
  async (context) => {
    const observerPool = new Pool({ connectionString: databaseUrl, max: 8 });
    const workerPool = new Pool({ connectionString: databaseUrl, max: 4 });
    const recoveryPool = new Pool({ connectionString: databaseUrl, max: 2 });
    const recoveredWorkerPool = new Pool({ connectionString: databaseUrl, max: 4 });
    const state = new PostgresPlatformState(observerPool);
    const releasePreparation = deferred();
    const actorId = await bootstrapWorkerActor(state);

    let worker: ControllerWorker | undefined;
    context.after(async () => {
      releasePreparation.resolve();
      if (worker !== undefined) {
        await worker.stop();
      }
      await observerPool.end();
      await recoveryPool.end();
    });

    const namespace: Namespace = {
      id: `ns_${randomUUID()}`,
      name: `worker-stale-plugin-${randomUUID()}`,
      status: "ready",
      createdAt: new Date().toISOString(),
    };
    const owner = {
      id: `agt_${randomUUID()}`,
      namespaceId: namespace.id,
      name: `stale-plugin-${randomUUID()}`,
      configurationId: `cfg_${randomUUID()}`,
      backendId: null,
      harnessAuth: { method: "runtime" },
      executionMode: "dedicated",
      gatewayManagedMode: true,
      desiredRuntimeState: "stopped",
      status: "active",
      servicePrincipalId: `service-agent-${randomUUID()}`,
      createdAt: new Date().toISOString(),
    } satisfies Agent;
    const pluginId = "codex-plugin:gmail@openai-curated-remote";
    const compute = createDevelopmentComputeDriver();
    const revision: AgentRevision = {
      id: `rev_${randomUUID()}`,
      namespaceId: namespace.id,
      agentId: owner.id,
      development: true,
      revision: 1,
      backendId: null,
      configuration: { revision: "1" },
      configurationId: owner.configurationId,
      configurationKind: "agent",
      configurationGeneration: 1,
      gatewayManagedMode: owner.gatewayManagedMode,
      harness: {
        ...PRODUCTION_HARNESS_DESCRIPTOR,
        mode: "dedicated",
        overrides: {},
        configuration: {},
      },
      compute: {
        id: compute.id,
        implementation: compute.implementation,
      },
      plugins: codexPluginRevisionState(pluginId),
      executionAdmission: { version: 2, mode: "unprotected" },
      harnessAuth: { method: "runtime" },
      servicePrincipalId: owner.servicePrincipalId,
      createdAt: new Date().toISOString(),
    };
    const idempotencyKey = `agent_revision:${revision.id}:reconcile`;
    await state.transactWithQueue(async (unit, queue) => {
      await unit.namespaces.createNamespace(namespace);
      await unit.configurations.createConfiguration({
        id: owner.configurationId,
        namespaceId: namespace.id,
        kind: "agent",
        generation: 1,
        createdAt: new Date().toISOString(),
      });
      await unit.agents.createAgent(owner);
      await unit.revisions.createRevision(revision);
      await unit.agents.transitionAgentDesiredRuntimeState(
        namespace.id,
        owner.id,
        ["stopped", "running"],
        "running",
      );
      await queue.enqueue({
        idempotencyKey,
        namespaceId: namespace.id,
        agentId: owner.id,
        revisionId: revision.id,
        actorId,
        availableAt: new Date(0),
      });
    });

    const warningWorker = (pool: Pool, beforePrepare?: () => Promise<void>) =>
      createControllerWorker({
        pool,
        pollIntervalMs: 20,
        leaseDurationMs: 30_000,
        maxAttempts: 5,
        drivers: {
          ...createBackendWorkerDrivers(
            {
              ...compute,
              async prepareRevision(candidate) {
                await beforePrepare?.();
                return {
                  namespaceId: candidate.namespaceId,
                  agentId: candidate.agentId,
                  revisionId: candidate.id,
                  ready: true,
                  warnings: [{ code: "PLUGIN_INSTALL_FAILED", pluginId }],
                };
              },
            } satisfies ComputeDriver,
            [],
          ),
          pluginDrivers: [new CodexPluginDriver()],
        },
      });
    let preparing = false;
    worker = warningWorker(workerPool, async () => {
      preparing = true;
      await releasePreparation.promise;
    });
    await worker.start();
    await waitFor(
      "the first worker to prepare the pinned Codex revision",
      async () => preparing || undefined,
    );

    const originalClaimToken = await readFirstClaim(observerPool, idempotencyKey);

    await expireWorkLease(observerPool, {
      key: idempotencyKey,
      claimToken: originalClaimToken,
    });
    const recoveryQueue = new PostgresWorkQueue(recoveryPool, {
      leaseDurationMs: 30_000,
      maxAttempts: 5,
      random: () => 0,
    });
    const recovery = await recoveryQueue.recoverStale();
    assert.ok(recovery.recovered >= 1);
    const recovered = await recoveryQueue.claim();
    assert.ok(recovered, "the recovered deployment must receive a fresh claim");
    assert.equal(recovered.idempotencyKey, idempotencyKey);
    assert.equal(recovered.attemptCount, 2);
    assert.notEqual(recovered.claimToken, originalClaimToken);

    releasePreparation.resolve();
    const stolen = await waitFor("stolen plugin warnings to remain uncommitted", async () => {
      const rows = await observerPool.query<WorkResultRow & Pick<ClaimRow, "claim_token">>(
        `SELECT state, claim_token, reason_code, result_data
         FROM occ.controller_work WHERE idempotency_key = $1`,
        [idempotencyKey],
      );
      const row = rows.rows[0];
      return row?.state === "claimed" && row.claim_token === recovered.claimToken ? row : undefined;
    });
    assert.equal(stolen.reason_code, null);
    assert.equal(stolen.result_data, null);

    await worker.stop();
    worker = undefined;
    await recoveryQueue.retry(recovered, { code: "TEST_RECOVERY_HANDOFF" });

    worker = warningWorker(recoveredWorkerPool);
    await worker.start();

    const terminal = await waitFor("recovered worker successful plugin warning", async () => {
      const rows = await observePluginTerminalRow(observerPool, idempotencyKey);
      return rows.rows[0]?.state === "succeeded" ? rows.rows[0] : undefined;
    });
    assert.deepEqual(terminal, {
      state: "succeeded",
      reason_code: "REVISION_ACTIVATED",
      result_data: { warnings: [{ code: "PLUGIN_INSTALL_FAILED", pluginId }] },
    });
  },
);
