import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import type { Client } from "pg";

import { gatewayImportRequest } from "../../packages/occ/src/gateway-import.ts";
import { PostgresWorkQueue } from "../../packages/occ/src/index.ts";
import { adminEmail } from "./postgres-platform-state.ts";
import { createHarnessConfiguration } from "./harness-configuration.ts";

// Historical database rows only: the test does not stage an archive or run a worker.
export async function seedLegacyGatewayImport(app: Client, namespaceId: string) {
  const owner = await app.query<{ actor: string; installation: string }>(
    `SELECT i.id AS actor, installation.id AS installation FROM occ.iam_identities i
     JOIN occ."user" u ON u.id = i.subject CROSS JOIN occ.installation installation
     WHERE i.kind = 'principal' AND i.issuer LIKE '%:better-auth' AND u.email = $1`,
    [adminEmail],
  );
  assert.equal(owner.rowCount, 1);
  const { actor, installation } = owner.rows[0]!;
  const source = `cs_${randomUUID()}`;
  await app.query(
    `INSERT INTO occ.token_service_instances(installation_id,id,driver_id,store_identity)
     VALUES($1,$2,'occ-token-service','upgrade-store') ON CONFLICT (installation_id) DO NOTHING`,
    [installation, randomUUID()],
  );
  await app.query(
    `INSERT INTO occ.credential_sources
       (id,namespace_id,name,type,config,owner_capability,state,created_at,token_service_instance_id)
     SELECT $1,$2,'Model Source','static','{"provider_preset":"openai"}','token_service','ready',now(),id
     FROM occ.token_service_instances WHERE installation_id=$3`,
    [source, namespaceId, installation],
  );
  const configuration = { kind: "agent", values: createHarnessConfiguration("openclaw", "gpt-5") };
  const inventoryDigest = "a".repeat(64);
  const archiveDigest = "b".repeat(64);
  const imageDigest = "sha256:" + "c".repeat(64);
  const deadline = new Date(Date.now() + 3_600_000);
  const previewId = `preview:${randomUUID()}`;
  const spentId = `preview:${randomUUID()}`;
  const restoreId = randomUUID();
  const insertPreview = (id: string, restore: string, consumed: Date | null, client = app) =>
    client.query(
      `INSERT INTO occ.gateway_import_previews
         (installation_id,namespace_id,actor_id,preview_id,restore_id,consumed_at,expires_at,
          staging_retained_until,name,configuration,source_id,compute_id,compute_implementation,
          inventory_digest,archive_digest,image_digest)
       VALUES($1,$2,$3,$4,$5,$6,$7,$7,'Imported Agent',$8,$9,'compute','kubernetes-local',$10,$11,$12)`,
      [
        installation,
        namespaceId,
        actor,
        id,
        restore,
        consumed,
        deadline,
        configuration,
        source,
        inventoryDigest,
        archiveDigest,
        imageDigest,
      ],
    );
  await insertPreview(previewId, randomUUID(), null);
  await insertPreview(spentId, restoreId, new Date());

  // In 0166, Apply spent a preview and saved its restore plan on an independently owned job.
  const requestId = `req_${randomUUID()}`;
  const { fingerprint } = gatewayImportRequest({
    kind: "gatewayImport",
    namespaceId,
    requestId,
    previewId: spentId,
    inventoryDigest,
    optionIds: [],
    development: true,
  });
  const workId = `agent-provisioning:${createHash("sha256")
    .update(`${namespaceId}\0${actor}\0${requestId}`)
    .digest("hex")
    .slice(0, 32)}`;
  await new PostgresWorkQueue(app).enqueue({
    kind: "provisioning",
    namespaceId,
    idempotencyKey: workId,
    actorId: actor,
  });
  await app.query(
    `INSERT INTO occ.agent_provisioning_work
       (work_id,namespace_id,actor_id,request_id,request_fingerprint,status,completed_phase,
        plan,progress,created_at,updated_at)
     VALUES($1,$2,$3,$4,$5,'queued','admitted',$6,'{}',now(),now())`,
    [
      workId,
      namespaceId,
      actor,
      requestId,
      fingerprint,
      {
        name: "Imported Agent",
        configuration,
        harnessAuth: { method: "credential_source", sourceId: source },
        executionMode: "dedicated",
        development: true,
        gatewayManagedMode: true,
        drivers: {
          compute: "compute",
          configuration: "configuration",
          configurationImplementation: "occ/kubernetes-configmap",
          iam: "native-iam",
        },
        gatewayRestore: {
          previewId: spentId,
          restoreId,
          inventoryDigest,
          archiveDigest,
          imageDigest,
          computeImplementation: "kubernetes-local",
          workspaceManifestDigest: "d".repeat(64),
          deadlineAt: deadline.toISOString(),
        },
      },
    ],
  );
  const jobs = async (client = app) =>
    (
      await client.query(
        `SELECT to_jsonb(p) AS job, to_jsonb(w) AS work FROM occ.agent_provisioning_work p
         JOIN occ.controller_work w ON w.idempotency_key=p.work_id WHERE p.namespace_id=$1`,
        [namespaceId],
      )
    ).rows;
  const previews = async (client = app) =>
    (
      await client.query("SELECT * FROM occ.gateway_import_previews WHERE namespace_id=$1", [
        namespaceId,
      ])
    ).rows;
  const previousJobs = await jobs();
  const previousPreviews = await previews();
  assert.equal(previousJobs.length, 1);
  assert.equal(previousPreviews.length, 2);
  const spent = previousPreviews.find((row) => row.preview_id === spentId);
  assert.ok(spent?.consumed_at);

  return {
    previewId,
    inventoryDigest,
    async verify(client = app) {
      assert.deepEqual(await jobs(client), previousJobs);
      assert.deepEqual(await previews(client), [{ ...spent, destination_binding_digest: null }]);
      // A stale writer cannot create an unbound preview, not even an already consumed one.
      for (const consumed of [null, new Date()]) {
        await assert.rejects(insertPreview(previewId, randomUUID(), consumed, client), {
          code: "23514",
          constraint: "gateway_import_preview_destination_binding",
        });
      }
    },
  };
}
