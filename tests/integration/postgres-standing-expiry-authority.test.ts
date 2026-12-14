import { DEDICATED_OPENCLAW_SUPPORT } from "../helpers/sandbox-driver.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { requiresPostgres } from "../helpers/postgres-database.mjs";
import { backendDefinition } from "../helpers/postgres-backend-state.ts";
import { createBackendController } from "../helpers/postgres-backend-runtime.mjs";
import { waitFor } from "../helpers/wait-for.ts";
import {
  deferWork,
  expireWorkLease,
  makeWorkDue,
  waitForRevisionPass,
} from "../helpers/postgres-worker-revision-support.mjs";
import {
  setupStandingWorkerAuthority,
  setupStandingWorkerDatabase,
} from "../helpers/postgres-standing-worker-fixture.ts";
import type {
  ComputeDriver,
  ComputeRevisionContext,
  SandboxHarnessObservation,
  RepositoryCredentialRuntimeBinding,
} from "../../packages/contracts/src/index.ts";

const WITHDRAWAL_SANDBOX_INTERVAL_MS = 5_000;

type WorkerFixture = Awaited<ReturnType<typeof setupStandingWorkerDatabase>>;
// The JavaScript factory accepts a Backend ID; its default null narrows inference.
type BackendAgentFactory = (
  label: string,
  options: Omit<NonNullable<Parameters<WorkerFixture["agent"]>[1]>, "backendId"> & {
    backendId: string | null;
  },
) => ReturnType<WorkerFixture["agent"]>;

function installAuthorityFaults(
  f: WorkerFixture,
  fault: {
    enabled: () => boolean;
    stateUnavailable: boolean;
    missingIdentityId: string | undefined;
    iamFailure: "unavailable" | "invalid" | undefined;
    onStateRead: (() => void) | undefined;
    onIamFailure?: () => void;
  },
) {
  for (const worker of f.workers) {
    const state = Reflect.get(worker, "state") as typeof f.state;
    const read = state.loadNativeIAMState.bind(state);
    state.loadNativeIAMState = async (...args: Parameters<typeof read>) => {
      if (!fault.enabled()) {
        return read(...args);
      }
      fault.onStateRead?.();
      if (fault.stateUnavailable) {
        throw new Error("controlled authoritative State outage");
      }
      const value = await read(...args);
      return fault.missingIdentityId === undefined
        ? value
        : {
            ...value,
            identities: value.identities.filter(
              (i: { id: string }) => i.id !== fault.missingIdentityId,
            ),
          };
    };
    if (fault.iamFailure !== undefined) {
      const iam = Reflect.get(worker, "iam") as {
        authorize: (...args: unknown[]) => Promise<unknown>;
      };
      const authorize = iam.authorize.bind(iam);
      iam.authorize = async (...args) => {
        if (!fault.enabled()) {
          return authorize(...args);
        }
        fault.onIamFailure?.();
        if (fault.iamFailure === "invalid") {
          return { allowed: false };
        }
        throw new Error("controlled IAM outage");
      };
    }
  }
}

type DenialAudit = {
  actor_id: string;
  action: string;
  outcome: string;
  metadata: Record<string, unknown>;
};

async function authorizationDenials(f: WorkerFixture): Promise<DenialAudit[]> {
  return (
    await f.observerPool.query(
      "SELECT actor_id, action, outcome, details->'__occAuditMetadata' AS metadata FROM occ.audit_events WHERE namespace_id=$1 AND kind='authorization_denial'",
      [f.namespace.id],
    )
  ).rows;
}

function assertActorRevocationAudit(
  audit: DenialAudit,
  f: WorkerFixture,
  agentId: string,
  hasDecisionReason: boolean,
) {
  assert.equal(audit.actor_id, f.actor.id);
  assert.equal(audit.action, "openclaw.agents.deploy");
  assert.equal(audit.outcome, "denied");
  assert.equal(audit.metadata.reasonCode, "ACTOR_REVOKED");
  assert.deepEqual(audit.metadata.authorization, {
    principalId: f.actor.id,
    action: "deploy",
    resource: { kind: "agent", id: agentId, namespaceId: f.namespace.id },
  });
  assert.equal(Object.hasOwn(audit.metadata, "decisionReason"), hasDecisionReason);
}

async function advanceRetainedCleanup(f: WorkerFixture) {
  await makeWorkDue(f.observerPool, {
    namespaceId: f.namespace.id,
    state: "queued",
    keyLike: "%:repository_cleanup:%",
  });
}

async function settleDeletedAgentWork(
  t: { diagnostic(message: string): void },
  f: WorkerFixture,
  agentId: string,
  scenario: string,
) {
  await makeWorkDue(f.observerPool, { namespaceId: f.namespace.id, state: "queued" });
  await waitFor("owned work settled after Agent deletion", async () => {
    const { rows } = await f.observerPool.query(
      "SELECT count(*)::int AS pending FROM occ.controller_work WHERE namespace_id=$1 AND state IN ('queued','claimed')",
      [f.namespace.id],
    );
    return rows[0].pending === 0 ? true : undefined;
  });
  t.diagnostic(
    JSON.stringify({
      scenario,
      cleanup: { namespaceId: f.namespace.id, agentId, agentAbsent: true, queuedOrClaimed: 0 },
    }),
  );
}

// Real queue, worker, State and prepared native sender; Compute is a controlled
// observation adapter. This does not prove an OpenShell process or actual chat.
for (const scenario of [
  "IAM denied",
  "unsupported",
  "replacement revision",
  "unknown reply",
  "transport unavailable",
  "actor absent",
  "principal absent",
  "State unavailable",
  "IAM unavailable",
  "execution admission unavailable",
  "execution admission unavailable IAM unavailable",
  "actor absent IAM unavailable",
  "unsupported IAM unavailable",
  "IAM invalid",
  "handoff actor absent",
  "handoff State unavailable",
  "handoff healthy",
  "handoff admitted exclusive successor",
  "handoff admitted nonexclusive successor",
  "handoff replacement revision",
  "handoff actor absent IAM unavailable",
  "handoff actor absent backend unavailable",
  "handoff healthy backend unavailable",
  "handoff admitted exclusive successor backend unavailable",
  "handoff admitted nonexclusive successor backend unavailable",
] as const) {
  const handoff = scenario.startsWith("handoff ");
  const sandboxCadence = scenario === "handoff healthy";
  const admittedSuccessor = scenario.startsWith("handoff admitted ");
  const exclusiveSuccessor = scenario.startsWith("handoff admitted exclusive successor");
  const backendUnavailable = scenario.includes("backend unavailable");
  const configuredBackend = backendUnavailable;
  const backendRecovery =
    configuredBackend && !scenario.includes("actor absent") && !exclusiveSuccessor;
  const terminal = [
    "IAM denied",
    "unsupported",
    "replacement revision",
    "actor absent",
    "principal absent",
    "actor absent IAM unavailable",
    "unsupported IAM unavailable",
    "handoff actor absent",
    "handoff actor absent IAM unavailable",
    "handoff replacement revision",
    "handoff admitted exclusive successor",
    "handoff actor absent backend unavailable",
    "handoff admitted exclusive successor backend unavailable",
  ].includes(scenario);
  let cleanupCode = terminal
    ? "REPOSITORY_RUNTIME_RETIREMENT_QUEUED"
    : "REPOSITORY_CLEANUP_PENDING";
  if (scenario === "handoff healthy" || admittedSuccessor) {
    cleanupCode = "REPOSITORY_ACCESS_WITHDRAWN";
  }
  if (scenario === "handoff replacement revision") {
    cleanupCode = "REPOSITORY_REVISION_SUPERSEDED";
  }
  if (backendRecovery) {
    cleanupCode = "REPOSITORY_CLEANUP_PENDING";
  }
  if (exclusiveSuccessor) {
    cleanupCode = "REVISION_SUPERSEDED";
  }
  test(
    `standing expiry worker distinguishes ${scenario}`,
    { ...requiresPostgres, timeout: 60_000 },
    async (t) => {
      const f = await setupStandingWorkerDatabase(t, import.meta.url, { maxAttempts: 1 });
      let disposeAgent: (() => Promise<void>) | undefined;
      try {
        const backend = backendDefinition();
        const controller = configuredBackend
          ? createBackendController(f, { backends: [backend] })
          : f.controller;
        // Persist the selected Backend before the shared fixture admits standing Git.
        const sandbox = {
          id: "sandbox-worker-fixture",
          capability: "sandbox" as const,
          supportsHarnessExecutionMode: DEDICATED_OPENCLAW_SUPPORT,
          implementation: "sandbox-worker-fixture",
          facets: ["networking"],
          // A maintenance interval requires a provider-owned Harness; the fixture Compute
          // owns its workload and never calls the provider.
          ...(sandboxCadence && {
            maintenanceIntervalMs: WITHDRAWAL_SANDBOX_INTERVAL_MS,
            async provisionHarness(): Promise<never> {
              throw new Error("The fixture Compute does not provision Sandbox Harnesses.");
            },
          }),
          async cleanup() {},
        };
        const authorityFixture = {
          ...f,
          ...(configuredBackend && {
            agent: (label: string, options: Parameters<typeof f.agent>[1]) =>
              (f.agent as BackendAgentFactory)(label, {
                ...options,
                backendId: backend.id,
              }),
          }),
          ...(sandboxCadence && {
            revision: (
              agent: Parameters<typeof f.revision>[0],
              number: number,
              options: Parameters<typeof f.revision>[2],
            ) => f.revision(agent, number, { ...options, sandboxDriverId: sandbox.id }),
          }),
        };
        const { credentials, driver, sender, owner, approval, revision, execution } =
          await setupStandingWorkerAuthority(t, authorityFixture);
        if (sandboxCadence) {
          assert.equal(sender.maintenanceIntervalMs, 30_000);
        }
        type Delivered = Extract<RepositoryCredentialRuntimeBinding, { kind: "new" }>;
        const deliveries: Delivered[] = [];
        type WorkerEvent = {
          event?: string;
          workId?: string;
          revisionId?: string;
          code?: string;
          outcome?: string;
          harnessState?: SandboxHarnessObservation["state"];
        };
        const events: WorkerEvent[] = [];
        let created = false;
        const stopped: string[] = [];
        let reductions = 0;
        let disposing = false;
        let replacementId: string | undefined;
        let admittedSuccessorId: string | undefined;

        let prepares = 0;
        let activations = 0;
        let authorityFault = false;
        let faultReads = 0;
        let admissionFailures = 0;
        const harness: SandboxHarnessObservation = { state: "running" };
        const compute = {
          ...f.compute,
          maintenanceIntervalMs: 60_000,
          requiresStoppedPredecessors(r: Parameters<ComputeDriver["prepareRevision"]>[0]) {
            return exclusiveSuccessor && r.id === admittedSuccessorId;
          },
          validateRepositoryCredentials() {},
          async prepareRevision(
            r: Parameters<ComputeDriver["prepareRevision"]>[0],
            context?: ComputeRevisionContext,
          ) {
            prepares++;
            if (!created) {
              created = true;
            }
            for (const value of context?.repositoryCredentials ?? []) {
              if (value.kind === "new") {
                deliveries.push(value);
              }
            }
            return f.compute.prepareRevision(r);
          },
          async verifyRepositoryExecution(r: Parameters<ComputeDriver["prepareRevision"]>[0]) {
            return created && r.id === revision.id ? execution : undefined;
          },
          async observeRevision(r: Parameters<ComputeDriver["prepareRevision"]>[0]) {
            assert.equal(r.id, revision.id);
            assert.equal(created, true);
            return harness;
          },
          async activateRevision() {
            activations++;
          },
          async retireExpiredRepositoryAccess(r: Parameters<ComputeDriver["prepareRevision"]>[0]) {
            assert.equal(r.id, revision.id);
            assert.equal(created, true);
            reductions++;
            if (scenario === "transport unavailable") {
              throw new Error("local transport unavailable");
            }
            return handoff ? ("withdrawn" as const) : ("pending" as const);
          },
          async stopRevision(r: Parameters<ComputeDriver["stopRevision"]>[0]) {
            if (!disposing) {
              assert.equal(r.id, revision.id, "expiry must never stop the replacement revision");
            }
            stopped.push(r.id);
            created = false;
          },
        };
        const start = async (onEvent?: (event: WorkerEvent) => void) => {
          const workerOptions: NonNullable<Parameters<typeof f.start>[1]> & {
            providers: ReturnType<typeof backendDefinition>[];
          } = {
            providers: configuredBackend ? [backend] : [],
            emit: (e?: WorkerEvent) => {
              if (e) {
                events.push(e);
                onEvent?.(e);
              }
            },
            transformDrivers: (d: { installation: { drivers: object } }) => {
              return {
                ...d,
                repositoryPolicy: driver,
                nativeRepositorySender: sender,
                sandboxDriver: sandbox,
                installation: {
                  ...d.installation,
                  // Project unavailable configuration into the actual worker composition.
                  ...(backendUnavailable && authorityFault ? { backend: [] } : {}),
                  drivers: {
                    ...d.installation.drivers,
                    sandbox: { id: sandbox.id, configuration: {} },
                  },
                },
              };
            },
          };
          await f.start(compute, workerOptions);
          // Inject at the authoritative read boundary; PostgreSQL cannot delete an
          // Agent-owned principal in isolation. The real worker and queue remain in control.
          const stateUnavailable = scenario.includes("State unavailable");
          const missingIdentityId = scenario.includes("actor absent")
            ? f.actor.id
            : scenario === "principal absent"
              ? owner.servicePrincipalId
              : undefined;
          installAuthorityFaults(f, {
            enabled: () => authorityFault,
            stateUnavailable,
            missingIdentityId,
            iamFailure: scenario.includes("IAM unavailable")
              ? "unavailable"
              : scenario === "IAM invalid"
                ? "invalid"
                : undefined,
            onStateRead:
              stateUnavailable || missingIdentityId !== undefined ? () => faultReads++ : undefined,
            onIamFailure: () => faultReads++,
          });
        };
        const runUntilCommitted = async (matches: (event: WorkerEvent) => boolean) => {
          let completion: { workId: string; drained: Promise<void> } | undefined;
          await start((event) => {
            if (
              completion !== undefined ||
              event.event !== "worker.completed" ||
              event.revisionId !== revision.id ||
              event.workId === undefined ||
              !matches(event)
            ) {
              return;
            }
            // The fixture registers the current worker before starting it. Set its stop flag in
            // the post-commit callback so a delayed observer cannot allow another due claim.
            const worker = [...f.workers].at(-1);
            assert.ok(worker);
            const drained = worker.stopLoop();
            void drained.catch(() => undefined); // The test awaits the original promise below.
            completion = { workId: event.workId, drained };
          });
          const committed = await waitFor(
            "worker committed the withdrawal pass",
            async () => completion,
            15_000,
          );
          await committed.drained;
          await f.stop();
          return committed.workId;
        };
        const stopAfterWorkSettles = async () => {
          // A completion event can precede another already-due claim. Wait for both expiry
          // and maintenance to defer before restart, preserving their actual queue results.
          await waitFor("due work settled before restart", async () => {
            const { rows } = await f.observerPool.query(
              "SELECT count(*)::int AS pending FROM occ.controller_work WHERE namespace_id=$1 AND (state='claimed' OR (state='queued' AND available_at<=clock_timestamp()))",
              [f.namespace.id],
            );
            return rows[0].pending === 0 ? true : undefined;
          });
          await f.stop();
        };
        disposeAgent = async () => {
          await f.stop();
          disposing = true;
          authorityFault = false;
          // All fixture workers are stopped. Expire only their owned claims so teardown
          // can recover an interrupted observation before deleting the Agent.
          await expireWorkLease(f.observerPool, { namespaceId: f.namespace.id, state: "claimed" });
          await f.requestDeletion(owner);
          await start();
          await waitFor("Agent deleted", async () =>
            (await f.currentAgent(owner)) === undefined ? true : undefined,
          );
          await settleDeletedAgentWork(t, f, owner.id, scenario);
        };
        await start();
        await f.work(revision, "succeeded").catch(async (error: unknown) => {
          t.diagnostic(JSON.stringify({ events, work: await f.workResult(revision) }));
          throw error;
        });
        // The first standing observation runs on the revision's maintenance schedule (a
        // tenth of the 90 s session). Make the queued pass due instead of waiting for it; the
        // worker still claims and runs that pass and records the observation itself.
        await waitForRevisionPass(
          "durable execution observation",
          f,
          revision,
          () =>
            f.state.read((v) =>
              v.repositorySessions.findStandingExecution({
                namespaceId: f.namespace.id,
                agentId: owner.id,
                revisionId: revision.id,
              }),
            ),
          15_000,
        );
        const provider = credentials.repositories[0]!.github;
        // The first observation can precede completion of the claim that schedules maintenance.
        await waitFor("active maintenance established", async () =>
          events.find((e) => e.revisionId === revision.id && e.code === "REVISION_ALREADY_ACTIVE"),
        );
        await stopAfterWorkSettles();
        const before = { prepares, activations, deliveries: deliveries.length };
        const ownerRef = {
          namespaceId: f.namespace.id,
          agentId: owner.id,
          revisionId: revision.id,
        };
        if (sandboxCadence) {
          const admitted = await f.state.read((v) =>
            v.revisions.findRevision(ownerRef.namespaceId, ownerRef.agentId, ownerRef.revisionId),
          );
          assert.equal(admitted?.sandboxDriverId, sandbox.id);
          assert.equal((await f.currentAgent(owner))?.activeRevisionId, revision.id);
          assert.ok(before.prepares > 0 && before.activations > 0);
        }
        const findScheduledSuccessor = async (previousKey: string, producerKey: string) => {
          // Count all newer maintenance rows for this owner, including any duplicate already run.
          const { rows } = await f.observerPool.query<{
            idempotency_key: string;
            actor_id: string;
            state: string;
            attempt_count: number;
            available_at: Date;
            created_at: Date;
            available_after_completion: boolean;
          }>(
            `SELECT next.idempotency_key, next.actor_id, next.state, next.attempt_count,
                    next.available_at, next.created_at,
                    next.created_at <= producer.completed_at
                      AND next.available_at > producer.completed_at AS available_after_completion
               FROM occ.controller_work AS next
               JOIN occ.controller_work AS prior ON prior.idempotency_key = $5
               JOIN occ.controller_work AS producer ON producer.idempotency_key = $6
              WHERE next.namespace_id = $1 AND next.agent_id = $2 AND next.revision_id = $3
                AND next.idempotency_key LIKE $4 AND next.created_at > prior.created_at`,
            [
              ownerRef.namespaceId,
              ownerRef.agentId,
              ownerRef.revisionId,
              `agent_revision:${revision.id}:maintenance:%`,
              previousKey,
              producerKey,
            ],
          );
          assert.equal(rows.length, 1, "a withdrawal pass must schedule exactly one successor");
          const [next] = rows;
          assert.ok(next);
          const delayMs = next.available_at.getTime() - next.created_at.getTime();
          assert.ok(
            Math.abs(delayMs - WITHDRAWAL_SANDBOX_INTERVAL_MS) < 2_000,
            `expected ${WITHDRAWAL_SANDBOX_INTERVAL_MS} ms, scheduled ${delayMs} ms`,
          );
          assert.equal(next.actor_id, f.actor.id);
          assert.equal(next.state, "queued");
          assert.equal(next.attempt_count, 0);
          assert.equal(
            next.available_after_completion,
            true,
            "the successor must be scheduled before completion and due after it",
          );
          return next;
        };
        const queue = new f.PostgresWorkQueue(f.observerPool, { maxAttempts: 1 });
        const originalMaintenanceKey = await queue.latestRevisionMaintenanceKey(ownerRef);
        assert.ok(originalMaintenanceKey);
        // Make Git expiry durable through normal maintenance before introducing a second
        // authority outcome. The first worker's unknown reply must never imply runtime loss.
        await f.controller.removeAgentStandingApproval(f.actor.id, {
          namespaceId: f.namespace.id,
          agentId: owner.id,
          approvalId: approval.id,
          expectedGeneration: approval.generation,
        });
        events.length = 0;
        const interrupted = await f.advanceMaintenance(revision);
        if (sandboxCadence) {
          assert.deepEqual(
            interrupted.rows.map((row: { idempotency_key: string }) => row.idempotency_key),
            [originalMaintenanceKey],
          );
        }
        let firstCleanupKey: string | undefined;
        if (sandboxCadence) {
          const cleanupPrefix = "agent_revision:" + revision.id + ":repository_cleanup:";
          firstCleanupKey = await runUntilCommitted(
            (event) =>
              event.code === "REPOSITORY_ACCESS_WITHDRAWN" &&
              event.workId?.startsWith(cleanupPrefix) === true,
          );
        } else {
          await start();
        }
        await waitFor("durable Git expiry", async () =>
          (await queue.repositoryExpiryState(ownerRef)) === "expiry" ? true : undefined,
        );
        if (!sandboxCadence) {
          await waitFor("first withdrawal committed", async () =>
            reductions > 0
              ? events.find(
                  (e) =>
                    e.code ===
                    (handoff ? "REPOSITORY_ACCESS_WITHDRAWN" : "REPOSITORY_CLEANUP_PENDING"),
                )
              : undefined,
          );
          await stopAfterWorkSettles();
        }
        assert.deepEqual(stopped, []);
        if (scenario === "IAM denied") {
          await f.observerPool.query(
            `INSERT INTO occ.iam_restrictions (id, namespace_id, action, resource_kind, resource_id, effect)
               VALUES ($1, $2, 'read', 'configuration', $3, 'deny')`,
            [`restriction-${randomUUID()}`, f.namespace.id, owner.configurationId],
          );
        }
        if (scenario.startsWith("unsupported")) {
          delete (compute as Partial<ComputeDriver>).retireExpiredRepositoryAccess;
        }
        const admissionUnavailable = scenario.startsWith("execution admission unavailable");
        if (admissionUnavailable) {
          // This Compute cannot confirm admission and has no withdrawal for this execution.
          (compute as Partial<ComputeDriver>).validateExecutionAdmission = () => {
            admissionFailures++;
            throw Object.assign(new Error("admission check temporarily unavailable"), {
              code: "EAGAIN",
            });
          };
        }
        authorityFault = true;
        if (
          scenario === "replacement revision" ||
          scenario === "handoff replacement revision" ||
          admittedSuccessor
        ) {
          // Admit a real successor and park its deployment. The admitted cases leave r1
          // active; the existing replacement cases project the later pointer cutover.
          await controller.updateAgent(f.actor.id, {
            namespaceId: f.namespace.id,
            agentId: owner.id,
            configurationId: owner.configurationId,
            repositoryAccess: { defaultProfile: "git-write", repositories: [] },
          });
          const successor = await f.revision(owner, 2);
          admittedSuccessorId = successor.id;
          await deferWork(f.observerPool, successor.idempotencyKey);
          if (!admittedSuccessor) {
            replacementId = successor.id;
            await f.state.transact((u) =>
              u.agents.compareAndSetActiveRevision(
                f.namespace.id,
                owner.id,
                revision.id,
                successor.id,
              ),
            );
          } else {
            assert.equal((await f.currentAgent(owner))?.activeRevisionId, revision.id);
            assert.equal((await queue.findWork(successor.idempotencyKey))?.state, "queued");
          }
        }
        const beforeRecovery = reductions;
        const completedCleanup = handoff
          ? (
              await f.observerPool.query(
                "SELECT idempotency_key, state, reason_code, attempt_count FROM occ.controller_work WHERE namespace_id=$1 AND idempotency_key LIKE '%:repository_cleanup:%'",
                [f.namespace.id],
              )
            ).rows
          : undefined;
        if (handoff) {
          assert.ok(completedCleanup);
          assert.equal(completedCleanup.length, 1);
          assert.equal(completedCleanup[0].state, "succeeded");
          assert.equal(completedCleanup[0].reason_code, "REPOSITORY_ACCESS_WITHDRAWN");
          if (firstCleanupKey !== undefined) {
            assert.equal(completedCleanup[0].idempotency_key, firstCleanupKey);
            assert.equal(completedCleanup[0].attempt_count, 1);
          }
        }
        let handoffMaintenanceKey: string | undefined;
        events.length = 0;

        // A replacement process gets both the regular maintenance and the retained expiry
        // obligation. Neither is allowed to prepare or activate the old revision again.
        // The healthy handoff must resume on the untouched, database-assigned due time.
        const scheduled =
          firstCleanupKey === undefined
            ? undefined
            : await findScheduledSuccessor(originalMaintenanceKey, firstCleanupKey);
        if (scheduled !== undefined) {
          assert.equal(reductions, 1, "the first withdrawal must settle once");
          handoffMaintenanceKey = scheduled.idempotency_key;
        } else {
          const advanced = await f.advanceMaintenance(revision);
          if (handoff) {
            assert.equal(advanced.rowCount, 1, "only the naturally scheduled maintenance is due");
            const [maintenance] = advanced.rows;
            assert.ok(maintenance, "expected the scheduled maintenance row");
            handoffMaintenanceKey = maintenance.idempotency_key;
            assert.equal(maintenance.actor_id, f.actor.id);
          } else {
            await advanceRetainedCleanup(f);
          }
        }
        if (scheduled === undefined) {
          await start();
        } else {
          await runUntilCommitted((event) => event.workId === scheduled.idempotency_key);
        }
        if (handoff) {
          assert.ok(completedCleanup);
          assert.ok(handoffMaintenanceKey);
          if (scheduled === undefined) {
            await waitFor("scheduled maintenance completes its pass", async () =>
              events.find(
                (e) => e.workId === handoffMaintenanceKey && e.event === "worker.completed",
              ),
            );
          }
          const outcome = (
            await f.observerPool.query(
              "SELECT state, reason_code, claim_token, actor_id, attempt_count, available_at, completed_at FROM occ.controller_work WHERE idempotency_key=$1",
              [handoffMaintenanceKey],
            )
          ).rows[0];
          const attempt = await queue.findWorkAttempt(handoffMaintenanceKey);
          t.diagnostic(
            JSON.stringify({ scenario, completedCleanup, handoffMaintenanceKey, outcome, attempt }),
          );
          assert.equal(
            attempt?.code,
            cleanupCode,
            "the scheduled ordinary claim must honor retirement or retain expiry supervision",
          );
          let expectedState = "queued";
          if (
            terminal ||
            scenario === "handoff healthy" ||
            (admittedSuccessor && !backendRecovery)
          ) {
            expectedState = "succeeded";
          }
          if (scenario === "handoff replacement revision") {
            expectedState = "failed_permanent";
          }
          assert.equal(outcome.state, expectedState);
          assert.equal(outcome.claim_token, null);
          if (scheduled !== undefined) {
            assert.equal(outcome.actor_id, f.actor.id);
            assert.equal(outcome.attempt_count, 1);
            assert.equal(outcome.reason_code, "REPOSITORY_ACCESS_WITHDRAWN");
            assert.deepEqual(outcome.available_at, scheduled.available_at);
            assert.ok(
              outcome.completed_at && outcome.completed_at >= scheduled.available_at,
              "the original row must complete at or after its natural due time",
            );
            await findScheduledSuccessor(scheduled.idempotency_key, scheduled.idempotency_key);
          }
          assert.deepEqual(
            (
              await f.observerPool.query(
                "SELECT idempotency_key, state, reason_code, attempt_count FROM occ.controller_work WHERE idempotency_key=$1",
                [completedCleanup[0].idempotency_key],
              )
            ).rows,
            completedCleanup,
            "completed cleanup must not be replayed",
          );
        }
        if (scenario !== "handoff replacement revision") {
          await waitFor("replacement cleanup outcome", async () =>
            events.find((e) => e.code === cleanupCode),
          );
        }
        if (terminal) {
          await waitFor("original runtime stopped", async () =>
            stopped.length === 1 ? true : undefined,
          );
          await waitFor("terminal work settled", async () => {
            const rows = (
              await f.observerPool.query(
                "SELECT state FROM occ.controller_work WHERE namespace_id=$1 AND idempotency_key LIKE '%:repository_cleanup:retire:%'",
                [f.namespace.id],
              )
            ).rows;
            return rows.length === 1 && rows[0].state === "succeeded" ? true : undefined;
          });
        }
        if (!sandboxCadence) {
          await stopAfterWorkSettles();
        }
        if (!terminal && !handoff) {
          events.length = 0;
          await f.advanceMaintenance(revision);
          await advanceRetainedCleanup(f);
          await start();
          await waitFor("second replacement still pending", async () =>
            events.find((e) => e.code === "REPOSITORY_CLEANUP_PENDING"),
          );
          await stopAfterWorkSettles();
        }
        if (
          scenario === "principal absent" ||
          scenario.includes("State unavailable") ||
          scenario.includes("IAM unavailable") ||
          scenario === "IAM invalid"
        ) {
          assert.ok(faultReads > 0);
        }
        if (admissionUnavailable && !scenario.includes("IAM unavailable")) {
          assert.ok(admissionFailures > 0, "exercise inconclusive admission after expiry");
        }
        assert.deepEqual(stopped, terminal ? [revision.id] : []);
        assert.equal(
          (await f.currentAgent(owner))?.activeRevisionId,
          replacementId ?? (terminal ? undefined : revision.id),
        );
        assert.deepEqual({ prepares, activations, deliveries: deliveries.length }, before);
        assert.equal(provider.issuesOfTokens.length, 0, "maintenance must not issue Git material");
        if (
          terminal ||
          backendRecovery ||
          scenario === "handoff replacement revision" ||
          admissionUnavailable ||
          scenario.includes("State unavailable") ||
          scenario === "IAM unavailable" ||
          scenario === "IAM invalid"
        ) {
          assert.equal(reductions, beforeRecovery);
        } else if (sandboxCadence) {
          assert.equal(reductions, beforeRecovery + 1);
        } else {
          assert.ok(reductions > beforeRecovery);
        }
        const terminalRows = (
          await f.observerPool.query(
            "SELECT state, revision_id FROM occ.controller_work WHERE namespace_id=$1 AND idempotency_key LIKE '%:repository_cleanup:retire:%'",
            [f.namespace.id],
          )
        ).rows;
        assert.deepEqual(
          terminalRows,
          terminal ? [{ state: "succeeded", revision_id: revision.id }] : [],
          "retirement must settle for the original revision only",
        );
        if (!terminal && !handoff) {
          assert.equal(await queue.repositoryExpiryState(ownerRef), "expiry");
          const { rows } = await f.observerPool.query(
            "SELECT state, attempt_count FROM occ.controller_work WHERE namespace_id=$1 AND idempotency_key LIKE '%:repository_cleanup:%'",
            [f.namespace.id],
          );
          assert.deepEqual(rows, [{ state: "queued", attempt_count: 0 }]);
        }
        if (scenario === "handoff State unavailable" || backendRecovery) {
          assert.equal(await queue.repositoryExpiryState(ownerRef), "expiry");
          authorityFault = false;
          events.length = 0;
          const retry = await f.advanceMaintenance(revision);
          assert.equal(retry.rowCount, 1);
          assert.equal(retry.rows[0]?.idempotency_key, handoffMaintenanceKey);
          await start();
          await waitFor("the same ordinary claim recovers after its dependency returns", async () =>
            events.find(
              (e) => e.workId === handoffMaintenanceKey && e.code === "REPOSITORY_ACCESS_WITHDRAWN",
            ),
          );
          await stopAfterWorkSettles();
          assert.equal((await queue.findWork(handoffMaintenanceKey!))?.state, "succeeded");
          assert.deepEqual(stopped, []);
          assert.deepEqual({ prepares, activations, deliveries: deliveries.length }, before);
          assert.equal(provider.issuesOfTokens.length, 0);
        }
        const originalWork = await f.workResult(revision);
        assert.equal((await queue.findWork(revision.idempotencyKey))?.state, "succeeded");
        assert.equal(originalWork.rows[0]?.reason_code, "REVISION_ACTIVATED");
        if (
          configuredBackend ||
          scenario.includes("actor absent") ||
          scenario.includes("State unavailable") ||
          scenario === "IAM unavailable"
        ) {
          const audits = await authorizationDenials(f);
          if (scenario.includes("actor absent")) {
            assert.ok(audits.length > 0, "cleanup must preserve its authoritative denial evidence");
            if (handoff) {
              assert.equal(audits.length, 1, "the ordinary handoff claim owns this denial");
            }
            for (const audit of audits) {
              assertActorRevocationAudit(audit, f, owner.id, !scenario.includes("IAM unavailable"));
            }
          } else {
            assert.deepEqual(audits, [], "unknown identity is not an authorization denial");
          }
          t.diagnostic(JSON.stringify({ scenario, audits }));
        }
        t.diagnostic(
          JSON.stringify({
            scenario,
            replacementId,
            admittedSuccessorId,
            stopped,
            preparesAfterExpiry: prepares - before.prepares,
            activationsAfterExpiry: activations - before.activations,
            tokenIssues: provider.issuesOfTokens.length,
            recoveryObservations: reductions - beforeRecovery,
            terminalRows,
          }),
        );
      } catch (error) {
        t.diagnostic(error instanceof Error ? error.message : String(error));
        throw error;
      } finally {
        try {
          await disposeAgent?.();
        } finally {
          await f.stop();
        }
      }
    },
  );
}

for (const scenario of [
  "actor absent",
  "actor absent IAM unavailable",
  "State unavailable",
  "IAM unavailable",
  "backend unavailable",
] as const) {
  test(
    `ordinary revision authorization distinguishes ${scenario}`,
    { ...requiresPostgres, timeout: 60_000 },
    async (t) => {
      const f = await setupStandingWorkerDatabase(t, import.meta.url);
      let fault = false;
      let reads = 0;
      let prepares = 0;
      let activations = 0;
      const owner = await (f.agent as BackendAgentFactory)("ordinary-authorization", {
        backendId: scenario === "backend unavailable" ? backendDefinition().id : null,
      });
      // Start without revision work, so the dependency faults are installed before admission.
      await f.start({
        ...f.compute,
        async activateRevision() {
          activations++;
        },
        async prepareRevision(r: Parameters<ComputeDriver["prepareRevision"]>[0]) {
          prepares++;
          return f.compute.prepareRevision(r);
        },
      });
      installAuthorityFaults(f, {
        enabled: () => fault,
        stateUnavailable: scenario === "State unavailable",
        missingIdentityId: scenario.startsWith("actor absent") ? f.actor.id : undefined,
        iamFailure: scenario.includes("IAM unavailable") ? "unavailable" : undefined,
        onStateRead: () => reads++,
      });
      try {
        fault = true;
        const revision = await f.revision(owner, 1);
        const denied = scenario.startsWith("actor absent");
        await waitFor("ordinary revision decision committed", async () => {
          const { rows } = await f.observerPool.query(
            "SELECT state, reason_code, attempt_count FROM occ.controller_work WHERE idempotency_key=$1",
            [revision.idempotencyKey],
          );
          return rows[0]?.attempt_count > 0 && rows[0].state !== "claimed" ? rows[0] : undefined;
        });
        await f.stop();
        const work = (
          await f.observerPool.query(
            "SELECT state, reason_code FROM occ.controller_work WHERE idempotency_key=$1",
            [revision.idempotencyKey],
          )
        ).rows[0];
        const attempt = await new f.PostgresWorkQueue(f.observerPool).findWorkAttempt(
          revision.idempotencyKey,
        );
        const audits = await authorizationDenials(f);
        t.diagnostic(
          JSON.stringify({
            scenario,
            revisionId: revision.id,
            work,
            attempt,
            audits,
            prepares,
            reads,
          }),
        );
        assert.ok(reads > 0);
        assert.equal(prepares, 0, "fresh revision work requires authorization and its Backend");
        assert.equal(activations, 0);
        assert.equal((await f.currentAgent(owner))?.activeRevisionId, undefined);
        if (denied) {
          assert.deepEqual(work, { state: "failed_permanent", reason_code: "ACTOR_REVOKED" });
          assert.equal(
            audits.length,
            1,
            "definitive State refusal must leave attributable denial evidence",
          );
          assertActorRevocationAudit(audits[0]!, f, owner.id, scenario === "actor absent");
        } else if (scenario === "backend unavailable") {
          assert.deepEqual(work, { state: "failed_permanent", reason_code: "BACKEND_UNAVAILABLE" });
          assert.deepEqual(
            audits,
            [],
            "missing Backend configuration is not an authorization denial",
          );
        } else {
          assert.equal(work.state, "queued", "unavailable evidence remains retryable");
          assert.equal(attempt?.code, "DEPENDENCY_UNAVAILABLE");
          assert.deepEqual(audits, [], "a dependency failure is not an authorization denial");
        }
      } finally {
        fault = false;
        await f.stop();
        await f.requestDeletion(owner);
        await f.start(f.compute);
        await waitFor("ordinary test Agent deleted", async () =>
          (await f.currentAgent(owner)) === undefined ? true : undefined,
        );
        await settleDeletedAgentWork(t, f, owner.id, scenario);
        await f.stop();
      }
    },
  );
}
