import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import type {
  AgentRevision,
  AgentWire,
  CreateIAMAccessBindingBody,
  ErrorResponse,
  IAMAccessBindingResponse,
  IAMRoleResponse,
  NamespaceWire,
  Restriction,
} from "../../packages/contracts/src/index.ts";
import type { RemovedAccessBinding } from "../../packages/occ/src/index.ts";
import { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { createAuthenticatedControllerRequest } from "../helpers/auth-session.ts";
import { createPostgresControllerAuth } from "../helpers/password-hasher.ts";
import { waitFor } from "../helpers/wait-for.ts";
import { requiresPostgres } from "../helpers/postgres-database.mjs";
import { BINDING_SUBJECT_INELIGIBLE } from "../helpers/refusal-text.mjs";

const authSecret = "agent-deletion-audit-postgres-auth-secret-minimum-32";
const byId = (left: { id: string }, right: { id: string }) =>
  left.id < right.id ? -1 : left.id > right.id ? 1 : 0;

type BindingTarget = [
  subjectId: string,
  resourceKind: "agent" | "agent_revision" | "configuration",
  resourceId: string,
];
type Refusal = readonly [path: string, message: string];

interface AccessBindingRow {
  id: string;
  identity_subject_id: string | null;
  role_id: string;
  resource_kind: NonNullable<RemovedAccessBinding["resourceKind"]> | null;
  resource_id: string | null;
}

interface RestrictionRow {
  id: string;
  namespace_id: string | null;
  action: Restriction["action"];
  resource_kind: Restriction["resourceKind"];
  resource_id: string | null;
  effect: Restriction["effect"];
}

interface DeletionAuditRow {
  details: {
    accessBindingsRemovedOnCompletion?: readonly RemovedAccessBinding[];
    restrictionsRemovedOnCompletion?: readonly Restriction[];
  } | null;
}

test(
  "Agent deletion request does not predict finalizer removals or wait for audit enrichment",
  requiresPostgres,
  async (t) => {
    const { pool, principal, inject, deployAgent } = await createPostgresAgentApp(t, {
      label: "agent-deletion-audit",
      authSecret,
    });
    const {
      namespace,
      agent,
      revision,
    }: {
      namespace: Pick<NamespaceWire, "id">;
      agent: Pick<AgentWire, "id" | "configurationId">;
      revision: Pick<AgentRevision, "id">;
    } = await deployAgent("Agent deletion audit");
    const [persistedAgent] = (
      await pool.query<{ service_principal_id: string }>(
        "SELECT service_principal_id FROM occ.agents WHERE namespace_id = $1 AND id = $2",
        [namespace.id, agent.id],
      )
    ).rows;
    assert.ok(persistedAgent);
    const servicePrincipalId = persistedAgent.service_principal_id;

    const policyPath = `/namespaces/${namespace.id}/iam`;
    const role = await inject("POST", `${policyPath}/roles`, {
      permissions: [
        { action: "read", resourceKind: "agent" },
        { action: "read", resourceKind: "agent_revision" },
        { action: "read", resourceKind: "configuration" },
      ],
    });
    assert.equal(role.statusCode, 201, role.body);
    const roleId = role.json<IAMRoleResponse>().data.id;
    const bindingBody = (
      ...[subjectId, resourceKind, resourceId]: BindingTarget
    ): CreateIAMAccessBindingBody => ({
      subjectKind: "identity",
      subjectId,
      roleId,
      resourceKind,
      resourceId,
    });
    const bind = async (...target: BindingTarget) => {
      const binding = await inject("POST", `${policyPath}/access-bindings`, bindingBody(...target));
      assert.equal(binding.statusCode, 201, binding.body);
      return binding.json<IAMAccessBindingResponse>().data;
    };
    await bind(principal.id, "agent", agent.id);
    await bind(principal.id, "agent_revision", revision.id);
    await bind(servicePrincipalId, "configuration", agent.configurationId);
    // A binding unrelated to the Agent survives its deletion and is not listed.
    const unrelated = await bind(principal.id, "configuration", agent.configurationId);

    // The bindings the deletion finalizer deletes, queried with the exact predicate of
    // occ.finalize_agent_deletion (migrations/0035). A migration that changes that
    // DELETE must update this query and accessBindingsRemovedWithAgent together.
    const finalizerTargets = async () =>
      (
        await pool.query<AccessBindingRow>(
          `SELECT binding.id, binding.identity_subject_id, binding.role_id,
                  binding.resource_kind, binding.resource_id
           FROM occ.iam_access_bindings AS binding
           WHERE binding.identity_subject_id = $3
             OR (binding.resource_kind = 'agent' AND binding.resource_id = $2)
             OR (binding.resource_kind = 'agent_revision' AND binding.resource_id IN (
               SELECT revision.id FROM occ.agent_revisions AS revision
               WHERE revision.namespace_id = $1 AND revision.agent_id = $2
             ))`,
          [namespace.id, agent.id, servicePrincipalId],
        )
      ).rows
        .map((row) => ({
          id: row.id,
          subjectKind: "identity",
          subjectId: row.identity_subject_id,
          roleId: row.role_id,
          resourceKind: row.resource_kind,
          resourceId: row.resource_id,
        }))
        .sort(byId);
    const expected = await finalizerTargets();
    assert.equal(expected.length, 3);
    assert.equal(
      expected.some((binding) => binding.id === unrelated.id),
      false,
    );

    // OCC has no API that writes Restrictions (they come from the IAM seed), so insert them
    // directly: one on the Agent and one on its revision in the Namespace, one on the Agent
    // at Installation scope, and a kind-wide one the finalizer keeps. The application role
    // cannot delete Restrictions, so they stay; each names only this test's Namespace or Agent.
    const restrict = async (
      namespaceId: string | null,
      resourceKind: "agent" | "agent_revision",
      resourceId: string | null,
    ) => {
      const id = `restriction_${randomUUID()}`;
      await pool.query(
        `INSERT INTO occ.iam_restrictions (id, namespace_id, action, resource_kind, resource_id)
         VALUES ($1, $2, 'read_logs', $3, $4)`,
        [id, namespaceId, resourceKind, resourceId],
      );
      return id;
    };
    await restrict(namespace.id, "agent", agent.id);
    await restrict(namespace.id, "agent_revision", revision.id);
    await restrict(null, "agent", agent.id);
    const unrelatedRestriction = await restrict(namespace.id, "agent", null);

    // The Restrictions the deletion finalizer deletes, queried with the exact predicate of
    // occ.finalize_agent_deletion (migrations/0035). A migration that changes that DELETE
    // must update this query and restrictionsRemovedWithAgent together.
    const finalizerRestrictions = async () =>
      (
        await pool.query<RestrictionRow>(
          `SELECT restriction.id, restriction.namespace_id, restriction.action,
                  restriction.resource_kind, restriction.resource_id, restriction.effect
           FROM occ.iam_restrictions AS restriction
           WHERE (restriction.resource_kind = 'agent' AND restriction.resource_id = $2)
             OR (restriction.resource_kind = 'agent_revision' AND restriction.resource_id IN (
               SELECT revision.id FROM occ.agent_revisions AS revision
               WHERE revision.namespace_id = $1 AND revision.agent_id = $2
             ))`,
          [namespace.id, agent.id],
        )
      ).rows
        .map((row) => ({
          id: row.id,
          ...(row.namespace_id === null ? {} : { namespaceId: row.namespace_id }),
          action: row.action,
          resourceKind: row.resource_kind,
          ...(row.resource_id === null ? {} : { resourceId: row.resource_id }),
          effect: row.effect,
        }))
        .sort(byId);
    const expectedRestrictions = await finalizerRestrictions();
    assert.equal(expectedRestrictions.length, 3);
    assert.equal(
      expectedRestrictions.some((restriction) => restriction.namespaceId === undefined),
      true,
    );
    assert.equal(
      expectedRestrictions.some((restriction) => restriction.id === unrelatedRestriction),
      false,
    );

    const deleting = await inject("DELETE", `/namespaces/${namespace.id}/agents/${agent.id}`);
    assert.equal(deleting.statusCode, 202, deleting.body);
    const event = await waitFor("Agent deletion request record", async () => {
      const observed = await pool.query<DeletionAuditRow>(
        `SELECT details FROM occ.audit_events
       WHERE action = 'openclaw.agents.delete' AND resource_id = $1`,
        [agent.id],
      );
      return observed.rows.length >= 1 ? observed : undefined;
    });
    assert.equal(event.rowCount, 1);
    const details = event.rows[0]?.details;
    assert.equal(details?.accessBindingsRemovedOnCompletion, undefined);
    assert.equal(details?.restrictionsRemovedOnCompletion, undefined);

    // The deleting Agent admits no new binding the list would miss.
    const deletedTarget: Refusal = [
      "/resourceId",
      "The IAM AccessBinding target does not exist in this Namespace or is being deleted.",
    ];
    const refusedBindings: readonly [...BindingTarget, Refusal][] = [
      [principal.id, "agent", agent.id, deletedTarget],
      [principal.id, "agent_revision", revision.id, deletedTarget],
      [
        servicePrincipalId,
        "configuration",
        agent.configurationId,
        ["/subjectId", BINDING_SUBJECT_INELIGIBLE],
      ],
    ];
    for (const [subjectId, resourceKind, resourceId, [path, message]] of refusedBindings) {
      const refused = await inject(
        "POST",
        `${policyPath}/access-bindings`,
        bindingBody(subjectId, resourceKind, resourceId),
      );
      assert.equal(refused.statusCode, 400, `${resourceKind} ${subjectId}: ${refused.body}`);
      const { error } = refused.json<ErrorResponse>();
      assert.equal(error.message, message, resourceKind);
      assert.equal(error.details?.[0]?.path, path, resourceKind);
    }
    assert.deepEqual(await finalizerTargets(), expected);
    assert.deepEqual(await finalizerRestrictions(), expectedRestrictions);
  },
);

interface AgentDeletionWorkRow {
  state: string;
  actor_id: string;
  attempt_count: number;
}

interface AgentDeletionRetryAuditRow {
  actor_id: string;
  details: {
    takeover?: boolean;
    previousActorId?: string;
    workId?: string;
  } | null;
}

/**
 * Provisions a second password sign-in that holds delete on one exact Agent. The takeover
 * rule is about holding that permission, not about being the initiator or an administrator,
 * so the account joins through the public IAM Role and AccessBinding routes.
 */
async function exactAgentDeleteHolder(
  fixture: Awaited<ReturnType<typeof createPostgresAgentApp>>,
  label: string,
  agent: Pick<AgentWire, "id">,
  namespace: Pick<NamespaceWire, "id">,
) {
  const { pool, principal, state, controller, app, inject } = fixture;
  const auth = await createPostgresControllerAuth({
    mode: "development",
    installationId: controller.installation.id,
    baseURL: "https://console.oce.localhost",
    agentDomain: "agents.oce.localhost",
    secret: authSecret,
    pool,
  });
  const credentials = {
    email: `${label}-${randomUUID()}@example.com`,
    password: `generated-password-${randomUUID()}`,
  };
  const account = await auth.createAccount({ ...credentials, name: label });
  const seed = auth.principalSeed(account, { grant: "none" });
  await state.appendNativeIAMPrincipal(seed);
  const policyPath = `/namespaces/${namespace.id}/iam`;
  const role = await inject("POST", `${policyPath}/roles`, {
    permissions: [{ action: "delete", resourceKind: "agent" }],
  });
  assert.equal(role.statusCode, 201, role.body);
  const binding = await inject("POST", `${policyPath}/access-bindings`, {
    subjectKind: "identity",
    subjectId: seed.principal.id,
    roleId: role.json<IAMRoleResponse>().data.id,
    resourceKind: "agent",
    resourceId: agent.id,
  });
  assert.equal(binding.statusCode, 201, binding.body);
  assert.equal(JSON.stringify(binding.body).includes(principal.id), false);
  return {
    principalId: seed.principal.id,
    request: await createAuthenticatedControllerRequest(app, credentials),
  };
}

test(
  "another delete holder takes over a failed Agent deletion through the API",
  requiresPostgres,
  async (t) => {
    const fixture = await createPostgresAgentApp(t, {
      label: "agent-deletion-takeover",
      authSecret,
      // The deletion must enqueue its durable work so the takeover requeues a real row.
      controllerOptions: { recordOperations: true },
    });
    const { pool, principal, inject, deployAgent } = fixture;
    const {
      namespace,
      agent,
    }: {
      namespace: Pick<NamespaceWire, "id">;
      agent: Pick<AgentWire, "id">;
    } = await deployAgent("Agent deletion takeover");
    const workKey = `agent:${agent.id}:reconcile:deleted`;

    // A second account already holds delete on this exact Agent before the teardown. IAM
    // refuses new bindings on a deleting Agent, and a real delete holder would have had the
    // grant already.
    const successor = await exactAgentDeleteHolder(
      fixture,
      "deletion-takeover-successor",
      agent,
      namespace,
    );

    // The initiating administrator requests deletion; its worker exhausts the teardown and
    // leaves the durable deletion work terminal, as it does at its attempt limit.
    const started = await inject("DELETE", `/namespaces/${namespace.id}/agents/${agent.id}`);
    assert.equal(started.statusCode, 202, started.body);
    await pool.query(
      `UPDATE occ.controller_work
       SET state = 'failed_permanent', attempt_count = 1, completed_at = clock_timestamp(),
           reason_code = 'TEARDOWN_FAILED', claim_token = NULL, lease_expires_at = NULL
       WHERE idempotency_key = $1`,
      [workKey],
    );

    // The other delete holder takes over the terminal work through the real HTTP route,
    // the real Controller, and the real requeue function.
    const retried = await successor.request(
      "DELETE",
      `/namespaces/${namespace.id}/agents/${agent.id}`,
    );
    assert.equal(retried.status, 202, JSON.stringify(retried));

    // Neither the initiating nor the successor Principal may leak through the response.
    assert.equal(JSON.stringify(retried).includes(principal.id), false);
    assert.equal(JSON.stringify(retried).includes(successor.principalId), false);

    // The queue hands the exact durable work to the successor and resets its attempt count.
    const { rows: works } = await pool.query<AgentDeletionWorkRow>(
      `SELECT state, actor_id, attempt_count FROM occ.controller_work WHERE idempotency_key = $1`,
      [workKey],
    );
    assert.deepEqual(works, [
      {
        state: "queued",
        actor_id: successor.principalId,
        attempt_count: 0,
      },
    ]);

    // The retry audit records the takeover and the Principal it replaced.
    const takeover = await waitFor("Agent deletion takeover audit", async () => {
      const observed = await pool.query<AgentDeletionRetryAuditRow>(
        `SELECT actor_id, details FROM occ.audit_events
         WHERE action = 'openclaw.agents.delete.retry' AND resource_id = $1`,
        [agent.id],
      );
      return observed.rows.length === 1 ? observed.rows[0] : undefined;
    });
    assert.equal(takeover.actor_id, successor.principalId);
    assert.equal(takeover.details?.takeover, true);
    assert.equal(takeover.details?.previousActorId, principal.id);
    assert.equal(takeover.details?.workId, workKey);
  },
);
