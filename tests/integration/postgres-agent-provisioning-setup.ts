import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { type TestContext } from "node:test";
import pg from "pg";
import Type from "typebox";
import { Check } from "typebox/value";
import { ErrorResponse } from "../../packages/contracts/src/api/common.ts";
import {
  AgentProvisioningResponse,
  CredentialSourceResponse,
  IAMAccessBindingResponse,
  IAMRoleResponse,
} from "../../packages/contracts/src/api/resources.ts";
import type {
  AgentProvisioningStatusWire,
  ComputeDriver,
  ProvisionAgentBody,
} from "../../packages/contracts/src/index.ts";
import {
  gatewayImportDestinationBinding,
  gatewayImportDestinationDigest,
  requireGatewayImportSource,
} from "../../packages/occ/src/gateway-import-destination.ts";
import type {
  AgentProvisioningRecord,
  PostgresPlatformState,
  WorkClaim,
} from "../../packages/occ/src/index.ts";

import { signInToControllerApp as signInAccount } from "../helpers/auth-session.ts";
import {
  ensureDevelopmentBootstrap,
  privateBootstrapDirectory,
} from "../helpers/bootstrap-installation.mjs";
import { createTestConfigurationDriver } from "../helpers/configuration-driver.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import { createTestKubernetesComputeDriver } from "../helpers/kubernetes-compute.ts";
import { databaseUrl } from "../helpers/postgres-database.mjs";
import { createProvisioningFixture } from "./postgres-agent-provisioning-fixture.ts";
import { createRuntimeComputeDriver } from "./postgres-agent-provisioning-transport-fixture.ts";

export type Fixture = Awaited<ReturnType<typeof createProvisioningFixture>>;
type BootstrapOptions = {
  databaseUrl: string;
  directory: string;
  email: string;
  password: string;
  authSecret: string;
  authBaseURL: string;
  agentDomain: string;
  installationName: string;
  environment: NodeJS.ProcessEnv;
};
const bootstrapDirectory: (context: TestContext, prefix: string) => Promise<string> =
  privateBootstrapDirectory;
const bootstrap: (context: TestContext, options: BootstrapOptions) => Promise<unknown> =
  ensureDevelopmentBootstrap;
export function handedOff(status: AgentProvisioningStatusWire) {
  const { agentId, configurationId, revisionId } = status;
  assert.ok(agentId, "Provisioning must identify its Agent after handoff");
  assert.ok(configurationId, "Provisioning must identify its Configuration after handoff");
  assert.ok(revisionId, "Provisioning must identify its revision after handoff");
  return { ...status, agentId, configurationId, revisionId };
}

export type FixtureOptions = Parameters<typeof createProvisioningFixture>[1];

export type WorkerEvent = Parameters<NonNullable<FixtureOptions["onWorkerEvent"]>>[0];
export type ProvisioningPhase = AgentProvisioningRecord["completedPhase"];

interface ProvisioningRow {
  work_id: string;
  agent_id: string | null;
  configuration_id: string | null;
  revision_id: string | null;
  status: AgentProvisioningRecord["status"];
  completed_phase: ProvisioningPhase;
  plan: Record<string, unknown>;
  progress: unknown;
}

const effectOwner = Type.Optional(Type.String());
const effectTarget = {
  kind: Type.Union([Type.Literal("configuration"), Type.Literal("transport")]),
  targetId: Type.String(),
};
const pendingEffectSchema = Type.Object({ ...effectTarget, owner: effectOwner });
const provisioningProgressRow = Type.Object({
  error: Type.Optional(Type.Object({ code: Type.String(), message: Type.String() })),
  pendingEffect: Type.Optional(pendingEffectSchema),
  effectReceipt: Type.Optional(Type.Object({ ...effectTarget, owner: Type.String() })),
  unrecordedConfigurationId: Type.Optional(Type.String()),
});

export function required<T>(value: T, message = "Expected a value"): NonNullable<T> {
  assert.ok(value !== undefined && value !== null, message);
  return value;
}

export function readPendingEffect(value: unknown) {
  assert.ok(Check(pendingEffectSchema, value));
  return value;
}

export function provisioningError(response: { body: unknown }) {
  assert.ok(Check(ErrorResponse, response.body), JSON.stringify(response.body));
  return response.body.error;
}

function requireDatabaseUrl() {
  assert.ok(databaseUrl);
  return databaseUrl;
}

export const adminEmail = "postgres-agent-provisioning-v2@example.test";
export const adminPassword = "postgres-agent-provisioning-password";
const authBaseURL = "https://console.oce.localhost";
const authSecret = "postgres-agent-provisioning-auth-secret-32-bytes";
let bootstrapPromise: Promise<void> | undefined;
type SignIn = typeof signInAccount;
const administratorSessions = new Map<string, ReturnType<SignIn>>();
const uuidV4 = "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
export const identifier = (prefix: string) => new RegExp(`^${prefix}_${uuidV4}$`);
const defaultModel = "codex/gpt-6-astra";

// The bootstrap administrator signs in once per file (and per set of sign-in options): every
// fixture's app reads the same stored session (same database and auth secret). No test ends it,
// and a revoked administrator binding is restored at teardown. Any other account or password
// signs in on every call.
const signInToControllerApp: SignIn = (app, credentials, ...options) => {
  if (credentials.email !== adminEmail || credentials.password !== adminPassword) {
    return signInAccount(app, credentials, ...options);
  }
  const key = JSON.stringify(options);
  const cached = administratorSessions.get(key);
  if (cached !== undefined) {
    return cached;
  }
  const pending = signInAccount(app, credentials, ...options).catch((error: unknown) => {
    administratorSessions.delete(key);
    throw error;
  });
  administratorSessions.set(key, pending);
  return pending;
};

export function requestId() {
  return `req_${randomUUID()}`;
}

export async function createModelSource(
  fixture: Pick<Fixture, "requestChecked">,
  namespaceId: string,
  login: "api_key" | "codex_pat" | "openai" = "api_key",
) {
  const created = await fixture.requestChecked(
    CredentialSourceResponse,
    "POST",
    `/namespaces/${namespaceId}/credential-sources`,
    {
      body: {
        name: "model-api-key",
        type: "static",
        secret: randomUUID(),
        ...(login !== "api_key" && {
          config: { provider_preset: login === "codex_pat" ? "codex-pat" : login },
        }),
      },
    },
  );
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return created.data.id;
}

/** Freeze the same metadata as the producer for an API-enrolled Source. Never read its value. */
export async function importDestinationDigest(
  fixture: Fixture,
  namespaceId: string,
  sourceId: string,
) {
  const source = required(
    await fixture.state.read((view) =>
      view.credentialSources.findCredentialSource(namespaceId, sourceId),
    ),
  );
  assert.equal(source.state, "ready");
  return gatewayImportDestinationDigest(
    gatewayImportDestinationBinding(
      namespaceId,
      requireGatewayImportSource(source),
      required(fixture.sandboxDriver),
    ),
    required(fixture.sandboxRegistration).ref,
  );
}

export function provisioningBody(
  sourceId: string,
  { name, requestId: id }: Pick<Partial<ProvisionAgentBody>, "name" | "requestId"> = {},
) {
  return {
    requestId: id ?? requestId(),
    name: name ?? `Provisioned ${randomUUID().slice(0, 8)}`,
    executionMode: "dedicated",
    development: true,
    configuration: {
      kind: "agent",
      values: createHarnessConfiguration("codex", defaultModel.slice("codex/".length)),
    },
    harnessAuth: { method: "credential_source", sourceId },
    initialWorkspaceFiles: {},
  } satisfies ProvisionAgentBody;
}

export async function requestAcceptedProvisioning(
  fixture: Pick<Fixture, "requestChecked">,
  namespaceId: string,
  sourceId: string,
  overrides: Partial<ProvisionAgentBody> = {},
) {
  const body = { ...provisioningBody(sourceId, overrides), ...overrides };
  const admitted = await fixture.requestChecked(
    AgentProvisioningResponse,
    "POST",
    `/namespaces/${namespaceId}/agents/provision`,
    {
      body,
    },
  );
  assert.equal(admitted.status, 202, JSON.stringify(admitted.body));
  assert.ok(admitted.data.provisioning, JSON.stringify(admitted.body));
  assert.equal(
    admitted.data.provisioning.requestId,
    body.requestId,
    "provisioning must echo the submitted request ID",
  );
  return admitted;
}

export function createProvisioningConfigurationDriver(
  options: Parameters<typeof createTestConfigurationDriver>[0],
) {
  const driver = createTestConfigurationDriver(options);
  const createExact: NonNullable<typeof driver.createExact> = (configuration) =>
    driver.create(configuration);
  const inspectExact: NonNullable<typeof driver.inspectExact> = async (configuration) => {
    try {
      const stored = await driver.read(configuration);
      assert.deepEqual(stored, configuration);
      return stored;
    } catch {
      return undefined;
    }
  };
  return Object.assign(driver, { createExact, inspectExact });
}

export function refuseProvisioningWithoutGatewayRouting(computeDriver: ComputeDriver) {
  const unrouted = createTestKubernetesComputeDriver("compute-provisioning-unrouted", {
    repositoryCredentials: true,
    routed: false,
  });
  computeDriver.validateAgentProvisioning = (input) => unrouted.validateAgentProvisioning(input);
}

async function ensureProvisioningBootstrap(context: TestContext, state: PostgresPlatformState) {
  if ((await state.loadInstallation()) !== undefined) {
    return;
  }
  bootstrapPromise ??= (async () => {
    await bootstrap(context, {
      databaseUrl: requireDatabaseUrl(),
      directory: await bootstrapDirectory(context, "openclaw-agent-provisioning-bootstrap-"),
      email: adminEmail,
      password: adminPassword,
      authSecret,
      authBaseURL,
      agentDomain: "agents.oce.localhost",
      installationName: "Agent provisioning integration",
      environment: { PATH: process.env.PATH },
    });
  })();
  await bootstrapPromise;
}

/** The provisioning jobs and Agents a Namespace holds; a refused request stores neither. */
export async function storedProvisioningCounts(pool: pg.Pool, namespaceId: string) {
  const { rows } = await pool.query<{ jobs: number; agents: number }>(
    `SELECT
     (SELECT count(*)::integer FROM occ.agent_provisioning_work WHERE namespace_id = $1) AS jobs,
     (SELECT count(*)::integer FROM occ.agents WHERE namespace_id = $1) AS agents`,
    [namespaceId],
  );
  assert.ok(rows[0]);
  return rows[0];
}

// The statement every Namespace-first path (Stop, Delete, the provisioning fences and deploy
// admission) uses to take the Namespace lock.
export const namespaceLockStatement =
  /\bFROM occ\.namespaces\s+WHERE id = \$1\b[^;]*\bFOR NO KEY UPDATE\s*$/;

export async function createFixture<
  Compute extends ComputeDriver = ReturnType<typeof createRuntimeComputeDriver>,
>(
  context: TestContext,
  options: Omit<FixtureOptions, "computeDriver"> & { computeDriver?: Compute } = {},
  credentials?: { email: string; password: string; authSecret: string },
) {
  return createProvisioningFixture(context, options, {
    databaseUrl: requireDatabaseUrl(),
    adminEmail: credentials?.email ?? adminEmail,
    adminPassword: credentials?.password ?? adminPassword,
    authBaseURL,
    authSecret: credentials?.authSecret ?? authSecret,
    ensureProvisioningBootstrap,
    signInToControllerApp,
    createRuntimeComputeDriver,
    createProvisioningConfigurationDriver,
    identifier,
    claimProvisioningWork,
  });
}

export async function assertProvisionedSourceAccess(
  fixture: Pick<Fixture, "pool">,
  namespace: { id: string },
  status: AgentProvisioningStatusWire,
  sourceId: string,
) {
  const grants = await fixture.pool.query(
    `SELECT b.resource_id, r.permissions
       FROM occ.iam_access_bindings b
       JOIN occ.agents a ON a.namespace_id = b.namespace_id AND a.service_principal_id = b.identity_subject_id
       JOIN occ.iam_roles r ON r.id = b.role_id AND r.namespace_id = b.namespace_id
      WHERE b.namespace_id = $1 AND a.id = $2 AND b.resource_kind = 'credential_source'`,
    [namespace.id, status.agentId],
  );
  assert.deepEqual(
    grants.rows.map((row) => row.resource_id),
    [sourceId],
  );
  assert.ok(
    grants.rows[0].permissions.some(
      (p: { action: string; resourceKind: string }) =>
        p.action === "operate" && p.resourceKind === "credential_source",
    ),
  );
  const configuration = await fixture.pool.query<{ generation: number | string }>(
    "SELECT generation FROM occ.configurations WHERE namespace_id = $1 AND id = $2",
    [namespace.id, status.configurationId],
  );
  assert.equal(Number(required(configuration.rows[0]).generation), 1);
}

export async function provisioningRow(pool: pg.Pool, namespaceId: string, requestId: string) {
  const result = await pool.query<ProvisioningRow>(
    "SELECT * FROM occ.agent_provisioning_work WHERE namespace_id = $1 AND request_id = $2",
    [namespaceId, requestId],
  );
  assert.equal(result.rowCount, 1, "provisioning admission must persist one request record");
  const row = result.rows[0];
  assert.ok(row);
  assert.ok(typeof row.plan === "object" && row.plan !== null && !Array.isArray(row.plan));
  assert.ok(Check(provisioningProgressRow, row.progress));
  return { ...row, progress: row.progress };
}

// With ifQueued, work that is no longer queued is left alone and returns undefined.
export function claimProvisioningWork(pool: pg.Pool, workId: string): Promise<WorkClaim>;
export function claimProvisioningWork(
  pool: pg.Pool,
  workId: string,
  options: { ifQueued: boolean },
): Promise<WorkClaim | undefined>;
export async function claimProvisioningWork(
  pool: pg.Pool,
  workId: string,
  { ifQueued = false }: { ifQueued?: boolean } = {},
): Promise<WorkClaim | undefined> {
  const claimToken = randomUUID();
  const claimed = await pool.query<{ idempotency_key: string }>(
    `UPDATE occ.controller_work
     SET state = 'claimed',
         attempt_count = attempt_count + 1,
         claim_token = $2::uuid,
         lease_expires_at = clock_timestamp() + interval '10 minutes',
         updated_at = clock_timestamp()
     WHERE idempotency_key = $1
       AND work_kind = 'provisioning'
       AND state = 'queued'
     RETURNING idempotency_key`,
    [workId, claimToken],
  );
  if (ifQueued && claimed.rowCount === 0) {
    return undefined;
  }
  assert.equal(claimed.rowCount, 1, "test must claim the exact queued provisioning work");
  return { idempotencyKey: workId, claimToken };
}

export async function admitProvisioning(
  fixture: Pick<Fixture, "bootstrapNamespace" | "requestChecked">,
) {
  const namespace = await fixture.bootstrapNamespace();
  const sourceId = await createModelSource(fixture, namespace.id);
  const admitted = await requestAcceptedProvisioning(fixture, namespace.id, sourceId);
  const provisioning = admitted.data.provisioning;
  assert.ok(provisioning.requestId);
  return { namespace, provisioning: { ...provisioning, requestId: provisioning.requestId } };
}

export async function grantProvisioningAuditRead(
  fixture: Fixture,
  namespaceId: string,
  agentIds: readonly string[],
) {
  const subjectId = await fixture.administratorPrincipalId();
  const iam = `/namespaces/${namespaceId}/iam`;
  const role = await fixture.requestChecked(IAMRoleResponse, "POST", `${iam}/roles`, {
    body: { permissions: [{ action: "read_audit", resourceKind: "agent" }] },
  });
  assert.equal(role.status, 201);
  for (const resourceId of agentIds) {
    const binding = await fixture.requestChecked(
      IAMAccessBindingResponse,
      "POST",
      `${iam}/access-bindings`,
      {
        body: {
          subjectKind: "identity",
          subjectId,
          roleId: role.data.id,
          resourceKind: "agent",
          resourceId,
        },
      },
    );
    assert.equal(binding.status, 201);
  }
  return subjectId;
}
