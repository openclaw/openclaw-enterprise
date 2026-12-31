import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { request } from "node:http";
import test from "node:test";
import { gzipSync } from "node:zlib";
import Type from "typebox";
import { Check } from "typebox/value";
import { GatewayImportPreviewResponse, Meta } from "../../packages/contracts/src/api/common.ts";
import type { ComputeDriver } from "../../packages/contracts/src/index.ts";
import { authenticatedHeaders } from "../helpers/auth-session.ts";
import { requiresPostgres } from "../helpers/postgres-database.mjs";
import { waitFor } from "../helpers/wait-for.ts";
import { openShellDelivery } from "./postgres-agent-provisioning-dependency-cases.ts";
import { importStorage } from "./postgres-agent-provisioning-import-storage.ts";
import { createFixture, createModelSource, required } from "./postgres-agent-provisioning-setup.ts";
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
    const { data, meta } = response.body;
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
