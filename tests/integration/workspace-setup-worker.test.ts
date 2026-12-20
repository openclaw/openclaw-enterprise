import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import pg from "pg";
import type { InstallationRuntimeDrivers } from "../../apps/controller/src/composition/installation-config.ts";
import { resolveApprovedHarness } from "../../apps/controller/src/composition/production-harness.ts";
import { createControllerWorker, type ControllerWorker } from "../../apps/controller/src/worker.ts";
import { createRevisionCredentialResolver } from "../../apps/controller/src/worker/revision-inputs.ts";
import {
  WORKSPACE_DEFAULTS_ID,
  type Agent,
  type AgentRevision,
  type ComputeDriver,
  type InitialWorkspaceFiles,
  type Installation,
  type Principal,
  type WorkspaceSetup,
} from "../../packages/contracts/src/index.ts";
import {
  OpenClawController,
  PostgresPlatformState,
  type ControllerWorkState,
} from "../../packages/occ/src/index.ts";
import {
  createDevelopmentComputeDriver,
  registerAndSelectDrivers,
} from "../helpers/development.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import { authorizedPrincipal } from "../helpers/development-iam-state.ts";
import { createBackendWorkerDrivers } from "../helpers/postgres-backend-runtime.mjs";
import { databaseUrl, requiresPostgres } from "../helpers/postgres-database.mjs";
import { ensureInstallation } from "../helpers/postgres-backend-state.ts";
import { waitFor } from "../helpers/wait-for.ts";

type WorkRow = {
  state: ControllerWorkState;
  attempt_count: number;
  reason_code: string | null;
};

// Real OCC admission, PostgreSQL persistence/queue, IAM, and production worker.
// Compute is the established deterministic fixture; native file application is
// proved by the runtime suites, not by these boundary observations.
async function setup(t: TestContext) {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 4 });
  const workerPool = new pg.Pool({ connectionString: databaseUrl, max: 4 });
  const state = new PostgresPlatformState(pool);
  let worker: ControllerWorker | undefined;
  t.after(async () => {
    if (worker === undefined) {
      await workerPool.end();
    } else {
      await worker.stop();
    }
    await pool.end();
  });
  const installation: Readonly<Installation> = await ensureInstallation(
    state,
    "workspace-setup-worker",
  );
  const actor: Principal | undefined = authorizedPrincipal(await state.loadNativeIAMState(), [
    ["create", "configuration"],
    ["create", "agent"],
    ["deploy", "agent"],
  ]);
  assert.ok(actor);
  const namespace = await state.transact((unit) =>
    unit.namespaces.createNamespace({
      id: `ns_${randomUUID()}`,
      name: `workspace-worker-${randomUUID()}`,
      status: "ready",
      createdAt: new Date().toISOString(),
    }),
  );
  const compute = createDevelopmentComputeDriver();
  const drivers: InstallationRuntimeDrivers = createBackendWorkerDrivers(compute, []);
  const controller = new OpenClawController(installation, { state });
  assert.ok(drivers.secretDriver);
  registerAndSelectDrivers(controller, [
    compute,
    drivers.configurationDriver,
    drivers.secretDriver,
    drivers.createIAMDriver(state),
  ]);
  const configuration = await controller.createConfiguration(actor.id, {
    namespaceId: namespace.id,
    kind: "agent",
    values: createHarnessConfiguration("codex", "gpt-5.6-sol"),
  });
  return {
    pool,
    state,
    namespace,
    compute,
    async agent(files: InitialWorkspaceFiles) {
      return controller.createAgent(actor.id, {
        namespaceId: namespace.id,
        name: `workspace-agent-${randomUUID()}`,
        configurationId: configuration.id,
        executionMode: "dedicated",
        harnessAuth: { method: "runtime" },
        initialWorkspaceFiles: files,
        workspaceDefaultsId: WORKSPACE_DEFAULTS_ID,
      });
    },
    async deploy(agent: Readonly<Agent>) {
      return controller.deployAgent(
        actor.id,
        { development: true, namespaceId: namespace.id, agentId: agent.id },
        resolveApprovedHarness,
      );
    },
    readSetup(agent: Readonly<Agent>) {
      return state.read((view) => view.workspaceSetups.find(namespace.id, agent.id));
    },
    async work(revision: Readonly<AgentRevision>, expected: ControllerWorkState = "succeeded") {
      return waitFor(`workspace revision ${revision.id} to become ${expected}`, async () => {
        const { rows } = await pool.query<WorkRow>(
          "SELECT state, attempt_count, reason_code FROM occ.controller_work WHERE revision_id = $1",
          [revision.id],
        );
        return rows[0]?.state === expected ? rows[0] : undefined;
      });
    },
    async activeRevision(agent: Readonly<Agent>) {
      return (await state.read((view) => view.agents.findAgent(namespace.id, agent.id)))
        ?.activeRevisionId;
    },
    start(computeDriver: ComputeDriver) {
      worker = createControllerWorker({
        pool: workerPool,
        mode: "production",
        drivers: { ...drivers, computeDriver },
        pollIntervalMs: 15,
        leaseDurationMs: 30_000,
        maxAttempts: 3,
      });
      return worker.start();
    },
  };
}

test(
  "worker retains exact-Agent workspace input through activation failure and purges it only after success",
  requiresPostgres,
  async (t) => {
    const fixture = await setup(t);
    const files = { "AGENTS.md": "# Private initial instructions\n", "USER.md": "" };
    const agent = await fixture.agent(files);
    const sibling = await fixture.agent({ "AGENTS.md": "# Sibling instructions\n" });
    const initial = await fixture.readSetup(agent);
    const siblingSetup = await fixture.readSetup(sibling);
    assert.ok(initial);
    assert.ok(siblingSetup);
    assert.deepEqual(initial.files, files);
    assert.equal(initial.completed, false);
    const first = await fixture.deploy(agent);
    const deliveries: { revisionId: string; setup: Readonly<WorkspaceSetup> }[] = [];
    let failed = false;
    let activations = 0;
    await fixture.start({
      ...fixture.compute,
      supportsWorkspaceSetup: true,
      activationOrder: "beforeCommit",
      async preflight() {},
      async prepareRevision(revision, context) {
        const workspaceSetup = context?.workspaceSetup;
        assert.ok(workspaceSetup);
        deliveries.push({
          revisionId: revision.id,
          setup: structuredClone(workspaceSetup),
        });
        assert.equal(workspaceSetup.namespaceId, fixture.namespace.id);
        assert.equal(workspaceSetup.agentId, agent.id);
        assert.equal(Object.hasOwn(revision, "workspaceSetup"), false);
        assert.equal(Object.hasOwn(revision, "initialWorkspaceFiles"), false);
        return fixture.compute.prepareRevision(revision);
      },
      async activateRevision(revision) {
        activations++;
        if (revision.id === first.id) {
          assert.deepEqual(await fixture.readSetup(agent), initial);
          assert.equal(await fixture.activeRevision(agent), undefined);
          if (!failed) {
            failed = true;
            throw new Error("Fixture activation is not ready");
          }
        }
      },
    });
    const firstWork = await fixture.work(first);
    assert.equal(firstWork.attempt_count, 2);
    assert.equal(activations, 2);
    assert.equal(await fixture.activeRevision(agent), first.id);
    const { files: removedFiles, ...identity } = initial;
    assert.deepEqual(removedFiles, files);
    const completed = { ...identity, completed: true };
    assert.deepEqual(await fixture.readSetup(agent), completed);
    assert.deepEqual(await fixture.readSetup(sibling), siblingSetup);
    assert.deepEqual(deliveries, [
      { revisionId: first.id, setup: initial },
      { revisionId: first.id, setup: initial },
    ]);

    const replacement = await fixture.deploy(agent);
    await fixture.work(replacement);
    assert.equal(await fixture.activeRevision(agent), replacement.id);
    assert.deepEqual(deliveries.at(-1), { revisionId: replacement.id, setup: completed });
    assert.deepEqual(await fixture.readSetup(agent), completed);
    assert.deepEqual(await fixture.readSetup(sibling), siblingSetup);
  },
);

test(
  "worker rejects unsupported workspace setup before Compute preparation and retains pending files",
  requiresPostgres,
  async (t) => {
    const fixture = await setup(t);
    const agent = await fixture.agent({ "SOUL.md": "# Pending setup\n" });
    const initial = await fixture.readSetup(agent);
    assert.ok(initial);
    const revision = await fixture.deploy(agent);
    let preparations = 0;
    await fixture.start({
      ...fixture.compute,
      async preflight() {},
      async prepareRevision(candidate) {
        preparations++;
        return fixture.compute.prepareRevision(candidate);
      },
    });
    const work = await fixture.work(revision, "failed_permanent");
    assert.equal(work.reason_code, "WORKSPACE_SETUP_UNSUPPORTED");
    assert.equal(preparations, 0);
    assert.equal(await fixture.activeRevision(agent), undefined);
    assert.deepEqual(await fixture.readSetup(agent), initial);
  },
);

test(
  "worker delivers a live-write verification setup to a dedicated Agent without initial files",
  requiresPostgres,
  async (t) => {
    const fixture = await setup(t);
    const agent = await fixture.agent({});
    assert.equal(await fixture.readSetup(agent), undefined);
    const recorded = await fixture.state.transact((unit) =>
      unit.workspaceLiveWrites.record(fixture.namespace.id, agent.id, "AGENTS.md"),
    );
    const revision = await fixture.deploy(agent);
    const deliveries: (Readonly<WorkspaceSetup> | undefined)[] = [];
    await fixture.start({
      ...fixture.compute,
      supportsWorkspaceSetup: true,
      activationOrder: "beforeCommit",
      async preflight() {},
      async prepareRevision(candidate, context) {
        deliveries.push(structuredClone(context?.workspaceSetup));
        return fixture.compute.prepareRevision(candidate);
      },
      async activateRevision() {},
    });
    await fixture.work(revision);
    const verification = deliveries[0];
    assert.ok(verification);
    assert.equal(verification.namespaceId, fixture.namespace.id);
    assert.equal(verification.agentId, agent.id);
    assert.equal(verification.id, recorded.id);
    assert.equal(verification.completed, false);
    assert.equal(verification.files, undefined);
    assert.deepEqual(verification.liveWrites, ["AGENTS.md"]);
    // No workspace setup record exists to complete, so every deployment redelivers the same
    // verification identity: its completion marker stays valid across revisions.
    const replacement = await fixture.deploy(agent);
    await fixture.work(replacement);
    assert.deepEqual(deliveries.at(-1), verification);
    assert.equal(await fixture.readSetup(agent), undefined);
  },
);

test(
  "live-write verification reaches new deployments but never the active revision's maintenance",
  requiresPostgres,
  async (t) => {
    const fixture = await setup(t);
    const agent = await fixture.agent({});
    const revision = await fixture.deploy(agent);
    const deliveries: (Readonly<WorkspaceSetup> | undefined)[] = [];
    await fixture.start({
      ...fixture.compute,
      supportsWorkspaceSetup: true,
      activationOrder: "beforeCommit",
      async preflight() {},
      async prepareRevision(candidate, context) {
        deliveries.push(structuredClone(context?.workspaceSetup));
        return fixture.compute.prepareRevision(candidate);
      },
      async activateRevision() {},
    });
    await fixture.work(revision);
    assert.equal(deliveries.length, 1);
    assert.equal(deliveries[0], undefined);

    // An ordinary save records a live write while the revision is already active.
    await fixture.state.transact((unit) =>
      unit.workspaceLiveWrites.record(fixture.namespace.id, agent.id, "AGENTS.md"),
    );

    // The resolver seam: a reconcile of the ACTIVE revision must not resolve a workspace
    // setup. The deployment above admitted the revision with no setup (deliveries[0]), so
    // the maintenance context keeps that exact launch-affecting shape and a running provider
    // workload still matches its desired-workload comparison on every repair pass.
    const resolver = createRevisionCredentialResolver({
      state: fixture.state,
      compute: { ...fixture.compute, supportsWorkspaceSetup: true },
      credentialDeliveryRef: undefined,
      currentTokenServiceInstanceId: () => undefined,
    });
    const maintenance = await resolver(revision, "reconcile");
    assert.ok("context" in maintenance);
    assert.equal(maintenance.context.workspaceSetup, undefined);
    const withdrawal = await resolver(revision, "withdraw");
    assert.ok("context" in withdrawal);
    assert.equal(withdrawal.context.workspaceSetup, undefined);

    // A NEW deployment after the recorded write carries the verification payload.
    const replacement = await fixture.deploy(agent);
    const candidate = await resolver(replacement, "reconcile");
    assert.ok("context" in candidate);
    assert.equal(candidate.context.workspaceSetup?.agentId, agent.id);
    assert.equal(candidate.context.workspaceSetup?.files, undefined);
    assert.deepEqual(candidate.context.workspaceSetup?.liveWrites, ["AGENTS.md"]);
    await fixture.work(replacement);
    const verification = deliveries.at(-1);
    assert.ok(verification);
    assert.deepEqual(verification.liveWrites, ["AGENTS.md"]);

    // Activation anchors the replacement's admitted shape in the same transaction as the
    // active pointer: both are observed together or the revision stays a candidate that
    // keeps synthesizing the delivery, so a commit failure cannot strand maintenance.
    const { anchored, activeRevisionId } = await fixture.state.read(async (view) => ({
      anchored: await view.workspaceLiveWrites.find(fixture.namespace.id, agent.id),
      activeRevisionId: (await view.agents.findAgent(fixture.namespace.id, agent.id))
        ?.activeRevisionId,
    }));
    assert.equal(anchored?.verifiedRevisionId, replacement.id);
    assert.equal(activeRevisionId, replacement.id);
    const replacementMaintenance = await resolver(replacement, "reconcile");
    assert.ok("context" in replacementMaintenance);
    assert.equal(replacementMaintenance.context.workspaceSetup?.liveWrites?.[0], "AGENTS.md");
    const predecessorMaintenance = await resolver(revision, "reconcile");
    assert.ok("context" in predecessorMaintenance);
    assert.equal(predecessorMaintenance.context.workspaceSetup, undefined);
  },
);
