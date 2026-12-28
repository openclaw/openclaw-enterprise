import type { FrozenGatewayImportPreview } from "../../packages/occ/src/index.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  AgentProvisioningResponse,
  AgentProvisioningStatusResponse,
} from "../../packages/contracts/src/api/resources.ts";
import { assertApiError } from "../helpers/api-error.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import { callbackGate, waitFor, within } from "../helpers/wait-for.ts";
import {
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
      assert.deepEqual(await binding(), {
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
      assert.deepEqual(await binding(), {
        status: "held",
        firstRevisionId: revisionId,
        deadlineAt: preview.stagingRetainedUntil,
        initialState,
      });
      // Let the real database deadline pass while reconcile is stopped. The reservation
      // stays held; its first revision cannot be prepared, even after restart.
      await waitFor(
        "the job retention deadline",
        async () => {
          const result = await fixture.pool.query<{ expired: boolean }>(
            "SELECT clock_timestamp() >= $1::timestamptz AS expired",
            [preview.stagingRetainedUntil],
          );
          return result.rows[0]?.expired || undefined;
        },
        { timeoutMs: 25_000, intervalMs: 100 },
      );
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
