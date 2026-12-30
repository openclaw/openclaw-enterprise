import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import type { Client } from "pg";

import { gatewayImportRequest } from "../../packages/occ/src/gateway-import.ts";
import { PostgresPlatformState, PostgresWorkQueue } from "../../packages/occ/src/index.ts";
import { withPool } from "./postgres-database.mjs";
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
       (id,namespace_id,name,type,config,state,created_at,token_service_instance_id)
     SELECT $1,$2,'Model Source','static','{"provider_preset":"openai"}','ready',now(),id
     FROM occ.token_service_instances WHERE installation_id=$3`,
    [source, namespaceId, installation],
  );
  const configuration = { kind: "agent", values: createHarnessConfiguration("openclaw", "gpt-5") };
  const inventoryDigest = "a".repeat(64);
  const archiveDigest = "b".repeat(64);
  const imageDigest = "sha256:" + "c".repeat(64);
  const now = Date.now();
  const hour = 3_600_000;
  const retainedUntil = new Date(now + 24 * hour);
  const previewId = `preview:${randomUUID()}`;
  const spentId = `preview:${randomUUID()}`;
  // Historical Kubernetes staging handles consist of the owner-scoped ledger name and its UID.
  // These are fixture pins, not a ledger or proof of physical cleanup.
  const historicalPreview = (id: string, expires: Date, consumed: Date | null) => {
    const ownerHash = createHash("sha256")
      .update(JSON.stringify([installation, namespaceId, actor, id]))
      .digest("hex")
      .slice(0, 32);
    return { id, restore: `oce-import-${ownerHash}-${randomUUID()}`, expires, consumed };
  };
  const live = historicalPreview(previewId, new Date(now + hour), null);
  const spent = historicalPreview(spentId, new Date(now - hour), new Date(now - 2 * hour));
  const insertPreview = (row: typeof live, client = app) =>
    client.query(
      `INSERT INTO occ.gateway_import_previews
         (installation_id,namespace_id,actor_id,preview_id,restore_id,consumed_at,expires_at,
          staging_retained_until,name,configuration,source_id,compute_id,compute_implementation,
          inventory_digest,archive_digest,image_digest)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,'Imported Agent',$9,$10,'compute','kubernetes-local',$11,$12,$13)`,
      [
        installation,
        namespaceId,
        actor,
        row.id,
        row.restore,
        row.consumed,
        row.expires,
        retainedUntil,
        configuration,
        source,
        inventoryDigest,
        archiveDigest,
        imageDigest,
      ],
    );
  await insertPreview(live);
  await insertPreview(spent);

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
          restoreId: spent.restore,
          inventoryDigest,
          archiveDigest,
          imageDigest,
          computeImplementation: "kubernetes-local",
          workspaceManifestDigest: "d".repeat(64),
          deadlineAt: retainedUntil.toISOString(),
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
  // Compare all original values as PostgreSQL text, including timestamp precision that
  // pg's JS Date decoder would discard. The new column is the only allowed difference.
  const previews = async (client: Client, predecessor: boolean) =>
    (
      await client.query<{ preview: string }>(
        `SELECT (${predecessor ? `to_jsonb(p) || '{"destination_binding_digest":null}'::jsonb` : "to_jsonb(p)"})::text AS preview
         FROM occ.gateway_import_previews p WHERE namespace_id=$1 ORDER BY preview_id`,
        [namespaceId],
      )
    ).rows;
  const grants = async (client: Client) =>
    (
      await client.query(
        `WITH grants AS (
           SELECT '' AS col, relacl AS acl FROM pg_class WHERE oid='occ.gateway_import_previews'::regclass
           UNION ALL
           SELECT attname, attacl FROM pg_attribute WHERE attrelid='occ.gateway_import_previews'::regclass
         )
         SELECT col, grantor::regrole::text AS grantor, grantee::regrole::text AS grantee,
                privilege_type, is_grantable
         FROM grants CROSS JOIN LATERAL aclexplode(acl) ORDER BY 1,2,3,4,5`,
      )
    ).rows;
  const previousJobs = await jobs();
  const previousPreviews = await previews(app, true);
  const previousGrants = await grants(app);
  assert.equal(previousJobs.length, 1);
  assert.equal(previousPreviews.length, 2);
  assert.ok(previousGrants.length > 0);

  return {
    previewId,
    inventoryDigest,
    async verify({ app: client, applicationUrl }: { app: Client; applicationUrl: string }) {
      // The original staged owner must still be identifiable by every pin, independent
      // of the public reader. An unspent row is live; the spent row is past preview
      // expiry but still within its staging hold. Neither query retires staging.
      for (const row of [live, spent]) {
        const result = await client.query(
          `SELECT consumed_at, expires_at > clock_timestamp() AS live,
                  staging_retained_until > clock_timestamp() AS retained
           FROM occ.gateway_import_previews
           WHERE installation_id=$1 AND namespace_id=$2 AND actor_id=$3 AND preview_id=$4
             AND restore_id=$5 AND archive_digest=$6 AND inventory_digest=$7 AND image_digest=$8
             AND compute_id='compute' AND compute_implementation='kubernetes-local'
             AND expires_at=$9 AND staging_retained_until=$10`,
          [
            installation,
            namespaceId,
            actor,
            row.id,
            row.restore,
            archiveDigest,
            inventoryDigest,
            imageDigest,
            row.expires,
            retainedUntil,
          ],
        );
        assert.deepEqual(result.rows, [
          { consumed_at: row.consumed, live: row === live, retained: true },
        ]);
      }

      const key = { installationId: installation, namespaceId, actorId: actor, previewId };
      await withPool(applicationUrl, async (pool) => {
        const state = new PostgresPlatformState(pool);
        assert.equal(
          await state.read((view) =>
            view.provisioning.findConsumedGatewayImportDigest(namespaceId, workId, source),
          ),
          undefined,
        );
        assert.equal(
          await state.read((view) => view.provisioning.findGatewayImportPreview(key)),
          undefined,
        );
        assert.equal(
          await state.transact((unit) => unit.provisioning.consumeGatewayImportPreview(key)),
          undefined,
        );
      });
      // Use fresh keys so a uniqueness failure cannot masquerade as a binding refusal.
      for (const consumed of [null, new Date()]) {
        const fresh = historicalPreview(`preview:${randomUUID()}`, live.expires, consumed);
        await assert.rejects(insertPreview(fresh, client), {
          code: "23514",
          constraint: "gateway_import_preview_destination_binding",
        });
      }
      assert.deepEqual(await previews(client, false), previousPreviews);
      assert.deepEqual(await jobs(client), previousJobs);
      assert.deepEqual(await grants(client), previousGrants);
    },
  };
}
