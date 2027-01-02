/// <reference lib="es2024.promise" />
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import Type from "typebox";
import { Check } from "typebox/value";
import { ErrorResponse, Meta } from "../../packages/contracts/src/api/common.ts";
import {
  AgentProvisioningResponse,
  AgentProvisioningStatusResponse,
} from "../../packages/contracts/src/api/resources.ts";
import type { InstallationRuntimeDrivers } from "../../apps/controller/src/composition/installation-config.ts";
import { sandboxNamespaceLifecycleBinding } from "../../apps/controller/src/composition/namespace-lifecycle.ts";
import type { KubernetesComputeDriverOptions } from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import type { ComputeImportPreview } from "../../packages/contracts/src/index.ts";
import { revisionInitialState } from "../../apps/controller/src/worker/revision-inputs.ts";
import { NativeIAMDriver } from "../../packages/iam/src/index.ts";
import { InstalledDriver, PostgresWorkQueue } from "../../packages/occ/src/index.ts";
import { signInToControllerApp } from "../helpers/auth-session.ts";
import { assertApiError } from "../helpers/api-error.ts";
import { controllerIAMConfiguration } from "../helpers/default-users-iam.ts";
import { requiresPostgres } from "../helpers/postgres-database.mjs";
import { makeWorkDue } from "../helpers/postgres-worker-revision-queue.ts";
import { callbackGate, waitFor, within } from "../helpers/wait-for.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import {
  createFixture,
  createModelSource,
  importDestinationDigest,
  provisioningError,
  provisioningBody,
  readPendingEffect,
  refuseProvisioningWithoutGatewayRouting,
  required,
  storedProvisioningCounts,
  type WorkerEvent,
} from "./postgres-agent-provisioning-setup.ts";
import { openShellDelivery } from "./postgres-agent-provisioning-dependency-cases.ts";
import { createRuntimeComputeDriver } from "./postgres-agent-provisioning-transport-fixture.ts";
import { provisioningFixtureDrivers } from "./postgres-agent-provisioning-fixture.ts";
import { importStorage } from "./postgres-agent-provisioning-import-storage.ts";
import { buildSandboxInstallation } from "./sandbox-driver-installation-fixture.ts";
import { workspaceGatewayClient } from "./sandbox-workspace-gateway-fixture.ts";

interface ImportFixtureOptions {
  unsupported?: boolean;
  leaseDurationMs?: number;
  retentionSeconds?: number;
  previewSeconds?: number;
  gatewayClient?: ReturnType<typeof workspaceGatewayClient>;
  retryMemberNamespace?: string;
}

async function prepareImport(
  t: TestContext,
  {
    unsupported = false,
    leaseDurationMs = 30_000,
    retentionSeconds = 10,
    previewSeconds = retentionSeconds,
    gatewayClient,
    retryMemberNamespace,
  }: ImportFixtureOptions = {},
) {
  const backend = await importStorage(t);
  const openShell = await openShellDelivery(t, true, gatewayClient);
  const compute = createRuntimeComputeDriver(
    gatewayClient ? { ...openShell, authentication: backend.authentication } : openShell,
  );
  compute.selectInitialStateWorkspace = async () => ({ workspaceManifestDigest: "c".repeat(64) });
  compute.verifyInitialStateReceipts = async () => assert.fail("Unexpected Gateway handoff");
  const target: { id?: string; event?: WorkerEvent } = {};
  const fixture = await createFixture(t, {
    openShell,
    computeDriver: compute,
    ...(retryMemberNamespace && {
      iam: controllerIAMConfiguration({
        roles: [{ id: "provisioner", permissions: ["agent:create", "configuration:create"] }],
        defaultUserGroups: ["provisioners"],
        roleBindings: [
          {
            group: "provisioners",
            role: "provisioner",
            scope: { namespace: retryMemberNamespace },
          },
        ],
      }),
    }),
    leaseDurationMs,
    ...(unsupported ? {} : { configurationDriver: backend.driver }),
    stopWorkerAfter(e) {
      if (target.id && e.workId === target.id && e.event === "worker.completed") {
        target.event = e;
        return true;
      }
      return false;
    },
  });
  const { id: ns } = await fixture.bootstrapNamespace(retryMemberNamespace);
  backend.bind(ns);
  const sourceId = await createModelSource(fixture, ns, "openai");
  const actorId = await fixture.administratorPrincipalId();
  const installationId = required(
    await fixture.state.read((s) => s.installations.getInstallation()),
  ).id;
  const deadlines = required(
    (
      await fixture.pool.query<{ expires: Date; retained: Date }>(
        `SELECT at + $1::int * interval '1 second' AS expires,
                at + $2::int * interval '1 second' AS retained FROM (SELECT clock_timestamp() AS at) t`,
        [previewSeconds, retentionSeconds],
      )
    ).rows[0],
  );
  const preview = {
    installationId,
    namespaceId: ns,
    actorId,
    sourceId,
    destinationBindingDigest: await importDestinationDigest(fixture, ns, sourceId),
    previewId: "preview:" + randomUUID(),
    restoreId: randomUUID(),
    expiresAt: deadlines.expires.toISOString(),
    stagingRetainedUntil: deadlines.retained.toISOString(),
    name: "Import recovery",
    inventoryDigest: "d".repeat(64),
    compute: { id: compute.id, implementation: compute.implementation },
    configuration: { kind: "agent", values: createHarnessConfiguration("openclaw", "gpt-5") },
    imageDigest: "sha256:" + "b".repeat(64),
    archiveDigest: "a".repeat(64),
  };
  await fixture.state.transact((s) => s.provisioning.insertGatewayImportPreview(preview));
  const body = {
    kind: "gatewayImport",
    requestId: "req_" + randomUUID(),
    previewId: preview.previewId,
    inventoryDigest: preview.inventoryDigest,
    development: true,
    optionIds: ["omit:1"],
  };
  const provision = `/namespaces/${ns}/agents/provision`;
  return { backend, compute, openShell, target, fixture, ns, sourceId, preview, body, provision };
}

// One real worker pass per call. Expedite only the queue's retry backoff; never
// edit attempts, dispatch evidence, the staging deadline or the claim clock.
async function admitted(t: TestContext, options: ImportFixtureOptions = {}) {
  const { backend, compute, openShell, target, fixture, ns, sourceId, preview, body, provision } =
    await prepareImport(t, options);
  const start = await fixture.request("POST", provision, { body });
  if (options.unsupported) {
    if (start.status === 202) {
      const old = fixture.readResponse(AgentProvisioningResponse, start).data.provisioning;
      fixture.cancelQueuedWorkAtTeardown(old.workId, "Unqualified import admission must not run");
      assert.ok(await fixture.state.read((s) => s.provisioning.findByWorkId(old.workId)));
      assert.equal(
        await fixture.state.read((s) => s.provisioning.findGatewayImportPreview(preview)),
        undefined,
      );
    }
    assert.equal(
      start.status,
      503,
      "a Configuration Driver without recovery must not admit an import",
    );
    assertApiError(start, 503, "DEPENDENCY_UNAVAILABLE");
    assert.ok(await fixture.state.read((s) => s.provisioning.findGatewayImportPreview(preview)));
    assert.deepEqual(await storedProvisioningCounts(fixture.pool, ns), { jobs: 0, agents: 0 });
    return undefined;
  }
  assert.equal(start.status, 202);
  const { workId, url } = fixture.readResponse(AgentProvisioningResponse, start).data.provisioning;
  target.id = workId;
  fixture.cancelQueuedWorkAtTeardown(workId, "Import recovery case complete");
  const job = async () =>
    required(await fixture.state.read((s) => s.provisioning.findWithWork(workId)));
  const held = () => fixture.state.read((s) => s.provisioning.hasPendingNamespaceProvisioning(ns));
  const expire = () =>
    waitFor("the committed import deadline", async () => (await job()).gatewayRestoreExpired, {
      timeoutMs: 15_000,
      intervalMs: 100,
    });
  const pass = async (
    whileRunning?: (completed: () => WorkerEvent | undefined) => Promise<void>,
  ) => {
    assert.equal((await makeWorkDue(fixture.pool, { key: workId, state: "queued" })).rowCount, 1);
    delete target.event;
    try {
      await fixture.startWorker();
      await whileRunning?.(() => target.event);
      await waitFor("the exact worker completion", () => target.event);
    } finally {
      await fixture.stopWorker();
    }
    return job();
  };
  const retry = () => fixture.request("POST", url + "/retry");
  const status = async () =>
    (await fixture.requestChecked(AgentProvisioningStatusResponse, "GET", url)).data;
  const calls = (method: string) =>
    backend.requests.filter((r) => r.method === method && r.pathname.includes("/configmaps"));
  const finished = async () => {
    const j = await job();
    assert.equal(j.work?.state, "failed_permanent");
    assert.equal(j.work?.reasonCode, "PROVISIONING_REJECTED");
    assert.equal(j.record.progress.pendingEffect, undefined);
    assert.equal(j.record.progress.effectReceipt, undefined);
    assert.equal(j.record.progress.unrecordedConfigurationId, undefined);
    assert.equal(await held(), false);
    assert.equal(j.record.completedPhase, "admitted");
    assert.equal(j.record.configurationId, undefined);
    assert.equal(j.record.revisionId, undefined);
    assert.deepEqual(await storedProvisioningCounts(fixture.pool, ns), { jobs: 1, agents: 0 });
    assert.equal(
      (await fixture.pool.query("SELECT id FROM occ.configurations WHERE namespace_id=$1", [ns]))
        .rowCount,
      0,
    );
    assert.equal(compute.calls.length, 0);
    assert.equal((await retry()).status, 409);
  };
  return {
    backend,
    compute,
    openShell,
    fixture,
    ns,
    workId,
    job,
    expire,
    pass,
    retry,
    status,
    held,
    calls,
    finished,
    sourceId,
    body,
    url,
    provision,
  };
}
const options = { ...requiresPostgres, timeout: 60_000 };

async function replacementSandbox(t: TestContext) {
  const installation = buildSandboxInstallation();
  const id = "alternate-openshell-sandbox";
  installation.drivers.sandbox.id = id;
  required(installation.backend[0]).drivers.sandbox = id;
  return openShellDelivery(t, true, undefined, installation);
}

// These cases start at the verified-metadata handoff. They exercise authenticated
// routes and PostgreSQL, not archive processing or physical staging.
test(
  "a newly selected Sandbox cannot read or apply the reviewed Gateway preview",
  options,
  async (t) => {
    const reviewed = await prepareImport(t, { retentionSeconds: 120 });
    const openShell = await replacementSandbox(t);
    const alternateId = required(openShell.sandboxDriver).id;
    const compute = createRuntimeComputeDriver(openShell);
    const privateCall = t.mock.fn(async (): Promise<never> => {
      throw new Error("This peer has no staging");
    });
    const previewPeer: ComputeImportPreview = {
      read: privateCall,
      reserve: privateCall,
      stage: privateCall,
      discard: privateCall,
    };
    Object.assign(compute, { importPreview: previewPeer });
    compute.selectInitialStateWorkspace = privateCall;
    compute.verifyInitialStateReceipts = privateCall;

    // A second API opens the same database with another real Sandbox registration.
    // The actor, Compute registration and Source have not changed.
    const next = await createFixture(t, {
      openShell,
      computeDriver: compute,
      configurationDriver: reviewed.backend.driver,
    });
    const { ns, preview, body, provision } = reviewed;
    assert.equal(required(next.sandboxDriver).id, alternateId);
    assert.notEqual(required(reviewed.fixture.sandboxDriver).id, alternateId);
    const path = `/namespaces/${ns}/agents/import-preview/${preview.previewId}`;
    const get = await next.request("GET", path);
    assertApiError(get, 409, "RESOURCE_CONFLICT");
    assert.equal(
      privateCall.mock.callCount(),
      0,
      "changed Sandbox must not reach private evidence",
    );
    assert.equal(provisioningError(get).details?.[0]?.message, "changed");
    const apply = await next.request("POST", provision, { body });
    assertApiError(apply, 409, "RESOURCE_CONFLICT");
    assert.match(provisioningError(apply).message, /destination changed/i);
    assert.equal(privateCall.mock.callCount(), 0);
    assert.deepEqual(
      await next.state.read((s) => s.provisioning.findGatewayImportPreview(preview)),
      preview,
    );
    assert.deepEqual(await storedProvisioningCounts(next.pool, ns), { jobs: 0, agents: 0 });
  },
);

test(
  "the reviewed Sandbox spends its preview once after a cold destination refusal",
  options,
  async (t) => {
    const { fixture, compute, preview, body, provision, ns } = await prepareImport(t, {
      retentionSeconds: 120,
    });
    const choose = t.mock.fn(required(compute.selectInitialStateWorkspace).bind(compute));
    compute.selectInitialStateWorkspace = choose;
    const alternate = await replacementSandbox(t);
    const otherCompute = createRuntimeComputeDriver(alternate);
    assert.equal(otherCompute.id, compute.id);
    assert.equal(otherCompute.implementation, compute.implementation);
    assert.notEqual(required(alternate.sandboxDriver).id, required(fixture.sandboxDriver).id);
    const privateCall = t.mock.fn(async (): Promise<never> => {
      assert.fail("Changed destination entered private selection");
    });
    otherCompute.selectInitialStateWorkspace = privateCall;
    otherCompute.verifyInitialStateReceipts = privateCall;

    // Restart closes the API before opening its successor. Only the selected
    // Sandbox and its corresponding owner wiring change, never the stored preview.
    await fixture.restartApi(
      {},
      provisioningFixtureDrivers({
        computeDriver: otherCompute,
        configurationDriver: fixture.configurationDriver,
        secretDriver: fixture.secretDriver,
        openShell: alternate,
      }),
    );
    const apply = () => fixture.request("POST", provision, { body });
    const refused = await apply();
    assertApiError(refused, 409, "RESOURCE_CONFLICT");
    assert.match(provisioningError(refused).message, /destination changed/i);
    assert.equal(privateCall.mock.callCount(), 0);
    assert.deepEqual(
      await fixture.state.read((s) => s.provisioning.findGatewayImportPreview(preview)),
      preview,
    );
    assert.deepEqual(await storedProvisioningCounts(fixture.pool, ns), { jobs: 0, agents: 0 });

    // Reopen with the original Installation. The same signed-in actor and exact
    // request can use the previously refused preview without recapturing it.
    await fixture.restartApi();
    assert.equal(await fixture.administratorPrincipalId(), preview.actorId);
    const admitted = await apply();
    assert.equal(admitted.status, 202);
    const handle = fixture.readResponse(AgentProvisioningResponse, admitted).data.provisioning;
    fixture.cancelQueuedWorkAtTeardown(handle.workId, "Cold destination case complete");
    const record = () =>
      fixture.state.read((s) => s.provisioning.findByRequest(ns, preview.actorId, body.requestId));
    const saved = required(await record());
    assert.equal(saved.workId, handle.workId);
    assert.partialDeepStrictEqual(saved.plan.gatewayRestore, {
      previewId: preview.previewId,
      restoreId: preview.restoreId,
    });
    assert.equal(choose.mock.callCount(), 1);
    const spentAt = async () => {
      const result = await fixture.pool.query<{ consumed_at: string | null }>(
        `SELECT consumed_at::text FROM occ.gateway_import_previews
          WHERE installation_id=$1 AND namespace_id=$2 AND actor_id=$3 AND preview_id=$4`,
        [preview.installationId, ns, preview.actorId, preview.previewId],
      );
      assert.equal(result.rowCount, 1);
      return required(result.rows[0]?.consumed_at);
    };
    const consumed = await spentAt();

    const replay = await apply();
    assert.equal(replay.status, 202);
    assert.deepEqual(
      fixture.readResponse(AgentProvisioningResponse, replay).data.provisioning,
      handle,
    );
    const second = await fixture.request("POST", provision, {
      body: { ...body, requestId: "req_" + randomUUID() },
    });
    assertApiError(second, 409, "RESOURCE_CONFLICT");
    assert.match(provisioningError(second).message, /preview is unavailable/i);
    assert.deepEqual(await record(), saved);
    assert.equal(await spentAt(), consumed);
    assert.equal(choose.mock.callCount(), 1, "replay and a spent preview must not select again");
    assert.deepEqual(await storedProvisioningCounts(fixture.pool, ns), { jobs: 1, agents: 0 });
  },
);

async function coldImportOwner(
  t: TestContext,
  f: Pick<Awaited<ReturnType<typeof prepareImport>>, "fixture" | "compute">,
) {
  const installation = buildSandboxInstallation();
  required(installation.backend[0]).configuration.port += 1;
  const other = await openShellDelivery(t, true, undefined, installation);
  const owner = required(other.sandboxRegistration);
  const before = required(f.fixture.sandboxRegistration).ref;
  assert.equal(owner.ref.id, before.id);
  assert.equal(owner.ref.implementation, before.implementation);
  assert.notEqual(owner.ref.configurationId, before.configurationId);
  const compute = createRuntimeComputeDriver(other);
  assert.equal(compute.id, f.compute.id);
  assert.equal(compute.implementation, f.compute.implementation);
  const select = t.mock.fn(required(f.compute.selectInitialStateWorkspace));
  compute.selectInitialStateWorkspace = select;
  compute.verifyInitialStateReceipts = required(f.compute.verifyInitialStateReceipts);
  return {
    owner,
    compute,
    select,
    drivers: provisioningFixtureDrivers({
      openShell: other,
      computeDriver: compute,
      configurationDriver: f.fixture.configurationDriver,
      secretDriver: f.fixture.secretDriver,
    }),
  };
}

test(
  "a queued Gateway import retains its work handle but refuses forward work on a changed Sandbox registration",
  options,
  async (t) => {
    const f = required(await admitted(t, { retentionSeconds: 120 }));
    const expected = await importDestinationDigest(f.fixture, f.ns, f.sourceId);
    assert.equal(
      await f.fixture.state.read((v) =>
        v.provisioning.findConsumedGatewayImportDigest(f.ns, f.workId, f.sourceId),
      ),
      expected,
    );
    const other = await coldImportOwner(t, f);
    await f.fixture.restartApi({}, other.drivers);
    const replay = await f.fixture.requestChecked(AgentProvisioningResponse, "POST", f.provision, {
      body: f.body,
    });
    assert.equal(replay.status, 202);
    assert.equal(replay.data.provisioning.workId, f.workId);
    const before = await f.job();
    const retry = await f.retry();
    assertApiError(retry, 409, "RESOURCE_CONFLICT");
    assert.match(provisioningError(retry).message, /reviewed Gateway import destination changed/u);
    assert.deepEqual(await f.job(), before);
    const writes = f.calls("POST").length;
    try {
      await f.fixture.startWorker({ runtimeDrivers: other.drivers });
      await waitFor(
        "queued import refusal",
        async () => (await f.job()).work?.state === "failed_permanent" || undefined,
      );
    } finally {
      await f.fixture.stopWorker();
    }
    const failed = await f.job();
    assert.equal(failed.work?.reasonCode, "PROVISIONING_REJECTED");
    assert.equal(failed.record.completedPhase, "admitted");
    assert.equal(failed.record.progress.pendingEffect, undefined);
    assert.equal(f.calls("POST").length, writes);
    assert.deepEqual(other.compute.calls, []);
    assert.equal(other.select.mock.callCount(), 0);
    assert.deepEqual(await storedProvisioningCounts(f.fixture.pool, f.ns), { jobs: 1, agents: 0 });
  },
);

test(
  "first Gateway deployment checks the consumed preview again after provisioning hands off",
  options,
  async (t) => {
    const f = await prepareImport(t, { retentionSeconds: 120 });
    const accepted = await f.fixture.requestChecked(
      AgentProvisioningResponse,
      "POST",
      f.provision,
      { body: f.body },
    );
    assert.equal(accepted.status, 202);
    const { workId } = accepted.data.provisioning;
    f.fixture.cancelQueuedWorkAtTeardown(workId, "Gateway destination binding case complete");
    const record = async () =>
      required(await f.fixture.state.read((v) => v.provisioning.findByWorkId(workId)));
    await f.fixture.startWorker({ stopAtHandoff: workId });
    try {
      await waitFor("first revision committed", async () => (await record()).revisionId);
    } finally {
      await f.fixture.stopWorker();
    }
    const job = await record();
    const agentId = required(job.agentId);
    const revisionId = required(job.revisionId);
    f.fixture.cancelProvisioningAtTeardown(f.ns, agentId);
    const reconcile = () =>
      f.fixture.state.read((v) =>
        v.operations.findWork("agent_revision:" + revisionId + ":reconcile"),
      );
    assert.equal((await reconcile())?.state, "queued");
    const other = await coldImportOwner(t, f);
    const readRestore = (owner: typeof other.owner) =>
      f.fixture.state.read(async (v) => {
        const revision = required(await v.revisions.findRevision(f.ns, agentId, revisionId));
        return revisionInitialState(v, f.compute, revision, () => owner);
      });
    const original = await readRestore(required(f.fixture.sandboxRegistration));
    assert.ok("initialState" in original);
    assert.deepEqual(original.initialState, {
      namespaceId: f.ns,
      agentId,
      restoreId: f.preview.restoreId,
      archiveDigest: f.preview.archiveDigest,
      imageDigest: f.preview.imageDigest,
      workspaceManifestDigest: "c".repeat(64),
    });
    assert.deepEqual(await readRestore(other.owner), {
      result: { outcome: "permanent", code: "GATEWAY_RESTORE_HELD" },
    });
    const source = required(
      await f.fixture.state.read((v) => v.credentialSources.findCredentialSource(f.ns, f.sourceId)),
    );
    assert.equal(source.type, "static");
    const update = async (config: typeof source.config) =>
      required(
        await f.fixture.state.transact((v) =>
          v.credentialSources.updateCredentialSourceConfig(f.ns, f.sourceId, config),
        ),
      );
    try {
      const updated = await update({ ...source.config, owner_revision: "2" });
      assert.equal(updated.id, source.id);
      const activate = t.mock.fn(required(f.compute.activateRevision).bind(f.compute));
      const verify = t.mock.fn(required(f.compute.verifyInitialStateReceipts).bind(f.compute));
      f.compute.activateRevision = activate;
      f.compute.verifyInitialStateReceipts = verify;
      await f.fixture.startWorker();
      await waitFor(
        "first revision refused before Compute prepare",
        async () => (await reconcile())?.state === "failed_permanent" || undefined,
      );
      assert.equal((await reconcile())?.reasonCode, "GATEWAY_RESTORE_HELD");
      const settled = await waitFor(
        "provisioning to settle its refused first revision",
        async () => {
          const pair = required(
            await f.fixture.state.read((v) => v.provisioning.findWithWork(workId)),
          );
          return pair.work?.state === "failed_permanent" ? pair : undefined;
        },
      );
      assert.equal(settled.work?.reasonCode, "GATEWAY_RESTORE_HELD");
      assert.partialDeepStrictEqual(settled.record, {
        workId,
        status: "failed",
        completedPhase: "handoff",
        agentId,
        revisionId,
      });
      assert.equal(
        f.compute.calls.some(
          (c) => c.operation === "prepareRevision" && c.revisionId === revisionId,
        ),
        false,
      );
      assert.equal(activate.mock.callCount(), 0);
      assert.equal(verify.mock.callCount(), 0);
    } finally {
      await f.fixture.stopWorker();
      await update(source.config);
    }
    const replay = await f.fixture.requestChecked(AgentProvisioningResponse, "POST", f.provision, {
      body: f.body,
    });
    assert.equal(replay.data.provisioning.workId, workId);
  },
);

test(
  "refused Gateway selection rechecks the Source purpose changed during review",
  options,
  async (t) => {
    const { fixture, compute, ns, sourceId, preview, body, provision } = await prepareImport(t, {
      retentionSeconds: 120,
    });
    const selects = callbackGate("the reviewed preview to enter selection");
    const release = Promise.withResolvers<void>();
    const refusalOnly = t.mock.fn(async (): Promise<never> => {
      selects.resolve();
      await release.promise;
      throw new Error("This peer has no staging");
    });
    compute.selectInitialStateWorkspace = refusalOnly;
    const path = `/namespaces/${ns}/credential-sources/${sourceId}`;
    const pending = fixture.request("POST", provision, { body });
    try {
      await selects.reached();
      // The owner changes the purpose through the API. The same ready static Source
      // is still present; this is not expiry, deletion or loss of the actor's grant.
      const updated = await fixture.request("PATCH", path, {
        body: { config: { provider_preset: "codex-pat" } },
      });
      assert.equal(updated.status, 200, JSON.stringify(updated.body));
    } finally {
      release.resolve();
      await pending;
    }
    const assertChangedSource = (result: Awaited<typeof pending>) => {
      assertApiError(result, 409, "RESOURCE_CONFLICT");
      assert.match(
        provisioningError(result).message,
        /ready static Source with the OpenAI provider preset/,
      );
    };
    assertChangedSource(await pending);
    // An Apply after the change must stop before entering private selection.
    assertChangedSource(await fixture.request("POST", provision, { body }));
    assert.equal(refusalOnly.mock.callCount(), 1);
    assert.deepEqual(
      await fixture.state.read((s) => s.provisioning.findGatewayImportPreview(preview)),
      preview,
    );
    assert.deepEqual(await storedProvisioningCounts(fixture.pool, ns), { jobs: 0, agents: 0 });
  },
);

test(
  "Gateway Apply spends the preview only if Source metadata still matches after selection",
  options,
  async (t) => {
    const { fixture, compute, ns, sourceId, preview, body, provision } = await prepareImport(t, {
      retentionSeconds: 120,
    });
    const select = required(compute.selectInitialStateWorkspace).bind(compute);
    const entered = callbackGate("selection of the reviewed destination");
    const release = Promise.withResolvers<void>();
    let selections = 0;
    compute.selectInitialStateWorkspace = async (...args) => {
      selections++;
      entered.resolve();
      await release.promise;
      return select(...args);
    };
    const current = required(
      await fixture.state.read((s) => s.credentialSources.findCredentialSource(ns, sourceId)),
    );
    assert.ok(current.type === "static");
    assert.equal(current.config.provider_preset, "openai");

    // Exercise the Source repository's opaque, nonsecret configuration contract.
    // This is an owner metadata write, not an HTTP lifecycle setting for the native TokenService.
    const setMetadata = async (config: Readonly<Record<string, string>>) => {
      const saved = required(
        await fixture.state.transact((s) =>
          s.credentialSources.updateCredentialSourceConfig(ns, sourceId, config),
        ),
      );
      assert.ok(saved.type === "static");
      assert.equal(saved.state, "ready");
      assert.deepEqual(saved.config, config);
    };
    const apply = async () => {
      const response = await fixture.request("POST", provision, { body });
      if (response.status === 202) {
        const accepted = fixture.readResponse(AgentProvisioningResponse, response);
        fixture.cancelQueuedWorkAtTeardown(
          accepted.data.provisioning.workId,
          "Binding case complete",
        );
      }
      return response;
    };
    const pending = apply();
    try {
      await entered.reached();
      await setMetadata({ ...current.config, owner_revision: "2" });
    } finally {
      release.resolve();
      await pending;
    }
    const refused = (response: Awaited<typeof pending>) => {
      assertApiError(response, 409, "RESOURCE_CONFLICT");
      assert.match(provisioningError(response).message, /destination changed/i);
    };
    const first = await pending;
    if (first.status === 202) {
      // A pre-fix acceptance counts only if PostgreSQL actually spent the preview and queued its job.
      const work = fixture.readResponse(AgentProvisioningResponse, first).data.provisioning;
      assert.ok(await fixture.state.read((s) => s.provisioning.findByWorkId(work.workId)));
      assert.equal(
        await fixture.state.read((s) => s.provisioning.findGatewayImportPreview(preview)),
        undefined,
      );
      assert.deepEqual(await storedProvisioningCounts(fixture.pool, ns), { jobs: 1, agents: 0 });
    }
    assert.equal(first.status, 409, "a changed Source binding must not be consumed");
    refused(first);
    refused(await apply());
    assert.equal(selections, 1, "the second Apply must not enter private selection");
    assert.deepEqual(
      await fixture.state.read((s) => s.provisioning.findGatewayImportPreview(preview)),
      preview,
    );
    assert.deepEqual(await storedProvisioningCounts(fixture.pool, ns), { jobs: 0, agents: 0 });

    // The same actor, Source, Sandbox, request and choices still work when the reviewed
    // metadata matches exactly. Only this admission may queue work or consume the row.
    await setMetadata(current.config);
    const accepted = await apply();
    assert.equal(accepted.status, 202, JSON.stringify(accepted.body));
    assert.equal(
      await fixture.state.read((s) => s.provisioning.findGatewayImportPreview(preview)),
      undefined,
    );
    assert.deepEqual(await storedProvisioningCounts(fixture.pool, ns), { jobs: 1, agents: 0 });
    assert.equal(selections, 2);
  },
);

test(
  "Gateway import refuses an unsupported Configuration recovery owner before consuming its preview",
  options,
  async (t) => {
    await admitted(t, { unsupported: true });
  },
);

test(
  "a refused Gateway import selection leaves the preview available for corrected choices",
  options,
  async (t) => {
    const { fixture, compute, preview, ns, body, provision } = await prepareImport(t, {
      retentionSeconds: 60,
    });
    // The peer owns the option inventory. Exercise OCC's real HTTP validation,
    // conflict response and transaction, not a claim about shipped Compute staging.
    const select = required(compute.selectInitialStateWorkspace).bind(compute);
    let selections = 0;
    compute.selectInitialStateWorkspace = async (pins, ids) => {
      selections++;
      if (ids.length !== 1 || ids[0] !== "omit:1") {
        throw new Error("Protected staging item: workspace/private.md");
      }
      return select(pins, ids);
    };
    const send = (optionIds: string[]) =>
      fixture.request("POST", provision, { body: { ...body, optionIds } });
    const mismatched = await fixture.request("POST", provision, {
      body: { ...body, inventoryDigest: "f".repeat(64) },
    });
    assertApiError(mismatched, 409, "RESOURCE_CONFLICT");
    assert.equal(
      provisioningError(mismatched).message,
      "No current confirmed Gateway import matches this request.",
    );

    const malformed = await send(["omit/2"]);
    assertApiError(malformed, 400, "INVALID_REQUEST");
    assert.ok(provisioningError(malformed).details?.some(({ path }) => path === "/optionIds/0"));
    assert.equal(selections, 0);

    const absent = await send(["omit:2"]);
    assertApiError(absent, 409, "RESOURCE_CONFLICT");
    const error = provisioningError(absent);
    assert.equal(error.details, undefined);
    assert.equal(selections, 1);
    assert.deepEqual(await storedProvisioningCounts(fixture.pool, ns), { jobs: 0, agents: 0 });
    assert.ok(await fixture.state.read((s) => s.provisioning.findGatewayImportPreview(preview)));

    // Same preview and request ID, current choices. Only this successful Apply spends the preview.
    const accepted = await send(body.optionIds);
    assert.equal(accepted.status, 202);
    const handle = fixture.readResponse(AgentProvisioningResponse, accepted).data.provisioning;
    fixture.cancelQueuedWorkAtTeardown(handle.workId, "Selection case complete");
    assert.equal(
      await fixture.state.read((s) => s.provisioning.findGatewayImportPreview(preview)),
      undefined,
    );
    const replay = await send(body.optionIds);
    assert.equal(replay.status, 202);
    assert.deepEqual(
      fixture.readResponse(AgentProvisioningResponse, replay).data.provisioning,
      handle,
    );
    const changed = await send(["omit:2"]);
    assertApiError(changed, 409, "RESOURCE_CONFLICT");
    assert.equal(
      provisioningError(changed).message,
      "The Agent provisioning request ID has a different plan.",
    );
    assert.equal(selections, 2);
    assert.deepEqual(await storedProvisioningCounts(fixture.pool, ns), { jobs: 1, agents: 0 });
    assert.equal(
      error.message,
      "Compute refused this Gateway import selection. Reopen the current preview and submit the choices it offers.",
      "selection refusal must tell the operator how to submit current choices without exposing staging",
    );
  },
);

// Observe the unspent row independently of the OCC lookup. A missing row, timeout or
// early refusal cannot stand in for the database deadline or for reaching the named phase.
async function expiredApply(
  t: TestContext,
  phase: "initial lookup" | "selection refusal" | "atomic consume",
) {
  const refusedInFlight = phase === "selection refusal";
  const { fixture, compute, backend, preview, ns, body, provision } = await prepareImport(t, {
    previewSeconds: refusedInFlight ? 4 : phase === "initial lookup" ? 1 : 8,
    retentionSeconds: refusedInFlight ? 8 : 90,
  });
  const reached = callbackGate(phase);
  const release = Promise.withResolvers<void>();
  let selections = 0;
  const select = required(compute.selectInitialStateWorkspace).bind(compute);
  compute.selectInitialStateWorkspace = async (...args) => {
    selections++;
    if (refusedInFlight) {
      reached.resolve();
      await release.promise;
      throw new Error("Protected staging item: workspace/private.md");
    }
    return select(...args);
  };
  if (phase === "atomic consume") {
    // Block the real preflight after Compute returned a valid manifest, not inside selection.
    const validate = backend.driver.validate.bind(backend.driver);
    backend.driver.validate = async (configuration) => {
      await validate(configuration);
      reached.resolve();
      await release.promise;
    };
  }
  const send = async () => {
    const response = await fixture.request("POST", provision, { body });
    if (response.status === 202) {
      const accepted = fixture.readResponse(AgentProvisioningResponse, response);
      fixture.cancelQueuedWorkAtTeardown(
        accepted.data.provisioning.workId,
        "Unexpected admission after expiry",
      );
    }
    return response;
  };
  const pending = phase === "initial lookup" ? undefined : send();
  try {
    if (pending) {
      await reached.reached();
    }
    await waitFor(
      "the unspent preview to reach its first database deadline",
      async () => {
        const { rows } = await fixture.pool.query<{
          unspent: boolean;
          preview_live: boolean;
          staging_live: boolean;
        }>(
          `SELECT consumed_at IS NULL AS unspent, expires_at > clock_timestamp() AS preview_live,
                  staging_retained_until > clock_timestamp() AS staging_live
           FROM occ.gateway_import_previews
           WHERE installation_id=$1 AND namespace_id=$2 AND actor_id=$3 AND preview_id=$4`,
          [preview.installationId, ns, preview.actorId, preview.previewId],
        );
        const row = required(rows[0], "the exact preview row must still exist");
        assert.equal(row.unspent, true);
        // The producer never retains staging for less time than the preview is valid.
        // On refusal, release only after staging itself has expired. For the other
        // phases, isolate preview expiry while the same staging is still retained.
        if (refusedInFlight) {
          assert.ok(row.staging_live || !row.preview_live);
          return (!row.preview_live && !row.staging_live) || undefined;
        }
        assert.equal(row.staging_live, true, "staging must still be retained");
        return !row.preview_live || undefined;
      },
      { timeoutMs: 15_000, intervalMs: 100 },
    );
  } finally {
    release.resolve();
    await pending;
  }
  const response = await (pending ?? send());
  assertApiError(response, 409, "RESOURCE_CONFLICT");
  assert.equal(selections, phase === "initial lookup" ? 0 : 1);
  assert.deepEqual(await storedProvisioningCounts(fixture.pool, ns), { jobs: 0, agents: 0 });
  const error = provisioningError(response);
  assert.equal(error.details, undefined);
  assert.equal(
    error.message,
    "The confirmed Gateway import preview is unavailable. Obtain a new preview and submit it with a new request ID.",
    phase + " must direct the operator to a new preview and request ID",
  );
}

test(
  "Apply requires a new preview when the confirmation expired before lookup",
  options,
  async (t) => {
    await expiredApply(t, "initial lookup");
  },
);

test(
  "Apply requires a new preview when staging expires during a refused selection",
  options,
  async (t) => {
    await expiredApply(t, "selection refusal");
  },
);

test(
  "Apply requires a new preview when confirmation expires after successful selection",
  options,
  async (t) => {
    await expiredApply(t, "atomic consume");
  },
);

test(
  "a refused in-flight selection replays the exact import committed by another Apply",
  options,
  async (t) => {
    const { fixture, compute, ns, body, provision } = await prepareImport(t, {
      retentionSeconds: 60,
    });
    const reached = callbackGate("the first exact Apply to enter selection");
    const release = Promise.withResolvers<void>();
    let selections = 0;
    const select = required(compute.selectInitialStateWorkspace).bind(compute);
    compute.selectInitialStateWorkspace = async (...args) => {
      if (++selections === 1) {
        reached.resolve();
        await release.promise;
        throw new Error("Protected staging is gone");
      }
      return select(...args);
    };
    const send = () => fixture.request("POST", provision, { body });
    const pending = send();
    let accepted;
    try {
      await reached.reached();
      const response = await within(
        send(),
        "a competing Apply must not wait on protected selection",
      );
      assert.equal(response.status, 202);
      accepted = fixture.readResponse(AgentProvisioningResponse, response).data.provisioning;
      fixture.cancelQueuedWorkAtTeardown(accepted.workId, "Concurrent Apply case complete");
    } finally {
      release.resolve();
      await pending;
    }
    const replay = await pending;
    assert.equal(replay.status, 202, "committed exact work takes priority over spent staging");
    assert.deepEqual(
      fixture.readResponse(AgentProvisioningResponse, replay).data.provisioning,
      accepted,
    );
    assert.equal(selections, 2);
    assert.deepEqual(await storedProvisioningCounts(fixture.pool, ns), { jobs: 1, agents: 0 });
  },
);

test(
  "expired import releases only the original definitely unsent Configuration create",
  options,
  async (t) => {
    const f = required(await admitted(t));
    f.backend.faults.refuseLookup = true;
    const first = await f.pass();
    assert.equal(first.work?.state, "queued");
    assert.equal(first.work?.attemptCount, 1);
    assert.ok(f.backend.requests.some((r) => r.pathname === "/api/v1/namespaces"));
    assert.equal(f.calls("POST").length, 0);
    delete f.backend.faults.refuseLookup;
    await f.expire();
    const terminal = await f.pass();
    assert.equal(f.calls("POST").length, 0);
    assert.equal(f.calls("DELETE").length, 0);
    assert.equal(
      terminal.record.progress.pendingEffect,
      undefined,
      "the first definitively unsent create must not strand its Namespace",
    );
    await f.finished();
  },
);

test(
  "expired import recovers only the original delayed Configuration after exhaustion",
  options,
  async (t) => {
    const f = required(await admitted(t));
    let delayed: (() => void) | undefined;
    f.backend.faults.create = async (_map, land) => {
      delayed = land;
      return 503;
    };
    const first = await f.pass();
    assert.equal(first.work?.attemptCount, 1);
    const pending = readPendingEffect(first.record.progress.pendingEffect);
    assert.ok(pending.owner);
    assert.equal(first.record.progress.effectReceipt, undefined);
    await f.expire();
    for (const i of [2, 3]) {
      const j = await f.pass();
      assert.equal(j.work?.attemptCount, i);
      assert.equal(j.work?.state, i === 3 ? "failed_permanent" : "queued");
      assert.deepEqual(readPendingEffect(j.record.progress.pendingEffect), pending);
      assert.equal(j.record.progress.effectReceipt, undefined);
      assert.equal(await f.held(), true);
      assert.equal(f.calls("POST").length, 1);
      assert.equal(f.calls("DELETE").length, 0);
      assert.equal([...f.backend.maps.values()].filter((m) => m.data?.["openclaw.json"]).length, 0);
    }
    required(delayed)();
    assert.equal(f.backend.maps.size, 1);
    assert.equal(
      (await f.retry()).status,
      202,
      "the expired initiator must be able to recover a late write",
    );
    await f.pass();
    await f.finished();
    assert.equal(f.backend.maps.size, 0);
    assert.equal(f.calls("DELETE").length, 1);
    assert.equal(f.calls("POST").length, 1);
  },
);

async function retryMarked(t: TestContext) {
  const f = required(await admitted(t));
  f.backend.faults.create = async (_map, land) => {
    land();
    return 503;
  };
  await f.pass();
  assert.equal(f.backend.maps.size, 1);
  await f.expire();
  f.backend.faults.remove = async () => 503;
  const marked = await f.pass();
  assert.equal(f.calls("DELETE").length, 1);
  assert.equal(
    marked.work?.state,
    "queued",
    "a failed import compensation must leave a cleanup-only retry",
  );
  const receipt = marked.record.progress.effectReceipt;
  assert.ok(receipt);
  assert.ok(marked.record.progress.unrecordedConfigurationId);
  const terminal = await f.pass();
  assert.equal(terminal.work?.state, "failed_permanent");
  assert.deepEqual(terminal.record.progress.effectReceipt, receipt);
  assert.equal(await f.held(), true);
  await f.fixture.restartApi();
  assert.equal((await f.retry()).status, 202);

  const opaque = (receipt as { driverReceipt: string }).driverReceipt;
  assert.ok(typeof opaque === "string" && opaque.length > 0);
  assert.equal(
    JSON.stringify(await f.status()).includes(opaque),
    false,
    "status must not expose a Driver receipt",
  );
  return { f, receipt };
}

test(
  "expired import retries interrupted Configuration compensation with its original receipt",
  options,
  async (t) => {
    const { f } = await retryMarked(t);
    const map = required([...f.backend.maps.values()][0]);
    delete f.backend.faults.remove;
    await f.pass();
    await f.finished();
    assert.equal(f.backend.maps.size, 0);
    assert.equal(f.calls("POST").length, 1);
    assert.equal(f.calls("PUT").length, 1);
    assert.deepEqual(
      f.calls("DELETE").map((r) => (r.body as { preconditions: object }).preconditions),
      Array.from({ length: 3 }, () => ({
        uid: map.metadata?.uid,
        resourceVersion: map.metadata?.resourceVersion,
      })),
    );
  },
);

test(
  "expired import preserves a replacement and its original cleanup receipt",
  options,
  async (t) => {
    const { f, receipt } = await retryMarked(t);
    // A different ConfigMap now carries the same name and document. Never delete it,
    // or exchange the stored receipt for its current one.
    const [key, original] = required([...f.backend.maps.entries()][0]);
    const replacement = {
      ...original,
      metadata: { ...original.metadata, uid: randomUUID(), resourceVersion: "73" },
    };
    f.backend.maps.set(key, replacement);
    delete f.backend.faults.remove;
    const changed = await f.pass();
    assert.equal(f.backend.maps.get(key), replacement);
    assert.deepEqual(changed.record.progress.effectReceipt, receipt);
    assert.equal(f.calls("DELETE").length, 2);
    assert.equal(await f.held(), true);
    // The replacement is removed by its own owner. A confirmed absence *with the
    // original receipt* can now finish the interrupted delete.
    f.backend.maps.delete(key);
    await f.pass();
    await f.finished();
    assert.equal(f.calls("POST").length, 1);
    assert.equal(f.calls("DELETE").length, 2);
  },
);

test("expired import status explains recovery before any external write", options, async (t) => {
  const f = required(await admitted(t));
  await f.expire();
  await f.pass();
  await f.finished();
  const status = await f.status();
  const retry = await f.retry();
  assertApiError(retry, 409, "RESOURCE_CONFLICT");
  assert.equal(
    provisioningError(retry).message,
    "The Gateway import job deadline has passed. Obtain a new preview and submit it with a new request ID.",
  );
  assert.equal(f.calls("POST").length, 0);
  assert.equal(
    status.error?.message,
    provisioningError(retry).message,
    "status must explain expiry on the original work handle",
  );
});

// Publication is a distinct backend mutation: a reservation reply arriving late is
// not fresh authority to send the document. Inspect cannot turn that reservation
// into a receipt. No request or clock is fabricated by the worker.
test("expired import never publishes after a delayed backend reservation", options, async (t) => {
  const f = required(await admitted(t));
  const release = Promise.withResolvers<void>();
  let reserved = false;
  f.backend.faults.reserved = async () => {
    reserved = true;
    await release.promise;
  };
  // The blocked reservation owes no completion until PostgreSQL reports expiry
  // and the wire peer releases its reply. Start the normal completion wait then.
  await f.pass(async (completed) => {
    try {
      await waitFor("the backend reservation", () => {
        assert.equal(completed(), undefined, "the reservation was not reached");
        return reserved || undefined;
      });
      await f.expire();
    } finally {
      release.resolve();
    }
  });
  assert.equal(f.calls("POST").length, 1);
  await f.pass();
  assert.equal(f.calls("PUT").length, 0);
  const j = await f.job();
  assert.ok(readPendingEffect(j.record.progress.pendingEffect).owner);
  assert.equal(j.record.progress.effectReceipt, undefined);
  assert.equal(await f.held(), true);
  assert.equal([...f.backend.maps.values()].filter((m) => m.data?.["openclaw.json"]).length, 0);
  assert.equal(f.calls("DELETE").length, 0);
});

// Let the original dispatch budget pass on the database clock while heartbeat
// renewal keeps the same sender live. Return the actual successful POST reply:
// the sender can now attest it never issued a PUT. No database evidence is edited.
async function reservationInBackoff(t: TestContext, retryMemberNamespace?: string) {
  const f = required(
    await admitted(t, {
      leaseDurationMs: 3_000,
      retentionSeconds: 120,
      ...(retryMemberNamespace && { retryMemberNamespace }),
    }),
  );
  f.backend.faults.reserved = async () => {
    const { rows } = await f.fixture.pool.query<{ at: string }>(
      "SELECT lease_expires_at::text AS at FROM occ.controller_work WHERE idempotency_key=$1 AND state='claimed'",
      [f.workId],
    );
    const cutoff = required(rows[0]).at;
    await waitFor("a renewed live claim past its original send budget", async () => {
      const renewed = await f.fixture.pool.query(
        `SELECT 1 FROM occ.controller_work WHERE idempotency_key=$1 AND state='claimed'
           AND clock_timestamp() >= $2::timestamptz AND lease_expires_at > clock_timestamp()`,
        [f.workId, cutoff],
      );
      return renewed.rowCount === 1 || undefined;
    });
  };
  const first = await f.pass();
  assert.equal(f.calls("POST").length, 1);
  assert.equal(f.calls("PUT").length, 0);
  const pending = readPendingEffect(first.record.progress.pendingEffect);
  const receipt = (pending as { reservationReceipt?: unknown }).reservationReceipt;
  assert.equal(
    typeof receipt,
    "string",
    "the live sender must persist its confirmed reservation for cleanup",
  );
  assert.ok(typeof receipt === "string" && /^[!-~]{1,1024}$/.test(receipt));
  assert.equal(first.record.progress.effectReceipt, undefined, "the document was never published");
  assert.equal(first.record.progress.importCleanupOnly, true);
  assert.equal(await f.held(), true);
  assert.equal(first.work?.state, "queued");
  assert.equal(first.work?.attemptCount, 1);
  assert.equal(Object.hasOwn(pending, "cleanupRequested"), false);
  return { f, first, pending, receipt };
}

async function confirmedReservation(t: TestContext) {
  const { f, first, pending, receipt } = await reservationInBackoff(t);
  // Automatic claims cannot delete this reservation or start a fresh create.
  let held = first;
  for (let attempt = 2; attempt <= 3 && held.work?.state === "queued"; attempt++) {
    held = await f.pass();
    assert.deepEqual(readPendingEffect(held.record.progress.pendingEffect), pending);
    assert.equal(held.record.progress.effectReceipt, undefined);
  }
  assert.equal(held.work?.state, "failed_permanent");
  assert.equal(held.gatewayRestoreExpired, undefined, "staging expiry did not block publication");
  assert.equal(f.calls("DELETE").length, 0);
  assert.equal(f.calls("POST").length, 1);
  assert.equal(f.calls("PUT").length, 0);
  assert.equal(held.record.agentId, undefined);
  assert.equal(held.record.configurationId, undefined);
  await f.fixture.restartApi();
  assert.equal(JSON.stringify(await f.status()).includes(receipt), false);
  assert.equal((await f.retry()).status, 202);
  return { f, receipt };
}

test(
  "Gateway import cleanup retains its original Configuration receipt across Sandbox reconfiguration",
  options,
  async (t) => {
    const { f, receipt } = await reservationInBackoff(t);
    const map = required([...f.backend.maps.values()][0]);
    const other = await coldImportOwner(t, f);
    await f.fixture.restartApi({}, other.drivers);
    const replay = await f.fixture.requestChecked(AgentProvisioningResponse, "POST", f.provision, {
      body: f.body,
    });
    assert.equal(replay.status, 202);
    assert.equal(replay.data.provisioning.workId, f.workId);
    assert.equal(JSON.stringify(replay.data).includes(receipt), false);
    assert.equal((await f.retry()).status, 202);
    assert.equal(
      (await makeWorkDue(f.fixture.pool, { key: f.workId, state: "queued" })).rowCount,
      1,
    );
    try {
      await f.fixture.startWorker({ runtimeDrivers: other.drivers });
      await waitFor(
        "original Configuration reservation cleaned",
        async () => (await f.job()).work?.state === "failed_permanent" || undefined,
      );
    } finally {
      await f.fixture.stopWorker();
    }
    await f.finished();
    assert.equal(f.backend.maps.size, 0);
    const preconditions = {
      uid: map.metadata?.uid,
      resourceVersion: map.metadata?.resourceVersion,
    };
    assert.ok(preconditions.uid && preconditions.resourceVersion);
    assert.deepEqual(
      f.calls("DELETE").map((r) => (r.body as { preconditions: object }).preconditions),
      [preconditions],
    );
    assert.equal(f.calls("POST").length, 1);
    assert.equal(f.calls("PUT").length, 0);
    assert.equal(other.select.mock.callCount(), 0);
    assert.deepEqual(other.compute.calls, []);
  },
);

test(
  "authorized retry removes only the unchanged confirmed import reservation",
  options,
  async (t) => {
    const { f, receipt } = await confirmedReservation(t);
    const map = required([...f.backend.maps.values()][0]);
    assert.equal(map.data?.["openclaw.json"], undefined);
    f.backend.faults.remove = async () => 503;
    const interrupted = await f.pass();
    assert.ok(interrupted.record.progress.unrecordedConfigurationId);
    assert.partialDeepStrictEqual(interrupted.record.progress.pendingEffect, {
      reservationReceipt: receipt,
    });
    assert.equal(await f.held(), true);
    assert.equal(f.backend.maps.size, 1);
    delete f.backend.faults.remove;
    await f.pass();
    await f.finished();
    assert.equal(f.backend.maps.size, 0);
    const preconditions = {
      uid: map.metadata?.uid,
      resourceVersion: map.metadata?.resourceVersion,
    };
    assert.ok(preconditions.uid && preconditions.resourceVersion);
    assert.deepEqual(
      f.calls("DELETE").map((r) => (r.body as { preconditions: object }).preconditions),
      [preconditions, preconditions],
    );
    assert.equal(f.calls("POST").length, 1);
    assert.equal(f.calls("PUT").length, 0);
  },
);

test(
  "confirmed import reservation preserves edits and replacements but settles absence",
  options,
  async (t) => {
    const { f, receipt } = await confirmedReservation(t);
    const [key, original] = required([...f.backend.maps.entries()][0]);
    for (const change of [
      // The same object is still empty, but an intervening edit changed its version.
      { ...original, metadata: { ...original.metadata, resourceVersion: "71" } },
      // The replacement carries every original owner label and operation marker.
      { ...original, metadata: { ...original.metadata, uid: randomUUID(), resourceVersion: "72" } },
    ]) {
      f.backend.maps.set(key, change);
      const held = await f.pass();
      assert.equal(f.backend.maps.get(key), change);
      assert.partialDeepStrictEqual(held.record.progress.pendingEffect, {
        reservationReceipt: receipt,
      });
      assert.equal(held.record.progress.effectReceipt, undefined);
      assert.equal(f.calls("DELETE").length, 0);
      assert.equal(await f.held(), true);
    }
    f.backend.maps.delete(key);
    await f.pass();
    await f.finished();
    assert.equal(f.calls("DELETE").length, 0);
    assert.equal(f.calls("POST").length, 1);
    assert.equal(f.calls("PUT").length, 0);
  },
);

test(
  "only the initiator can authorize confirmed reservation cleanup during backoff",
  options,
  async (t) => {
    const { f, first, pending } = await reservationInBackoff(
      t,
      `agent-provisioning-${randomUUID().slice(0, 8)}`,
    );
    // The copied Role administers only the Installation. The account also joins
    // the Group that may create Agents and Configurations in this Namespace.
    const roles = await f.fixture.pool.query<{ role_id: string }>(
      `SELECT role_id FROM occ.iam_access_bindings WHERE identity_subject_id=$1
       AND namespace_id IS NULL AND resource_kind IS NULL`,
      [first.record.actorId],
    );
    assert.equal(roles.rows.length, 1);
    const credentials = { email: `retry-${randomUUID()}@example.test`, password: randomUUID() };
    const created = await f.fixture.request("POST", "/api/auth/accounts", {
      body: { ...credentials, roleId: required(roles.rows[0]).role_id },
    });
    assert.equal(created.status, 201);
    const { principalId } = f.fixture.readResponse(
      Type.Object({ data: Type.Object({ principalId: Type.String() }), meta: Meta }),
      created,
    ).data;
    assert.notEqual(principalId, first.record.actorId);
    const session = await signInToControllerApp(f.fixture.app, credentials);
    const iam = new NativeIAMDriver(f.fixture.state);
    for (const kind of ["agent", "configuration"] as const) {
      const decision = await iam.authorize({
        principalId,
        action: "create",
        resource: { kind, id: f.ns, namespaceId: f.ns },
      });
      assert.equal(decision.allowed, true, `the noninitiator must have ${kind}:create here`);
    }
    const denied = await f.fixture.request("POST", f.url + "/retry", { session });
    assertApiError(denied, 403, "FORBIDDEN");
    assert.equal(
      provisioningError(denied).message,
      "Only the initiating actor can retry provisioning.",
    );
    assert.deepEqual(await f.job(), first);

    const accepted = await f.retry();
    assert.equal(accepted.status, 202);
    assert.equal(
      f.fixture.readResponse(AgentProvisioningStatusResponse, accepted).data.workId,
      f.workId,
    );
    const pinned = await f.job();
    const authorized = readPendingEffect(pinned.record.progress.pendingEffect);
    assert.equal(
      "cleanupRequested" in authorized && authorized.cleanupRequested === true,
      true,
      "an accepted backoff retry must persist cleanup permission for the confirmed reservation",
    );
    assert.deepEqual(authorized, { ...pending, cleanupRequested: true });
    assert.equal(pinned.record.progress.importCleanupOnly, true);
    assert.equal(pinned.record.progress.effectReceipt, undefined);
    assert.deepEqual(pinned.work, first.work);
    await f.fixture.restartApi();
    assert.equal((await f.retry()).status, 202);
    assert.deepEqual(
      await f.job(),
      pinned,
      "a duplicate retry must leave the original grant and backoff intact",
    );

    const original = required([...f.backend.maps.values()][0]);
    await f.pass();
    await f.finished();
    assert.equal(f.backend.maps.size, 0);
    assert.deepEqual(
      f.calls("DELETE").map((r) => (r.body as { preconditions: object }).preconditions),
      [{ uid: original.metadata?.uid, resourceVersion: original.metadata?.resourceVersion }],
    );
    assert.equal(f.calls("POST").length, 1);
    assert.equal(f.calls("PUT").length, 0);
  },
);

test(
  "a racing worker claim refuses reservation cleanup permission and cancellation stays terminal",
  options,
  async (t) => {
    const { f, pending } = await reservationInBackoff(t);
    const holder = await f.fixture.pool.connect();
    let retry: ReturnType<typeof f.retry> | undefined;
    let claimed: Awaited<ReturnType<PostgresWorkQueue["claim"]>>;
    let committed = false;
    try {
      await holder.query("BEGIN");
      // Select this job ahead of unrelated queued maintenance without changing
      // any other job. The production queue still grants the claim itself.
      const due = await holder.query(
        `UPDATE occ.controller_work SET available_at = (
           SELECT min(available_at) - interval '1 second' FROM occ.controller_work
         ) WHERE idempotency_key=$1 AND state='queued'`,
        [f.workId],
      );
      assert.equal(due.rowCount, 1);
      claimed = required(await new PostgresWorkQueue(holder, { leaseDurationMs: 60_000 }).claim());
      assert.equal(claimed.idempotencyKey, f.workId);
      // The API still sees the committed backoff. Don't release the real claim
      // until another PostgreSQL connection is waiting for our transaction's lock.
      retry = f.retry();
      let answered = false;
      const noteAnswer = () => {
        answered = true;
      };
      void retry.then(noteAnswer, noteAnswer);
      await waitFor("retry to wait on the claimant", async () => {
        assert.equal(answered, false, "Retry returned before the racing claim committed");
        const waiting = await holder.query(
          "SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))",
        );
        return waiting.rowCount ? true : undefined;
      });
      await holder.query("COMMIT");
      committed = true;
      const refused = await retry;
      assertApiError(refused, 409, "RESOURCE_CONFLICT");
      assert.equal(
        provisioningError(refused).message,
        "A worker holds this provisioning claim. Retry cleanup after the attempt finishes.",
      );
      const live = await f.job();
      assert.equal(live.work?.state, "claimed");
      assert.equal(live.work.claimToken, claimed.claimToken);
      assert.deepEqual(live.work.leaseExpiresAt, claimed.leaseExpiresAt);
      assert.equal(live.work.attemptCount, claimed.attemptCount);
      assert.deepEqual(live.record.progress.pendingEffect, pending);
    } finally {
      try {
        if (committed && claimed) {
          const claim = claimed;
          await f.fixture.state.transact((unit) =>
            unit.provisioning.cancel(claim, {
              code: "PROVISIONING_CANCELLED",
              message: "Cancelled the claimed import before cleanup.",
            }),
          );
        } else {
          await holder.query("ROLLBACK");
        }
      } finally {
        holder.release();
        await retry;
      }
    }
    const cancelled = await f.job();
    assert.equal(cancelled.record.status, "cancelled");
    assert.equal(cancelled.work?.reasonCode, "PROVISIONING_CANCELLED");
    assertApiError(await f.retry(), 409, "RESOURCE_CONFLICT");
    assert.deepEqual(await f.job(), cancelled);
    assert.deepEqual(cancelled.record.progress.pendingEffect, pending);
    assert.equal(await f.held(), true);
    assert.equal(f.backend.maps.size, 1);
    assert.equal(f.calls("DELETE").length, 0);
    assert.equal(f.calls("PUT").length, 0);
  },
);

test(
  "a lost reservation response authorizes neither deletion nor settlement on absence",
  options,
  async (t) => {
    const f = required(await admitted(t));
    f.backend.faults.reserved = async () => 503;
    const first = await f.pass();
    assert.equal(f.backend.maps.size, 1);
    const original = readPendingEffect(first.record.progress.pendingEffect);
    assert.ok(original.owner);
    assert.equal(Object.hasOwn(original, "reservationReceipt"), false);
    await f.expire();
    await f.pass();
    const exhausted = await f.pass();
    assert.equal(exhausted.work?.state, "failed_permanent");
    assert.equal((await f.retry()).status, 202);
    const stillEmpty = await f.pass();
    assert.deepEqual(stillEmpty.record.progress.pendingEffect, original);
    assert.equal(f.backend.maps.size, 1);
    f.backend.maps.delete(required([...f.backend.maps.keys()][0]));
    const missing = await f.pass();
    assert.deepEqual(missing.record.progress.pendingEffect, original);
    assert.equal(missing.record.progress.effectReceipt, undefined);
    assert.equal(await f.held(), true);
    assert.equal(f.calls("DELETE").length, 0);
    assert.equal(f.calls("POST").length, 1);
    assert.equal(f.calls("PUT").length, 0);
  },
);

test(
  "lost import claim cannot record a late Configuration reply or compensate it",
  options,
  async (t) => {
    const f = required(await admitted(t, { leaseDurationMs: 3_000 }));
    const published = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<void>();
    f.backend.faults.create = async (_map, land) => {
      land();
      published.resolve();
      await reply.promise;
      return 201;
    };
    const lock = await f.fixture.pool.connect();
    let stop: Promise<void> | undefined;
    try {
      await f.fixture.startWorker();
      await waitFor(
        "the published document",
        () => [...f.backend.maps.values()].some((m) => m.data?.["openclaw.json"]) || undefined,
      );
      await published.promise;
      await lock.query("BEGIN");
      const locked = await lock.query(
        "SELECT 1 FROM occ.controller_work WHERE idempotency_key=$1 AND state='claimed' AND lease_expires_at>clock_timestamp() FOR UPDATE",
        [f.workId],
      );
      assert.equal(locked.rowCount, 1);
      const before = await f.job();
      const original = readPendingEffect(before.record.progress.pendingEffect);
      assert.ok(original.owner);
      assert.equal(before.record.progress.effectReceipt, undefined);
      // Holding the queue row prevents heartbeat renewal. No stored deadline, identity,
      // state, attempt count or lease timestamp is edited by the fixture.
      await waitFor("the original database lease to lapse", async () => {
        const q = await lock.query(
          "SELECT lease_expires_at<=clock_timestamp() AS lapsed FROM occ.controller_work WHERE idempotency_key=$1",
          [f.workId],
        );
        return q.rows[0]?.lapsed || undefined;
      });
      stop = f.fixture.stopWorker();
      reply.resolve();
      await lock.query("COMMIT");
      await stop;
      const lost = await f.job();
      assert.deepEqual(readPendingEffect(lost.record.progress.pendingEffect), original);
      assert.equal(lost.record.progress.effectReceipt, undefined);
      assert.equal(await f.held(), true);
      assert.equal(f.calls("DELETE").length, 0);
      await f.expire();
      await f.fixture.startWorker();
      await waitFor(
        "a later live claimant to finish cleanup",
        async () => (await f.job()).work?.state === "failed_permanent" || undefined,
        { timeoutMs: 20_000 },
      );
      await f.fixture.stopWorker();
      await f.finished();
      assert.equal(f.calls("POST").length, 1);
      assert.equal(f.calls("PUT").length, 1);
      assert.equal(f.calls("DELETE").length, 1);
    } finally {
      reply.resolve();
      await lock.query("ROLLBACK");
      lock.release();
      await f.fixture.stopWorker();
      await stop;
    }
  },
);

test(
  "ordinary provisioning with import recovery still writes its Configuration once",
  options,
  async (t) => {
    const backend = await importStorage(t);
    const openShell = await openShellDelivery(t, true);
    const fixture = await createFixture(t, {
      openShell,
      configurationDriver: backend.driver,
      computeDriver: createRuntimeComputeDriver(openShell),
    });
    const { id: ns } = await fixture.bootstrapNamespace();
    backend.bind(ns);
    const body = provisioningBody(await createModelSource(fixture, ns, "openai"));
    body.configuration.values = createHarnessConfiguration("openclaw", "gpt-5");
    const admitted = await fixture.requestChecked(
      AgentProvisioningResponse,
      "POST",
      `/namespaces/${ns}/agents/provision`,
      { body },
    );
    assert.equal(admitted.status, 202);
    const { workId, url } = admitted.data.provisioning;
    fixture.cancelQueuedWorkAtTeardown(workId, "Ordinary provisioning control complete");
    try {
      await fixture.startWorker({ stopAtHandoff: workId });
      const handed = await waitFor("an ordinary recorded first revision", async () => {
        const { data } = await fixture.requestChecked(AgentProvisioningStatusResponse, "GET", url);
        assert.notEqual(data.status, "failed");
        return data.agentId && data.revisionId && data.configurationId ? data : undefined;
      });
      fixture.cancelProvisioningAtTeardown(ns, required(handed.agentId));
      const calls = backend.requests.filter(
        (r) => r.pathname.includes("/configmaps") && (r.method === "POST" || r.method === "PUT"),
      );
      assert.deepEqual(
        calls.map((r) => r.method),
        ["POST"],
      );
      assert.deepEqual(
        (await backend.driver.read({ namespaceId: ns, id: required(handed.configurationId) }))
          .values,
        body.configuration.values,
      );
      const job = required(await fixture.state.read((s) => s.provisioning.findByWorkId(workId)));
      assert.equal(job.plan.gatewayRestore, undefined);
      assert.equal(job.plan.reservedAgentId, undefined);

      // Drain the handoff worker before Stop so the first revision cannot activate in between.
      await fixture.stopWorker();
      const { AgentResponse, AgentDeploymentStatusResponse } =
        await import("../../packages/contracts/src/api/resources.ts");
      const agentId = required(handed.agentId);
      const revisionId = required(handed.revisionId);
      const configurationId = required(handed.configurationId);
      const original = { workId, agentId, revisionId, configurationId };
      const agentPath = `/namespaces/${ns}/agents/${agentId}`;
      const stopped = await fixture.requestChecked(AgentResponse, "POST", `${agentPath}/stop`);
      assert.equal(stopped.status, 202);
      assert.partialDeepStrictEqual(stopped.data, {
        id: agentId,
        configurationId,
        desiredRuntimeState: "stopped",
      });
      assert.equal(stopped.data.activeRevisionId, undefined);

      // The original job must report the stopped deployment, not a pre-handoff cancellation.
      await fixture.startWorker();
      const settled = await waitFor(
        "the original ordinary provisioning job to settle",
        async () => {
          const observed = await fixture.requestChecked(
            AgentProvisioningStatusResponse,
            "GET",
            url,
          );
          assert.equal(observed.status, 200);
          return observed.data.status === "failed" || observed.data.status === "succeeded"
            ? observed.data
            : undefined;
        },
        30_000,
      );
      assert.partialDeepStrictEqual(settled, { ...original, status: "failed" });
      assert.deepEqual(settled.error, {
        code: "REVISION_STOPPED",
        message: "The Agent was stopped before its first deployment finished.",
      });
      const deployment = await fixture.requestChecked(
        AgentDeploymentStatusResponse,
        "GET",
        `${agentPath}/deployments/${revisionId}`,
      );
      assert.equal(deployment.status, 200);
      assert.partialDeepStrictEqual(deployment.data, {
        agentId,
        deploymentId: revisionId,
        status: "failed",
        error: { code: "REVISION_STOPPED" },
      });
      const finished = required(
        await fixture.state.read((s) => s.provisioning.findWithWork(workId)),
      );
      assert.partialDeepStrictEqual(finished, {
        record: { ...original, status: "failed" },
        work: { idempotencyKey: workId, state: "failed_permanent", reasonCode: "REVISION_STOPPED" },
      });
    } finally {
      await fixture.stopWorker();
    }
  },
);

async function retiredSourceCleanup(t: TestContext, operation: "status" | "replay") {
  // Retirement resolves the bound Namespace through Compute and checks the workspace inventory
  // through the selected Proxy, even though this import never reached Agent handoff.
  const gateway = workspaceGatewayClient();
  const f = required(await admitted(t, { gatewayClient: gateway }));
  // The accepted document lands but its reply is lost. Expiry and a delete outage
  // leave a terminal job whose only permitted future operation is compensation.
  f.backend.faults.create = async (_map, land) => {
    land();
    return 503;
  };
  await f.pass();
  await f.expire();
  f.backend.faults.remove = async () => 503;
  await f.pass();
  const terminal = await f.pass();
  assert.equal(terminal.work?.state, "failed_permanent");
  assert.equal(terminal.record.progress.importCleanupOnly, true);
  assert.ok(terminal.record.progress.effectReceipt);
  const before = await f.status();
  assert.equal(before.workId, f.workId);
  assert.equal(
    before.error?.message,
    "Configuration cleanup is incomplete. Retry this job for cleanup only.",
  );
  const workspaces = [...gateway.workspaces.values()].filter(
    (workspace) => workspace.labels["openclaw.dev/namespace-id"] === f.ns,
  );
  assert.equal(workspaces.length, 1, "Retirement requires the initialized tenant Workspace");
  const workspace = required(workspaces[0]);
  const gatewayStart = gateway.calls.length;
  const kubeStart = f.backend.requests.length;
  const deleted = await f.fixture.request(
    "DELETE",
    `/namespaces/${f.ns}/credential-sources/${f.sourceId}`,
  );
  const code = Check(ErrorResponse, deleted.body) ? ` (${deleted.body.error.code})` : "";
  assert.equal(deleted.status, 204, `Source DELETE returned HTTP ${deleted.status}${code}`);
  const sourceExists = await f.fixture.state.read(
    async (s) => (await s.credentialSources.findCredentialSource(f.ns, f.sourceId)) !== undefined,
  );
  assert.equal(sourceExists, false, "Source retirement must remove the stored Source");
  // An absent Workspace would make the Proxy return before checking inventory.
  assert.ok(
    gateway.calls
      .slice(gatewayStart)
      .some(
        ([method, name]) =>
          method === "getWorkspace" &&
          name === workspace.name &&
          gateway.workspaces.get(name) === workspace,
      ),
    "Source retirement must inspect the owned Workspace",
  );
  assert.ok(
    f.backend.requests
      .slice(kubeStart)
      .some(
        (request) =>
          request.method === "GET" &&
          request.pathname === "/api/v1/namespaces" &&
          request.searchParams.get("labelSelector") === "openclaw.dev/namespace=" + f.ns,
      ),
    "Source retirement must resolve the bound Namespace",
  );
  const writes = ["POST", "PUT", "DELETE"].map((method) => f.calls(method).length);
  const response =
    operation === "status"
      ? await f.fixture.request("GET", f.url)
      : await f.fixture.request("POST", f.provision, { body: f.body });
  // Only the old, specific missing-Source refusal at this site is a behavioral red.
  if (response.status === 409) {
    assertApiError(response, 409, "RESOURCE_CONFLICT");
    assert.equal(
      provisioningError(response).message,
      `Credential source ${f.sourceId}, which this provisioning request uses, was deleted. Submit a new Agent provisioning request.`,
    );
  }
  if (operation === "status") {
    assert.equal(response.status, 200, "cleanup status must not require the retired Source");
    assert.deepEqual(
      f.fixture.readResponse(AgentProvisioningStatusResponse, response).data,
      before,
    );
  } else {
    assert.equal(response.status, 202, "exact cleanup replay must not require the retired Source");
    assert.deepEqual(
      f.fixture.readResponse(AgentProvisioningResponse, response).data.provisioning,
      before,
    );
  }
  const conflict = await f.fixture.request("POST", f.provision, {
    body: { ...f.body, inventoryDigest: "e".repeat(64) },
  });
  assertApiError(conflict, 409, "RESOURCE_CONFLICT");
  assert.equal(
    provisioningError(conflict).message,
    "The Agent provisioning request ID has a different plan.",
  );
  // An authenticated account with no Namespace grant cannot recover the initiator's handle.
  const credentials = {
    email: `cleanup-${randomUUID()}@example.test`,
    password: randomUUID() + randomUUID(),
  };
  assert.equal(
    (await f.fixture.request("POST", "/api/auth/accounts", { body: credentials })).status,
    201,
  );
  const session = await signInToControllerApp(f.fixture.app, credentials);
  assertApiError(await f.fixture.request("GET", f.url, { session }), 403, "FORBIDDEN");
  assertApiError(
    await f.fixture.request("POST", f.provision, { body: f.body, session }),
    403,
    "FORBIDDEN",
  );
  assert.deepEqual(await f.job(), terminal);
  assert.deepEqual(
    ["POST", "PUT", "DELETE"].map((method) => f.calls(method).length),
    writes,
  );
  assert.deepEqual(await storedProvisioningCounts(f.fixture.pool, f.ns), { jobs: 1, agents: 0 });
  delete f.backend.faults.remove;
  assert.equal((await f.retry()).status, 202);
  await f.pass();
  assert.equal(await f.held(), false);
  assert.equal(f.backend.maps.size, 0);
  assert.equal(f.calls("PUT").length, writes[1]);
  const final = await f.status();
  assert.equal(final.workId, f.workId);
  assert.equal(final.status, "failed");
  const replay = await f.fixture.request("POST", f.provision, { body: f.body });
  assert.equal(replay.status, 202);
  assert.deepEqual(
    f.fixture.readResponse(AgentProvisioningResponse, replay).data.provisioning,
    final,
  );
  assert.equal((await f.retry()).status, 409);
}

test("initiator reads cleanup-only import status after Source retirement", options, async (t) => {
  await retiredSourceCleanup(t, "status");
});

test(
  "initiator recovers the exact cleanup-only import handle after Source retirement",
  options,
  async (t) => {
    await retiredSourceCleanup(t, "replay");
  },
);

// OCC, the worker and both queue rows are real. Only Compute's credential write
// and status response use the file's controlled external transport.
async function inspectExpiredTransport(
  t: TestContext,
  observation: "absent" | "unavailable" | "configured",
) {
  const f = required(await admitted(t));
  const write = f.compute.provisionAgentRuntimeCredentials.bind(f.compute);
  const inspect = f.compute.getAgentRuntimeCredentialStatus.bind(f.compute);
  let writes = 0;
  let writeTarget: string | undefined;
  f.compute.provisionAgentRuntimeCredentials = async (binding, input) => {
    writes++;
    writeTarget = binding.agent.id;
    if (observation !== "absent") {
      await write(binding, input);
    }
    // OCC cannot distinguish a failed send from a stored write with a lost reply.
    throw new Error("Test transport did not acknowledge the write.");
  };
  const first = await f.pass();
  const agentId = required(first.record.agentId);
  f.fixture.cancelProvisioningAtTeardown(f.ns, agentId);
  const original = readPendingEffect(first.record.progress.pendingEffect);
  assert.ok(original.owner);
  assert.equal(first.gatewayRestoreExpired, undefined);
  assert.equal(writeTarget, agentId);
  assert.partialDeepStrictEqual(original, { kind: "transport", targetId: agentId });
  assert.equal(first.record.progress.effectReceipt, undefined);
  assert.equal(first.work?.state, "queued");
  assert.equal(first.work?.attemptCount, 1);
  await f.expire();
  let reads = 0;
  let exactRead = false;
  f.compute.getAgentRuntimeCredentialStatus = async (binding) => {
    reads++;
    exactRead = binding.namespace.id === f.ns && binding.agent.id === agentId;
    if (observation === "unavailable") {
      throw new Error("Test transport status is unavailable.");
    }
    return inspect(binding);
  };
  const after = await f.pass();
  assert.equal(reads, 1);
  assert.equal(exactRead, true);
  assert.equal(after.gatewayRestoreExpired, true);
  assert.equal(writes, 1);
  assert.equal(after.work?.attemptCount, 2);
  assert.equal(after.record.revisionId, undefined);
  assert.deepEqual(readPendingEffect(after.record.progress.pendingEffect), original);
  if (observation === "configured") {
    assert.deepEqual(after.record.progress.effectReceipt, {
      kind: "transport",
      owner: original.owner,
      targetId: agentId,
    });
  } else {
    assert.equal(after.record.progress.effectReceipt, undefined);
    assert.equal(await f.held(), true);
  }
  if (after.work?.state === "queued") {
    assert.partialDeepStrictEqual(after.record.progress, {
      error: { code: "PROVISIONING_OUTCOME_UNKNOWN" },
    });
  }
  assert.equal(
    after.work?.state,
    "failed_permanent",
    "an expired inspected transport must not retry the import",
  );
  assert.equal(after.work.reasonCode, "PROVISIONING_REJECTED");
  assert.equal(after.record.status, "failed");
  assert.equal(after.record.agentId, agentId);
  assert.equal(after.record.configurationId, first.record.configurationId);
  assert.equal(await f.held(), observation !== "configured");
  assert.deepEqual(
    await f.fixture.state.read((s) => s.revisions.listRevisionMetadata(f.ns, agentId)),
    [],
  );
  const status = await f.status();
  const retry = await f.retry();
  assertApiError(retry, 409, "RESOURCE_CONFLICT");
  assert.equal(status.workId, f.workId);
  assert.equal(status.agentId, agentId);
  const guidance =
    "The Gateway import job deadline has passed. Delete the retained Agent before reusing its name, or choose a different name. Obtain a new preview and submit it with a new request ID.";
  assert.deepEqual(status.error, { code: "PROVISIONING_REJECTED", message: guidance });
  assert.equal(provisioningError(retry).message, guidance);
  assert.deepEqual(await f.job(), after);
  return f;
}

test(
  "expired import retains an unconfigured pending transport without a third attempt",
  options,
  async (t) => {
    await inspectExpiredTransport(t, "absent");
  },
);

test(
  "expired import retains an unreadable pending transport without a third attempt",
  options,
  async (t) => {
    await inspectExpiredTransport(t, "unavailable");
  },
);

test(
  "expired import records its exact confirmed transport without resending or handing off",
  options,
  async (t) => {
    await inspectExpiredTransport(t, "configured");
  },
);

async function retiredSourceBeforeWrite(t: TestContext, operation: "status" | "replay") {
  const f = required(await admitted(t, { gatewayClient: workspaceGatewayClient() }));
  await f.expire();
  const terminal = await f.pass();
  await f.finished();
  assert.equal(terminal.record.status, "failed");
  assert.equal(terminal.record.progress.importCleanupOnly, undefined);
  assert.equal(terminal.record.progress.importSender, undefined);
  assert.equal(terminal.record.progress.importDeadlineReached, true);
  assert.equal(f.calls("POST").length, 0);
  const before = await f.status();
  assert.equal(Object.hasOwn(before, "importDeadlineReached"), false);
  assert.equal(before.workId, f.workId);
  assert.deepEqual(before.error, {
    code: "PROVISIONING_REJECTED",
    message:
      "The Gateway import job deadline has passed. Obtain a new preview and submit it with a new request ID.",
  });
  const removed = await f.fixture.request(
    "DELETE",
    `/namespaces/${f.ns}/credential-sources/${f.sourceId}`,
  );
  assert.equal(removed.status, 204);
  assert.equal(
    await f.fixture.state.read((s) => s.credentialSources.findCredentialSource(f.ns, f.sourceId)),
    undefined,
  );

  const response =
    operation === "status"
      ? await f.fixture.request("GET", f.url)
      : await f.fixture.request("POST", f.provision, { body: f.body });
  if (response.status === 409) {
    assertApiError(response, 409, "RESOURCE_CONFLICT");
    assert.equal(
      provisioningError(response).message,
      `Credential source ${f.sourceId}, which this provisioning request uses, was deleted. Submit a new Agent provisioning request.`,
    );
  }
  if (operation === "status") {
    assert.equal(response.status, 200, "terminal before-write GET returns the saved expiry");
    assert.deepEqual(
      f.fixture.readResponse(AgentProvisioningStatusResponse, response).data,
      before,
    );
  } else {
    assert.equal(response.status, 202, "terminal before-write replay returns the saved expiry");
    assert.deepEqual(
      f.fixture.readResponse(AgentProvisioningResponse, response).data.provisioning,
      before,
    );
    const changed = await f.fixture.request("POST", f.provision, {
      body: { ...f.body, optionIds: ["omit:2"] },
    });
    assertApiError(changed, 409, "RESOURCE_CONFLICT");
    assert.equal(
      provisioningError(changed).message,
      "The Agent provisioning request ID has a different plan.",
    );
  }
  const retry = await f.retry();
  assertApiError(retry, 409, "RESOURCE_CONFLICT");
  assert.equal(provisioningError(retry).message, required(before.error).message);
  assert.deepEqual(await f.job(), terminal);
  assert.deepEqual(await storedProvisioningCounts(f.fixture.pool, f.ns), { jobs: 1, agents: 0 });
  assert.equal(f.calls("POST").length, 0);
  assert.equal(f.compute.calls.length, 0);
}

test(
  "initiator reads an import expired before its first write after Source retirement",
  options,
  async (t) => {
    await retiredSourceBeforeWrite(t, "status");
  },
);

test(
  "initiator replays an import expired before its first write after Source retirement",
  options,
  async (t) => {
    await retiredSourceBeforeWrite(t, "replay");
  },
);

test(
  "an earlier Compute refusal does not become a terminal expiry read when staging expires",
  options,
  async (t) => {
    const f = required(await admitted(t, { gatewayClient: workspaceGatewayClient() }));
    const validate = required(f.compute.validateAgentProvisioning);
    refuseProvisioningWithoutGatewayRouting(f.compute);
    const failed = await f.pass();
    assert.equal(failed.gatewayRestoreExpired, undefined);
    assert.equal(failed.record.status, "failed");
    assert.equal(failed.work?.state, "failed_permanent");
    assert.equal(failed.work.reasonCode, "PROVISIONING_REJECTED");
    assert.equal(failed.record.progress.importDeadlineReached, undefined);
    assert.deepEqual(failed.record.progress.error, {
      code: "PROVISIONING_REJECTED",
      message: "The Compute Driver cannot provision this execution mode or gateway configuration.",
    });
    f.compute.validateAgentProvisioning = validate;
    assert.equal(
      (await f.fixture.request("DELETE", `/namespaces/${f.ns}/credential-sources/${f.sourceId}`))
        .status,
      204,
    );
    assert.equal(
      await f.fixture.state.read((s) => s.credentialSources.findCredentialSource(f.ns, f.sourceId)),
      undefined,
    );
    await f.expire();
    const before = await f.job();
    for (const response of [
      await f.fixture.request("GET", f.url),
      await f.fixture.request("POST", f.provision, { body: f.body }),
      await f.retry(),
    ]) {
      assertApiError(response, 409, "RESOURCE_CONFLICT");
      assert.equal(
        provisioningError(response).message,
        `Credential source ${f.sourceId}, which this provisioning request uses, was deleted. Submit a new Agent provisioning request.`,
      );
    }
    assert.deepEqual(await f.job(), before, "ordinary rejection remains terminal");
  },
);

// Both credential methods are optional on Compute. Start with both so that real HTTP admission,
// Configuration publication and transport dispatch succeed up to the lost acknowledgment. A
// later worker can then see the same Driver identity without one of the original capabilities.
async function expiredTransportWithoutCapability(
  t: TestContext,
  failure: "resolution" | "status",
  readDuringLoss = false,
) {
  const f = required(await admitted(t));
  const write = f.compute.provisionAgentRuntimeCredentials.bind(f.compute);
  f.compute.provisionAgentRuntimeCredentials = async (binding, input) => {
    await write(binding, input);
    throw new Error("Test transport acknowledgment unavailable.");
  };
  const first = await f.pass();
  const agentId = required(first.record.agentId);
  f.fixture.cancelProvisioningAtTeardown(f.ns, agentId);
  const original = readPendingEffect(first.record.progress.pendingEffect);
  assert.ok(original.owner);
  assert.partialDeepStrictEqual(original, { kind: "transport", targetId: agentId });
  assert.equal(first.record.progress.effectReceipt, undefined);
  assert.equal(first.work?.state, "queued");
  assert.equal(first.work.attemptCount, 1);
  assert.equal(first.gatewayRestoreExpired, undefined);
  await f.expire();

  const method =
    failure === "resolution"
      ? "provisionAgentRuntimeCredentials"
      : "getAgentRuntimeCredentialStatus";
  const capability = required(Object.getOwnPropertyDescriptor(f.compute, method));
  let after: Awaited<ReturnType<typeof f.pass>>;
  try {
    // Shadow the Kubernetes prototype as well as the fixture's own method.
    Object.defineProperty(f.compute, method, { value: undefined });
    after = await f.pass();
    if (readDuringLoss) {
      // Both calls read the exact terminal outcome before the original capability returns.
      assert.equal(after.work?.state, "failed_permanent");
      assert.equal(after.work.reasonCode, "PROVISIONING_REJECTED");
      assert.deepEqual(readPendingEffect(after.record.progress.pendingEffect), original);
      const configurationWrites = ["POST", "PUT", "DELETE"].map((verb) => f.calls(verb).length);
      const poll = await f.fixture.request("GET", f.url);
      const replay = await f.fixture.request("POST", f.provision, { body: f.body });
      for (const response of [poll, replay]) {
        if (response.status === 503) {
          assertApiError(response, 503, "DEPENDENCY_UNAVAILABLE");
          assert.equal(
            provisioningError(response).message,
            "A required platform dependency is unavailable.",
          );
        }
      }
      assert.deepEqual(
        [poll.status, replay.status],
        [200, 202],
        "terminal GET and exact replay must not need " + method,
      );
      const saved = f.fixture.readResponse(AgentProvisioningStatusResponse, poll).data;
      assert.partialDeepStrictEqual(saved, {
        requestId: f.body.requestId,
        workId: f.workId,
        url: f.url,
        status: "failed",
        agentId,
        configurationId: required(first.record.configurationId),
        attemptCount: 2,
        error: {
          code: "PROVISIONING_REJECTED",
          message:
            "The Gateway import job deadline has passed. Delete the retained Agent before reusing its name, or choose a different name. Obtain a new preview and submit it with a new request ID.",
        },
      });
      assert.deepEqual(
        f.fixture.readResponse(AgentProvisioningResponse, replay).data.provisioning,
        saved,
      );
      const changed = await f.fixture.request("POST", f.provision, {
        body: { ...f.body, optionIds: ["omit:2"] },
      });
      assertApiError(changed, 409, "RESOURCE_CONFLICT");
      assert.equal(
        provisioningError(changed).message,
        "The Agent provisioning request ID has a different plan.",
      );
      // Retry must refuse the same expired import even before this method is restored.
      const retry = await f.retry();
      assert.deepEqual(await f.job(), after);
      assert.deepEqual(
        ["POST", "PUT", "DELETE"].map((verb) => f.calls(verb).length),
        configurationWrites,
      );
      assert.deepEqual(await storedProvisioningCounts(f.fixture.pool, f.ns), {
        jobs: 1,
        agents: 1,
      });
      if (retry.status === 503) {
        assertApiError(retry, 503, "DEPENDENCY_UNAVAILABLE");
        assert.equal(
          provisioningError(retry).message,
          "A required platform dependency is unavailable.",
        );
      }
      assert.equal(retry.status, 409, "terminal retry must report expiry without " + method);
      assertApiError(retry, 409, "RESOURCE_CONFLICT");
      assert.equal(provisioningError(retry).message, required(saved.error).message);
    }
  } finally {
    Object.defineProperty(f.compute, method, capability);
  }
  assert.equal(after.gatewayRestoreExpired, true);
  const work = required(after.work);
  assert.equal(work.attemptCount, 2);
  assert.deepEqual(readPendingEffect(after.record.progress.pendingEffect), original);
  assert.equal(after.record.progress.effectReceipt, undefined);
  assert.equal(after.record.agentId, agentId);
  assert.equal(after.record.configurationId, first.record.configurationId);
  assert.equal(after.record.revisionId, undefined);
  assert.equal(await f.held(), true);
  assert.deepEqual(f.compute.calls, [
    { operation: "provisionAgentRuntimeCredentials", agentId, input: {} },
  ]);
  if (work.state === "queued") {
    assert.partialDeepStrictEqual(after.record.progress, {
      error: { code: "PROVISIONING_OUTCOME_UNKNOWN" },
    });
  }
  if (failure === "resolution") {
    assert.equal(
      work.state,
      "failed_permanent",
      "transport resolver failure cannot mask import expiry",
    );
  } else {
    assert.equal(
      work.state,
      "failed_permanent",
      "absent transport status method cannot mask import expiry",
    );
  }
  assert.equal(work.reasonCode, "PROVISIONING_REJECTED");
  assert.equal(after.record.status, "failed");
  const status = await f.status();
  const retry = await f.retry();
  assertApiError(retry, 409, "RESOURCE_CONFLICT");
  assert.equal(status.workId, f.workId);
  assert.deepEqual(status.error, {
    code: "PROVISIONING_REJECTED",
    message:
      "The Gateway import job deadline has passed. Delete the retained Agent before reusing its name, or choose a different name. Obtain a new preview and submit it with a new request ID.",
  });
  assert.equal(provisioningError(retry).message, required(status.error).message);
  assert.deepEqual(await f.job(), after);
}

test(
  "expired import keeps its pending transport when Compute cannot resolve provisioning support",
  options,
  async (t) => {
    await expiredTransportWithoutCapability(t, "resolution");
  },
);

test(
  "expired import keeps its pending transport when Compute has no status method",
  options,
  async (t) => {
    await expiredTransportWithoutCapability(t, "status");
  },
);

test(
  "initiator reads and replays terminal transport expiry while Compute provisioning is absent",
  options,
  async (t) => {
    await expiredTransportWithoutCapability(t, "resolution", true);
  },
);

test(
  "initiator reads and replays terminal transport expiry while Compute status is absent",
  options,
  async (t) => {
    await expiredTransportWithoutCapability(t, "status", true);
  },
);

type ReadLoss =
  | "validateAgentProvisioning"
  | "validateHarnessAuth"
  | "namespacePolicyTransaction"
  | "provisionHarness"
  | "gatewayImportRecovery";

type ImportJob = NonNullable<Awaited<ReturnType<typeof admitted>>>;

// A new API registers the reduced view. The writer, its Driver instances and their
// prototypes remain untouched. Delegate every other method to its original receiver.
function withoutMember<T extends object>(driver: T, member: keyof T): T {
  assert.notEqual(driver[member], undefined);
  return new Proxy(driver, {
    get(target, key) {
      if (key === member) {
        return undefined;
      }
      const value: unknown = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function expiryReaderDrivers(f: ImportJob, loss: ReadLoss): Partial<InstallationRuntimeDrivers> {
  switch (loss) {
    case "validateAgentProvisioning":
    case "validateHarnessAuth":
      return { computeDriver: withoutMember(f.compute, loss) };
    case "gatewayImportRecovery":
      // Remove the optional extension as a whole, never one of its required operations.
      return { configurationDriver: withoutMember(f.backend.driver, loss) };
    case "namespacePolicyTransaction":
      // An IAM reader uses the real Namespace and Agent grants. It declares no policy writes,
      // including applyConfiguredPolicy, which itself requires the transaction at API startup.
      return {
        createIAMDriver(state) {
          const native = new NativeIAMDriver(state, { id: "native-iam", implementation: "native" });
          return {
            id: native.id,
            implementation: native.implementation,
            capability: native.capability,
            lookupIdentity: native.lookupIdentity.bind(native),
            authorize: native.authorize.bind(native),
          };
        },
      };
    case "provisionHarness": {
      const runtime = f.openShell;
      const writer = required(runtime.sandboxRegistration);
      const pair = required(runtime.nativeCredentialDelivery);
      assert.ok(pair.kind === "openshell");
      assert.equal(pair.sandbox, writer.require("sandbox"));
      const sandbox = withoutMember(pair.sandbox, loss);
      const computeSettings = runtime.installation.drivers.compute
        .configuration as unknown as KubernetesComputeDriverOptions;
      // Re-register the same two views with the fixture's original installation settings.
      const owner = new InstalledDriver(
        {
          id: writer.ref.id,
          implementation: writer.ref.implementation,
          configuration: {
            sandbox: {
              ...required(runtime.installation.drivers.sandbox).configuration,
              excludedCidrs: [...required(computeSettings.network.excludedCidrs)].sort(),
            },
            backend: required(runtime.installation.backend.find((b) => b.type === "openshell")),
          },
        },
        { capabilities: { sandbox, credential_proxy: pair.proxy } },
      );
      assert.deepEqual(owner.ref, writer.ref);
      return {
        sandboxDriver: sandbox,
        sandboxRegistration: owner,
        credentialDeliveryRegistration: owner,
        nativeCredentialDelivery: { ...pair, sandbox },
        namespaceLifecycleBindings: [sandboxNamespaceLifecycleBinding(f.compute, sandbox, owner)],
      };
    }
  }
}

async function settledImportCleanup(t: TestContext) {
  const f = required(await admitted(t));
  f.backend.faults.create = async (_map, land) => {
    land();
    return 503;
  };
  await f.pass();
  await f.expire();
  const after = await f.pass();
  assert.equal(after.record.progress.importCleanupOnly, true);
  assert.equal(f.calls("DELETE").length, 1);
  await f.finished();
  return f;
}

async function readWithoutAdmission(t: TestContext, loss: ReadLoss) {
  const cleaned = loss === "gatewayImportRecovery";
  const f = cleaned
    ? await settledImportCleanup(t)
    : await inspectExpiredTransport(t, "unavailable");
  const terminal = await f.job();
  assert.equal(terminal.gatewayRestoreExpired, true);
  assert.equal(terminal.record.progress.importDeadlineReached, true);
  assert.equal(terminal.record.status, "failed");
  assert.equal(terminal.work?.state, "failed_permanent");
  assert.equal(terminal.work.reasonCode, "PROVISIONING_REJECTED");
  const saved = await f.status();
  assert.equal(saved.workId, f.workId);
  assert.equal(saved.requestId, f.body.requestId);
  assert.equal(saved.status, "failed");
  assert.equal(saved.error?.code, "PROVISIONING_REJECTED");
  const calls = [...f.compute.calls];
  const mutations = () => ["POST", "PUT", "DELETE"].map((method) => f.calls(method).length);
  const before = mutations();

  await f.fixture.restartApi({}, expiryReaderDrivers(f, loss));
  try {
    const poll = await f.fixture.request("GET", f.url);
    const replay = await f.fixture.request("POST", f.provision, { body: f.body });
    const retry = await f.retry();
    assert.deepEqual(await f.job(), terminal);
    assert.equal(await f.held(), !cleaned);
    assert.deepEqual(await storedProvisioningCounts(f.fixture.pool, f.ns), {
      jobs: 1,
      agents: cleaned ? 0 : 1,
    });
    assert.deepEqual(mutations(), before);
    assert.deepEqual(f.compute.calls, calls);
    for (const response of [poll, replay, retry]) {
      if (response.status === 503) {
        assertApiError(response, 503, "DEPENDENCY_UNAVAILABLE");
        assert.equal(
          provisioningError(response).message,
          "A required platform dependency is unavailable.",
        );
      }
    }
    assert.deepEqual(
      [poll.status, replay.status, retry.status],
      [200, 202, 409],
      "terminal GET, exact replay and refused retry without " + loss,
    );
    assert.deepEqual(f.fixture.readResponse(AgentProvisioningStatusResponse, poll).data, saved);
    assert.deepEqual(
      f.fixture.readResponse(AgentProvisioningResponse, replay).data.provisioning,
      saved,
    );
    assertApiError(retry, 409, "RESOURCE_CONFLICT");
    assert.equal(provisioningError(retry).message, required(saved.error).message);
    const changed = await f.fixture.request("POST", f.provision, {
      body: { ...f.body, optionIds: ["omit:2"] },
    });
    assertApiError(changed, 409, "RESOURCE_CONFLICT");
    assert.equal(
      provisioningError(changed).message,
      "The Agent provisioning request ID has a different plan.",
    );
    if (loss === "namespacePolicyTransaction") {
      // Remove only this retained Agent's Source grant. The same reader still authenticates
      // the initiating administrator, but cannot disclose the saved result or its retry advice.
      const agent = required(
        await f.fixture.state.read((s) => s.agents.findAgent(f.ns, required(saved.agentId))),
      );
      const removed = await f.fixture.pool.query<{ id: string; role_id: string }>(
        `DELETE FROM occ.iam_access_bindings WHERE namespace_id=$1 AND identity_subject_id=$2
        AND resource_kind='credential_source' AND resource_id=$3 RETURNING id, role_id`,
        [f.ns, agent.servicePrincipalId, f.sourceId],
      );
      try {
        assert.equal(removed.rowCount, 1);
        for (const denied of [
          await f.fixture.request("GET", f.url),
          await f.fixture.request("POST", f.provision, { body: f.body }),
          await f.retry(),
        ]) {
          assertApiError(denied, 403, "FORBIDDEN");
        }
        assert.deepEqual(await f.job(), terminal);
      } finally {
        for (const grant of removed.rows) {
          await f.fixture.pool.query(
            `INSERT INTO occ.iam_access_bindings (id, namespace_id, identity_subject_id, role_id, resource_kind, resource_id)
            VALUES ($1, $2, $3, $4, 'credential_source', $5)`,
            [grant.id, f.ns, agent.servicePrincipalId, grant.role_id, f.sourceId],
          );
        }
      }
    }
  } finally {
    await f.fixture.restartApi();
  }
}

test(
  "terminal import reads and retry refusal do not require Compute plan validation",
  options,
  async (t) => {
    await readWithoutAdmission(t, "validateAgentProvisioning");
  },
);

test(
  "terminal import reads and retry refusal do not require Compute Harness authentication validation",
  options,
  async (t) => {
    await readWithoutAdmission(t, "validateHarnessAuth");
  },
);

test(
  "terminal import reads and retry refusal require IAM grants but not policy writes",
  options,
  async (t) => {
    await readWithoutAdmission(t, "namespacePolicyTransaction");
  },
);

test(
  "terminal import reads and retry refusal do not require Sandbox Harness provisioning",
  options,
  async (t) => {
    await readWithoutAdmission(t, "provisionHarness");
  },
);

test(
  "terminal import reads and retry refusal do not require Configuration recovery after cleanup",
  options,
  async (t) => {
    await readWithoutAdmission(t, "gatewayImportRecovery");
  },
);

test(
  "exact replay returns the live Gateway import handle without Compute transport provisioning",
  options,
  async (t) => {
    const f = await prepareImport(t, { retentionSeconds: 120 });
    const choose = t.mock.fn(required(f.compute.selectInitialStateWorkspace).bind(f.compute));
    f.compute.selectInitialStateWorkspace = choose;
    const fresh = {
      ...f.preview,
      previewId: "preview:" + randomUUID(),
      restoreId: randomUUID(),
      name: "Second preview",
    };
    await f.fixture.state.transact((s) => s.provisioning.insertGatewayImportPreview(fresh));
    const replay = () => f.fixture.request("POST", f.provision, { body: f.body });
    const first = await replay();
    assert.equal(first.status, 202);
    const handle = f.fixture.readResponse(AgentProvisioningResponse, first).data.provisioning;
    assert.equal(handle.status, "queued");
    assert.equal(handle.requestId, f.body.requestId);
    assert.equal(choose.mock.callCount(), 1);
    f.fixture.cancelQueuedWorkAtTeardown(handle.workId, "Live saved import replay complete");
    const snapshot = async () => ({
      pair: await f.fixture.state.read((s) => s.provisioning.findWithWork(handle.workId)),
      spent: (
        await f.fixture.pool.query<{ at: string | null }>(
          `SELECT consumed_at::text AS at FROM occ.gateway_import_previews
         WHERE installation_id=$1 AND namespace_id=$2 AND actor_id=$3 AND preview_id=$4`,
          [f.preview.installationId, f.ns, f.preview.actorId, f.body.previewId],
        )
      ).rows,
      fresh: await f.fixture.state.read((s) => s.provisioning.findGatewayImportPreview(fresh)),
      counts: await storedProvisioningCounts(f.fixture.pool, f.ns),
      selections: choose.mock.callCount(),
      transport: structuredClone(f.compute.calls),
      configWrites: f.backend.requests.filter((r) => ["POST", "PUT", "DELETE"].includes(r.method))
        .length,
    });
    const before = await snapshot();
    assert.equal(before.pair?.work?.state, "queued");
    assert.equal(before.pair?.gatewayRestoreExpired, undefined);
    assert.equal(before.spent.length, 1);
    assert.ok(before.spent[0]?.at);
    assert.deepEqual(before.fresh, fresh);
    assert.deepEqual(before.counts, { jobs: 1, agents: 0 });
    const unchanged = await replay();
    assert.equal(unchanged.status, 202);
    assert.deepEqual(
      f.fixture.readResponse(AgentProvisioningResponse, unchanged).data.provisioning,
      handle,
    );

    const reader = withoutMember(f.compute, "provisionAgentRuntimeCredentials");
    assert.equal(reader.provisionAgentRuntimeCredentials, undefined);
    assert.equal(reader.id, f.compute.id);
    assert.equal(reader.implementation, f.compute.implementation);
    await f.fixture.restartApi({}, { computeDriver: reader });
    assert.equal(await f.fixture.administratorPrincipalId(), f.preview.actorId);
    const response = await replay();
    const unavailable = (r: typeof response) => {
      assertApiError(r, 503, "DEPENDENCY_UNAVAILABLE");
      assert.equal(provisioningError(r).message, "A required platform dependency is unavailable.");
    };
    if (response.status === 503) {
      unavailable(response);
    }
    unavailable(await f.fixture.request("POST", handle.url + "/retry"));
    unavailable(
      await f.fixture.request("POST", f.provision, {
        body: { ...f.body, requestId: "req_" + randomUUID(), previewId: fresh.previewId },
      }),
    );
    assert.deepEqual(await snapshot(), before);
    assert.equal(
      response.status,
      202,
      "saved live import replay must not require the transport writer",
    );
    assert.deepEqual(
      f.fixture.readResponse(AgentProvisioningResponse, response).data.provisioning,
      handle,
    );
    const conflict = await f.fixture.request("POST", f.provision, {
      body: { ...f.body, optionIds: ["omit:2"] },
    });
    assertApiError(conflict, 409, "RESOURCE_CONFLICT");
    assert.equal(
      provisioningError(conflict).message,
      "The Agent provisioning request ID has a different plan.",
    );
    await f.fixture.revokeCurrentPrincipal();
    const denied = await replay();
    assertApiError(denied, 403, "FORBIDDEN");
    assert.deepEqual(await snapshot(), before);
  },
);
