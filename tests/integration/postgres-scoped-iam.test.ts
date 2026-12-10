import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import type { Pool } from "pg";
import {
  API_REQUEST_AUDIT_ACTIONS,
  type AuthorizationRequest,
  type ComputeDriver,
  type IdentityLookup,
  type ResourceKind,
} from "../../packages/contracts/src/index.ts";
import { createControllerAuth } from "../../apps/controller/src/auth/index.ts";
import { resolveApprovedHarness } from "../../apps/controller/src/composition/production-harness.ts";
import { createFastifyApp } from "../../apps/controller/src/index.ts";
import {
  inMemoryNativeIAMStateStore,
  NativeIAMDriver,
  withNativeIAMCallerSlice,
  withNativeIAMListDomain,
} from "../../packages/iam/src/index.ts";
import {
  DependencyUnavailableError,
  OpenClawController,
  PersistedStateInvalidError,
  PostgresPlatformState,
  ScopeViolationError,
  type PersistedNativeIAMState,
  type PostgresPool,
} from "../../packages/occ/src/index.ts";
import { createTestConfigurationDriver } from "../helpers/configuration-driver.ts";
import { deferred } from "../helpers/deferred.ts";
import { databaseUrl, requiresPostgres, testPool } from "../helpers/postgres-database.mjs";
import { createRuntimeLogComputeDriver } from "../helpers/runtime-logs.ts";
import { createTestSecretDriver } from "../helpers/secret-driver.ts";

interface QueryCounters {
  totalStatements: number;
  totalReturnedRows: number;
  totalPayloadBytes: number;
  authzCtes: number;
  identityLookups: number;
  fullSnapshots: number;
  listAgentRefs: number;
}

function createCountingPool(pool: Pool) {
  const counts: QueryCounters = {
    totalStatements: 0,
    totalReturnedRows: 0,
    totalPayloadBytes: 0,
    authzCtes: 0,
    identityLookups: 0,
    fullSnapshots: 0,
    listAgentRefs: 0,
  };
  const reset = () => {
    counts.totalStatements = 0;
    counts.totalReturnedRows = 0;
    counts.totalPayloadBytes = 0;
    counts.authzCtes = 0;
    counts.identityLookups = 0;
    counts.fullSnapshots = 0;
    counts.listAgentRefs = 0;
  };
  const countedPool: PostgresPool = {
    async connect() {
      const client = await pool.connect();
      return {
        async query(statement, parameters) {
          counts.totalStatements += 1;
          if (statement.includes("WITH target_identity")) {
            counts.authzCtes += 1;
          } else if (statement.includes("FROM occ.iam_identities AS i")) {
            counts.identityLookups += 1;
          } else if (statement.includes("FROM occ.iam_identities) v")) {
            counts.fullSnapshots += 1;
          }
          if (
            statement.includes("SELECT a.id, a.namespace_id") &&
            !statement.includes("a.namespace_id,") &&
            statement.includes("FROM occ.agents AS a") &&
            !statement.includes("WHERE a.id = $1")
          ) {
            counts.listAgentRefs += 1;
          }
          const result = await client.query<Record<string, unknown>, unknown[]>(
            statement,
            parameters?.slice(),
          );
          counts.totalReturnedRows += result.rows.length;
          counts.totalPayloadBytes += JSON.stringify(result.rows).length;
          return result;
        },
        release: (discard) => client.release(discard),
        on: (event, listener) => client.on(event, listener),
        removeListener: (event, listener) => client.removeListener(event, listener),
      };
    },
    end: () => pool.end(),
  };
  return { counts, reset, pool: countedPool };
}

async function waitForAuditCount(
  pool: Pool,
  actorId: string,
  action: string,
  expectedAtLeast: number,
): Promise<number> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const res = await pool.query<{ count: string }>(
      `SELECT count(*)::text AS count
         FROM occ.audit_events
        WHERE actor_id = $1 AND action = $2`,
      [actorId, action],
    );
    const count = Number(res.rows[0]?.count ?? "0");
    if (count >= expectedAtLeast) {
      return count;
    }
    if (Date.now() > deadline) {
      throw new Error(
        `Timed out waiting for ${expectedAtLeast} audit rows for (${actorId}, ${action}); observed ${count}.`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function mulberry32(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function ensureInstallation(state: PostgresPlatformState) {
  const now = new Date().toISOString();
  return state.transact(async (unit) => {
    const existing = await unit.installations.getInstallation();
    if (existing !== undefined) {
      return existing;
    }
    const created = {
      id: `ins_${randomUUID()}`,
      name: "Scoped IAM Integration Installation",
      createdAt: now,
    };
    await unit.installations.createInstallation(created);
    return created;
  });
}

async function createMockChatServer(t: test.TestContext) {
  let nextMode: "json" | "sse-hold" = "json";
  let streamEntered = deferred();
  let allowStreamFinish = deferred();

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", async () => {
      if (nextMode === "json") {
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            id: "chatcmpl-test",
            object: "chat.completion",
            choices: [{ index: 0, message: { role: "assistant", content: "ok" } }],
          }),
        );
        return;
      }
      res.statusCode = 200;
      res.setHeader("content-type", "text/event-stream");
      res.flushHeaders();
      // Exceed relayAgentChat's 128-byte terminal holdback buffer so initial SSE bytes flush to the client.
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { content: `initial-chunk-${"x".repeat(160)}` } }] })}\n\n`,
      );
      streamEntered.resolve();
      await allowStreamFinish.promise;
      if (!res.destroyed) {
        res.write("data: [DONE]\n\n");
        res.end();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  );
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/v1/chat/completions`,
    setJsonMode() {
      nextMode = "json";
    },
    prepareHeldStream() {
      nextMode = "sse-hold";
      streamEntered = deferred();
      allowStreamFinish = deferred();
      return {
        waitUntilStreaming: () => streamEntered.promise,
        finishStream: () => allowStreamFinish.resolve(),
      };
    },
  };
}

test(
  "scoped IAM SQL matches full loadNativeIAMState across point, list, randomized matrix, own-write, and validation boundaries",
  { ...requiresPostgres, timeout: 30_000 },
  async (t) => {
    const ADMIN_ID = `prn_${randomUUID()}`;
    const HUMAN_A_ID = `prn_${randomUUID()}`;
    const HUMAN_B_ID = `prn_${randomUUID()}`;
    const HUMAN_RESTRICTED_ID = `prn_${randomUUID()}`;
    const HUMAN_UNBOUND_ID = `prn_${randomUUID()}`;
    const SPN_INSTALL_ID = `spn_${randomUUID()}`;
    const SPN_NSA_ID = `spn_${randomUUID()}`;

    const NS_A = `ns_${randomUUID()}`;
    const NS_B = `ns_${randomUUID()}`;
    const NS_C = `ns_${randomUUID()}`;
    const AGT_A1 = `agt_${randomUUID()}`;
    const AGT_A2 = `agt_${randomUUID()}`;
    const AGT_B1 = `agt_${randomUUID()}`;
    const REV_A1 = `rev_${randomUUID()}`;
    const REV_A2 = `rev_${randomUUID()}`;
    const SBP_A1 = `sbp_${AGT_A1.slice(4)}`;
    const SBP_A2 = `sbp_${AGT_A2.slice(4)}`;

    const GRP_INSTALL = `grp_${randomUUID()}`;
    const GRP_NSA = `grp_${randomUUID()}`;

    const ROLE_ADMIN = `role_${randomUUID()}`;
    const ROLE_AGENT_OP = `role_${randomUUID()}`;
    const ROLE_NS_READ = `role_${randomUUID()}`;
    const ROLE_AUDIT = `role_${randomUUID()}`;

    const BIND_ADMIN = `bind_${randomUUID()}`;
    const BIND_SPN_INSTALL = `bind_${randomUUID()}`;
    const BIND_SPN_NSA = `bind_${randomUUID()}`;
    const BIND_GRP_INSTALL = `bind_${randomUUID()}`;
    const BIND_GRP_NSA_AGT_A1 = `bind_${randomUUID()}`;
    const BIND_HUMAN_A_AUDIT_A1 = `bind_${randomUUID()}`;
    const BIND_GRP_AUDIT_A2 = `bind_${randomUUID()}`;
    const BIND_HUMAN_RESTRICTED = `bind_${randomUUID()}`;
    const BIND_HUMAN_B_NSB = `bind_${randomUUID()}`;

    const RESTR_AGT_A2_OP = `rst_${randomUUID()}`;
    const RESTR_REV_A1_READ = `rst_${randomUUID()}`;
    const RESTR_NSB_DELETE = `rst_${randomUUID()}`;

    const RUN_TAG = randomUUID().slice(0, 8);
    const ISSUER = `https://issuer-${RUN_TAG}.test`;

    const buildRichPolicy = (): PersistedNativeIAMState => ({
      identities: [
        { id: ADMIN_ID, kind: "principal", issuer: ISSUER, subject: "admin" },
        { id: HUMAN_A_ID, kind: "principal", issuer: ISSUER, subject: "human-a" },
        { id: HUMAN_B_ID, kind: "principal", issuer: ISSUER, subject: "human-b" },
        {
          id: HUMAN_RESTRICTED_ID,
          kind: "principal",
          issuer: ISSUER,
          subject: "human-restricted",
        },
        {
          id: HUMAN_UNBOUND_ID,
          kind: "principal",
          issuer: ISSUER,
          subject: "human-unbound",
        },
        { id: SPN_INSTALL_ID, kind: "service_principal" },
        { id: SPN_NSA_ID, kind: "service_principal", namespaceId: NS_A },
      ],
      groups: [
        { id: GRP_INSTALL, name: `Install Operators ${RUN_TAG}` },
        { id: GRP_NSA, namespaceId: NS_A, name: `NS A Group ${RUN_TAG}` },
      ],
      memberships: [
        { groupId: GRP_INSTALL, principalId: HUMAN_A_ID },
        { namespaceId: NS_A, groupId: GRP_NSA, principalId: HUMAN_A_ID },
        { namespaceId: NS_A, groupId: GRP_NSA, principalId: HUMAN_RESTRICTED_ID },
      ],
      roles: [
        {
          id: ROLE_ADMIN,
          name: "Admin",
          permissions: [
            { action: "read", resourceKind: "installation" },
            { action: "administer", resourceKind: "installation" },
            { action: "read", resourceKind: "namespace" },
            { action: "delete", resourceKind: "namespace" },
            { action: "read", resourceKind: "agent" },
            { action: "operate", resourceKind: "agent" },
            { action: "read", resourceKind: "agent_revision" },
            { action: "read", resourceKind: "sandbox_policy" },
            { action: "read_audit", resourceKind: "agent" },
          ],
        },
        {
          id: ROLE_AGENT_OP,
          namespaceId: NS_A,
          name: "Agent Operator",
          permissions: [
            { action: "read", resourceKind: "agent" },
            { action: "operate", resourceKind: "agent" },
            { action: "read", resourceKind: "agent_revision" },
            { action: "read", resourceKind: "sandbox_policy" },
          ],
        },
        {
          id: ROLE_NS_READ,
          name: "NS Reader",
          permissions: [
            { action: "read", resourceKind: "namespace" },
            { action: "read", resourceKind: "agent" },
          ],
        },
        {
          id: ROLE_AUDIT,
          namespaceId: NS_A,
          name: "Audit Reader",
          permissions: [{ action: "read_audit", resourceKind: "agent" }],
        },
      ],
      bindings: [
        {
          id: BIND_ADMIN,
          subjectKind: "identity",
          subjectId: ADMIN_ID,
          roleId: ROLE_ADMIN,
        },
        {
          id: BIND_SPN_INSTALL,
          subjectKind: "identity",
          subjectId: SPN_INSTALL_ID,
          roleId: ROLE_ADMIN,
        },
        {
          id: BIND_SPN_NSA,
          namespaceId: NS_A,
          subjectKind: "identity",
          subjectId: SPN_NSA_ID,
          roleId: ROLE_AGENT_OP,
          resourceKind: "agent",
          resourceId: AGT_A1,
        },
        {
          id: BIND_GRP_INSTALL,
          subjectKind: "group",
          subjectId: GRP_INSTALL,
          roleId: ROLE_NS_READ,
        },
        {
          id: BIND_GRP_NSA_AGT_A1,
          namespaceId: NS_A,
          subjectKind: "group",
          subjectId: GRP_NSA,
          roleId: ROLE_AGENT_OP,
          resourceKind: "agent",
          resourceId: AGT_A1,
        },
        {
          id: BIND_HUMAN_A_AUDIT_A1,
          namespaceId: NS_A,
          subjectKind: "identity",
          subjectId: HUMAN_A_ID,
          roleId: ROLE_AUDIT,
          resourceKind: "agent",
          resourceId: AGT_A1,
        },
        {
          id: BIND_GRP_AUDIT_A2,
          namespaceId: NS_A,
          subjectKind: "group",
          subjectId: GRP_NSA,
          roleId: ROLE_AUDIT,
          resourceKind: "agent",
          resourceId: AGT_A2,
        },
        {
          id: BIND_HUMAN_RESTRICTED,
          namespaceId: NS_A,
          subjectKind: "identity",
          subjectId: HUMAN_RESTRICTED_ID,
          roleId: ROLE_AGENT_OP,
        },
        {
          id: BIND_HUMAN_B_NSB,
          namespaceId: NS_B,
          subjectKind: "identity",
          subjectId: HUMAN_B_ID,
          roleId: ROLE_NS_READ,
          resourceKind: "namespace",
          resourceId: NS_B,
        },
      ],
      restrictions: [
        {
          id: RESTR_AGT_A2_OP,
          namespaceId: NS_A,
          action: "operate",
          resourceKind: "agent",
          resourceId: AGT_A2,
          effect: "deny",
        },
        {
          id: RESTR_REV_A1_READ,
          namespaceId: NS_A,
          action: "read",
          resourceKind: "agent_revision",
          resourceId: REV_A1,
          effect: "deny",
        },
        {
          id: RESTR_NSB_DELETE,
          namespaceId: NS_B,
          action: "delete",
          resourceKind: "namespace",
          effect: "deny",
        },
      ],
    });

    const pool = testPool(t, { connectionString: databaseUrl, max: 1 });
    const state = new PostgresPlatformState(pool);
    const installation = await ensureInstallation(state);
    const instId = installation.id;
    const now = new Date().toISOString();

    await state.transact(async (unit) => {
      const tag = randomUUID().slice(0, 8);
      for (const [id, name] of [
        [NS_A, `Namespace A ${tag}`],
        [NS_B, `Namespace B ${tag}`],
        [NS_C, `Namespace C ${tag}`],
      ] as const) {
        await unit.namespaces.createNamespace({ id, name, status: "provisioning", createdAt: now });
        await unit.namespaces.transitionNamespaceStatus(id, "provisioning", "ready");
      }
      for (const [nsId, agtIds] of [
        [NS_A, [AGT_A1, AGT_A2]],
        [NS_B, [AGT_B1]],
      ] as const) {
        const cfgId = `cfg_${randomUUID()}`;
        await unit.configurations.createConfiguration({
          id: cfgId,
          namespaceId: nsId,
          kind: "agent",
          generation: 1,
          createdAt: now,
        });
        for (const [idx, agtId] of agtIds.entries()) {
          await unit.agents.createAgent({
            id: agtId,
            namespaceId: nsId,
            name: `Agent ${idx + 1}`,
            configurationId: cfgId,
            backendId: null,
            harnessAuth: { method: "runtime" },
            executionMode: "embedded",
            gatewayManagedMode: true,
            sandboxPolicyEditing: false,
            servicePrincipalId: `spn_${randomUUID()}`,
            desiredRuntimeState: "stopped",
            status: "active",
            createdAt: now,
          });
        }
      }
      for (const [revId, agtId, num] of [
        [REV_A1, AGT_A1, 1],
        [REV_A2, AGT_A2, 1],
      ] as const) {
        const agt = (await unit.agents.findAgent(NS_A, agtId))!;
        await unit.revisions.createRevision({
          id: revId,
          namespaceId: NS_A,
          agentId: agtId,
          revision: num,
          backendId: null,
          configurationId: agt.configurationId,
          configurationKind: "agent",
          configurationGeneration: 1,
          configuration: { gateway: { controlUi: { enabled: false } } },
          development: false,
          gatewayManagedMode: true,
          executionAdmission: { version: 2, mode: "unprotected" },
          harness: {
            id: "openclaw",
            version: "1.0.0",
            mode: "embedded",
            overrides: {},
            configuration: {},
          },
          compute: { id: "k8s-compute", implementation: "kubernetes" },
          harnessAuth: { method: "runtime" },
          servicePrincipalId: agt.servicePrincipalId,
          createdAt: now,
        });
      }
    });
    await state.seedNativeIAM(buildRichPolicy());

    // 0. Real PostgreSQL findAgentReference exact-ID lookup check.
    assert.deepEqual(await state.read((view) => view.agents.findAgentReference(AGT_A1)), {
      id: AGT_A1,
      namespaceId: NS_A,
    });
    assert.deepEqual(await state.read((view) => view.agents.findAgentReference(AGT_B1)), {
      id: AGT_B1,
      namespaceId: NS_B,
    });
    assert.equal(
      await state.read((view) => view.agents.findAgentReference(`agt_${randomUUID()}`)),
      undefined,
    );

    const fullOnlyDriver = new NativeIAMDriver(
      inMemoryNativeIAMStateStore(() => state.loadNativeIAMState()),
      { id: "native-iam" },
    );
    const scopedDriver = new NativeIAMDriver(state, { id: "native-iam" });

    // 1. Identity lookup equivalence.
    const lookups: IdentityLookup[] = [
      { issuer: ISSUER, subject: "admin" },
      { issuer: ISSUER, subject: "human-a" },
      { issuer: ISSUER, subject: "human-a", namespaceId: NS_A },
      { issuer: ISSUER, subject: "nonexistent" },
      { servicePrincipalId: SPN_INSTALL_ID },
      { servicePrincipalId: SPN_INSTALL_ID, namespaceId: NS_A },
      { servicePrincipalId: SPN_NSA_ID, namespaceId: NS_A },
      { servicePrincipalId: SPN_NSA_ID, namespaceId: NS_B },
      { servicePrincipalId: SPN_NSA_ID },
      { servicePrincipalId: ADMIN_ID },
      { servicePrincipalId: `spn_${randomUUID()}` },
    ];
    for (const lookup of lookups) {
      const expected = await fullOnlyDriver.lookupIdentity(lookup);
      const actual = await scopedDriver.lookupIdentity(lookup);
      assert.deepEqual(actual, expected, `lookupIdentity mismatch for ${JSON.stringify(lookup)}`);
    }

    // 2. Exhaustive point-decision matrix + seeded randomized differential matrix.
    const principals = [
      ADMIN_ID,
      HUMAN_A_ID,
      HUMAN_B_ID,
      HUMAN_RESTRICTED_ID,
      HUMAN_UNBOUND_ID,
      SPN_INSTALL_ID,
      SPN_NSA_ID,
      `prn_${randomUUID()}`,
    ];
    const targets: Array<{
      action: AuthorizationRequest["action"];
      resource: AuthorizationRequest["resource"];
      parentAgentId?: string;
    }> = [
      { action: "read", resource: { kind: "installation", id: instId } },
      { action: "administer", resource: { kind: "installation", id: instId } },
      { action: "read", resource: { kind: "namespace", id: NS_A, namespaceId: NS_A } },
      { action: "read", resource: { kind: "namespace", id: NS_B, namespaceId: NS_B } },
      { action: "delete", resource: { kind: "namespace", id: NS_B, namespaceId: NS_B } },
      { action: "read", resource: { kind: "namespace", id: NS_C, namespaceId: NS_C } },
      { action: "read", resource: { kind: "agent", id: AGT_A1, namespaceId: NS_A } },
      { action: "operate", resource: { kind: "agent", id: AGT_A1, namespaceId: NS_A } },
      { action: "read_audit", resource: { kind: "agent", id: AGT_A1, namespaceId: NS_A } },
      { action: "read", resource: { kind: "agent", id: AGT_A2, namespaceId: NS_A } },
      { action: "operate", resource: { kind: "agent", id: AGT_A2, namespaceId: NS_A } },
      { action: "read_audit", resource: { kind: "agent", id: AGT_A2, namespaceId: NS_A } },
      { action: "operate", resource: { kind: "agent", id: AGT_B1, namespaceId: NS_B } },
      {
        action: "read",
        resource: { kind: "agent_revision", id: REV_A1, namespaceId: NS_A },
        parentAgentId: AGT_A1,
      },
      {
        action: "read",
        resource: { kind: "agent_revision", id: REV_A2, namespaceId: NS_A },
        parentAgentId: AGT_A2,
      },
      {
        action: "read",
        resource: { kind: "sandbox_policy", id: SBP_A1, namespaceId: NS_A },
        parentAgentId: AGT_A1,
      },
      {
        action: "read",
        resource: { kind: "sandbox_policy", id: SBP_A2, namespaceId: NS_A },
        parentAgentId: AGT_A2,
      },
    ];

    const expectedMatrix = await state.read(async () => {
      const out = new Map<string, Awaited<ReturnType<typeof fullOnlyDriver.authorize>>>();
      for (const principalId of principals) {
        for (const target of targets) {
          const req: AuthorizationRequest = { principalId, ...target };
          out.set(JSON.stringify(req), await fullOnlyDriver.authorize(req));
        }
      }
      return out;
    });
    for (const principalId of principals) {
      for (const target of targets) {
        const req: AuthorizationRequest = { principalId, ...target };
        const expected = expectedMatrix.get(JSON.stringify(req));
        const actual = await scopedDriver.authorize(req);
        assert.deepEqual(actual, expected, `point authorize mismatch for ${JSON.stringify(req)}`);
      }
    }

    // Seeded randomized differential check across point, namespace/installation list-domain, and caller-slice modes.
    const rng = mulberry32(20261201);
    const actions: AuthorizationRequest["action"][] = [
      "read",
      "operate",
      "delete",
      "administer",
      "read_audit",
    ];
    const namespaces = [NS_A, NS_B, NS_C, `ns_${randomUUID()}`];
    const agentIds = [AGT_A1, AGT_A2, AGT_B1, `agt_${randomUUID()}`];
    const randomRequests: Array<{
      readonly req: AuthorizationRequest;
      readonly mode: "point" | "list-ns" | "list-inst" | "caller";
    }> = [];
    for (let i = 0; i < 200; i += 1) {
      const principalId = principals[Math.floor(rng() * principals.length)]!;
      const action = actions[Math.floor(rng() * actions.length)]!;
      const kindPick = Math.floor(rng() * 5);
      let req: AuthorizationRequest;
      if (kindPick === 0) {
        req = { principalId, action, resource: { kind: "installation", id: instId } };
      } else if (kindPick === 1) {
        const nsId = namespaces[Math.floor(rng() * namespaces.length)]!;
        req = { principalId, action, resource: { kind: "namespace", id: nsId, namespaceId: nsId } };
      } else if (kindPick === 2) {
        const nsId = namespaces[Math.floor(rng() * namespaces.length)]!;
        const agtId = agentIds[Math.floor(rng() * agentIds.length)]!;
        req = { principalId, action, resource: { kind: "agent", id: agtId, namespaceId: nsId } };
      } else if (kindPick === 3) {
        const revId = rng() < 0.5 ? REV_A1 : REV_A2;
        const parentAgentId = rng() < 0.5 ? AGT_A1 : AGT_A2;
        req = {
          principalId,
          action,
          resource: { kind: "agent_revision", id: revId, namespaceId: NS_A },
          parentAgentId,
        };
      } else {
        const sbpId = rng() < 0.5 ? SBP_A1 : SBP_A2;
        const parentAgentId = rng() < 0.5 ? AGT_A1 : AGT_A2;
        req = {
          principalId,
          action,
          resource: { kind: "sandbox_policy", id: sbpId, namespaceId: NS_A },
          parentAgentId,
        };
      }
      const modeRoll = rng();
      randomRequests.push({
        req,
        mode:
          modeRoll < 0.25
            ? "point"
            : modeRoll < 0.5
              ? "list-ns"
              : modeRoll < 0.75
                ? "list-inst"
                : "caller",
      });
    }
    const randomExpected = await state.read(async () =>
      Promise.all(randomRequests.map(({ req }) => fullOnlyDriver.authorize(req))),
    );
    await state.read(async () => {
      for (const [index, entry] of randomRequests.entries()) {
        const actual =
          entry.mode === "caller"
            ? await withNativeIAMCallerSlice(() => scopedDriver.authorize(entry.req))
            : entry.mode === "list-ns"
              ? await withNativeIAMListDomain(
                  () => scopedDriver.authorize(entry.req),
                  entry.req.resource.namespaceId,
                )
              : entry.mode === "list-inst"
                ? await withNativeIAMListDomain(() => scopedDriver.authorize(entry.req))
                : await scopedDriver.authorize(entry.req);
        assert.deepEqual(
          actual,
          randomExpected[index],
          `randomized differential mismatch at index ${index}: ${JSON.stringify(entry)}`,
        );
      }
    });

    // Single-Namespace listDomain must exclude restrictions and bindings from unrelated Namespaces.
    const nsScopedSlice = await state.read(() =>
      state.loadNativeIAMAuthorizationState({
        principalId: HUMAN_A_ID,
        action: "read",
        resourceKind: "agent",
        namespaceId: NS_A,
        listDomain: "namespace",
      }),
    );
    assert.ok(
      nsScopedSlice.bindings.every((b) => b.namespaceId === undefined || b.namespaceId === NS_A),
      "namespace listDomain must exclude bindings from unrelated Namespaces",
    );
    assert.ok(
      nsScopedSlice.restrictions.every(
        (r) => r.namespaceId === undefined || r.namespaceId === NS_A,
      ),
      "namespace listDomain must exclude restrictions from unrelated Namespaces",
    );

    // 3. List-domain equivalence (both visitation orders for parent A/B and distinct exact denies)
    //    and verification that list-domain executes 1 scoped CTE SQL per (principal, action, kind).
    const counted = createCountingPool(pool);
    const countedState = new PostgresPlatformState(counted.pool);
    const countedDriver = new NativeIAMDriver(countedState, { id: "native-iam" });

    // Multi-parent revision list in both orders (A1->A2 and A2->A1) under pool max=1.
    for (const revOrder of [
      [
        { id: REV_A1, parentAgentId: AGT_A1 },
        { id: REV_A2, parentAgentId: AGT_A2 },
      ],
      [
        { id: REV_A2, parentAgentId: AGT_A2 },
        { id: REV_A1, parentAgentId: AGT_A1 },
      ],
    ]) {
      const expectedList = await Promise.all(
        revOrder.map((item) =>
          fullOnlyDriver.authorize({
            principalId: HUMAN_A_ID,
            action: "read",
            resource: { kind: "agent_revision", id: item.id, namespaceId: NS_A },
            parentAgentId: item.parentAgentId,
          }),
        ),
      );
      counted.reset();
      const actualList = await countedState.read(async () =>
        withNativeIAMListDomain(async () => {
          const out = [];
          for (const item of revOrder) {
            out.push(
              await countedDriver.authorize({
                principalId: HUMAN_A_ID,
                action: "read",
                resource: { kind: "agent_revision", id: item.id, namespaceId: NS_A },
                parentAgentId: item.parentAgentId,
              }),
            );
          }
          return out;
        }),
      );
      assert.deepEqual(actualList, expectedList, "list-domain revision mismatch");
      assert.equal(counted.counts.authzCtes, 1);
      assert.equal(counted.counts.fullSnapshots, 0);
    }

    // Distinct exact denies across Agents in NS_A for HUMAN_RESTRICTED_ID.
    const agtIds = [AGT_A1, AGT_A2, `agt_${randomUUID()}`];
    const expectedAgtList = await Promise.all(
      agtIds.map((agtId) =>
        fullOnlyDriver.authorize({
          principalId: HUMAN_RESTRICTED_ID,
          action: "operate",
          resource: { kind: "agent", id: agtId, namespaceId: NS_A },
        }),
      ),
    );
    counted.reset();
    const actualAgtList = await countedState.read(async () =>
      withNativeIAMListDomain(async () => {
        const out = [];
        for (const agtId of agtIds) {
          out.push(
            await countedDriver.authorize({
              principalId: HUMAN_RESTRICTED_ID,
              action: "operate",
              resource: { kind: "agent", id: agtId, namespaceId: NS_A },
            }),
          );
        }
        return out;
      }),
    );
    assert.deepEqual(actualAgtList, expectedAgtList);
    assert.equal(counted.counts.authzCtes, 1);
    assert.equal(counted.counts.fullSnapshots, 0);

    // Multi-Namespace listNamespaces across NS_A, NS_B, NS_C runs 1 CTE total.
    const nsIds = [NS_A, NS_B, NS_C];
    const expectedNsList = await Promise.all(
      nsIds.map((nsId) =>
        fullOnlyDriver.authorize({
          principalId: HUMAN_B_ID,
          action: "read",
          resource: { kind: "namespace", id: nsId, namespaceId: nsId },
        }),
      ),
    );
    counted.reset();
    const actualNsList = await countedState.read(async () =>
      withNativeIAMListDomain(async () => {
        const out = [];
        for (const nsId of nsIds) {
          out.push(
            await countedDriver.authorize({
              principalId: HUMAN_B_ID,
              action: "read",
              resource: { kind: "namespace", id: nsId, namespaceId: nsId },
            }),
          );
        }
        return out;
      }),
    );
    assert.deepEqual(actualNsList, expectedNsList);
    assert.equal(counted.counts.authzCtes, 1);
    assert.equal(counted.counts.fullSnapshots, 0);

    // 4. In-transaction own-write revocation and re-grant visibility.
    await state.transact(async (unit) => {
      const req: AuthorizationRequest = {
        principalId: HUMAN_B_ID,
        action: "read",
        resource: { kind: "namespace", id: NS_B, namespaceId: NS_B },
      };
      assert.equal((await scopedDriver.authorize(req)).allowed, true);
      await unit.iamPolicy.deleteAccessBinding(NS_B, BIND_HUMAN_B_NSB);
      assert.equal(
        (await scopedDriver.authorize(req)).allowed,
        false,
        "writable transaction IAM policy cache must invalidate after a write statement in the same transaction",
      );
      const reRoleId = `role_${randomUUID()}`;
      await unit.iamPolicy.createRole({
        id: reRoleId,
        namespaceId: NS_B,
        name: "Temp NS B Reader",
        permissions: [{ action: "read", resourceKind: "namespace" }],
      });
      await unit.iamPolicy.createAccessBinding({
        id: `bind_${randomUUID()}`,
        namespaceId: NS_B,
        subjectKind: "identity",
        subjectId: HUMAN_B_ID,
        roleId: reRoleId,
        resourceKind: "namespace",
        resourceId: NS_B,
      });
      assert.equal((await scopedDriver.authorize(req)).allowed, true);
    });

    // 5. Invalid request fallback preserves exact reason precedence.
    const badReq = {
      principalId: "",
      action: "read",
      resource: { kind: "agent" as ResourceKind, id: AGT_A1, namespaceId: NS_A },
    } as AuthorizationRequest;
    assert.deepEqual(await scopedDriver.authorize(badReq), await fullOnlyDriver.authorize(badReq));

    // 6. Scoped validation boundary contract:
    //    (a) Corrupt role outside the caller's slice: read-only scoped authz succeeds; writable unit fails closed.
    //    (b) Corrupt role inside the caller's slice: read-only scoped authz fails closed.
    //    (c) Corrupt role in another Namespace bound to the same caller: point read on NS_A succeeds while
    //        cross-Namespace list-domain read fails closed.
    //    (d) Incomplete/emptied IAM bindings table fails closed on both scoped identity and authz loaders.
    const corruptRoleC = `role_${randomUUID()}`;
    const corruptBindUnrelated = `bind_${randomUUID()}`;
    const corruptRoleA = `role_${randomUUID()}`;
    const corruptBindInSlice = `bind_${randomUUID()}`;
    const corruptRoleB = `role_${randomUUID()}`;
    const corruptBindOtherNs = `bind_${randomUUID()}`;
    const validReqA1: AuthorizationRequest = {
      principalId: HUMAN_A_ID,
      action: "operate",
      resource: { kind: "agent", id: AGT_A1, namespaceId: NS_A },
    };
    try {
      await pool.query(
        `INSERT INTO occ.iam_roles (id, namespace_id, name, permissions)
         VALUES ($1, $2, 'Corrupt Unrelated Role', '[{"action":"corrupt","resourceKind":"agent"}]'::jsonb)`,
        [corruptRoleC, NS_C],
      );
      await pool.query(
        `INSERT INTO occ.iam_access_bindings (id, namespace_id, identity_subject_id, group_subject_id, role_id)
         VALUES ($1, $2, $3, NULL, $4)`,
        [corruptBindUnrelated, NS_C, HUMAN_UNBOUND_ID, corruptRoleC],
      );
      const outsideReadDecision = await state.read(async () => scopedDriver.authorize(validReqA1));
      assert.equal(outsideReadDecision.allowed, true);
      const outsideCallerSliceDecision = await state.read(async () =>
        withNativeIAMCallerSlice(() => scopedDriver.authorize(validReqA1)),
      );
      assert.equal(outsideCallerSliceDecision.allowed, true);
      await assert.rejects(
        () => state.transact(async () => scopedDriver.authorize(validReqA1)),
        PersistedStateInvalidError,
      );
      await pool.query(`DELETE FROM occ.iam_access_bindings WHERE id = $1`, [corruptBindUnrelated]);
      await pool.query(`DELETE FROM occ.iam_roles WHERE id = $1`, [corruptRoleC]);

      await pool.query(
        `INSERT INTO occ.iam_roles (id, namespace_id, name, permissions)
         VALUES ($1, $2, 'Corrupt Caller Slice Role', '[{"action":"corrupt","resourceKind":"agent"}]'::jsonb)`,
        [corruptRoleA, NS_A],
      );
      await pool.query(
        `INSERT INTO occ.iam_access_bindings (id, namespace_id, identity_subject_id, group_subject_id, role_id)
         VALUES ($1, $2, $3, NULL, $4)`,
        [corruptBindInSlice, NS_A, HUMAN_A_ID, corruptRoleA],
      );
      await assert.rejects(
        () => state.read(async () => scopedDriver.authorize(validReqA1)),
        PersistedStateInvalidError,
      );
      await pool.query(`DELETE FROM occ.iam_access_bindings WHERE id = $1`, [corruptBindInSlice]);
      await pool.query(`DELETE FROM occ.iam_roles WHERE id = $1`, [corruptRoleA]);

      await pool.query(
        `INSERT INTO occ.iam_roles (id, namespace_id, name, permissions)
         VALUES ($1, $2, 'Corrupt Other-NS Caller Role', '[{"action":"corrupt","resourceKind":"agent"}]'::jsonb)`,
        [corruptRoleB, NS_B],
      );
      await pool.query(
        `INSERT INTO occ.iam_access_bindings (id, namespace_id, identity_subject_id, group_subject_id, role_id)
         VALUES ($1, $2, $3, NULL, $4)`,
        [corruptBindOtherNs, NS_B, HUMAN_A_ID, corruptRoleB],
      );
      const pointOtherNsDecision = await state.read(async () => scopedDriver.authorize(validReqA1));
      assert.equal(pointOtherNsDecision.allowed, true);
      await assert.rejects(
        () =>
          state.read(async () =>
            withNativeIAMListDomain(async () =>
              scopedDriver.authorize({
                principalId: HUMAN_A_ID,
                action: "read",
                resource: { kind: "agent", id: AGT_A1, namespaceId: NS_A },
              }),
            ),
          ),
        PersistedStateInvalidError,
      );
      await assert.rejects(
        () =>
          state.read(async () =>
            withNativeIAMCallerSlice(async () =>
              scopedDriver.authorize({
                principalId: HUMAN_A_ID,
                action: "read",
                resource: { kind: "agent", id: AGT_A1, namespaceId: NS_A },
              }),
            ),
          ),
        PersistedStateInvalidError,
      );
    } finally {
      await pool.query(`DELETE FROM occ.iam_access_bindings WHERE id IN ($1, $2, $3)`, [
        corruptBindUnrelated,
        corruptBindInSlice,
        corruptBindOtherNs,
      ]);
      await pool.query(`DELETE FROM occ.iam_roles WHERE id IN ($1, $2, $3)`, [
        corruptRoleC,
        corruptRoleA,
        corruptRoleB,
      ]);
    }

    // (d) Emptied IAM bindings table must still fail closed with PersistedStateInvalidError.
    const savedBindings = (
      await pool.query<{
        id: string;
        namespace_id: string | null;
        identity_subject_id: string | null;
        group_subject_id: string | null;
        role_id: string;
        resource_kind: string | null;
        resource_id: string | null;
      }>(
        `SELECT id, namespace_id, identity_subject_id, group_subject_id, role_id, resource_kind, resource_id
           FROM occ.iam_access_bindings`,
      )
    ).rows;
    try {
      await pool.query(`DELETE FROM occ.iam_access_bindings`);
      await assert.rejects(
        () =>
          state.read(() =>
            state.loadNativeIAMIdentityLookupState({ issuer: ISSUER, subject: "human-a" }),
          ),
        PersistedStateInvalidError,
      );
      await assert.rejects(
        () => state.read(() => scopedDriver.authorize(validReqA1)),
        PersistedStateInvalidError,
      );
    } finally {
      for (const b of savedBindings) {
        await pool.query(
          `INSERT INTO occ.iam_access_bindings
             (id, namespace_id, identity_subject_id, group_subject_id, role_id, resource_kind, resource_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (id) DO NOTHING`,
          [
            b.id,
            b.namespace_id,
            b.identity_subject_id,
            b.group_subject_id,
            b.role_id,
            b.resource_kind,
            b.resource_id,
          ],
        );
      }
    }

    // 7. Concurrent Promise.all cold loads inside one read-only unit deduplicate to 1 SQL query.
    counted.reset();
    const concurrentScoped = await countedState.read(async () =>
      Promise.all([
        countedDriver.authorize(validReqA1),
        countedDriver.authorize(validReqA1),
        countedDriver.authorize(validReqA1),
        countedDriver.authorize(validReqA1),
      ]),
    );
    assert.equal(concurrentScoped.length, 4);
    assert.ok(concurrentScoped.every((d) => d.allowed));
    assert.equal(counted.counts.authzCtes, 1);
    assert.equal(counted.counts.fullSnapshots, 0);

    counted.reset();
    const concurrentIdentities = await countedState.read(async () =>
      Promise.all([
        countedDriver.lookupIdentity({ issuer: ISSUER, subject: "human-a" }),
        countedDriver.lookupIdentity({ issuer: ISSUER, subject: "human-a" }),
        countedDriver.lookupIdentity({ issuer: ISSUER, subject: "human-a" }),
      ]),
    );
    assert.ok(concurrentIdentities.every((id) => id?.id === HUMAN_A_ID));
    assert.equal(counted.counts.identityLookups, 1);
    assert.equal(counted.counts.fullSnapshots, 0);

    counted.reset();
    const concurrentFull = await countedState.read(async () =>
      Promise.all([
        countedState.loadNativeIAMState(),
        countedState.loadNativeIAMState(),
        countedState.loadNativeIAMState(),
        countedState.loadNativeIAMState(),
      ]),
    );
    assert.equal(concurrentFull.length, 4);
    assert.equal(counted.counts.fullSnapshots, 1);
  },
);

test(
  "controller list routes and closed read contexts enforce scoped bounds on PostgreSQL",
  { ...requiresPostgres, timeout: 30_000 },
  async (t) => {
    const pool = testPool(t, { connectionString: databaseUrl, max: 1 });
    const counted = createCountingPool(pool);
    const state = new PostgresPlatformState(counted.pool);
    const installation = await ensureInstallation(state);
    const iam = new NativeIAMDriver(state, { id: `list-guards-iam-${randomUUID()}` });
    const controller = new OpenClawController(installation, { state, recordOperations: false });
    controller.registerDriver(iam);
    controller.selectDriver("iam", iam.id);

    const now = new Date().toISOString();
    const principalId = `prn_${randomUUID()}`;
    const roleId = `role_${randomUUID()}`;
    const nsId = `ns_${randomUUID()}`;
    const tag = randomUUID().slice(0, 8);

    await state.transact(async (unit) => {
      await unit.namespaces.createNamespace({
        id: nsId,
        name: `List Guard NS ${tag}`,
        status: "provisioning",
        createdAt: now,
      });
      await unit.namespaces.transitionNamespaceStatus(nsId, "provisioning", "ready");
      await state.queryInTransaction(
        unit,
        `INSERT INTO occ.iam_identities (id, namespace_id, agent_id, kind, issuer, subject)
         VALUES ($1, NULL, NULL, 'principal', $2, $3)`,
        [principalId, `https://list-guard-${tag}.test`, "operator"],
      );
      await state.queryInTransaction(
        unit,
        `INSERT INTO occ.iam_roles (id, namespace_id, name, permissions)
         VALUES ($1, $2, 'List Operator', $3::jsonb)`,
        [
          roleId,
          nsId,
          JSON.stringify([
            { action: "read", resourceKind: "namespace" },
            { action: "read", resourceKind: "agent" },
            { action: "read", resourceKind: "preset" },
            { action: "read", resourceKind: "service_account" },
          ]),
        ],
      );
      await state.queryInTransaction(
        unit,
        `INSERT INTO occ.iam_access_bindings (id, namespace_id, identity_subject_id, role_id)
         VALUES ($1, $2, $3, $4)`,
        [`bind_${randomUUID()}`, nsId, principalId, roleId],
      );

      const cfgId = `cfg_${randomUUID()}`;
      await unit.configurations.createConfiguration({
        id: cfgId,
        namespaceId: nsId,
        kind: "agent",
        generation: 1,
        createdAt: now,
      });
      for (let i = 0; i < 6; i += 1) {
        await unit.agents.createAgent({
          id: `agt_${randomUUID()}`,
          namespaceId: nsId,
          name: `List Agent ${i}`,
          configurationId: cfgId,
          backendId: null,
          harnessAuth: { method: "runtime" },
          executionMode: "embedded",
          gatewayManagedMode: true,
          sandboxPolicyEditing: false,
          servicePrincipalId: `spn_${randomUUID()}`,
          desiredRuntimeState: "stopped",
          status: "active",
          createdAt: now,
        });
        await unit.presets.createPreset({
          id: `pre_${randomUUID()}`,
          namespaceId: nsId,
          name: `Preset ${i}`,
          template: { configuration: { values: {} } },
          createdAt: now,
        });
        await unit.serviceAccounts.createServiceAccount({
          id: `sa_${randomUUID()}`,
          namespaceId: nsId,
          name: `ServiceAccount ${i}`,
        });
      }
    });

    // listNamespaces: 1 list-domain CTE total.
    counted.reset();
    const namespaces = await controller.listNamespaces(principalId);
    assert.ok(namespaces.some((ns) => ns.id === nsId));
    assert.equal(counted.counts.authzCtes, 1);
    assert.equal(counted.counts.fullSnapshots, 0);

    // listAgents: 1 Namespace check + 1 list-domain CTE across 6 Agents.
    counted.reset();
    const agents = await controller.listAgents(principalId, nsId);
    assert.equal(agents.length, 6);
    assert.equal(counted.counts.authzCtes, 2);
    assert.equal(counted.counts.fullSnapshots, 0);

    // listPresets: 1 Namespace check + 1 list-domain CTE across 6 Presets.
    counted.reset();
    const presets = await controller.listPresets(principalId, nsId);
    assert.equal(presets.length, 6);
    assert.equal(counted.counts.authzCtes, 2);
    assert.equal(counted.counts.fullSnapshots, 0);

    // listServiceAccounts: 1 Namespace check + 1 list-domain CTE across 6 ServiceAccounts.
    counted.reset();
    const serviceAccounts = await controller.listServiceAccounts(principalId, nsId);
    assert.equal(serviceAccounts.length, 6);
    assert.equal(counted.counts.authzCtes, 2);
    assert.equal(counted.counts.fullSnapshots, 0);

    // Closed read-context rejection on PostgreSQL (pool.max = 1) must fail closed without touching PG.
    let releaseEscaped!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseEscaped = resolve;
    });
    let escapedControllerGet!: Promise<unknown>;
    let escapedNested!: Promise<unknown>;
    let escapedWrite!: Promise<unknown>;
    let escapedScopedStore!: Promise<unknown>;
    await controller.withReadContext(async () => {
      escapedControllerGet = gate.then(() => controller.getNamespace(principalId, nsId));
      escapedNested = gate.then(() =>
        controller.withReadContext(() => controller.getNamespace(principalId, nsId)),
      );
      escapedWrite = gate.then(() => controller.transact(async () => "must-fail"));
      escapedScopedStore = gate.then(() =>
        state.loadNativeIAMAuthorizationState({
          principalId,
          action: "read",
          resourceKind: "namespace",
          namespaceId: nsId,
          resourceId: nsId,
        }),
      );
      void escapedControllerGet.catch(() => {});
      void escapedNested.catch(() => {});
      void escapedWrite.catch(() => {});
      void escapedScopedStore.catch(() => {});
    });
    counted.reset();
    releaseEscaped();
    await assert.rejects(escapedControllerGet, DependencyUnavailableError);
    await assert.rejects(escapedNested, ScopeViolationError);
    await assert.rejects(escapedWrite, ScopeViolationError);
    await assert.rejects(escapedScopedStore, ScopeViolationError);
    assert.equal(
      counted.counts.totalStatements,
      0,
      "escaped callbacks against a closed read context must reject before issuing any SQL",
    );
  },
);

test(
  "PostgreSQL HTTP GETs and streamed/non-streamed chat release connections, enforce fresh revocation, preserve durable audit ON/OFF, and hold AC-4 inventory invariance",
  { ...requiresPostgres, timeout: 45_000 },
  async (t) => {
    const runtimeRawPool = testPool(t, {
      connectionString: databaseUrl,
      max: 1,
      connectionTimeoutMillis: 3000,
    });
    const adminPool = testPool(t, { connectionString: databaseUrl, max: 2 });
    const counted = createCountingPool(runtimeRawPool);
    const runtimeState = new PostgresPlatformState(counted.pool);
    const adminState = new PostgresPlatformState(adminPool);
    const installation = await ensureInstallation(adminState);
    const mockChat = await createMockChatServer(t);

    const now = new Date().toISOString();
    const tag = randomUUID().slice(0, 8);
    const nsMain = `ns_${randomUUID()}`;
    const nsDrafts = `ns_${randomUUID()}`;
    const activeAgentId = `agt_${randomUUID()}`;
    const activeRevId = `rev_${randomUUID()}`;
    const activeCfgId = `cfg_${randomUUID()}`;
    const draftCfgId = `cfg_${randomUUID()}`;

    const callerSpnId = `spn_${randomUUID()}`;
    const revocableSpnId = `spn_${randomUUID()}`;
    const outsiderSpnId = `spn_${randomUUID()}`;
    const opRoleId = `role_${randomUUID()}`;
    const readRoleId = `role_${randomUUID()}`;
    const revocableOpBindId = `bind_${randomUUID()}`;
    const revocableReadBindId = `bind_${randomUUID()}`;

    await adminState.transact(async (unit) => {
      for (const [id, name] of [
        [nsMain, `HTTP Main NS ${tag}`],
        [nsDrafts, `HTTP Drafts NS ${tag}`],
      ] as const) {
        await unit.namespaces.createNamespace({ id, name, status: "provisioning", createdAt: now });
        await unit.namespaces.transitionNamespaceStatus(id, "provisioning", "ready");
      }
      for (const [cfgId, nsId] of [
        [activeCfgId, nsMain],
        [draftCfgId, nsDrafts],
      ] as const) {
        await unit.configurations.createConfiguration({
          id: cfgId,
          namespaceId: nsId,
          kind: "agent",
          generation: 1,
          createdAt: now,
        });
      }
      const activeSpn = `spn_${randomUUID()}`;
      await unit.agents.createAgent({
        id: activeAgentId,
        namespaceId: nsMain,
        name: `Active Chat Agent ${tag}`,
        configurationId: activeCfgId,
        backendId: null,
        harnessAuth: { method: "runtime" },
        executionMode: "embedded",
        gatewayManagedMode: true,
        sandboxPolicyEditing: false,
        servicePrincipalId: activeSpn,
        desiredRuntimeState: "running",
        status: "active",
        createdAt: now,
      });
      await unit.revisions.createRevision({
        id: activeRevId,
        namespaceId: nsMain,
        agentId: activeAgentId,
        revision: 1,
        backendId: null,
        configurationId: activeCfgId,
        configurationKind: "agent",
        configurationGeneration: 1,
        configuration: { gateway: { controlUi: { enabled: false } } },
        development: false,
        gatewayManagedMode: true,
        executionAdmission: { version: 2, mode: "unprotected" },
        harness: {
          id: "openclaw",
          version: "1.0.0",
          mode: "embedded",
          overrides: {},
          configuration: {},
        },
        compute: { id: "pg-http-compute", implementation: "kubernetes" },
        harnessAuth: { method: "runtime" },
        servicePrincipalId: activeSpn,
        createdAt: now,
      });
      await unit.agents.compareAndSetActiveRevision(nsMain, activeAgentId, undefined, activeRevId);
      await unit.agents.transitionAgentDesiredRuntimeState(
        nsMain,
        activeAgentId,
        "stopped",
        "running",
      );

      // Seed three Installation-scoped service principals + roles/bindings (plus a baseline human
      // principal if this DB has none yet so completeness probes pass).
      await adminState.queryInTransaction(
        unit,
        `INSERT INTO occ.iam_identities (id, namespace_id, agent_id, kind, issuer, subject)
         VALUES ($1, NULL, NULL, 'principal', $2, 'http-seed')
         ON CONFLICT DO NOTHING`,
        [`prn_${randomUUID()}`, `https://http-seed-${tag}.test`],
      );
      for (const spnId of [callerSpnId, revocableSpnId, outsiderSpnId]) {
        await adminState.queryInTransaction(
          unit,
          `INSERT INTO occ.iam_identities (id, namespace_id, agent_id, kind, issuer, subject)
           VALUES ($1, NULL, NULL, 'service_principal', NULL, NULL)`,
          [spnId],
        );
      }
      await adminState.queryInTransaction(
        unit,
        `INSERT INTO occ.iam_roles (id, namespace_id, name, permissions)
         VALUES ($1, $2, 'Chat Operator', $3::jsonb),
                ($4, $2, 'Agent Reader', $5::jsonb)`,
        [
          opRoleId,
          nsMain,
          JSON.stringify([
            { action: "read", resourceKind: "namespace" },
            { action: "read", resourceKind: "agent" },
            { action: "operate", resourceKind: "agent" },
          ]),
          readRoleId,
          JSON.stringify([
            { action: "read", resourceKind: "namespace" },
            { action: "read", resourceKind: "agent" },
          ]),
        ],
      );
      await adminState.queryInTransaction(
        unit,
        `INSERT INTO occ.iam_access_bindings (id, namespace_id, identity_subject_id, role_id)
         VALUES ($1, $2, $3, $4),
                ($5, $2, $6, $4),
                ($7, $2, $6, $8)`,
        [
          `bind_${randomUUID()}`,
          nsMain,
          callerSpnId,
          opRoleId,
          revocableOpBindId,
          revocableSpnId,
          revocableReadBindId,
          readRoleId,
        ],
      );
    });

    const auth = createControllerAuth({
      mode: "development",
      installationId: installation.id,
      baseURL: "https://console.oce.localhost",
      agentDomain: "agents.oce.localhost",
      secret: randomBytes(48).toString("base64url"),
    });
    const callerKey = (
      await auth.createServiceKey({
        principal: { id: callerSpnId, kind: "service_principal" },
        name: `caller-${tag}`,
      })
    ).key;
    const revocableKey = (
      await auth.createServiceKey({
        principal: { id: revocableSpnId, kind: "service_principal" },
        name: `revocable-${tag}`,
      })
    ).key;
    const outsiderKey = (
      await auth.createServiceKey({
        principal: { id: outsiderSpnId, kind: "service_principal" },
        name: `outsider-${tag}`,
      })
    ).key;

    const iamDriver = new NativeIAMDriver(runtimeState, { id: "pg-http-iam" });
    const baseCompute = createRuntimeLogComputeDriver({ id: "pg-http-compute" });
    const computeDriver: ComputeDriver = {
      ...baseCompute,
      implementation: "kubernetes",
      getChatCompletionsEndpoint: () => ({
        status: "available",
        url: mockChat.url,
        model: "mock-model",
      }),
    };
    const configDriver = createTestConfigurationDriver({ id: "pg-http-config" });
    const secretDriver = createTestSecretDriver({ id: "pg-http-secret" });
    const controller = new OpenClawController(installation, {
      state: runtimeState,
      recordOperations: false,
    });
    for (const driver of [iamDriver, computeDriver, configDriver, secretDriver]) {
      controller.registerDriver(driver);
      controller.selectDriver(driver.capability, driver.id);
    }

    let readContextCount = 0;
    const origWithReadContext = controller.withReadContext.bind(controller);
    controller.withReadContext = async <T>(work: () => Promise<T>): Promise<T> => {
      readContextCount += 1;
      return origWithReadContext(work);
    };

    const startApp = async (durableRequestAudit: boolean) => {
      const app = createFastifyApp({
        controller,
        iamDriver,
        computeDriver,
        configurationDriver: configDriver,
        secretDriver,
        resolveHarness: resolveApprovedHarness,
        auditSink: runtimeState.auditSink,
        ...(durableRequestAudit ? { durableRequestAuditSink: runtimeState.auditSink } : {}),
        auth,
        development: { enabled: false },
      });
      await app.listen({ host: "127.0.0.1", port: 0 });
      t.after(() => app.close());
      const { port } = app.server.address() as AddressInfo;
      return { app, baseUrl: `http://127.0.0.1:${port}` };
    };

    // --- A. Durable request audit OFF (pool.max = 1) ---
    const auditOff = await startApp(false);

    counted.reset();
    readContextCount = 0;
    for (const path of [
      "/namespaces",
      `/namespaces/${nsMain}`,
      `/namespaces/${nsMain}/agents`,
      `/namespaces/${nsMain}/agents/${activeAgentId}`,
    ]) {
      const res = await fetch(`${auditOff.baseUrl}${path}`, {
        headers: { "x-api-key": callerKey },
      });
      assert.equal(res.status, 200, `GET ${path} failed: ${await res.text()}`);
    }
    assert.equal(readContextCount, 4);
    assert.equal(counted.counts.fullSnapshots, 0);
    assert.equal(counted.counts.listAgentRefs, 0);

    // Denied GET on pool.max = 1 proves denial audit writes run after the read unit closes.
    counted.reset();
    readContextCount = 0;
    const deniedGet = await fetch(
      `${auditOff.baseUrl}/namespaces/${nsMain}/agents/${activeAgentId}`,
      { headers: { "x-api-key": outsiderKey } },
    );
    assert.equal(deniedGet.status, 403);
    assert.equal(readContextCount, 1);
    assert.equal(counted.counts.fullSnapshots, 0);

    // Non-streamed HTTP chat on pool.max = 1 (initial admission + final recheck).
    mockChat.setJsonMode();
    counted.reset();
    readContextCount = 0;
    const chatJsonRes = await fetch(`${auditOff.baseUrl}/agents/${activeAgentId}/chat`, {
      method: "POST",
      headers: { "x-api-key": callerKey, "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "hello" }] }),
    });
    assert.equal(chatJsonRes.status, 200, await chatJsonRes.clone().text());
    assert.equal(
      readContextCount,
      2,
      "chat must use one read unit for admission and one for final recheck",
    );
    assert.equal(counted.counts.fullSnapshots, 0);
    assert.equal(counted.counts.listAgentRefs, 0);

    // Streamed SSE chat on pool.max = 1: verify connection is released before upstream streaming.
    const heldOk = mockChat.prepareHeldStream();
    const sseOkPromise = fetch(`${auditOff.baseUrl}/agents/${activeAgentId}/chat`, {
      method: "POST",
      headers: { "x-api-key": callerKey, "content-type": "application/json" },
      body: JSON.stringify({ stream: true, messages: [{ role: "user", content: "stream" }] }),
    });
    await heldOk.waitUntilStreaming();
    // If initialAdmission held the single PG connection open across streaming, this query deadlocks.
    const probeWhileStreaming = await runtimeRawPool.query("SELECT 1 AS ok");
    assert.equal(probeWhileStreaming.rows[0]?.ok, 1);
    heldOk.finishStream();
    const sseOkRes = await sseOkPromise;
    assert.equal(sseOkRes.status, 200);
    const sseOkBody = await sseOkRes.text();
    assert.match(sseOkBody, /data:\s*\[DONE\]/);

    // Fresh final-check revocation during streamed SSE chat: assert HTTP 200 and live initial
    // bytes on the client before revoking operate mid-stream, read every received byte
    // incrementally, verify terminal [DONE] is never delivered, and verify 403/404 follow-ups.
    const heldRevoke = mockChat.prepareHeldStream();
    const sseRevokeRes = await fetch(`${auditOff.baseUrl}/agents/${activeAgentId}/chat`, {
      method: "POST",
      headers: { "x-api-key": revocableKey, "content-type": "application/json" },
      body: JSON.stringify({ stream: true, messages: [{ role: "user", content: "revoke me" }] }),
    });
    assert.equal(sseRevokeRes.status, 200);
    await heldRevoke.waitUntilStreaming();
    const reader = sseRevokeRes.body!.getReader();
    const decoder = new TextDecoder();
    let revokedBody = "";
    const firstChunk = await reader.read();
    assert.equal(firstChunk.done, false, "expected live initial SSE bytes before revocation");
    revokedBody += decoder.decode(firstChunk.value, { stream: true });
    assert.match(revokedBody, /initial-chunk-/);

    await adminPool.query(`DELETE FROM occ.iam_access_bindings WHERE id = $1`, [revocableOpBindId]);
    heldRevoke.finishStream();
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) {
          break;
        }
        revokedBody += decoder.decode(next.value, { stream: true });
      }
      revokedBody += decoder.decode();
    } catch {
      // Aborted stream closes before terminal delivery.
    }
    assert.doesNotMatch(
      revokedBody,
      /\[DONE\]/,
      "revoked stream must never emit terminal [DONE] marker",
    );
    await waitForAuditCount(adminPool, revocableSpnId, "openclaw.agents.chat.interrupted", 1);

    const followUp403 = await fetch(`${auditOff.baseUrl}/agents/${activeAgentId}/chat`, {
      method: "POST",
      headers: { "x-api-key": revocableKey, "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "after revoke" }] }),
    });
    assert.equal(followUp403.status, 403);
    await adminPool.query(`DELETE FROM occ.iam_access_bindings WHERE id = $1`, [
      revocableReadBindId,
    ]);
    const followUp404 = await fetch(`${auditOff.baseUrl}/agents/${activeAgentId}/chat`, {
      method: "POST",
      headers: { "x-api-key": revocableKey, "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "after full revoke" }] }),
    });
    assert.equal(followUp404.status, 404);

    // Verify persisted audit records for durable-audit-OFF denial and chat turns.
    await waitForAuditCount(adminPool, callerSpnId, "openclaw.agents.chat.completed", 2);
    const denialAuditOff = await adminPool.query<{ kind: string; outcome: string }>(
      `SELECT kind, outcome FROM occ.audit_events
        WHERE actor_id = $1 AND resource_id = $2`,
      [outsiderSpnId, activeAgentId],
    );
    assert.ok(
      denialAuditOff.rows.some((r) => r.kind === "authorization_denial" && r.outcome === "denied"),
      "expected persisted authorization_denial audit row for denied GET",
    );

    // --- B. Durable request audit ON (pool.max = 1) ---
    const auditOn = await startApp(true);
    mockChat.setJsonMode();
    counted.reset();
    const auditedGetOk = await fetch(
      `${auditOn.baseUrl}/namespaces/${nsMain}/agents/${activeAgentId}`,
      { headers: { "x-api-key": callerKey } },
    );
    assert.equal(auditedGetOk.status, 200);
    const auditedGetDenied = await fetch(
      `${auditOn.baseUrl}/namespaces/${nsMain}/agents/${activeAgentId}`,
      { headers: { "x-api-key": outsiderKey } },
    );
    assert.equal(auditedGetDenied.status, 403);
    const auditedChat = await fetch(`${auditOn.baseUrl}/agents/${activeAgentId}/chat`, {
      method: "POST",
      headers: { "x-api-key": callerKey, "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "audited chat" }] }),
    });
    assert.equal(auditedChat.status, 200);
    await auditedChat.json();
    // Wait deterministically for relayAgentChat's post-response terminal audit event to commit.
    await waitForAuditCount(adminPool, callerSpnId, "openclaw.agents.chat.completed", 3);
    assert.equal(counted.counts.fullSnapshots, 0);
    assert.equal(counted.counts.listAgentRefs, 0);

    // Verify durable request-audit rows were persisted alongside chat admission/completion.
    const durableReqAudits = await adminPool.query<{ action: string; outcome: string }>(
      `SELECT action, outcome FROM occ.audit_events
        WHERE actor_id = $1 AND action IN ($2, $3)`,
      [callerSpnId, API_REQUEST_AUDIT_ACTIONS.admitted, API_REQUEST_AUDIT_ACTIONS.result],
    );
    assert.ok(
      durableReqAudits.rows.some((r) => r.action === API_REQUEST_AUDIT_ACTIONS.admitted),
      "expected openclaw.api.request.admitted audit row when durable request audit is enabled",
    );
    assert.ok(
      durableReqAudits.rows.some((r) => r.action === API_REQUEST_AUDIT_ACTIONS.result),
      "expected openclaw.api.request.result audit row when durable request audit is enabled",
    );

    // --- C. AC-4 Deterministic HTTP inventory independence (N vs N+50 unrelated draft Agents) ---
    let completedChatAudits = 3;
    const measureHttpGet = async () => {
      counted.reset();
      const res = await fetch(`${auditOff.baseUrl}/namespaces/${nsMain}/agents/${activeAgentId}`, {
        headers: { "x-api-key": callerKey },
      });
      assert.equal(res.status, 200);
      const payload = (await res.json()) as { data: { id: string } };
      assert.equal(payload.data.id, activeAgentId);
      return { ...counted.counts };
    };
    const measureHttpChat = async () => {
      mockChat.setJsonMode();
      counted.reset();
      const res = await fetch(`${auditOff.baseUrl}/agents/${activeAgentId}/chat`, {
        method: "POST",
        headers: { "x-api-key": callerKey, "content-type": "application/json" },
        body: JSON.stringify({ messages: [{ role: "user", content: "ac4 check" }] }),
      });
      assert.equal(res.status, 200);
      await res.json();
      completedChatAudits += 1;
      await waitForAuditCount(
        adminPool,
        callerSpnId,
        "openclaw.agents.chat.completed",
        completedChatAudits,
      );
      return { ...counted.counts };
    };

    const getBefore = await measureHttpGet();
    const chatBefore = await measureHttpChat();

    // Seed 50 real unrelated draft Agents (25 in the same Namespace + 25 in another Namespace).
    await adminState.transact(async (unit) => {
      for (let i = 0; i < 50; i += 1) {
        const targetNs = i < 25 ? nsMain : nsDrafts;
        const targetCfg = i < 25 ? activeCfgId : draftCfgId;
        await unit.agents.createAgent({
          id: `agt_${randomUUID()}`,
          namespaceId: targetNs,
          name: `Draft Scale Agent ${i} ${tag}`,
          configurationId: targetCfg,
          backendId: null,
          harnessAuth: { method: "runtime" },
          executionMode: "embedded",
          gatewayManagedMode: true,
          sandboxPolicyEditing: false,
          servicePrincipalId: `spn_${randomUUID()}`,
          desiredRuntimeState: "stopped",
          status: "active",
          createdAt: now,
        });
      }
    });

    const getAfter = await measureHttpGet();
    const chatAfter = await measureHttpChat();

    assert.deepEqual(
      getAfter,
      getBefore,
      "GET /namespaces/:id/agents/:agentId statement and returned-row counts must be invariant to +50 draft Agents",
    );
    assert.deepEqual(
      chatAfter,
      chatBefore,
      "POST /agents/:id/chat statement and returned-row counts must be invariant to +50 draft Agents",
    );
    assert.equal(getAfter.fullSnapshots, 0);
    assert.equal(getAfter.listAgentRefs, 0);
    assert.equal(chatAfter.fullSnapshots, 0);
    assert.equal(chatAfter.listAgentRefs, 0);
  },
);
