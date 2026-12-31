import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { Agent, AgentRevision, ComputeDriver } from "../../packages/contracts/src/index.ts";
import { PostgresWorkQueue, type OpenClawController } from "../../packages/occ/src/index.ts";
import { requiresPostgres } from "../helpers/postgres-database.mjs";
import { insertRetiredRevision } from "../helpers/postgres-retired-revision.ts";
import type {
  RevisionFixture,
  WorkIdentity,
} from "../helpers/postgres-worker-refused-candidate.ts";
import { repositoryBoundary } from "../helpers/postgres-worker-revision-support.mjs";
import { waitFor } from "../helpers/wait-for.ts";
import { waitForAuditRows } from "../helpers/wait-for-audit.ts";

interface DispatchFixture {
  admitInitialRevision: RevisionFixture["admitInitialRevision"];
  advanceMaintenance: RevisionFixture["advanceMaintenance"];
  agent: RevisionFixture["agent"];
  revision: RevisionFixture["revision"];
  actor: RevisionFixture["actor"];
  compute: RevisionFixture["compute"];
  currentAgent: RevisionFixture["currentAgent"];
  namespace: RevisionFixture["namespace"];
  observerPool: RevisionFixture["observerPool"];
  waitForAudit: RevisionFixture["waitForAudit"];
  productionHarness: RevisionFixture["productionHarness"];
  requestStop: RevisionFixture["requestStop"];
  start: RevisionFixture["start"];
  state: RevisionFixture["state"];
  stop: RevisionFixture["stop"];
  deploymentStatus(
    owner: Pick<Agent, "id">,
    candidate: Pick<AgentRevision, "id">,
  ): ReturnType<OpenClawController["getDeploymentStatus"]>;
  work: RevisionFixture["work"];
}

interface DispatchFixtures {
  revisionTest(name: string, run: (fixture: DispatchFixture) => Promise<void>): void;
  setup(
    context: Pick<TestContext, "after">,
    options: {
      repoDriver?: ReturnType<typeof repositoryBoundary>["driver"];
    },
  ): Promise<DispatchFixture>;
}

type ComputeEffect = "bind" | "prepare";

function observeComputeEffects(compute: ComputeDriver, effects: ComputeEffect[]): ComputeDriver {
  return {
    ...compute,
    async bindAgent() {
      effects.push("bind");
    },
    async prepareRevision(revision) {
      effects.push("prepare");
      return compute.prepareRevision(revision);
    },
  };
}

async function settledRevision(fixture: DispatchFixture, revision: WorkIdentity) {
  const queue = new PostgresWorkQueue(fixture.observerPool);
  return waitFor("revision work settles", async () => {
    const work = await queue.findWork(revision.idempotencyKey);
    return work?.state === "failed_permanent" || work?.state === "succeeded" ? work : undefined;
  });
}

export function registerRevisionDispatchCases({ revisionTest, setup }: DispatchFixtures): void {
  revisionTest(
    "a persisted protected execution revision is refused before Compute",
    async (fixture) => {
      const { owner, candidate: ordinary } = await fixture.admitInitialRevision(
        "retired-protected-execution",
        { agent: { executionMode: "dedicated" } },
      );
      const { id: namespaceId } = fixture.namespace;
      const id = await insertRetiredRevision(fixture.observerPool, ordinary.id);
      const idempotencyKey = `agent_revision:${id}:reconcile`;
      await fixture.state.transactWithQueue(async (unit, queue) => {
        await unit.namespaces.lockNamespace(namespaceId);
        await unit.agents.lockAgent(namespaceId, owner.id);
        // Replay already queued work by identity. The worker must reject it
        // even though it can no longer load the old snapshot for execution.
        await queue.enqueue({
          idempotencyKey,
          namespaceId,
          agentId: owner.id,
          revisionId: id,
          actorId: fixture.actor.id,
          availableAt: new Date(0),
        });
      });

      let validated = 0;
      const prepared: string[] = [];
      await fixture.start({
        ...fixture.compute,
        requiresStoppedPredecessors: () => true,
        validateExecutionAdmission(revision) {
          assert.equal(revision.credentialDeployment, undefined);
          validated++;
        },
        async prepareRevision(revision, context) {
          prepared.push(revision.id);
          return fixture.compute.prepareRevision(revision, context);
        },
      });
      await fixture.work(ordinary, "succeeded");
      const result = await settledRevision(fixture, { id, idempotencyKey });
      assert.equal(result.state, "failed_permanent");
      assert.equal(result.reasonCode, "EXECUTION_ADMISSION_UNAVAILABLE");
      const status = await fixture.deploymentStatus(owner, { id });
      assert.equal(status.status, "failed");
      assert.equal(status.error?.code, result.reasonCode);
      assert.ok(validated > 0);
      assert.deepEqual(prepared, [ordinary.id]);
      assert.equal((await fixture.currentAgent(owner))?.activeRevisionId, ordinary.id);

      // An exclusive successor must stop the real predecessor without loading
      // the retired version as another runtime to stop.
      const successor = await fixture.revision(owner, 3);
      await fixture.work(successor, "succeeded");
      assert.deepEqual(prepared, [ordinary.id, successor.id]);
      assert.equal((await fixture.currentAgent(owner))?.activeRevisionId, successor.id);
    },
  );
  test(
    "ordinary exclusive replacement still transfers Repository retirement during predecessor maintenance",
    requiresPostgres,
    async (context) => {
      const repository = repositoryBoundary();
      const fixture = await setup(context, { repoDriver: repository.driver });
      const owner = await fixture.agent("ordinary-repository-replacement");
      const previous = await fixture.revision(owner, 1, {
        repositoryCredentials: repository.snapshot,
      });
      const compute: ComputeDriver = {
        ...fixture.compute,
        validateRepositoryCredentials(harness, sandboxId) {
          assert.equal(harness.mode, "embedded");
          assert.equal(sandboxId, undefined);
        },
        requiresStoppedPredecessors: () => true,
        maintenanceIntervalMs: 3_600_000,
      };
      await fixture.start(compute);
      await fixture.work(previous, "succeeded");
      await fixture.stop();

      const candidate = await fixture.revision(owner, 2);
      const later = await fixture.revision(owner, 3);
      await fixture.observerPool.query(
        "UPDATE occ.controller_work SET available_at = clock_timestamp() + interval '1 hour' WHERE idempotency_key = ANY($1::text[])",
        [[candidate.idempotencyKey, later.idempotencyKey]],
      );
      const key = (await fixture.advanceMaintenance(previous)).rows[0]?.idempotency_key;
      assert.ok(key);
      await fixture.start(compute);
      const result = await settledRevision(fixture, { id: previous.id, idempotencyKey: key });
      assert.equal(result.reasonCode, "REVISION_SUPERSEDED");
      const cleanup = await fixture.observerPool.query(
        "SELECT idempotency_key FROM occ.controller_work WHERE revision_id = $1 AND idempotency_key LIKE $2",
        [previous.id, `agent_revision:${previous.id}:repository_cleanup:retire:%`],
      );
      assert.equal(cleanup.rowCount, 1);
      const supersession = await waitForAuditRows(
        fixture.waitForAudit,
        "supersession audit record",
        async () => {
          const result = await fixture.observerPool.query(
            `SELECT details->>'activeRevisionId' AS successor FROM occ.audit_events
             WHERE resource_id = $1 AND action = 'openclaw.agents.lifecycle.supersede'`,
            [previous.id],
          );
          return result.rows.length > 0 ? result : undefined;
        },
      );
      assert.deepEqual(supersession.rows, [{ successor: candidate.id }]);
    },
  );

  revisionTest(
    "a held ordinary successor still allows active predecessor maintenance",
    async (fixture) => {
      const owner = await fixture.agent("held-successor");
      const previous = await fixture.revision(owner, 1);
      const effects: string[] = [];
      const compute: ComputeDriver = {
        ...fixture.compute,
        maintenanceIntervalMs: 3_600_000,
        async prepareRevision(revision, deploymentContext) {
          effects.push(`prepare:${revision.id}`);
          return fixture.compute.prepareRevision(revision, deploymentContext);
        },
        async stopRevision(revision) {
          effects.push(`stop:${revision.id}`);
          await fixture.compute.stopRevision(revision);
        },
        async retireRevision(revision) {
          effects.push(`retire:${revision.id}`);
          await fixture.compute.retireRevision(revision);
        },
      };
      await fixture.start(compute);
      await fixture.work(previous, "succeeded");
      await fixture.stop();

      const candidate = await fixture.revision(owner, 2);
      const queue = new PostgresWorkQueue(fixture.observerPool);
      const claim = await queue.claim();
      assert.equal(claim?.idempotencyKey, candidate.idempotencyKey);
      assert.ok(claim);
      // A failed model probe leaves the candidate runtime available for diagnosis.
      await queue.fail(claim, { code: "RUNTIME_MODEL_PROBE_FAILED" });

      const key = (await fixture.advanceMaintenance(previous)).rows[0]?.idempotency_key;
      assert.ok(key);
      await fixture.start(compute);
      const result = await settledRevision(fixture, { id: previous.id, idempotencyKey: key });
      assert.equal(result.reasonCode, "REVISION_ALREADY_ACTIVE");
      assert.equal((await fixture.currentAgent(owner))?.activeRevisionId, previous.id);
      assert.deepEqual(effects, [`prepare:${previous.id}`, `prepare:${previous.id}`]);

      const stop = await fixture.requestStop(owner);
      await fixture.work(stop, "succeeded");
      assert.equal((await fixture.currentAgent(owner))?.activeRevisionId, undefined);
      assert.ok(effects.includes(`stop:${previous.id}`));
    },
  );
  revisionTest(
    "one worker reconciles embedded OpenClaw and dedicated Codex but rejects unapproved pinned Harnesses",
    async (fixture) => {
      const embedded = await fixture.agent("embedded-openclaw");
      const dedicated = await fixture.agent("dedicated-codex", { executionMode: "dedicated" });
      const unsupported = await fixture.agent("unapproved-harness", { executionMode: "dedicated" });
      const mismatched = await fixture.agent("mismatched-placement");
      const embeddedRevision = await fixture.revision(embedded, 1);
      const dedicatedRevision = await fixture.revision(dedicated, 1);
      const unsupportedRevision = await fixture.revision(unsupported, 1, {
        harness: {
          id: "codex",
          version: "unapproved",
          mode: "dedicated",
        },
      });
      const mismatchedRevision = await fixture.revision(mismatched, 1, {
        harness: {
          ...fixture.productionHarness,
          mode: "embedded",
        },
      });

      await fixture.start(fixture.compute);
      await Promise.all([
        fixture.work(embeddedRevision, "succeeded"),
        fixture.work(dedicatedRevision, "succeeded"),
        fixture.work(unsupportedRevision, "failed_permanent"),
        fixture.work(mismatchedRevision, "failed_permanent"),
      ]);

      const active = await fixture.observerPool.query<{
        id: string;
        active_revision_id: string | null;
      }>(
        "SELECT id, active_revision_id FROM occ.agents WHERE namespace_id = $1 AND id = ANY($2::text[])",
        [fixture.namespace.id, [embedded.id, dedicated.id, unsupported.id, mismatched.id]],
      );
      const activeByAgent = new Map(
        active.rows.map(({ id, active_revision_id }) => [id, active_revision_id]),
      );
      assert.equal(activeByAgent.get(embedded.id), embeddedRevision.id);
      assert.equal(activeByAgent.get(dedicated.id), dedicatedRevision.id);
      assert.equal(activeByAgent.get(unsupported.id), null);
      assert.equal(activeByAgent.get(mismatched.id), null);
      // The deployment status provides recovery guidance for the rejected Harness (finding 828).
      assert.deepEqual((await fixture.deploymentStatus(unsupported, unsupportedRevision)).error, {
        code: "HARNESS_DESCRIPTOR_MISMATCH",
        message:
          "This revision's Harness or Harness version is no longer approved, for example after a controller upgrade. Deploy again to admit a revision with the approved version.",
      });
    },
  );

  revisionTest(
    "revision dispatch refuses a different selected Compute Driver with a fixed status message",
    async (fixture) => {
      const { owner, candidate } = await fixture.admitInitialRevision("changed-compute-owner");
      // Installation composition changed after admission: the revision stays pinned to the
      // Compute Driver it was admitted with, so dispatch refuses it before any Compute effect.
      const effects: ComputeEffect[] = [];
      await fixture.start({
        ...observeComputeEffects(fixture.compute, effects),
        id: "compute-replacement",
      });
      await fixture.work(candidate, "failed_permanent");
      await fixture.stop();
      assert.deepEqual(effects, []);
      const current = await fixture.currentAgent(owner);
      assert.ok(current, "the Agent is still stored");
      assert.equal(current.activeRevisionId, undefined);
      assert.deepEqual((await fixture.deploymentStatus(owner, candidate)).error, {
        code: "COMPUTE_DRIVER_MISMATCH",
        message:
          "The Installation no longer selects the Compute Driver this revision was admitted with. Deploy again to admit a revision for the selected driver.",
      });
    },
  );
}
