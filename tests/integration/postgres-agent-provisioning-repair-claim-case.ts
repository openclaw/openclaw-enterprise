import { importStorage } from "./postgres-agent-provisioning-import-storage.ts";
/// <reference lib="es2024.promise" />
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import {
  AgentProvisioningResponse,
  AgentProvisioningStatusResponse,
} from "../../packages/contracts/src/api/resources.ts";
import type { FrozenGatewayImportPreview } from "../../packages/occ/src/index.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import { expireWorkLease, makeWorkDue } from "../helpers/postgres-worker-revision-queue.ts";
import { callbackGate, waitFor, within } from "../helpers/wait-for.ts";
import {
  createFixture,
  createModelSource,
  handedOff,
  importDestinationDigest,
  required,
  type FixtureOptions,
} from "./postgres-agent-provisioning-setup.ts";
import { createRuntimeComputeDriver } from "./postgres-agent-provisioning-transport-fixture.ts";

type RepairOutcome = "healthy" | "refused" | "expired" | "shutdown";

export async function exerciseClaimedGatewayRepair(
  context: TestContext,
  openShell: NonNullable<FixtureOptions["openShell"]>,
  outcome: RepairOutcome,
) {
  const leaseDurationMs = 4_500;
  const compute = Object.assign(createRuntimeComputeDriver(openShell), {
    maintenanceIntervalMs: 60_000,
  });
  const finished = callbackGate("the claimed repair pass to end");
  const repair: { key?: string } = {};
  const storage = await importStorage(context);
  const fixture = await createFixture(context, {
    configurationDriver: storage.driver,
    openShell,
    computeDriver: compute,
    leaseDurationMs,
    stopWorkerAfter(event) {
      if (
        repair.key !== undefined &&
        event.workId === repair.key &&
        (event.event === "worker.completed" || event.code === "CLAIM_LOST")
      ) {
        // Stop at the end of this exact pass. A valid retry must not be mistaken for a
        // stale prepare or settlement by the interrupted worker.
        finished.resolve();
        return true;
      }
      return false;
    },
  });
  const { id: namespaceId } = await fixture.bootstrapNamespace();
  storage.bind(namespaceId);
  const sourceId = await createModelSource(fixture, namespaceId, "openai");
  const preview: FrozenGatewayImportPreview = {
    installationId: required(
      await fixture.state.read((view) => view.installations.getInstallation()),
    ).id,
    actorId: await fixture.administratorPrincipalId(),
    namespaceId,
    sourceId,
    destinationBindingDigest: await importDestinationDigest(fixture, namespaceId, sourceId),
    compute: { id: compute.id, implementation: compute.implementation },
    previewId: `preview:${randomUUID()}`,
    restoreId: randomUUID(),
    name: "Gateway repair",
    expiresAt: new Date(Date.now() + 120_000).toISOString(),
    stagingRetainedUntil: new Date(Date.now() + 120_000).toISOString(),
    configuration: { kind: "agent", values: createHarnessConfiguration("openclaw", "gpt-5") },
    archiveDigest: "a".repeat(64),
    imageDigest: `sha256:${"b".repeat(64)}`,
    inventoryDigest: "d".repeat(64),
  };
  // The provider supplies preview metadata and receipt decisions, not a Kubernetes store.
  // The API and workers must admit, activate, and release the real first revision before
  // the separate maintenance claim can take the verify-only repair path.
  const workspaceManifestDigest = "c".repeat(64);
  compute.selectInitialStateWorkspace = async () => ({ workspaceManifestDigest });
  const referenceFor = (agentId: string) => ({
    namespaceId,
    agentId,
    restoreId: preview.restoreId,
    archiveDigest: preview.archiveDigest,
    imageDigest: preview.imageDigest,
    workspaceManifestDigest,
  });
  compute.verifyInitialStateReceipts = async (revision, reference) => {
    assert.deepEqual(reference, referenceFor(revision.agentId));
  };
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
  assert.equal(admitted.status, 202, JSON.stringify(admitted.body));
  const { workId, url } = admitted.data.provisioning;
  fixture.cancelQueuedWorkAtTeardown(workId, "Gateway repair case ended");
  await fixture.startWorker();
  const { revisionId, agentId } = await waitFor("Gateway import to finish", async () => {
    const { data } = await fixture.requestChecked(AgentProvisioningStatusResponse, "GET", url);
    assert.notEqual(data.status, "failed", JSON.stringify(data));
    return data.status === "succeeded" ? handedOff(data) : undefined;
  });
  fixture.cancelProvisioningAtTeardown(namespaceId, agentId);
  await fixture.stopWorker();
  assert.partialDeepStrictEqual(
    await fixture.state.read((view) =>
      view.provisioning.findGatewayRestoreBinding(namespaceId, agentId),
    ),
    { status: "released", firstRevisionId: revisionId, initialState: referenceFor(agentId) },
  );

  const queued = await fixture.pool.query<{ idempotency_key: string }>(
    `SELECT idempotency_key FROM occ.controller_work
     WHERE revision_id = $1 AND state = 'queued' AND idempotency_key LIKE $2`,
    [revisionId, `agent_revision:${revisionId}:maintenance:%`],
  );
  assert.equal(queued.rowCount, 1, "the deployment schedules the next maintenance pass");
  const key = required(queued.rows[0]).idempotency_key;
  repair.key = key;
  const readWork = async () =>
    required(await fixture.state.read((view) => view.operations.findWork(key)));
  const entered = callbackGate<AbortSignal>("the released revision's repair receipt verifier");
  const release = Promise.withResolvers<void>();
  const effects: string[] = [];
  const prepare = compute.prepareRevision.bind(compute);
  const activate = required(compute.activateRevision).bind(compute);
  compute.prepareRevision = async (revision, deployment) => {
    if (revision.id === revisionId) {
      effects.push("prepare");
      assert.deepEqual(deployment?.initialState, { ...referenceFor(agentId), verifyOnly: true });
    }
    return prepare(revision, deployment);
  };
  compute.activateRevision = async (revision, deployment) => {
    if (revision.id === revisionId) {
      effects.push("activate");
    }
    return activate(revision, deployment);
  };
  const originalVerifier = compute.verifyInitialStateReceipts;
  compute.verifyInitialStateReceipts = async (revision, reference, signal) => {
    await originalVerifier(revision, reference, signal);
    if (revision.id === revisionId) {
      entered.resolve(signal);
      // Deliberately allow a late success after cancellation. The worker, not a cooperative
      // provider or a thrown AbortError in the fixture, must fence all subsequent effects.
      await release.promise;
      if (outcome === "refused") {
        throw new Error("The provider could not verify the import receipts.");
      }
    }
  };

  await makeWorkDue(fixture.pool, { key, state: "queued" });
  let stopping: Promise<void> | undefined;
  try {
    await fixture.startWorker();
    const signal = await entered.reached();
    const claim = await readWork();
    assert.equal(claim.state, "claimed");
    assert.equal(claim.attemptCount, 1);
    const claimToken = required(claim.claimToken);
    assert.deepEqual(effects, [], "this must be the receipt check before repair, not activation");
    assert.equal(signal.aborted, false);

    if (outcome === "healthy") {
      // Observe the same live token advancing in PostgreSQL for more than a full lease.
      // A fresh claim, or a one-off renewal just before entering the provider, cannot pass.
      const initial = required(claim.leaseExpiresAt).getTime();
      let previous = initial;
      let renewals = 0;
      await waitFor(
        "continued lease renewals during the blocked repair receipt read",
        async () => {
          const current = await readWork();
          assert.equal(current.claimToken, claimToken);
          assert.equal(current.attemptCount, 1);
          assert.equal(current.leaseActive, true);
          const expiresAt = required(current.leaseExpiresAt).getTime();
          if (expiresAt > previous) {
            previous = expiresAt;
            renewals++;
          }
          return renewals >= 2 && expiresAt - initial > leaseDurationMs ? true : undefined;
        },
        30_000,
      );
      assert.equal(signal.aborted, false);
    } else if (outcome === "expired" || outcome === "shutdown") {
      if (outcome === "expired") {
        const expired = await expireWorkLease(fixture.pool, { key, state: "claimed", claimToken });
        assert.equal(expired.rowCount, 1);
      } else {
        stopping = fixture.stopWorker();
      }
      // Observe abort before unblocking Compute, and on expiry before asking the worker to
      // stop: neither a late fence before prepare nor the shutdown signal can mask a lost lease.
      await waitFor(
        "receipt verifier cancellation while still blocked",
        () => signal.aborted || undefined,
        leaseDurationMs,
      );
    }
    assert.deepEqual(effects, []);
    release.resolve();
    if (stopping === undefined) {
      await finished.reached();
    }
    await within(stopping ?? fixture.stopWorker(), "the completed repair worker to stop");
    const after = await readWork();
    if (outcome === "healthy") {
      assert.deepEqual(effects, ["prepare", "activate"]);
      assert.equal(after.state, "succeeded");
      assert.equal(after.reasonCode, "REVISION_ALREADY_ACTIVE");
      assert.equal(after.attemptCount, 1);
    } else {
      assert.deepEqual(effects, []);
      if (outcome === "refused") {
        assert.notEqual(after.state, "succeeded");
        assert.notEqual(after.state, "claimed", "the provider refusal settled the attempt");
      } else {
        assert.equal(after.state, "claimed", "an interrupted pass leaves settlement to recovery");
        assert.equal(after.claimToken, claimToken);
        assert.equal(after.attemptCount, 1);
      }
    }
  } finally {
    stopping ??= fixture.stopWorker();
    release.resolve();
    await within(stopping, "the repair worker to stop");
  }
}
