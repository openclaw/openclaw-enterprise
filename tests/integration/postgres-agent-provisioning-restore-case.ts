import type { ImportStorage } from "./postgres-agent-provisioning-import-storage.ts";
import { numericErrorStatus } from "../../packages/utils/src/index.ts";
import type { FrozenGatewayImportPreview } from "../../packages/occ/src/index.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  AgentProvisioningResponse,
  AgentProvisioningStatusResponse,
  AgentReadResponse,
  AgentResponse,
  AgentRevisionResponse,
} from "../../packages/contracts/src/api/resources.ts";
import { assertApiError } from "../helpers/api-error.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import { callbackGate, waitFor, within } from "../helpers/wait-for.ts";
import {
  claimProvisioningWork,
  handedOff,
  importDestinationDigest,
  provisioningError,
  readPendingEffect,
  required,
  storedProvisioningCounts,
  type Fixture,
} from "./postgres-agent-provisioning-setup.ts";
import type { createRuntimeComputeDriver } from "./postgres-agent-provisioning-transport-fixture.ts";

export async function exerciseGatewayImportHandoff(
  fixture: Fixture,
  compute: ReturnType<typeof createRuntimeComputeDriver>,
  namespaceId: string,
  sourceId: string,
  storage: ImportStorage,
) {
  // The provider fixture supplies already-verified metadata. It proves OCC admission with
  // PostgreSQL, not archive validation or the existence of either storage receipt.
  const actorId = await fixture.administratorPrincipalId();
  const installationId = required(
    await fixture.state.read((view) => view.installations.getInstallation()),
  ).id;
  const workspaceManifestDigest = "c".repeat(64);
  const owner = { id: compute.id, implementation: compute.implementation };
  async function seed(overrides: Partial<FrozenGatewayImportPreview> = {}) {
    const preview: FrozenGatewayImportPreview = {
      installationId,
      namespaceId,
      actorId,
      previewId: `preview:${randomUUID()}`,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      stagingRetainedUntil: new Date(Date.now() + 120_000).toISOString(),
      name: `Restored ${randomUUID().slice(0, 8)}`,
      configuration: { kind: "agent", values: createHarnessConfiguration("openclaw", "gpt-5") },
      sourceId,
      destinationBindingDigest: await importDestinationDigest(fixture, namespaceId, sourceId),
      compute: owner,
      restoreId: randomUUID(),
      archiveDigest: "a".repeat(64),
      imageDigest: `sha256:${"b".repeat(64)}`,
      inventoryDigest: "d".repeat(64),
      ...overrides,
    };
    await fixture.state.transact((unit) => unit.provisioning.insertGatewayImportPreview(preview));
    return preview;
  }
  const applyTo = (preview: FrozenGatewayImportPreview) => ({
    kind: "gatewayImport",
    requestId: `req_${randomUUID()}`,
    previewId: preview.previewId,
    development: true,
    inventoryDigest: preview.inventoryDigest,
    optionIds: ["omit:1"],
  });
  const send = (body: ReturnType<typeof applyTo>) =>
    fixture.request("POST", `/namespaces/${namespaceId}/agents/provision`, { body });
  const refused = async (body: ReturnType<typeof applyTo>) =>
    assertApiError(await send(body), 409, "RESOURCE_CONFLICT");
  const originalSelection = Object.getOwnPropertyDescriptor(compute, "selectInitialStateWorkspace");
  const originalVerifier = Object.getOwnPropertyDescriptor(compute, "verifyInitialStateReceipts");
  const competing = callbackGate("a different Apply reached Compute");
  const proceed = Promise.withResolvers<void>();
  try {
    compute.verifyInitialStateReceipts = async () => {
      throw new Error("The OCC provider fixture has no storage receipts.");
    };
    Object.defineProperty(compute, "selectInitialStateWorkspace", {
      value: undefined,
      configurable: true,
      writable: true,
    });
    const unavailable = await seed();
    await refused(applyTo(unavailable));
    assert.ok(
      await fixture.state.read((view) => view.provisioning.findGatewayImportPreview(unavailable)),
    );
    const expired = await seed({ expiresAt: new Date(0).toISOString() });
    await refused(applyTo(expired));
    let selected = 0;
    // This stub stands in only for protected staging's inventory: one choice must cover one item.
    const preview = await seed({
      stagingRetainedUntil: new Date(Date.now() + 20_000).toISOString(),
    });
    const { restoreId, archiveDigest, imageDigest, inventoryDigest } = preview;
    const apply = applyTo(preview);
    compute.selectInitialStateWorkspace = async (pins, ids) => {
      selected++;
      assert.deepEqual(pins, {
        installationId,
        namespaceId,
        actorId,
        previewId: preview.previewId,
        restoreId,
        archiveDigest,
        imageDigest,
        inventoryDigest,
      });
      if (ids.length === 1 && ids[0] === "include:1") {
        competing.resolve();
        await within(proceed.promise, "the competing Apply did not resume");
        return { workspaceManifestDigest: "e".repeat(64) };
      }
      if (ids.length !== 1 || ids[0] !== "omit:1") {
        throw new Error("Invalid selection");
      }
      return { workspaceManifestDigest };
    };
    await refused({ ...apply, inventoryDigest: "f".repeat(64) });
    const drift = await seed({
      compute: { ...owner, implementation: owner.implementation + "-other" },
    });
    await refused(applyTo(drift));
    assert.equal(selected, 0);
    for (const optionIds of [[], ["unknown"], ["omit:1", "unknown"]]) {
      await refused({ ...apply, optionIds });
    }
    assert.deepEqual(await storedProvisioningCounts(fixture.pool, namespaceId), {
      jobs: 0,
      agents: 0,
    });
    assert.ok(
      await fixture.state.read((view) => view.provisioning.findGatewayImportPreview(preview)),
    );
    // Hold a different request in Compute while exact applies commit. This would deadlock
    // if OCC held the Namespace lock over provider selection.
    const other = send({ ...apply, requestId: `req_${randomUUID()}`, optionIds: ["include:1"] });
    await competing.reached();
    const [first, second] = await within(
      Promise.all([send(apply), send(apply)]),
      "exact applies blocked behind protected selection",
    );
    proceed.resolve();
    assertApiError(await other, 409, "RESOURCE_CONFLICT");
    const accepted = fixture.readResponse(AgentProvisioningResponse, first);
    assert.equal(accepted.status, 202, JSON.stringify(first.body));
    fixture.cancelQueuedWorkAtTeardown(
      accepted.data.provisioning.workId,
      "Gateway import handoff case ended",
    );
    const replay = fixture.readResponse(AgentProvisioningResponse, second);
    assert.equal(replay.status, 202, JSON.stringify(second.body));
    assert.equal(replay.data.provisioning.workId, accepted.data.provisioning.workId);
    const callsAfterCommit = selected;
    await refused({ ...apply, development: false });
    await refused({ ...apply, optionIds: ["include:1"] });
    assert.equal(selected, callsAfterCommit);
    const { workId, url } = accepted.data.provisioning;
    assert.equal(
      await fixture.state.read((view) => view.provisioning.findGatewayImportPreview(preview)),
      undefined,
    );
    assert.deepEqual(await storedProvisioningCounts(fixture.pool, namespaceId), {
      jobs: 1,
      agents: 0,
    });
    const transport = compute.provisionAgentRuntimeCredentials.bind(compute);
    const paused = Promise.withResolvers<void>();
    let waiting = false;
    compute.provisionAgentRuntimeCredentials = async (...args) => {
      waiting = true;
      await paused.promise;
      return transport(...args);
    };
    const readStatus = async () =>
      (await fixture.requestChecked(AgentProvisioningStatusResponse, "GET", url)).data;
    try {
      await fixture.startWorker({ stopAtHandoff: workId });
      await waitFor("import provisioning to reach its transport effect", async () => {
        const status = await readStatus();
        assert.notEqual(status.status, "failed", JSON.stringify(status));
        return waiting || undefined;
      });
      const job = await readStatus();
      const agentId = required(job.agentId);
      fixture.cancelProvisioningAtTeardown(namespaceId, agentId);
      const resource = `/namespaces/${namespaceId}/agents/${agentId}`;
      const binding = () =>
        fixture.state.read((state) =>
          state.provisioning.findGatewayRestoreBinding(namespaceId, agentId),
        );
      const initialState = {
        namespaceId,
        agentId,
        restoreId,
        archiveDigest,
        imageDigest,
        workspaceManifestDigest,
      };
      const reserved = required(await binding());
      assert.equal(reserved.firstRevisionId, undefined);
      assert.ok(required(reserved.remainingMs) > 0);
      assert.partialDeepStrictEqual(reserved, {
        status: "held",
        initialState,
        deadlineAt: preview.stagingRetainedUntil,
      });
      // An Agent exists, but the fenced handoff has not consumed revision 1. Neither an
      // ordinary deploy nor the guarded first-deployment endpoint may take it.
      const compete = () =>
        Promise.all([
          fixture.request("POST", `${resource}/deploy`, { body: { development: true } }),
          fixture.request("POST", `${resource}/deploy-first`, {
            body: {
              key: "competing-first",
              expectedConfigurationId: required(job.configurationId),
              expectedGeneration: 1,
              development: true,
            },
          }),
        ]);
      for (const refused of await compete()) {
        assertApiError(refused, 409, "RESOURCE_CONFLICT");
      }
      assert.equal(
        (
          await fixture.state.read((state) =>
            state.revisions.listRevisionMetadata(namespaceId, agentId),
          )
        ).length,
        0,
      );
      paused.resolve();
      const revisionId = await waitFor(
        "the import handoff to admit its first revision",
        async () => {
          const status = await readStatus();
          assert.notEqual(status.status, "failed", JSON.stringify(status));
          return status.revisionId;
        },
      );
      await fixture.stopWorker();
      await fixture.restartApi();
      const afterRestart = fixture.readResponse(AgentProvisioningResponse, await send(apply));
      assert.equal(afterRestart.data.provisioning.workId, workId);
      assert.partialDeepStrictEqual(await binding(), {
        status: "held",
        firstRevisionId: revisionId,
        deadlineAt: preview.stagingRetainedUntil,
        initialState,
      });
      // Let the real database deadline pass while reconcile is stopped. The reservation
      // stays held; its first revision cannot be prepared, even after restart.
      await waitForImportDeadline(fixture, preview.stagingRetainedUntil);
      await assert.rejects(binding, /job deadline has passed/u);
      const beforeReplay = selected;
      assert.equal(
        fixture.readResponse(AgentProvisioningResponse, await send(apply)).data.provisioning.workId,
        workId,
      );
      assert.equal(selected, beforeReplay);
      await fixture.startWorker();
      await waitFor("expired import to fail without preparing a Gateway", async () => {
        const status = await readStatus();
        assert.notEqual(status.status, "succeeded");
        return status.status === "failed" ? true : undefined;
      });
      await fixture.stopWorker();
      assert.equal(
        compute.calls.some(
          (call) => call.operation === "prepareRevision" && call.revisionId === revisionId,
        ),
        false,
      );
      for (const response of await compete()) {
        assertApiError(response, 409, "RESOURCE_CONFLICT");
      }
      assert.deepEqual(
        (
          await fixture.state.read((state) =>
            state.revisions.listRevisionMetadata(namespaceId, agentId),
          )
        ).map(({ id }) => id),
        [revisionId],
      );
    } finally {
      paused.resolve();
      compute.provisionAgentRuntimeCredentials = transport;
      await fixture.stopWorker();
    }
    compute.selectInitialStateWorkspace = async () => ({ workspaceManifestDigest });
    for (const effect of ["configuration", "transport"] as const) {
      const preview = await seed({
        stagingRetainedUntil: new Date(Date.now() + 10_000).toISOString(),
      });
      const { data, status, body } = fixture.readResponse(
        AgentProvisioningResponse,
        await send(applyTo(preview)),
      );
      assert.equal(status, 202, JSON.stringify(body));
      await exerciseExpiredDispatch(
        fixture,
        compute,
        preview,
        data.provisioning.workId,
        effect,
        storage,
      );
      const { workId, url } = data.provisioning;
      const persisted = () => fixture.state.read((view) => view.provisioning.findWithWork(workId));
      const beforeRetry = required(await persisted());
      const retry = await fixture.request("POST", `${url}/retry`);
      assertApiError(retry, 409, "RESOURCE_CONFLICT");
      assert.equal(
        provisioningError(retry).message,
        effect === "configuration"
          ? "The Gateway import job deadline has passed. Obtain a new preview and submit it with a new request ID."
          : "The Gateway import job deadline has passed. Delete the retained Agent before reusing its name, or choose a different name. Obtain a new preview and submit it with a new request ID.",
      );
      const polled = await fixture.requestChecked(AgentProvisioningStatusResponse, "GET", url);
      assert.equal(polled.status, 200);
      assert.equal(
        polled.data.error?.message,
        provisioningError(retry).message,
        "expiry status must include retained-resource recovery guidance",
      );
      assert.deepEqual(
        await persisted(),
        beforeRetry,
        "refusal must not reset attempts or requeue either row",
      );
      assert.equal(
        (
          await fixture.pool.query(
            "SELECT 1 FROM occ.audit_events WHERE action='openclaw.controller_work.queued' AND details->>'workId'=$1 AND details->>'reasonCode'='PROVISIONING_RETRY_REQUESTED'",
            [workId],
          )
        ).rowCount,
        0,
      );
    }
    // Each outcome uses a new admission and a live first revision. The provider only models
    // receipt decisions: OCC's routing, authorization, queue and release are the subjects.
    for (const outcome of [
      "reject-activation",
      "terminal-during-verification",
      "reject-release",
      "accept",
    ] as const) {
      const live = await seed();
      const { data, status, body } = fixture.readResponse(
        AgentProvisioningResponse,
        await send(applyTo(live)),
      );
      assert.equal(status, 202, JSON.stringify(body));
      await exerciseBoundReceipts(
        fixture,
        compute,
        live,
        workspaceManifestDigest,
        data.provisioning,
        outcome,
      );
    }
  } finally {
    proceed.resolve();
    if (originalVerifier) {
      Object.defineProperty(compute, "verifyInitialStateReceipts", originalVerifier);
    } else {
      delete compute.verifyInitialStateReceipts;
    }
    if (originalSelection) {
      Object.defineProperty(compute, "selectInitialStateWorkspace", originalSelection);
    } else {
      delete compute.selectInitialStateWorkspace;
    }
  }
}

async function waitForImportDeadline(fixture: Fixture, deadline: string) {
  await waitFor(
    "the job retention deadline",
    async () => {
      const result = await fixture.pool.query<{ expired: boolean }>(
        "SELECT clock_timestamp() >= $1::timestamptz AS expired",
        [deadline],
      );
      return result.rows[0]?.expired || undefined;
    },
    { timeoutMs: 25_000, intervalMs: 100 },
  );
}

// Lose only the provider's reply. Its write lands while the import is live, so the next
// real claim must inspect and settle it after expiry without starting another effect.
async function exerciseExpiredDispatch(
  fixture: Fixture,
  compute: ReturnType<typeof createRuntimeComputeDriver>,
  preview: FrozenGatewayImportPreview,
  workId: string,
  kind: "configuration" | "transport",
  storage: ImportStorage,
) {
  const { namespaceId } = preview;
  fixture.cancelQueuedWorkAtTeardown(workId, "Gateway effect recovery case ended");
  const { configurationDriver } = fixture;
  const transport = compute.provisionAgentRuntimeCredentials;
  const landed = callbackGate<string>(`the ${kind} write landed`);
  const release = Promise.withResolvers<void>();
  let writes = 0;
  async function loseReply(targetId: string): Promise<never> {
    writes++;
    landed.resolve(targetId);
    await release.promise;
    throw new Error("Fixture lost the provider response.");
  }
  const job = () => fixture.state.read((view) => view.provisioning.findWithWork(workId));
  try {
    if (kind === "configuration") {
      storage.faults.create = async (stored, land) => {
        land();
        writes++;
        landed.resolve(required(stored.metadata?.annotations?.["openclaw.dev/configuration-id"]));
        await release.promise;
        return 503;
      };
    } else {
      compute.provisionAgentRuntimeCredentials = async function (binding, input) {
        const stored = await transport.call(this, binding, input);
        return binding.namespace.id === namespaceId ? loseReply(binding.agent.id) : stored;
      };
    }
    await fixture.startWorker();
    const targetId = await landed.reached();
    const started = required(await job());
    const pending = readPendingEffect(started.record.progress.pendingEffect);
    assert.partialDeepStrictEqual(pending, { kind, targetId });
    assert.ok(pending.owner);
    assert.equal(started.record.progress.effectReceipt, undefined);
    if (kind === "transport") {
      fixture.cancelProvisioningAtTeardown(namespaceId, targetId);
    }
    await waitForImportDeadline(fixture, preview.stagingRetainedUntil);
    release.resolve();
    const failed = await waitFor(`expired import to settle its ${kind} write`, async () => {
      const current = required(await job());
      return current.work?.state === "failed_permanent" ? current : undefined;
    });
    assert.equal(failed.work?.reasonCode, "PROVISIONING_REJECTED");
    assert.equal(failed.work?.attemptCount, 2, "recovery must not exhaust unknown-outcome retries");
    assert.equal(failed.record.status, "failed");
    assert.equal(failed.record.revisionId, undefined);
    assert.equal(writes, 1);
    if (kind === "configuration") {
      // Settlement gave compensation, not forward provisioning, ownership of the document.
      assert.equal(failed.record.completedPhase, "admitted");
      assert.equal(failed.record.agentId, undefined);
      assert.equal(failed.record.configurationId, undefined);
      assert.equal(failed.record.progress.pendingEffect, undefined);
      assert.equal(failed.record.progress.effectReceipt, undefined);
      assert.equal(failed.record.progress.unrecordedConfigurationId, undefined);
      await assert.rejects(
        configurationDriver.read({ id: targetId, namespaceId }),
        (error: unknown) => numericErrorStatus(error) === 404,
      );
    } else {
      assert.equal(failed.record.completedPhase, "configuration");
      assert.equal(failed.record.agentId, targetId);
      assert.deepEqual(failed.record.progress.effectReceipt, {
        kind,
        owner: pending.owner,
        targetId,
      });
      assert.ok(
        compute.calls.some(
          (call) =>
            call.operation === "getAgentRuntimeCredentialStatus" && call.agentId === targetId,
        ),
      );
      assert.deepEqual(
        await fixture.state.read((view) =>
          view.revisions.listRevisionMetadata(namespaceId, targetId),
        ),
        [],
      );
    }
    assert.equal(
      await fixture.state.read((view) =>
        view.provisioning.hasPendingNamespaceProvisioning(namespaceId),
      ),
      false,
      "a terminal job with a reconciled write no longer holds Namespace deletion",
    );
  } finally {
    release.resolve();
    await fixture.stopWorker();
    delete storage.faults.create;
    compute.provisionAgentRuntimeCredentials = transport;
  }
}

type ReceiptOutcome =
  "reject-activation" | "terminal-during-verification" | "reject-release" | "accept";

async function exerciseBoundReceipts(
  fixture: Fixture,
  compute: ReturnType<typeof createRuntimeComputeDriver>,
  preview: FrozenGatewayImportPreview,
  workspaceManifestDigest: string,
  { workId, url }: { workId: string; url: string },
  outcome: ReceiptOutcome,
) {
  const { namespaceId, restoreId, archiveDigest, imageDigest } = preview;
  fixture.cancelQueuedWorkAtTeardown(workId, "Gateway receipt case ended");
  const readStatus = async () =>
    (await fixture.requestChecked(AgentProvisioningStatusResponse, "GET", url)).data;
  const resume = Promise.withResolvers<void>();
  const verified = callbackGate(`${outcome} reached its bound receipt check`);
  const prepare = compute.prepareRevision;
  const activate = required(compute.activateRevision);
  const verify = required(compute.verifyInitialStateReceipts);
  try {
    await fixture.startWorker({ stopAtHandoff: workId });
    const { agentId, revisionId } = await waitFor(
      "Gateway import to bind its first revision",
      async () => {
        const status = await readStatus();
        assert.notEqual(status.status, "failed", JSON.stringify(status));
        return status.revisionId ? handedOff(status) : undefined;
      },
    );
    await fixture.stopWorker();
    fixture.cancelProvisioningAtTeardown(namespaceId, agentId);
    const binding = () =>
      fixture.state.read((view) =>
        view.provisioning.findGatewayRestoreBinding(namespaceId, agentId),
      );
    const restore = {
      namespaceId,
      agentId,
      restoreId,
      archiveDigest,
      imageDigest,
      workspaceManifestDigest,
    };
    const held = required(await binding());
    assert.partialDeepStrictEqual(held, {
      status: "held",
      firstRevisionId: revisionId,
      initialState: restore,
    });
    assert.ok(required(held.remainingMs) > 0);
    const resource = `/namespaces/${namespaceId}/agents/${agentId}`;
    const deploy = () =>
      fixture.request("POST", `${resource}/deploy`, { body: { development: true } });
    const reconcile = () =>
      fixture.state.read((view) =>
        view.operations.findWork(`agent_revision:${revisionId}:reconcile`),
      );
    let activated = false;
    let verifiedActivation = false;
    let verifiedRelease = false;
    const ordinaryPreparations = new Set<string>();
    const ordinaryActivations = new Set<string>();
    const ordinaryReceiptReads = new Set<string>();
    compute.prepareRevision = async function (revision, context) {
      if (revision.agentId === agentId && revision.id !== revisionId) {
        assert.equal(context?.initialState, undefined);
        ordinaryPreparations.add(revision.id);
      }
      return prepare.call(this, revision, context);
    };
    compute.activateRevision = async function (revision, context) {
      if (revision.id === revisionId) {
        activated = true;
      } else if (revision.agentId === agentId) {
        assert.equal(context?.initialState, undefined);
        ordinaryActivations.add(revision.id);
      }
      return activate.call(this, revision, context);
    };
    compute.verifyInitialStateReceipts = async function (revision, reference, signal) {
      if (revision.id !== revisionId) {
        if (revision.agentId === agentId) {
          ordinaryReceiptReads.add(revision.id);
        }
        return verify.call(this, revision, reference, signal);
      }
      assert.deepEqual(reference, restore);
      // A completed reconcile and the provisioner's fresh receipt read are independent.
      // Do not count an activation read as evidence that OCC reverified before release.
      if ((await reconcile())?.state === "succeeded") {
        verifiedRelease = true;
        if (outcome === "reject-release") {
          verified.resolve();
          throw new Error("Fixture provider refused the release receipt.");
        }
      } else {
        verifiedActivation = true;
        if (outcome === "reject-activation") {
          verified.resolve();
          throw new Error("Fixture provider refused the activation receipt.");
        }
        if (outcome === "terminal-during-verification") {
          verified.resolve();
          await within(resume.promise, "terminal transition during receipt read");
        }
      }
    };
    // The two workers have independent claims. Keep provisioning claimed while reconciliation
    // waits, then stage a terminal queue row without updating the handoff record.
    const competingClaim =
      outcome === "terminal-during-verification"
        ? await claimProvisioningWork(fixture.pool, workId)
        : undefined;
    await fixture.startWorker();
    if (outcome === "accept") {
      await waitFor("bound receipts to release Gateway provisioning", async () => {
        const status = await readStatus();
        assert.notEqual(status.status, "failed", JSON.stringify(status));
        return status.status === "succeeded" ? true : undefined;
      });
      assert.ok(verifiedActivation && activated && verifiedRelease);
      assert.partialDeepStrictEqual(await binding(), {
        status: "released",
        firstRevisionId: revisionId,
      });
      // Releasing the import must not bypass the normal managed-credential guard.
      // Prove it is that guard, not the import hold, then retire this exact revision.
      const active = await deploy();
      assertApiError(active, 409, "RESOURCE_CONFLICT", "active managed credentials");
      assert.match(
        provisioningError(active).message,
        /^Stop the current version to remove its access to managed credentials[.]/u,
      );
      const stop = await fixture.requestChecked(
        AgentResponse,
        "POST",
        `${resource}/stop?expectedActiveRevisionId=${revisionId}`,
      );
      assert.equal(stop.status, 202);
      assert.equal(stop.data.desiredRuntimeState, "stopped");
      await waitFor("the imported revision to finish stopping", async () => {
        const { data } = await fixture.requestChecked(AgentReadResponse, "GET", resource);
        return (
          (data.desiredRuntimeState === "stopped" && data.activeRevisionId === undefined) ||
          undefined
        );
      });
      assert.partialDeepStrictEqual(await binding(), {
        status: "released",
        firstRevisionId: revisionId,
      });
      const successor = fixture.readResponse(AgentRevisionResponse, await deploy());
      assert.equal(successor.status, 202, JSON.stringify(successor.body));
      assert.equal(successor.data.revision, 2);
      assert.notEqual(successor.data.id, revisionId);
      await waitFor("the ordinary successor to finish without restoring", async () => {
        const work = await fixture.state.read((view) =>
          view.operations.findWork(`agent_revision:${successor.data.id}:reconcile`),
        );
        assert.notEqual(work?.state, "failed_permanent", work?.reasonCode);
        return (
          (work?.state === "succeeded" && ordinaryActivations.has(successor.data.id)) || undefined
        );
      });
      assert.ok(ordinaryPreparations.has(successor.data.id));
      assert.equal(ordinaryReceiptReads.has(successor.data.id), false);
    } else {
      await verified.reached();
      if (competingClaim) {
        const failed = await within(
          fixture.pool.query(
            `UPDATE occ.controller_work
           SET state = 'failed_permanent', claim_token = NULL, lease_expires_at = NULL,
               reason_code = 'LEASE_EXPIRED', completed_at = clock_timestamp(), updated_at = clock_timestamp()
           WHERE idempotency_key = $1 AND state = 'claimed' AND claim_token = $2::uuid`,
            [workId, competingClaim.claimToken],
          ),
          "terminal provisioning transition blocked by receipt verification",
        );
        assert.equal(failed.rowCount, 1);
        const paired = required(
          await fixture.state.read((view) => view.provisioning.findWithWork(workId)),
        );
        assert.equal(paired.record.status, "running");
        assert.equal(paired.work?.state, "failed_permanent");
        await assert.rejects(binding, /held for its confirmed Gateway import/u);
        resume.resolve();
      }
      // Let the real attempt settle before stopping the worker: aborting the verification
      // from the test would itself prevent activation and mask a missing lifecycle fence.
      if (outcome === "reject-release") {
        await waitFor(
          "release refusal to settle the provisioning attempt",
          async () =>
            required(await fixture.state.read((view) => view.operations.findWork(workId))).state !==
              "claimed" || undefined,
        );
        assert.ok(activated && verifiedRelease);
      } else {
        await waitFor(
          "receipt check to settle the revision attempt",
          async () => required(await reconcile()).state !== "claimed" || undefined,
        );
        assert.equal(activated, false);
      }
      await fixture.stopWorker();
      assert.notEqual((await readStatus()).status, "succeeded");
      assertApiError(await deploy(), 409, "RESOURCE_CONFLICT");
      // A refused read can be retried. End this case's job so later cases do not run its
      // remaining provisioning attempts with a different receipt verifier.
      const queued = await claimProvisioningWork(fixture.pool, workId, { ifQueued: true });
      if (queued) {
        await fixture.state.transact((unit) =>
          unit.provisioning.recordFailure(
            queued,
            { completedPhase: "handoff", revisionId },
            {
              disposition: "permanent",
              code: "PROVISIONING_REJECTED",
              message: "Gateway receipt case ended.",
            },
          ),
        );
      }
    }
  } finally {
    resume.resolve();
    await fixture.stopWorker();
    compute.prepareRevision = prepare;
    compute.activateRevision = activate;
    compute.verifyInitialStateReceipts = verify;
  }
}
