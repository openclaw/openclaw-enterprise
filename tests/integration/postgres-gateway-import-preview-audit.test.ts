import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { request } from "node:http";
import test, { type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import Type from "typebox";
import { Check } from "typebox/value";
import { GatewayImportPreviewResponse, Meta } from "../../packages/contracts/src/api/common.ts";
import { AgentProvisioningResponse } from "../../packages/contracts/src/api/resources.ts";
import type {
  ComputeDriver,
  ComputeImportPreviewEvidence,
} from "../../packages/contracts/src/index.ts";
import { assertApiError } from "../helpers/api-error.ts";
import { authenticatedHeaders } from "../helpers/auth-session.ts";
import { requiresPostgres } from "../helpers/postgres-database.mjs";
import { waitFor } from "../helpers/wait-for.ts";
import { openShellDelivery } from "./postgres-agent-provisioning-dependency-cases.ts";
import { importStorage } from "./postgres-agent-provisioning-import-storage.ts";
import { provisioningFixtureDrivers } from "./postgres-agent-provisioning-fixture.ts";
import { buildSandboxInstallation } from "./sandbox-driver-installation-fixture.ts";
import {
  createFixture,
  createModelSource,
  provisioningError,
  required,
  storedProvisioningCounts,
  type Fixture,
} from "./postgres-agent-provisioning-setup.ts";
import { createRuntimeComputeDriver } from "./postgres-agent-provisioning-transport-fixture.ts";

const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

// Only the external Compute staging boundary is controlled. Recognize exactly
// the small fixture payload and report its empty inventory. No physical archive
// storage, restore, worker dispatch or model call is under test.
function auditStaging(payload: Buffer): NonNullable<ComputeDriver["importPreview"]> {
  const empty = sha("[]");
  return {
    async reserve(target) {
      const until = new Date(Date.now() + 60_000).toISOString();
      return {
        status: "ready",
        reservation: {
          ...target,
          restoreId: randomUUID(),
          imageDigest: "sha256:" + sha("fixture image"),
          expiresAt: until,
          stagingRetainedUntil: until,
          maxUploadBytes: payload.length,
        },
      };
    },
    async stage(reservation, archive, authorize, signal) {
      await authorize();
      const hash = createHash("sha256");
      let length = 0;
      for await (const bytes of archive) {
        signal.throwIfAborted();
        length += bytes.length;
        assert.ok(length <= payload.length);
        hash.update(bytes);
      }
      const archiveDigest = hash.digest("hex");
      assert.equal(length, payload.length);
      assert.ok(archiveDigest === sha(payload));
      return {
        status: "ready",
        evidence: {
          reservation,
          archiveDigest,
          inventory: [],
          inventoryDigest: empty,
          report: [],
          preferences: {},
          sourceReview: {
            version: 1,
            sha256: empty,
            excludedMetadata: 0,
            excludedRows: { agent: 0, shared: 0 },
          },
        },
      };
    },
    async read() {
      throw new Error("Unexpected preview-read request");
    },
    async discard() {
      /* The fixture retains no staged object. */
    },
  };
}

async function createPreview(
  fixture: Fixture,
  namespaceId: string,
  sourceId: string,
  payload: Buffer,
) {
  const address = await fixture.app.listen({ host: "127.0.0.1", port: 0 });
  const headers = authenticatedHeaders(fixture.session);
  const url = new URL(`/namespaces/${namespaceId}/agents/import-preview`, address);
  let released = false;
  const response = await new Promise<{ status: number; body: unknown }>((resolve, reject) => {
    const req = request(
      url,
      {
        method: "POST",
        agent: false,
        signal: AbortSignal.timeout(10_000),
        headers: {
          ...headers,
          host: new URL(required(fixture.session.origin)).host,
          "content-type": "application/gzip",
          "content-length": payload.length,
          expect: "100-continue",
          "x-occ-import-metadata": Buffer.from(
            JSON.stringify({ name: "Audit preview", model: "openai/gpt-5.1", sourceId }),
          ).toString("base64url"),
        },
      },
      async (res) => {
        try {
          let body = "";
          for await (const part of res) {
            body += String(part);
            assert.ok(body.length <= 65536);
          }
          resolve({ status: required(res.statusCode), body: JSON.parse(body) as unknown });
        } catch (error) {
          reject(error);
        } finally {
          req.destroy();
        }
      },
    );
    req.on("information", (info) => {
      if (info.statusCode !== 103) {
        return;
      }
      if (released || info.headers["x-occ-import-ready"] !== "reserved") {
        req.destroy(new Error("Unexpected preview readiness signal"));
        return;
      }
      released = true;
      req.end(payload);
    });
    req.once("error", reject);
    req.flushHeaders();
  });
  assert.equal(response.status, 201);
  assert.equal(released, true);
  const envelope = Type.Object({ data: GatewayImportPreviewResponse, meta: Meta });
  assert.ok(Check(envelope, response.body));
  return response.body;
}

test(
  "creating a Gateway preview audits the Namespace and retains Agent-create authorization",
  { ...requiresPostgres, timeout: 60_000 },
  async (t) => {
    const payload = gzipSync("synthetic preview for audit attribution");
    const backend = await importStorage(t);
    const openShell = await openShellDelivery(t, true);
    const compute = Object.assign(createRuntimeComputeDriver(openShell), {
      importPreview: auditStaging(payload),
      async selectInitialStateWorkspace(): Promise<never> {
        throw new Error("Unexpected Apply");
      },
      async verifyInitialStateReceipts(): Promise<never> {
        throw new Error("Unexpected restore");
      },
    });
    const fixture = await createFixture(t, {
      openShell,
      computeDriver: compute,
      configurationDriver: backend.driver,
    });
    const { id: namespaceId } = await fixture.bootstrapNamespace();
    backend.bind(namespaceId);
    const actorId = await fixture.administratorPrincipalId();
    const sourceId = await createModelSource(fixture, namespaceId, "openai");
    const installation = required(await fixture.state.loadInstallation());
    const { data, meta } = await createPreview(fixture, namespaceId, sourceId, payload);
    const { previewId } = data;
    assert.ok(
      data.namespaceId === namespaceId && data.actorId === actorId && data.sourceId === sourceId,
    );
    const frozen = required(
      await fixture.state.read((view) =>
        view.provisioning.findGatewayImportPreview({
          installationId: installation.id,
          namespaceId,
          actorId,
          previewId,
        }),
      ),
    );
    assert.ok(frozen.archiveDigest === sha(payload) && frozen.sourceId === sourceId);
    const agents = await fixture.pool.query("SELECT id FROM occ.agents WHERE namespace_id=$1", [
      namespaceId,
    ]);
    assert.equal(agents.rowCount, 0);

    // Read the committed mutation, not the asynchronous HTTP access observation.
    // Do not filter on the expected resource kind: inspect the old row on red.
    const event = await waitFor("the committed preview mutation audit", async () => {
      const result = await fixture.pool.query<{
        actor_id: string;
        resource_id: string;
        resource_kind: string;
        preview_id: string;
        authorization: {
          action: string;
          principalId: string;
          resource: { kind: string; id: string; namespaceId: string };
        };
      }>(
        `SELECT actor_id,resource_id,resource_kind,details->>'previewId' AS preview_id,
          details->'__occAuditMetadata'->'authorization' AS authorization
         FROM occ.audit_events WHERE namespace_id=$1 AND kind='mutation' AND outcome='success'
           AND action='openclaw.agents.import_preview.create'
           AND details->'__occAuditMetadata'->>'requestId'=$2`,
        [namespaceId, meta.requestId],
      );
      if (result.rows.length === 0) {
        return undefined;
      }
      assert.equal(result.rows.length, 1);
      return result.rows[0];
    });
    assert.ok(
      event.actor_id === actorId &&
        event.resource_id === namespaceId &&
        event.preview_id === previewId,
    );
    assert.equal(event.authorization.action, "create");
    assert.ok(event.authorization.principalId === actorId);
    assert.deepEqual(event.authorization.resource, { kind: "agent", id: namespaceId, namespaceId });
    assert.equal(event.resource_kind, "namespace");
  },
);

test(
  "a Gateway preview follows the configured Sandbox registration across cold restarts",
  { ...requiresPostgres, timeout: 60_000 },
  async (t: TestContext) => {
    const payload = gzipSync("synthetic registration review");
    const backend = await importStorage(t);
    const original = await openShellDelivery(t, true);
    const staged = auditStaging(payload);
    let evidence: ComputeImportPreviewEvidence | undefined;
    const read = t.mock.fn(async () => ({
      status: "ready" as const,
      evidence: required(evidence),
    }));
    const select = t.mock.fn(async () => ({ workspaceManifestDigest: sha("empty selection") }));
    const peer: NonNullable<ComputeDriver["importPreview"]> = {
      ...staged,
      async stage(...args) {
        const result = await staged.stage(...args);
        if (result.status === "ready") {
          evidence = result.evidence;
        }
        return result;
      },
      read,
    };
    const computeFor = (runtime: typeof original) =>
      Object.assign(createRuntimeComputeDriver(runtime), {
        importPreview: peer,
        selectInitialStateWorkspace: select,
        async verifyInitialStateReceipts(): Promise<never> {
          throw new Error("Unexpected handoff");
        },
      });
    const fixture = await createFixture(t, {
      openShell: original,
      computeDriver: computeFor(original),
      configurationDriver: backend.driver,
    });
    const { id: ns } = await fixture.bootstrapNamespace();
    backend.bind(ns);
    const sourceId = await createModelSource(fixture, ns, "openai");
    const { data: preview } = await createPreview(fixture, ns, sourceId, payload);
    const path = `/namespaces/${ns}/agents/import-preview/${preview.previewId}`;
    const body = {
      kind: "gatewayImport",
      requestId: "req_" + randomUUID(),
      previewId: preview.previewId,
      inventoryDigest: preview.inventoryDigest,
      optionIds: [],
      development: true,
    };
    const apply = () => fixture.request("POST", `/namespaces/${ns}/agents/provision`, { body });
    const unspent = () =>
      fixture.state.read((s) => s.provisioning.findGatewayImportPreview(preview));
    const frozen = required(await unspent());

    // A different valid backend setting rotates the Installation registration without
    // changing the selected IDs, implementation, actor, Source or staging evidence.
    const settings = buildSandboxInstallation();
    required(settings.backend[0]).configuration.port += 1;
    const other = await openShellDelivery(t, true, undefined, settings);
    const ref = (runtime: typeof original) => required(runtime.sandboxRegistration).ref;
    assert.equal(ref(original).id, ref(other).id);
    assert.equal(ref(original).implementation, ref(other).implementation);
    assert.notEqual(ref(original).configurationId, ref(other).configurationId);
    await fixture.restartApi(
      {},
      provisioningFixtureDrivers({
        openShell: other,
        computeDriver: computeFor(other),
        configurationDriver: backend.driver,
        secretDriver: fixture.secretDriver,
      }),
    );
    const get = await fixture.request("GET", path);
    assertApiError(get, 409, "RESOURCE_CONFLICT");
    assert.equal(provisioningError(get).details?.[0]?.message, "changed");
    const refused = await apply();
    assertApiError(refused, 409, "RESOURCE_CONFLICT");
    assert.match(provisioningError(refused).message, /destination changed/i);
    assert.equal(read.mock.callCount(), 0);
    assert.equal(select.mock.callCount(), 0);
    assert.deepEqual(await unspent(), frozen);
    assert.deepEqual(await storedProvisioningCounts(fixture.pool, ns), { jobs: 0, agents: 0 });

    // Reload the original file, producing new Driver instances with the same durable
    // owner identity. No re-capture, policy change or worker execution is necessary.
    const restored = await openShellDelivery(t, true);
    assert.deepEqual(ref(restored), ref(original));
    assert.notEqual(restored.sandboxDriver, original.sandboxDriver);
    await fixture.restartApi(
      {},
      provisioningFixtureDrivers({
        openShell: restored,
        computeDriver: computeFor(restored),
        configurationDriver: backend.driver,
        secretDriver: fixture.secretDriver,
      }),
    );
    // Recreate the previous persisted encoding at the verified-metadata boundary.
    // There is no private staging behind this historical row. Neither route may
    // consult Compute to upgrade it, rewrite it, or spend it.
    const {
      sandbox: { id, implementation },
      sourceBindingDigest,
    } = required(evidence).reservation;
    const oldDigest = sha(JSON.stringify({ sandbox: { id, implementation }, sourceBindingDigest }));
    assert.notEqual(frozen.destinationBindingDigest, oldDigest);
    const legacy = {
      ...frozen,
      previewId: randomUUID(),
      restoreId: randomUUID(),
      destinationBindingDigest: oldDigest,
    };
    await fixture.state.transact((s) => s.provisioning.insertGatewayImportPreview(legacy));
    const legacyGet = await fixture.request(
      "GET",
      `/namespaces/${ns}/agents/import-preview/${legacy.previewId}`,
    );
    assertApiError(legacyGet, 409, "RESOURCE_CONFLICT");
    assert.equal(provisioningError(legacyGet).details?.[0]?.message, "changed");
    const legacyApply = await fixture.request("POST", `/namespaces/${ns}/agents/provision`, {
      body: { ...body, requestId: "req_" + randomUUID(), previewId: legacy.previewId },
    });
    assertApiError(legacyApply, 409, "RESOURCE_CONFLICT");
    assert.match(provisioningError(legacyApply).message, /destination changed/i);
    assert.equal(read.mock.callCount(), 0);
    assert.equal(select.mock.callCount(), 0);
    assert.deepEqual(
      await fixture.state.read((s) => s.provisioning.findGatewayImportPreview(legacy)),
      legacy,
    );
    assert.deepEqual(await storedProvisioningCounts(fixture.pool, ns), { jobs: 0, agents: 0 });

    const current = await fixture.requestChecked(
      Type.Object({ data: GatewayImportPreviewResponse, meta: Meta }),
      "GET",
      path,
    );
    assert.equal(current.status, 200);
    assert.deepEqual(current.data, preview);
    const admitted = await apply();
    assert.equal(admitted.status, 202);
    const handle = fixture.readResponse(AgentProvisioningResponse, admitted).data.provisioning;
    fixture.cancelQueuedWorkAtTeardown(handle.workId, "Registration case complete");
    assert.equal(await unspent(), undefined);
    const replay = await apply();
    assert.equal(replay.status, 202);
    assert.deepEqual(
      fixture.readResponse(AgentProvisioningResponse, replay).data.provisioning,
      handle,
    );
    assert.equal(read.mock.callCount(), 1);
    assert.equal(select.mock.callCount(), 1);
    assert.deepEqual(await storedProvisioningCounts(fixture.pool, ns), { jobs: 1, agents: 0 });
  },
);
