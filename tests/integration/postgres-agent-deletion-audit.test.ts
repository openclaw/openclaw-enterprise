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
import type {
  InstallationIAMConfiguration,
  RemovedAccessBinding,
} from "../../packages/occ/src/index.ts";
import { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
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
    const configuredRoleId = "role_config_agent_deletion_configuration_creator";
    const configuredRolePermissions = [
      { action: "create", resourceKind: "configuration" },
    ] as const;
    const iamConfiguration: InstallationIAMConfiguration = {
      roles: [
        {
          id: "agent_deletion_configuration_creator",
          permissions: configuredRolePermissions,
        },
      ],
      defaultUserGroups: [],
      roleBindings: [],
    };
    const { pool, state, principal, inject, deployAgent } = await createPostgresAgentApp(t, {
      label: "agent-deletion-audit",
      authSecret,
      controllerOptions: { iamConfiguration },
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

    // An Agent-owned identity must not receive the broader Namespace grant.
    await state.transact((unit) =>
      unit.iamPolicy.putConfiguredRole({
        id: configuredRoleId,
        name: "Agent deletion Configuration creator",
        permissions: configuredRolePermissions,
      }),
    );
    const refusedNamespaceGrant = await inject(
      "POST",
      `/namespaces/${namespace.id}/iam/access-bindings`,
      {
        subjectKind: "identity",
        subjectId: servicePrincipalId,
        roleId: configuredRoleId,
      },
    );
    assert.equal(refusedNamespaceGrant.statusCode, 400, refusedNamespaceGrant.body);
    assert.equal(
      refusedNamespaceGrant.json<ErrorResponse>().error.details?.[0]?.path,
      "/subjectId",
    );
    const targetlessAgentBindings = await pool.query(
      `SELECT id FROM occ.iam_access_bindings
       WHERE namespace_id = $1 AND identity_subject_id = $2
         AND resource_kind IS NULL AND resource_id IS NULL`,
      [namespace.id, servicePrincipalId],
    );
    assert.equal(targetlessAgentBindings.rowCount, 0);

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

    await state.transact((unit) => unit.iamPolicy.deleteConfiguredRole(configuredRoleId));
  },
);
