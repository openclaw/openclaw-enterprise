import assert from "node:assert/strict";
import { GatewayVersionEvidenceFailure } from "../../apps/controller/src/drivers/compute/ownership-failure.ts";
import { GatewayPodAdmissionWaitEnded } from "../../apps/controller/src/drivers/compute/ownership-failure.ts";
import { checkGatewayPodAdmissionWait } from "../../apps/controller/src/drivers/compute/kubernetes/gateway-version.ts";
import { withComputeWorkWaiting } from "../../apps/controller/src/drivers/compute/operation-context.ts";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import Type from "typebox";
import pg from "pg";
import { NativeIAMDriver } from "../../packages/iam/src/index.ts";
import { createControllerAuthority } from "../../packages/occ/src/controller-authority.ts";
import { authorizeObservedGatewayGate } from "../../apps/controller/src/worker/gateway-version-gate.ts";
import { holdWorkerStatements } from "./postgres-agent-provisioning-fixture.ts";

import {
  AuthorizationDeniedError,
  DependencyUnavailableError,
  PostgresPlatformState,
  WorkClaimLostError,
  type ClaimedWork,
} from "../../packages/occ/src/index.ts";
import { asRecord } from "../../packages/utils/src/objects.ts";
import { openShellDelivery } from "./postgres-agent-provisioning-dependency-cases.ts";
import { withProvisioningLifecycle } from "./postgres-agent-provisioning-transport-fixture.ts";
import { Meta } from "../../packages/contracts/src/api/common.ts";
import {
  AgentProvisioningResponse,
  AgentProvisioningStatusResponse,
  InstallationResponse,
  NamespaceAgentCapabilitiesResponse,
} from "../../packages/contracts/src/api/resources.ts";
import { assertApiError } from "../helpers/api-error.ts";
import { signInToControllerApp } from "../helpers/auth-session.ts";
import {
  controllerIAMConfiguration,
  defaultUsersIAM,
  retainedProvisioningRoles,
} from "../helpers/default-users-iam.ts";
import { databaseUrl, requiresPostgres } from "../helpers/postgres-database.mjs";
import { waitFor } from "../helpers/wait-for.ts";
import {
  createFixture,
  createModelSource,
  handedOff,
  provisioningBody,
  provisioningError,
  provisioningRow,
  storedProvisioningCounts,
  type Fixture,
} from "./postgres-agent-provisioning-setup.ts";

// Each case runs the real Fastify API and controller worker over PostgreSQL, Native IAM and the
// development Compute fixture. Both start with the Default users `iam` configuration (RFC-0026),
// whose Group binding names this case's Namespace, so the member's Agent create comes only from
// the configured Group and the rest from the Owner bindings that provisioning writes.

type Session = Awaited<ReturnType<typeof signInToControllerApp>>;

// The fields of the account answer that these cases read.
const CreatedAccountResponse = Type.Object({
  data: Type.Object({ id: Type.String(), principalId: Type.String() }),
  meta: Meta,
});

async function memberFixture(context: TestContext) {
  const namespaceName = `members-${randomUUID().slice(0, 8)}`;
  const iam = {
    ...defaultUsersIAM(),
    roleBindings: [
      { group: "default-user", role: "agent_creator", scope: { namespace: namespaceName } },
    ],
  };
  const fixture = await createFixture(context, {
    iam: controllerIAMConfiguration(iam),
  });
  const namespace = await fixture.bootstrapNamespace(namespaceName);
  return { fixture, namespace };
}

// A password account created by the administrator, with no grant unless `roleId` seeds one. It
// joins the configured default-user Group as it is created.
async function member(fixture: Fixture, name: string, { roleId }: { roleId?: string } = {}) {
  const credentials = {
    email: `provisioning-${name}-${randomUUID()}@example.test`,
    password: `generated-password-${randomUUID()}`,
  };
  const created = await fixture.requestChecked(
    CreatedAccountResponse,
    "POST",
    "/api/auth/accounts",
    {
      body: { ...credentials, ...(roleId === undefined ? {} : { roleId }) },
    },
  );
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return {
    userId: created.data.id,
    principalId: created.data.principalId,
    session: await signInToControllerApp(fixture.app, credentials),
  };
}

// The fixture's requests, sent as one member.
function as(fixture: Fixture, session: Session) {
  return {
    requestChecked: ((schema, method, path, options) =>
      fixture.requestChecked(schema, method, path, {
        ...options,
        session,
      })) as Fixture["requestChecked"],
  };
}

test(
  "a Default user provisions an Agent and owns what the worker creates",
  { ...requiresPostgres, timeout: 60_000 },
  async (context) => {
    const { fixture, namespace } = await memberFixture(context);
    const alice = await member(fixture, "alice");
    const bob = await member(fixture, "bob");

    // A member cannot read the Installation, so the console reads the Namespace's Agent
    // capabilities. They now include guided provisioning, as the Installation reports it.
    const installation = await fixture.requestChecked(InstallationResponse, "GET", "/installation");
    assert.equal(installation.status, 200, JSON.stringify(installation.body));
    const reported = installation.data.capabilities;
    assert.ok(
      reported?.agentProvisioning,
      "the development Compute fixture supports guided provisioning",
    );
    const memberView = await fixture.requestChecked(
      NamespaceAgentCapabilitiesResponse,
      "GET",
      `/namespaces/${namespace.id}/agent-capabilities`,
      { session: alice.session },
    );
    assert.equal(memberView.status, 200, JSON.stringify(memberView.body));
    assert.deepEqual(memberView.data, { capabilities: reported });

    // Alice creates the model Source, so her Owner binding lets her operate it.
    const sourceId = await createModelSource(as(fixture, alice.session), namespace.id);
    const body = provisioningBody(sourceId);

    // Turning off gatewayManagedMode stays Installation administration. The refusal names that
    // field and stores no provisioning work.
    const managedModeOff = await fixture.request(
      "POST",
      `/namespaces/${namespace.id}/agents/provision`,
      { body: { ...body, gatewayManagedMode: false }, session: alice.session },
    );
    assertApiError(managedModeOff, 403, "FORBIDDEN");
    assert.match(
      provisioningError(managedModeOff).message,
      /changing gatewayManagedMode needs Installation administer/,
    );
    assert.deepEqual(await storedProvisioningCounts(fixture.pool, namespace.id), {
      jobs: 0,
      agents: 0,
    });

    // Without Installation administer, Alice's request is admitted.
    const admitted = await fixture.requestChecked(
      AgentProvisioningResponse,
      "POST",
      `/namespaces/${namespace.id}/agents/provision`,
      { body, session: alice.session },
    );
    assert.equal(admitted.status, 202, JSON.stringify(admitted.body));
    // Bob may provision in the same Namespace, but only the requester reads a job's status.
    const bobStatus = await fixture.request("GET", admitted.data.provisioning.url, {
      session: bob.session,
    });
    assertApiError(bobStatus, 403, "FORBIDDEN");

    await fixture.startWorker({ stopAtHandoff: admitted.data.provisioning.workId });
    const status = await waitFor("Alice's provisioning to hand off its deployment", async () => {
      const observed = await fixture.requestChecked(
        AgentProvisioningStatusResponse,
        "GET",
        admitted.data.provisioning.url,
        { session: alice.session },
      );
      assert.equal(observed.status, 200, JSON.stringify(observed.body));
      assert.notEqual(observed.data.status, "failed", JSON.stringify(observed.body));
      return observed.data.revisionId !== undefined ? handedOff(observed.data) : undefined;
    });
    fixture.cancelProvisioningAtTeardown(namespace.id, status.agentId);

    // The worker binds Alice to the configured Owner Role on the Agent and Configuration it
    // created for her, in the transaction that creates them.
    const owners = await fixture.pool.query<{ id: string; resource_id: string }>(
      `SELECT id, resource_id FROM occ.iam_access_bindings
       WHERE namespace_id = $1 AND identity_subject_id = $2 AND role_id = 'role_config_owner'
         AND resource_kind IN ('agent', 'configuration')
       ORDER BY resource_kind`,
      [namespace.id, alice.principalId],
    );
    assert.deepEqual(owners.rows, [
      { id: `binding_owner_${status.agentId}`, resource_id: status.agentId },
      { id: `binding_owner_${status.configurationId}`, resource_id: status.configurationId },
    ]);

    // The worker grants the Agent's principal operate on Alice's model Source and audits each
    // grant as a deploy writes it, with Alice as actor.
    const sourceIds = [sourceId];
    const audited = await fixture.pool.query<{
      resource_id: string;
      actor_id: string;
      agent_id: string;
    }>(
      `SELECT resource_id, actor_id, details->>'agentId' AS agent_id FROM occ.audit_events
       WHERE namespace_id = $1 AND action = 'openclaw.iam.access_bindings.create'
         AND details->>'reason' = 'agent_deploy'
       ORDER BY resource_id`,
      [namespace.id],
    );
    assert.deepEqual(
      audited.rows,
      sourceIds.map((id) => ({
        resource_id: id,
        actor_id: alice.principalId,
        agent_id: status.agentId,
      })),
    );
    const grants = await fixture.pool.query<{ resource_id: string }>(
      `SELECT binding.resource_id FROM occ.iam_access_bindings AS binding
       JOIN occ.agents AS agent
         ON agent.namespace_id = binding.namespace_id
        AND agent.service_principal_id = binding.identity_subject_id
       WHERE binding.namespace_id = $1 AND agent.id = $2 AND binding.resource_kind = 'credential_source'
       ORDER BY binding.resource_id`,
      [namespace.id, status.agentId],
    );
    assert.deepEqual(
      grants.rows.map(({ resource_id: id }) => id),
      sourceIds,
    );

    // Alice reads her Agent through her Owner binding; Bob, who holds only the Group's create
    // grants, is refused.
    const agentPath = `/namespaces/${namespace.id}/agents/${status.agentId}`;
    assert.equal((await fixture.request("GET", agentPath, { session: alice.session })).status, 200);
    // At handoff there is no serving revision yet. Only the original requester can
    // reach the availability check through the exact Owner binding.
    const chat = `/agents/${status.agentId}/chat`;
    const turn = { messages: [{ role: "user", content: "Hello" }] };
    assertApiError(
      await fixture.request("POST", chat, { session: alice.session, body: turn }),
      503,
      "DEPENDENCY_UNAVAILABLE",
    );
    assertApiError(
      await fixture.request("POST", chat, { session: bob.session, body: turn }),
      404,
      "NOT_FOUND",
    );
    assertApiError(
      await fixture.request("GET", agentPath, { session: bob.session }),
      403,
      "FORBIDDEN",
    );
  },
);

test(
  "provisioning stops when its requester's account is disabled before the worker runs",
  { ...requiresPostgres, timeout: 60_000 },
  async (context) => {
    const { fixture, namespace } = await memberFixture(context);
    const alice = await member(fixture, "alice");
    const sourceId = await createModelSource(as(fixture, alice.session), namespace.id);
    const body = provisioningBody(sourceId);
    const admitted = await fixture.requestChecked(
      AgentProvisioningResponse,
      "POST",
      `/namespaces/${namespace.id}/agents/provision`,
      { body, session: alice.session },
    );
    assert.equal(admitted.status, 202, JSON.stringify(admitted.body));

    // Alice's account is disabled while her work waits in the queue. This password-only
    // profile offers no account controls, so the case writes the row change that
    // POST /api/auth/accounts/:userId/disable commits under Google or OIDC sign-in. Her Group
    // binding and Source Owner bindings stay, so only the account check can stop the work.
    const disabled = await fixture.pool.query(
      `UPDATE occ.human_authentication_accounts
       SET disabled = true, version = version + 1 WHERE user_id = $1`,
      [alice.userId],
    );
    assert.equal(disabled.rowCount, 1);

    // The worker holds the requester's account before it writes anything: the work fails
    // permanently, and no Agent, Configuration, Owner binding or grant exists.
    await fixture.startWorker();
    const row = await waitFor("the disabled requester's provisioning to fail", async () => {
      const observed = await provisioningRow(fixture.pool, namespace.id, body.requestId);
      return observed.status === "failed" ? observed : undefined;
    });
    assert.equal(row.agent_id, null);
    assert.equal(row.configuration_id, null);
    const work = await fixture.pool.query<{ state: string; reason_code: string | null }>(
      `SELECT state, reason_code FROM occ.controller_work
       WHERE work_kind = 'provisioning' AND namespace_id = $1 AND idempotency_key = $2`,
      [namespace.id, admitted.data.provisioning.workId],
    );
    assert.deepEqual(work.rows, [
      { state: "failed_permanent", reason_code: "PROVISIONING_REJECTED" },
    ]);
    assert.deepEqual(await storedProvisioningCounts(fixture.pool, namespace.id), {
      jobs: 1,
      agents: 0,
    });
    const configurations = await fixture.pool.query(
      "SELECT id FROM occ.configurations WHERE namespace_id = $1",
      [namespace.id],
    );
    assert.equal(configurations.rowCount, 0);
    const agentBindings = await fixture.pool.query(
      `SELECT id FROM occ.iam_access_bindings
       WHERE namespace_id = $1 AND resource_kind IN ('agent', 'configuration')`,
      [namespace.id],
    );
    assert.equal(agentBindings.rowCount, 0);
  },
);

test(
  "provisioning that turns off gatewayManagedMode stops when its requester loses Installation administer",
  { ...requiresPostgres, timeout: 60_000 },
  async (context) => {
    const { fixture, namespace } = await memberFixture(context);
    // Carol administers the Installation: her account is created with the bootstrap
    // administrator's Role, which the account API binds to the Installation. She also joins the
    // default-user Group, so her Agent create comes from the configured Group binding.
    const administrators = await fixture.pool.query<{ role_id: string }>(
      `SELECT role_id FROM occ.iam_access_bindings
       WHERE identity_subject_id = $1 AND namespace_id IS NULL AND resource_kind IS NULL`,
      [await fixture.administratorPrincipalId()],
    );
    assert.equal(administrators.rows.length, 1, JSON.stringify(administrators.rows));
    const administratorRoleId = administrators.rows[0]?.role_id;
    assert.ok(administratorRoleId);
    const carol = await member(fixture, "carol", { roleId: administratorRoleId });
    const sourceId = await createModelSource(as(fixture, carol.session), namespace.id);
    const body = { ...provisioningBody(sourceId), gatewayManagedMode: false };

    // While she administers the Installation, turning off gatewayManagedMode is admitted.
    const admitted = await fixture.requestChecked(
      AgentProvisioningResponse,
      "POST",
      `/namespaces/${namespace.id}/agents/provision`,
      { body, session: carol.session },
    );
    assert.equal(admitted.status, 202, JSON.stringify(admitted.body));
    // Her Installation administration ends while the work waits in the queue. This deletes the
    // binding that the account API seeded for her. Her Group binding and Source Owner bindings
    // stay, so only the stored plan's gatewayManagedMode check can stop the work.
    const revoked = await fixture.pool.query(
      `DELETE FROM occ.iam_access_bindings WHERE identity_subject_id = $1 AND role_id = $2`,
      [carol.principalId, administratorRoleId],
    );
    assert.equal(revoked.rowCount, 1);
    // The worker checks the stored plan again before it writes anything: the work fails
    // permanently, and no Agent or Configuration exists.
    await fixture.startWorker();
    const row = await waitFor("the revoked administrator's provisioning to fail", async () => {
      const observed = await provisioningRow(fixture.pool, namespace.id, body.requestId);
      return observed.status === "failed" ? observed : undefined;
    });
    assert.equal(row.agent_id, null);
    assert.equal(row.configuration_id, null);
    const work = await fixture.pool.query<{ state: string; reason_code: string | null }>(
      `SELECT state, reason_code FROM occ.controller_work
       WHERE work_kind = 'provisioning' AND namespace_id = $1 AND idempotency_key = $2`,
      [namespace.id, admitted.data.provisioning.workId],
    );
    assert.deepEqual(work.rows, [
      { state: "failed_permanent", reason_code: "PROVISIONING_REJECTED" },
    ]);
    assert.deepEqual(await storedProvisioningCounts(fixture.pool, namespace.id), {
      jobs: 1,
      agents: 0,
    });
    const configurations = await fixture.pool.query(
      "SELECT id FROM occ.configurations WHERE namespace_id = $1",
      [namespace.id],
    );
    assert.equal(configurations.rowCount, 0);

    // The status read and the retry check the stored plan too, so both refuse her and name the
    // field.
    for (const [method, path] of [
      ["GET", admitted.data.provisioning.url],
      ["POST", `${admitted.data.provisioning.url}/retry`],
    ] as const) {
      const refused = await fixture.request(method, path, { session: carol.session });
      assertApiError(refused, 403, "FORBIDDEN");
      assert.match(
        provisioningError(refused).message,
        /changing gatewayManagedMode needs Installation administer/,
      );
    }
  },
);

function versionMemberIAM(name: string) {
  const kinds = ["agent", "configuration"] as const;
  const groups = kinds.map((kind) => name + "-" + kind);
  const defaults = defaultUsersIAM();
  const iam = controllerIAMConfiguration({
    ...defaults,
    defaultUserGroups: groups,
    roles: [
      ...defaults.roles,
      ...kinds.map((kind) => ({
        id: "version_" + kind,
        permissions: [`${kind}:create` as const],
      })),
    ],
    roleBindings: kinds.map((kind, i) => ({
      group: groups[i]!,
      role: "version_" + kind,
      scope: { namespace: name },
    })),
  });
  return { kinds, groups, iam };
}

test(
  "a queued Gateway version check audits the exact Namespace create denial",
  { ...requiresPostgres, timeout: 60_000 },
  async (context) => {
    const openShell = await openShellDelivery(context, true);
    // Real version capability from the selected immutable Kubernetes image.
    // Namespace bootstrap uses the usual provisioning fixture lifecycle.
    const computeDriver = withProvisioningLifecycle(openShell.computeDriver);
    // Tripwires only: a denied dispatch must not contact a registry, cluster or Job.
    assert.ok(computeDriver.measureGatewayVersion && computeDriver.cleanupGatewayVersion);
    let backendCalls = 0;
    const unexpectedEffect = async (): Promise<never> => {
      backendCalls++;
      throw new Error("Gateway version denial reached a backend effect");
    };
    Object.assign(computeDriver, {
      measureGatewayVersion: unexpectedEffect,
      cleanupGatewayVersion: unexpectedEffect,
    });
    const name = "version-grants-" + randomUUID().slice(0, 8);
    const { kinds, groups, iam } = versionMemberIAM(name);
    const fixture = await createFixture(context, { openShell, computeDriver, iam });
    const namespace = await fixture.bootstrapNamespace(name);
    const caller = await member(fixture, "version");
    const { principalId: actor, session } = caller;
    const route = `/namespaces/${namespace.id}/agents/import-version-checks`;
    for (const [i, kind] of kinds.entries()) {
      const body = { requestId: "req_" + crypto.randomUUID(), backupVersion: "2026.12.14" };
      const admitted = await fixture.request("POST", route, { body, session });
      assert.equal(admitted.status, 202);
      const data = asRecord(asRecord(admitted.body)?.data);
      assert.ok(data && typeof data.checkId === "string");
      assert.equal(data.status, "pending");
      assert.match(data.checkId, /^ivc_[a-f0-9]{64}$/u);
      const id = data.checkId;
      // Memberships are assigned on account creation. Remove only this member's
      // path to one Namespace create grant, leaving the other grant in place.
      const removed = await fixture.pool.query<{
        namespace_id: string | null;
        group_id: string;
        principal_id: string;
      }>(
        `DELETE FROM occ.iam_group_memberships m USING occ.iam_groups g, occ.iam_access_bindings b
           WHERE m.principal_id=$1 AND m.group_id=g.id AND g.name=$2 AND b.group_subject_id=g.id
             AND b.namespace_id=$3 AND b.role_id=$4
           RETURNING m.namespace_id,m.group_id,m.principal_id`,
        [actor, groups[i], namespace.id, "role_config_version_" + kind],
      );
      assert.equal(removed.rowCount, 1);
      const membership = removed.rows[0]!;
      try {
        await fixture.startWorker();
        const terminal = await waitFor("Gateway version dispatch refusal", async () => {
          const row = (
            await fixture.pool.query(
              "SELECT state,actor_id,reason_code,gateway_version_started,gateway_package_version FROM occ.controller_work WHERE idempotency_key=$1 AND namespace_id=$2",
              [id, namespace.id],
            )
          ).rows[0];
          return row?.state === "failed_permanent" ? row : undefined;
        });
        assert.deepEqual(terminal, {
          state: "failed_permanent",
          actor_id: actor,
          reason_code: "GATEWAY_VERSION_DISPATCH_AUTHORIZATION",
          gateway_version_started: false,
          gateway_package_version: null,
        });
        const events = await fixture.pool.query(
          `SELECT actor_id,resource_kind,resource_id,outcome,details FROM occ.audit_events
              WHERE namespace_id=$1 AND kind='authorization_denial' AND action='openclaw.agents.import_version.create'
                AND details->>'workId'=$2`,
          [namespace.id, id],
        );
        assert.equal(events.rowCount, 1);
        const event = events.rows[0]!;
        assert.equal(event.actor_id, actor);
        assert.equal(event.resource_kind, kind);
        assert.equal(event.resource_id, namespace.id);
        assert.equal(event.outcome, "denied");
        const meta = event.details.__occAuditMetadata;
        assert.equal(meta.reasonCode, "AUTHORIZATION_DENIED");
        assert.equal(meta.iamDriverId, "native-iam");
        assert.equal(meta.decisionReason, "No matching access binding was reported.");
        assert.equal(backendCalls, 0);
        assert.deepEqual(meta.authorization, {
          principalId: actor,
          action: "create",
          resource: { kind, namespaceId: namespace.id, id: namespace.id },
        });
        assert.equal(event.details.code, terminal.reason_code);
        assert.deepEqual(event.details.iamEvidence, {
          identityId: actor,
          groupIds: [],
          bindingIds: [],
          roleIds: [],
          restrictionIds: [],
        });
      } finally {
        await fixture.stopWorker();
        await fixture.pool.query(
          "INSERT INTO occ.iam_group_memberships(namespace_id,group_id,principal_id) VALUES($1,$2,$3)",
          [membership.namespace_id, membership.group_id, membership.principal_id],
        );
      }
      const reply = await fixture.request("GET", route + "/" + id, { session });
      assert.equal(reply.status, 200);
      assert.deepEqual(asRecord(reply.body)?.data, {
        ...data,
        status: "failed",
        failure: "authorization",
      });
    }
  },
);

test(
  "a queued Gateway version check reports an unavailable IAM read without auditing a denial",
  { ...requiresPostgres, timeout: 60_000 },
  async (context) => {
    const openShell = await openShellDelivery(context, true);
    const computeDriver = withProvisioningLifecycle(openShell.computeDriver);
    const outage = { target: "", disconnected: false };
    const transactionsReadingCheck = new Set<number>();
    const fixture = await createFixture(context, {
      computeDriver,
      openShell,
      // Earlier cases share this Installation. Their Owner bindings still need
      // the configured Role at startup. This case adds no grants or memberships.
      iam: retainedProvisioningRoles(),
      // Observe the exact leased work on its worker connection. Close that
      // connection at Native IAM's policy read. The real pg client then fails;
      // neither the decision nor the public/queue failure is supplied by the test.
      async beforeWorkerStatement(statement, values, pid, closeOwnConnection) {
        if (/^(?:BEGIN|COMMIT|ROLLBACK)\b/u.test(statement)) {
          transactionsReadingCheck.delete(pid);
        }
        if (!outage.target || outage.disconnected) {
          return;
        }
        if (
          values?.[0] === outage.target &&
          /FROM occ\.controller_work WHERE idempotency_key = \$1/u.test(statement)
        ) {
          transactionsReadingCheck.add(pid);
        } else if (
          transactionsReadingCheck.has(pid) &&
          statement.includes("FROM occ.iam_identities) v)")
        ) {
          outage.disconnected = true;
          await closeOwnConnection();
        }
      },
    });
    const namespace = await fixture.bootstrapNamespace(
      "version-outage-" + randomUUID().slice(0, 8),
    );
    const route = `/namespaces/${namespace.id}/agents/import-version-checks`;
    const body = { requestId: "req_" + randomUUID(), backupVersion: "2026.12.14" };
    const admitted = await fixture.request("POST", route, { body });
    assert.equal(admitted.status, 202);
    const pending = asRecord(asRecord(admitted.body)?.data);
    assert.ok(pending && typeof pending.checkId === "string" && pending.status === "pending");
    const checkId = pending.checkId;
    outage.target = checkId;
    try {
      await fixture.startWorker();
      const terminal = await waitFor("the queued Gateway version IAM read to fail", async () => {
        const { rows } = await fixture.pool.query(
          `SELECT state, reason_code, attempt_count, gateway_version_started,
             gateway_creation_resolved, gateway_creation_receipt, gateway_package_version FROM occ.controller_work
             WHERE namespace_id=$1 AND idempotency_key=$2`,
          [namespace.id, checkId],
        );
        return rows[0]?.state === "failed_permanent" ? rows[0] : undefined;
      });
      assert.equal(outage.disconnected, true);
      assert.deepEqual(terminal, {
        state: "failed_permanent",
        reason_code: "GATEWAY_VERSION_DEPENDENCY_UNAVAILABLE",
        attempt_count: 1,
        gateway_version_started: false,
        gateway_creation_resolved: false,
        gateway_creation_receipt: null,
        gateway_package_version: null,
      });
    } finally {
      await fixture.stopWorker();
    }
    // Restored reads must reauthorize, reuse the same result and expose no
    // SQL/Driver diagnostics, inferred grant decision, package or comparison.
    const expected = { ...pending, status: "failed", failure: "dependency" };
    const get = await fixture.request("GET", route + "/" + checkId);
    assert.equal(get.status, 200);
    assert.deepEqual(asRecord(get.body)?.data, expected);
    const replay = await fixture.request("POST", route, { body });
    assert.equal(replay.status, 202);
    assert.deepEqual(asRecord(replay.body)?.data, expected);
    const denials = await fixture.pool.query(
      `SELECT 1 FROM occ.audit_events WHERE namespace_id=$1 AND kind='authorization_denial'
         AND action='openclaw.agents.import_version.create'`,
      [namespace.id],
    );
    assert.equal(denials.rowCount, 0);
  },
);

test(
  "released Gateway handoffs are private and single-use across PostgreSQL claim recovery",
  { ...requiresPostgres, timeout: 60000 },
  async (context) => {
    const openShell = await openShellDelivery(context, true);
    const fixture = await createFixture(context, {
      openShell,
      iam: retainedProvisioningRoles(),
      computeDriver: withProvisioningLifecycle(openShell.computeDriver),
    });
    const namespace = await fixture.bootstrapNamespace(
      "version-resume-" + randomUUID().slice(0, 8),
    );
    const route = `/namespaces/${namespace.id}/agents/import-version-checks`;
    const tx = fixture.state.transactWithQueue.bind(fixture.state);
    // Real admission, transaction rollback, queue claims and lease expiry.
    // These opaque IDs exercise PostgreSQL, not Kubernetes evidence.
    for (const crashAfterTake of [false, true]) {
      const body = { requestId: "req_" + randomUUID(), backupVersion: "2026.12.14" };
      const admitted = await fixture.request("POST", route, { body });
      assert.equal(admitted.status, 202);
      const pending = asRecord(asRecord(admitted.body)?.data);
      assert.ok(pending && typeof pending.checkId === "string" && pending.status === "pending");
      const key = pending.checkId;
      async function claimExact(duration = 30000) {
        await waitFor("exact handoff available", async () =>
          tx(async (_u, q) => {
            const work = await q.findWork(key);
            return work?.state === "queued" && work.availableAt.getTime() <= Date.now()
              ? true
              : undefined;
          }),
        );
        return tx(
          async (_unit, q) => {
            const work = await q.claim();
            // An unrelated claim rolls back with the assertion.
            assert.ok(work && work.kind === "gateway_version" && work.idempotencyKey === key);
            return work;
          },
          { leaseDurationMs: duration },
        );
      }
      const first = await claimExact();
      assert.ok(first.gatewayImageDigest);
      const released = {
        jobUid: randomUUID(),
        podUid: randomUUID(),
        podName: "fixture-pod",
        imageDigest: first.gatewayImageDigest,
        configDigest: "sha256:" + "a".repeat(64),
        deadlineMs: Date.now() + 120000,
      };
      await tx(async (_u, q) => {
        await q.startGatewayVersion(first, "fixture:" + randomUUID());
        await q.recordGatewayVersionCreation(first, released.jobUid);
        await q.recordGatewayRelease(first, released);
      });
      const rollback = new Error("rollback handoff");
      await assert.rejects(
        tx(async (_u, q) => {
          await q.saveGatewayContinuation(first);
          await q.defer(first, { code: "GATEWAY_VERSION_OBSERVATION_DEFERRED" }, { delayMs: 1 });
          throw rollback;
        }),
        (error) => error === rollback,
      );
      assert.equal(await tx((_u, q) => q.takeGatewayContinuation(first)), undefined);
      const defer = async (work: ClaimedWork, version?: string) =>
        tx(async (_u, q) => {
          await q.saveGatewayContinuation(work, version);
          await q.defer(
            work,
            {
              code: version
                ? "GATEWAY_VERSION_RESULT_CLEANUP_DEFERRED"
                : "GATEWAY_VERSION_OBSERVATION_DEFERRED",
            },
            { delayMs: 1 },
          );
        });
      await defer(first);
      const observer = await claimExact();
      assert.deepEqual(await tx((_u, q) => q.takeGatewayContinuation(observer)), { released });
      assert.equal(await tx((_u, q) => q.takeGatewayContinuation(observer)), undefined);
      await defer(observer, "2026.12.14");
      for (const reply of [
        await fixture.request("GET", route + "/" + key),
        await fixture.request("POST", route, { body }),
      ]) {
        assert.deepEqual(asRecord(reply.body)?.data, pending);
      }
      const lost = await claimExact(1000);
      if (crashAfterTake) {
        assert.deepEqual(await tx((_u, q) => q.takeGatewayContinuation(lost)), {
          released,
          version: "2026.12.14",
        });
      }
      await waitFor(
        "the exact checkpoint claimant lease to expire",
        async () =>
          await tx(async (_u, q) =>
            (await q.findWork(key))?.leaseActive === false ? true : undefined,
          ),
      );
      await assert.rejects(defer(lost, "2026.12.14"), WorkClaimLostError);
      await tx(async (_u, q) => {
        await q.recoverStale({ limit: 1 });
        const work = await q.findWork(key);
        assert.equal(work?.state, "queued"); // Roll back if recovery chose other work.
      });
      await waitFor(
        "the recovered check's backoff",
        async () =>
          await tx(async (_u, q) => {
            const work = await q.findWork(key);
            return work && work.availableAt.getTime() <= Date.now() ? true : undefined;
          }),
      );
      const recovery = await claimExact();
      assert.equal(await tx((_u, q) => q.takeGatewayContinuation(recovery)), undefined);
      assert.deepEqual(await tx((_u, q) => q.gatewayReleasedIdentity(recovery)), released);
      await assert.rejects(defer(recovery, "2026.12.14"), WorkClaimLostError);
      // Terminal disposal of this SQL-only fixture, not proof of workload cleanup.
      await tx((_u, q) => q.fail(recovery, { code: "GATEWAY_VERSION_CLEANUP_RECOVERY" }));
      const end = await fixture.request("GET", route + "/" + key);
      assert.deepEqual(asRecord(end.body)?.data, {
        ...pending,
        status: "failed",
        failure: "interrupted",
      });
      const rows = await fixture.pool.query(
        "SELECT 1 FROM occ.gateway_version_continuations WHERE work_id=$1",
        [key],
      );
      assert.equal(rows.rowCount, 0);
    }
  },
);

test(
  "revocation at released-version observation retains a genuine denial privately until cleanup",
  { ...requiresPostgres, timeout: 60000 },
  async (context) => {
    const name = "version-release-" + randomUUID().slice(0, 8);
    const { groups, iam } = versionMemberIAM(name);
    const openShell = await openShellDelivery(context, true);
    let target = "";
    const fixture = await createFixture(context, {
      openShell,
      iam,
      computeDriver: withProvisioningLifecycle(openShell.computeDriver),
      stopWorkerAfter: (event) =>
        Boolean(
          target &&
          event.workId === target &&
          event.code === "GATEWAY_VERSION_REFUSAL_CLEANUP_DEFERRED",
        ),
    });
    const ns = await fixture.bootstrapNamespace(name);
    const { session, principalId } = await member(fixture, "released");
    const route = `/namespaces/${ns.id}/agents/import-version-checks`;
    const body = { requestId: "req_" + randomUUID(), backupVersion: "2026.12.14" };
    const admission = await fixture.request("POST", route, { session, body });
    assert.equal(admission.status, 202);
    const pending = asRecord(asRecord(admission.body)?.data);
    assert.ok(pending && typeof pending.checkId === "string");
    target = pending.checkId;
    // Synthetic UIDs model a released checkpoint at the SQL boundary only.
    // Admission, reauthorization, decision evidence and deferral are real.
    await fixture.state.transactWithQueue(async (_u, q) => {
      const claim = await q.claim();
      assert.ok(claim && claim.idempotencyKey === target && claim.gatewayImageDigest);
      const released = {
        jobUid: randomUUID(),
        podUid: randomUUID(),
        podName: "fixture",
        imageDigest: claim.gatewayImageDigest,
        configDigest: "sha256:" + "a".repeat(64),
        deadlineMs: Date.now() + 120000,
      };
      await q.startGatewayVersion(claim, "fixture:" + randomUUID());
      await q.recordGatewayVersionCreation(claim, released.jobUid);
      await q.recordGatewayRelease(claim, released);
      await q.saveGatewayContinuation(claim, "2026.12.14");
      await q.defer(claim, { code: "GATEWAY_VERSION_RESULT_CLEANUP_DEFERRED" }, { delayMs: 1 });
    });
    const removed = await fixture.pool.query(
      `DELETE FROM occ.iam_group_memberships m USING occ.iam_groups g, occ.iam_access_bindings b
       WHERE m.principal_id=$1 AND m.group_id=g.id AND g.name=$2 AND b.group_subject_id=g.id
         AND b.namespace_id=$3 AND b.role_id='role_config_version_configuration'
       RETURNING m.namespace_id,m.group_id,m.principal_id`,
      [principalId, groups[1], ns.id],
    );
    assert.equal(removed.rowCount, 1);
    try {
      await fixture.startWorker();
      await waitFor("durable released-check refusal", async () => {
        const { rows } = await fixture.pool.query(
          `SELECT w.state,w.gateway_package_version,c.private_version,c.refusal_code,
          c.denied_kind,c.grant_evidence FROM occ.controller_work w JOIN occ.gateway_version_continuations c
          ON c.work_id=w.idempotency_key WHERE c.work_id=$1 AND w.namespace_id=$2 AND c.refusal_code IS NOT NULL`,
          [target, ns.id],
        );
        if (!rows[0]) {
          return undefined;
        }
        assert.deepEqual(rows, [
          {
            state: "queued",
            gateway_package_version: null,
            private_version: null,
            refusal_code: "GATEWAY_VERSION_DISPATCH_AUTHORIZATION",
            denied_kind: "configuration",
            grant_evidence: {
              identityId: principalId,
              groupIds: [],
              bindingIds: [],
              roleIds: [],
              restrictionIds: [],
            },
          },
        ]);
        return true;
      });
    } finally {
      await fixture.stopWorker();
      const m = removed.rows[0]!;
      await fixture.pool.query(
        "INSERT INTO occ.iam_group_memberships(namespace_id,group_id,principal_id) VALUES($1,$2,$3)",
        [m.namespace_id, m.group_id, m.principal_id],
      );
      try {
        const receipts = await fixture.pool.query(
          "SELECT 1 FROM occ.audit_events WHERE kind='authorization_denial' AND details->>'workId'=$1",
          [target],
        );
        assert.equal(receipts.rowCount, 0, "no terminal denial receipt before confirmed cleanup");
      } finally {
        // This SQL-only setup created no Job. As in the placement fixture,
        // claim only its own queued row, then use the lease-fenced queue
        // failure, not DELETE or a simulated Compute cleanup/success.
        const claimToken = randomUUID();
        await waitFor("synthetic check lease for disposal", async () => {
          const { rowCount } = await fixture.pool.query(
            `UPDATE occ.controller_work SET state='claimed', attempt_count=attempt_count+1,
               claim_token=$3::uuid, lease_expires_at=clock_timestamp()+interval '1 minute'
             WHERE namespace_id=$1 AND idempotency_key=$2 AND work_kind='gateway_version'
               AND state='queued' AND available_at<=clock_timestamp()`,
            [ns.id, target, claimToken],
          );
          return rowCount === 1 ? true : undefined;
        });
        await fixture.state.transactWithQueue((_unit, queue) =>
          queue.fail(
            { idempotencyKey: target, claimToken },
            { code: "GATEWAY_VERSION_CLEANUP_RECOVERY" },
          ),
        );
      }
    }
  },
);

test(
  "a bounded pre-gate admission wait yields known Job custody to an unrelated Agent Stop",
  { ...requiresPostgres, timeout: 60000 },
  async (context) => {
    const openShell = await openShellDelivery(context, true);
    let stopId = "";
    const fixture = await createFixture(context, {
      openShell,
      iam: retainedProvisioningRoles(),
      computeDriver: withProvisioningLifecycle(openShell.computeDriver),
      stopWorkerAfter: (event) =>
        Boolean(stopId && event.event === "worker.completed" && event.workId === stopId),
    });
    const ns = await fixture.bootstrapNamespace("version-admission-" + randomUUID().slice(0, 8));
    const base = "/namespaces/" + ns.id;
    const route = base + "/agents/import-version-checks";
    const body = { requestId: "req_" + randomUUID(), backupVersion: "2026.12.14" };
    const response = await fixture.request("POST", route, { body });
    assert.equal(response.status, 202);
    const check = asRecord(asRecord(response.body)?.data);
    assert.ok(check?.status === "pending" && typeof check.checkId === "string");
    const tx = fixture.state.transactWithQueue.bind(fixture.state);
    const jobUid = randomUUID();
    // Opaque Job evidence models the no-Pod observation at the Compute/queue
    // boundary. Do not create a workload or change a quota to force starvation.
    const claim = await tx(async (_u, q) => {
      const work = await q.claim();
      assert.ok(work && work.idempotencyKey === check.checkId && work.namespaceId === ns.id);
      await q.startGatewayVersion(work, "fixture:" + randomUUID());
      await q.recordGatewayVersionCreation(work, jobUid);
      return work;
    });
    const config = await fixture.request("POST", base + "/configurations", {
      body: { kind: "agent", values: {} },
    });
    assert.equal(config.status, 201);
    const configurationId = asRecord(asRecord(config.body)?.data)?.id;
    assert.equal(typeof configurationId, "string");
    const created = await fixture.request("POST", base + "/agents", {
      body: { name: "admission-stop-" + randomUUID(), executionMode: "dedicated", configurationId },
    });
    assert.equal(created.status, 201);
    const agent = asRecord(asRecord(created.body)?.data)?.id;
    assert.equal(typeof agent, "string");
    assert.equal((await fixture.request("POST", base + "/agents/" + agent + "/stop")).status, 202);
    const stopping = await fixture.pool.query(
      "SELECT idempotency_key FROM occ.controller_work WHERE namespace_id=$1 AND agent_id=$2 AND agent_target='stopped' AND state='queued'",
      [ns.id, agent],
    );
    assert.equal(stopping.rowCount, 1);
    stopId = stopping.rows[0].idempotency_key;
    const owner = () => tx((_u, q) => q.claimableWorkWaiting());
    await withComputeWorkWaiting(owner, async () => {
      await checkGatewayPodAdmissionWait(jobUid, 4999);
      await assert.rejects(
        checkGatewayPodAdmissionWait(jobUid, 5000),
        (error) => error instanceof GatewayPodAdmissionWaitEnded && error.jobUid === jobUid,
      );
    });
    // With no worker context the time limit still applies.
    await assert.rejects(checkGatewayPodAdmissionWait(jobUid, 15000), GatewayPodAdmissionWaitEnded);
    await assert.rejects(
      tx((_u, q) => q.deferGatewayAdmissionCleanup(claim, randomUUID())),
      WorkClaimLostError,
    );
    await tx((_u, q) => q.deferGatewayAdmissionCleanup(claim, jobUid));
    const busy = await fixture.request("POST", route, {
      body: { ...body, requestId: "req_" + randomUUID() },
    });
    assert.equal(busy.status, 409);
    try {
      await fixture.startWorker();
      await waitFor("unrelated Stop completed before Gateway cleanup", async () => {
        const { rows } = await fixture.pool.query(
          `SELECT s.state='succeeded' AND v.state='queued'
          AND v.gateway_version_started AND v.gateway_creation_receipt=$4 AND v.gateway_package_version IS NULL
          AND v.updated_at <= s.completed_at AS proved FROM occ.controller_work v
          JOIN occ.controller_work s ON s.namespace_id=v.namespace_id
          WHERE v.namespace_id=$1 AND v.idempotency_key=$2 AND s.idempotency_key=$3`,
          [ns.id, check.checkId, stopId, jobUid],
        );
        return rows[0]?.proved === true ? true : undefined;
      });
    } finally {
      await fixture.stopWorker();
    }
    await waitFor("cleanup claim available", async () =>
      tx(async (_u, q) => {
        const work = await q.findWork(claim.idempotencyKey);
        return work?.state === "queued" && work.availableAt.getTime() <= Date.now()
          ? true
          : undefined;
      }),
    );
    await tx(async (_u, q) => {
      const cleanup = await q.claim();
      assert.ok(cleanup && cleanup.idempotencyKey === claim.idempotencyKey);
      assert.equal(await q.takeGatewayContinuation(cleanup), undefined);
      assert.equal(await q.gatewayReleasedIdentity(cleanup), undefined);
      assert.equal(cleanup.gatewayVersionCreation, jobUid);
      // Dispose only this SQL fixture, not evidence of Kubernetes cleanup.
      await q.fail(cleanup, { code: "GATEWAY_VERSION_CLEANUP_RECOVERY" });
    });
  },
);

test(
  "gate release rechecks preserve the observed identity and real refusal across cleanup retry",
  { ...requiresPostgres, timeout: 60000 },
  async (context) => {
    const name = "version-gate-" + randomUUID().slice(0, 8);
    const { groups, iam } = versionMemberIAM(name);
    const openShell = await openShellDelivery(context, true);
    const fixture = await createFixture(context, {
      openShell,
      iam,
      computeDriver: withProvisioningLifecycle(openShell.computeDriver),
    });
    const ns = await fixture.bootstrapNamespace(name);
    const { principalId, session } = await member(fixture, "gate");
    const route = `/namespaces/${ns.id}/agents/import-version-checks`;
    for (const reason of ["denial", "outage"] as const) {
      const body = { requestId: "req_" + randomUUID(), backupVersion: "2026.12.14" };
      const admitted = await fixture.request("POST", route, { session, body });
      assert.equal(admitted.status, 202);
      const pending = asRecord(asRecord(admitted.body)?.data);
      assert.ok(pending && typeof pending.checkId === "string" && pending.status === "pending");
      const id = pending.checkId;
      const tx = fixture.state.transactWithQueue.bind(fixture.state);
      const jobUid = randomUUID();
      const claim = await tx(async (_unit, q) => {
        const work = await q.claim();
        assert.ok(
          work &&
            work.idempotencyKey === id &&
            work.actorId === principalId &&
            work.gatewayImageDigest,
        );
        await q.startGatewayVersion(work, "fixture:" + randomUUID());
        await q.recordGatewayVersionCreation(work, jobUid);
        // 0168 has not recorded a Pod or a gate release.
        assert.equal(await q.gatewayReleasedIdentity(work), undefined);
        return work;
      });
      assert.ok(claim.gatewayImageDigest);
      const observed = {
        jobUid,
        podUid: randomUUID(),
        podName: "observed",
        imageDigest: claim.gatewayImageDigest,
        configDigest: "sha256:" + "a".repeat(64),
        deadlineMs: Date.now() + 120000,
      };
      // Only Kubernetes identity inputs are synthetic. Admission, the gate's
      // transaction, Native IAM decision and PostgreSQL rollback/retry are real.
      const pool = new pg.Pool({ connectionString: databaseUrl, max: 3 });
      let disconnected = false;
      if (reason === "outage") {
        holdWorkerStatements(pool, async (sql, _values, _pid, closeOwnConnection) => {
          if (!disconnected && sql.includes("FROM occ.iam_identities) v)")) {
            disconnected = true;
            await closeOwnConnection();
          }
        });
      }
      const state = new PostgresPlatformState(pool);
      const driver = new NativeIAMDriver(state, { id: "native-iam", implementation: "native" });
      const authority = createControllerAuthority({
        selectedIAM: () => driver,
        authorizeOverride: undefined,
      });
      const revoked =
        reason === "denial"
          ? await fixture.pool.query(
              `DELETE FROM occ.iam_group_memberships m USING occ.iam_groups g,occ.iam_access_bindings b
         WHERE m.principal_id=$1 AND m.group_id=g.id AND g.name=$2 AND b.group_subject_id=g.id
         AND b.namespace_id=$3 AND b.role_id='role_config_version_configuration'
         RETURNING m.namespace_id,m.group_id,m.principal_id`,
              [principalId, groups[1], ns.id],
            )
          : undefined;
      try {
        if (revoked) {
          assert.equal(revoked.rowCount, 1);
        }
        await assert.rejects(
          authorizeObservedGatewayGate(state, {}, claim, observed, async (unit, q) => {
            assert.equal((await q.heartbeat(claim))?.claimToken, claim.claimToken);
            assert.equal((await unit.namespaces.lockNamespace(ns.id))?.status, "ready");
            for (const kind of ["agent", "configuration"] as const) {
              await authority.authorize(principalId, "create", {
                kind,
                id: ns.id,
                namespaceId: ns.id,
              });
            }
          }),
          (error) =>
            reason === "denial"
              ? error instanceof AuthorizationDeniedError &&
                !(error instanceof DependencyUnavailableError) &&
                error.checkedPrincipalId === principalId &&
                error.authorization?.resource.kind === "configuration"
              : error instanceof DependencyUnavailableError,
        );
        assert.equal(disconnected, reason === "outage");
      } finally {
        if (revoked?.rowCount === 1) {
          const m = revoked.rows[0]!;
          await fixture.pool.query(
            "INSERT INTO occ.iam_group_memberships(namespace_id,group_id,principal_id) VALUES($1,$2,$3)",
            [m.namespace_id, m.group_id, m.principal_id],
          );
        }
        await state.close();
      }
      const refusal =
        reason === "denial"
          ? {
              code: "GATEWAY_VERSION_CREATE_AUTHORIZATION",
              kind: "configuration",
              evidence: {
                identityId: principalId,
                groupIds: [],
                bindingIds: [],
                roleIds: [],
                restrictionIds: [],
              },
            }
          : { code: "GATEWAY_VERSION_DEPENDENCY_UNAVAILABLE", kind: null, evidence: null };
      await tx(async (_unit, q) => {
        assert.deepEqual(await q.gatewayReleasedIdentity(claim), observed);
        assert.deepEqual(await q.gatewaySavedRefusal(claim), refusal);
        assert.equal(await q.takeGatewayContinuation(claim), undefined);
        await assert.rejects(q.saveGatewayContinuation(claim, "2026.12.14"), WorkClaimLostError);
        await q.retry(claim, { code: "GATEWAY_VERSION_CLEANUP_PENDING" });
      });
      const replay = await fixture.request("POST", route, { session, body });
      assert.deepEqual(asRecord(replay.body)?.data, pending);
      await waitFor("gate refusal available after cleanup retry", async () =>
        tx(async (_unit, q) => {
          const work = await q.findWork(id);
          return work?.state === "queued" && work.availableAt.getTime() <= Date.now()
            ? true
            : undefined;
        }),
      );
      await tx(async (_unit, q) => {
        const recovery = await q.claim();
        assert.ok(
          recovery && recovery.idempotencyKey === id && recovery.claimToken !== claim.claimToken,
        );
        assert.deepEqual(await q.gatewayReleasedIdentity(recovery), observed);
        assert.deepEqual(await q.gatewaySavedRefusal(recovery), refusal);
        assert.equal(await q.takeGatewayContinuation(recovery), undefined);
        // No Kubernetes deletion is asserted by this storage/decision case.
        await q.fail(recovery, { code: "GATEWAY_VERSION_CLEANUP_RECOVERY" });
      });
      const audits = await fixture.pool.query(
        "SELECT 1 FROM occ.audit_events WHERE kind='authorization_denial' AND details->>'workId'=$1",
        [id],
      );
      assert.equal(
        audits.rowCount,
        0,
        "no terminal decision receipt before verified physical cleanup",
      );
    }
  },
);

test(
  "uncommissioned Gateway checks fail before dispatch and preserve legacy cleanup custody",
  { ...requiresPostgres, timeout: 60000 },
  async (context) => {
    const openShell = await openShellDelivery(context, true);
    const computeDriver = withProvisioningLifecycle(openShell.computeDriver);
    let legacyId = "";
    const fixture = await createFixture(context, {
      openShell,
      computeDriver,
      iam: retainedProvisioningRoles(),
      stopWorkerAfter: (event) =>
        Boolean(
          legacyId &&
          event.workId === legacyId &&
          event.code === "GATEWAY_VERSION_REFUSAL_CLEANUP_DEFERRED",
        ),
    });
    const ns = await fixture.bootstrapNamespace("uncommissioned-" + randomUUID().slice(0, 8));
    const route = `/namespaces/${ns.id}/agents/import-version-checks`;
    const tx = fixture.state.transactWithQueue.bind(fixture.state);
    async function admit() {
      const body = { requestId: "req_" + randomUUID(), backupVersion: "2026.12.14" };
      const reply = await fixture.request("POST", route, { body });
      assert.equal(reply.status, 202);
      const pending = asRecord(asRecord(reply.body)?.data);
      assert.ok(pending && pending.status === "pending" && typeof pending.checkId === "string");
      return { id: pending.checkId, pending, body };
    }

    // The concrete Driver must refuse even a direct invocation, without
    // resolving workloads, creating intent or declaring another CREATE absent.
    assert.ok(openShell.computeDriver.measureGatewayVersion);
    const callbacks: string[] = [];
    await assert.rejects(
      openShell.computeDriver.measureGatewayVersion({
        namespaceId: ns.id,
        checkId: "ivc_" + "a".repeat(64),
        imageDigest: "sha256:" + "b".repeat(64),
        signal: new AbortController().signal,
        beginCreation: async () => {
          callbacks.push("intent");
          throw new Error("unexpected dispatch");
        },
        recordCreation: async () => {
          callbacks.push("receipt");
        },
        prepareReleaseForDeferral: async () => {
          callbacks.push("gate");
          throw new Error("unexpected gate");
        },
      }),
      (error) =>
        GatewayVersionEvidenceFailure.codeFor(error) === "GATEWAY_VERSION_COMMISSIONING_REQUIRED",
    );
    assert.deepEqual(callbacks, []);

    const ids = new Set<string>();
    for (let index = 0; index < 2; index++) {
      const { id, pending, body } = await admit();
      ids.add(id);
      try {
        await fixture.startWorker();
        await waitFor("confirmed uncommissioned non-creation", async () => {
          const { rows } = await fixture.pool.query(
            `SELECT state,reason_code,gateway_version_started,gateway_creation_resolved,
            gateway_creation_receipt,gateway_package_version FROM occ.controller_work WHERE namespace_id=$1 AND idempotency_key=$2`,
            [ns.id, id],
          );
          if (rows[0]?.state !== "failed_permanent") {
            return undefined;
          }
          assert.deepEqual(rows[0], {
            state: "failed_permanent",
            reason_code: "GATEWAY_VERSION_COMMISSIONING_REQUIRED",
            gateway_version_started: false,
            gateway_creation_resolved: true,
            gateway_creation_receipt: null,
            gateway_package_version: null,
          });
          return true;
        });
      } finally {
        await fixture.stopWorker();
      }
      const get = await fixture.request("GET", route + "/" + id);
      const replay = await fixture.request("POST", route, { body });
      assert.equal(get.status, 200);
      assert.equal(replay.status, 202);
      for (const reply of [get, replay]) {
        assert.deepEqual(asRecord(reply.body)?.data, {
          ...pending,
          status: "failed",
          failure: "commissioning",
        });
      }
    }
    assert.equal(ids.size, 2);

    // Model only a pre-upgrade unpublished database result. These IDs are
    // not admission evidence and must never permit redispatch or publication.
    const { id, pending, body } = await admit();
    legacyId = id;
    const priorPlacement = "fixture:" + randomUUID();
    const priorObserved = await tx(async (_unit, q) => {
      const work = await q.claim();
      assert.ok(work && work.idempotencyKey === id && work.gatewayImageDigest);
      const observed = {
        jobUid: randomUUID(),
        podUid: randomUUID(),
        podName: "legacy",
        configDigest: "sha256:" + "a".repeat(64),
        imageDigest: work.gatewayImageDigest,
        deadlineMs: Date.now() + 120000,
      };
      await q.startGatewayVersion(work, priorPlacement);
      await q.recordGatewayVersionCreation(work, observed.jobUid);
      await q.recordGatewayRelease(work, observed);
      await q.saveGatewayContinuation(work, "2026.12.14");
      await q.defer(work, { code: "GATEWAY_VERSION_RESULT_CLEANUP_DEFERRED" }, { delayMs: 1 });
      return observed;
    });
    try {
      assert.ok(openShell.computeDriver.observeReleasedGatewayVersion);
      await assert.rejects(
        openShell.computeDriver.observeReleasedGatewayVersion({
          namespaceId: ns.id,
          checkId: id,
          placementReceipt: priorPlacement,
          released: priorObserved,
          signal: new AbortController().signal,
        }),
        (error) =>
          GatewayVersionEvidenceFailure.codeFor(error) === "GATEWAY_VERSION_COMMISSIONING_REQUIRED",
      );
      await fixture.startWorker();
      await waitFor("uncommissioned private result withheld for cleanup", async () => {
        const { rows } = await fixture.pool.query(
          `SELECT w.state,c.refusal_code,c.denied_kind,c.grant_evidence,c.private_version,w.gateway_package_version,
          w.gateway_version_started,w.gateway_creation_receipt=c.job_uid AS owns_job
          FROM occ.controller_work w JOIN occ.gateway_version_continuations c ON c.work_id=w.idempotency_key
          WHERE w.namespace_id=$1 AND w.idempotency_key=$2 AND c.refusal_code IS NOT NULL`,
          [ns.id, id],
        );
        if (!rows[0]) {
          return undefined;
        }
        assert.deepEqual(rows[0], {
          state: "queued",
          refusal_code: "GATEWAY_VERSION_COMMISSIONING_REQUIRED",
          denied_kind: null,
          grant_evidence: null,
          private_version: null,
          gateway_package_version: null,
          gateway_version_started: true,
          owns_job: true,
        });
        return true;
      });
      await fixture.stopWorker();
      const get = await fixture.request("GET", route + "/" + id);
      const replay = await fixture.request("POST", route, { body });
      assert.equal(get.status, 200);
      assert.equal(replay.status, 202);
      for (const reply of [get, replay]) {
        assert.deepEqual(asRecord(reply.body)?.data, pending);
      }
      const conflict = await fixture.request("POST", route, {
        body: { ...body, requestId: "req_" + randomUUID() },
      });
      assert.equal(conflict.status, 409);
      assert.equal(
        (
          await fixture.pool.query(
            "SELECT 1 FROM occ.audit_events WHERE namespace_id=$1 AND kind='authorization_denial' AND action='openclaw.agents.import_version.create'",
            [ns.id],
          )
        ).rowCount,
        0,
      );
    } finally {
      await fixture.stopWorker();
      // Never delete the row or claim unrelated work for fixture teardown.
      const token = randomUUID();
      const acquired = await waitFor("exact synthetic disposal lease", async () => {
        const r = await fixture.pool.query(
          `UPDATE occ.controller_work SET state='claimed',attempt_count=attempt_count+1,
          claim_token=$3::uuid,lease_expires_at=clock_timestamp()+interval '1 minute'
          WHERE namespace_id=$1 AND idempotency_key=$2 AND work_kind='gateway_version'
            AND state='queued' AND available_at<=clock_timestamp() RETURNING idempotency_key`,
          [ns.id, id, token],
        );
        if (r.rowCount === 1) {
          return { claimed: true };
        }
        const saved = await tx((_u, q) => q.findWork(id));
        return saved?.state === "failed_permanent" || saved?.state === "succeeded"
          ? { claimed: false }
          : undefined;
      });
      if (acquired.claimed) {
        await tx(async (_u, q) => {
          const claim = { idempotencyKey: id, claimToken: token };
          assert.equal(await q.takeGatewayContinuation(claim), undefined);
          await q.fail(claim, { code: "GATEWAY_VERSION_CLEANUP_RECOVERY" });
        });
      }
    }
  },
);
