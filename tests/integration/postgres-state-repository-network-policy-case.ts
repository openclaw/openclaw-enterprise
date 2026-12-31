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
  type AgentRevisionSummaryWire,
  type SandboxPolicy,
  type SandboxPolicyApplication,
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
  assert.equal(revision.sandboxPolicy?.repositoryNetworkPolicy, undefined);

  // A separate grant list was once valid, including an explicit withdrawal.
  // Neither store may accept it as an alternative to Agent GitHub access.
  const invalid = { ...original, version: original.version + 1, repositoryNetworkPolicy: [] };
  await assert.rejects(
    state.transact((unit) => unit.sandboxPolicies.save(invalid, original.version)),
    ScopeViolationError,
  );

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

  // Live application cannot introduce repository grants either.
  const grants = [{ repository: "example/project", access: "read" }] as const;
  const repositoryNetworkPolicy = admitRepositoryNetworkPolicy(grants, grants)!;
  await assert.rejects(
    savePolicy({
      ...original,
      application: {
        ...application,
        snapshot: { ...application.snapshot, repositoryNetworkPolicy },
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

export async function verifyMemorySandboxPolicy(): Promise<void> {
  const state = new InMemoryPlatformState();
  const { namespace, agent, revision } = await seedPlatformState(state);
  await verifyLiveApplicationSnapshot(state, namespace.id, agent.id, revision.id);
}

export async function persistSandboxPolicyAndRevisionHistory(t: TestContext): Promise<void> {
  const { deployAgent, inject, state, pool } = await createPostgresAgentApp(t, {
    label: "repository-network-policy",
    authSecret: "repository-network-policy-fixture-session-secret",
  });
  const live = await deployAgent("Live sandbox policy");
  await verifyLiveApplicationSnapshot(state, live.namespace.id, live.agent.id, live.revision.id);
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
