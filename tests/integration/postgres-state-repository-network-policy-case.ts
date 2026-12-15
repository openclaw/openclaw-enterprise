import { SlackChannelDriver } from "../../apps/controller/src/drivers/channel/slack.ts";
import { OCCTokenServiceDriver } from "../../apps/controller/src/drivers/token-service/occ/driver.ts";
import pg from "pg";
import { insertRetiredRevision } from "../helpers/postgres-retired-revision.ts";
import { waitFor } from "../helpers/wait-for.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import {
  admitRepositoryNetworkPolicy,
  type AgentRevision,
  type AgentRevisionSummaryWire,
  type RepositoryNetworkGrant,
  type SandboxNetworkGrant,
  type SandboxPolicy,
  type SandboxPolicyApplication,
  type SandboxPolicySnapshot,
} from "../../packages/contracts/src/index.ts";
import {
  InMemoryPlatformState,
  RetiredRevisionError,
  ScopeViolationError,
  type PlatformStateStore,
} from "../../packages/occ/src/index.ts";
import { seedPlatformState } from "../conformance/platform-state-contract-fixture.ts";
import { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";

type PolicyApp = Awaited<ReturnType<typeof createPostgresAgentApp>>;

function storedRevisionWriter(pool: PolicyApp["pool"], originalId: string) {
  return (candidate: Pick<AgentRevision, "id" | "revision">, spec: Record<string, unknown>) =>
    pool.query(
      `INSERT INTO occ.agent_revisions
        (id,namespace_id,agent_id,revision_number,backend_id,admitted_spec,gateway_managed_mode,
         admitted_at)
       SELECT $1,namespace_id,agent_id,$2,backend_id,
         admitted_spec || $3::jsonb,gateway_managed_mode,now()
       FROM occ.agent_revisions WHERE id=$4`,
      [candidate.id, candidate.revision, JSON.stringify(spec), originalId],
    );
}

function snapshotPolicy(grants: readonly RepositoryNetworkGrant[]) {
  const ceiling = grants.map(({ repository, access }) => ({ repository, access }));
  return admitRepositoryNetworkPolicy(grants, ceiling)!;
}

async function verifyLiveApplicationSnapshot(
  state: PlatformStateStore,
  namespaceId: string,
  agentId: string,
  revisionId: string,
): Promise<void> {
  const readPolicy = () => state.read((view) => view.sandboxPolicies.find(namespaceId, agentId));
  const savePolicy = (policy: SandboxPolicy) =>
    state.transact((unit) => unit.sandboxPolicies.save(policy, policy.version));
  const original = await readPolicy();
  const revision = await state.read((view) =>
    view.revisions.findRevision(namespaceId, agentId, revisionId),
  );
  assert.ok(original);
  assert.ok(revision);
  assert.equal(original.repositoryNetworkPolicy, undefined);
  assert.equal(revision.sandboxPolicy?.repositoryNetworkPolicy, undefined);

  const application: SandboxPolicyApplication = {
    id: randomUUID(),
    revisionId,
    policyVersion: original.version,
    snapshot: {
      driverId: "test-sandbox",
      implementation: "test",
      version: original.version,
      defaults: {},
      additions: original.additions,
    },
    state: "pending",
    requestedBy: "test-administrator",
    requestedAt: new Date().toISOString(),
  };

  // An explicit deny-all list in the application alone must require a new deployment.
  const denyAll = snapshotPolicy([]);
  await assert.rejects(
    savePolicy({
      ...original,
      application: {
        ...application,
        snapshot: { ...application.snapshot, repositoryNetworkPolicy: denyAll },
      },
    }),
    ScopeViolationError,
  );
  assert.deepEqual(await readPolicy(), original);

  // The same application can settle when its snapshot carries ordinary network policy.
  const pending = { ...original, application };
  assert.deepEqual(await savePolicy(pending), pending);
  const providerVersion = "sandbox-policy-version-1";
  const applied: SandboxPolicy = {
    ...pending,
    application: { ...application, state: "applied", providerVersion },
    applied: {
      revisionId,
      policyVersion: original.version,
      providerVersion,
      appliedAt: new Date().toISOString(),
    },
  };
  assert.deepEqual(await savePolicy(applied), applied);
  assert.deepEqual(await readPolicy(), applied);
}

function protectedSuccessor(
  revision: Omit<AgentRevision, "executionAdmission">,
  installationId: string,
) {
  const id = `rev_${randomUUID()}`;
  assert.ok(revision.sandboxDriverId);
  return {
    ...revision,
    id,
    revision: revision.revision + 1,
    executionAdmission: { version: 3, mode: "protected" } as const,
    egressPlan: {
      id: "repository-policy-protected-plan",
      generation: 1,
      execution: {
        installationId,
        namespaceId: revision.namespaceId,
        agentId: revision.agentId,
        revisionId: id,
        servicePrincipalId: revision.servicePrincipalId,
        executionId: randomUUID(),
      },
      sandboxDriverId: revision.sandboxDriverId,
      egressDriverId: "test-egress",
      driver: {
        id: "test-egress",
        implementation: "test",
        configurationId: "a".repeat(64),
      },
      routes: [],
    },
  };
}

export async function verifyMemoryRepositoryPolicyPersistence(): Promise<void> {
  const state = new InMemoryPlatformState();
  const { installation, namespace, agent, revision } = await seedPlatformState(state);
  await verifyLiveApplicationSnapshot(state, namespace.id, agent.id, revision.id);

  const nextRevision = { ...revision, id: `rev_${randomUUID()}`, revision: revision.revision + 1 };
  const denyAll = snapshotPolicy([]);
  const original = await state.read((view) => view.sandboxPolicies.find(namespace.id, agent.id));
  assert.ok(original);
  const { application: _application, ...current } = original;
  const desired = { ...current, version: original.version + 1, repositoryNetworkPolicy: [] };
  const snapshot = {
    driverId: "test-sandbox",
    implementation: "test",
    version: desired.version,
    defaults: {},
    additions: [],
    repositoryNetworkPolicy: denyAll,
  };
  assert.deepEqual(
    await state.transact((unit) => unit.sandboxPolicies.save(desired, original.version)),
    desired,
  );

  // A stopped Agent's deny-all policy cannot be reset by omitting its grants.
  assert.equal(
    await state.transact((unit) =>
      unit.sandboxPolicies.save({ ...current, version: desired.version + 1 }, desired.version),
    ),
    undefined,
  );

  const createRevision = (input: AgentRevision) =>
    state.transact((unit) => unit.revisions.createRevision(input));
  const readRevision = (id: string) =>
    state.read((view) => view.revisions.findRevision(namespace.id, agent.id, id));

  // An empty grant list still requires a scoped snapshot and enforcement.
  await assert.rejects(createRevision(nextRevision), ScopeViolationError);
  assert.equal(await readRevision(nextRevision.id), undefined);
  const scoped = { ...nextRevision, sandboxDriverId: snapshot.driverId, sandboxPolicy: snapshot };
  const created = await createRevision(scoped);
  assert.deepEqual(await readRevision(scoped.id), created);
  assert.deepEqual(created.sandboxPolicy?.repositoryNetworkPolicy, denyAll);

  const protectedRevision = protectedSuccessor(scoped, installation.id);
  await assert.rejects(
    // @ts-expect-error An untyped caller can submit a retired admission.
    createRevision(protectedRevision),
    ScopeViolationError,
  );
  assert.equal(await readRevision(protectedRevision.id), undefined);
}

export async function persistRepositoryNetworkPolicy(t: TestContext): Promise<void> {
  const { deployAgent, inject, state, pool } = await createPostgresAgentApp(t, {
    label: "repository-network-policy",
    authSecret: "repository-network-policy-fixture-session-secret",
  });
  const live = await deployAgent("Live sandbox policy");
  await verifyLiveApplicationSnapshot(state, live.namespace.id, live.agent.id, live.revision.id);
  const installation = await state.loadInstallation();
  assert.ok(installation);
  const livePath = `/namespaces/${live.namespace.id}/agents/${live.agent.id}`;
  // A retired snapshot occupies its original position even though its settings
  // must no longer be served to the Console or used to admit a successor.
  const retiredId = await insertRetiredRevision(pool, live.revision.id);
  await assert.rejects(
    state.read((view) => view.revisions.findRevision(live.namespace.id, live.agent.id, retiredId)),
    RetiredRevisionError,
  );
  const detail = await inject("GET", `${livePath}/revisions/${retiredId}`);
  assert.equal(detail.statusCode, 200, detail.body);
  const { createdAt, ...metadata } = detail.json().data;
  assert.deepEqual(metadata, {
    id: retiredId,
    namespaceId: live.namespace.id,
    agentId: live.agent.id,
    revision: 2,
    development: live.revision.development,
    backendId: live.revision.backendId,
    configurationReadError: { code: "SAVED_CONFIGURATION_UNREADABLE", field: "configuration" },
  });
  // Read access can still target the exact historical record.
  const iam = `/namespaces/${live.namespace.id}/iam`;
  const role = await inject("POST", `${iam}/roles`, {
    name: "Revision history reader",
    permissions: [{ action: "read", resourceKind: "agent_revision" }],
  });
  assert.equal(role.statusCode, 201, role.body);
  const binding = await inject("POST", `${iam}/access-bindings`, {
    subjectKind: "identity",
    subjectId: live.agent.servicePrincipalId,
    roleId: role.json().data.id,
    resourceKind: "agent_revision",
    resourceId: retiredId,
  });
  assert.equal(binding.statusCode, 201, binding.body);

  const ordinary = await inject("POST", `${livePath}/deploy`, { development: true });
  assert.equal(ordinary.statusCode, 202, ordinary.body);
  const history = await inject("GET", `${livePath}/revisions`);
  assert.equal(history.statusCode, 200, history.body);
  const summaries = history.json().data as AgentRevisionSummaryWire[];
  assert.deepEqual(
    summaries.map(({ id, revision }) => [id, revision]),
    [
      [ordinary.json().data.id, 3],
      [retiredId, 2],
      [live.revision.id, 1],
    ],
  );
  const { id, version, mode } = live.revision.harness;
  assert.equal(summaries[1]?.createdAt, createdAt);
  assert.deepEqual(summaries[1]?.harness, { id, version, mode });
  assert.equal(summaries[1]?.networkProxy, undefined);
  assert.deepEqual(summaries[0]?.harness, live.revision.harness);

  const { namespace, agent, revision } = await deployAgent("Repository network policy");
  const readPolicy = () => state.read((view) => view.sandboxPolicies.find(namespace.id, agent.id));
  const readRevision = (revisionId: string) =>
    state.read((view) => view.revisions.findRevision(namespace.id, agent.id, revisionId));
  const savePolicy = (policy: SandboxPolicy, expectedVersion: number) =>
    state.transact((unit) => unit.sandboxPolicies.save(policy, expectedVersion));
  const original = await readPolicy();
  assert.ok(original);
  assert.equal(Object.hasOwn(original, "repositoryNetworkPolicy"), false);

  const readStoredSpec = async (id: string) => {
    const {
      rows: [row],
    } = await pool.query<{
      admitted_spec: {
        execution_admission: unknown;
        harness_auth: Record<string, unknown>;
        egress_plan?: unknown;
      };
    }>("SELECT admitted_spec FROM occ.agent_revisions WHERE id=$1", [id]);
    assert.ok(row);
    return row.admitted_spec;
  };
  const stored = await readStoredSpec(revision.id);
  assert.deepEqual(stored.execution_admission, revision.executionAdmission);
  const insertStoredRevision = storedRevisionWriter(pool, revision.id);
  const readerVersionConstraint = "agent_revisions_repository_policy_reader_version";
  await assert.rejects(
    insertStoredRevision(
      { id: `rev_${randomUUID()}`, revision: revision.revision + 1 },
      {
        execution_admission: { ...revision.executionAdmission, repositoryNetworkPolicyVersion: 1 },
      },
    ),
    { code: "23514", constraint: readerVersionConstraint },
  );

  const grants: readonly RepositoryNetworkGrant[] = [
    {
      repository: "example/project-a",
      access: "read",
      apiLimits: { pull_requests: "read", issues: "write", default: "none" },
    },
    {
      repository: "example/project-b",
      access: "write",
      apiLimits: { issues: "read", pull_requests: "none" },
    },
    { repository: "example/project-c", access: "write", apiLimits: { default: "none" } },
    { repository: "example/project-d", access: "read" },
  ];
  const desired = { ...original, version: original.version + 1, repositoryNetworkPolicy: grants };
  // The database must reject malformed grants, including unknown resource levels.
  for (const fields of [
    { apiActions: { allow: [] } },
    { apiLimits: null },
    { apiLimits: {} },
    { apiLimits: [] },
    { apiLimits: { issues: null } },
    { apiLimits: { default: "read" } },
    { apiLimits: { issues: "create" } },
    { apiLimits: { pull_requests: true } },
    { apiLimits: { issues: "write", other: "none" } },
  ]) {
    const invalid = { ...desired, repositoryNetworkPolicy: [{ ...grants[0], ...fields }] };
    await assert.rejects(
      pool.query("UPDATE occ.sandbox_policies SET version=$2, document=$3 WHERE id=$1", [
        desired.id,
        desired.version,
        JSON.stringify(invalid),
      ]),
      { code: "23514", constraint: "sandbox_policies_document_valid" },
    );
  }
  await assert.rejects(
    savePolicy({ ...desired, version: original.version }, original.version),
    ScopeViolationError,
  );
  await assert.rejects(
    savePolicy({ ...desired, repositoryNetworkPolicy: [...grants].reverse() }, original.version),
    ScopeViolationError,
  );
  assert.deepEqual(await savePolicy(desired, original.version), desired);
  assert.equal(
    await savePolicy(desired, original.version),
    undefined,
    "a stale version cannot save",
  );

  // The ordinary deployment endpoint cannot enqueue an unscoped successor.
  const revisions = () =>
    pool.query(
      "SELECT id FROM occ.agent_revisions WHERE namespace_id=$1 AND agent_id=$2 ORDER BY revision_number",
      [namespace.id, agent.id],
    );
  const deployed = await inject("POST", `/namespaces/${namespace.id}/agents/${agent.id}/deploy`, {
    development: true,
  });
  assert.equal(deployed.statusCode, 409, deployed.body);
  assert.equal(deployed.json().error.code, "RESOURCE_CONFLICT");
  assert.deepEqual((await revisions()).rows, [{ id: revision.id }]);
  assert.deepEqual(await readPolicy(), desired);

  const legacyWrite = { ...original, version: desired.version + 1 };
  assert.equal(await savePolicy(legacyWrite, desired.version), undefined);
  assert.deepEqual(await readPolicy(), desired);

  const baseSnapshot: SandboxPolicySnapshot = {
    driverId: "test-sandbox",
    implementation: "test",
    version: desired.version,
    defaults: {},
    additions: [],
  };
  await assert.rejects(
    savePolicy(
      {
        ...desired,
        application: {
          id: randomUUID(),
          revisionId: revision.id,
          policyVersion: desired.version,
          snapshot: baseSnapshot,
          state: "pending",
          requestedBy: "test-administrator",
          requestedAt: new Date().toISOString(),
        },
      },
      desired.version,
    ),
    ScopeViolationError,
  );

  const nextRevision: AgentRevision = {
    ...revision,
    id: `rev_${randomUUID()}`,
    revision: revision.revision + 1,
  };
  const admitted = snapshotPolicy(grants);
  const scopedUnprotectedRevision: AgentRevision = {
    ...nextRevision,
    sandboxDriverId: baseSnapshot.driverId,
    sandboxPolicy: { ...baseSnapshot, repositoryNetworkPolicy: admitted },
  };
  const createRevision = (input: AgentRevision) =>
    state.transact((unit) => unit.revisions.createRevision(input));
  await assert.rejects(createRevision(nextRevision), ScopeViolationError);
  assert.equal(await readRevision(nextRevision.id), undefined);
  await assert.rejects(
    createRevision({
      ...scopedUnprotectedRevision,
      sandboxPolicy: {
        ...baseSnapshot,
        repositoryNetworkPolicy: { ...admitted, identity: "stale" },
      },
    }),
    ScopeViolationError,
  );

  const marker = { repositoryNetworkPolicyVersion: admitted.version };
  const storedAdmission = { ...scopedUnprotectedRevision.executionAdmission, ...marker };
  // A revision cannot drop the API limits from its grants or its identity.
  const unfiltered = snapshotPolicy(
    grants.map(({ repository, access }) => ({ repository, access })),
  );
  for (const repositoryNetworkPolicy of [
    unfiltered,
    { ...admitted, identity: unfiltered.identity },
  ]) {
    await assert.rejects(
      insertStoredRevision(nextRevision, {
        sandbox_driver_id: baseSnapshot.driverId,
        sandbox_policy: { ...baseSnapshot, repositoryNetworkPolicy },
        execution_admission: storedAdmission,
      }),
      { code: "23514" },
    );
  }
  // The storage-only marker must never become part of the public execution admission.
  await assert.rejects(
    createRevision({ ...scopedUnprotectedRevision, executionAdmission: storedAdmission }),
    ScopeViolationError,
  );
  const scoped = await createRevision(scopedUnprotectedRevision);
  assert.deepEqual((await readStoredSpec(scoped.id)).execution_admission, storedAdmission);
  assert.deepEqual(await readRevision(scoped.id), scoped);
  assert.deepEqual(scoped.executionAdmission, revision.executionAdmission);
  assert.deepEqual(scoped.sandboxPolicy?.repositoryNetworkPolicy, admitted);

  const protectedRevision = protectedSuccessor(scopedUnprotectedRevision, installation.id);

  const scope = { sandbox_driver_id: baseSnapshot.driverId, sandbox_policy: scoped.sandboxPolicy };
  const protectedSpec: Record<string, unknown> = {
    ...scope,
    egress_plan: protectedRevision.egressPlan,
    harness_auth: {
      ...stored.harness_auth,
      protectedExecutionVersion: protectedRevision.executionAdmission.version,
    },
  };
  // A scoped policy requires the reader marker even for a direct SQL writer.
  const ordinarySpec = { ...scope, execution_admission: scoped.executionAdmission };
  const ordinaryProbe = { id: `rev_${randomUUID()}`, revision: protectedRevision.revision + 1 };
  await assert.rejects(insertStoredRevision(ordinaryProbe, ordinarySpec), {
    code: "23514",
    constraint: readerVersionConstraint,
  });
  for (const repositoryNetworkPolicyVersion of [2, null, "1"]) {
    await assert.rejects(
      insertStoredRevision(ordinaryProbe, {
        ...ordinarySpec,
        execution_admission: { ...storedAdmission, repositoryNetworkPolicyVersion },
      }),
      { code: "23514", constraint: readerVersionConstraint },
    );
  }
  await assert.rejects(
    insertStoredRevision(ordinaryProbe, {
      ...ordinarySpec,
      execution_admission: { ...storedAdmission, unexpected: true },
    }),
    { code: "23514", constraint: "agent_revisions_execution_admission" },
  );
  // Only an older controller could write these rows. Neither protected format
  // may enter the current store as an executable revision.
  await assert.rejects(
    // @ts-expect-error An untyped caller can submit a retired admission.
    createRevision(protectedRevision),
    ScopeViolationError,
  );
  await assert.rejects(
    insertStoredRevision(protectedRevision, {
      ...protectedSpec,
      execution_admission: { ...protectedRevision.executionAdmission, ...marker },
    }),
    { code: "23514", constraint: "agent_revisions_admitted_snapshot" },
  );

  const successor = protectedSuccessor(protectedRevision, installation.id);
  const credentials = {
    driver: { id: "test-repo", implementation: "test" },
    deadlineWallMs: Date.now() + 600_000,
    bindings: [
      {
        backendId: "backend",
        repositoryRef: "project",
        profile: "github-repository",
        grant: { providerInstanceId: "provider", repositoryId: "123", grantId: "grant" },
      },
    ],
  };
  const native = {
    ...successor,
    executionAdmission: { version: 9, mode: "protected" } as const,
    repositoryCredentials: credentials,
    egressPlan: {
      ...successor.egressPlan,
      repositoryGit: credentials,
      repositoryGitAuthorization: "network-policy" as const,
    },
  };
  await assert.rejects(
    // @ts-expect-error An older writer can still submit the retired native Git admission.
    createRevision(native),
    ScopeViolationError,
  );
  await assert.rejects(
    insertStoredRevision(native, {
      ...scope,
      execution_admission: { ...native.executionAdmission, ...marker },
      harness_auth: { ...stored.harness_auth, protectedExecutionVersion: 9 },
      egress_plan: native.egressPlan,
      repository_credentials: credentials,
    }),
    { code: "23514", constraint: "agent_revisions_admitted_snapshot" },
  );

  const denyAll = { ...desired, version: desired.version + 1, repositoryNetworkPolicy: [] };
  // A historical deny-all list also needs a matching revision snapshot.
  assert.deepEqual(await savePolicy(denyAll, desired.version), denyAll);
  assert.equal(
    await savePolicy({ ...original, version: denyAll.version + 1 }, denyAll.version),
    undefined,
  );
  assert.deepEqual(await readPolicy(), denyAll);
  assert.deepEqual(
    (await readRevision(revision.id))?.executionAdmission,
    revision.executionAdmission,
  );
  assert.equal(
    (await readRevision(revision.id))?.sandboxPolicy?.repositoryNetworkPolicy,
    undefined,
  );
  assert.deepEqual(
    (await readRevision(scoped.id))?.sandboxPolicy?.repositoryNetworkPolicy,
    admitted,
  );

  const admittedDenyAll = snapshotPolicy([]);
  assert.ok(admittedDenyAll);
  const denyAllRevision: AgentRevision = {
    ...scopedUnprotectedRevision,
    id: `rev_${randomUUID()}`,
    revision: scoped.revision + 1,
    sandboxPolicy: { ...baseSnapshot, repositoryNetworkPolicy: admittedDenyAll },
  };
  // Even with the correct grants and identity, admission must use the saved version.
  await assert.rejects(createRevision(denyAllRevision), ScopeViolationError);
  const denied = await createRevision({
    ...denyAllRevision,
    sandboxPolicy: {
      ...baseSnapshot,
      version: denyAll.version,
      repositoryNetworkPolicy: admittedDenyAll,
    },
  });
  assert.deepEqual((await readStoredSpec(denied.id)).execution_admission, storedAdmission);
  assert.deepEqual(
    (await readRevision(denied.id))?.sandboxPolicy?.repositoryNetworkPolicy,
    admittedDenyAll,
  );
}

async function policyEditor({ deployAgent, inject, state, pool }: PolicyApp) {
  const { namespace, agent, revision } = await deployAgent("Stored repository grants", {
    development: true,
  });
  const path = `/namespaces/${namespace.id}/agents/${agent.id}/sandbox-policy/networking`;
  const view = async () => {
    const response = await inject("GET", path);
    assert.equal(response.statusCode, 200, response.body);
    return response.json().data;
  };
  const stored = async () => {
    const { rows } = await pool.query<{ document: SandboxPolicy }>(
      "SELECT document FROM occ.sandbox_policies WHERE namespace_id=$1 AND agent_id=$2",
      [namespace.id, agent.id],
    );
    assert.equal(rows.length, 1);
    return rows[0]!.document;
  };
  const enabled = await inject("PATCH", path + "/editing", { enabled: true });
  assert.equal(enabled.statusCode, 200, enabled.body);

  const original = await stored();
  const grants = [
    { repository: "example/project", access: "write", apiLimits: { issues: "read" } },
  ] as const;
  const read = async () => (await view()).policy;
  const seed = async () => {
    // Begin with a policy persisted by an installation supporting grant creation.
    const existing = {
      ...original,
      version: original.version + 1,
      repositoryNetworkPolicy: grants,
    };
    await state.transact((unit) => unit.sandboxPolicies.save(existing, original.version));
    return existing;
  };
  const deny = (action: "read" | "update") =>
    pool.query(
      "INSERT INTO occ.iam_restrictions (id,namespace_id,action,resource_kind,resource_id,effect) VALUES ($1,$2,$3,'sandbox_policy',$4,'deny')",
      ["restriction-" + randomUUID(), namespace.id, action, original.id],
    );
  return { namespace, agent, revision, path, original, grants, stored, view, read, seed, deny };
}

async function verifyUpdateWithoutRead(fixture: PolicyApp, addition: SandboxNetworkGrant) {
  const { path, stored, seed, deny } = await policyEditor(fixture);
  const policy = await seed();
  await deny("read");
  const { inject } = fixture;
  const get = await inject("GET", path);
  assert.equal(get.statusCode, 403, get.body);
  const put = await inject("PUT", path, { expectedVersion: policy.version, additions: [addition] });
  assert.equal(put.statusCode, 200, put.body);
  const { repositoryNetworkPolicy: grants, ...ordinary } = policy;
  const updated = { ...ordinary, version: policy.version + 1, additions: [addition] };
  assert.deepEqual(put.json().data, updated);
  const retained = { ...updated, repositoryNetworkPolicy: grants };
  assert.deepEqual(await stored(), retained);
}

export async function verifyStoredRepositoryGrants(
  fixture: PolicyApp,
  addition: SandboxNetworkGrant,
): Promise<void> {
  await verifyUpdateWithoutRead(fixture, addition);
  const { inject, pool, state } = fixture;
  const { namespace, agent, revision, path, grants, stored, view, read, seed, deny } =
    await policyEditor(fixture);
  assert.equal(Object.hasOwn(await read(), "repositoryNetworkPolicy"), false);

  const existing = await seed();
  assert.deepEqual(await read(), existing);
  for (const retiredInput of [
    { repositoryNetworkPolicy: grants },
    { repositoryNetworkPolicy: [] },
    { resetLegacyRepositoryPolicy: true },
  ]) {
    const refused = await inject("PUT", path, {
      expectedVersion: existing.version,
      additions: [addition],
      ...retiredInput,
    });
    assert.equal(refused.statusCode, 400, refused.body);
    assert.deepEqual(await stored(), existing);
  }

  const saved = await inject("PUT", path, {
    expectedVersion: existing.version,
    additions: [addition],
  });
  assert.equal(saved.statusCode, 200, saved.body);
  const preserved = { ...existing, version: existing.version + 1, additions: [addition] };
  assert.deepEqual(await stored(), preserved);
  assert.deepEqual(await read(), preserved);

  // Model a compatible controller having admitted a repository policy in unprotected execution.
  assert.equal(revision.executionAdmission.mode, "unprotected");
  const id = `rev_${randomUUID()}`;
  const insert = storedRevisionWriter(pool, revision.id);
  assert.ok(revision.sandboxPolicy);
  await insert(
    { id, revision: revision.revision + 1 },
    {
      sandbox_policy: {
        ...revision.sandboxPolicy,
        version: preserved.version,
        additions: preserved.additions,
        repositoryNetworkPolicy: snapshotPolicy(grants),
      },
      execution_admission: { ...revision.executionAdmission, repositoryNetworkPolicyVersion: 1 },
    },
  );
  const activated = await pool.query(
    "UPDATE occ.agents SET active_revision_id=$1, desired_runtime_state='running' WHERE namespace_id=$2 AND id=$3",
    [id, namespace.id, agent.id],
  );
  assert.equal(activated.rowCount, 1);
  const revisionRead = () =>
    state.read((view) => view.revisions.findRevision(namespace.id, agent.id, id));
  assert.deepEqual(
    (await revisionRead())?.sandboxPolicy?.repositoryNetworkPolicy,
    snapshotPolicy(grants),
  );
  const observed = await view();
  assert.deepEqual(observed.policy, preserved);
  assert.deepEqual(observed.defaults, revision.sandboxPolicy.defaults);
  assert.equal(observed.protectedExecution, false);
  assert.equal(observed.defaultsRevisionId, id);
  assert.equal(observed.deployedPolicyVersion, preserved.version);
  const apply = await inject("POST", path + "/apply", {
    expectedVersion: preserved.version,
    revisionId: id,
  });
  assert.equal(apply.statusCode, 409, apply.body);
  assert.ok(
    apply
      .json()
      .error.message.includes(
        "Use a controller and Worker that support the active revision to stop the Agent and confirm its workload has stopped.",
      ),
  );
  assert.deepEqual(await stored(), preserved);

  await deny("update");
  const forbidden = await inject("PUT", path, {
    expectedVersion: preserved.version,
    additions: [],
  });
  assert.equal(forbidden.statusCode, 403, forbidden.body);
  assert.deepEqual(await stored(), preserved);
}

export async function verifyEmptyRepositoryPolicyPlacement(fixture: PolicyApp) {
  const { namespace, agent, revision, original } = await policyEditor(fixture);
  const { inject, state } = fixture;
  const next = { ...original, version: original.version + 1, repositoryNetworkPolicy: [] };
  await state.transact((unit) => unit.sandboxPolicies.save(next, original.version));
  const result = await inject("POST", `/namespaces/${namespace.id}/agents/${agent.id}/deploy`);
  assert.equal(result.statusCode, 409, result.body);
  assert.match(
    result.json().error.message,
    /cannot enforce this Agent's repository network policy/,
  );
  const history = await state.read((view) => view.revisions.listRevisions(namespace.id, agent.id));
  assert.deepEqual(
    history.map(({ id }) => id),
    [revision.id],
  );
}

const testChannelToken = "xoxb-synthetic-channel";

async function createChannelDeployment(fixture: PolicyApp) {
  const { controller, inject, state } = fixture;
  const starter = await fixture.deployAgent("setup");
  const { namespace } = starter;
  const root = "/namespaces/" + namespace.id;
  const config = await inject("GET", root + "/configurations/" + starter.agent.configurationId);
  assert.equal(config.statusCode, 200);
  const store = controller.selectedDriver("secret");
  const ownerId = "policy-source-owner";
  const instanceId = await controller.activateTokenServiceInstance(ownerId, "policy-fixture-store");
  const owner = new OCCTokenServiceDriver(
    ownerId,
    controller.installation.id,
    store,
    instanceId,
    state,
  );
  controller.registerDriver(owner);
  controller.selectDriver("token_service", owner.id);
  const credential = await inject("POST", root + "/credential-sources", {
    name: "synthetic-channel",
    type: "static",
    secret: testChannelToken,
  });
  assert.equal(credential.statusCode, 201, credential.body);
  const source = credential.json().data.ref;
  const bound = await inject("POST", root + "/configurations", {
    kind: "agent",
    values: config.json().data.values,
    secretBindings: { CHANNEL_TOKEN: { source, delivery: { type: "env" } } },
  });
  assert.equal(bound.statusCode, 201);
  const created = await inject("POST", root + "/agents", {
    name: "channel deployment",
    executionMode: "dedicated",
    configurationId: bound.json().data.id,
    harnessAuth: { method: "runtime" },
  });
  assert.equal(created.statusCode, 201);
  const agent = created.json().data;
  return {
    namespace,
    agent,
    source,
    owner,
    deploy: () => inject("POST", root + "/agents/" + agent.id + "/deploy"),
  };
}

export async function verifyChannelPolicyHandoff(t: TestContext, fixture: PolicyApp) {
  const { state, controller } = fixture;
  const { namespace, agent, source, owner, deploy } = await createChannelDeployment(fixture);
  const { pool } = fixture;
  const writer = await pool.connect();
  const pid = (await writer.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
  let revocation: Promise<void> | undefined;
  let revoked = false;
  const calls: string[] = [];
  const revoke = async () => {
    await writer.query("BEGIN");
    try {
      await writer.query("SET LOCAL lock_timeout = '10s'");
      await writer.query("SELECT id FROM occ.namespaces WHERE id=$1 FOR UPDATE", [namespace.id]);
      await writer.query(
        "INSERT INTO occ.iam_restrictions(id,namespace_id,action,resource_kind,resource_id,effect) VALUES ($1,$2,'operate','credential_source',$3,'deny')",
        ["restriction-" + randomUUID(), namespace.id, source.id],
      );
      await writer.query("COMMIT");
      revoked = true;
    } catch (error) {
      await writer.query("ROLLBACK");
      throw error;
    }
  };
  const channel = new SlackChannelDriver(async () => assert.fail("Unexpected provider request"));
  channel.validateCredentials = async (_values, use) => {
    await use("CHANNEL_TOKEN", "channel", async (value) => {
      assert.equal(value, testChannelToken);
      calls.push(revoked ? "after revocation" : "before revocation");
      // A provider waiting on this writer must not keep the Namespace locked.
      await revocation;
    });
  };
  controller.installChannelDrivers([{ provider: "slack", driver: channel }]);
  let sourceResolved = false;
  const resolve = owner.resolveCredential.bind(owner);
  t.mock.method(owner, "resolveCredential", async (...args: Parameters<typeof resolve>) => {
    const result = await resolve(...args);
    sourceResolved = true;
    return result;
  });
  // Let TokenService resolve the Source first. Start the writer once the later
  // provider handoff has locked this Namespace, using the real lock to order it.
  type Query = (this: pg.Client, ...args: unknown[]) => unknown;
  const query: Query = pg.Client.prototype.query as Query;
  const lock = t.mock.method(pg.Client.prototype, "query", function (
    this: pg.Client,
    ...args: unknown[]
  ) {
    const [statement, values] = args;
    const result = query.apply(this, args);
    if (
      sourceResolved &&
      !revocation &&
      typeof statement === "string" &&
      /FROM occ\.namespaces\s+WHERE id = \$1 AND deleted_at IS NULL\s+FOR NO KEY UPDATE/.test(
        statement,
      ) &&
      Array.isArray(values) &&
      values[0] === namespace.id &&
      result instanceof Promise
    ) {
      return result.then(async (rows: unknown) => {
        revocation = revoke();
        await waitFor("the permission change is waiting on the Namespace lock", async () => {
          const result = await pool.query<{ waiting: boolean }>(
            "SELECT cardinality(pg_blocking_pids($1))>0 AS waiting",
            [pid],
          );
          return result.rows[0]?.waiting || undefined;
        });
        return rows;
      });
    }
    return result;
  } as typeof pg.Client.prototype.query);

  const tx = state.transact.bind(state);
  state.transact = async (work, options) => {
    try {
      return await tx(work, options);
    } finally {
      // If the controller delays the handoff until after releasing the lock, the writer
      // commits before it can send the credential. The callback must start under the lock.
      await revocation;
    }
  };
  try {
    const reply = await deploy();
    assert.ok(revoked);
    assert.equal(reply.statusCode, 403, reply.body);
    assert.deepEqual(calls, ["before revocation"]);
    const denied = await deploy();
    assert.equal(denied.statusCode, 403, denied.body);
    assert.deepEqual(calls, ["before revocation"]);
    const revisions = await state.read((view) =>
      view.revisions.listRevisionMetadata(namespace.id, agent.id),
    );
    assert.deepEqual(revisions, []);
  } finally {
    lock.mock.restore();
    state.transact = tx;
    try {
      await revocation;
    } finally {
      writer.release();
    }
  }
}

export async function verifyDeploymentAuthorityAfterWait(
  fixture: PolicyApp,
  boundary: "channel" | "admission",
): Promise<void> {
  const { state, pool, controller, computeDriver } = fixture;
  const { namespace, agent, source, deploy } = await createChannelDeployment(fixture);
  await state.transact(async (unit) => {
    const p = await unit.sandboxPolicies.find(namespace.id, agent.id);
    assert.ok(p);
    await unit.sandboxPolicies.save(
      { ...p, repositoryNetworkPolicy: [], version: p.version + 1 },
      p.version,
    );
  });
  const writer = await pool.connect();
  let response: ReturnType<typeof deploy> | undefined;
  let channelCalls = 0;
  let computeChecks = 0;
  try {
    const {
      rows: [session],
    } = await writer.query<{ pid: number; isolation: string }>(
      "SELECT pg_backend_pid() AS pid, current_setting('default_transaction_isolation') AS isolation",
    );
    assert.ok(session);
    assert.equal(session.isolation, "repeatable read");
    await writer.query("BEGIN");
    await writer.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
      "occ:iam-configuration",
    ]);

    if (boundary === "channel") {
      const channel = new SlackChannelDriver(async () =>
        assert.fail("Unexpected provider request"),
      );
      channel.validateCredentials = async (_values, use) => {
        await use("CHANNEL_TOKEN", "channel", async () => {
          channelCalls += 1;
        });
      };
      controller.installChannelDrivers([{ provider: "slack", driver: channel }]);
    }
    Object.assign(computeDriver, {
      validateGatewaySettings() {
        computeChecks += 1;
      },
    });
    response = deploy();
    // The reader must already be blocked by this exact writer before the revocation commits.
    await waitFor("deployment waits for the IAM writer", async () => {
      const { rowCount } = await pool.query(
        `SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
           AND $1 = ANY(pg_blocking_pids(pid))`,
        [session.pid],
      );
      return rowCount === 1 || undefined;
    });
    const [action, kind, id] =
      boundary === "channel"
        ? ["operate", "credential_source", source.id]
        : ["deploy", "agent", agent.id];
    await writer.query(
      `INSERT INTO occ.iam_restrictions (id, namespace_id, action, resource_kind, resource_id, effect)
       VALUES ($1, $2, $3, $4, $5, 'deny')`,
      [`restriction-${randomUUID()}`, namespace.id, action, kind, id],
    );
    await writer.query("COMMIT");
    const result = await response;
    const revisions = await state.read((view) =>
      view.revisions.listRevisionMetadata(namespace.id, agent.id),
    );
    assert.deepEqual(
      { channelCalls, computeChecks, status: result.statusCode, revisionCount: revisions.length },
      { channelCalls: 0, computeChecks: 0, status: 403, revisionCount: 0 },
    );
    assert.equal(result.json().error.code, "FORBIDDEN");
  } finally {
    try {
      await writer.query("ROLLBACK");
    } finally {
      writer.release();
      await response;
    }
  }
}
