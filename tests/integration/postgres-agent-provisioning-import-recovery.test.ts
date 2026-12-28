import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import {
  AgentProvisioningResponse,
  AgentProvisioningStatusResponse,
} from "../../packages/contracts/src/api/resources.ts";
import { assertApiError } from "../helpers/api-error.ts";
import { requiresPostgres } from "../helpers/postgres-database.mjs";
import { makeWorkDue } from "../helpers/postgres-worker-revision-queue.ts";
import { waitFor } from "../helpers/wait-for.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import {
  createFixture,
  createModelSource,
  provisioningError,
  provisioningBody,
  readPendingEffect,
  required,
  storedProvisioningCounts,
  type WorkerEvent,
} from "./postgres-agent-provisioning-setup.ts";
import { openShellDelivery } from "./postgres-agent-provisioning-dependency-cases.ts";
import { createRuntimeComputeDriver } from "./postgres-agent-provisioning-transport-fixture.ts";
import { importStorage } from "./postgres-agent-provisioning-import-storage.ts";

// One real worker pass per call. Expedite only the queue's retry backoff; never
// edit attempts, dispatch evidence, the staging deadline or the claim clock.
async function admitted(t: TestContext, unsupported = false, leaseDurationMs = 30_000) {
  const backend = await importStorage(t);
  const openShell = await openShellDelivery(t, true);
  const compute = createRuntimeComputeDriver(openShell);
  compute.selectInitialStateWorkspace = async () => ({ workspaceManifestDigest: "c".repeat(64) });
  compute.verifyInitialStateReceipts = async () => assert.fail("Unexpected Gateway handoff");
  const target: { id?: string; event?: WorkerEvent } = {};
  const fixture = await createFixture(t, {
    openShell,
    computeDriver: compute,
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
  const { id: ns } = await fixture.bootstrapNamespace();
  backend.bind(ns);
  const sourceId = await createModelSource(fixture, ns, "openai");
  const actorId = await fixture.administratorPrincipalId();
  const installationId = required(
    await fixture.state.read((s) => s.installations.getInstallation()),
  ).id;
  const deadline = required(
    (await fixture.pool.query<{ at: Date }>("SELECT clock_timestamp()+interval '10 seconds' AS at"))
      .rows[0],
  ).at.toISOString();
  const preview = {
    installationId,
    namespaceId: ns,
    actorId,
    sourceId,
    previewId: "preview:" + randomUUID(),
    restoreId: randomUUID(),
    expiresAt: deadline,
    stagingRetainedUntil: deadline,
    name: "Import recovery",
    inventoryDigest: "d".repeat(64),
    compute: { id: compute.id, implementation: compute.implementation },
    configuration: { kind: "agent", values: createHarnessConfiguration("openclaw", "gpt-5") },
    imageDigest: "sha256:" + "b".repeat(64),
    archiveDigest: "a".repeat(64),
  };
  await fixture.state.transact((s) => s.provisioning.insertGatewayImportPreview(preview));
  const start = await fixture.request("POST", `/namespaces/${ns}/agents/provision`, {
    body: {
      kind: "gatewayImport",
      requestId: "req_" + randomUUID(),
      previewId: preview.previewId,
      inventoryDigest: preview.inventoryDigest,
      development: true,
      optionIds: ["omit:1"],
    },
  });
  if (unsupported) {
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
  const pass = async () => {
    assert.equal((await makeWorkDue(fixture.pool, { key: workId, state: "queued" })).rowCount, 1);
    delete target.event;
    try {
      await fixture.startWorker();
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
  return { backend, fixture, ns, workId, job, expire, pass, retry, status, held, calls, finished };
}
const options = { ...requiresPostgres, timeout: 60_000 };

test(
  "Gateway import refuses an unsupported Configuration recovery owner before consuming its preview",
  options,
  async (t) => {
    await admitted(t, true);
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
  const entered = Promise.withResolvers<void>();
  f.backend.faults.reserved = async () => {
    entered.resolve();
    await release.promise;
  };
  const pass = f.pass();
  try {
    await Promise.race([
      entered.promise,
      pass.then(() => assert.fail("the reservation was not reached")),
    ]);
    await f.expire();
  } finally {
    release.resolve();
    await pass;
  }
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

test(
  "lost import claim cannot record a late Configuration reply or compensate it",
  options,
  async (t) => {
    const f = required(await admitted(t, false, 3_000));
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
