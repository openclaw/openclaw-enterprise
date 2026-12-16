import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { SecretDriver } from "../../packages/contracts/src/index.ts";
import { authenticatedHeaders, signInToControllerApp } from "../helpers/auth-session.ts";
import type { loadInstallationFile } from "../helpers/installation-file.ts";
import type { useInstallationSecretDriver } from "../helpers/kubernetes-secret-core.ts";
import type { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { databaseUrl, withPool } from "../helpers/postgres-database.mjs";

export const deploymentPermissions = [
  { action: "deploy", resourceKind: "agent" },
  { action: "manage_policy", resourceKind: "agent" },
  { action: "read", resourceKind: "configuration" },
  { action: "read", resourceKind: "namespace" },
  { action: "read", resourceKind: "sandbox_policy" },
  { action: "update", resourceKind: "sandbox_policy" },
  { action: "operate", resourceKind: "credential_source" },
];
export const liveDeploymentPermissions = [
  ...deploymentPermissions,
  { action: "read", resourceKind: "agent" },
  { action: "create", resourceKind: "credential_source" },
];

// All tests in this file share one disposable PostgreSQL database and its
// occ.controller_work queue. Retire each test's unfinished work on teardown so
// a later test's ControllerWorker never claims an earlier test's orphaned items.
export async function settleNamespaceWork(namespaceIds: readonly string[]): Promise<void> {
  if (!databaseUrl || namespaceIds.length === 0) {
    return;
  }
  await withPool(
    databaseUrl,
    (cleanupPool) =>
      cleanupPool.query(
        `UPDATE occ.controller_work
         SET state = 'failed_permanent',
             completed_at = clock_timestamp(),
             reason_code = 'TEST_FIXTURE_CLEANUP',
             claim_token = NULL,
             lease_expires_at = NULL,
             updated_at = clock_timestamp()
         WHERE namespace_id = ANY($1::text[]) AND state IN ('queued', 'claimed')`,
        [namespaceIds],
      ),
    { max: 1 },
  );
}

export type MemberFixture = Pick<
  Awaited<ReturnType<typeof createPostgresAgentApp>>,
  "app" | "pool" | "inject"
> & {
  namespaceId: string;
};

export async function namespaceMember(
  { app, pool, inject, namespaceId }: MemberFixture,
  name: string,
  permissions: readonly { action: string; resourceKind: string }[],
) {
  const roleId = `role-${randomUUID()}`;
  await pool.query("INSERT INTO occ.iam_roles (id,name,permissions) VALUES ($1,$2,$3::jsonb)", [
    roleId,
    name,
    JSON.stringify(permissions),
  ]);
  const credentials = { email: `member-${randomUUID()}@example.test`, password: randomUUID() };
  const account = await inject("POST", "/api/auth/accounts", { ...credentials, name, roleId });
  assert.equal(account.statusCode, 201, account.body);
  const id: string = account.json().data.principalId;
  await pool.query(
    "INSERT INTO occ.iam_access_bindings (id,namespace_id,identity_subject_id,role_id) VALUES ($1,$2,$3,$4)",
    [`binding-${randomUUID()}`, namespaceId, id, roleId],
  );
  const session = await signInToControllerApp(app, credentials);
  return {
    id,
    headers: { host: new URL(session.origin).host, ...authenticatedHeaders(session) },
  };
}

export async function deployWithTemporaryOperate(members: MemberFixture, agentId: string) {
  const { app, inject, namespaceId } = members;
  const base = `/namespaces/${namespaceId}`;
  const agentPath = `${base}/agents/${agentId}`;
  const { id, headers } = await namespaceMember(
    members,
    "Live deployer",
    liveDeploymentPermissions,
  );
  const operator = await inject(
    "POST",
    `${base}/iam/roles`,
    {
      name: "Temporary Agent operator",
      permissions: [{ action: "operate", resourceKind: "agent" }],
    },
    app,
  );
  assert.equal(operator.statusCode, 201, operator.body);
  const grant = await inject(
    "POST",
    `${base}/iam/access-bindings`,
    {
      subjectKind: "identity",
      subjectId: id,
      roleId: operator.json().data.id,
      resourceKind: "agent",
      resourceId: agentId,
    },
    app,
  );
  assert.equal(grant.statusCode, 201, grant.body);
  const deployed = await app.inject({
    method: "POST",
    url: `${agentPath}/deploy`,
    headers,
    payload: {},
  });
  assert.equal(deployed.statusCode, 202, deployed.body);
  return {
    id,
    deployed,
    async revoke() {
      const revoked = await inject(
        "DELETE",
        `${base}/iam/access-bindings/${grant.json().data.id}`,
        undefined,
        app,
      );
      assert.equal(revoked.statusCode, 204, revoked.body);
      const denied = await app.inject({ method: "POST", url: `${agentPath}/stop`, headers });
      assert.equal(denied.statusCode, 403, denied.body);
      assert.match(denied.json().error.message, /Agent operate/);
    },
  };
}

// When sharing a fixture database, seed the identity a restarted API would read from Kubernetes.
export async function seedTokenServiceStoreIdentity(
  pool: pg.Pool,
  store: SecretDriver,
  installationId: string,
) {
  const result = await pool.query<{ store_identity: string }>(
    "SELECT store_identity FROM occ.token_service_instances WHERE driver_id=$1",
    ["occ"],
  );
  const identity = result.rows[0]?.store_identity;
  if (identity !== undefined) {
    const id = `token-service-store-identity:${store.id}`;
    await store.create({ installationId, id }, identity);
  }
}

export function withInstallationSecret(
  runtime: NonNullable<Awaited<ReturnType<typeof loadInstallationFile>>>,
  driver: ReturnType<typeof useInstallationSecretDriver>["driver"],
) {
  assert.ok(runtime.installation.drivers.secret);
  return {
    ...runtime,
    installation: {
      ...runtime.installation,
      drivers: {
        ...runtime.installation.drivers,
        secret: { ...runtime.installation.drivers.secret, id: driver.id },
      },
    },
    secretDriver: driver,
  };
}
