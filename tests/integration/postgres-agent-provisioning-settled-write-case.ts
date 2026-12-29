/// <reference lib="es2024.promise" />
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import {
  AgentProvisioningResponse,
  AgentProvisioningStatusResponse,
} from "../../packages/contracts/src/api/resources.ts";
import { numericErrorStatus } from "../../packages/utils/src/index.ts";
import { importStorage } from "./postgres-agent-provisioning-import-storage.ts";
import type { FrozenGatewayImportPreview } from "../../packages/occ/src/index.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import { waitFor, within } from "../helpers/wait-for.ts";
import {
  createFixture,
  createModelSource,
  importDestinationDigest,
  readPendingEffect,
  required,
  type FixtureOptions,
  type WorkerEvent,
} from "./postgres-agent-provisioning-setup.ts";
import { createRuntimeComputeDriver } from "./postgres-agent-provisioning-transport-fixture.ts";

export async function exerciseSettledConfigurationExpiry(
  context: TestContext,
  openShell: NonNullable<FixtureOptions["openShell"]>,
): Promise<void> {
  const storage = await importStorage(context);
  const { driver } = storage;
  const compute = createRuntimeComputeDriver(openShell);
  const release = Promise.withResolvers<void>();
  const target: { job?: { namespaceId: string; workId: string } } = {};
  let insertId: string | undefined;
  let finished: WorkerEvent | undefined;
  const fixture = await createFixture(context, {
    openShell,
    computeDriver: compute,
    configurationDriver: driver,
    leaseDurationMs: 60_000,
    beforeWorkerStatement(statement, values) {
      // After the committed Driver receipt and a live fence, but before the first OCC
      // resource row. Resume this same transaction, not a second worker or retry.
      if (
        target.job !== undefined &&
        values?.[1] === target.job.namespaceId &&
        /\bINSERT INTO occ\.configurations\b/u.test(statement)
      ) {
        assert.ok(typeof values[0] === "string");
        insertId = values[0];
        return release.promise;
      }
    },
    stopWorkerAfter(event) {
      if (
        target.job !== undefined &&
        ((event.workId === target.job.workId &&
          (event.event === "worker.completed" || event.event === "worker.error")) ||
          // A plain checkpoint claim loss is a pass error without a work ID. Once the
          // serial worker has reached our INSERT, do not wait a lease for its next pass.
          (insertId !== undefined && event.event === "worker.error" && event.code === "CLAIM_LOST"))
      ) {
        finished = event;
        return true;
      }
      return false;
    },
  });
  const { id: namespaceId } = await fixture.bootstrapNamespace();
  storage.bind(namespaceId);
  const installation = required(
    await fixture.state.read((view) => view.installations.getInstallation()),
  );
  const actorId = await fixture.administratorPrincipalId();
  const sourceId = await createModelSource(fixture, namespaceId, "openai");
  // Seed only the provider's verified preview. Apply must consume it and enqueue the job;
  // the retained staging deadline and the later expiry observation use the same DB clock.
  const clock = await fixture.pool.query<{ deadline: Date }>(
    "SELECT clock_timestamp() + interval '10 seconds' AS deadline",
  );
  const deadline = required(clock.rows[0]).deadline.toISOString();
  const preview: FrozenGatewayImportPreview = {
    namespaceId,
    installationId: installation.id,
    actorId,
    sourceId,
    destinationBindingDigest: await importDestinationDigest(fixture, namespaceId, sourceId),
    name: "Settled import",
    previewId: `preview:${randomUUID()}`,
    restoreId: randomUUID(),
    compute: { id: compute.id, implementation: compute.implementation },
    expiresAt: deadline,
    stagingRetainedUntil: deadline,
    configuration: { kind: "agent", values: createHarnessConfiguration("openclaw", "gpt-5") },
    archiveDigest: "a".repeat(64),
    imageDigest: `sha256:${"b".repeat(64)}`,
    inventoryDigest: "d".repeat(64),
  };
  compute.selectInitialStateWorkspace = async () => ({ workspaceManifestDigest: "c".repeat(64) });
  compute.verifyInitialStateReceipts = async () => assert.fail("No revision should reach Compute");
  await fixture.state.transact((unit) => unit.provisioning.insertGatewayImportPreview(preview));
  const admitted = await fixture.requestChecked(
    AgentProvisioningResponse,
    "POST",
    `/namespaces/${namespaceId}/agents/provision`,
    {
      body: {
        kind: "gatewayImport",
        development: true,
        requestId: `req_${randomUUID()}`,
        previewId: preview.previewId,
        inventoryDigest: preview.inventoryDigest,
        optionIds: ["omit:1"],
      },
    },
  );
  assert.equal(admitted.status, 202, "Apply must admit the real provisioning job");
  const { workId, url } = admitted.data.provisioning;
  target.job = { namespaceId, workId };
  fixture.cancelQueuedWorkAtTeardown(workId, "Settled Configuration expiry case ended");

  // These reads use the fixture pool, never the paused worker's transaction.
  const job = async () =>
    required(await fixture.state.read((view) => view.provisioning.findWithWork(workId)));
  const expired = async () => {
    const result = await fixture.pool.query<{ expired: boolean }>(
      `SELECT (plan->'gatewayRestore'->>'deadlineAt')::timestamptz <= clock_timestamp() AS expired
       FROM occ.agent_provisioning_work WHERE work_id = $1`,
      [workId],
    );
    return required(result.rows[0]).expired;
  };
  const assertNoResources = async () => {
    const result = await fixture.pool.query(
      `SELECT id FROM occ.configurations WHERE namespace_id = $1
       UNION ALL SELECT id FROM occ.agents WHERE namespace_id = $1
       UNION ALL SELECT id FROM occ.agent_revisions WHERE namespace_id = $1`,
      [namespaceId],
    );
    assert.deepEqual(result.rows, [], "no Configuration, Agent or revision may be recorded");
  };
  const requests = (method: string) =>
    storage.requests.filter((r) => r.method === method && r.pathname.includes("/configmaps"));
  const transport = context.mock.method(compute, "provisionAgentRuntimeCredentials");
  let marked: Awaited<ReturnType<typeof job>> | undefined;
  storage.faults.remove = async () => {
    marked = await job();
    return 200;
  };
  try {
    await fixture.startWorker();
    const id = await waitFor("the settled Configuration's OCC insert", () => {
      assert.equal(finished, undefined, "the worker must reach the exact insert first");
      return insertId;
    });
    const reference = { id, namespaceId };
    const live = await job();
    const liveClaim = {
      claimToken: required(live.work?.claimToken),
      state: "claimed",
      attemptCount: 1,
      leaseActive: true,
    };
    assert.partialDeepStrictEqual(live.work, liveClaim);
    assert.partialDeepStrictEqual(live.record, { status: "running", completedPhase: "admitted" });
    const pending = readPendingEffect(live.record.progress.pendingEffect);
    const baseEffect = { kind: "configuration", targetId: id, owner: required(pending.owner) };
    assert.partialDeepStrictEqual(pending, baseEffect);
    const effect = live.record.progress.effectReceipt as typeof baseEffect & {
      driverReceipt: string;
    };
    assert.equal(typeof effect.driverReceipt, "string");
    assert.ok(effect.driverReceipt.length > 0 && effect.driverReceipt.length <= 1024);
    assert.deepEqual(effect, { ...baseEffect, driverReceipt: effect.driverReceipt });
    assert.equal(live.record.progress.unrecordedConfigurationId, undefined);
    assert.equal(requests("POST").length, 1);
    const document = await driver.read(reference);
    assert.deepEqual(document.values, preview.configuration.values);
    assert.deepEqual(await driver.inspectExact(document), document);
    await assertNoResources();
    assert.equal(await expired(), false, "the exact write and receipt must settle before expiry");

    await waitFor(
      "the persisted Gateway deadline to pass",
      async () => (await expired()) || undefined,
      { timeoutMs: 12_000, intervalMs: 100 },
    );
    assert.partialDeepStrictEqual((await job()).work, liveClaim);
    release.resolve();
    const end = await waitFor("the same provisioning pass to end", () => finished);
    const failed = await job();
    const work = required(failed.work);
    const remaining = await driver.inspectExact(document);
    // Only this exact stranded outcome qualifies the old regression, not a setup timeout,
    // a real lease loss, a different claim, or any other permanent failure.
    if (end.event === "worker.error" && end.code === "CLAIM_LOST") {
      assert.partialDeepStrictEqual(work, liveClaim);
      assert.deepEqual(failed.record.progress.pendingEffect, live.record.progress.pendingEffect);
      assert.deepEqual(failed.record.progress.effectReceipt, effect);
      assert.deepEqual(remaining, document);
      assert.equal(marked, undefined);
      assert.equal(requests("DELETE").length, 0);
      await assertNoResources();
      assert.fail("Settled Configuration stranded after expiry under the original live claim.");
    }
    assert.partialDeepStrictEqual(end, {
      event: "worker.completed",
      workId,
      outcome: "permanent",
      code: "PROVISIONING_REJECTED",
    });
    assert.equal(work.state, "failed_permanent");
    assert.equal(work.reasonCode, "PROVISIONING_REJECTED");
    assert.equal(work.attemptCount, 1);
    const beforeDelete = required(marked, "the Driver delete must see committed compensation");
    assert.partialDeepStrictEqual(beforeDelete.work, liveClaim);
    assert.equal(beforeDelete.record.progress.unrecordedConfigurationId, id);
    assert.deepEqual(
      beforeDelete.record.progress.pendingEffect,
      live.record.progress.pendingEffect,
    );
    assert.deepEqual(beforeDelete.record.progress.effectReceipt, effect);
    assert.equal(beforeDelete.record.completedPhase, "admitted");
    assert.equal(requests("DELETE").length, 1);
    assert.ok(
      requests("DELETE")[0]?.pathname.endsWith(
        "/" + (requests("POST")[0]?.body as { metadata: { name: string } }).metadata.name,
      ),
    );
    assert.equal(remaining, undefined);
    await assert.rejects(
      driver.read(reference),
      (error: unknown) => numericErrorStatus(error) === 404,
    );
    assert.equal(requests("POST").length, 1);
    assert.equal(
      requests("PUT").length,
      1,
      "only the original publication may replace the reservation",
    );
    assert.equal(requests("PATCH").length, 0);
    assert.partialDeepStrictEqual(failed.record, { status: "failed", completedPhase: "admitted" });
    assert.equal(failed.record.progress.pendingEffect, undefined);
    assert.equal(failed.record.progress.effectReceipt, undefined);
    assert.equal(failed.record.progress.unrecordedConfigurationId, undefined);
    assert.equal(failed.record.configurationId, undefined);
    assert.equal(failed.record.agentId, undefined);
    assert.equal(failed.record.revisionId, undefined);
    await assertNoResources();
    assert.equal(
      transport.mock.calls.some(({ arguments: [binding] }) => binding.namespace.id === namespaceId),
      false,
    );
    assert.equal(
      await fixture.state.read((view) =>
        view.provisioning.hasPendingNamespaceProvisioning(namespaceId),
      ),
      false,
    );
    const status = await fixture.requestChecked(AgentProvisioningStatusResponse, "GET", url);
    assert.equal(status.status, 200);
    assert.partialDeepStrictEqual(status.data, {
      status: "failed",
      error: { code: "PROVISIONING_REJECTED" },
    });
  } finally {
    release.resolve();
    await within(fixture.stopWorker(), "the settled Configuration worker to stop");
  }
}
