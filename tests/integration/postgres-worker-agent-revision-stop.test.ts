import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import test, { after, type TestContext, type TestOptions } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { QueryResult } from "pg";
import type {
  Agent,
  AgentRevision,
  ComputeDriver,
  Namespace,
  SandboxDriver,
} from "../../packages/contracts/src/index.ts";
import { sandboxNamespaceLifecycleBinding } from "../../apps/controller/src/composition/namespace-lifecycle.ts";
import type { InstallationRuntimeDrivers } from "../../apps/controller/src/composition/installation-config.ts";
import { DEDICATED_OPENCLAW_SUPPORT } from "../helpers/sandbox-driver.ts";
import type {
  RepositorySessionAttempt,
  RepositorySessionReadRepository,
} from "../../packages/occ/src/ports/repository-sessions.ts";
import type { ControllerWorkerOptions } from "../../apps/controller/src/worker.ts";
import { createOccMetrics } from "../../apps/controller/src/metrics/index.ts";
import { createOccLogger, createWorkerLogEmitter } from "../../apps/controller/src/logging.ts";
import { DELETED_NAMESPACE_NAME_CONFLICT } from "../../packages/occ/src/errors.ts";
import { PostgresMetricsSnapshot, PostgresPlatformState } from "../../packages/occ/src/index.ts";
import {
  ComputeStopYieldedError,
  computeStopShouldYield,
  computeWorkWaiting,
  currentComputeAbortSignal,
} from "../../apps/controller/src/drivers/compute/operation-context.ts";
import { requiresPostgres } from "../helpers/postgres-database.mjs";
import { resolveApprovedHarness } from "../../apps/controller/src/composition/production-harness.ts";
import { createTestKubernetesComputeDriver } from "../helpers/kubernetes-compute.ts";
import { gatewaySourceWorkerFixture } from "./postgres-worker-credential-scenarios.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import {
  repositoryRestartInventory,
  repositoryRestartState,
} from "../helpers/postgres-repository-restart-inventory.ts";
import { jsonLineDestination } from "../helpers/json-lines.ts";
import { waitFor, within } from "../helpers/wait-for.ts";
import { waitForAuditRows } from "../helpers/wait-for-audit.ts";
import { createWorkerRevisionFixtures } from "../helpers/postgres-worker-revision-fixture.mjs";
import {
  advanceCleanupRetries,
  completedPasses,
  completion,
  makeWorkDue,
  removeAccessBindings as removeFixtureAccessBindings,
  repositoryAttempts as readRepositoryAttempts,
  repositoryBoundary,
} from "../helpers/postgres-worker-revision-support.mjs";

// Agent stop and its Gateway drain, Agent deletion and Namespace teardown, moved unchanged from
// postgres-worker-agent-revision-teardown.test.ts, which keeps the repository session cases, so the two run side by side in
// the PostgreSQL Application lane. Deployment and dispatch cases are in
// postgres-worker-agent-revision.test.mjs. The -lifecycle sibling covers persisted deploy, Stop and delete.

const fixtures = createWorkerRevisionFixtures(import.meta.url);
type RawFixture = Awaited<ReturnType<typeof fixtures.setup>>;
type WorkIdentity = { id: string; idempotencyKey: string };
type WorkRow = { state: string; claim_token: string | null; attempt_count: number };
type CleanupWorkRow = {
  agent_id: string | null;
  revision_id: string | null;
  namespace_target: string | null;
  agent_target: string | null;
  state: string;
};
type AuditRow = { actorId: string; outcome: string; details: unknown; action?: string };
type WorkerEvent = Readonly<Record<string, unknown>> & {
  event?: string;
  workId?: string;
  outcome?: string;
  code?: string;
  stopYields?: number;
};
function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function auditDetails(value: unknown): Readonly<Record<string, unknown>> {
  assert.ok(isRecord(value), "audit details must be an object");
  return value;
}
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
// Call after stop() joins the worker: queue settlement and worker.completed can
// precede the finally block that records the processing-pass observation.
async function assertRepositoryCleanupMetrics(
  metrics: ReturnType<typeof createOccMetrics>,
  events: WorkerEvent[],
  operations: { deploy: number; stop: number },
) {
  const exposition = await metrics.exposition();
  const completed = events.filter((event) => event.event === "worker.completed");
  const cleanup = completed.filter((event) => event.workId?.includes(":repository_cleanup:"));
  assert.ok(cleanup.length > 0, "the real worker must finish a repository cleanup pass");
  const sampleTotal = (name: string, labels: Record<string, string>) =>
    exposition.split("\n").reduce((total, line) => {
      if (
        !line.startsWith(`${name}{`) ||
        !Object.entries(labels).every(([key, value]) => line.includes(`${key}="${value}"`))
      ) {
        return total;
      }
      return total + Number(line.slice(line.lastIndexOf(" ") + 1));
    }, 0);
  // Genuine deployment and Namespace passes can share this queue. Count those
  // separately so cleanup cannot inflate either family, before or after deletion.
  for (const [work_kind, passes] of [
    ["agent_repository_cleanup", cleanup],
    [
      "agent_revision",
      completed.filter(
        (event) => event.operation === "agent_revision.reconcile" && !cleanup.includes(event),
      ),
    ],
    ["namespace_ensure", completed.filter((event) => event.operation === "namespace.ensure")],
  ] as const) {
    for (const outcome of ["pending", "success"]) {
      assert.equal(
        sampleTotal("occ_reconciliation_attempts_total", { work_kind, outcome }),
        passes.filter((event) => event.outcome === outcome).length,
        `${work_kind} ${outcome} must count only its own finished passes`,
      );
    }
    assert.equal(
      sampleTotal("occ_reconciliation_attempt_duration_seconds_count", { work_kind }),
      passes.length,
      `${work_kind} must record one duration per finished pass`,
    );
  }
  assert.ok(
    sampleTotal("occ_reconciliation_attempt_duration_seconds_sum", {
      work_kind: "agent_repository_cleanup",
    }) > 0,
  );
  for (const [operation, count] of Object.entries(operations)) {
    assert.equal(
      sampleTotal("occ_agent_operation_duration_seconds_count", { operation }),
      count,
      "cleanup must not count as another completed deployment or Stop",
    );
  }
  assert.doesNotMatch(exposition, /[0-9a-f]{8}-[0-9a-f]{4}-|https?:\/\//);
  for (const line of exposition.split("\n")) {
    if (!line.startsWith("occ_reconciliation_")) {
      continue;
    }
    const labels = required(line.match(/\{([^}]*)\}/)?.[1]);
    for (const label of labels.split(",")) {
      assert.match(label, /^(service|work_kind|outcome|le)=/);
    }
  }
  return sampleTotal("occ_reconciliation_attempts_total", {
    work_kind: "agent_repository_cleanup",
    outcome: "pending",
  });
}
// The deletion refusal case supplies a Driver with a provisioning marker but no
// credential deletion capability. Its marker is never called.
type IncompleteCredentialCompute = Omit<ComputeDriver, "provisionAgentRuntimeCredentials"> & {
  provisionAgentRuntimeCredentials: () => Promise<void>;
};
type Fixture = Omit<
  RawFixture,
  | "compute"
  | "start"
  | "revision"
  | "namespace"
  | "admitInitialRevision"
  | "work"
  | "workResult"
  | "requestStop"
  | "advanceMaintenance"
> & {
  namespace: Namespace;
  work: (candidate: WorkIdentity, expected: string, timeoutMs?: number) => Promise<WorkRow>;
  workResult: (
    candidate: Pick<WorkIdentity, "idempotencyKey">,
  ) => Promise<QueryResult<{ reason_code: string | null; result_data: unknown }>>;
  requestStop: (owner: Pick<Agent, "id">) => Promise<WorkIdentity>;
  advanceMaintenance: (
    candidate: Pick<AgentRevision, "id">,
  ) => Promise<QueryResult<{ idempotency_key: string; actor_id: string; attempt_count: number }>>;
  admitInitialRevision: (...args: Parameters<RawFixture["admitInitialRevision"]>) => Promise<{
    owner: Agent;
    candidate: AgentRevision & WorkIdentity;
  }>;
  compute: ComputeDriver;
  start: (
    compute: ComputeDriver | IncompleteCredentialCompute,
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
    options?: { actorId?: string; repositoryCredentials?: AgentRevision["repositoryCredentials"] },
  ) => Promise<AgentRevision & WorkIdentity>;
};
type SetupOptions = NonNullable<Parameters<typeof fixtures.setup>[1]> &
  Pick<ControllerWorkerOptions, "metrics"> & {
    database?: RawFixture["database"];
    repoDriver?: ReturnType<typeof repositoryBoundary>["driver"];
  };
const setup = fixtures.setup as (context: TestContext, options?: SetupOptions) => Promise<Fixture>;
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

/** The real Kubernetes SDK denial a Sandbox cleanup sees without tenant RoleBindings. */
function forbiddenCleanup(): Error {
  const require = createRequire(new URL("../../apps/controller/package.json", import.meta.url));
  const { ApiException } = require("@kubernetes/client-node") as {
    ApiException: new (code: number, reason: string, body: string, headers: object) => Error;
  };
  return new ApiException(403, "Forbidden", JSON.stringify({ code: 403 }), {});
}

/**
 * Start the real worker with the production composition binding for one Sandbox participant.
 * Compute simulates Kubernetes eligibility and teardown; the binding classifies the Sandbox
 * cleanup error exactly as production does.
 */
async function startNamespaceCleanupWorker(
  fixture: Fixture,
  options: {
    readonly ensureComputeNamespace?: () => Promise<void>;
    readonly ensureNamespace?: () => Promise<void>;
    readonly cleanup?: () => Promise<void>;
    readonly checkNamespaceDeletion?: ComputeDriver["checkNamespaceDeletion"];
    readonly deleteNamespace?: ComputeDriver["deleteNamespace"];
    readonly emit?: ControllerWorkerOptions["emit"];
    readonly convergenceTimeoutMs?: number;
  } = {},
) {
  const sandbox: SandboxDriver = {
    id: `sandbox-${randomUUID()}`,
    implementation: "test/namespace-cleanup",
    capability: "sandbox",
    facets: ["networking"],
    supportsHarnessExecutionMode: DEDICATED_OPENCLAW_SUPPORT,
    ...(options.ensureNamespace === undefined
      ? {}
      : {
          async ensureNamespace() {
            await options.ensureNamespace!();
          },
        }),
    async cleanup() {
      await (options.cleanup ?? (() => Promise.reject(forbiddenCleanup())))();
    },
  };
  const compute: ComputeDriver = {
    ...fixture.compute,
    ...(options.ensureComputeNamespace === undefined
      ? {}
      : {
          async ensureNamespace(namespace: Namespace) {
            await options.ensureComputeNamespace!();
            return { namespaceId: namespace.id, namespaceReady: true };
          },
        }),
    async resolveSandboxNamespaceContext() {
      return {} as never;
    },
    async checkNamespaceDeletion(namespace) {
      return options.checkNamespaceDeletion === undefined
        ? { namespaceId: namespace.id, deletionAllowed: true }
        : options.checkNamespaceDeletion(namespace, new AbortController().signal);
    },
    ...(options.deleteNamespace === undefined
      ? {
          async deleteNamespace(namespace: Namespace) {
            return { namespaceId: namespace.id, namespaceDeleted: true };
          },
        }
      : { deleteNamespace: options.deleteNamespace }),
  };
  await fixture.start(compute, {
    ...(options.emit === undefined ? {} : { emit: options.emit }),
    ...(options.convergenceTimeoutMs === undefined
      ? {}
      : { convergenceTimeoutMs: options.convergenceTimeoutMs }),
    transformDrivers: (drivers) =>
      ({
        ...drivers,
        installation: {
          ...drivers.installation,
          drivers: {
            ...drivers.installation.drivers,
            sandbox: {
              id: sandbox.id,
              implementation: sandbox.implementation,
              configuration: {},
            },
          },
        },
        sandboxDriver: sandbox,
        namespaceLifecycleBindings: [sandboxNamespaceLifecycleBinding(compute, sandbox)],
      }) as unknown as InstallationRuntimeDrivers,
  });
  return { compute, sandbox };
}

async function liveNamespace(fixture: Fixture, status: "provisioning" | "ready") {
  const namespace: Namespace = {
    id: `ns_${randomUUID()}`,
    name: `cleanup-${randomUUID()}`,
    status,
    createdAt: new Date().toISOString(),
  };
  await fixture.state.transact(async (unit) => {
    await unit.namespaces.createNamespace(namespace);
    // A ready Namespace completed its Compute ensure, which is what lets participants run.
    // Seed that durable fact as the ensure pass does; otherwise the delete pass treats the
    // row as never provisioned and skips participant cleanup.
    if (status === "ready") {
      await unit.namespaces.noteParticipantsRan(namespace.id);
    }
  });
  return namespace;
}

function deleteNamespaceWork(namespace: Pick<Namespace, "id">) {
  return { id: namespace.id, idempotencyKey: `namespace:${namespace.id}:reconcile:deleted` };
}

const removeAccessBindings: (
  fixture: Pick<Fixture, "observerPool">,
  subjectId: string,
) => Promise<unknown> = removeFixtureAccessBindings;
const repositoryAttempts: (
  fixture: Fixture,
  revision: Pick<AgentRevision, "namespaceId" | "agentId" | "id">,
) => ReturnType<RepositorySessionReadRepository["listRevisionAttempts"]> = readRepositoryAttempts;

type SshOperation = { operation: string; namespace: { id: string }; revision: { agentId: string } };
function assertSshOperation(value: unknown): asserts value is SshOperation {
  assert.ok(isRecord(value) && typeof value.operation === "string");
  assert.ok(isRecord(value.namespace) && typeof value.namespace.id === "string");
  assert.ok(isRecord(value.revision) && typeof value.revision.agentId === "string");
}

async function coldSshComputeDriver(fixture: Fixture, operations: SshOperation[]) {
  const { SshComputeDriver } =
    await import("../../apps/controller/src/drivers/compute/ssh/index.ts");
  return new SshComputeDriver(
    {
      ssh: { identityFile: "/fixture/identity", knownHostsFile: "/fixture/hosts" },
      hosts: { [fixture.namespace.name]: { address: "127.0.0.1", user: "root" } },
      runtime: {
        nodePath: "/usr/bin/node",
        openclawPath: "/opt/openclaw/index.js",
        user: "runtime",
        root: "/var/lib/openclaw-enterprise",
      },
      network: { gatewayPortRange: { start: 18800, end: 18899 } },
    },
    {
      id: fixture.compute.id,
      implementation: fixture.compute.implementation,
      executor: {
        async execute(request) {
          const operation: unknown = JSON.parse(
            Buffer.from(request.operation, "base64").toString(),
          );
          assertSshOperation(operation);
          operations.push(operation);
          return { code: 0, stdout: '{"ok":true}', stderr: "" };
        },
      },
    },
  );
}

test(
  "Agent stop clears only the exact active pointer after Compute shutdown and retries safely",
  requiresPostgres,
  async (context) => {
    const metrics = createOccMetrics("worker", () =>
      new PostgresMetricsSnapshot(fixture.observerPool).collect(),
    );
    const fixture = await setup(context, { metrics });
    const before = await new PostgresMetricsSnapshot(fixture.observerPool).collect();
    const owner = await fixture.agent("stop-target");
    const sibling = await fixture.agent("stop-sibling");
    const targetRevision = await fixture.revision(owner, 1);
    const siblingRevision = await fixture.revision(sibling, 1);
    const stoppedRevisions: string[] = [];
    const events: WorkerEvent[] = [];
    let failStopOnce = true;
    const scenario: { failedCandidate?: AgentRevision & WorkIdentity } = {};
    await fixture.start(
      {
        ...fixture.compute,
        async prepareRevision(revision) {
          const observation = await fixture.compute.prepareRevision(revision);
          return revision.namespaceId === fixture.namespace.id && revision.revision === 2
            ? { ...observation, ready: false }
            : observation;
        },
        async stopRevision(revision) {
          // The real queue can dispatch due work from earlier Namespaces. Keep
          // this failure injection and its ownership assertions in this fixture.
          if (revision.namespaceId !== fixture.namespace.id) {
            return fixture.compute.stopRevision(revision);
          }
          const during = await new PostgresMetricsSnapshot(fixture.observerPool).collect();
          assert.equal(
            during.agents.stopping,
            before.agents.stopping + 1,
            "stop stays in progress until Compute shutdown commits",
          );
          const current = required(await fixture.currentAgent(owner));
          if (stoppedRevisions.length < 3) {
            assert.equal(
              current.activeRevisionId,
              targetRevision.id,
              "the serving pointer remains until candidate cleanup succeeds",
            );
          }
          if (revision.id === required(scenario.failedCandidate).id && failStopOnce) {
            failStopOnce = false;
            throw new Error("transient Compute stop failure");
          }
          stoppedRevisions.push(revision.id);
        },
      },
      { convergenceTimeoutMs: 50, emit: (event) => events.push(checkedWorkerEvent(event)) },
    );
    await Promise.all([
      fixture.work(targetRevision, "succeeded"),
      fixture.work(siblingRevision, "succeeded"),
    ]);

    // The replacement owns resources but never becomes ready. Terminal queue
    // failure must not make it invisible to the real Agent-stop workflow.
    const failedCandidate = await fixture.revision(owner, 2);
    scenario.failedCandidate = failedCandidate;
    await fixture.work(failedCandidate, "failed_permanent");
    const firstStop = await fixture.requestStop(owner);
    const completedStop = await fixture.work(firstStop, "succeeded");
    assert.equal(completedStop.attempt_count, 2);
    // Stop work must retain its own bounded kind and committed retry/success
    // outcomes after integrating stop support with metrics instrumentation. Both
    // are recorded after the stop commits, the attempt outcome last.
    const exposition = await waitFor("the stop's successful attempt metric", async () => {
      const text = await metrics.exposition();
      return /occ_reconciliation_attempts_total\{[^\n]*work_kind="agent_stop"[^\n]*outcome="success"/.test(
        text,
      )
        ? text
        : undefined;
    });
    assert.match(
      exposition,
      /occ_agent_operation_duration_seconds_count\{[^\n]*operation="stop"[^\n]*\} 1(?:\n|$)/,
    );
    const after = await new PostgresMetricsSnapshot(fixture.observerPool).collect();
    assert.equal(after.agents.stopped, before.agents.stopped + 1);
    assert.equal(after.agents.running, before.agents.running + 1);
    for (const outcome of ["retry", "success"]) {
      assert.match(
        exposition,
        new RegExp(
          `occ_reconciliation_attempts_total\\{[^\\n]*work_kind="agent_stop"[^\\n]*outcome="${outcome}"[^\\n]*\\} 1(?:\\n|$)`,
        ),
      );
    }
    const [stopped, unaffected, retainedRevision] = await fixture.state.read(async (view) =>
      Promise.all([
        view.agents.findAgent(fixture.namespace.id, owner.id),
        view.agents.findAgent(fixture.namespace.id, sibling.id),
        view.revisions.findRevision(fixture.namespace.id, owner.id, targetRevision.id),
      ]),
    );
    assert.ok(stopped && unaffected && retainedRevision);
    assert.equal(stopped.desiredRuntimeState, "stopped");
    assert.equal(stopped.activeRevisionId, undefined);
    assert.equal(unaffected.activeRevisionId, siblingRevision.id);
    assert.equal(retainedRevision.id, targetRevision.id);
    assert.deepEqual(stoppedRevisions, [targetRevision.id, targetRevision.id, failedCandidate.id]);

    const repeatedStop = await fixture.requestStop(owner);
    await fixture.work(repeatedStop, "succeeded");
    assert.deepEqual(stoppedRevisions, [
      targetRevision.id,
      targetRevision.id,
      failedCandidate.id,
      targetRevision.id,
      failedCandidate.id,
    ]);
    // The observer can see the Work commit before the worker queues its audit events.
    // Wait for the repeated stop to finish enqueueing before checking delivery.
    await completedPasses(events, repeatedStop);
    await fixture.waitForAudit();
    const audit = await fixture.observerPool.query(
      `SELECT action, resource_id, details->>'reasonCode' AS reason_code
       FROM occ.audit_events
       WHERE namespace_id = $1 AND action = 'openclaw.agents.lifecycle.stop'
       ORDER BY occurred_at`,
      [fixture.namespace.id],
    );
    assert.deepEqual(audit.rows, [
      {
        action: "openclaw.agents.lifecycle.stop",
        resource_id: owner.id,
        reason_code: "AGENT_STOPPED",
      },
      {
        action: "openclaw.agents.lifecycle.stop",
        resource_id: owner.id,
        reason_code: "AGENT_ALREADY_STOPPED",
      },
    ]);
  },
);

// Finding 1088: an Agent stop held the serial worker for its Gateway's whole drain (up to about
// 340 s on Kubernetes), stalling every other Agent's work. A stopped Agent's drain wait now
// yields to due Work and the stop is deferred and repeated. This Compute simulates that wait for
// each of `owners`: an Agent's drain ends `drainMs` after its first stop call (a Gateway Pod's
// grace runs from its deletion, across controller restarts), the wait ends with
// ComputeStopYieldedError when the worker allows it and other Work is due, and a Harness is
// stopped only after the drain. Kubernetes' own wait is in the Compute conformance tests. `busy`
// names revisions that never become ready, so their deployments keep Work due; `onFirstStop` runs
// once, inside an Agent's first stop. A record's `drainStartedAt` and `drainEndsAt` are its drain's
// wall-clock window, set once `onFirstStop` returns, for same-run ordering checks. `record` is the
// first owner's.
type DrainRecord = {
  busy: Set<string>;
  calls: number;
  yields: number;
  harnessStops: string[];
  pointers: Set<string | null>;
  waitingWithoutYield: boolean;
  drainStartedAt: number | undefined;
  drainEndsAt: number | undefined;
};
function gatewayDrainCompute(
  fixture: Fixture,
  owners: [{ id: string }, ...{ id: string }[]],
  { drainMs, onFirstStop }: { drainMs: number; onFirstStop?: () => Promise<void> },
) {
  const busy = new Set<string>();
  const records = new Map<string, DrainRecord>(
    owners.map((owner) => [
      owner.id,
      {
        busy,
        calls: 0,
        yields: 0,
        harnessStops: [],
        pointers: new Set(),
        waitingWithoutYield: false,
        drainStartedAt: undefined,
        drainEndsAt: undefined,
      },
    ]),
  );
  const compute: ComputeDriver = {
    ...fixture.compute,
    async prepareRevision(revision) {
      const observation = await fixture.compute.prepareRevision(revision);
      return busy.has(revision.id) ? { ...observation, ready: false } : observation;
    },
    async stopRevision(revision) {
      const record = records.get(revision.agentId);
      if (record === undefined) {
        return fixture.compute.stopRevision(revision);
      }
      record.calls += 1;
      if (record.drainEndsAt === undefined) {
        record.drainEndsAt = Number.POSITIVE_INFINITY;
        await onFirstStop?.();
        record.drainStartedAt = Date.now();
        record.drainEndsAt = record.drainStartedAt + drainMs;
      }
      while (Date.now() < record.drainEndsAt) {
        currentComputeAbortSignal()?.throwIfAborted();
        const agent = await fixture.currentAgent({ id: revision.agentId });
        record.pointers.add(agent?.activeRevisionId ?? null);
        if (await computeStopShouldYield("gateway")) {
          record.yields += 1;
          throw new ComputeStopYieldedError(
            "The AgentRevision workload Pods are still terminating; other work is waiting.",
          );
        }
        if (await computeWorkWaiting()) {
          record.waitingWithoutYield = true;
        }
        await delay(100);
      }
      record.harnessStops.push(revision.id);
    },
  };
  const record = records.get(owners[0].id);
  assert.ok(record);
  return { compute, busy, records, record };
}

function stopPasses<T extends WorkerEvent>(events: readonly T[], stop: { idempotencyKey: string }) {
  return events.filter(
    ({ event, workId }) => event === "worker.completed" && workId === stop.idempotencyKey,
  );
}

async function deletionAudit(fixture: Fixture, owner: { id: string }) {
  return waitForAuditRows(fixture.waitForAudit, "Agent deletion audit delivery", async () => {
    const result = await fixture.observerPool.query(
      `SELECT outcome, details->>'reasonCode' AS reason_code,
              (details->>'attemptCount')::integer AS attempt_count
       FROM occ.audit_events
       WHERE namespace_id = $1 AND action = 'agent.deletion.completed'
         AND resource_id = $2`,
      [fixture.namespace.id, owner.id],
    );
    return result.rows.length === 0 ? undefined : result.rows;
  });
}

async function stopAudit(fixture: Fixture, owner: { id: string }) {
  await fixture.waitForAudit();
  const audit = await fixture.observerPool.query<{ reason_code: string }>(
    `SELECT details->>'reasonCode' AS reason_code FROM occ.audit_events
     WHERE namespace_id = $1 AND resource_id = $2
       AND action = 'openclaw.agents.lifecycle.stop'
     ORDER BY reason_code`,
    [fixture.namespace.id, owner.id],
  );
  return audit.rows.map(({ reason_code: code }) => code);
}

async function assertStopYieldAudit(
  fixture: Fixture,
  owner: { id: string },
  first: WorkIdentity,
  second?: WorkIdentity,
) {
  await fixture.waitForAudit();
  const audit = await fixture.observerPool.query<{
    action: string;
    outcome: string;
    work_id: string;
    work_state: string;
    attempt_id: string;
    claim_id: string | null;
  }>(
    `SELECT deferred.action, deferred.outcome, deferred.details->>'workId' AS work_id,
            deferred.details->>'workState' AS work_state,
            deferred.details->>'attemptId' AS attempt_id, claim.id AS claim_id
       FROM occ.audit_events AS deferred
       LEFT JOIN occ.audit_events AS claim
         ON claim.id = deferred.details->>'attemptId'
        AND claim.namespace_id = deferred.namespace_id
        AND claim.resource_kind = deferred.resource_kind
        AND claim.resource_id = deferred.resource_id
        AND claim.details->>'workId' = deferred.details->>'workId'
        AND claim.action = 'openclaw.controller_work.claimed'
      WHERE deferred.namespace_id = $1 AND deferred.resource_kind = 'agent'
        AND deferred.resource_id = $2 AND deferred.details->>'reasonCode' = 'AGENT_STOP_YIELDED'`,
    [fixture.namespace.id, owner.id],
  );
  // A yield returns the same job to the queue. It has its own evidence and
  // names the claim that yielded, even if the worker coalesces its log lines.
  assert.ok(audit.rows.some(({ work_id }) => work_id === first.idempotencyKey));
  for (const row of audit.rows) {
    assert.ok(row.work_id === first.idempotencyKey || row.work_id === second?.idempotencyKey);
    assert.equal(row.action, "openclaw.controller_work.deferred");
    assert.equal(row.outcome, "success");
    assert.equal(row.work_state, "queued");
    assert.match(row.attempt_id, /^aud_/);
    assert.equal(row.claim_id, row.attempt_id);
  }
  assert.equal(new Set(audit.rows.map(({ attempt_id }) => attempt_id)).size, audit.rows.length);
}

// A provisioned caller that keeps every fixture grant except delete, so a refusal comes from the
// delete-permission check itself rather than from an unknown identity (finding 1888).
async function deleteDeniedCaller(fixture: Fixture, label: string) {
  const callerId = `${label}-${randomUUID()}`;
  await fixture.copyActorGrants(callerId, { withoutActions: ["delete"] });
  return callerId;
}

function deleteDenied(resource: { kind: string; id: string; namespaceId?: string }) {
  return {
    name: "AuthorizationDeniedError",
    message: "No explicit scoped binding grants the exact action and resource.",
    authorization: { action: "delete", resource },
  };
}

test(
  "an Agent stop yields to due work during its Gateway drain, across a restart and a second stop",
  requiresPostgres,
  async (context) => {
    const fixture = await setup(context, { leaseDurationMs: 3_000 });
    const { owner, candidate } = await fixture.admitInitialRevision("drain-yield");
    const drainMs = 6_000;
    const { compute, record } = gatewayDrainCompute(fixture, [owner], { drainMs });
    const events: (WorkerEvent & { at: number })[] = [];
    const emit: NonNullable<ControllerWorkerOptions["emit"]> = (event) =>
      events.push(checkedWorkerEvent({ ...event, at: Date.now() }));
    await fixture.start(compute, { emit });
    await fixture.work(candidate, "succeeded");
    const busy = await fixture.revision(await fixture.agent("drain-yield-busy"), 1);
    record.busy.add(busy.id);

    // The stop's first pass yields, and the other Agent's deployment runs while the stop waits for
    // the drain. The ordering checks below prove both, so a stop that does not yield fails there
    // with its timeline. The 30 s waits only guard against a hang.
    const first = await fixture.requestStop(owner);
    const firstPass = await waitFor(
      "the stop's first pass",
      async () => stopPasses(events, first)[0],
      30_000,
    );
    await waitFor(
      "another Agent's pass after the stop's first pass",
      async () =>
        events.some(
          ({ event, workId, at }) =>
            event === "worker.completed" && workId === busy.idempotencyKey && at > firstPass.at,
        ) || undefined,
      30_000,
    );
    // A second stop while the first is deferred, and a controller restart. The restart lands
    // between passes or interrupts one (which then waits out its lease); either path must end.
    const second = await fixture.requestStop(owner);
    await fixture.stop();
    await fixture.start(compute, { emit });
    const [firstWork, secondWork] = await Promise.all([
      fixture.work(first, "succeeded", 30_000),
      fixture.work(second, "succeeded", 30_000),
    ]);
    await Promise.all([first, second].map((stop) => completedPasses(events, stop)));

    // Same-run ordering, not a wall-clock total (finding 1344). The worker is serial, so another
    // Agent's pass ends inside the drain only if a stop pass ended during it, which a yield does
    // (no pass failed, checked below). The stops end after the drain, and less than another drain
    // after its end: a pass cut short by the restart waits out its 3 s lease, and a deferred stop
    // rechecks within about 1 s. A stop that waited out a drain, a default lease or a long retry
    // backoff of its own would end later.
    const drainStartedAt = required(record.drainStartedAt);
    const drainEndsAt = required(record.drainEndsAt);
    const offset = (time: number | undefined) =>
      time === undefined ? "none" : `${time - drainStartedAt}`;
    const otherPasses = events
      .filter(({ event, workId }) => event === "worker.completed" && workId === busy.idempotencyKey)
      .map((event) => event.at);
    const stopEnds = [first, second].map(
      (stop) => stopPasses(events, stop).find(({ outcome }) => outcome === "success")?.at,
    );
    const timeline = [
      `drain 0..${offset(drainEndsAt)} ms`,
      ...[first, second].map(
        (stop, index) =>
          `stop ${index + 1} ${stopPasses(events, stop)
            .map(({ code, at }) => `${code}@${offset(at)}`)
            .join(" ")}`,
      ),
      `other Agent's passes @${otherPasses.map(offset).join(",")}`,
    ].join("; ");
    assert.ok(
      otherPasses.some((time) => time > drainStartedAt && time < drainEndsAt),
      `no other Agent's pass ended during the drain: ${timeline}`,
    );
    assert.ok(
      stopEnds.every((time): time is number => time !== undefined),
      timeline,
    );
    assert.ok(
      stopEnds.every((time) => time >= drainEndsAt),
      `a stop ended before the drain: ${timeline}`,
    );
    assert.ok(
      Math.max(...stopEnds) - drainEndsAt < drainMs,
      `the stops ended a drain or more after it: ${timeline}`,
    );
    assert.equal(firstPass.code, "AGENT_STOP_YIELDED", timeline);
    assert.equal(firstPass.outcome, "pending");
    // Yields refund their attempt; only a pass cut short by the restart may count.
    assert.ok(firstWork.attempt_count <= 2, `attempts ${firstWork.attempt_count}`);
    assert.ok(secondWork.attempt_count <= 2, `attempts ${secondWork.attempt_count}`);
    // The active pointer stays until the Harness is stopped after the drain, then clears.
    assert.deepEqual([...record.pointers], [candidate.id]);
    assert.ok(record.harnessStops.length >= 1);
    const current = required(await fixture.currentAgent(owner));
    assert.equal(current.desiredRuntimeState, "stopped");
    assert.equal(current.activeRevisionId, undefined);
    // Each stop records one terminal outcome even when the worker yielded during the drain.
    assert.deepEqual(await stopAudit(fixture, owner), ["AGENT_ALREADY_STOPPED", "AGENT_STOPPED"]);
    await assertStopYieldAudit(fixture, owner, first, second);
    for (const stop of [first, second]) {
      assert.ok(stopPasses(events, stop).every(({ code }) => code !== "DEPENDENCY_UNAVAILABLE"));
    }
    // The yield names the revision whose Gateway drains.
    assert.equal(firstPass.revisionId, candidate.id);
  },
);

revisionTest(
  "a stopped Agent's candidate work and its multi-revision stop both yield during the drain",
  async (fixture) => {
    const { owner, candidate } = await fixture.admitInitialRevision("drain-candidate");
    const { compute, busy, record } = gatewayDrainCompute(fixture, [owner], { drainMs: 8_000 });
    const events: WorkerEvent[] = [];
    await fixture.start(compute, { emit: (event) => events.push(checkedWorkerEvent(event)) });
    await fixture.work(candidate, "succeeded");
    // A replacement that never becomes ready, and another Agent's deployment that keeps Work due.
    const replacement = await fixture.revision(owner, 2);
    busy.add(replacement.id);
    const other = await fixture.revision(await fixture.agent("drain-candidate-busy"), 1);
    busy.add(other.id);
    await waitFor(
      "the replacement to wait for readiness",
      async () =>
        events.some(
          ({ event, workId }) =>
            event === "worker.completed" && workId === replacement.idempotencyKey,
        ) || undefined,
    );
    const stop = await fixture.requestStop(owner);
    await Promise.all([
      fixture.work(stop, "succeeded", 30_000),
      fixture.work(replacement, "succeeded", 30_000),
    ]);
    const [replacementPasses, stopWorkPasses] = await Promise.all([
      completedPasses(events, replacement),
      completedPasses(events, stop),
    ]);
    // The replacement's own work stopped it as a stopped Agent's revision, and yielded while the
    // Gateway drained instead of spending its attempts.
    const replacementCodes = replacementPasses.map(({ code }) => code);
    assert.ok(replacementCodes.includes("AGENT_STOP_YIELDED"), replacementCodes.join(", "));
    assert.equal(replacementCodes.at(-1), "REVISION_STOPPED");
    assert.ok(!replacementCodes.includes("DEPENDENCY_UNAVAILABLE"), replacementCodes.join(", "));
    // The stop's retries reached both revisions; Harnesses stop only after the drain.
    assert.ok(record.yields >= 1);
    assert.deepEqual(
      [...new Set(record.harnessStops)].sort(),
      [candidate.id, replacement.id].sort(),
    );
    assert.deepEqual([...record.pointers], [candidate.id]);
    assert.equal(required(await fixture.currentAgent(owner)).activeRevisionId, undefined);
    assert.equal(required(stopWorkPasses.at(-1)).code, "AGENT_STOPPED");
    assert.deepEqual(
      stopWorkPasses.map(({ code }) => code).filter((code) => code !== "AGENT_STOP_YIELDED"),
      ["AGENT_STOPPED"],
    );
  },
);

// Finding 1093: two draining stops were each other's due Work, so they took turns, each pass
// repeating the whole stop, for the whole drain. A stop now yields to the other's first pass
// (real Work: it starts that Gateway's drain) but not to its rechecks.
revisionTest(
  "two Agents stopping at once do not take turns during their drains",
  async (fixture) => {
    const first = await fixture.admitInitialRevision("drain-pair-a");
    const second = await fixture.admitInitialRevision("drain-pair-b");
    const { compute, records } = gatewayDrainCompute(fixture, [first.owner, second.owner], {
      drainMs: 6_000,
    });
    const events: WorkerEvent[] = [];
    await fixture.start(compute, { emit: (event) => events.push(checkedWorkerEvent(event)) });
    await Promise.all([
      fixture.work(first.candidate, "succeeded"),
      fixture.work(second.candidate, "succeeded"),
    ]);
    const stops = [await fixture.requestStop(first.owner), await fixture.requestStop(second.owner)];
    await Promise.all(stops.map((stop) => fixture.work(stop, "succeeded", 30_000)));
    const passes = await Promise.all(stops.map((stop) => completedPasses(events, stop)));
    // The drains overlap: one starts before the other ends. Drains taken in turn, each stop
    // holding the serial worker for its whole drain, start the second only after the first ends.
    // Same-run ordering, not a wall-clock total (finding 1344); 30 s only guards against a hang.
    const drains = [first, second].map(({ owner }) => {
      const record = required(records.get(owner.id));
      return {
        drainStartedAt: required(record.drainStartedAt),
        drainEndsAt: required(record.drainEndsAt),
      };
    });
    const origin = Math.min(...drains.map(({ drainStartedAt }) => drainStartedAt));
    assert.ok(
      Math.max(...drains.map(({ drainStartedAt }) => drainStartedAt)) <
        Math.min(...drains.map(({ drainEndsAt }) => drainEndsAt)),
      `the drains ran in turn: ${drains
        .map(
          ({ drainStartedAt, drainEndsAt }) =>
            `${drainStartedAt - origin}..${drainEndsAt - origin} ms`,
        )
        .join(", ")}`,
    );
    // Taking turns yields about once a second per stop (3 each in a CI mutation run); now only
    // the stop that runs first yields, once, to the other's first pass (2 tolerates one more).
    const yields = [first, second].map(({ owner }) => required(records.get(owner.id)).yields);
    assert.ok(yields.reduce((sum, count) => sum + count, 0) <= 2, `yields ${yields.join(", ")}`);
    for (const { owner } of [first, second]) {
      assert.ok(
        required(records.get(owner.id)).calls <= 3,
        `calls ${required(records.get(owner.id)).calls}`,
      );
    }
    for (const { owner, candidate } of [first, second]) {
      const record = required(records.get(owner.id));
      assert.deepEqual(record.harnessStops, [candidate.id]);
      assert.deepEqual([...record.pointers], [candidate.id]);
      assert.equal(required(await fixture.currentAgent(owner)).activeRevisionId, undefined);
    }
    for (const stopWorkPasses of passes) {
      assert.deepEqual(
        stopWorkPasses.map(({ code }) => code).filter((code) => code !== "AGENT_STOP_YIELDED"),
        ["AGENT_STOPPED"],
      );
    }
  },
);

// Finding 1094: every yield wrote a `worker.completed` line, up to about 300 per stop. The first
// is logged, then at most one a minute (the rule's clock is in the stop-yields conformance test).
revisionTest(
  "a draining stop that keeps yielding to real Work logs its first yield only",
  async (fixture) => {
    const { owner, candidate } = await fixture.admitInitialRevision("drain-log");
    const { compute, record } = gatewayDrainCompute(fixture, [owner], { drainMs: 6_000 });
    const events: WorkerEvent[] = [];
    await fixture.start(compute, { emit: (event) => events.push(checkedWorkerEvent(event)) });
    await fixture.work(candidate, "succeeded");
    // Another Agent's deployment never becomes ready, so its rechecks keep Work due: real Work
    // still preempts the drain each time.
    const busy = await fixture.revision(await fixture.agent("drain-log-busy"), 1);
    record.busy.add(busy.id);
    const stop = await fixture.requestStop(owner);
    await fixture.work(stop, "succeeded", 30_000);
    assert.ok(record.yields >= 2, `yields ${record.yields}`);
    const passes = await completedPasses(events, stop);
    // The completion carries the count of every yield, logged or not.
    assert.deepEqual(
      passes.map(({ code, stopYields }) => [code, stopYields]),
      [
        ["AGENT_STOP_YIELDED", 1],
        ["AGENT_STOPPED", record.yields],
      ],
    );
    assert.ok(
      events.some(
        ({ event, workId }) => event === "worker.completed" && workId === busy.idempotencyKey,
      ),
    );
    assert.deepEqual(record.harnessStops, [candidate.id]);
  },
);

for (const change of ["redeploy", "deletion"]) {
  revisionTest(
    `a ${change} while an Agent stop is yielded supersedes the stop`,
    async (fixture) => {
      const { owner, candidate } = await fixture.admitInitialRevision(`drain-${change}`);
      // The drain outlasts the test: only the change ends the stop.
      const { compute, record } = gatewayDrainCompute(fixture, [owner], { drainMs: 120_000 });
      const events: WorkerEvent[] = [];
      await fixture.start(compute, { emit: (event) => events.push(checkedWorkerEvent(event)) });
      await fixture.work(candidate, "succeeded");
      const busy = await fixture.revision(await fixture.agent(`drain-${change}-busy`), 1);
      record.busy.add(busy.id);
      const stop = await fixture.requestStop(owner);
      await waitFor(
        "the stop to yield",
        async () =>
          stopPasses(events, stop).some(({ code }) => code === "AGENT_STOP_YIELDED") || undefined,
      );

      if (change === "redeploy") {
        const redeployed = await fixture.revision(owner, 2);
        await fixture.work(redeployed, "succeeded", 30_000);
        await fixture.work(stop, "succeeded", 30_000);
        const current = required(await fixture.currentAgent(owner));
        assert.equal(current.desiredRuntimeState, "running");
        assert.equal(current.activeRevisionId, redeployed.id);
        assert.equal(record.calls, 1, "the superseded stop is not repeated");
        await completedPasses(events, stop);
        assert.deepEqual(await stopAudit(fixture, owner), ["STOP_SUPERSEDED"]);
      } else {
        await fixture.requestDeletion(owner);
        await waitFor(
          "the Agent and its stop work to be removed",
          async () => {
            const remaining = await fixture.observerPool.query(
              "SELECT 1 FROM occ.controller_work WHERE idempotency_key = $1",
              [stop.idempotencyKey],
            );
            return (await fixture.currentAgent(owner)) === undefined && remaining.rowCount === 0
              ? true
              : undefined;
          },
          30_000,
        );
        // Deletion removes the queued stop without recording a terminal stop outcome.
        assert.deepEqual(await stopAudit(fixture, owner), []);
        assert.deepEqual(
          stopPasses(events, stop).map(({ code }) => code),
          ["AGENT_STOP_YIELDED"],
        );
      }
      await assertStopYieldAudit(fixture, owner, stop);
      // While yielded the Harness kept running and the pointer named it.
      assert.deepEqual(record.harnessStops, []);
      assert.deepEqual([...record.pointers], [candidate.id]);
      assert.ok(stopPasses(events, stop).every(({ code }) => code !== "DEPENDENCY_UNAVAILABLE"));
    },
  );
}

test(
  "an Agent stop older than the convergence deadline keeps its full Gateway wait",
  requiresPostgres,
  async (context) => {
    const fixture = await setup(context);
    const { owner, candidate } = await fixture.admitInitialRevision("drain-old");
    const { compute, record } = gatewayDrainCompute(fixture, [owner], {
      drainMs: 2_000,
      async onFirstStop() {
        // Another Agent's Work is due during the whole drain.
        const other = await fixture.revision(await fixture.agent("drain-old-other"), 1);
        record.busy.add(other.id);
        await waitFor("the other Agent's Work to be due", async () =>
          (await computeWorkWaiting()) ? true : undefined,
        );
      },
    });
    await fixture.start(compute);
    await fixture.work(candidate, "succeeded");
    await fixture.stop();
    const stop = await fixture.requestStop(owner);
    await delay(1_500);
    const events: WorkerEvent[] = [];
    await fixture.start(compute, {
      convergenceTimeoutMs: 1_000,
      emit: (event) => events.push(checkedWorkerEvent(event)),
    });
    await fixture.work(stop, "succeeded", 30_000);
    // Past the deadline the stop no longer yields, so its deferrals cannot outlast a drain that
    // never ends: it waits as before, in one pass.
    assert.equal(record.yields, 0);
    assert.equal(record.waitingWithoutYield, true);
    assert.equal(record.calls, 1);
    assert.deepEqual(
      (await completedPasses(events, stop)).map(({ code }) => code),
      ["AGENT_STOPPED"],
    );
    assert.equal(required(await fixture.currentAgent(owner)).activeRevisionId, undefined);
  },
);

// Finding 1090: a deployment whose Agent stopped while the deployment's own pass ran stopped its
// candidate with the full Gateway wait: during preparation, before the commit (Compute that
// activates first), or after the pointer commit. Each now yields like a stopped Agent's stop, and
// its next pass repeats the stop as the stopped Agent's revision.
for (const moment of ["preparation", "commit", "activation"]) {
  revisionTest(
    `a deployment whose Agent stops during its ${moment} yields that stop during the drain`,
    async (fixture) => {
      const owner = await fixture.agent(`drain-${moment}`);
      const drain = gatewayDrainCompute(fixture, [owner], { drainMs: 5_000 });
      const scenario: { candidate?: AgentRevision & WorkIdentity } = {};
      let stop: Awaited<ReturnType<Fixture["requestStop"]>> | undefined;
      const requestStop = async () => {
        stop ??= await fixture.requestStop(owner);
      };
      const compute: ComputeDriver = {
        ...drain.compute,
        async prepareRevision(revision) {
          const observation = await drain.compute.prepareRevision(revision);
          if (moment === "preparation" && revision.id === scenario.candidate?.id) {
            await requestStop();
          }
          return observation;
        },
        ...(moment === "commit"
          ? {
              activationOrder: "beforeCommit",
              async activateRevision(revision) {
                if (revision.id === scenario.candidate?.id) {
                  await requestStop();
                }
              },
            }
          : {}),
      };
      const events: WorkerEvent[] = [];
      await fixture.start(compute, { emit: (event) => events.push(checkedWorkerEvent(event)) });
      if (moment === "activation") {
        // The stop is admitted right after the pass commits the candidate's pointer.
        const worker: unknown = [...fixture.database.workers].at(-1);
        assert.ok(isRecord(worker) && worker.state instanceof PostgresPlatformState);
        const transactWithQueue = worker.state.transactWithQueue.bind(worker.state);
        worker.state.transactWithQueue = async (work, options) => {
          const result = await transactWithQueue(work, options);
          if (
            scenario.candidate !== undefined &&
            stop === undefined &&
            (await fixture.currentAgent(owner))?.activeRevisionId === scenario.candidate.id
          ) {
            await requestStop();
          }
          return result;
        };
      }
      const busy = await fixture.revision(await fixture.agent(`drain-${moment}-busy`), 1);
      drain.busy.add(busy.id);
      const candidate = await fixture.revision(owner, 1);
      scenario.candidate = candidate;
      const done = await fixture.work(candidate, "succeeded", 30_000);
      assert.ok(stop !== undefined, "the stop was admitted during the pass");
      await fixture.work(stop, "succeeded", 30_000);
      // Both works drain the same Gateway, so the stop can finish first.
      const passes = (await completedPasses(events, candidate)).map(({ code }) => code);
      assert.ok(passes.includes("AGENT_STOP_YIELDED"), passes.join(", "));
      assert.equal(passes.at(-1), "REVISION_STOPPED");
      assert.ok(!passes.includes("DEPENDENCY_UNAVAILABLE"), passes.join(", "));
      assert.ok(done.attempt_count <= 1, `attempts ${done.attempt_count}`);
      // The Harness stopped only after the drain, and the Agent ends stopped with no pointer.
      assert.ok(drain.record.yields >= 1);
      assert.deepEqual([...new Set(drain.record.harnessStops)], [candidate.id]);
      const current = required(await fixture.currentAgent(owner));
      assert.equal(current.desiredRuntimeState, "stopped");
      assert.equal(current.activeRevisionId, undefined);
    },
  );
}

for (const recovery of [false, true]) {
  revisionTest(
    `fresh worker binds SSH ownership before ${recovery ? "stopped revision recovery" : "Agent stop"}`,
    async (fixture) => {
      const owner = await fixture.agent("cold-stop");
      let candidate = await fixture.revision(owner, 1);
      await fixture.start(fixture.compute);
      await fixture.work(candidate, "succeeded");
      await fixture.stop();
      if (recovery) {
        const previous = candidate;
        candidate = await fixture.revision(owner, 2);
        // A worker can exit after publication but before completing revision work.
        await fixture.state.transact((unit) =>
          unit.agents.compareAndSetActiveRevision(
            fixture.namespace.id,
            owner.id,
            previous.id,
            candidate.id,
          ),
        );
      }
      const stop = await fixture.requestStop(owner);
      const operations: SshOperation[] = [];
      // Exercise the bundled SSH Driver's actual cold binding validation. Only
      // remote SSH execution is controlled; the queue and worker use PostgreSQL.
      const cold = await coldSshComputeDriver(fixture, operations);
      await fixture.start(
        {
          ...fixture.compute,
          bindAgent: cold.bindAgent.bind(cold),
          stopRevision: cold.stopRevision.bind(cold),
          retireRevision: cold.retireRevision.bind(cold),
        },
        { pool: fixture.createWorkerPool() },
      );
      if (recovery) {
        assert.equal((await fixture.work(candidate, "succeeded")).attempt_count, 1);
      }
      assert.equal((await fixture.work(stop, "succeeded")).attempt_count, 1);
      const current = required(await fixture.currentAgent(owner));
      assert.equal(current.activeRevisionId, undefined);
      assert.equal(current.desiredRuntimeState, "stopped");
      assert.ok(operations.some((op) => op.operation === "stop-revision"));
      assert.ok(
        operations.every(
          (op) => op.namespace.id === fixture.namespace.id && op.revision.agentId === owner.id,
        ),
      );
      if (recovery) {
        assert.ok(operations.some((op) => op.operation === "retire-revision"));
      }
    },
  );
}

revisionTest("fresh worker binds SSH ownership before Agent deletion", async (fixture) => {
  const { owner, candidate } = await fixture.admitInitialRevision("cold-delete");
  await fixture.start(fixture.compute);
  await fixture.work(candidate, "succeeded");
  await fixture.stop();

  // Deletion is admitted while the Agent is running, then a fresh worker must
  // reconstruct the SSH binding before it can retire the persisted revision.
  await fixture.requestDeletion(owner);
  const operations: SshOperation[] = [];
  const cold = await coldSshComputeDriver(fixture, operations);
  await fixture.start(
    {
      ...fixture.compute,
      bindAgent: cold.bindAgent.bind(cold),
      retireRevision: cold.retireRevision.bind(cold),
    },
    { pool: fixture.createWorkerPool() },
  );

  await waitFor(`Agent ${owner.id} deletion to complete`, async () => {
    const deleted = await fixture.currentAgent(owner);
    return deleted === undefined ? true : undefined;
  });
  assert.deepEqual(await deletionAudit(fixture, owner), [
    { outcome: "success", reason_code: "AGENT_DELETED", attempt_count: 1 },
  ]);
  assert.deepEqual(
    operations.map(({ operation }) => operation),
    ["retire-revision"],
  );
  assert.ok(
    operations.every(
      (operation) =>
        operation.namespace.id === fixture.namespace.id && operation.revision.agentId === owner.id,
    ),
  );
});

test(
  "a repository cleanup stuck on an invalidated attempt logs its cause once and backs off",
  requiresPostgres,
  async (context) => {
    const repository = repositoryBoundary({ count: 2 });
    // The production default; the fixture's hour-long interval would hide the backoff.
    repository.driver.maintenanceIntervalMs = 30_000;
    const fixture = await setup(context, { repoDriver: repository.driver });
    const { owner, candidate } = await fixture.admitInitialRevision("cleanup-invalidated", {
      revision: { repositoryCredentials: repository.snapshot },
    });
    const events: WorkerEvent[] = [];
    await fixture.start(fixture.compute, {
      emit: (event) => events.push(checkedWorkerEvent(event)),
    });
    await fixture.work(candidate, "succeeded");
    const [attempt, sibling] = await repositoryAttempts(fixture, candidate);
    assert.ok(attempt && sibling);
    // An invalidated attempt has no outgoing transition, so no pass can settle this cleanup.
    await fixture.observerPool.query(
      `UPDATE occ.repository_session_attempts
       SET phase = 'invalidated', updated_at = clock_timestamp()
       WHERE admission_id = $1`,
      [attempt.admissionId],
    );
    const cleanupKey = `agent_revision:${candidate.id}:repository_cleanup:${randomUUID().replaceAll("-", "")}${randomUUID().replaceAll("-", "")}`;
    await fixture.observerPool.query(
      `INSERT INTO occ.controller_work
         (idempotency_key, namespace_id, agent_id, revision_id, actor_id,
          namespace_target, agent_target, state, available_at, attempt_count, created_at,
          updated_at)
       VALUES ($1, $2, $3, $4, $5, NULL, NULL, 'queued',
          clock_timestamp(), 0, clock_timestamp() - interval '1 day', clock_timestamp())`,
      [cleanupKey, fixture.namespace.id, owner.id, candidate.id, fixture.actor.id],
    );
    const deferred = async (passes: number) =>
      waitFor(`cleanup pass ${passes} to defer`, async () => {
        const completed = events.filter(
          (event) => event.event === "worker.completed" && event.workId === cleanupKey,
        );
        if (completed.length < passes) {
          return undefined;
        }
        const { rows } = await fixture.observerPool.query<{ state: string; delay_ms: string }>(
          `SELECT state, EXTRACT(EPOCH FROM (available_at - updated_at)) * 1000 AS delay_ms
           FROM occ.controller_work WHERE idempotency_key = $1`,
          [cleanupKey],
        );
        return rows[0]?.state === "queued" ? rows[0] : undefined;
      });
    // A day-old stuck cleanup rechecks every 10 minutes, not every 30 s.
    const first = await deferred(1);
    assert.ok(Number(first.delay_ms) >= 590_000, `delay ${first.delay_ms} ms`);
    await makeWorkDue(fixture.observerPool, cleanupKey);
    await deferred(2);
    // The cause is logged once, not on every recheck.
    assert.deepEqual(
      events
        .filter(
          (event) =>
            event.event === "worker.repository-cleanup-warning" && event.workId === cleanupKey,
        )
        .map(({ code, cause }) => ({ code, cause })),
      [{ code: "REPOSITORY_CLEANUP_STALLED", cause: "REPOSITORY_ATTEMPT_INVALIDATED" }],
    );
    // A session still closing keeps the configured cadence, even next to an invalidated one.
    repository.driver.close = async () => {
      throw new Error("REPOSITORY_BROKER_UNAVAILABLE");
    };
    await fixture.observerPool.query(
      `UPDATE occ.repository_session_attempts
       SET phase = 'closing', updated_at = clock_timestamp()
       WHERE admission_id = $1`,
      [sibling.admissionId],
    );
    await makeWorkDue(fixture.observerPool, cleanupKey);
    const closing = await deferred(3);
    assert.ok(Number(closing.delay_ms) < 60_000, `delay ${closing.delay_ms} ms`);
    // Retain the unsettled obligation while keeping it out of later scheduling.
    await fixture.observerPool.query(
      "UPDATE occ.controller_work SET available_at = 'infinity' WHERE idempotency_key = $1",
      [cleanupKey],
    );
    await fixture.stop();
  },
);

test(
  "Agent deletion completes with unresolved repository sessions retained as evidence",
  requiresPostgres,
  async (context) => {
    const repository = repositoryBoundary({ count: 2 });
    // Release blocked broker calls before setup's worker shutdown hook, including on failure.
    const cleanupBarrier = Promise.withResolvers<void>();
    context.after(() => cleanupBarrier.resolve());
    const metrics = createOccMetrics("worker", () =>
      new PostgresMetricsSnapshot(fixture.observerPool).collect(),
    );
    const fixture = await setup(context, { repoDriver: repository.driver, metrics });
    const events: WorkerEvent[] = [];
    const emit = (event: Readonly<Record<string, unknown>>) =>
      events.push(checkedWorkerEvent(event));
    const pendingOwner = await fixture.agent("delete-repository-unresolved");
    const missingOwner = await fixture.agent("delete-repository-missing");
    const pendingRevision = await fixture.revision(pendingOwner, 1, {
      repositoryCredentials: repository.snapshot,
    });
    const missingRevision = await fixture.revision(missingOwner, 1);
    const close = repository.driver.close.bind(repository.driver);
    repository.driver.close = async (...args) => {
      await cleanupBarrier.promise;
      return close(...args);
    };
    await fixture.start(fixture.compute, { emit });
    await Promise.all([
      fixture.work(pendingRevision, "succeeded"),
      fixture.work(missingRevision, "succeeded"),
    ]);
    const opened = await repositoryAttempts(fixture, pendingRevision);
    assert.deepEqual(
      opened.map(({ phase, liveRevisionId }) => ({ phase, liveRevisionId })),
      [
        { phase: "open", liveRevisionId: pendingRevision.id },
        { phase: "open", liveRevisionId: pendingRevision.id },
      ],
    );
    await fixture.observerPool.query(
      `UPDATE occ.repository_session_attempts
       SET phase = 'invalidated', updated_at = clock_timestamp()
       WHERE admission_id = $1`,
      [required(opened[0]).admissionId],
    );
    // A prepared admission without a broker receipt can be fenced as missing after deletion.
    const missingAdmissionId = `missing-${randomUUID()}`;
    await fixture.observerPool.query(
      `INSERT INTO occ.repository_session_attempts
         (namespace_id, agent_id, revision_id, repository_ref, admission_id,
          duration_seconds, deadline_wall_ms, phase, session_id, created_at, updated_at,
          broker_protocol)
       VALUES ($1, $2, $3, $4, $5, 60, $6, 'opening', NULL, clock_timestamp(),
          clock_timestamp(), 3)`,
      [
        fixture.namespace.id,
        pendingOwner.id,
        pendingRevision.id,
        required(repository.snapshot.bindings[0]).repositoryRef,
        missingAdmissionId,
        repository.snapshot.deadlineWallMs,
      ],
    );
    await fixture.stop();
    await fixture.requestDeletion(pendingOwner);
    await fixture.requestDeletion(missingOwner);
    const retireCleanupKey = `agent_revision:${pendingRevision.id}:repository_cleanup:retire:${randomUUID().replaceAll("-", "")}${randomUUID().replaceAll("-", "")}`;
    await fixture.observerPool.query(
      `INSERT INTO occ.controller_work
         (idempotency_key, namespace_id, agent_id, revision_id, actor_id,
          namespace_target, agent_target, state, available_at, attempt_count, created_at,
          updated_at)
       VALUES ($1, $2, $3, $4, $5, NULL, NULL, 'queued',
          clock_timestamp(), 0, clock_timestamp(), clock_timestamp())`,
      [
        retireCleanupKey,
        fixture.namespace.id,
        pendingOwner.id,
        pendingRevision.id,
        fixture.actor.id,
      ],
    );
    await fixture.start(fixture.compute, { emit });
    await waitFor("Agent deletion to finish despite unresolved repository sessions", async () =>
      (await fixture.currentAgent(pendingOwner)) === undefined &&
      (await fixture.currentAgent(missingOwner)) === undefined
        ? true
        : undefined,
    );
    await Promise.all([
      fixture.requestDeletion(pendingOwner).then(
        () => assert.fail("repeated DELETE after completion should not recreate the Agent"),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.match(error.message, /exact Namespace/);
        },
      ),
      fixture.requestDeletion(missingOwner).then(
        () => assert.fail("repeated DELETE after completion should not recreate the Agent"),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.match(error.message, /exact Namespace/);
        },
      ),
    ]);

    const retained = await repositoryAttempts(fixture, pendingRevision);
    assert.deepEqual(
      retained.map(({ phase, liveRevisionId, cleanupContext }) => ({
        phase,
        liveRevisionId,
        repositoryRef: cleanupContext.binding.repositoryRef,
      })),
      [
        {
          phase: "invalidated",
          liveRevisionId: null,
          repositoryRef: required(repository.snapshot.bindings[0]).repositoryRef,
        },
        {
          phase: "closing",
          liveRevisionId: null,
          repositoryRef: required(repository.snapshot.bindings[1]).repositoryRef,
        },
        {
          phase: "closing",
          liveRevisionId: null,
          repositoryRef: required(repository.snapshot.bindings[0]).repositoryRef,
        },
      ],
    );
    await waitFor("retained runtime cleanup to claim without live owner", async () => {
      const { rows } = await fixture.observerPool.query(
        `SELECT agent_id, revision_id, state
         FROM occ.controller_work
         WHERE idempotency_key = $1`,
        [retireCleanupKey],
      );
      return rows[0]?.agent_id === null &&
        rows[0]?.revision_id === null &&
        rows[0]?.state === "claimed"
        ? true
        : undefined;
    });
    assert.equal(
      retained.some(({ phase }) => phase === "disposed"),
      false,
      "deletion must not fabricate disposal for unresolved repository sessions",
    );
    const retainedCounts = await fixture.observerPool.query(
      `SELECT
         (SELECT count(*)::integer FROM occ.repository_session_attempts
          WHERE agent_id = $1) AS attempts,
         (SELECT count(*)::integer FROM occ.agent_revisions
          WHERE agent_id IN ($1, $2)) AS revisions,
         (SELECT count(*)::integer FROM occ.controller_work
          WHERE agent_id IN ($1, $2) OR idempotency_key LIKE $3) AS work`,
      [
        pendingOwner.id,
        missingOwner.id,
        `agent_revision:${pendingRevision.id}:repository_cleanup:%`,
      ],
    );
    assert.deepEqual(retainedCounts.rows, [{ attempts: 3, revisions: 0, work: 2 }]);
    // Cleanup is still claimed behind the provider barrier. It must not be
    // mistaken for a deployment merely because its live owners were deleted.
    const whileClaimed = await fixture.controller.getInstallationDeploymentInventory(
      fixture.actor.id,
    );
    assert.deepEqual(
      required(whileClaimed.namespaces.find(({ id }) => id === fixture.namespace.id)).agents,
      [],
    );
    cleanupBarrier.resolve();
    let missing: Readonly<RepositorySessionAttempt> | undefined;
    await waitFor("retained repository cleanup to run after Agent deletion", async () => {
      const afterCleanup = await repositoryAttempts(fixture, pendingRevision);
      missing = await fixture.state.read((view) =>
        view.repositorySessions.findAttempt(missingAdmissionId),
      );
      if (
        required(missing).phase !== "closing" &&
        afterCleanup.some(
          ({ phase, repositoryRef, liveRevisionId }) =>
            repositoryRef === required(repository.snapshot.bindings[1]).repositoryRef &&
            phase === "disposed" &&
            liveRevisionId === null,
        )
      ) {
        return true;
      }
      // Incomplete cleanup defers by the boundary Driver's hourly interval.
      await advanceCleanupRetries(fixture, pendingRevision);
      return undefined;
    });
    assert.ok(missing);
    assert.equal(missing.phase, "invalidated");
    assert.equal(missing.liveRevisionId, null);
    assert.equal(missing.sessionId, undefined);

    // Deletion finished while cleanup remained unresolved. Inventory lists live
    // Agents without settling or hiding the durable cleanup obligation.
    await fixture.stop();
    await assertRepositoryCleanupMetrics(metrics, events, { deploy: 2, stop: 0 });
    assert.ok(
      events.some(
        (event) => event.event === "worker.completed" && event.workId === retireCleanupKey,
      ),
    );
    const readCleanup = async () => {
      const { rows } = await fixture.observerPool.query(
        "SELECT agent_id, revision_id, state FROM occ.controller_work WHERE idempotency_key = $1",
        [retireCleanupKey],
      );
      return rows;
    };
    const cleanupBeforeInventory = await readCleanup();
    assert.deepEqual(cleanupBeforeInventory, [
      { agent_id: null, revision_id: null, state: "queued" },
    ]);
    const inventory = await fixture.controller.getInstallationDeploymentInventory(fixture.actor.id);
    assert.deepEqual(
      required(inventory.namespaces.find(({ id }) => id === fixture.namespace.id)).agents,
      [],
    );
    assert.deepEqual(await readCleanup(), cleanupBeforeInventory);
  },
);

test(
  "retained repository cleanup refuses a different sender after Agent deletion and recovers with its owner",
  requiresPostgres,
  async (context) => {
    const repository = repositoryBoundary();
    const metrics = createOccMetrics("worker", () =>
      new PostgresMetricsSnapshot(fixture.observerPool).collect(),
    );
    const fixture = await setup(context, { repoDriver: repository.driver, metrics });
    const events: WorkerEvent[] = [];
    const emit = (event: Readonly<Record<string, unknown>>) =>
      events.push(checkedWorkerEvent(event));
    const { owner, candidate } = await fixture.admitInitialRevision("retained-sender", {
      revision: { repositoryCredentials: repository.snapshot },
    });
    await fixture.start(fixture.compute, { emit });
    await fixture.work(candidate, "succeeded");
    const opened = await repositoryAttempts(fixture, candidate);
    assert.equal(opened.length, 1);
    const original = required(opened[0]);
    assert.equal(original.phase, "open");
    assert.equal(original.brokerProtocol, 3);
    assert.ok(original.sessionId);
    assert.deepEqual(original.cleanupContext, {
      driver: repository.snapshot.driver,
      binding: repository.snapshot.bindings[0],
    });
    assert.deepEqual(
      repository.calls.map(({ operation }) => operation),
      ["open"],
    );

    // Fail before disposal: this is a definite close failure, not a lost response.
    const close = repository.driver.close.bind(repository.driver);
    repository.driver.close = async (sessionId) => {
      repository.calls.push({ operation: "close", sessionId });
      throw new Error("REPOSITORY_BROKER_UNAVAILABLE");
    };
    await fixture.requestStop(owner);
    const pending = await completion(
      events,
      "failed close to leave a queued repository cleanup",
      (event) =>
        event.event === "worker.completed" &&
        event.revisionId === candidate.id &&
        event.code === "REPOSITORY_CLEANUP_PENDING" &&
        event.workId?.includes(":repository_cleanup:"),
    );
    const cleanupKey = required(pending.workId);
    await fixture.stop();
    await assertRepositoryCleanupMetrics(metrics, events, { deploy: 1, stop: 1 });
    assert.ok(repository.calls.some(({ operation }) => operation === "close"));
    await fixture.requestDeletion(owner);
    await fixture.start(fixture.compute, { emit });
    await waitFor("normal Agent deletion to remove the owner", async () =>
      (await fixture.currentAgent(owner)) === undefined ? true : undefined,
    );
    await fixture.stop();

    const assertRevisionAbsent = async () => {
      const rows = await fixture.observerPool.query(
        "SELECT id FROM occ.agent_revisions WHERE id = $1",
        [candidate.id],
      );
      assert.deepEqual(rows.rows, [], "the revision must remain physically deleted");
    };
    await assertRevisionAbsent();
    const baseline = await repositoryAttempts(fixture, candidate);
    assert.deepEqual(baseline, [
      {
        ...original,
        liveRevisionId: null,
        phase: "closing",
        updatedAt: required(baseline[0]).updatedAt,
      },
    ]);
    const retained = await fixture.observerPool.query<
      Pick<CleanupWorkRow, "agent_id" | "revision_id" | "state"> & { idempotency_key: string }
    >(
      `SELECT idempotency_key, agent_id, revision_id, state
       FROM occ.controller_work WHERE namespace_id = $1 AND idempotency_key LIKE $2
       ORDER BY idempotency_key`,
      [fixture.namespace.id, `agent_revision:${candidate.id}:repository_cleanup:%`],
    );
    // Stop and deletion coalesce session cleanup under this same key. No second
    // retained item can race the selected claim after the worker has joined.
    assert.deepEqual(retained.rows, [
      {
        idempotency_key: cleanupKey,
        agent_id: null,
        revision_id: null,
        state: "queued",
      },
    ]);
    const callsBeforeRefusal = [...repository.calls];
    repository.driver.close = close;
    // Keep the aggregate history, but require this detached refusal to finish a
    // new pass and add its own observation after the earlier attached failure.
    const refusalEventStart = events.length;
    const pendingBeforeRefusal = await assertRepositoryCleanupMetrics(metrics, events, {
      deploy: 1,
      stop: 1,
    });
    await fixture.start(fixture.compute, {
      emit,
      transformDrivers(drivers) {
        assert.ok(drivers.nativeRepositorySender);
        return {
          ...drivers,
          nativeRepositorySender: {
            ...drivers.nativeRepositorySender,
            implementation: "different-repository-sender",
          },
        };
      },
    });
    await makeWorkDue(fixture.observerPool, cleanupKey);
    await completion(
      events,
      "retained cleanup to report the sender mismatch",
      (event, index) =>
        index >= refusalEventStart &&
        event.event === "worker.repository-cleanup-warning" &&
        event.workId === cleanupKey &&
        event.cause === "REPOSITORY_DRIVER_MISMATCH",
    );
    await completion(
      events,
      "the exact refused cleanup to remain pending",
      (event, index) =>
        index >= refusalEventStart &&
        event.event === "worker.completed" &&
        event.workId === cleanupKey &&
        event.outcome === "pending" &&
        event.code === "REPOSITORY_CLEANUP_PENDING",
    );
    await fixture.stop();
    const pendingAfterRefusal = await assertRepositoryCleanupMetrics(metrics, events, {
      deploy: 1,
      stop: 1,
    });
    assert.equal(
      pendingAfterRefusal,
      pendingBeforeRefusal + 1,
      "the detached wrong-sender pass must add its own pending cleanup observation",
    );
    await fixture.work({ id: candidate.id, idempotencyKey: cleanupKey }, "queued");
    assert.deepEqual(await repositoryAttempts(fixture, candidate), baseline);
    assert.deepEqual(
      repository.calls,
      callsBeforeRefusal,
      "wrong sender must have no boundary effects",
    );
    await fixture.start(fixture.compute, { emit });
    await makeWorkDue(fixture.observerPool, cleanupKey);
    await fixture.work({ id: candidate.id, idempotencyKey: cleanupKey }, "succeeded");
    await fixture.stop();
    await assertRepositoryCleanupMetrics(metrics, events, { deploy: 1, stop: 1 });
    const settled = await repositoryAttempts(fixture, candidate);
    assert.deepEqual(settled, [
      { ...required(baseline[0]), phase: "disposed", updatedAt: required(settled[0]).updatedAt },
    ]);
    assert.deepEqual(repository.calls.slice(callsBeforeRefusal.length), [
      { operation: "close", sessionId: original.sessionId },
    ]);
    await assertRevisionAbsent();
  },
);

test(
  "deployment inventory allows a no-repository revision only while Compute owns its Namespace",
  requiresPostgres,
  async (context) => {
    const fixture = await fixtures.setup(context);
    const { compute, runtime, controller, enroll, namespaceId } = await gatewaySourceWorkerFixture(
      fixture,
      context,
      { compute: createTestKubernetesComputeDriver("inventory-no-repository") },
    );
    const model = await enroll();
    const configuration = await controller.createConfiguration(fixture.actor.id, {
      namespaceId,
      kind: "agent",
      values: createHarnessConfiguration("openclaw", "gpt-4.1"),
    });
    const owner = await controller.createAgent(
      fixture.actor.id,
      {
        namespaceId,
        name: "inventory-no-repository",
        executionMode: "embedded",
        configurationId: configuration.id,
        harnessAuth: { method: "credential_source", sourceId: model.id },
        credentialSources: [{ sourceId: model.id }],
        gatewayManagedMode: false,
      },
      resolveApprovedHarness,
    );
    const revision = await controller.deployAgent(
      fixture.actor.id,
      { development: true, namespaceId, agentId: owner.id },
      resolveApprovedHarness,
    );
    assert.equal(revision.repositoryCredentials, undefined);
    assert.equal(revision.credentialDeployment, undefined);
    assert.equal(revision.compute.id, compute.id);
    assert.equal(revision.compute.implementation, compute.implementation);
    assert.match(required(revision.compute.admission), /^model-provider:v1:[a-f0-9]{64}:$/u);
    // Keep deployment transport local. The separate inventory API below checks
    // Namespace ownership using the installed Kubernetes Driver.
    Object.assign(compute, {
      prepareRevision: fixture.compute.prepareRevision,
      async activateRevision() {},
    });
    await fixture.start(compute, { transformDrivers: () => runtime });
    await waitFor("the admitted no-repository revision to become active", async () => {
      const status = await fixture.deploymentStatus(owner, revision);
      return status.status === "succeeded" ? status : undefined;
    });
    await fixture.stop();

    // A separately composed API must ask the real Compute owner rather than infer
    // permission to restart from the absence of repository rows or a warm cache.
    const inventory = await repositoryRestartInventory(context, revision, fixture);
    const before = await repositoryRestartState(fixture.observerPool, revision.id);
    assert.equal(await inventory.read(), "not-applicable");
    assert.deepEqual(await repositoryRestartState(fixture.observerPool, revision.id), before);
    const labels = inventory.namespace.metadata.labels;
    assert.equal(labels["openclaw.dev/namespace"], namespaceId);
    labels["openclaw.dev/namespace"] = "ns_another_owner";
    assert.equal(await inventory.read(), "unknown");
    assert.deepEqual(await repositoryRestartState(fixture.observerPool, revision.id), before);
    labels["openclaw.dev/namespace"] = namespaceId;
    assert.equal(await inventory.read(), "not-applicable");
    assert.deepEqual(await repositoryRestartState(fixture.observerPool, revision.id), before);
    assert.equal(required(await fixture.currentAgent(owner)).activeRevisionId, revision.id);

    // A previously accepted plugin enum can remain in an immutable revision after
    // the reader changes. It must not make the entire fleet inventory unavailable.
    const historicalId = `rev_${randomUUID()}`;
    const historicalPlugins = {
      driver: { id: "occ-plugin", implementation: "occ/openclaw-plugin" },
      plugins: { "occ-plugin:diffs": { enabled: true, toolDefaults: { approval: "prompt" } } },
    };
    await assert.rejects(
      fixture.state.transact((unit) =>
        unit.revisions.createRevision({
          ...revision,
          id: historicalId,
          revision: revision.revision + 1,
          plugins: historicalPlugins as NonNullable<AgentRevision["plugins"]>,
        }),
      ),
      /AgentRevision plugin state is invalid/u,
    );
    await fixture.observerPool.query(
      `INSERT INTO occ.agent_revisions
         (id, namespace_id, agent_id, revision_number, backend_id,
          admitted_spec, admitted_at, gateway_managed_mode)
       SELECT $1, namespace_id, agent_id, revision_number + 1, backend_id,
              jsonb_set(admitted_spec, '{plugins}', $2::jsonb), admitted_at, gateway_managed_mode
       FROM occ.agent_revisions WHERE id = $3`,
      [historicalId, JSON.stringify(historicalPlugins), revision.id],
    );
    const selectRevision = (expected: string, next: string) =>
      fixture.state.transact((unit) =>
        unit.agents.compareAndSetActiveRevision(fixture.namespace.id, owner.id, expected, next),
      );
    assert.ok(await selectRevision(revision.id, historicalId));
    try {
      const historicalBefore = await repositoryRestartState(fixture.observerPool, historicalId);
      assert.equal(await inventory.read(historicalId), "unknown");
      assert.deepEqual(
        await repositoryRestartState(fixture.observerPool, historicalId),
        historicalBefore,
      );
      await assert.rejects(
        fixture.state.transact((unit) =>
          unit.revisions.findRevision(fixture.namespace.id, owner.id, historicalId),
        ),
        /Persisted AgentRevision plugin state is invalid/u,
      );
    } finally {
      assert.ok(await selectRevision(historicalId, revision.id));
    }
    assert.equal(await inventory.read(), "not-applicable");
    assert.deepEqual(await repositoryRestartState(fixture.observerPool, revision.id), before);
    assert.deepEqual(
      await fixture.state.transact((unit) =>
        unit.revisions.findRevision(fixture.namespace.id, owner.id, revision.id),
      ),
      revision,
    );
  },
);

test(
  "deployment inventory survives retained completed repository cleanup and preserves deployment guards",
  requiresPostgres,
  async (context) => {
    const repository = repositoryBoundary();
    const metrics = createOccMetrics("worker", () =>
      new PostgresMetricsSnapshot(fixture.observerPool).collect(),
    );
    const fixture = await setup(context, { repoDriver: repository.driver, metrics });
    const events: WorkerEvent[] = [];
    const emit = (event: Readonly<Record<string, unknown>>) =>
      events.push(checkedWorkerEvent(event));
    const { owner, candidate } = await fixture.admitInitialRevision("inventory-deleted", {
      revision: { repositoryCredentials: repository.snapshot },
    });
    const sibling = await fixture.agent("inventory-live");
    const live = await fixture.revision(sibling, 1);
    await fixture.start(fixture.compute, { emit });
    await Promise.all([fixture.work(candidate, "succeeded"), fixture.work(live, "succeeded")]);
    const stop = await fixture.requestStop(owner);
    await fixture.work(stop, "succeeded");
    await waitFor("cleanup to complete while its revision still exists", async () => {
      const cleanup = await fixture.observerPool.query<{ state: string }>(
        `SELECT state FROM occ.controller_work WHERE revision_id = $1 AND idempotency_key LIKE $2`,
        [candidate.id, `agent_revision:${candidate.id}:repository_cleanup:%`],
      );
      return required(cleanup.rowCount) > 0 &&
        cleanup.rows.every(({ state }) => state === "succeeded")
        ? true
        : undefined;
    });
    await fixture.stop();
    await assertRepositoryCleanupMetrics(metrics, events, { deploy: 2, stop: 1 });
    await fixture.start(fixture.compute, { emit });
    const beforeDeletion = await fixture.controller.getInstallationDeploymentInventory(
      fixture.actor.id,
    );
    assert.deepEqual(
      required(beforeDeletion.namespaces.find(({ id }) => id === fixture.namespace.id))
        .agents.map(({ id }) => id)
        .sort(),
      [owner.id, sibling.id].sort(),
    );
    await fixture.requestDeletion(owner);
    await waitFor("Agent deletion and its independent cleanup to finish", async () => {
      const cleanup = await fixture.observerPool.query<CleanupWorkRow>(
        `SELECT agent_id, revision_id, namespace_target, agent_target, state
         FROM occ.controller_work WHERE namespace_id = $1 AND idempotency_key LIKE $2`,
        [fixture.namespace.id, `agent_revision:${candidate.id}:repository_cleanup:%`],
      );
      return (await fixture.currentAgent(owner)) === undefined &&
        required(cleanup.rowCount) > 0 &&
        cleanup.rows.every((row) => row.state === "succeeded")
        ? cleanup.rows
        : undefined;
    });
    await fixture.stop();

    await assertRepositoryCleanupMetrics(metrics, events, { deploy: 2, stop: 1 });

    // The production deletion finalizer detaches both owners, retaining the
    // immutable cleanup identity and completion. No historical row is fabricated.
    const retained = await fixture.observerPool.query<CleanupWorkRow & { idempotency_key: string }>(
      `SELECT idempotency_key, agent_id, revision_id, namespace_target, agent_target, state
       FROM occ.controller_work WHERE namespace_id = $1 AND idempotency_key LIKE $2
       ORDER BY idempotency_key`,
      [fixture.namespace.id, `agent_revision:${candidate.id}:repository_cleanup:%`],
    );
    assert.ok(required(retained.rowCount) > 0);
    assert.ok(
      retained.rows.every(
        (row) =>
          row.agent_id === null &&
          row.revision_id === null &&
          row.namespace_target === null &&
          row.agent_target === null &&
          row.state === "succeeded",
      ),
    );
    assert.ok(
      (await repositoryAttempts(fixture, candidate)).every(
        ({ phase, liveRevisionId }) => phase === "disposed" && liveRevisionId === null,
      ),
    );
    async function inventoryAgent() {
      const inventory = await fixture.controller.getInstallationDeploymentInventory(
        fixture.actor.id,
      );
      assert.equal(inventory.installationId, fixture.installation.id);
      const namespace = required(
        inventory.namespaces.find(({ id }) => id === fixture.namespace.id),
      );
      assert.equal(namespace.status, "ready");
      assert.equal(namespace.agents.length, 1);
      return required(namespace.agents[0]);
    }
    // The selected development Compute Driver cannot assess worker restart safety.
    assert.deepEqual(await inventoryAgent(), {
      id: sibling.id,
      status: "active",
      desiredRuntimeState: "running",
      executionMode: "embedded",
      activeRevisionId: live.id,
      deploymentInProgress: false,
      repositoryWorkerRestart: "unknown",
    });

    // Completed history must not mask a new deployment of a surviving Agent.
    const replacement = await fixture.revision(sibling, 2);
    assert.equal((await inventoryAgent()).deploymentInProgress, true);
    let preparing = false;
    const release = Promise.withResolvers<void>();
    context.after(() => release.resolve());
    await fixture.start({
      ...fixture.compute,
      async prepareRevision(revision, deploymentContext) {
        if (revision.id === replacement.id) {
          preparing = true;
          await release.promise;
        }
        return fixture.compute.prepareRevision(revision, deploymentContext);
      },
    });
    try {
      await waitFor("replacement deployment to enter Compute", async () =>
        preparing ? true : undefined,
      );
      assert.equal((await inventoryAgent()).deploymentInProgress, true);
    } finally {
      release.resolve();
    }
    await fixture.work(replacement, "succeeded");
    await fixture.stop();
    assert.equal((await inventoryAgent()).activeRevisionId, replacement.id);
    assert.equal((await inventoryAgent()).deploymentInProgress, false);
    const afterInventory = await fixture.observerPool.query<
      CleanupWorkRow & { idempotency_key: string }
    >(
      `SELECT idempotency_key, agent_id, revision_id, namespace_target, agent_target, state
       FROM occ.controller_work WHERE namespace_id = $1 AND idempotency_key LIKE $2
       ORDER BY idempotency_key`,
      [fixture.namespace.id, `agent_revision:${candidate.id}:repository_cleanup:%`],
    );
    assert.deepEqual(afterInventory.rows, retained.rows);

    // The schema permits this terminal failure state, although the worker
    // normally retries cleanup indefinitely. Inject failure into the real
    // retained record to prove that inventory leaves terminal failure intact.
    const cleanupKey = required(retained.rows[0]).idempotency_key;
    try {
      await fixture.observerPool.query(
        "UPDATE occ.controller_work SET state = 'failed_permanent' WHERE idempotency_key = $1",
        [cleanupKey],
      );
      assert.equal((await inventoryAgent()).deploymentInProgress, false);
      const failed = await fixture.observerPool.query<{ state: string }>(
        "SELECT state FROM occ.controller_work WHERE idempotency_key = $1",
        [cleanupKey],
      );
      assert.equal(required(failed.rows[0]).state, "failed_permanent");
    } finally {
      await fixture.observerPool.query(
        "UPDATE occ.controller_work SET state = 'succeeded' WHERE idempotency_key = $1",
        [cleanupKey],
      );
    }
  },
);

test(
  "Agent deletion retries teardown, removes owned state, and preserves sibling resources",
  requiresPostgres,
  async (context) => {
    const metrics = createOccMetrics("worker", () => snapshot.collect());
    const fixture = await setup(context, { metrics });
    const snapshot = new PostgresMetricsSnapshot(fixture.observerPool);
    const owner = await fixture.agent("delete-target");
    const sibling = await fixture.agent("delete-sibling");
    const targetRevision = await fixture.revision(owner, 1);
    const siblingRevision = await fixture.revision(sibling, 1);
    const retiredRevisions: string[] = [];
    const deletedCredentialOwners: string[] = [];
    let failRetirementOnce = true;
    await fixture.start({
      ...fixture.compute,
      async retireRevision(revision) {
        retiredRevisions.push(revision.id);
        if (revision.id === targetRevision.id && failRetirementOnce) {
          failRetirementOnce = false;
          throw new Error("transient Compute retirement failure");
        }
      },
      async deleteAgentRuntimeCredentials({ agent }) {
        deletedCredentialOwners.push(agent.id);
      },
    });
    await Promise.all([
      fixture.work(targetRevision, "succeeded"),
      fixture.work(siblingRevision, "succeeded"),
    ]);

    // Use an exact Namespace-local role so the binding is realistic and the
    // finalizer must remove it without relying on a foreign-key cascade.
    const revisionRoleId = `role-${randomUUID()}`;
    await fixture.observerPool.query(
      `INSERT INTO occ.iam_roles (id, namespace_id, name, permissions)
       VALUES ($1, $2, $3, $4::jsonb)`,
      [
        revisionRoleId,
        fixture.namespace.id,
        `Agent revision reader ${randomUUID()}`,
        JSON.stringify([{ action: "read", resourceKind: "agent_revision" }]),
      ],
    );
    await fixture.observerPool.query(
      `INSERT INTO occ.iam_access_bindings
         (id, namespace_id, identity_subject_id, role_id, resource_kind, resource_id)
       VALUES ($1, $2, $3, $4, 'agent_revision', $5)`,
      [
        `binding-${randomUUID()}`,
        fixture.namespace.id,
        owner.servicePrincipalId,
        revisionRoleId,
        targetRevision.id,
      ],
    );
    await fixture.observerPool.query(
      `INSERT INTO occ.iam_restrictions
         (id, namespace_id, action, resource_kind, resource_id, effect)
       VALUES ($1, $2, 'read', 'agent', $3, 'deny')`,
      [`restriction-${randomUUID()}`, fixture.namespace.id, owner.id],
    );
    await fixture.observerPool.query(
      `INSERT INTO occ.apikey
         (id, config_id, reference_id, key, created_at, updated_at)
       VALUES ($1, $2, $3, $4, now(), now())`,
      [randomUUID(), randomUUID(), owner.servicePrincipalId, randomUUID()],
    );

    await fixture.requestDeletion(owner);
    await waitFor(`Agent ${owner.id} to be removed`, async () => {
      const deleted = await fixture.currentAgent(owner);
      return deleted === undefined ? true : undefined;
    });

    await fixture.stop();
    // Deletion passes have their own work kind and record the committed retry
    // and completion, rather than appearing as Namespace errors.
    const exposition = await metrics.exposition();
    assert.match(
      exposition,
      /occ_reconciliation_attempts_total\{[^}]*work_kind="agent_delete"[^}]*outcome="retry"[^}]*\} 1/,
    );
    assert.match(
      exposition,
      /occ_reconciliation_attempts_total\{[^}]*work_kind="agent_delete"[^}]*outcome="success"[^}]*\} 1/,
    );
    // Error counters start at zero so the first failure is visible to rate queries.
    assert.match(
      exposition,
      /occ_reconciliation_attempts_total\{[^}]*work_kind="namespace_ensure"[^}]*outcome="error"[^}]*\} 0(?:\n|$)/,
    );

    const [survivingAgent, survivingRevision, survivingConfiguration] = await fixture.state.read(
      async (view) =>
        Promise.all([
          view.agents.findAgent(fixture.namespace.id, sibling.id),
          view.revisions.findRevision(fixture.namespace.id, sibling.id, siblingRevision.id),
          view.configurations.findConfiguration(fixture.namespace.id, owner.configurationId),
        ]),
    );
    assert.equal(survivingAgent?.activeRevisionId, siblingRevision.id);
    assert.equal(survivingRevision?.id, siblingRevision.id);
    assert.equal(survivingConfiguration?.id, owner.configurationId);
    assert.deepEqual(
      retiredRevisions.filter((id) => id === targetRevision.id),
      [targetRevision.id, targetRevision.id],
    );
    assert.equal(retiredRevisions.includes(siblingRevision.id), false);
    assert.deepEqual(
      deletedCredentialOwners.filter((id) => id === owner.id),
      [owner.id],
    );
    assert.equal(deletedCredentialOwners.includes(sibling.id), false);

    const leftovers = await fixture.observerPool.query(
      `SELECT
         (SELECT count(*)::integer FROM occ.agent_revisions
           WHERE namespace_id = $1 AND agent_id = $2) AS revisions,
         (SELECT count(*)::integer FROM occ.iam_identities WHERE id = $3) AS identities,
         (SELECT count(*)::integer FROM occ.iam_access_bindings
           WHERE identity_subject_id = $3 OR resource_id IN ($2, $4)) AS bindings,
         (SELECT count(*)::integer FROM occ.iam_restrictions
           WHERE resource_id IN ($2, $4)) AS restrictions,
         (SELECT count(*)::integer FROM occ.apikey WHERE reference_id = $3) AS api_keys,
         (SELECT count(*)::integer FROM occ.controller_work
           WHERE namespace_id = $1 AND agent_id = $2) AS work`,
      [fixture.namespace.id, owner.id, owner.servicePrincipalId, targetRevision.id],
    );
    assert.deepEqual(leftovers.rows, [
      { revisions: 0, identities: 0, bindings: 0, restrictions: 0, api_keys: 0, work: 0 },
    ]);
    assert.deepEqual(await deletionAudit(fixture, owner), [
      { outcome: "success", reason_code: "AGENT_DELETED", attempt_count: 2 },
    ]);
  },
);

test(
  "repeating Agent deletion recovers exhausted teardown without resetting an active claim",
  requiresPostgres,
  async (context) => {
    const retirement = Promise.withResolvers<void>();
    context.after(() => retirement.resolve());
    const fixture = await setup(context, { maxAttempts: 1 });
    const owner = await fixture.agent("delete-exhausted");
    const sibling = await fixture.agent("delete-retry-sibling");
    const revision = await fixture.revision(owner, 1);
    const siblingRevision = await fixture.revision(sibling, 1);
    let unavailable = true;
    let retirementAttempts = 0;
    const events: WorkerEvent[] = [];
    const compute: ComputeDriver = {
      ...fixture.compute,
      async retireRevision(target) {
        assert.equal(target.id, revision.id);
        retirementAttempts += 1;
        if (unavailable) {
          throw new Error("Compute temporarily unavailable during teardown");
        }
        await retirement.promise;
      },
    };
    await fixture.start(compute, { emit: (event) => events.push(checkedWorkerEvent(event)) });
    await Promise.all([
      fixture.work(revision, "succeeded"),
      fixture.work(siblingRevision, "succeeded"),
    ]);
    const deletion = await fixture.requestDeletion(owner);
    await fixture.work(deletion, "failed_permanent");
    const completed = await completion(
      events,
      "the exhausted Agent deletion to log completion",
      ({ event, workId }) => event === "worker.completed" && workId === deletion.idempotencyKey,
    );
    assert.equal(completed.result, "retry", "exhausted deletion completion result");
    assert.equal(completed.outcome, "permanent", "exhausted deletion completion outcome");
    const observe = () =>
      fixture.state.read((view) => view.operations.findWork(deletion.idempotencyKey));
    const exhausted = required(await observe());
    assert.equal(exhausted.attemptCount, 1);
    assert.equal(exhausted.reasonCode, "DEPENDENCY_UNAVAILABLE");

    // A rejected caller cannot replenish the worker's attempt budget.
    await assert.rejects(
      fixture.controller.deleteAgent(
        await deleteDeniedCaller(fixture, "unprivileged"),
        fixture.namespace.id,
        owner.id,
      ),
      deleteDenied({ kind: "agent", id: owner.id, namespaceId: fixture.namespace.id }),
    );
    assert.deepEqual(await observe(), exhausted);

    const otherActor = `delete-operator-${randomUUID()}`;
    await fixture.copyActorGrants(otherActor);
    await assert.rejects(
      fixture.controller.deleteAgent(otherActor, fixture.namespace.id, owner.id),
      {
        name: "DeletionRetryOwnedError",
        message: /Only the actor that started this deletion can retry it/,
        initiatingActorId: fixture.actor.id,
        authorization: {
          action: "delete",
          resource: { kind: "agent", id: owner.id, namespaceId: fixture.namespace.id },
        },
      },
    );
    assert.deepEqual(await observe(), exhausted);

    unavailable = false;
    await fixture.requestDeletion(owner);
    const retried = required(await observe());
    assert.ok(
      ["queued", "claimed"].includes(retried.state),
      "authorized repeated DELETE must requeue the exhausted teardown",
    );
    assert.equal(retried.idempotencyKey, exhausted.idempotencyKey);
    assert.equal(retried.actorId, exhausted.actorId);
    assert.equal(retried.createdAt.getTime(), exhausted.createdAt.getTime());
    assert.equal(retried.reasonCode, undefined);
    await waitFor("retried teardown to hold a live claim", async () => {
      const work = required(await observe());
      return work.state === "claimed" && retirementAttempts === 2 ? work : undefined;
    });
    const claimed = required(await observe());
    await Promise.all([fixture.requestDeletion(owner), fixture.requestDeletion(owner)]);
    const repeated = required(await observe());
    assert.equal(repeated.state, "claimed");
    assert.equal(repeated.claimToken, claimed.claimToken);
    assert.equal(repeated.attemptCount, claimed.attemptCount);

    retirement.resolve();
    await waitFor("retried deletion to remove its Agent", async () =>
      (await fixture.currentAgent(owner)) === undefined ? true : undefined,
    );
    assert.equal(retirementAttempts, 2);
    assert.equal(await observe(), undefined);
    const surviving = required(await fixture.currentAgent(sibling));
    assert.equal(surviving.activeRevisionId, siblingRevision.id);
    await fixture.waitForAudit();
    const { rows: ownedAudit } = await fixture.observerPool.query<AuditRow>(
      `SELECT action, actor_id AS "actorId", outcome, details FROM occ.audit_events
       WHERE namespace_id = $1 AND resource_id = $2`,
      [fixture.namespace.id, owner.id],
    );
    assert.equal(
      ownedAudit.filter((event) => event.action === "reconcile" && event.outcome === "failure")
        .length,
      1,
      "retry must retain the original failure evidence",
    );
    assert.deepEqual(
      ownedAudit
        .filter((event) => event.action === "openclaw.agents.delete.retry")
        .map((event) => {
          const details = auditDetails(event.details);
          return {
            actorId: event.actorId,
            outcome: event.outcome,
            details: {
              workId: details.workId,
              previousAttemptCount: details.previousAttemptCount,
              previousReasonCode: details.previousReasonCode,
            },
          };
        }),
      [
        {
          actorId: fixture.actor.id,
          outcome: "success",
          details: {
            workId: deletion.idempotencyKey,
            previousAttemptCount: 1,
            previousReasonCode: "DEPENDENCY_UNAVAILABLE",
          },
        },
      ],
    );
  },
);

test(
  "another authorized actor takes over failed Agent deletion once the initiator loses permission",
  requiresPostgres,
  async (context) => {
    const fixture = await setup(context, { maxAttempts: 1 });
    const { owner, candidate: revision } = await fixture.admitInitialRevision("delete-takeover");
    let unavailable = true;
    let retirementAttempts = 0;
    await fixture.start({
      ...fixture.compute,
      async retireRevision(target) {
        assert.equal(target.id, revision.id);
        retirementAttempts += 1;
        if (unavailable) {
          throw new Error("Compute temporarily unavailable during teardown");
        }
      },
    });
    await fixture.work(revision, "succeeded");
    const deletion = await fixture.requestDeletion(owner);
    await fixture.work(deletion, "failed_permanent");
    const observe = () =>
      fixture.state.read((view) => view.operations.findWork(deletion.idempotencyKey));
    const exhausted = required(await observe());
    assert.equal(exhausted.actorId, fixture.actor.id);

    const otherActor = `delete-successor-${randomUUID()}`;
    await fixture.copyActorGrants(otherActor);
    const unprivileged = await deleteDeniedCaller(fixture, "unprivileged");
    // The initiator is offboarded: it no longer holds any access.
    await removeAccessBindings(fixture, fixture.actor.id);
    // A caller without delete permission still cannot take over.
    await assert.rejects(
      fixture.controller.deleteAgent(unprivileged, fixture.namespace.id, owner.id),
      deleteDenied({ kind: "agent", id: owner.id, namespaceId: fixture.namespace.id }),
    );
    assert.deepEqual(await observe(), exhausted);

    unavailable = false;
    await fixture.controller.deleteAgent(otherActor, fixture.namespace.id, owner.id);
    const retried = await observe();
    assert.ok(
      retried === undefined || ["queued", "claimed"].includes(retried.state),
      "an authorized takeover must requeue the exhausted teardown",
    );
    if (retried !== undefined) {
      assert.equal(retried.actorId, otherActor);
      assert.equal(retried.idempotencyKey, exhausted.idempotencyKey);
    }
    await waitFor("taken-over deletion to remove its Agent", async () =>
      (await fixture.currentAgent(owner)) === undefined ? true : undefined,
    );
    assert.equal(retirementAttempts, 2);
    await fixture.waitForAudit();
    const { rows: retryAudit } = await fixture.observerPool.query<AuditRow>(
      `SELECT actor_id AS "actorId", outcome, details FROM occ.audit_events
       WHERE namespace_id = $1 AND resource_id = $2 AND action = 'openclaw.agents.delete.retry'`,
      [fixture.namespace.id, owner.id],
    );
    assert.deepEqual(
      retryAudit.map((event) => {
        const details = auditDetails(event.details);
        return {
          actorId: event.actorId,
          outcome: event.outcome,
          takeover: details.takeover,
          previousActorId: details.previousActorId,
        };
      }),
      [
        {
          actorId: otherActor,
          outcome: "success",
          takeover: true,
          previousActorId: fixture.actor.id,
        },
      ],
    );
  },
);

revisionTest(
  "repeating Namespace deletion recovers a teardown that exceeded its convergence deadline",
  async (fixture) => {
    const namespace: Namespace = {
      id: `ns_${randomUUID()}`,
      name: `delete-exhausted-${randomUUID()}`,
      status: "ready",
      createdAt: new Date().toISOString(),
    };
    await fixture.state.transact((unit) => unit.namespaces.createNamespace(namespace));
    // A stuck finalizer keeps the Namespace terminating past the deadline.
    let terminating = true;
    let deleteAttempts = 0;
    await fixture.start(
      {
        ...fixture.compute,
        async deleteNamespace(target) {
          assert.equal(target.id, namespace.id);
          deleteAttempts += 1;
          return { namespaceId: target.id, namespaceDeleted: !terminating };
        },
      },
      { convergenceTimeoutMs: 1 },
    );
    const deletion = {
      id: namespace.id,
      idempotencyKey: `namespace:${namespace.id}:reconcile:deleted`,
    };
    const observe = () =>
      fixture.state.read((view) => view.operations.findWork(deletion.idempotencyKey));
    await fixture.controller.deleteNamespace(fixture.actor.id, namespace.id);
    await fixture.work(deletion, "failed_permanent");
    const exhausted = required(await observe());
    assert.equal(exhausted.reasonCode, "CONVERGENCE_DEADLINE_EXCEEDED");
    assert.equal(deleteAttempts, 1);
    const stranded = await fixture.state.read((view) =>
      view.namespaces.findNamespace(namespace.id),
    );
    assert.equal(required(stranded).status, "deleting");

    // A rejected caller cannot replenish the worker's attempt budget.
    await assert.rejects(
      fixture.controller.deleteNamespace(
        await deleteDeniedCaller(fixture, "unprivileged"),
        namespace.id,
      ),
      deleteDenied({ kind: "namespace", id: namespace.id, namespaceId: namespace.id }),
    );
    assert.deepEqual(await observe(), exhausted);

    // Retrying before the teardown is repaired keeps the original deadline and
    // fails again after one pass instead of looping.
    const repeated = await fixture.controller.deleteNamespace(fixture.actor.id, namespace.id);
    assert.equal(repeated.status, "deleting");
    const retried = required(await observe());
    assert.ok(
      ["queued", "claimed"].includes(retried.state),
      "authorized repeated DELETE must requeue the failed Namespace teardown",
    );
    assert.equal(retried.idempotencyKey, exhausted.idempotencyKey);
    assert.equal(retried.actorId, exhausted.actorId);
    assert.equal(retried.reasonCode, undefined);
    await waitFor("unrepaired retry to fail again", async () => {
      const work = required(await observe());
      return deleteAttempts === 2 && work.state === "failed_permanent" ? work : undefined;
    });

    terminating = false;
    await fixture.controller.deleteNamespace(fixture.actor.id, namespace.id);
    await fixture.work(deletion, "succeeded");
    assert.equal(deleteAttempts, 3);
    assert.equal(
      await fixture.state.read((view) => view.namespaces.findNamespace(namespace.id)),
      undefined,
    );
    await fixture.waitForAudit();
    const { rows: retryAudit } = await fixture.observerPool.query<AuditRow>(
      `SELECT actor_id AS "actorId", outcome, details FROM occ.audit_events
       WHERE namespace_id = $1 AND action = 'openclaw.namespaces.delete.retry'
       ORDER BY occurred_at, id`,
      [namespace.id],
    );
    assert.deepEqual(
      retryAudit.map(({ actorId, outcome, details: value }) => {
        const details = auditDetails(value);
        return {
          actorId,
          outcome,
          workId: details.workId,
          previousReasonCode: details.previousReasonCode,
        };
      }),
      Array.from({ length: 2 }, () => ({
        actorId: fixture.actor.id,
        outcome: "success",
        workId: deletion.idempotencyKey,
        previousReasonCode: "CONVERGENCE_DEADLINE_EXCEEDED",
      })),
    );
  },
);

revisionTest(
  "a never-ready OCC-owned Namespace deletes without tenant grants or participant cleanup",
  async (fixture) => {
    // Provisioning never installed the tenant RoleBindings, so the Sandbox cleanup would return
    // 403 for objects it never created. The Namespace must still delete and tombstone.
    const namespace = await liveNamespace(fixture, "provisioning");
    let cleanupCalls = 0;
    let deleteCalls = 0;
    const events: WorkerEvent[] = [];
    await startNamespaceCleanupWorker(fixture, {
      emit: (event) => events.push(checkedWorkerEvent(event)),
      async cleanup() {
        cleanupCalls += 1;
        throw forbiddenCleanup();
      },
      async deleteNamespace(target) {
        deleteCalls += 1;
        return { namespaceId: target.id, namespaceDeleted: true };
      },
    });
    await fixture.controller.deleteNamespace(fixture.actor.id, namespace.id);
    await fixture.work(deleteNamespaceWork(namespace), "succeeded");
    assert.equal(cleanupCalls, 0, "participant cleanup must not run for a never-ready Namespace");
    assert.equal(deleteCalls, 1);
    assert.equal(
      await fixture.state.read((view) => view.namespaces.findNamespace(namespace.id)),
      undefined,
      "the tombstoned Namespace leaves public reads",
    );
    // The tombstone keeps its name reserved. Re-creating it must report the deleted-name conflict,
    // not RESOURCE_CONFLICT, which was the stuck-deleting state this fix removes.
    await assert.rejects(
      fixture.controller.createNamespace(fixture.actor.id, { name: namespace.name }),
      { name: "ResourceStateConflictError", message: DELETED_NAMESPACE_NAME_CONFLICT },
    );
    const completed = events.find(
      (event) => event.event === "worker.completed" && event.namespaceId === namespace.id,
    );
    assert.equal(completed?.outcome, "success");
    // The audit distinguishes OCC's never-ready skip from Compute's unclaimed-namespace skip.
    await fixture.waitForAudit();
    const { rows } = await fixture.observerPool.query<{ details: unknown }>(
      `SELECT details FROM occ.audit_events
       WHERE namespace_id = $1 AND action = 'openclaw.namespaces.lifecycle.delete'
       ORDER BY occurred_at, id`,
      [namespace.id],
    );
    assert.deepEqual(
      rows.map(({ details }) => auditDetails(details).participantCleanupSkipped),
      ["never-ready"],
    );
  },
);

revisionTest(
  "a Namespace whose Compute ensure completed keeps participant cleanup when the participant ensure failed",
  async (fixture) => {
    // Compute completes its ensure, then the Sandbox participant ensure fails, so the Namespace
    // never reached ready while participant effects may exist outside the backing namespace.
    // Deletion must keep participant cleanup; only a Namespace whose participants never ran skips.
    const namespace = await fixture.controller.createNamespace(fixture.actor.id, {
      name: `compute-completed-${randomUUID()}`,
    });
    const effects: string[] = [];
    await startNamespaceCleanupWorker(fixture, {
      async ensureNamespace() {
        throw forbiddenCleanup();
      },
      async cleanup() {
        effects.push("sandbox");
      },
      async deleteNamespace(target) {
        effects.push("compute");
        return { namespaceId: target.id, namespaceDeleted: true };
      },
    });
    // The permanent participant failure leaves the Namespace failed, never ready, after Compute
    // completed its ensure, so the stamp must land on this ensure pass.
    await fixture.work(
      { id: namespace.id, idempotencyKey: `namespace:${namespace.id}:reconcile:ready` },
      "failed_permanent",
    );
    const failed = required(
      await fixture.state.read((view) => view.namespaces.findNamespaceRecord(namespace.id)),
    );
    assert.equal(failed.status, "failed");
    assert.equal(failed.participantsRan, true);
    await fixture.controller.deleteNamespace(fixture.actor.id, namespace.id);
    await fixture.work(deleteNamespaceWork(namespace), "succeeded");
    // Participant cleanup runs before Compute teardown, unlike the never-ready no-participant case.
    assert.deepEqual(effects, ["sandbox", "compute"]);
    assert.equal(
      await fixture.state.read((view) => view.namespaces.findNamespace(namespace.id)),
      undefined,
    );
  },
);

revisionTest(
  "a ready Namespace still runs participant cleanup before Compute teardown",
  async (fixture) => {
    const namespace = await liveNamespace(fixture, "ready");
    const effects: string[] = [];
    await startNamespaceCleanupWorker(fixture, {
      async cleanup() {
        effects.push("sandbox");
      },
      async deleteNamespace(target) {
        effects.push("compute");
        return { namespaceId: target.id, namespaceDeleted: true };
      },
    });
    await fixture.controller.deleteNamespace(fixture.actor.id, namespace.id);
    await fixture.work(deleteNamespaceWork(namespace), "succeeded");
    assert.deepEqual(effects, ["sandbox", "compute"]);
    assert.equal(
      await fixture.state.read((view) => view.namespaces.findNamespace(namespace.id)),
      undefined,
    );
  },
);

revisionTest(
  "a delete that lands during participant setup keeps the durable participants-ran stamp",
  async (fixture) => {
    const namespace = await fixture.controller.createNamespace(fixture.actor.id, {
      name: `mid-pass-${randomUUID()}`,
    });
    // Hold the ensure pass inside the Sandbox participant hook, which runs only after Compute's
    // ensure completed. A concurrent DELETE in this window must not drop the participants-ran
    // stamp, or the later delete pass would skip cleanup while participant effects remain.
    let startedParticipant!: () => void;
    const participantStarted = new Promise<void>((resolve) => {
      startedParticipant = resolve;
    });
    let releaseParticipant!: () => void;
    const participantMayFinish = new Promise<void>((resolve) => {
      releaseParticipant = resolve;
    });
    const effects: string[] = [];
    await startNamespaceCleanupWorker(fixture, {
      async ensureNamespace() {
        startedParticipant();
        await participantMayFinish;
        effects.push("ensure");
      },
      async cleanup() {
        effects.push("sandbox");
      },
      async deleteNamespace(target) {
        effects.push("compute");
        return { namespaceId: target.id, namespaceDeleted: true };
      },
    });
    await within(participantStarted, "the participant hook to start");
    try {
      // This delete arrives after Compute's ensure completed but before the participant settles.
      await fixture.controller.deleteNamespace(fixture.actor.id, namespace.id);
      // A second worker cannot claim teardown until the worker holding the setup claim finishes.
      const competingQueue = new fixture.PostgresWorkQueue(fixture.observerPool, {
        workKind: "namespace",
      });
      assert.equal(await competingQueue.claim(), undefined);
      assert.deepEqual(effects, []);
    } finally {
      releaseParticipant();
    }
    // The ensure pass settles against an already-deleting Namespace without reaching ready.
    await fixture.work(
      { id: namespace.id, idempotencyKey: `namespace:${namespace.id}:reconcile:ready` },
      "succeeded",
    );
    // The stamp written before the participant ran must still force participant cleanup.
    await fixture.work(deleteNamespaceWork(namespace), "succeeded");
    assert.deepEqual(effects, ["ensure", "sandbox", "compute"]);
    assert.equal(
      await fixture.state.read((view) => view.namespaces.findNamespace(namespace.id)),
      undefined,
    );
  },
);

test(
  "a delete that lands before the participants-ran stamp settles the ensure work as superseded",
  requiresPostgres,
  async (context) => {
    // One attempt makes the stamp's supersession decisive: without a specific SUPERSEDED_TARGET
    // settlement, the single retry exhausts the budget and leaves the setup work failed_permanent
    // with a dependency-failure code an operator would chase as an infrastructure problem.
    const fixture = await setup(context, { maxAttempts: 1 });
    const namespace = await fixture.controller.createNamespace(fixture.actor.id, {
      name: `stamp-superseded-${randomUUID()}`,
    });
    // Hold the ensure pass inside Compute's ensure, before the participants-ran stamp. A DELETE
    // that commits in this window is the ordering the stamp transaction must detect, not assume
    // away: the Namespace is already deleting and its delete claim owns the teardown.
    let startedCompute!: () => void;
    const computeStarted = new Promise<void>((resolve) => {
      startedCompute = resolve;
    });
    let releaseCompute!: () => void;
    const computeMayFinish = new Promise<void>((resolve) => {
      releaseCompute = resolve;
    });
    const events: WorkerEvent[] = [];
    await startNamespaceCleanupWorker(fixture, {
      emit: (event) => events.push(checkedWorkerEvent(event)),
      async ensureComputeNamespace() {
        startedCompute();
        await computeMayFinish;
      },
    });
    await within(computeStarted, "Compute ensure to start");
    try {
      await fixture.controller.deleteNamespace(fixture.actor.id, namespace.id);
    } finally {
      releaseCompute();
    }
    // The stamp transaction sees the deleting row, so the setup pass settles exactly like the
    // dispatch-time superseded check instead of retrying a Namespace that will never be ready.
    await fixture.work(
      { id: namespace.id, idempotencyKey: `namespace:${namespace.id}:reconcile:ready` },
      "succeeded",
    );
    // The queue row can read succeeded before the worker emits its completion event, so wait
    // for the event instead of reading the list once.
    const completed = await completion(
      events,
      "the superseded ensure pass to complete",
      (event) =>
        event.event === "worker.completed" &&
        event.namespaceId === namespace.id &&
        event.operation === "namespace.ensure",
    );
    assert.equal(completed.outcome, "success");
    assert.equal(completed.code, "SUPERSEDED_TARGET");
    // Superseding the setup work must not block the delete claim that caused it.
    await fixture.work(deleteNamespaceWork(namespace), "succeeded");
    assert.equal(
      await fixture.state.read((view) => view.namespaces.findNamespace(namespace.id)),
      undefined,
    );
  },
);

revisionTest(
  "a blocked delete of a ready Namespace stays permanent and records its bounded reason",
  async (fixture) => {
    const namespace = await liveNamespace(fixture, "ready");
    let deleteCalls = 0;
    const events: WorkerEvent[] = [];
    await startNamespaceCleanupWorker(fixture, {
      emit: (event) => events.push(checkedWorkerEvent(event)),
      async cleanup() {
        throw forbiddenCleanup();
      },
      async deleteNamespace(target) {
        deleteCalls += 1;
        return { namespaceId: target.id, namespaceDeleted: true };
      },
    });
    await fixture.controller.deleteNamespace(fixture.actor.id, namespace.id);
    await fixture.work(deleteNamespaceWork(namespace), "failed_permanent");
    assert.equal(deleteCalls, 0, "a refused participant cleanup blocks Compute teardown");
    const completed = await completion(
      events,
      "the blocked Namespace delete pass",
      (event) =>
        event.event === "worker.completed" &&
        event.namespaceId === namespace.id &&
        event.operation === "namespace.delete",
    );
    assert.equal(completed?.outcome, "permanent");
    assert.equal(completed?.reason, "Namespace cleanup failed.");
    assert.equal(completed?.hintCode, "KUBERNETES_TENANT_ACCESS_DENIED");
    await fixture.waitForAudit();
    const { rows } = await fixture.observerPool.query<{ details: unknown }>(
      `SELECT details FROM occ.audit_events
       WHERE namespace_id = $1 AND action = 'openclaw.namespaces.lifecycle.delete'
       ORDER BY occurred_at, id`,
      [namespace.id],
    );
    assert.ok(rows.length > 0);
    const details = auditDetails(rows.at(-1)?.details);
    assert.equal(details.failure, "permanent");
    assert.equal(details.reason, "Namespace cleanup failed.");
    assert.equal(details.participantCleanupSkipped, undefined);
    const blocked = await fixture.state.read((view) => view.namespaces.findNamespace(namespace.id));
    assert.equal(required(blocked).status, "deleting");
  },
);

revisionTest(
  "Namespace reads keep persistence-only participant facts internal",
  async (fixture) => {
    const namespace = await fixture.controller.createNamespace(fixture.actor.id, {
      name: `cleanup-${randomUUID()}`,
    });
    await fixture.controller.deleteNamespace(fixture.actor.id, namespace.id);
    const listed = await fixture.controller.listNamespaces(fixture.actor.id);
    const read = await fixture.controller.getNamespace(fixture.actor.id, namespace.id);
    for (const value of [listed.find(({ id }) => id === namespace.id), read]) {
      assert.ok(value);
      assert.equal(Object.hasOwn(value, "participantsRan"), false);
      assert.equal(Object.hasOwn(value, "deletedAt"), false);
    }
    // The API sends these values as JSON, so the persistence-only field must not appear at all.
    assert.equal(JSON.stringify(listed).includes("participantsRan"), false);
  },
);

revisionTest(
  "Namespace teardown audits one pending pass and the terminal pass, not every pass",
  async (fixture) => {
    // D323: each worker pass while Kubernetes namespaces terminated wrote its own
    // lifecycle.delete audit row (38 rows for one deletion).
    const namespace: Namespace = {
      id: `ns_${randomUUID()}`,
      name: `delete-audit-${randomUUID()}`,
      status: "ready",
      createdAt: new Date().toISOString(),
    };
    await fixture.state.transact((unit) => unit.namespaces.createNamespace(namespace));
    let deleteAttempts = 0;
    const events: WorkerEvent[] = [];
    await fixture.start(
      {
        ...fixture.compute,
        async deleteNamespace(target) {
          assert.equal(target.id, namespace.id);
          deleteAttempts += 1;
          return { namespaceId: target.id, namespaceDeleted: deleteAttempts >= 4 };
        },
      },
      { emit: (event) => events.push(checkedWorkerEvent(event)) },
    );
    const deletion = deleteNamespaceWork(namespace);
    await fixture.controller.deleteNamespace(fixture.actor.id, namespace.id);
    await fixture.work(deletion, "succeeded");
    assert.equal(deleteAttempts, 4);
    // The Work commit is visible before the worker queues its audit events.
    // Wait for the terminal pass before checking that delivery has drained.
    await completedPasses(events, deletion);
    await fixture.waitForAudit();
    const { rows } = await fixture.observerPool.query<Pick<AuditRow, "outcome" | "details">>(
      `SELECT outcome, details FROM occ.audit_events
       WHERE namespace_id = $1 AND action = 'openclaw.namespaces.lifecycle.delete'
       ORDER BY occurred_at, id`,
      [namespace.id],
    );
    assert.deepEqual(
      rows.map(({ outcome, details: value }) => {
        const details = auditDetails(value);
        return {
          outcome,
          namespaceDeleted: details.namespaceDeleted,
          convergencePending: details.convergencePending,
        };
      }),
      [
        { outcome: "success", namespaceDeleted: false, convergencePending: true },
        { outcome: "success", namespaceDeleted: true, convergencePending: undefined },
      ],
    );
    // The queue's own reconcile evidence follows the same rule: one row for the
    // unchanged waiting state, one for completion.
    await fixture.waitForAudit();
    const reconcile = await fixture.observerPool.query<{ outcome: string; code: string | null }>(
      `SELECT outcome, details->>'reasonCode' AS code FROM occ.audit_events
       WHERE namespace_id = $1 AND action = 'reconcile' AND resource_kind = 'namespace'
       ORDER BY occurred_at, id`,
      [namespace.id],
    );
    assert.deepEqual(
      reconcile.rows.map(({ outcome, code }) => ({ outcome, code })),
      [
        { outcome: "success", code: "NAMESPACE_INCOMPLETE" },
        { outcome: "success", code: "RECONCILE_SUCCEEDED" },
      ],
    );
  },
);

test(
  "a failed Namespace logs the Compute refusal reason while status and audit keep only the failure",
  requiresPostgres,
  async (context) => {
    // D521: a refused existing-namespace selection ended `failed` with no reason anywhere.
    const fixture = await setup(context);
    const reason =
      "Existing Kubernetes namespace customer-support belongs to another tenant: its openclaw.dev/namespace label names a different Namespace.";
    const timedOut = "Kubernetes API request timed out.";
    const results: Pick<
      Awaited<ReturnType<ComputeDriver["ensureNamespace"]>>,
      "failure" | "reason"
    >[] = [
      { failure: "retryable", reason: timedOut },
      // Only a failed pass keeps a reason, and only bounded printable text: the worker drops
      // the rest itself, before the logger sees it.
      { reason: timedOut },
      { failure: "retryable", reason: "line\nbreak" },
      { failure: "retryable", reason: "x".repeat(257) },
      { failure: "permanent", reason },
    ];
    let attempts = 0;
    let deletes = 0;
    const output: unknown[] = [];
    const events: WorkerEvent[] = [];
    const logger = createWorkerLogEmitter(
      createOccLogger({
        component: "occ-worker",
        destination: jsonLineDestination(output),
      }),
    );
    const log: NonNullable<ControllerWorkerOptions["emit"]> = (event) => {
      events.push(checkedWorkerEvent(event));
      logger(event);
    };
    await fixture.start(
      {
        ...fixture.compute,
        async deleteNamespace(target) {
          deletes += 1;
          if (deletes === 1) {
            return {
              namespaceId: target.id,
              namespaceDeleted: false,
              failure: "retryable",
              reason: timedOut,
            };
          }
          if (deletes === 2) {
            // An unpaired UTF-16 surrogate serializes to a jsonb-invalid escape. The worker must
            // drop the whole reason so the audit insert cannot wedge the delete pass.
            return {
              namespaceId: target.id,
              namespaceDeleted: false,
              failure: "retryable",
              reason: `forbidden${String.fromCharCode(0xd800)}`,
            };
          }
          return { namespaceId: target.id, namespaceDeleted: true };
        },
        async ensureNamespace(target) {
          const result = results[Math.min(attempts, results.length - 1)];
          attempts += 1;
          return { namespaceId: target.id, namespaceReady: false, ...result };
        },
      },
      { emit: log },
    );
    const namespace = await fixture.controller.createNamespace(fixture.actor.id, {
      name: `refused-${randomUUID()}`,
    });
    assert.equal(namespace.status, "provisioning");
    await fixture.work(
      { id: namespace.id, idempotencyKey: `namespace:${namespace.id}:reconcile:ready` },
      "failed_permanent",
      // The retries back off, under 10 s in all; the pending pass uses no attempt.
      40_000,
    );
    const ensured = (lines: readonly unknown[]) =>
      lines.filter(
        (line): line is WorkerEvent =>
          isRecord(line) &&
          checkedWorkerEvent(line).event === "worker.completed" &&
          line.namespaceId === namespace.id &&
          line.operation === "namespace.ensure",
      );
    const completed = await waitFor("every logged Namespace pass", async () =>
      ensured(output).length === results.length ? ensured(output) : undefined,
    );
    const passes = [
      ["retry", timedOut],
      ["pending", undefined],
      ["retry", undefined],
      ["retry", undefined],
      ["permanent", reason],
    ];
    assert.deepEqual(
      completed.map(({ outcome, code, reason }) => [outcome, code, reason]),
      passes.map(([outcome, reason]) => [outcome, "NAMESPACE_INCOMPLETE", reason]),
    );
    // The worker's own events already lack the dropped reasons.
    assert.deepEqual(
      ensured(events).map((event) => event.reason),
      passes.map(([, reason]) => reason),
    );
    const failed = await fixture.state.read((view) => view.namespaces.findNamespace(namespace.id));
    assert.equal(required(failed).status, "failed");
    // The reason stays in the operator log: the Namespace and its audit events carry none.
    assert.equal(JSON.stringify(failed).includes("another tenant"), false);
    await fixture.waitForAudit();
    const { rows } = await fixture.observerPool.query(
      `SELECT details FROM occ.audit_events WHERE namespace_id = $1`,
      [namespace.id],
    );
    assert.ok(rows.length > 0);
    assert.equal(JSON.stringify(rows).includes("another tenant"), false);
    assert.equal(JSON.stringify(rows).includes("timed out"), false);
    // A failed delete pass now logs the bounded reason its Driver returned, like ensure.
    await fixture.controller.deleteNamespace(fixture.actor.id, namespace.id);
    await fixture.work(
      { id: namespace.id, idempotencyKey: `namespace:${namespace.id}:reconcile:deleted` },
      "succeeded",
    );
    const deleted = await waitFor("every Namespace delete pass", async () => {
      const passes = events.filter(
        (event) =>
          event.event === "worker.completed" &&
          event.namespaceId === namespace.id &&
          event.operation === "namespace.delete",
      );
      return passes.length === 3 ? passes : undefined;
    });
    // The valid retryable reason is kept; the lone-surrogate reason is dropped, and the pass
    // still settles instead of failing forever on the audit insert.
    assert.deepEqual(
      deleted.map((event) => event.reason),
      [timedOut, undefined, undefined],
    );
    await fixture.waitForAudit();
    const { rows: deleteAudits } = await fixture.observerPool.query<{ details: unknown }>(
      `SELECT details FROM occ.audit_events
       WHERE namespace_id = $1 AND action = 'openclaw.namespaces.lifecycle.delete'
       ORDER BY occurred_at, id`,
      [namespace.id],
    );
    assert.deepEqual(
      deleteAudits.map(({ details }) => auditDetails(details).reason),
      [timedOut, undefined, undefined],
    );
    for (const { details } of deleteAudits) {
      assert.equal(JSON.stringify(details).includes("\\ud800"), false);
    }
  },
);

revisionTest(
  "Namespace teardown records the same waiting state again after a retry in between",
  async (fixture) => {
    const namespace: Namespace = {
      id: `ns_${randomUUID()}`,
      name: `delete-retry-audit-${randomUUID()}`,
      status: "ready",
      createdAt: new Date().toISOString(),
    };
    await fixture.state.transact((unit) => unit.namespaces.createNamespace(namespace));
    let deleteAttempts = 0;
    const events: WorkerEvent[] = [];
    await fixture.start(
      {
        ...fixture.compute,
        async deleteNamespace(target) {
          deleteAttempts += 1;
          // waiting, waiting, retryable failure, waiting, waiting, deleted
          return deleteAttempts === 3
            ? { namespaceId: target.id, namespaceDeleted: false, failure: "retryable" }
            : { namespaceId: target.id, namespaceDeleted: deleteAttempts >= 6 };
        },
      },
      { emit: (event) => events.push(checkedWorkerEvent(event)) },
    );
    await fixture.controller.deleteNamespace(fixture.actor.id, namespace.id);
    const deletion = deleteNamespaceWork(namespace);
    await fixture.work(deletion, "succeeded");
    assert.equal(deleteAttempts, 6);
    await completedPasses(events, deletion);
    await fixture.waitForAudit();
    const { rows } = await fixture.observerPool.query<{ outcome: string; code: string | null }>(
      `SELECT outcome, details->>'reasonCode' AS code FROM occ.audit_events
       WHERE namespace_id = $1 AND action = 'reconcile' AND resource_kind = 'namespace'
       ORDER BY occurred_at, id`,
      [namespace.id],
    );
    assert.deepEqual(
      rows.map(({ outcome, code }) => ({ outcome, code })),
      [
        { outcome: "success", code: "NAMESPACE_INCOMPLETE" },
        { outcome: "failure", code: "NAMESPACE_INCOMPLETE" },
        { outcome: "success", code: "NAMESPACE_INCOMPLETE" },
        { outcome: "success", code: "RECONCILE_SUCCEEDED" },
      ],
    );
  },
);

revisionTest(
  "another authorized actor takes over failed Namespace deletion once the initiator loses permission",
  async (fixture) => {
    const namespace: Namespace = {
      id: `ns_${randomUUID()}`,
      name: `delete-takeover-${randomUUID()}`,
      status: "ready",
      createdAt: new Date().toISOString(),
    };
    await fixture.state.transact((unit) => unit.namespaces.createNamespace(namespace));
    // A stuck finalizer keeps the Namespace terminating past the deadline.
    let terminating = true;
    let deleteAttempts = 0;
    const events: WorkerEvent[] = [];
    await fixture.start(
      {
        ...fixture.compute,
        async deleteNamespace(target) {
          assert.equal(target.id, namespace.id);
          deleteAttempts += 1;
          return { namespaceId: target.id, namespaceDeleted: !terminating };
        },
      },
      { convergenceTimeoutMs: 1, emit: (event) => events.push(checkedWorkerEvent(event)) },
    );
    const deletion = deleteNamespaceWork(namespace);
    const observe = () =>
      fixture.state.read((view) => view.operations.findWork(deletion.idempotencyKey));
    await fixture.controller.deleteNamespace(fixture.actor.id, namespace.id);
    await fixture.work(deletion, "failed_permanent");
    const exhausted = required(await observe());
    assert.equal(exhausted.actorId, fixture.actor.id);

    const otherActor = `delete-successor-${randomUUID()}`;
    await fixture.copyActorGrants(otherActor);
    const unprivileged = await deleteDeniedCaller(fixture, "unprivileged");
    // While the initiator still holds delete permission, it keeps ownership.
    await assert.rejects(fixture.controller.deleteNamespace(otherActor, namespace.id), {
      name: "DeletionRetryOwnedError",
      message: /Only the actor that started this deletion can retry it/,
      initiatingActorId: fixture.actor.id,
      authorization: {
        action: "delete",
        resource: { kind: "namespace", id: namespace.id, namespaceId: namespace.id },
      },
    });
    assert.deepEqual(await observe(), exhausted);

    // The initiator is offboarded: it no longer holds any access.
    await removeAccessBindings(fixture, fixture.actor.id);
    // A caller without delete permission still cannot take over.
    await assert.rejects(
      fixture.controller.deleteNamespace(unprivileged, namespace.id),
      deleteDenied({ kind: "namespace", id: namespace.id, namespaceId: namespace.id }),
    );
    assert.deepEqual(await observe(), exhausted);

    // Seed both policy rows while teardown is exhausted. Once requeued, the worker
    // can remove the role before the binding is inserted.
    const policyRole = `role-${randomUUID()}`;
    const policyBinding = `binding-${randomUUID()}`;
    await fixture.observerPool.query(
      `INSERT INTO occ.iam_roles (id, namespace_id, name, permissions)
       VALUES ($1, $2, NULL, '[{"action":"read","resourceKind":"namespace"}]'::jsonb)`,
      [policyRole, namespace.id],
    );
    await fixture.observerPool.query(
      `INSERT INTO occ.iam_access_bindings
         (id, namespace_id, identity_subject_id, role_id, resource_kind, resource_id)
       VALUES ($1, $2, $3, $4, 'namespace', $2)`,
      [policyBinding, namespace.id, otherActor, policyRole],
    );

    terminating = false;
    const repeated = await fixture.controller.deleteNamespace(otherActor, namespace.id);
    assert.equal(repeated.status, "deleting");
    const retried = await observe();
    assert.ok(
      retried === undefined || ["queued", "claimed", "succeeded"].includes(retried.state),
      "an authorized takeover must requeue the exhausted teardown",
    );
    if (retried !== undefined) {
      assert.equal(retried.actorId, otherActor);
      assert.equal(retried.idempotencyKey, exhausted.idempotencyKey);
    }
    await fixture.work(deletion, "succeeded");
    assert.equal(deleteAttempts, 2);
    assert.equal(
      await fixture.state.read((view) => view.namespaces.findNamespace(namespace.id)),
      undefined,
    );
    const { rows: leftover } = await fixture.observerPool.query(
      `SELECT (SELECT count(*) FROM occ.iam_roles WHERE namespace_id = $1)::int AS roles,
              (SELECT count(*) FROM occ.iam_access_bindings WHERE namespace_id = $1)::int AS bindings`,
      [namespace.id],
    );
    assert.deepEqual(leftover, [{ roles: 0, bindings: 0 }]);
    await completedPasses(events, deletion);
    await fixture.waitForAudit();
    const { rows: teardownAudit } = await fixture.observerPool.query<{ details: unknown }>(
      `SELECT details FROM occ.audit_events
       WHERE namespace_id = $1 AND action = 'openclaw.namespaces.lifecycle.delete'
         AND outcome = 'success'`,
      [namespace.id],
    );
    assert.equal(teardownAudit.length, 1);
    const details = required(teardownAudit[0]).details;
    assert.ok(isRecord(details));
    assert.ok(Array.isArray(details.removedRoleIds));
    assert.ok(Array.isArray(details.removedAccessBindings));
    assert.ok(details.removedRoleIds.includes(policyRole));
    assert.ok(
      details.removedAccessBindings.some(
        (binding: unknown) =>
          isRecord(binding) && binding.id === policyBinding && binding.subjectId === otherActor,
      ),
    );
    await fixture.waitForAudit();
    const { rows: retryAudit } = await fixture.observerPool.query<AuditRow>(
      `SELECT actor_id AS "actorId", outcome, details FROM occ.audit_events
       WHERE namespace_id = $1 AND action = 'openclaw.namespaces.delete.retry'`,
      [namespace.id],
    );
    assert.deepEqual(
      retryAudit.map(({ actorId, outcome, details: value }) => {
        const details = auditDetails(value);
        return {
          actorId,
          outcome,
          takeover: details.takeover,
          previousActorId: details.previousActorId,
        };
      }),
      [
        {
          actorId: otherActor,
          outcome: "success",
          takeover: true,
          previousActorId: fixture.actor.id,
        },
      ],
    );
  },
);

test(
  "Agent deletion fails closed when a credential-provisioning Driver cannot delete credentials",
  requiresPostgres,
  async (context) => {
    const metrics = createOccMetrics("worker", () => snapshot.collect());
    const fixture = await setup(context, { metrics });
    const snapshot = new PostgresMetricsSnapshot(fixture.observerPool);
    const owner = await fixture.agent("delete-credentials-unsupported");
    const before = await snapshot.collect();
    const deletion = await fixture.requestDeletion(owner);
    // Even a draft enters teardown while deletion is queued. Failed cleanup
    // retains the Agent and must remain visible as a failed lifecycle.
    const pending = await snapshot.collect();
    assert.equal(pending.agents.draft, before.agents.draft - 1);
    assert.equal(pending.agents.stopping, before.agents.stopping + 1);
    await fixture.start({
      ...fixture.compute,
      async provisionAgentRuntimeCredentials() {},
    });

    const failed = await fixture.work(deletion, "failed_permanent");
    assert.equal(failed.attempt_count, 1);
    await fixture.stop();
    const after = await snapshot.collect();
    assert.equal(after.agents.failed, before.agents.failed + 1);
    assert.equal(after.agents.draft, before.agents.draft - 1);
    assert.match(
      await metrics.exposition(),
      /occ_reconciliation_attempts_total\{[^}]*work_kind="agent_delete"[^}]*outcome="permanent"[^}]*\} 1/,
    );
    const retained = await fixture.currentAgent(owner);
    assert.equal(retained?.status, "deleting");
    assert.equal(retained?.desiredRuntimeState, "stopped");
    await fixture.waitForAudit();
    const audit = await fixture.observerPool.query(
      `SELECT outcome, details->>'reasonCode' AS reason_code
       FROM occ.audit_events
       WHERE namespace_id = $1 AND action = 'openclaw.agents.lifecycle.delete'
         AND resource_id = $2`,
      [fixture.namespace.id, owner.id],
    );
    assert.deepEqual(audit.rows, [
      { outcome: "failure", reason_code: "CREDENTIAL_DELETION_UNSUPPORTED" },
    ]);
  },
);

revisionTest(
  "Agent deletion finalization rejects an expired lease without removing state",
  async (fixture) => {
    const owner = await fixture.agent("delete-expired-lease");
    const deletion = await fixture.requestDeletion(owner);
    const claimToken = randomUUID();
    await fixture.observerPool.query(
      `UPDATE occ.controller_work
       SET state = 'claimed', claim_token = $1, lease_expires_at = now() - interval '1 second',
           attempt_count = 1, updated_at = now()
       WHERE idempotency_key = $2`,
      [claimToken, deletion.idempotencyKey],
    );
    const queue = new fixture.PostgresWorkQueue(fixture.workerPool);

    await assert.rejects(
      queue.completeAgentDeletion(
        { idempotencyKey: deletion.idempotencyKey, claimToken },
        fixture.namespace.id,
        owner.id,
      ),
      { name: "WorkClaimLostError" },
    );
    const [retained, revisions, identity, work] = await Promise.all([
      fixture.currentAgent(owner),
      fixture.observerPool.query(
        "SELECT count(*)::integer AS count FROM occ.agent_revisions WHERE agent_id = $1",
        [owner.id],
      ),
      fixture.observerPool.query(
        "SELECT count(*)::integer AS count FROM occ.iam_identities WHERE id = $1",
        [owner.servicePrincipalId],
      ),
      fixture.observerPool.query(
        "SELECT count(*)::integer AS count FROM occ.controller_work WHERE idempotency_key = $1",
        [deletion.idempotencyKey],
      ),
    ]);
    assert.equal(retained?.status, "deleting");
    assert.deepEqual(revisions.rows, [{ count: 0 }]);
    assert.deepEqual(identity.rows, [{ count: 1 }]);
    assert.deepEqual(work.rows, [{ count: 1 }]);
    // Keep this deliberately expired fixture from being recovered by a later
    // worker test; the assertions above already proved the live product path.
    await fixture.observerPool.query(
      `UPDATE occ.controller_work
       SET state = 'failed_permanent', claim_token = NULL, lease_expires_at = NULL,
           completed_at = now(), reason_code = 'EXPIRED_LEASE_TEST_CLEANUP',
           result_data = NULL, updated_at = now()
       WHERE idempotency_key = $1`,
      [deletion.idempotencyKey],
    );
  },
);

revisionTest(
  "deleting the last Agent releases its Namespace for ordinary offboarding",
  async (fixture) => {
    const owner = await fixture.agent("last-agent");
    await fixture.start(fixture.compute);

    await fixture.requestDeletion(owner);
    await waitFor(`last Agent ${owner.id} to be removed`, async () => {
      const deleted = await fixture.currentAgent(owner);
      return deleted === undefined ? true : undefined;
    });

    // Agent deletion preserves the Namespace-owned Configuration.
    await fixture.state.transactWithQueue(async (unit, queue) => {
      assert.equal(await unit.namespaces.hasAgents(fixture.namespace.id), false);
      assert.equal(
        await unit.configurations.deleteConfiguration(fixture.namespace.id, owner.configurationId),
        true,
      );
      const deleting = await unit.namespaces.transitionNamespaceStatus(
        fixture.namespace.id,
        "ready",
        "deleting",
      );
      assert.ok(deleting);
      await queue.enqueue({
        idempotencyKey: `namespace:${fixture.namespace.id}:reconcile:deleted`,
        namespaceId: fixture.namespace.id,
        namespaceTarget: "deleted",
        actorId: fixture.actor.id,
        availableAt: new Date(0),
      });
    });
    await waitFor(`Namespace ${fixture.namespace.id} to be tombstoned`, async () => {
      const namespace = await fixture.state.read((view) =>
        view.namespaces.findNamespace(fixture.namespace.id),
      );
      return namespace === undefined ? true : undefined;
    });
  },
);

revisionTest(
  "the application role can finalize Agent deletion without direct table deletion grants",
  async (fixture) => {
    const privileges = await fixture.observerPool.query(
      `SELECT
         has_table_privilege(current_user, 'occ.agents', 'DELETE') AS delete_agent,
         has_table_privilege(current_user, 'occ.agent_revisions', 'DELETE') AS delete_revision,
         has_table_privilege(current_user, 'occ.iam_identities', 'DELETE') AS delete_identity,
         has_function_privilege(
           current_user,
           'occ.finalize_agent_deletion(text,text,text,uuid)',
           'EXECUTE'
         ) AS execute_finalizer,
         EXISTS (
           SELECT 1
           FROM information_schema.routine_privileges
           WHERE routine_schema = 'occ'
             AND routine_name = 'finalize_agent_deletion'
             AND grantee = 'PUBLIC'
             AND privilege_type = 'EXECUTE'
         ) AS public_execute`,
    );
    assert.deepEqual(privileges.rows, [
      {
        delete_agent: false,
        delete_revision: false,
        delete_identity: false,
        execute_finalizer: true,
        public_execute: false,
      },
    ]);
  },
);

test(
  "a deployment admitted after stop supersedes stale stop work before Compute mutation",
  requiresPostgres,
  async (context) => {
    const metrics = createOccMetrics("worker", () =>
      new PostgresMetricsSnapshot(fixture.observerPool).collect(),
    );
    const fixture = await setup(context, { metrics });
    const { owner, candidate: first } = await fixture.admitInitialRevision("stop-then-deploy");
    const stoppedRevisions: string[] = [];
    const { promise: stopAuthorizationReleased, resolve: releaseStopAuthorization } =
      Promise.withResolvers<void>();
    const { promise: stopAuthorizationObserved, resolve: stopAuthorizationStarted } =
      Promise.withResolvers<void>();
    const compute: ComputeDriver = {
      ...fixture.compute,
      async stopRevision(candidate) {
        stoppedRevisions.push(candidate.id);
      },
    };
    await fixture.start(compute, {
      pool: fixture.workerPool,
      transformDrivers: (drivers) => {
        const createIAMDriver = drivers.createIAMDriver;
        return {
          ...drivers,
          createIAMDriver(state) {
            const iam = createIAMDriver(state);
            return {
              id: iam.id,
              implementation: iam.implementation,
              capability: iam.capability,
              lookupIdentity: iam.lookupIdentity.bind(iam),
              async authorize(request) {
                if (
                  request.action === "operate" &&
                  request.resource.kind === "agent" &&
                  request.resource.id === owner.id
                ) {
                  stopAuthorizationStarted();
                  await stopAuthorizationReleased;
                }
                return iam.authorize(request);
              },
            };
          },
        };
      },
    });
    await fixture.work(first, "succeeded");

    const stop = await fixture.requestStop(owner);
    await stopAuthorizationObserved;
    // This later admission changes intent while stop is inside its required IAM check.
    const second = await fixture.revision(owner, 2);
    releaseStopAuthorization();

    await Promise.all([fixture.work(stop, "succeeded"), fixture.work(second, "succeeded")]);
    const running = required(await fixture.currentAgent(owner));
    assert.equal(running.desiredRuntimeState, "running");
    assert.equal(running.activeRevisionId, second.id);
    assert.deepEqual(stoppedRevisions, []);
    assert.match(
      await metrics.exposition(),
      /occ_agent_operation_duration_seconds_count\{[^\n]*operation="stop"[^\n]*\} 0(?:\n|$)/,
    );
    const audit = await waitForAuditRows(
      fixture.waitForAudit,
      "superseded stop audit",
      async () => {
        const result = await fixture.observerPool.query(
          `SELECT details->>'reasonCode' AS reason_code
           FROM occ.audit_events
           WHERE namespace_id = $1 AND action = 'openclaw.agents.lifecycle.stop'
             AND resource_id = $2`,
          [fixture.namespace.id, owner.id],
        );
        return result.rows.length > 0 ? result : undefined;
      },
    );
    assert.deepEqual(audit.rows, [{ reason_code: "STOP_SUPERSEDED" }]);
  },
);

revisionTest(
  "Agent stop cleans a terminal candidate without an active revision",
  async (fixture) => {
    const { owner, candidate } = await fixture.admitInitialRevision("stop-initial-failure");
    const stopped: string[] = [];
    await fixture.start(
      {
        ...fixture.compute,
        async prepareRevision(revision) {
          return { ...(await fixture.compute.prepareRevision(revision)), ready: false };
        },
        async stopRevision(revision) {
          // The shared queue can also dispatch another fixture's durable cleanup.
          if (revision.namespaceId === fixture.namespace.id) {
            stopped.push(revision.id);
          }
          return fixture.compute.stopRevision(revision);
        },
      },
      { convergenceTimeoutMs: 50 },
    );
    await fixture.work(candidate, "failed_permanent");
    // Historical records from another selected Compute are not cleanup inputs
    // for this worker, even when the Agent has no active pointer.
    await fixture.state.transact((unit) =>
      unit.revisions.createRevision({
        ...candidate,
        id: `rev_${randomUUID()}`,
        revision: 2,
        compute: { id: "retired-compute", implementation: "retired-compute" },
      }),
    );
    const stop = await fixture.requestStop(owner);
    await fixture.work(stop, "succeeded");
    assert.deepEqual(stopped, [candidate.id]);
    const current = required(await fixture.currentAgent(owner));
    assert.equal(current.desiredRuntimeState, "stopped");
    assert.equal(current.activeRevisionId, undefined);
  },
);

for (const admissionDuring of ["active", "candidate"]) {
  revisionTest(
    `a deployment during ${admissionDuring} cleanup supersedes the remaining Agent stop effects`,
    async (fixture) => {
      const { owner, candidate: active } = await fixture.admitInitialRevision(
        `stop-race-${admissionDuring}`,
      );
      const stopped: string[] = [];
      const scenario: { candidate?: AgentRevision & WorkIdentity } = {};
      let newer: (AgentRevision & WorkIdentity) | undefined;
      let activeWhenNewerPrepared: string | undefined;
      await fixture.start(
        {
          ...fixture.compute,
          async prepareRevision(revision) {
            if (revision.revision === 3) {
              const current = required(await fixture.currentAgent(owner));
              activeWhenNewerPrepared = current.activeRevisionId;
            }
            return {
              ...(await fixture.compute.prepareRevision(revision)),
              ready: revision.revision !== 2,
            };
          },
          async stopRevision(revision) {
            // The shared queue can also dispatch another fixture's durable cleanup.
            if (revision.namespaceId !== fixture.namespace.id) {
              return fixture.compute.stopRevision(revision);
            }
            stopped.push(revision.id);
            if (
              revision.id ===
              (admissionDuring === "active" ? active.id : required(scenario.candidate).id)
            ) {
              // Admission changes desired state during an exact cleanup call. The
              // old pointer must survive both the next-effect and final-CAS fences.
              newer = await fixture.revision(owner, 3);
            }
          },
        },
        { convergenceTimeoutMs: 50 },
      );
      await fixture.work(active, "succeeded");
      const candidate = await fixture.revision(owner, 2);
      scenario.candidate = candidate;
      await fixture.work(candidate, "failed_permanent");
      const stop = await fixture.requestStop(owner);
      await fixture.work(stop, "succeeded");
      assert.ok(newer);
      await fixture.work(newer, "succeeded");
      assert.deepEqual(
        stopped,
        admissionDuring === "active" ? [active.id] : [active.id, candidate.id],
      );
      assert.equal(
        activeWhenNewerPrepared,
        active.id,
        "stale stop must not clear the serving pointer after a later admission",
      );
      const current = required(await fixture.currentAgent(owner));
      assert.equal(current.desiredRuntimeState, "running");
      assert.equal(current.activeRevisionId, newer.id);
    },
  );
}

for (const { operation, action } of [
  { operation: "stop", action: "operate" },
  { operation: "delete", action: "delete" },
]) {
  test(
    `Agent ${operation} reauthorizes the recorded actor before Compute mutation`,
    requiresPostgres,
    async (context) => {
      const metrics = createOccMetrics("worker", () =>
        new PostgresMetricsSnapshot(fixture.observerPool).collect(),
      );
      const fixture = await setup(context, { metrics });
      const before = await new PostgresMetricsSnapshot(fixture.observerPool).collect();
      const { owner, candidate: revision } = await fixture.admitInitialRevision(
        `${operation}-reauthorization`,
      );
      const effects: { action: string; agentId: string }[] = [];
      const compute: ComputeDriver = {
        ...fixture.compute,
        async stopRevision(candidate) {
          effects.push({ action: "stop", agentId: candidate.agentId });
        },
        async retireRevision(candidate) {
          effects.push({ action: "retire", agentId: candidate.agentId });
        },
        async deleteAgentRuntimeCredentials({ agent }) {
          effects.push({ action: "credentials", agentId: agent.id });
        },
      };
      await fixture.start(compute);
      await fixture.work(revision, "succeeded");

      await fixture.stop();
      const work = await (operation === "stop"
        ? fixture.requestStop(owner)
        : fixture.requestDeletion(owner));
      // Admission was authorized; revoke before restarting the worker to prove
      // dispatch independently rechecks the recorded actor's permission.
      await fixture.observerPool.query(
        `INSERT INTO occ.iam_restrictions
         (id, namespace_id, action, resource_kind, resource_id, effect)
       VALUES ($1, $2, $3, 'agent', $4, 'deny')`,
        [`restriction-${randomUUID()}`, fixture.namespace.id, action, owner.id],
      );
      await fixture.start(compute, { pool: fixture.createWorkerPool() });
      assert.equal((await fixture.work(work, "failed_permanent")).attempt_count, 1);
      if (operation === "stop") {
        assert.equal(
          (await new PostgresMetricsSnapshot(fixture.observerPool).collect()).agents.failed,
          before.agents.failed + 1,
        );
        assert.match(
          await metrics.exposition(),
          /occ_agent_operation_duration_seconds_count\{[^\n]*operation="stop"[^\n]*\} 0(?:\n|$)/,
        );
      }

      // The shared queue can also dispatch another fixture's durable cleanup.
      assert.deepEqual(
        effects.filter(({ agentId }) => agentId === owner.id),
        [],
      );
      const current = required(await fixture.currentAgent(owner));
      assert.equal(current.activeRevisionId, revision.id);
      assert.equal(current.desiredRuntimeState, "stopped");
      assert.equal(current.status, operation === "delete" ? "deleting" : "active");
      const audit = await waitForAuditRows(
        fixture.waitForAudit,
        "lifecycle authorization denial audit",
        async () => {
          const result = await fixture.observerPool.query(
            `SELECT kind, action, outcome,
                    details->'__occAuditMetadata'->'authorization' AS authorization,
                    details->'__occAuditMetadata'->>'reasonCode' AS reason_code
           FROM occ.audit_events
           WHERE namespace_id = $1 AND resource_id = $2
             AND kind = 'authorization_denial'`,
            [fixture.namespace.id, owner.id],
          );
          return result.rows.length > 0 ? result : undefined;
        },
      );
      assert.deepEqual(audit.rows, [
        {
          kind: "authorization_denial",
          action: `openclaw.agents.${operation}`,
          outcome: "denied",
          authorization: {
            principalId: fixture.actor.id,
            action,
            resource: { kind: "agent", id: owner.id, namespaceId: fixture.namespace.id },
          },
          reason_code: "AUTHORIZATION_DENIED",
        },
      ]);
    },
  );
}

revisionTest(
  "active revision maintenance defers shutdown to the separately authorized Agent stop work",
  async (fixture, context) => {
    const { owner, candidate: revision } = await fixture.admitInitialRevision(
      "stop-maintenance-authorization",
    );
    await fixture.start(fixture.compute);
    await fixture.work(revision, "succeeded");
    await fixture.stop();

    // The shared queue can also deliver an independently authorized stop from
    // another Namespace while this Namespace denies its own Agent's shutdown.
    const neighbor = await setup(context, { database: fixture.database });
    const neighborOwner = await neighbor.agent("authorized-neighbor-stop");
    const neighborRevision = await neighbor.revision(neighborOwner, 1);
    await neighbor.start(neighbor.compute);
    await neighbor.work(neighborRevision, "succeeded");
    await neighbor.stop();
    const neighborStop = await neighbor.requestStop(neighborOwner);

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
    const stop = await fixture.requestStop(owner);

    // Maintenance may observe stopped intent first, but only the Agent-stop claim
    // may perform shutdown after reauthorizing its recorded actor.
    await fixture.observerPool.query(
      `INSERT INTO occ.iam_restrictions
         (id, namespace_id, action, resource_kind, resource_id, effect)
       VALUES ($1, $2, 'operate', 'agent', $3, 'deny')`,
      [`restriction-${randomUUID()}`, fixture.namespace.id, owner.id],
    );
    const stoppedRevisions: string[] = [];
    const events: WorkerEvent[] = [];
    await fixture.start(
      {
        ...fixture.compute,
        async stopRevision(candidate) {
          if (candidate.namespaceId === fixture.namespace.id) {
            stoppedRevisions.push(candidate.id);
          }
          return fixture.compute.stopRevision(candidate);
        },
      },
      { emit: (event) => events.push(checkedWorkerEvent(event)), pool: fixture.createWorkerPool() },
    );

    await fixture.work(maintenance, "succeeded");
    await fixture.work(stop, "failed_permanent");
    await neighbor.work(neighborStop, "succeeded");
    assert.deepEqual(stoppedRevisions, []);
    const current = required(await fixture.currentAgent(owner));
    assert.equal(current.activeRevisionId, revision.id);
    assert.equal(current.desiredRuntimeState, "stopped");
    await completion(
      events,
      "the maintenance's REVISION_MAINTENANCE_SUPERSEDED completion",
      ({ event, code, revisionId }) =>
        event === "worker.completed" &&
        code === "REVISION_MAINTENANCE_SUPERSEDED" &&
        revisionId === revision.id,
    );
  },
);

// The runtime resumes an interrupted turn only under the revision ID it was interrupted
// under (finding 3347). That holds only if a stopped revision never runs again: its stale
// maintenance must not prepare it, and the next start must be a new revision.
revisionTest(
  "a stopped revision never starts again under its own ID; the next start is a new revision",
  async (fixture) => {
    const owner = await fixture.agent("stop-no-same-revision");
    const first = await fixture.revision(owner, 1);
    const prepared: string[] = [];
    await fixture.start({
      ...fixture.compute,
      async prepareRevision(revision, deploymentContext) {
        if (revision.namespaceId === fixture.namespace.id) {
          prepared.push(revision.id);
        }
        return fixture.compute.prepareRevision(revision, deploymentContext);
      },
    });
    await fixture.work(first, "succeeded");
    const stop = await fixture.requestStop(owner);
    await fixture.work(stop, "succeeded");
    const stopped = required(await fixture.currentAgent(owner));
    assert.equal(stopped.desiredRuntimeState, "stopped");
    assert.equal(stopped.activeRevisionId, undefined);
    const preparedBeforeStop = [...prepared];

    // Maintenance of the stopped revision, as a delayed or redelivered item would run it.
    const staleMaintenance = async () => {
      const item = {
        id: first.id,
        idempotencyKey: `agent_revision:${first.id}:maintenance:${randomUUID()}`,
      };
      await fixture.state.transactWithQueue((_unit, queue) =>
        queue.enqueue({
          idempotencyKey: item.idempotencyKey,
          namespaceId: fixture.namespace.id,
          agentId: owner.id,
          revisionId: first.id,
          actorId: fixture.actor.id,
          availableAt: new Date(0),
        }),
      );
      await fixture.work(item, "succeeded");
      return required((await fixture.workResult(item)).rows[0]).reason_code;
    };
    // The observation the running revision had queued, if Stop left one, ends there too.
    for (const row of (await fixture.advanceMaintenance(first)).rows) {
      await fixture.work({ id: first.id, idempotencyKey: row.idempotency_key }, "succeeded");
    }
    assert.equal(await staleMaintenance(), "REVISION_MAINTENANCE_SUPERSEDED");
    assert.deepEqual(prepared, preparedBeforeStop, "stopped maintenance never prepares");

    const second = await fixture.revision(owner, 2);
    await fixture.work(second, "succeeded");
    assert.notEqual(second.id, first.id);
    const running = required(await fixture.currentAgent(owner));
    assert.equal(running.desiredRuntimeState, "running");
    assert.equal(running.activeRevisionId, second.id);
    assert.ok(!prepared.slice(preparedBeforeStop.length).includes(first.id));
    assert.ok(prepared.slice(preparedBeforeStop.length).includes(second.id));

    // Running again under the new revision does not revive the stopped one either.
    const preparedAfterStart = [...prepared];
    await staleMaintenance();
    assert.ok(!prepared.slice(preparedAfterStart.length).includes(first.id));
    assert.equal(required(await fixture.currentAgent(owner)).activeRevisionId, second.id);
  },
);

revisionTest(
  "a stop accepted during revision preparation prevents the candidate from becoming active",
  async (fixture, context) => {
    const owner = await fixture.agent("stop-prepare-race");
    // Other Namespaces share this worker's queue. Their durable stop work must
    // drain without changing this candidate's preparation gate or observations.
    const foreign = await setup(context, { database: fixture.database });
    const foreignOwner = await foreign.agent("stop-prepare-foreign");
    const foreignRevision = await foreign.revision(foreignOwner, 1);
    const foreignStop = await foreign.requestStop(foreignOwner);
    const candidate = await fixture.revision(owner, 1);
    const { promise: preparationReleased, resolve: releasePreparation } =
      Promise.withResolvers<void>();
    let preparationStarted = false;
    const stoppedRevisions: string[] = [];
    await fixture.start({
      ...fixture.compute,
      async prepareRevision(revision) {
        if (revision.namespaceId === fixture.namespace.id) {
          preparationStarted = true;
          await preparationReleased;
        }
        return fixture.compute.prepareRevision(revision);
      },
      async stopRevision(revision) {
        if (revision.namespaceId === fixture.namespace.id) {
          stoppedRevisions.push(revision.id);
        }
        return fixture.compute.stopRevision(revision);
      },
    });
    await waitFor("revision preparation to start", async () =>
      preparationStarted ? true : undefined,
    );

    const stop = await fixture.requestStop(owner);
    releasePreparation();
    await fixture.work(candidate, "succeeded");
    await fixture.work(stop, "succeeded");
    await foreign.work(foreignRevision, "succeeded");
    await foreign.work(foreignStop, "succeeded");

    const stopped = required(await fixture.currentAgent(owner));
    assert.equal(stopped.activeRevisionId, undefined);
    assert.equal(stopped.desiredRuntimeState, "stopped");
    // Both the interrupted revision and Agent-stop owner perform exact,
    // idempotent cleanup; neither may activate the candidate.
    assert.deepEqual(stoppedRevisions, [candidate.id, candidate.id]);
    await fixture.waitForAudit();
    const activation = await fixture.observerPool.query(
      `SELECT id FROM occ.audit_events
       WHERE namespace_id = $1 AND action = 'openclaw.agents.lifecycle.activate'
         AND resource_id = $2`,
      [fixture.namespace.id, candidate.id],
    );
    assert.deepEqual(activation.rows, []);
    // The deployment did not activate, and its error says why instead of a generic failure.
    const status = await fixture.deploymentStatus(owner, candidate);
    assert.equal(status.status, "failed");
    assert.deepEqual(status.error, {
      code: "REVISION_STOPPED",
      message: "Deployment ended because the Agent was stopped.",
    });
  },
);

revisionTest(
  "a stop committed after the last running check never publishes the candidate",
  async (fixture) => {
    const { owner, candidate: predecessor } =
      await fixture.admitInitialRevision("stop-before-publication");
    await fixture.start(fixture.compute);
    await fixture.work(predecessor, "succeeded");
    await fixture.stop();

    // A before-commit Driver activates the candidate after the worker's last check
    // that the Agent runs. A stop admitted then is seen only when publication locks
    // the Agent: the candidate must stay unpublished, and the predecessor is left
    // to the stop instead of being retired by a candidate that never served.
    const candidate = await fixture.revision(owner, 2);
    const { promise: activationReleased, resolve: releaseActivation } =
      Promise.withResolvers<void>();
    let activationStarted = false;
    const stoppedRevisions: string[] = [];
    const retiredRevisions: string[] = [];
    await fixture.start({
      ...fixture.compute,
      activationOrder: "beforeCommit",
      async activateRevision(revision) {
        if (revision.id === candidate.id) {
          activationStarted = true;
          await activationReleased;
        }
      },
      async stopRevision(revision) {
        stoppedRevisions.push(revision.id);
        return fixture.compute.stopRevision(revision);
      },
      async retireRevision(revision) {
        retiredRevisions.push(revision.id);
        return fixture.compute.retireRevision(revision);
      },
    });
    await waitFor("candidate activation to start", async () =>
      activationStarted ? true : undefined,
    );

    let stop: Awaited<ReturnType<Fixture["requestStop"]>> | undefined;
    try {
      stop = await fixture.requestStop(owner);
    } finally {
      releaseActivation();
    }
    await fixture.work(candidate, "succeeded");
    await fixture.work(stop, "succeeded");

    const stopped = required(await fixture.currentAgent(owner));
    assert.equal(stopped.desiredRuntimeState, "stopped");
    assert.equal(stopped.activeRevisionId, undefined);
    // The candidate stops itself. The stop work then stops the still-serving predecessor
    // first and cleans up the candidate after it.
    assert.deepEqual(stoppedRevisions, [candidate.id, predecessor.id, candidate.id]);
    assert.deepEqual(retiredRevisions, []);
    const status = await fixture.deploymentStatus(owner, candidate);
    assert.equal(status.status, "failed");
    assert.deepEqual(status.error, {
      code: "REVISION_STOPPED",
      message: "Deployment ended because the Agent was stopped.",
    });
  },
);

revisionTest(
  "a stop admitted after the last running check waits for the claimed revision work, then stops the Agent",
  async (fixture) => {
    const owner = await fixture.agent("stop-after-running-check");
    const sibling = await fixture.agent("stop-after-running-check-sibling");
    const candidate = await fixture.revision(owner, 1);
    const { promise: activationReleased, resolve: releaseActivation } =
      Promise.withResolvers<void>();
    let activationStarted = false;
    const stoppedRevisions: [string, unknown][] = [];
    const compute: ComputeDriver = {
      ...fixture.compute,
      // An after-commit Driver activates the published candidate after the worker's last check
      // that the Agent runs. Holding it keeps the revision work claimed past that check.
      async activateRevision(revision) {
        if (revision.id === candidate.id && !activationStarted) {
          activationStarted = true;
          await activationReleased;
        }
      },
      async stopRevision(revision) {
        // Records whether the revision work had released its claim when the stop reached Compute.
        const work = await fixture.observerPool.query(
          "SELECT state FROM occ.controller_work WHERE idempotency_key = $1",
          [candidate.idempotencyKey],
        );
        stoppedRevisions.push([revision.id, work.rows[0]?.state]);
        return fixture.compute.stopRevision(revision);
      },
    };
    const events: WorkerEvent[] = [];
    const emit: NonNullable<ControllerWorkerOptions["emit"]> = (event) =>
      events.push(checkedWorkerEvent(event));
    await fixture.start(compute, { emit });
    let stop: Awaited<ReturnType<Fixture["requestStop"]>> | undefined;
    try {
      await waitFor("candidate activation to start", async () =>
        activationStarted ? true : undefined,
      );
      // A second worker stands in for another controller replica: the first is busy activating,
      // and only the one-claim-per-Agent rule (the claim query skips an Agent with claimed work,
      // backed by controller_work_one_claim_per_resource) keeps this one from taking the stop.
      await fixture.start(compute, { pool: fixture.createWorkerPool(), emit });
      stop = await fixture.requestStop(owner);
      // Claimed in queue order, the sibling's later stop finishing shows the second worker has
      // passed over the owner's stop while the revision work held its claim.
      const siblingStop = await fixture.requestStop(sibling);
      await fixture.work(siblingStop, "succeeded");
      const held = await fixture.observerPool.query<{ idempotency_key: string; state: string }>(
        "SELECT idempotency_key, state FROM occ.controller_work WHERE idempotency_key = ANY($1::text[])",
        [[candidate.idempotencyKey, stop.idempotencyKey]],
      );
      assert.deepEqual(
        Object.fromEntries(held.rows.map((row) => [row.idempotency_key, row.state])),
        { [candidate.idempotencyKey]: "claimed", [stop.idempotencyKey]: "queued" },
      );
    } finally {
      releaseActivation();
    }

    // The revision work finishes its activation, then the stop runs and stops the active
    // candidate, so the Agent ends stopped rather than serving after its owner stopped it.
    await fixture.work(candidate, "succeeded");
    await fixture.work(stop, "succeeded");
    const stopped = required(await fixture.currentAgent(owner));
    assert.equal(stopped.desiredRuntimeState, "stopped");
    assert.equal(stopped.activeRevisionId, undefined);
    assert.deepEqual(stoppedRevisions, [[candidate.id, "succeeded"]]);
    await completedPasses(events, stop);
    assert.deepEqual(await stopAudit(fixture, owner), ["AGENT_STOPPED"]);
  },
);

revisionTest(
  "ordinary activation retains maintenance when a later failed deployment supersedes Stop",
  async (fixture) => {
    const owner = await fixture.agent("stop-superseded-maintenance");
    const first = await fixture.revision(owner, 1);
    assert.equal(first.repositoryCredentials, undefined);
    const replacementActor = `replacement-actor-${randomUUID()}`;
    await fixture.copyActorGrants(replacementActor);
    const activationStarted = Promise.withResolvers<void>();
    const releaseActivation = Promise.withResolvers<void>();
    const stopAuthorizationStarted = Promise.withResolvers<void>();
    const releaseStopAuthorization = Promise.withResolvers<void>();
    const prepared: string[] = [];
    const stopped: string[] = [];
    const compute: ComputeDriver = {
      ...fixture.compute,
      maintenanceIntervalMs: 3_600_000,
      async prepareRevision(revision, deploymentContext) {
        prepared.push(revision.id);
        return fixture.compute.prepareRevision(revision, deploymentContext);
      },
      async activateRevision(revision) {
        if (revision.id === first.id) {
          activationStarted.resolve();
          await releaseActivation.promise;
        }
      },
      async stopRevision(revision) {
        stopped.push(revision.id);
        return fixture.compute.stopRevision(revision);
      },
    };
    assert.equal(compute.requiresStoppedPredecessors, undefined, "replacement is non-exclusive");
    try {
      const events: WorkerEvent[] = [];
      await fixture.start(compute, {
        emit: (event) => events.push(checkedWorkerEvent(event)),
        transformDrivers: (drivers) => {
          const createIAMDriver = drivers.createIAMDriver;
          return {
            ...drivers,
            createIAMDriver(state) {
              const iam = createIAMDriver(state);
              return {
                id: iam.id,
                implementation: iam.implementation,
                capability: iam.capability,
                lookupIdentity: iam.lookupIdentity.bind(iam),
                async authorize(request) {
                  if (
                    request.action === "operate" &&
                    request.resource.kind === "agent" &&
                    request.resource.id === owner.id
                  ) {
                    stopAuthorizationStarted.resolve();
                    await releaseStopAuthorization.promise;
                  }
                  return iam.authorize(request);
                },
              };
            },
          };
        },
      });
      await within(activationStarted.promise, "original activation to start");
      const stop = await fixture.requestStop(owner);
      // The original claim acknowledges while Stop intent is still committed. There
      // is no repository-removal owner to replace its ordinary maintenance chain.
      assert.equal(required(await fixture.currentAgent(owner)).desiredRuntimeState, "stopped");
      releaseActivation.resolve();
      await fixture.work(first, "succeeded");
      await within(stopAuthorizationStarted.promise, "Stop authorization to start");
      assert.equal(required(await fixture.currentAgent(owner)).desiredRuntimeState, "stopped");

      // Existing admission storage changes intent and queues the replacement. Revoke
      // only its actor before dispatch, so real IAM refuses it before any cutover.
      const second = await fixture.revision(owner, 2, { actorId: replacementActor });
      await removeAccessBindings(fixture, replacementActor);
      releaseStopAuthorization.resolve();
      await fixture.work(stop, "succeeded");
      await completedPasses(events, stop);
      assert.deepEqual(await stopAudit(fixture, owner), ["STOP_SUPERSEDED"]);
      await fixture.work(second, "failed_permanent");
      assert.equal(
        required((await fixture.workResult(second)).rows[0]).reason_code,
        "AUTHORIZATION_DENIED",
      );
      const current = required(await fixture.currentAgent(owner));
      assert.equal(current.activeRevisionId, first.id);
      assert.equal(current.desiredRuntimeState, "running");
      assert.deepEqual(prepared, [first.id], "the refused replacement never reaches Compute");
      assert.deepEqual(stopped, [], "the superseded Stop never shuts down the active revision");

      const due = await fixture.advanceMaintenance(first);
      assert.equal(due.rowCount, 1, "the still-running original retains one maintenance item");
      const dueWork = required(due.rows[0]);
      assert.equal(dueWork.actor_id, fixture.actor.id, "maintenance keeps the original actor");
      const maintenance = { ...first, idempotencyKey: dueWork.idempotency_key };
      await fixture.work(maintenance, "succeeded");
      assert.deepEqual(prepared, [first.id, first.id], "the original's real maintenance runs");
      assert.deepEqual(stopped, []);
      const next = await fixture.observerPool.query(
        `SELECT actor_id FROM occ.controller_work
         WHERE revision_id=$1 AND state='queued' AND idempotency_key LIKE $2`,
        [first.id, `agent_revision:${first.id}:maintenance:%`],
      );
      assert.deepEqual(next.rows, [{ actor_id: fixture.actor.id }], "one next observation remains");
      assert.equal(required(await fixture.currentAgent(owner)).activeRevisionId, first.id);
    } finally {
      // Release worker calls before the fixture joins them during disposal.
      releaseActivation.resolve();
      releaseStopAuthorization.resolve();
    }
  },
  { timeout: 60_000 },
);

revisionTest(
  "a stop admitted immediately after publication retires the predecessor before completion",
  async (fixture, context) => {
    const { owner, candidate: predecessor } =
      await fixture.admitInitialRevision("stop-publication-race");
    await fixture.start(fixture.compute);
    await fixture.work(predecessor, "succeeded");
    await fixture.stop();

    // This worker must drain another Namespace's real stop work without adding
    // its effects to this Agent's observations or consuming its injected fault.
    const foreign = await setup(context, { database: fixture.database });
    const foreignOwner = await foreign.agent("stop-publication-foreign");
    const foreignRevision = await foreign.revision(foreignOwner, 1);
    const foreignStop = await foreign.requestStop(foreignOwner);

    const replacement = await fixture.revision(owner, 2);
    await fixture.compute.prepareRevision(replacement);
    // Recreate the committed publication boundary before route finalization. Stop
    // admission can observe this exact durable state while revision work remains.
    const published = await fixture.state.transact((unit) =>
      unit.agents.compareAndSetActiveRevision(
        fixture.namespace.id,
        owner.id,
        predecessor.id,
        replacement.id,
      ),
    );
    assert.equal(required(published).activeRevisionId, replacement.id);
    const stop = await fixture.requestStop(owner);

    const stoppedRevisions: string[] = [];
    const retiredRevisions: string[] = [];
    let failRetirement = true;
    await fixture.start(
      {
        ...fixture.compute,
        async stopRevision(candidate) {
          if (candidate.namespaceId !== fixture.namespace.id) {
            return fixture.compute.stopRevision(candidate);
          }
          stoppedRevisions.push(candidate.id);
          return fixture.compute.stopRevision(candidate);
        },
        async retireRevision(candidate) {
          if (candidate.namespaceId !== fixture.namespace.id) {
            return fixture.compute.retireRevision(candidate);
          }
          retiredRevisions.push(candidate.id);
          if (failRetirement) {
            failRetirement = false;
            throw new Error("transient predecessor retirement failure");
          }
          return fixture.compute.retireRevision(candidate);
        },
      },
      { pool: fixture.createWorkerPool() },
    );

    await fixture.work(replacement, "succeeded");
    await fixture.work(stop, "succeeded");
    await Promise.all([
      foreign.work(foreignRevision, "succeeded"),
      foreign.work(foreignStop, "succeeded"),
    ]);
    const [stopped, retainedPredecessor, retainedReplacement] = await fixture.state.read(
      async (view) =>
        Promise.all([
          view.agents.findAgent(fixture.namespace.id, owner.id),
          view.revisions.findRevision(fixture.namespace.id, owner.id, predecessor.id),
          view.revisions.findRevision(fixture.namespace.id, owner.id, replacement.id),
        ]),
    );
    assert.ok(stopped && retainedPredecessor && retainedReplacement);
    assert.equal(stopped.desiredRuntimeState, "stopped");
    assert.equal(stopped.activeRevisionId, undefined);
    assert.equal(retainedPredecessor.id, predecessor.id);
    assert.equal(retainedReplacement.id, replacement.id);
    assert.deepEqual(retiredRevisions, [predecessor.id, predecessor.id]);
    // Agent stop also covers the older same-Compute predecessor whose
    // retirement failed after publication, with serving revision cleanup first.
    assert.deepEqual(stoppedRevisions, [
      replacement.id,
      replacement.id,
      predecessor.id,
      replacement.id,
    ]);
  },
);

test(
  "maintenance retains its real lease across consecutive short predecessor retirements",
  requiresPostgres,
  async (context) => {
    const metrics = createOccMetrics("worker", () =>
      new PostgresMetricsSnapshot(fixture.observerPool).collect(),
    );
    const fixture = await setup(context, { metrics, leaseDurationMs: 1_200 });
    const { owner, candidate: first } =
      await fixture.admitInitialRevision("short-retirement-lease");
    const events: WorkerEvent[] = [];
    let completedRetirements = 0;
    await fixture.start(
      {
        ...fixture.compute,
        maintenanceIntervalMs: 200,
        async retireRevision(previous) {
          // Exercise the real worker and PostgreSQL lease with short external
          // effects: each finishes before the heartbeat timer, but the whole
          // cleanup sequence exceeds the lease. No claim timestamps are edited.
          await delay(120);
          const result = await fixture.compute.retireRevision(previous);
          completedRetirements += 1;
          return result;
        },
      },
      { emit: (event) => events.push(checkedWorkerEvent(event)) },
    );
    await fixture.work(first, "succeeded");
    // Admitted intermediate revisions can be superseded before execution. They
    // remain valid predecessors that active-revision maintenance must retire.
    await fixture.state.transact(async (unit) => {
      for (let number = 2; number <= 24; number += 1) {
        const { idempotencyKey: _idempotencyKey, ...revision } = first;
        const skipped = { ...revision, id: `rev_${randomUUID()}`, revision: number };
        await unit.revisions.createRevision(skipped);
      }
    });
    const current = await fixture.revision(owner, 25);
    await fixture.work(current, "succeeded");
    const maintenance = await waitFor("one successful short-effect maintenance claim", async () => {
      assert.equal(
        events.some(({ event, code }) => event === "worker.error" && code === "CLAIM_LOST"),
        false,
        "consecutive short effects must not starve lease renewal",
      );
      const result = await fixture.observerPool.query<{ state: string; attempt_count: number }>(
        `SELECT state, attempt_count FROM occ.controller_work
         WHERE revision_id = $1 AND idempotency_key LIKE '%:maintenance:%'
           AND state = 'succeeded'`,
        [current.id],
      );
      return result.rows[0];
    });
    assert.equal(maintenance.attempt_count, 1);
    // Periodic reconciliation must not inflate successful deployment counts.
    assert.match(
      await metrics.exposition(),
      /occ_agent_operation_duration_seconds_count\{[^\n]*operation="deploy"[^\n]*\} 2(?:\n|$)/,
    );
    assert.ok(completedRetirements >= 25, "activation and all predecessors were retired");
    const active = required(await fixture.currentAgent(owner));
    assert.equal(active.activeRevisionId, current.id);
  },
);
