import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  CONFIGURED_IAM_ID_PREFIXES,
  isName,
  isSupportedPermission,
  namespaceRoleMayGrant,
  PERMISSION_ACTIONS,
  RESOURCE_KINDS,
  type AccessBinding,
  type IAMConfiguredPolicy,
  type IAMConfiguredPolicyChanges,
  type IAMDriver,
  type ManagedIAMResourceKind,
  type Namespace,
  type Permission,
  type ResourceKind,
  type ResourceRef,
  type Role,
  type ServicePrincipal,
} from "@openclaw-enterprise/contracts";
import { isNonEmptyString } from "@openclaw-enterprise/utils";
import type { ControllerAuthority } from "./controller-authority.ts";
import type { ControllerTransactions } from "./controller-transactions.ts";
import {
  CallerStateDeniedError,
  DependencyUnavailableError,
  IAMAccessBindingRoleError,
  IAMPolicyValidationError,
  ResourceConflictError,
  ScopeViolationError,
} from "./errors.ts";
import type { BindingTarget } from "./ports/platform-read-view.ts";
import type { PlatformUnitOfWork } from "./ports/platform-unit-of-work.ts";
import { exactNamespace, lockNamespace, namespaceIdentity } from "./resource-scope.ts";

type BindingGroup = string | { readonly scim: string };

/**
 * The Installation `iam` configuration (RFC-0026), with the configuration's own names. OCC writes
 * each Role, Group, and binding as an ordinary IAM row with a configured ID prefix.
 */
export interface InstallationIAMConfiguration {
  readonly roles: readonly {
    readonly id: string;
    readonly permissions: readonly Permission[];
  }[];
  /** Groups that each account created through `POST /api/auth/accounts` joins. */
  readonly defaultUserGroups: readonly string[];
  /** The configured Role that OCC binds to each creator on what it creates. */
  readonly ownerRole?: string;
  readonly roleBindings: readonly {
    readonly group: BindingGroup;
    readonly role: string;
    readonly scope: "installation" | { readonly namespace: string };
  }[];
}

export interface CreateIAMRoleInput {
  readonly namespaceId: string;
  readonly name?: string;
  readonly permissions: readonly Permission[];
}

export interface CreateIAMAccessBindingInput {
  readonly namespaceId: string;
  readonly subjectKind: "identity";
  readonly subjectId: string;
  readonly roleId: string;
  readonly resourceKind: ResourceKind;
  readonly resourceId: string;
}

/** Resource kinds that Namespace IAM Roles and AccessBindings may name. */
const NAMESPACE_POLICY_RESOURCE_KINDS: ReadonlySet<ResourceKind> = new Set<ResourceKind>([
  "namespace",
  "agent",
  "agent_revision",
  "configuration",
  "credential_source",
  "sandbox_policy",
  "preset",
  "service_account",
]);

/**
 * Why the Namespace policy API refuses `create` Permissions. `create` is authorized against
 * the Namespace collection, never an existing resource, and this API binds only exact
 * resources, so such a Permission could never take effect through it. Role creation and
 * binding creation share the reason so their refusals stay consistent.
 */
const NAMESPACE_POLICY_CREATE_REASON =
  "Create is checked on the Namespace, and this API binds only exact resources";

/**
 * Refuses an AccessBinding whose Role cannot take effect on the binding's target, so a
 * policy write never reports success for a grant that IAM evaluation drops. Role creation
 * already refuses `create` Permissions; this check still covers stored Roles that predate
 * that refusal. A Role with no Permission for the target's kind grants nothing there.
 * Roles that also name other kinds stay valid: one Role may be bound to several targets.
 */
function assertAccessBindingRoleApplies(role: Readonly<Role>, resourceKind: ResourceKind): void {
  const label = (permission: Readonly<Permission>) =>
    `${permission.resourceKind}:${permission.action}`;
  const creates = role.permissions.filter((permission) => permission.action === "create");
  if (creates.length > 0) {
    throw new IAMAccessBindingRoleError(
      fittedList(
        `Role ${role.id} has Permissions this API cannot bind: `,
        creates.map(label),
        `. ${NAMESPACE_POLICY_CREATE_REASON}; bind a Role without them.`,
      ),
    );
  }
  if (!role.permissions.some((permission) => permission.resourceKind === resourceKind)) {
    throw new IAMAccessBindingRoleError(
      fittedList(
        `Role ${role.id} grants nothing on the ${resourceKind} target: its Permissions (`,
        role.permissions.map(label),
        `) apply only to other kinds; bind it to one of those or add ${resourceKind} Permissions.`,
      ),
    );
  }
}

/**
 * Names as many unsupported Permissions as fit the 256-character error message contract; a
 * Role of 64 Permissions can hold far more than fit.
 */
function unsupportedPermissionsMessage(unsupported: readonly string[]): string {
  return fittedList(
    "No operation checks these Permissions, so they would grant nothing: ",
    unsupported,
    ". See the per-kind actions in the permissions reference.",
  );
}

/**
 * Renders `prefix`, as many `items` as fit and `suffix` within the 256-character
 * ErrorResponse.message cap, so the guidance after a long list is never cut off.
 * At least one item is always shown.
 */
function fittedList(prefix: string, items: readonly string[], suffix: string): string {
  const render = (shown: number): string => {
    const more = items.length - shown;
    return `${prefix}${items.slice(0, shown).join(", ")}${more === 0 ? "" : ` and ${more} more`}${suffix}`;
  };
  let shown = items.length;
  while (shown > 1 && render(shown).length > 256) {
    shown -= 1;
  }
  return render(shown);
}

function configuredRoleId(id: string): string {
  return `${CONFIGURED_IAM_ID_PREFIXES.role}${id}`;
}

function configuredGroupId(name: string): string {
  return `${CONFIGURED_IAM_ID_PREFIXES.group}${name}`;
}

// Local configuration names cannot contain ':'. A directory Group keeps its
// first approved name as its key across renames, deletion and policy reloads.
export const scimGroupPrefix = CONFIGURED_IAM_ID_PREFIXES.group + "scim:";

export function isConfiguredScimGroup(id: string): boolean {
  return id.startsWith(scimGroupPrefix);
}

export function configuredScimGroupId(name: string): string {
  return scimGroupPrefix + createHash("sha256").update(name).digest("hex");
}

/** A configured Group binding's ID: a digest, because configured names may contain `_`. */
function configuredBindingId(
  group: BindingGroup,
  role: string,
  namespaceId: string | undefined,
): string {
  const digest = createHash("sha256")
    .update(JSON.stringify([group, role, namespaceId ?? null]))
    .digest("hex")
    .slice(0, 32);
  return `${CONFIGURED_IAM_ID_PREFIXES.binding}${digest}`;
}

export async function iamPolicyOperation<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof ResourceConflictError || error instanceof ScopeViolationError) {
      throw error;
    }
    throw new DependencyUnavailableError(
      "The IAM policy operation failed or its outcome is unknown.",
    );
  }
}

function assertNamespacePolicyResourceKind(
  kind: ResourceKind,
): asserts kind is ManagedIAMResourceKind {
  if (!NAMESPACE_POLICY_RESOURCE_KINDS.has(kind)) {
    throw new IAMPolicyValidationError(
      "/resourceKind",
      "IAM policy APIs require an exact Namespace resource target.",
    );
  }
}

function iamRolePermissions(permissions: readonly Permission[]): readonly Permission[] {
  if (!Array.isArray(permissions) || permissions.length === 0 || permissions.length > 64) {
    throw new IAMPolicyValidationError(
      "/permissions",
      "IAM Roles require 1 to 64 supported Permissions.",
    );
  }
  const seen = new Set<string>();
  const unsupported: string[] = [];
  const checked = permissions.map((permission, index) => {
    if (
      typeof permission !== "object" ||
      permission === null ||
      Array.isArray(permission) ||
      !PERMISSION_ACTIONS.includes(permission.action) ||
      !RESOURCE_KINDS.includes(permission.resourceKind)
    ) {
      throw new IAMPolicyValidationError(
        `/permissions/${index}`,
        "IAM Role Permissions are invalid.",
      );
    }
    if (!NAMESPACE_POLICY_RESOURCE_KINDS.has(permission.resourceKind)) {
      throw new IAMPolicyValidationError(
        `/permissions/${index}/resourceKind`,
        `Namespace IAM Roles cannot grant ${permission.resourceKind} Permissions.`,
      );
    }
    if (!namespaceRoleMayGrant(permission)) {
      throw new IAMPolicyValidationError(
        `/permissions/${index}/action`,
        "Namespace IAM Roles can grant namespace:read or namespace:publish_plugins on the Namespace itself.",
      );
    }
    const key = `${permission.action}\u0000${permission.resourceKind}`;
    if (seen.has(key)) {
      throw new IAMPolicyValidationError(
        `/permissions/${index}`,
        `IAM Role Permissions contain ${permission.resourceKind}:${permission.action} more than once.`,
      );
    }
    seen.add(key);
    if (!isSupportedPermission(permission)) {
      unsupported.push(`${permission.resourceKind}:${permission.action}`);
    }
    return Object.freeze({
      action: permission.action,
      resourceKind: permission.resourceKind,
    });
  });
  if (unsupported.length > 0) {
    throw new IAMPolicyValidationError("/permissions", unsupportedPermissionsMessage(unsupported));
  }
  // A create Permission would be stored and then refused by every binding request
  // (assertAccessBindingRoleApplies), so the Role is refused here instead.
  const firstCreate = checked.findIndex((permission) => permission.action === "create");
  if (firstCreate !== -1) {
    throw new IAMPolicyValidationError(
      `/permissions/${firstCreate}/action`,
      fittedList(
        "Namespace IAM Roles cannot grant create Permissions: ",
        checked
          .filter((permission) => permission.action === "create")
          .map((permission) => `${permission.resourceKind}:create`),
        `. ${NAMESPACE_POLICY_CREATE_REASON}; omit them from the Role.`,
      ),
    );
  }
  return Object.freeze(checked);
}

/** Active, approved directory Groups eligible for new configured grants. */
export type ResolveScimGroups = (
  unit: PlatformUnitOfWork,
  ids: readonly string[],
) => Promise<IAMConfiguredPolicy["groups"]>;

interface IAMPolicyDependencies {
  readonly installationId: string;
  readonly configuration: InstallationIAMConfiguration | undefined;
  readonly resolveScimGroups: ResolveScimGroups | undefined;
  readonly authority: Pick<ControllerAuthority, "authorize" | "holdAuthority">;
  readonly transactions: Pick<ControllerTransactions, "read" | "transact">;
  readonly timestamp: () => string;
  readonly selectedIAM: () => IAMDriver;
  readonly hasAuthorizationOverride: boolean;
  readonly ownsPolicy: (driver: IAMDriver) => boolean;
}

export function createIAMPolicyOperations({
  installationId,
  configuration,
  resolveScimGroups,
  authority,
  transactions,
  timestamp,
  selectedIAM,
  hasAuthorizationOverride,
  ownsPolicy,
}: IAMPolicyDependencies) {
  async function listIAMRoles(
    principalId: string,
    namespaceId: string,
    roleIds?: readonly string[],
  ): Promise<readonly Readonly<Role>[]> {
    const namespace = await admitIAMPolicyOperation(principalId, namespaceId);
    const driver = iamPolicyDriver("listNamespaceRoles");
    const ids = roleIds && new Set(roleIds);
    // Scope the store read, then enforce the same selection for Drivers that supply their own rows.
    return transactions.read((state) =>
      iamPolicyOperation(async () => {
        const policy = ids
          ? { ...state.iamPolicy, listRoles: (id: string) => state.iamPolicy.listRoles(id, ids) }
          : state.iamPolicy;
        const rows = await driver.listNamespaceRoles!({ policy }, namespace.id);
        return ids
          ? rows.filter((role) => role.namespaceId === namespace.id && ids.has(role.id))
          : rows;
      }),
    );
  }

  async function createIAMRole(
    principalId: string,
    input: CreateIAMRoleInput,
  ): Promise<Readonly<Role>> {
    const permissions = iamRolePermissions(input.permissions);
    if (input.name !== undefined && !isName(input.name)) {
      throw new IAMPolicyValidationError("/name", "The IAM Role name is invalid.");
    }
    const namespace = await admitIAMPolicyOperation(principalId, input.namespaceId);
    const driver = iamPolicyDriver("createNamespaceRole");
    return transactions.transact(async (state) => {
      await holdIAMPolicyAuthority(state, principalId, namespace.id);
      return iamPolicyOperation(() =>
        driver.createNamespaceRole!(
          { policy: state.iamPolicy },
          {
            id: `role_${crypto.randomUUID()}`,
            namespaceId: namespace.id,
            ...(input.name === undefined ? {} : { name: input.name }),
            permissions,
          },
        ),
      );
    });
  }

  async function getIAMRole(
    principalId: string,
    namespaceId: string,
    roleId: string,
  ): Promise<Readonly<Role>> {
    if (!isNonEmptyString(roleId)) {
      throw new ScopeViolationError("The exact IAM Role identity is missing.");
    }
    const namespace = await admitIAMPolicyOperation(principalId, namespaceId);
    const driver = iamPolicyDriver("getNamespaceRole");
    const role = await transactions.read((state) =>
      iamPolicyOperation(() =>
        driver.getNamespaceRole!({ policy: state.iamPolicy }, namespace.id, roleId),
      ),
    );
    if (role === undefined) {
      throw new ScopeViolationError("The IAM Role does not belong to the exact Namespace.");
    }
    return role;
  }

  async function deleteIAMRole(
    principalId: string,
    namespaceId: string,
    roleId: string,
  ): Promise<Readonly<Role>> {
    if (!isNonEmptyString(roleId)) {
      throw new ScopeViolationError("The exact IAM Role identity is missing.");
    }
    const namespace = await admitIAMPolicyOperation(principalId, namespaceId);
    const reader = iamPolicyDriver("getNamespaceRole");
    const driver = iamPolicyDriver("deleteNamespaceRole");
    const deleted = await transactions.transact(async (state) => {
      await holdIAMPolicyAuthority(state, principalId, namespace.id);
      return iamPolicyOperation(async () => {
        const role = await reader.getNamespaceRole!(
          { policy: state.iamPolicy },
          namespace.id,
          roleId,
        );
        if (
          role === undefined ||
          !(await driver.deleteNamespaceRole!({ policy: state.iamPolicy }, namespace.id, roleId))
        ) {
          return undefined;
        }
        return role;
      });
    });
    if (deleted === undefined) {
      throw new ScopeViolationError("The IAM Role does not belong to the exact Namespace.");
    }
    return deleted;
  }

  async function listIAMAccessBindings(
    principalId: string,
    namespaceId: string,
    target?: BindingTarget,
  ): Promise<readonly Readonly<AccessBinding>[]> {
    const namespace = await admitIAMPolicyOperation(principalId, namespaceId);
    const driver = iamPolicyDriver("listNamespaceAccessBindings");
    return transactions.read((state) =>
      iamPolicyOperation(async () => {
        const policy = target
          ? {
              ...state.iamPolicy,
              listAccessBindings: (id: string) => state.iamPolicy.listAccessBindings(id, target),
            }
          : state.iamPolicy;
        const rows = await driver.listNamespaceAccessBindings!({ policy }, namespace.id);
        return target
          ? rows.filter(
              (binding) =>
                binding.namespaceId === namespace.id &&
                binding.resourceKind === target.resourceKind &&
                binding.resourceId === target.resourceId,
            )
          : rows;
      }),
    );
  }

  function defaultUserGroupIds(): readonly string[] {
    const groups = configuration?.defaultUserGroups ?? [];
    if (groups.length === 0 || occBindingDriver("applyConfiguredPolicy") === undefined) {
      return Object.freeze([]);
    }
    return Object.freeze(groups.map(configuredGroupId));
  }

  /**
   * Whether an Agent deploy writes the Agent's operate grant on each source the deployer may
   * operate (RFC-0040). It does not when decisions come from the `authorize` option, or when the
   * IAM Driver cannot write Namespace access bindings in this controller's State.
   */
  function deployGrantsAgentSources(): boolean {
    try {
      return occBindingDriver("createNamespaceAccessBinding") !== undefined;
    } catch (error) {
      // A Driver without transactional policy support makes the deploy itself unavailable.
      if (error instanceof DependencyUnavailableError) {
        return false;
      }
      throw error;
    }
  }

  async function createIAMAccessBinding(
    principalId: string,
    input: CreateIAMAccessBindingInput,
  ): Promise<Readonly<AccessBinding>> {
    if (input.subjectKind !== "identity" || !isNonEmptyString(input.subjectId)) {
      throw new IAMPolicyValidationError("/subjectId", "The IAM AccessBinding subject is invalid.");
    }
    if (!isNonEmptyString(input.roleId)) {
      throw new IAMPolicyValidationError("/roleId", "The IAM AccessBinding Role is invalid.");
    }
    const { resourceKind } = input;
    assertNamespacePolicyResourceKind(resourceKind);
    if (!isNonEmptyString(input.resourceId)) {
      throw new IAMPolicyValidationError(
        "/resourceId",
        "The IAM AccessBinding resource is invalid.",
      );
    }
    const namespace = await admitIAMPolicyOperation(principalId, input.namespaceId);
    const deletedTarget =
      resourceKind === "agent" &&
      (await transactions.read(
        async (state) =>
          (await state.agents.hasDeletedAgent?.(namespace.id, input.resourceId)) === true,
      ));
    if (!deletedTarget) {
      await authority.authorize(principalId, "read", {
        kind: resourceKind,
        id: input.resourceId,
        namespaceId: namespace.id,
      });
    }
    const driver = iamPolicyDriver("createNamespaceAccessBinding");
    const roles = iamPolicyDriver("getNamespaceRole");
    return transactions.transact(async (state) => {
      await holdIAMPolicyAuthority(
        state,
        principalId,
        namespace.id,
        deletedTarget
          ? undefined
          : {
              kind: resourceKind,
              id: input.resourceId,
              namespaceId: namespace.id,
            },
      );
      await verifyNamespacePolicyResource(namespace.id, resourceKind, input.resourceId);
      const role = await iamPolicyOperation(() =>
        roles.getNamespaceRole!({ policy: state.iamPolicy }, namespace.id, input.roleId),
      );
      if (role !== undefined) {
        assertAccessBindingRoleApplies(role, resourceKind);
        if (
          deletedTarget &&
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
      return iamPolicyOperation(() =>
        driver.createNamespaceAccessBinding!(
          { policy: state.iamPolicy },
          {
            id: `binding_${crypto.randomUUID()}`,
            namespaceId: namespace.id,
            subjectKind: "identity",
            subjectId: input.subjectId,
            roleId: input.roleId,
            resourceKind,
            resourceId: input.resourceId,
          },
        ),
      );
    });
  }

  async function getIAMAccessBinding(
    principalId: string,
    namespaceId: string,
    bindingId: string,
  ): Promise<Readonly<AccessBinding>> {
    if (!isNonEmptyString(bindingId)) {
      throw new ScopeViolationError("The exact IAM AccessBinding identity is missing.");
    }
    const namespace = await admitIAMPolicyOperation(principalId, namespaceId);
    const driver = iamPolicyDriver("getNamespaceAccessBinding");
    const binding = await transactions.read((state) =>
      iamPolicyOperation(() =>
        driver.getNamespaceAccessBinding!({ policy: state.iamPolicy }, namespace.id, bindingId),
      ),
    );
    if (binding === undefined) {
      throw new ScopeViolationError(
        "The IAM AccessBinding does not belong to the exact Namespace.",
      );
    }
    return binding;
  }

  async function deleteIAMAccessBinding(
    principalId: string,
    namespaceId: string,
    bindingId: string,
  ): Promise<Readonly<AccessBinding>> {
    if (!isNonEmptyString(bindingId)) {
      throw new ScopeViolationError("The exact IAM AccessBinding identity is missing.");
    }
    const namespace = await admitIAMPolicyOperation(principalId, namespaceId);
    const reader = iamPolicyDriver("getNamespaceAccessBinding");
    const driver = iamPolicyDriver("deleteNamespaceAccessBinding");
    const deleted = await transactions.transact(async (state) => {
      await holdIAMPolicyAuthority(state, principalId, namespace.id);
      return iamPolicyOperation(async () => {
        const binding = await reader.getNamespaceAccessBinding!(
          { policy: state.iamPolicy },
          namespace.id,
          bindingId,
        );
        if (
          binding === undefined ||
          !(await driver.deleteNamespaceAccessBinding!(
            { policy: state.iamPolicy },
            namespace.id,
            bindingId,
          ))
        ) {
          return undefined;
        }
        return binding;
      });
    });
    if (deleted === undefined) {
      throw new ScopeViolationError(
        "The IAM AccessBinding does not belong to the exact Namespace.",
      );
    }
    return deleted;
  }

  async function listIAMServicePrincipals(
    principalId: string,
    namespaceId: string,
  ): Promise<readonly Readonly<ServicePrincipal>[]> {
    const namespace = await admitIAMPolicyOperation(principalId, namespaceId);
    const driver = iamPolicyDriver("listNamespaceServicePrincipals");
    return transactions.read((state) =>
      iamPolicyOperation(() =>
        driver.listNamespaceServicePrincipals!({ policy: state.iamPolicy }, namespace.id),
      ),
    );
  }

  async function getIAMServicePrincipal(
    principalId: string,
    namespaceId: string,
    servicePrincipalId: string,
  ): Promise<Readonly<ServicePrincipal>> {
    if (!isNonEmptyString(servicePrincipalId)) {
      throw new ScopeViolationError("The exact ServicePrincipal identity is missing.");
    }
    const namespace = await admitIAMPolicyOperation(principalId, namespaceId);
    const driver = iamPolicyDriver("getNamespaceServicePrincipal");
    const found = await transactions.read((state) =>
      iamPolicyOperation(() =>
        driver.getNamespaceServicePrincipal!(
          { policy: state.iamPolicy },
          namespace.id,
          servicePrincipalId,
        ),
      ),
    );
    if (found === undefined) {
      throw new ScopeViolationError("The ServicePrincipal does not belong to the exact Namespace.");
    }
    return found;
  }

  async function createIAMServicePrincipal(
    principalId: string,
    namespaceId: string,
  ): Promise<Readonly<ServicePrincipal>> {
    const namespace = await admitIAMPolicyOperation(principalId, namespaceId);
    const driver = iamPolicyDriver("createNamespaceServicePrincipal");
    return transactions.transact(async (state) => {
      await holdIAMPolicyAuthority(state, principalId, namespace.id);
      return iamPolicyOperation(() =>
        driver.createNamespaceServicePrincipal!(
          { policy: state.iamPolicy },
          { id: `spn_${crypto.randomUUID()}`, namespaceId: namespace.id },
        ),
      );
    });
  }

  function directoryGroupIds(bindings = configuration?.roleBindings) {
    return new Set(
      bindings?.flatMap(({ group }) =>
        typeof group === "string" ? [] : [configuredScimGroupId(group.scim)],
      ),
    );
  }

  const directoryIds = directoryGroupIds();

  async function approvedGroups(state: PlatformUnitOfWork, ids = directoryIds) {
    return ids.size && resolveScimGroups ? resolveScimGroups(state, [...ids]) : [];
  }

  function availableNamespace(namespace: Readonly<Namespace>): boolean {
    return namespace.status === "provisioning" || namespace.status === "ready";
  }

  async function applyIAMConfiguration(): Promise<void> {
    const driver = occBindingDriver("applyConfiguredPolicy");
    if (driver === undefined) {
      return;
    }
    await transactions.transact(async (state) => {
      await state.installations.holdIAMConfiguration("exclusive");
      const namespaces = await state.namespaces.listNamespaces();
      const current = await state.iamPolicy.listConfiguredPolicy();
      const desired = configuredPolicy(namespaces, current.groups);
      const available = new Set(namespaces.filter(availableNamespace).map(({ id }) => id));
      const approved = new Set((await approvedGroups(state)).map(({ id }) => id));
      const existing = new Map(current.bindings.map((binding) => [binding.id, binding]));
      // Do not recreate a revoked binding while its Namespace is unavailable
      // or its directory Group is unapproved.
      const bindings = desired.bindings.flatMap((binding) => {
        if (
          (binding.namespaceId !== undefined && !available.has(binding.namespaceId)) ||
          (isConfiguredScimGroup(binding.subjectId) && !approved.has(binding.subjectId))
        ) {
          return existing.get(binding.id) ?? [];
        }
        return binding;
      });
      // SCIM can adopt a configured Group without changing its local ID.
      // Removing its last grant must leave the directory's roster intact.
      const declared = new Set(desired.groups.map(({ id }) => id));
      const omitted = current.groups.filter(({ id }) => !declared.has(id));
      const linked = new Set(await state.iamPolicy.scimLinkedGroupIds(omitted.map(({ id }) => id)));
      const policy: IAMConfiguredPolicy = {
        ...desired,
        groups: [...desired.groups, ...omitted.filter(({ id }) => linked.has(id))],
        bindings,
      };
      // The first startup must preserve the migration's grants. A failed check rolls
      // back the marker too. Later configuration changes may revoke chat independently.
      if (await state.installations.consumeAgentInteractCheck()) {
        for (const field of ["roles", "groups", "bindings"] as const) {
          const stored = new Map(current[field].map((row) => [row.id, row] as const));
          if (
            policy[field].length !== stored.size ||
            policy[field].some((row) => !isDeepStrictEqual(row, stored.get(row.id)))
          ) {
            throw new IAMPolicyValidationError(
              "/iam",
              `The startup IAM ${field} differ from the migrated policy. Apply the reviewed agent:interact configuration before startup.`,
            );
          }
        }
      }
      const changes = await iamPolicyOperation(() =>
        driver.applyConfiguredPolicy!({ policy: state.iamPolicy }, { policy }),
      );
      await auditConfiguredPolicy(state, installationId, changes, "installation_configuration");
    });
  }

  /** First sync holds the configuration lock. Apply only grants for the new
   * subject, without restoring unrelated policy removed since this API started. */
  async function bindScimGroup(state: PlatformUnitOfWork, subjectId: string): Promise<void> {
    if (!directoryIds.has(subjectId)) {
      return;
    }
    const driver = occBindingDriver("applyConfiguredPolicy");
    if (driver === undefined) {
      return;
    }
    const current = await state.iamPolicy.listConfiguredPolicy();
    const namespaces = (await state.namespaces.listNamespaces()).filter(availableNamespace);
    const grants = configuredPolicy(namespaces, current.groups).bindings.filter(
      (binding) => binding.subjectId === subjectId,
    );
    const policy = { ...current, bindings: [...current.bindings, ...grants] };
    const changes = await iamPolicyOperation(() =>
      driver.applyConfiguredPolicy!({ policy: state.iamPolicy }, { policy }),
    );
    await auditConfiguredPolicy(state, installationId, changes, "installation_configuration");
  }

  /**
   * The creator of a resource gets the configured Owner Role on it, in the creating unit
   * (RFC-0026): Namespace-wide for a Namespace, exact for anything else. Without `ownerRole`,
   * OCC writes no Owner binding.
   */
  async function bindCreator(
    state: PlatformUnitOfWork,
    principalId: string,
    resource: ResourceRef & { readonly namespaceId: string },
  ): Promise<void> {
    const ownerRole = configuration?.ownerRole;
    if (ownerRole === undefined) {
      return;
    }
    const driver = occBindingDriver("createOwnerBinding");
    if (driver === undefined) {
      return;
    }
    const binding = await iamPolicyOperation(() =>
      driver.createOwnerBinding!(
        { policy: state.iamPolicy },
        {
          id: `binding_owner_${resource.id}`,
          namespaceId: resource.namespaceId,
          principalId,
          roleId: configuredRoleId(ownerRole),
          ...(resource.kind === "namespace"
            ? {}
            : { resourceKind: resource.kind, resourceId: resource.id }),
        },
      ),
    );
    await auditBinding(state, principalId, binding, resource, { reason: "creator" });
  }

  /**
   * Writes the configured Group bindings that name a Namespace OCC just created, in the unit that
   * creates it. The creator's authority fence holds the IAM configuration lock shared.
   */
  async function applyConfiguredPolicy(
    state: PlatformUnitOfWork,
    actorId: string,
    namespace: Readonly<Namespace>,
  ): Promise<void> {
    const driver = occBindingDriver("applyConfiguredPolicy");
    if (driver === undefined || configuration === undefined) {
      return;
    }
    const bindings = configuration.roleBindings.filter(
      ({ scope }) => scope !== "installation" && scope.namespace === namespace.name,
    );
    const groups = await approvedGroups(state, directoryGroupIds(bindings));
    const changes = await iamPolicyOperation(() =>
      driver.applyConfiguredPolicy!(
        { policy: state.iamPolicy },
        { policy: configuredPolicy([namespace], groups), namespaceId: namespace.id },
      ),
    );
    await auditConfiguredPolicy(state, actorId, changes, "namespace_create");
  }

  /**
   * The IAM Driver that writes configured policy, Owner bindings, and deploy-time grants, or
   * undefined when it has no such member or
   * this controller's State is not where its policy lives: decisions from the `authorize`
   * option, or a Native IAM Driver that reads another store. Only the Driver's own policy
   * source can hold bindings it will read.
   */
  function occBindingDriver(
    method: "createOwnerBinding" | "applyConfiguredPolicy" | "createNamespaceAccessBinding",
  ): IAMDriver | undefined {
    if (hasAuthorizationOverride) {
      return undefined;
    }
    const driver = selectedIAM();
    if (driver[method] === undefined || !ownsPolicy(driver)) {
      return undefined;
    }
    if (driver.namespacePolicyTransaction !== "platform-unit-of-work") {
      throw new DependencyUnavailableError(
        "Configured IAM policy requires transactional IAM Driver support.",
      );
    }
    return driver;
  }

  /**
   * Authorizes a delete that also removes IAM policy, then locks its Namespace. The first
   * check runs before any lookup, so a caller without the grant gets the same audited denial
   * whether or not the target exists. The second runs under the Namespace lock, which orders
   * it after a concurrent revocation, as holdIAMPolicyAuthority does for policy writes.
   */
  async function lockNamespaceForPolicyDelete(
    state: PlatformUnitOfWork,
    principalId: string,
    target: ResourceRef & { readonly namespaceId: string },
  ): Promise<Readonly<Namespace>> {
    await authority.authorize(principalId, "delete", target);
    const namespace = await lockNamespace(state, target.namespaceId);
    await authority.authorize(principalId, "delete", target);
    return namespace;
  }

  function requireNamespacePolicyTransaction(): void {
    if (selectedIAM().namespacePolicyTransaction !== "platform-unit-of-work") {
      throw new DependencyUnavailableError(
        "Namespace policy mutations require transactional IAM Driver support.",
      );
    }
  }

  /** Called with the policy writer's Namespace lock. */
  async function holdNamespacePolicyActor(
    state: PlatformUnitOfWork,
    principalId: string,
  ): Promise<void> {
    requireNamespacePolicyTransaction();
    await holdActingAccount(state, principalId);
  }

  async function holdActingAccount(state: PlatformUnitOfWork, principalId: string): Promise<void> {
    if (!(await state.installations.holdPrincipalAccount(principalId))) {
      throw new CallerStateDeniedError("The acting account is disabled.");
    }
  }

  /**
   * The configured policy that OCC writes: each Role and Group with its configured ID, and each
   * Group binding in its scope. A binding that names a Namespace is written for each of
   * `namespaces` with that name.
   */
  function configuredPolicy(
    namespaces: readonly Readonly<Namespace>[],
    existing: IAMConfiguredPolicy["groups"],
  ): IAMConfiguredPolicy {
    // SCIM owns these Groups even after the last grant is removed. A pending
    // grant must never create a local Group that first sync could take over.
    const directory = existing.filter(({ id }) => isConfiguredScimGroup(id));
    if (configuration === undefined) {
      return Object.freeze({ roles: [], groups: directory, bindings: [] });
    }
    const byId = new Map(existing.map((group) => [group.id, group]));
    const groupNames = new Set(configuration.defaultUserGroups);
    const bindings: AccessBinding[] = [];
    for (const { group, role, scope } of configuration.roleBindings) {
      let subjectId: string;
      if (typeof group === "string") {
        groupNames.add(group);
        subjectId = configuredGroupId(group);
      } else {
        subjectId = configuredScimGroupId(group.scim);
        if (!byId.has(subjectId)) {
          continue;
        }
      }
      const namespaceIds =
        scope === "installation"
          ? [undefined]
          : namespaces
              .filter((namespace) => namespace.name === scope.namespace)
              .map((namespace) => namespace.id);
      for (const namespaceId of namespaceIds) {
        bindings.push({
          id: configuredBindingId(group, role, namespaceId),
          ...(namespaceId === undefined ? {} : { namespaceId }),
          subjectKind: "group",
          subjectId,
          roleId: configuredRoleId(role),
        });
      }
    }
    return Object.freeze({
      roles: configuration.roles.map((role) => ({
        id: configuredRoleId(role.id),
        name: role.id,
        permissions: role.permissions,
      })),
      groups: [
        ...directory,
        // A configured Group adopted by SCIM can have a new display name.
        // Reconciliation sets the name only when it creates the Group.
        ...[...groupNames].map((name) => {
          const id = configuredGroupId(name);
          return byId.get(id) ?? { id, name };
        }),
      ],
      bindings,
    });
  }

  /** Audits each change that applying the configured policy made. */
  async function auditConfiguredPolicy(
    state: PlatformUnitOfWork,
    actorId: string,
    changes: IAMConfiguredPolicyChanges,
    reason: "installation_configuration" | "namespace_create",
  ): Promise<void> {
    const installation: ResourceRef = { kind: "installation", id: installationId };
    const bindingResource = (binding: Readonly<AccessBinding>): ResourceRef =>
      binding.namespaceId === undefined
        ? installation
        : { kind: "namespace", id: binding.namespaceId, namespaceId: binding.namespaceId };
    for (const binding of changes.bindings.deleted) {
      await auditBinding(state, actorId, binding, bindingResource(binding), {
        reason,
        deleted: true,
      });
    }
    for (const binding of changes.bindings.created) {
      await auditBinding(state, actorId, binding, bindingResource(binding), { reason });
    }
    const policyChanges: [string, Record<string, unknown>][] = [
      ...changes.roles.created.map((role): [string, Record<string, unknown>] => [
        "openclaw.iam.roles.create",
        { roleId: role.id, permissions: role.permissions },
      ]),
      ...changes.roles.updated.map((role): [string, Record<string, unknown>] => [
        "openclaw.iam.roles.update",
        { roleId: role.id, permissions: role.permissions },
      ]),
      ...changes.roles.deleted.map((roleId): [string, Record<string, unknown>] => [
        "openclaw.iam.roles.delete",
        { roleId },
      ]),
      ...changes.groups.created.map((groupId): [string, Record<string, unknown>] => [
        "openclaw.iam.groups.create",
        { groupId },
      ]),
      ...changes.groups.deleted.map((groupId): [string, Record<string, unknown>] => [
        "openclaw.iam.groups.delete",
        { groupId },
      ]),
    ];
    for (const [action, details] of policyChanges) {
      await state.audit.append({
        id: `aud_${crypto.randomUUID()}`,
        installationId: installationId,
        occurredAt: timestamp(),
        kind: "mutation",
        actorId,
        source: "occ",
        action,
        resource: installation,
        outcome: "success",
        details: { ...details, reason },
      });
    }
  }

  async function auditBinding(
    state: PlatformUnitOfWork,
    actorId: string,
    binding: Readonly<AccessBinding>,
    resource: ResourceRef,
    details: { readonly reason: string; readonly deleted?: boolean },
  ): Promise<void> {
    await state.audit.append({
      id: `aud_${crypto.randomUUID()}`,
      installationId: installationId,
      ...(resource.namespaceId === undefined ? {} : { namespaceId: resource.namespaceId }),
      occurredAt: timestamp(),
      kind: "mutation",
      actorId,
      source: "occ",
      action:
        details.deleted === true
          ? "openclaw.iam.access_bindings.delete"
          : "openclaw.iam.access_bindings.create",
      resource,
      outcome: "success",
      details: {
        bindingId: binding.id,
        subjectKind: binding.subjectKind,
        subjectId: binding.subjectId,
        roleId: binding.roleId,
        reason: details.reason,
      },
    });
  }

  function iamPolicyDriver<Method extends keyof IAMDriver>(method: Method): IAMDriver {
    let driver: IAMDriver;
    try {
      driver = selectedIAM();
    } catch {
      throw new DependencyUnavailableError("The selected IAM Driver is unavailable.");
    }
    if (typeof driver[method] !== "function") {
      throw new DependencyUnavailableError(
        "The selected IAM Driver does not support Namespace policy management.",
      );
    }
    return driver;
  }

  async function authorizeNamespaceAdministration(
    principalId: string,
    namespaceId: string,
  ): Promise<void> {
    await authority.authorize(principalId, "administer", {
      kind: "installation",
      id: installationId,
    });
    await authority.authorize(principalId, "read", {
      kind: "namespace",
      id: namespaceId,
      namespaceId,
    });
  }

  async function admitIAMPolicyOperation(
    principalId: string,
    namespaceId: string,
  ): Promise<Readonly<Namespace>> {
    namespaceIdentity(namespaceId);
    await authorizeNamespaceAdministration(principalId, namespaceId);
    return transactions.read((state) => exactNamespace(state, namespaceId));
  }

  /**
   * Recheck the exact operation after taking these locks. They order the write
   * with IAM configuration changes, Namespace policy edits, deletion and account
   * disablement. Device login can use external IAM without writing local policy.
   */
  async function holdNamespaceAuthority(
    state: PlatformUnitOfWork,
    principalId: string,
    namespaceId: string,
  ): Promise<Readonly<Namespace>> {
    await authority.holdAuthority(state);
    const namespace = await lockNamespace(state, namespaceId);
    await holdActingAccount(state, principalId);
    return namespace;
  }

  async function holdIAMPolicyAuthority(
    state: PlatformUnitOfWork,
    principalId: string,
    namespaceId: string,
    target?: ResourceRef,
  ): Promise<void> {
    requireNamespacePolicyTransaction();
    await holdNamespaceAuthority(state, principalId, namespaceId);
    await authorizeNamespaceAdministration(principalId, namespaceId);
    if (target !== undefined) {
      await authority.authorize(principalId, "read", target);
    }
  }

  async function verifyNamespacePolicyResource(
    namespaceId: string,
    resourceKind: ResourceKind,
    resourceId: string,
  ): Promise<void> {
    await transactions.read(async (state) => {
      if (resourceKind === "namespace") {
        if (resourceId !== namespaceId) {
          throw new IAMPolicyValidationError(
            "/resourceId",
            "A namespace target must be the Namespace in the request path.",
          );
        }
        await exactNamespace(state, namespaceId);
        return;
      }
      if (resourceKind === "agent") {
        if (
          (await state.agents.findAgent(namespaceId, resourceId)) === undefined &&
          (await state.agents.hasDeletedAgent?.(namespaceId, resourceId)) !== true
        ) {
          throw new IAMPolicyValidationError(
            "/resourceId",
            "The IAM target Agent does not belong to the Namespace.",
          );
        }
        return;
      }
      if (resourceKind === "sandbox_policy") {
        const agentId = `agt_${resourceId.slice(4)}`;
        const policy = await state.sandboxPolicies.find(namespaceId, agentId);
        if (policy?.id !== resourceId) {
          throw new IAMPolicyValidationError(
            "/resourceId",
            "The SandboxPolicy does not belong to the Namespace.",
          );
        }
        return;
      }
      if (resourceKind === "agent_revision") {
        const agents = await state.agents.listAgents(namespaceId);
        for (const agent of agents) {
          if (
            (await state.revisions.findRevisionForBrowsing(namespaceId, agent.id, resourceId)) !==
            undefined
          ) {
            return;
          }
        }
        throw new IAMPolicyValidationError(
          "/resourceId",
          "The IAM target AgentRevision does not belong to the Namespace.",
        );
      }
      if (resourceKind === "preset") {
        if ((await state.presets.findPreset(namespaceId, resourceId)) === undefined) {
          throw new IAMPolicyValidationError(
            "/resourceId",
            "The IAM target Preset does not belong to the Namespace.",
          );
        }
        return;
      }
      if (resourceKind === "configuration") {
        if ((await state.configurations.findConfiguration(namespaceId, resourceId)) === undefined) {
          throw new IAMPolicyValidationError(
            "/resourceId",
            "The IAM target Configuration does not belong to the Namespace.",
          );
        }
        return;
      }
      if (resourceKind === "credential_source") {
        const source = await state.credentialSources.findCredentialSource(namespaceId, resourceId);
        if (source === undefined) {
          throw new IAMPolicyValidationError(
            "/resourceId",
            "The IAM target credential source does not belong to the Namespace.",
          );
        }
        if (source.state === "deleting") {
          throw new IAMPolicyValidationError(
            "/resourceId",
            "The IAM target credential source is deleting.",
          );
        }
        return;
      }
      if ((await state.serviceAccounts.findServiceAccount(namespaceId, resourceId)) === undefined) {
        throw new IAMPolicyValidationError(
          "/resourceId",
          "The IAM target ServiceAccount does not belong to the Namespace.",
        );
      }
    });
  }

  return {
    listIAMRoles,
    createIAMRole,
    getIAMRole,
    deleteIAMRole,
    listIAMAccessBindings,
    defaultUserGroupIds,
    deployGrantsAgentSources,
    createIAMAccessBinding,
    getIAMAccessBinding,
    deleteIAMAccessBinding,
    listIAMServicePrincipals,
    getIAMServicePrincipal,
    createIAMServicePrincipal,
    applyIAMConfiguration,
    bindScimGroup,
    bindCreator,
    applyConfiguredPolicy,
    occBindingDriver,
    lockNamespaceForPolicyDelete,
    holdNamespaceAuthority,
    holdNamespacePolicyActor,
    iamPolicyDriver,
  };
}

export type IAMPolicyOperations = ReturnType<typeof createIAMPolicyOperations>;
