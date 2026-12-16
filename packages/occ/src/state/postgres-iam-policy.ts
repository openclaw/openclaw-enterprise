import type {
  AccessBinding,
  Permission,
  Restriction,
  Role,
  ServicePrincipal,
} from "@openclaw-enterprise/contracts";
import {
  CONFIGURED_IAM_ID_PREFIXES,
  isConfiguredRoleId,
  isStoredPermissionAction,
  RESOURCE_KINDS as PLATFORM_RESOURCE_KINDS,
} from "@openclaw-enterprise/contracts";
import { immutableCopy } from "@openclaw-enterprise/utils";
import {
  IAMPolicyValidationError,
  IAMRoleInUseError,
  PersistedStateInvalidError,
  ResourceConflictError,
  ScopeViolationError,
} from "../errors.ts";
import type { PlatformUnitOfWork } from "../ports/platform-unit-of-work.ts";
import type { NamespaceRepository } from "../ports/namespaces.ts";
import {
  assertBindingSubjectNotEmail,
  namespaceRoleGrantsLifecycleAccess,
} from "./platform-state.ts";
import { decodeQueryRows, optionalText, text, type PostgresRow } from "./postgres-row-helpers.ts";
import type { PostgresQueryClient } from "./postgres-work-queue.ts";

export const RESOURCE_KINDS = new Set<string>(PLATFORM_RESOURCE_KINDS);

/** The advisory lock that serializes writes of durable authority with the `iam` configuration. */
export const IAM_CONFIGURATION_LOCK_KEY = "occ:iam-configuration";

/** A LIKE pattern for IDs that start with `prefix`, which contains `_`. */
function prefixPattern(prefix: string): string {
  return `${prefix.replaceAll("_", "\\_")}%`;
}

export function restrictionFromRow(row: PostgresRow): Readonly<Restriction> {
  const namespaceId = optionalText(row, "namespace_id");
  const action = text(row, "action");
  const resourceKind = text(row, "resource_kind");
  const resourceId = optionalText(row, "resource_id");
  if (
    !isStoredPermissionAction(action, resourceKind) ||
    !RESOURCE_KINDS.has(resourceKind) ||
    text(row, "effect") !== "deny"
  ) {
    throw new PersistedStateInvalidError("Persisted IAM restriction is invalid.");
  }
  return immutableCopy({
    id: text(row, "id"),
    ...(namespaceId === undefined ? {} : { namespaceId }),
    action,
    resourceKind: resourceKind as Restriction["resourceKind"],
    ...(resourceId === undefined ? {} : { resourceId }),
    effect: "deny" as const,
  });
}

export function permissions(value: unknown): readonly Permission[] {
  const parsed = typeof value === "string" ? (JSON.parse(value) as unknown) : value;
  if (!Array.isArray(parsed)) {
    throw new PersistedStateInvalidError("Persisted IAM permissions must be an array.");
  }
  return Object.freeze(
    parsed.map((permission): Permission => {
      if (
        permission === null ||
        typeof permission !== "object" ||
        typeof permission.action !== "string" ||
        !isStoredPermissionAction(permission.action, permission.resourceKind) ||
        typeof permission.resourceKind !== "string" ||
        !RESOURCE_KINDS.has(permission.resourceKind)
      ) {
        throw new PersistedStateInvalidError("Persisted IAM permissions are invalid.");
      }
      // A new object of two strings: freezing it is all a copy would add.
      return Object.freeze({
        action: permission.action as Permission["action"],
        resourceKind: permission.resourceKind as Permission["resourceKind"],
      });
    }),
  );
}

function roleFromRow(row: PostgresRow): Readonly<Role> {
  const namespaceId = optionalText(row, "namespace_id");
  const name = optionalText(row, "name");
  return immutableCopy({
    id: text(row, "id"),
    ...(namespaceId === undefined ? {} : { namespaceId }),
    ...(name === undefined ? {} : { name }),
    permissions: permissions(row.permissions),
  });
}

function servicePrincipalFromRow(row: PostgresRow): Readonly<ServicePrincipal> {
  return Object.freeze({
    kind: "service_principal",
    id: text(row, "id"),
    namespaceId: text(row, "namespace_id"),
  });
}

function accessBindingFromRow(row: PostgresRow): Readonly<AccessBinding> {
  const namespaceId = optionalText(row, "namespace_id");
  const resourceKind = optionalText(row, "resource_kind");
  const resourceId = optionalText(row, "resource_id");
  const identitySubjectId = optionalText(row, "identity_subject_id");
  const groupSubjectId = optionalText(row, "group_subject_id");
  return immutableCopy({
    id: text(row, "id"),
    ...(namespaceId === undefined ? {} : { namespaceId }),
    subjectKind: identitySubjectId === undefined ? "group" : "identity",
    subjectId: identitySubjectId ?? groupSubjectId!,
    roleId: text(row, "role_id"),
    ...(resourceKind === undefined
      ? {}
      : { resourceKind: resourceKind as NonNullable<AccessBinding["resourceKind"]> }),
    ...(resourceId === undefined ? {} : { resourceId }),
  });
}

export interface PostgresIAMPolicyDeps {
  readonly requireInitialized: () => Promise<unknown>;
  readonly lockNamespace: NamespaceRepository["lockNamespace"];
}

export function postgresIAMPolicy(
  client: PostgresQueryClient,
  deps: PostgresIAMPolicyDeps,
): PlatformUnitOfWork["iamPolicy"] {
  const { requireInitialized, lockNamespace } = deps;

  const lockTarget = async (
    namespaceId: string,
    resourceKind: NonNullable<AccessBinding["resourceKind"]>,
    resourceId: string,
  ): Promise<boolean> => {
    const queryByKind: Record<string, string> = {
      namespace: "SELECT 1 FROM occ.namespaces WHERE id = $1 AND id = $2 FOR KEY SHARE",
      // Status can change without changing a key. SHARE also fences the
      // active -> deleting transition until the policy transaction settles.
      agent:
        "SELECT 1 FROM occ.agents WHERE namespace_id = $1 AND id = $2 AND status = 'active' FOR SHARE",
      // A revision of a deleting Agent is removed with it, so it admits no new binding.
      agent_revision: `SELECT 1 FROM occ.agent_revisions AS r
         JOIN occ.agents AS a ON a.namespace_id = r.namespace_id AND a.id = r.agent_id
         WHERE r.namespace_id = $1 AND r.id = $2 AND a.status = 'active'
         FOR SHARE OF a`,
      configuration:
        "SELECT 1 FROM occ.configurations WHERE namespace_id = $1 AND id = $2 FOR KEY SHARE",
      preset: "SELECT 1 FROM occ.presets WHERE namespace_id = $1 AND id = $2 FOR KEY SHARE",
      credential_source:
        "SELECT 1 FROM occ.credential_sources WHERE namespace_id = $1 AND id = $2 FOR KEY SHARE",
      sandbox_policy: `SELECT 1 FROM occ.sandbox_policies AS p JOIN occ.agents AS a ON a.namespace_id = p.namespace_id AND a.id = p.agent_id WHERE p.namespace_id = $1 AND p.id = $2 AND a.status = 'active' FOR SHARE OF a`,
      service_account:
        "SELECT 1 FROM occ.service_accounts WHERE namespace_id = $1 AND id = $2 FOR KEY SHARE",
    };
    const query = queryByKind[resourceKind];
    if (query === undefined) {
      return false;
    }
    const found = await client.query(query, [namespaceId, resourceId]);
    return found.rowCount === 1;
  };

  const iamPolicy: PlatformUnitOfWork["iamPolicy"] = {
    listRoles: async (namespaceId, ids) =>
      Object.freeze(
        decodeQueryRows(
          await client.query(
            `SELECT id, namespace_id, name, permissions FROM occ.iam_roles
              WHERE namespace_id = $1${ids ? " AND id = ANY($2::text[])" : ""} ORDER BY id`,
            ids ? [namespaceId, [...ids]] : [namespaceId],
          ),
        ).map(roleFromRow),
      ),
    getRole: async (namespaceId, roleId) => {
      const found = decodeQueryRows(
        await client.query(
          "SELECT id, namespace_id, name, permissions FROM occ.iam_roles WHERE namespace_id = $1 AND id = $2",
          [namespaceId, roleId],
        ),
      )[0];
      return found === undefined ? undefined : roleFromRow(found);
    },
    createRole: async (role) => {
      await requireInitialized();
      const namespace = await lockNamespace(role.namespaceId ?? "");
      if (
        namespace === undefined ||
        (namespace.status !== "provisioning" && namespace.status !== "ready") ||
        role.namespaceId !== namespace.id ||
        role.permissions.length === 0
      ) {
        throw new ScopeViolationError("The IAM Role must belong to an available Namespace.");
      }
      if (namespaceRoleGrantsLifecycleAccess(role)) {
        throw new ScopeViolationError(
          "Namespace IAM Roles can read the Namespace or publish plugins in it.",
        );
      }
      await client.query(
        "INSERT INTO occ.iam_roles (id, namespace_id, name, permissions) VALUES ($1, $2, $3, $4::jsonb)",
        [role.id, namespace.id, role.name ?? null, JSON.stringify(role.permissions)],
      );
      return immutableCopy(role);
    },
    deleteRole: async (namespaceId, roleId) => {
      const existing = await iamPolicy.getRole(namespaceId, roleId);
      if (existing === undefined) {
        return false;
      }
      const references = await client.query(
        "SELECT 1 FROM occ.iam_access_bindings WHERE namespace_id = $1 AND role_id = $2 LIMIT 1",
        [namespaceId, roleId],
      );
      if (references.rowCount !== 0) {
        throw new IAMRoleInUseError();
      }
      const deleted = await client.query(
        "DELETE FROM occ.iam_roles WHERE namespace_id = $1 AND id = $2",
        [namespaceId, roleId],
      );
      return deleted.rowCount === 1;
    },
    listAccessBindings: async (namespaceId, target) =>
      Object.freeze(
        decodeQueryRows(
          await client.query(
            `SELECT id, namespace_id, identity_subject_id, group_subject_id, role_id,
                      resource_kind, resource_id
               FROM occ.iam_access_bindings
               WHERE namespace_id = $1${target ? " AND resource_kind = $2 AND resource_id = $3" : ""}
               ORDER BY id`,
            target ? [namespaceId, target.resourceKind, target.resourceId] : [namespaceId],
          ),
        ).map(accessBindingFromRow),
      ),
    // Not Namespace-scoped: the Agent deletion finalizer's DELETE is not either, and an
    // Installation Restriction (no Namespace) may name a Namespace resource.
    listRestrictionsTargeting: async (resourceKind, resourceIds) =>
      Object.freeze(
        resourceIds.length === 0
          ? []
          : decodeQueryRows(
              await client.query(
                `SELECT id, namespace_id, action, resource_kind, resource_id, effect
                   FROM occ.iam_restrictions
                   WHERE resource_kind = $1 AND resource_id = ANY($2::text[]) ORDER BY id`,
                [resourceKind, [...resourceIds]],
              ),
            ).map(restrictionFromRow),
      ),
    getAccessBinding: async (namespaceId, bindingId) => {
      const found = decodeQueryRows(
        await client.query(
          `SELECT id, namespace_id, identity_subject_id, group_subject_id, role_id,
                    resource_kind, resource_id
             FROM occ.iam_access_bindings
             WHERE namespace_id = $1 AND id = $2`,
          [namespaceId, bindingId],
        ),
      )[0];
      return found === undefined ? undefined : accessBindingFromRow(found);
    },
    createAccessBinding: async (binding) => {
      await requireInitialized();
      const namespace = await lockNamespace(binding.namespaceId ?? "");
      if (
        namespace === undefined ||
        (namespace.status !== "provisioning" && namespace.status !== "ready") ||
        binding.namespaceId !== namespace.id ||
        binding.subjectKind !== "identity" ||
        binding.resourceKind === undefined ||
        binding.resourceId === undefined
      ) {
        throw new ScopeViolationError(
          "The IAM AccessBinding must belong to an available Namespace.",
        );
      }
      assertBindingSubjectNotEmail(binding.subjectId);
      // Same subject rule as the in-memory adapter: a human without a Namespace, a
      // non-Agent ServicePrincipal of the exact Namespace, or the ServicePrincipal of a
      // live Agent there. The Agent owner key is deferred, so it cannot vouch mid-unit.
      // Deleting the Agent removes bindings for its ServicePrincipal, so SHARE fences
      // the active -> deleting transition until this policy transaction settles (the
      // Namespace lock above already serializes with deletion; this keeps the fence
      // local to the Agent row, as lockTarget does for Agent targets).
      await client.query(
        `SELECT 1 FROM occ.agents
         WHERE namespace_id = $1 AND service_principal_id = $2 FOR SHARE`,
        [namespace.id, binding.subjectId],
      );
      const identity = await client.query(
        `SELECT 1 FROM occ.iam_identities AS i
         WHERE i.id = $2 AND (
           (i.kind = 'principal' AND i.namespace_id IS NULL) OR
           (i.kind = 'service_principal' AND i.namespace_id = $1 AND (
             i.agent_id IS NULL OR EXISTS (
               SELECT 1 FROM occ.agents AS a
               WHERE a.namespace_id = $1 AND a.id = i.agent_id
                 AND a.service_principal_id = i.id AND a.status = 'active'
             )
           ))
         )`,
        [namespace.id, binding.subjectId],
      );
      if (identity.rowCount !== 1) {
        throw new IAMPolicyValidationError(
          "/subjectId",
          "The IAM AccessBinding subject must be a human Principal, a non-Agent ServicePrincipal of this Namespace, or the ServicePrincipal of a live Agent here.",
        );
      }
      const role = await iamPolicy.getRole(namespace.id, binding.roleId);
      if (role === undefined) {
        throw new IAMPolicyValidationError(
          "/roleId",
          "The IAM AccessBinding Role does not exist in this Namespace.",
        );
      }
      if (role.permissions.some(({ action }) => action === "interact")) {
        throw new IAMPolicyValidationError(
          "/roleId",
          "This release cannot grant converted Agent chat permissions.",
        );
      }
      if (binding.resourceKind === "namespace" && namespaceRoleGrantsLifecycleAccess(role)) {
        throw new IAMPolicyValidationError(
          "/roleId",
          "Namespace IAM Roles can read the Namespace or publish plugins in it.",
        );
      }
      if (!(await lockTarget(namespace.id, binding.resourceKind, binding.resourceId))) {
        const deleted =
          binding.resourceKind === "agent" &&
          (
            await client.query("SELECT occ.hold_deleted_agent($1,$2) AS held", [
              namespace.id,
              binding.resourceId,
            ])
          ).rows.some((row) => (row as { held?: boolean }).held === true);
        if (!deleted) {
          throw new IAMPolicyValidationError(
            "/resourceId",
            "The IAM AccessBinding target does not exist in this Namespace or is being deleted.",
          );
        }
        if (
          role.permissions.some(
            (permission) =>
              permission.resourceKind !== "agent" ||
              !["read_audit", "read_audit_content", "delete_audit"].includes(permission.action),
          )
        ) {
          throw new IAMPolicyValidationError(
            "/roleId",
            "A deleted Agent binding can grant only audit permissions.",
          );
        }
      }
      await client.query(
        `INSERT INTO occ.iam_access_bindings
         (id, namespace_id, identity_subject_id, group_subject_id, role_id,
          resource_kind, resource_id)
         VALUES ($1, $2, $3, NULL, $4, $5, $6)`,
        [
          binding.id,
          namespace.id,
          binding.subjectId,
          binding.roleId,
          binding.resourceKind,
          binding.resourceId,
        ],
      );
      return immutableCopy(binding);
    },
    deleteAccessBinding: async (namespaceId, bindingId) => {
      const deleted = await client.query(
        "DELETE FROM occ.iam_access_bindings WHERE namespace_id = $1 AND id = $2",
        [namespaceId, bindingId],
      );
      return deleted.rowCount === 1;
    },
    listConfiguredPolicy: async () => {
      const roles = decodeQueryRows(
        await client.query(
          `SELECT id, namespace_id, name, permissions FROM occ.iam_roles
             WHERE id LIKE $1 ORDER BY id`,
          [prefixPattern(CONFIGURED_IAM_ID_PREFIXES.role)],
        ),
      ).map(roleFromRow);
      const groups = decodeQueryRows(
        await client.query(`SELECT id, name FROM occ.iam_groups WHERE id LIKE $1 ORDER BY id`, [
          prefixPattern(CONFIGURED_IAM_ID_PREFIXES.group),
        ]),
      ).map((row) => Object.freeze({ id: text(row, "id"), name: text(row, "name") }));
      const bindings = decodeQueryRows(
        await client.query(
          `SELECT id, namespace_id, identity_subject_id, group_subject_id, role_id,
                    resource_kind, resource_id
             FROM occ.iam_access_bindings WHERE id LIKE $1 ORDER BY id`,
          [prefixPattern(CONFIGURED_IAM_ID_PREFIXES.binding)],
        ),
      ).map(accessBindingFromRow);
      return Object.freeze({
        roles: Object.freeze(roles),
        groups: Object.freeze(groups),
        bindings: Object.freeze(bindings),
      });
    },
    putConfiguredRole: async (role) => {
      await requireInitialized();
      if (!isConfiguredRoleId(role.id) || role.namespaceId !== undefined) {
        throw new ScopeViolationError("A configured IAM Role is an Installation Role.");
      }
      const existing = decodeQueryRows(
        await client.query(
          "SELECT id, namespace_id, name, permissions FROM occ.iam_roles WHERE id = $1 FOR UPDATE",
          [role.id],
        ),
      ).map(roleFromRow)[0];
      const permissionsJson = JSON.stringify(role.permissions);
      if (existing === undefined) {
        await client.query(
          "INSERT INTO occ.iam_roles (id, namespace_id, name, permissions) VALUES ($1, NULL, $2, $3::jsonb)",
          [role.id, role.name ?? null, permissionsJson],
        );
        return "created";
      }
      if (existing.name === role.name && JSON.stringify(existing.permissions) === permissionsJson) {
        return "unchanged";
      }
      // iam_configured_role_update_only refuses an update of any other Role.
      await client.query(
        "UPDATE occ.iam_roles SET name = $2, permissions = $3::jsonb WHERE id = $1",
        [role.id, role.name ?? null, permissionsJson],
      );
      return "updated";
    },
    deleteConfiguredRole: async (roleId) => {
      if (!isConfiguredRoleId(roleId)) {
        throw new ScopeViolationError("Only a configured IAM Role is deleted this way.");
      }
      const references = await client.query(
        "SELECT id FROM occ.iam_access_bindings WHERE role_id = $1 ORDER BY id LIMIT 3",
        [roleId],
      );
      if (references.rowCount !== 0) {
        throw new ResourceConflictError(
          `The configuration no longer lists IAM Role ${roleId}, but AccessBindings use it: ${decodeQueryRows(
            references,
          )
            .map((row) => text(row, "id"))
            .join(", ")}. Delete those AccessBindings or list the Role again.`,
        );
      }
      await client.query("DELETE FROM occ.iam_roles WHERE id = $1 AND namespace_id IS NULL", [
        roleId,
      ]);
    },
    createConfiguredGroup: async (group) => {
      await requireInitialized();
      if (
        !group.id.startsWith(CONFIGURED_IAM_ID_PREFIXES.group) ||
        group.namespaceId !== undefined
      ) {
        throw new ScopeViolationError("A configured IAM Group is an Installation Group.");
      }
      await client.query(
        `INSERT INTO occ.iam_groups (id, namespace_id, name) VALUES ($1, NULL, $2)
         ON CONFLICT (id) DO NOTHING`,
        [group.id, group.name ?? group.id],
      );
    },
    deleteConfiguredGroup: async (groupId) => {
      if (!groupId.startsWith(CONFIGURED_IAM_ID_PREFIXES.group)) {
        throw new ScopeViolationError("Only a configured IAM Group is deleted this way.");
      }
      const references = await client.query(
        "SELECT id FROM occ.iam_access_bindings WHERE group_subject_id = $1 ORDER BY id LIMIT 3",
        [groupId],
      );
      if (references.rowCount !== 0) {
        throw new ResourceConflictError(
          `The configuration no longer lists IAM Group ${groupId}, but AccessBindings use it: ${decodeQueryRows(
            references,
          )
            .map((row) => text(row, "id"))
            .join(", ")}. Delete those AccessBindings or list the Group again.`,
        );
      }
      await client.query("DELETE FROM occ.iam_group_memberships WHERE group_id = $1", [groupId]);
      await client.query("DELETE FROM occ.iam_groups WHERE id = $1 AND namespace_id IS NULL", [
        groupId,
      ]);
    },
    createOCCBinding: async (binding) => {
      await requireInitialized();
      if (!isConfiguredRoleId(binding.roleId)) {
        throw new ScopeViolationError("The AccessBinding must name a configured IAM Role.");
      }
      if (binding.namespaceId !== undefined) {
        const namespace = await lockNamespace(binding.namespaceId);
        if (
          namespace === undefined ||
          (namespace.status !== "provisioning" && namespace.status !== "ready")
        ) {
          throw new ScopeViolationError("The AccessBinding must belong to an available Namespace.");
        }
      }
      const inserted = await client.query(
        `INSERT INTO occ.iam_access_bindings
         (id, namespace_id, identity_subject_id, group_subject_id, role_id,
          resource_kind, resource_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (id) DO NOTHING`,
        [
          binding.id,
          binding.namespaceId ?? null,
          binding.subjectKind === "identity" ? binding.subjectId : null,
          binding.subjectKind === "group" ? binding.subjectId : null,
          binding.roleId,
          binding.resourceKind ?? null,
          binding.resourceId ?? null,
        ],
      );
      return inserted.rowCount === 1;
    },
    deleteConfiguredBinding: async (bindingId) => {
      await requireInitialized();
      const deleted = await client.query(
        "DELETE FROM occ.iam_access_bindings WHERE id = $1 AND id LIKE $2",
        [bindingId, prefixPattern(CONFIGURED_IAM_ID_PREFIXES.binding)],
      );
      return deleted.rowCount === 1;
    },
    listServicePrincipals: async (namespaceId) =>
      Object.freeze(
        decodeQueryRows(
          await client.query(
            `SELECT id, namespace_id FROM occ.iam_identities
               WHERE kind = 'service_principal' AND namespace_id = $1 AND agent_id IS NULL
               ORDER BY id`,
            [namespaceId],
          ),
        ).map(servicePrincipalFromRow),
      ),
    getServicePrincipal: async (namespaceId, servicePrincipalId) => {
      const found = decodeQueryRows(
        await client.query(
          `SELECT id, namespace_id FROM occ.iam_identities
             WHERE kind = 'service_principal' AND namespace_id = $1 AND agent_id IS NULL
               AND id = $2`,
          [namespaceId, servicePrincipalId],
        ),
      )[0];
      return found === undefined ? undefined : servicePrincipalFromRow(found);
    },
    createServicePrincipal: async (servicePrincipal) => {
      await requireInitialized();
      const namespace = await lockNamespace(servicePrincipal.namespaceId ?? "");
      if (
        namespace === undefined ||
        (namespace.status !== "provisioning" && namespace.status !== "ready") ||
        servicePrincipal.namespaceId !== namespace.id ||
        servicePrincipal.agentId !== undefined
      ) {
        throw new ScopeViolationError(
          "The ServicePrincipal must belong to an available Namespace.",
        );
      }
      await client.query(
        `INSERT INTO occ.iam_identities (id, namespace_id, agent_id, kind, issuer, subject)
         VALUES ($1, $2, NULL, 'service_principal', NULL, NULL)`,
        [servicePrincipal.id, namespace.id],
      );
      return servicePrincipalFromRow({ id: servicePrincipal.id, namespace_id: namespace.id });
    },
  };

  return iamPolicy;
}
