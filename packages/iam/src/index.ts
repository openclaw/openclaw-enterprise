import { type ErrorDetail } from "@openclaw-enterprise/contracts";
import { isImmutableSnapshot, isNonEmptyString } from "@openclaw-enterprise/utils";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import {
  AGENT_CHILD_RESOURCE_KINDS,
  CONFIGURED_IAM_ID_PREFIXES,
  PERMISSION_ACTIONS,
  namespaceRoleMayGrant,
  RESOURCE_KINDS,
  isConfiguredRoleId,
  isSupportedPermission,
  type AccessBinding,
  type AuthorizationDecision,
  type AuthorizationEvidence,
  type AuthorizationRequest,
  type Group,
  type GroupMembership,
  type IAMDriver,
  type IAMConfiguredPolicyChanges,
  type IAMConfiguredPolicyInput,
  type IAMManagedAccessBindingInput,
  type IAMOwnerBindingInput,
  type IAMManagedRoleInput,
  type IAMManagedServicePrincipalInput,
  type IAMPolicyManagementContext,
  type IAMPolicyReadContext,
  type IAMPolicyReadRepository,
  type Identity,
  type IdentityAccessCoverageRequest,
  type IdentityLookup,
  type JSONSchema,
  type ManagedIAMResourceKind,
  type Permission,
  type PermissionAction,
  type Principal,
  type ResourceKind,
  type Restriction,
  type Role,
  type ServicePrincipal,
} from "@openclaw-enterprise/contracts";

export interface NativeIAMState {
  readonly identities: readonly Identity[];
  readonly groups: readonly Group[];
  readonly memberships: readonly GroupMembership[];
  readonly roles: readonly Role[];
  readonly bindings: readonly AccessBinding[];
  readonly restrictions: readonly Restriction[];
}

export interface NativeIAMAuthorizationScope {
  readonly principalId: string;
  readonly action: PermissionAction;
  readonly resourceKind: ResourceKind;
  readonly namespaceId?: string;
  readonly resourceId?: string;
  readonly parentAgentId?: string;
  /**
   * When set, the caller is authorizing a list of targets of `(action, resourceKind)` within
   * one read unit: `"namespace"` scopes bindings and restrictions to `namespaceId` (plus
   * Installation-wide rows) for single-Namespace lists; `"installation"` loads across all
   * Namespaces for cross-Namespace lists.
   */
  readonly listDomain?: "namespace" | "installation";
  /**
   * When true, the caller is evaluating multiple heterogeneous `(action, resourceKind)` probes
   * for one principal inside a single read snapshot (such as permission advice); scoped stores
   * load the caller's full binding/restriction slice once instead of overlapping queries.
   */
  readonly callerSlice?: boolean;
}

export interface NativeIAMStateStore {
  loadNativeIAMState(): Promise<NativeIAMState>;
  loadNativeIAMIdentityLookupState(input: IdentityLookup): Promise<NativeIAMState>;
  loadNativeIAMAuthorizationState(scope: NativeIAMAuthorizationScope): Promise<NativeIAMState>;
}

/**
 * Adapts an in-memory full-policy loader to `NativeIAMStateStore` for test fixtures and
 * non-PostgreSQL callers that already hold the entire policy snapshot in memory.
 */
export function inMemoryNativeIAMStateStore(
  load: () => Promise<NativeIAMState>,
): NativeIAMStateStore {
  return {
    loadNativeIAMState: () => load(),
    loadNativeIAMIdentityLookupState: () => load(),
    loadNativeIAMAuthorizationState: () => load(),
  };
}

const nativeIAMListDomain = new AsyncLocalStorage<{ readonly namespaceId?: string }>();
const nativeIAMCallerSlice = new AsyncLocalStorage<boolean>();

/**
 * Marks a list-filtering loop so scoped native IAM loaders batch by `(principal, action, kind)`
 * (and `namespaceId` when the loop inspects a single Namespace).
 */
export function withNativeIAMListDomain<T>(
  work: () => Promise<T>,
  namespaceId?: string,
): Promise<T> {
  return nativeIAMListDomain.run(namespaceId === undefined ? {} : { namespaceId }, work);
}

/** Marks a multi-decision snapshot so scoped native IAM loaders load one caller slice per unit. */
export function withNativeIAMCallerSlice<T>(work: () => Promise<T>): Promise<T> {
  return nativeIAMCallerSlice.run(true, work);
}

export interface NativeIAMDriverOptions {
  readonly id?: string;
  readonly implementation?: string;
}

export interface AuthPrincipalSeed {
  readonly principal: Principal;
  readonly roles: readonly Role[];
  readonly bindings: readonly AccessBinding[];
  /** Configured Installation Groups the new Principal joins (`iam.defaultUserGroups`). */
  readonly groupIds?: readonly string[];
}

export interface BootstrapAdministratorSeed extends AuthPrincipalSeed {
  readonly servicePrincipal: ServicePrincipal;
}

export class AuthAccountRoleNotFoundError extends Error {
  constructor(roleId: string) {
    super(`The requested auth account Role ${roleId} does not exist.`);
    this.name = "AuthAccountRoleNotFoundError";
  }
}

/** The requested Role exists but cannot be bound to a new auth account. */
export class AuthAccountRoleInvalidError extends Error {
  constructor(roleId: string) {
    super(`The requested auth account Role ${roleId} is not an Installation-scoped Role.`);
    this.name = "AuthAccountRoleInvalidError";
  }
}

/** Fresh bootstrap creates both administrator identities against one shared Role. */
export function createBootstrapAdministratorSeed(
  installationId: string,
  issuer: string,
  account: { readonly id: string },
): BootstrapAdministratorSeed {
  const human = createAuthPrincipalSeed(installationId, issuer, account, {
    grant: "administrator",
  });
  const administratorRole = human.roles[0];
  if (administratorRole === undefined) {
    throw new Error("Bootstrap administrator seed requires an administrator Role.");
  }
  const servicePrincipal: ServicePrincipal = {
    kind: "service_principal",
    id: `spn_${randomUUID()}`,
  };
  return {
    ...human,
    servicePrincipal,
    bindings: [
      ...human.bindings,
      {
        id: `binding_bootstrap_service_admin_${randomUUID()}`,
        subjectKind: "identity",
        subjectId: servicePrincipal.id,
        roleId: administratorRole.id,
      },
    ],
  };
}

/**
 * Every auth Principal seed names its grant explicitly: bind an existing Role,
 * create a fresh administrator Role, or grant nothing.
 */
export type AuthPrincipalSeedOptions =
  | {
      readonly roleId: string;
      readonly scope?: AccountEnrollmentRole["scope"];
      readonly grant?: undefined;
    }
  | { readonly grant: "administrator" | "none"; readonly roleId?: undefined };

/** Operator-selected initial grant for a newly enrolled human account. */
export interface AccountEnrollmentRole {
  readonly id: string;
  readonly scope: "installation" | "all" | { readonly namespaceId: string };
}

/** IAM owns the Principal plus explicit administrator creation, exact Role binding, or no grant. */
export function createAuthPrincipalSeed(
  installationId: string,
  issuer: string,
  account: { readonly id: string },
  options: AuthPrincipalSeedOptions,
): AuthPrincipalSeed {
  const principal: Principal = {
    kind: "principal",
    id: `prn_${randomUUID()}`,
    issuer,
    subject: account.id,
  };
  // Fail closed: untyped JavaScript callers can omit or misspell the options, and
  // a missing or unknown grant must never fall through to a new administrator.
  const requested = options as
    | { readonly roleId?: unknown; readonly grant?: unknown; readonly scope?: unknown }
    | null
    | undefined;
  const requestedRoleId = requested?.roleId;
  const grant = requested?.grant;
  if (requestedRoleId !== undefined && grant !== undefined) {
    throw new Error("Auth account Role binding and an explicit grant are mutually exclusive.");
  }
  if (requestedRoleId !== undefined && !isNonEmptyString(requestedRoleId)) {
    throw new Error("Additional auth accounts require a Role id.");
  }
  if (requestedRoleId === undefined && grant !== "administrator" && grant !== "none") {
    throw new Error("Auth Principal seeds require a Role id or an explicit grant.");
  }
  const requestedScope = requested?.scope;
  if (
    requestedScope !== undefined &&
    (requestedRoleId === undefined ||
      (requestedScope !== "all" &&
        requestedScope !== "installation" &&
        (requestedScope === null ||
          typeof requestedScope !== "object" ||
          Object.keys(requestedScope).length !== 1 ||
          !("namespaceId" in requestedScope) ||
          !isNonEmptyString(requestedScope.namespaceId))))
  ) {
    throw new Error("Auth account Role scope must be installation, all, or a Namespace ID.");
  }
  const existingRoleId = typeof requestedRoleId === "string" ? requestedRoleId : undefined;

  if (grant === "none") {
    return {
      principal,
      roles: [],
      bindings: [],
    };
  }

  const roleId = existingRoleId ?? `role_admin_${randomUUID()}`;
  const administrator: Role = {
    id: roleId,
    name: "Installation administrator",
    permissions: [
      ...(["administer", "read"] as const).map((action) => ({
        action,
        resourceKind: "installation" as const,
      })),
      ...(["create", "read", "delete", "publish_plugins"] as const).map((action) => ({
        action,
        resourceKind: "namespace" as const,
      })),
      ...(["configuration", "service_account", "preset"] as const).flatMap((resourceKind) =>
        (["create", "read", "update", "delete"] as const).map((action) => ({
          action,
          resourceKind,
        })),
      ),
      { action: "read", resourceKind: "sandbox_policy" },
      { action: "update", resourceKind: "sandbox_policy" },
      ...(["create", "read", "update", "delete", "operate"] as const).map((action) => ({
        action,
        resourceKind: "credential_source" as const,
      })),
      ...(
        [
          "create",
          "read",
          "update",
          "delete",
          "deploy",
          "operate",
          "administer",
          "manage_policy",
        ] as const
      ).map((action) => ({
        action,
        resourceKind: "agent" as const,
      })),
      { action: "read", resourceKind: "agent_revision" },
    ],
  };
  let scope: Pick<AccessBinding, "namespaceId" | "resourceKind" | "resourceId"> = {};
  if (existingRoleId !== undefined && requestedScope !== "all") {
    scope =
      typeof requestedScope === "object" &&
      requestedScope !== null &&
      "namespaceId" in requestedScope
        ? { namespaceId: requestedScope.namespaceId as string }
        : { resourceKind: "installation", resourceId: installationId };
  }
  return {
    principal,
    roles: existingRoleId === undefined ? [administrator] : [],
    bindings: [
      {
        id: `binding_${existingRoleId === undefined ? "admin" : "auth"}_${randomUUID()}`,
        subjectKind: "identity",
        subjectId: principal.id,
        roleId,
        ...scope,
      },
    ],
  };
}

/** Additional accounts can bind only an existing Installation-scoped IAM Role. */
export function validateAuthAccountPrincipalSeed(
  seed: AuthPrincipalSeed,
  state: Pick<NativeIAMState, "roles">,
  installationId: string,
): void {
  if (seed.roles.length !== 0) {
    throw new Error("Auth account creation cannot create IAM Roles.");
  }
  if (seed.principal.kind !== "principal" || seed.principal.namespaceId !== undefined) {
    throw new Error("Auth account creation requires one Installation-scoped Principal.");
  }
  for (const binding of seed.bindings) {
    const role = state.roles.find((candidate) => candidate.id === binding.roleId);
    if (role === undefined) {
      throw new AuthAccountRoleNotFoundError(binding.roleId);
    }
    // A caller-supplied Namespace or configured Role is a request error: a configured Role
    // holds no Installation permission, so its exact Installation binding would grant nothing.
    // The binding shape below is built by createAuthPrincipalSeed, so a mismatch is an internal
    // fault.
    if (role.namespaceId !== undefined || isConfiguredRoleId(role.id)) {
      throw new AuthAccountRoleInvalidError(binding.roleId);
    }
    if (
      binding.namespaceId !== undefined ||
      binding.subjectKind !== "identity" ||
      binding.subjectId !== seed.principal.id ||
      binding.resourceKind !== "installation" ||
      binding.resourceId !== installationId
    ) {
      throw new Error("Auth account creation must bind an existing Installation IAM Role.");
    }
  }
}

const ACTIONS: readonly PermissionAction[] = PERMISSION_ACTIONS;

const MANAGED_RESOURCE_KINDS: readonly ManagedIAMResourceKind[] = [
  "namespace",
  "preset",
  "agent",
  "agent_revision",
  "configuration",
  "credential_source",
  "sandbox_policy",
  "service_account",
];

function optionalNonempty(value: unknown): value is string | undefined {
  return value === undefined || isNonEmptyString(value);
}

function sameOptionalScope(left: string | undefined, right: string | undefined): boolean {
  return left === right;
}

function assertCondition(condition: boolean, message: string): asserts condition {
  if (!condition) {
    throw new TypeError(`Invalid native IAM state: ${message}`);
  }
}

function assertUniqueIds(values: readonly { readonly id: string }[], collection: string): void {
  const ids = new Set<string>();
  for (const value of values) {
    assertCondition(isNonEmptyString(value.id), `${collection} contains an invalid id`);
    assertCondition(!ids.has(value.id), `${collection} contains duplicate id ${value.id}`);
    ids.add(value.id);
  }
}

function exactKeys(value: object, keys: readonly string[]): boolean {
  const allowed = new Set(keys);
  return Object.keys(value).every((key) => allowed.has(key)) && keys.every((key) => key in value);
}

function exactOptionalKeys(
  value: object,
  required: readonly string[],
  optional: readonly string[],
): boolean {
  const allowed = new Set([...required, ...optional]);
  return (
    Object.keys(value).every((key) => allowed.has(key)) && required.every((key) => key in value)
  );
}

function assertScope(value: { readonly namespaceId?: string }, collection: string): void {
  assertCondition(
    !Object.hasOwn(value, "installationId"),
    `${collection} contains a legacy Installation field`,
  );
  assertCondition(
    optionalNonempty(value.namespaceId),
    `${collection} contains an invalid namespace`,
  );
}

function validatedManagedPermissions(permissions: readonly Permission[]): readonly Permission[] {
  assertCondition(Array.isArray(permissions), "managed Role permissions must be an array");
  assertCondition(permissions.length > 0, "managed Role permissions must be nonempty");
  const keys = new Set<string>();
  const saved: Permission[] = [];
  for (const permission of permissions) {
    assertCondition(
      typeof permission === "object" &&
        permission !== null &&
        exactKeys(permission, ["action", "resourceKind"]),
      "managed Role permissions must contain only action and resourceKind",
    );
    assertCondition(
      ACTIONS.includes(permission.action),
      "managed Role permission action is invalid",
    );
    assertCondition(
      MANAGED_RESOURCE_KINDS.includes(permission.resourceKind as ManagedIAMResourceKind),
      "managed Role permission resource kind is invalid",
    );
    assertCondition(
      namespaceRoleMayGrant(permission),
      "managed Namespace Roles can read the Namespace or publish plugins",
    );
    const key = `${permission.action}\u0000${permission.resourceKind}`;
    assertCondition(!keys.has(key), "managed Role permissions must be duplicate-free");
    keys.add(key);
    saved.push({
      action: permission.action,
      resourceKind: permission.resourceKind,
    });
  }
  return Object.freeze(saved.map((permission) => Object.freeze({ ...permission })));
}

function managedRole(input: IAMManagedRoleInput): Role {
  assertCondition(
    typeof input === "object" &&
      input !== null &&
      exactOptionalKeys(input, ["id", "namespaceId", "permissions"], ["name"]),
    "managed Role input contains unsupported fields",
  );
  assertCondition(isNonEmptyString(input.id), "managed Role identity is invalid");
  assertCondition(isNonEmptyString(input.namespaceId), "managed Role requires a Namespace");
  assertCondition(
    input.name === undefined || isNonEmptyString(input.name),
    "managed Role name is invalid",
  );
  return Object.freeze({
    id: input.id,
    namespaceId: input.namespaceId,
    ...(input.name === undefined ? {} : { name: input.name }),
    permissions: validatedManagedPermissions(input.permissions),
  });
}

function managedAccessBinding(input: IAMManagedAccessBindingInput): AccessBinding {
  assertCondition(
    typeof input === "object" &&
      input !== null &&
      exactKeys(input, [
        "id",
        "namespaceId",
        "subjectKind",
        "subjectId",
        "roleId",
        "resourceKind",
        "resourceId",
      ]),
    "managed AccessBinding input contains unsupported fields",
  );
  assertCondition(isNonEmptyString(input.id), "managed AccessBinding identity is invalid");
  assertCondition(
    isNonEmptyString(input.namespaceId),
    "managed AccessBinding requires a Namespace",
  );
  assertCondition(
    input.subjectKind === "identity",
    "managed AccessBinding supports only identity subjects",
  );
  assertCondition(isNonEmptyString(input.subjectId), "managed AccessBinding subject is invalid");
  assertCondition(isNonEmptyString(input.roleId), "managed AccessBinding Role is invalid");
  assertCondition(
    MANAGED_RESOURCE_KINDS.includes(input.resourceKind),
    "managed AccessBinding resource kind is invalid",
  );
  assertCondition(isNonEmptyString(input.resourceId), "managed AccessBinding resource is invalid");
  return Object.freeze({
    id: input.id,
    namespaceId: input.namespaceId,
    subjectKind: "identity",
    subjectId: input.subjectId,
    roleId: input.roleId,
    resourceKind: input.resourceKind,
    resourceId: input.resourceId,
  });
}

function immutableRole(role: Readonly<Role>): Readonly<Role> {
  return Object.freeze({
    ...role,
    permissions: Object.freeze(
      role.permissions.map((permission) => Object.freeze({ ...permission })),
    ),
  });
}

function immutableBinding(binding: Readonly<AccessBinding>): Readonly<AccessBinding> {
  return Object.freeze({ ...binding });
}

function sameBinding(left: Readonly<AccessBinding>, right: Readonly<AccessBinding>): boolean {
  return (
    left.namespaceId === right.namespaceId &&
    left.subjectKind === right.subjectKind &&
    left.subjectId === right.subjectId &&
    left.roleId === right.roleId &&
    left.resourceKind === right.resourceKind &&
    left.resourceId === right.resourceId
  );
}

export function validateNativeIAMState(state: NativeIAMState): void {
  nativeIAMPolicy(state);
}

/**
 * A validated policy state with the lookups a decision needs. Every list keeps the
 * state's order, so a lookup visits exactly the entries a scan of the state would match.
 */
interface NativeIAMPolicy {
  readonly roles: ReadonlyMap<string, Role>;
  readonly identities: ReadonlyMap<string, Identity>;
  /** Identities carrying string `issuer` and `subject`, by issuer, then subject. */
  readonly externalIdentities: ReadonlyMap<string, ReadonlyMap<string, readonly Identity[]>>;
  readonly membershipsByPrincipal: ReadonlyMap<string, readonly GroupMembership[]>;
  readonly identityBindings: ReadonlyMap<string, readonly AccessBinding[]>;
  readonly groupBindings: ReadonlyMap<string, readonly AccessBinding[]>;
  /** Restrictions by action, then resource kind. */
  readonly restrictions: ReadonlyMap<string, ReadonlyMap<string, readonly Restriction[]>>;
}

function appendTo<K, V>(index: Map<K, V[]>, key: K, value: V): void {
  const values = index.get(key);
  if (values === undefined) {
    index.set(key, [value]);
  } else {
    values.push(value);
  }
}

function nestedAppendTo<V>(
  index: Map<string, Map<string, V[]>>,
  outer: string,
  inner: string,
  value: V,
): void {
  let values = index.get(outer);
  if (values === undefined) {
    values = new Map();
    index.set(outer, values);
  }
  appendTo(values, inner, value);
}

/**
 * Validated policies of immutable snapshots, by snapshot. A snapshot can never change, so
 * its policy is computed once; a store that returns a new snapshot per transaction (as the
 * PostgreSQL State does) makes this per unit of work, never across requests. Mutable states
 * are validated and indexed on every call, as before. Only valid policies are kept.
 */
const snapshotPolicies = new WeakMap<object, NativeIAMPolicy>();

function nativeIAMPolicy(state: NativeIAMState): NativeIAMPolicy {
  const snapshot = isImmutableSnapshot(state);
  if (snapshot) {
    const known = snapshotPolicies.get(state);
    if (known !== undefined) {
      return known;
    }
  }
  const policy = validateAndIndexNativeIAMState(state);
  if (snapshot) {
    snapshotPolicies.set(state, policy);
  }
  return policy;
}

function validateAndIndexNativeIAMState(state: NativeIAMState): NativeIAMPolicy {
  assertCondition(typeof state === "object" && state !== null, "state is missing");
  const expectedCollections = [
    "identities",
    "groups",
    "memberships",
    "roles",
    "bindings",
    "restrictions",
  ];
  assertCondition(
    Object.keys(state).sort().join("\u0000") === expectedCollections.sort().join("\u0000"),
    "state collections are incomplete or unsupported",
  );
  for (const [name, values] of Object.entries(state)) {
    assertCondition(Array.isArray(values), `${name} must be an array`);
  }

  assertUniqueIds(state.identities, "identities");
  assertUniqueIds(state.groups, "groups");
  assertUniqueIds(state.roles, "roles");
  assertUniqueIds(state.bindings, "bindings");
  assertUniqueIds(state.restrictions, "restrictions");

  const identities = new Map(state.identities.map((identity) => [identity.id, identity]));
  const groups = new Map(state.groups.map((group) => [group.id, group]));
  const roles = new Map(state.roles.map((role) => [role.id, role]));
  const externalIdentities = new Set<string>();
  const agentServicePrincipals = new Set<string>();

  for (const identity of state.identities) {
    assertScope(identity, "identities");
    assertCondition(
      identity.kind === "principal" || identity.kind === "service_principal",
      `identity ${identity.id} has an unsupported kind`,
    );

    if (identity.kind === "principal") {
      assertCondition(
        identity.namespaceId === undefined,
        `Principal ${identity.id} must be Installation-scoped`,
      );
      assertCondition(
        isNonEmptyString(identity.issuer) && isNonEmptyString(identity.subject),
        `Principal ${identity.id} has invalid external identity`,
      );
      const externalKey = `${identity.issuer}\u0000${identity.subject}`;
      assertCondition(
        !externalIdentities.has(externalKey),
        `Principal ${identity.id} duplicates an external identity`,
      );
      externalIdentities.add(externalKey);
    } else {
      assertCondition(
        optionalNonempty(identity.agentId),
        `ServicePrincipal ${identity.id} has an invalid Agent owner`,
      );
      if (identity.agentId !== undefined) {
        assertCondition(
          isNonEmptyString(identity.namespaceId),
          `Agent-owned ServicePrincipal ${identity.id} must have a Namespace`,
        );
        assertCondition(
          !agentServicePrincipals.has(identity.agentId),
          `Agent ${identity.agentId} has more than one ServicePrincipal`,
        );
        agentServicePrincipals.add(identity.agentId);
      }
    }
  }

  for (const group of state.groups) {
    assertScope(group, "groups");
    assertCondition(isNonEmptyString(group.name), `Group ${group.id} has an invalid name`);
  }

  const membershipKeys = new Set<string>();
  for (const membership of state.memberships) {
    assertScope(membership, "memberships");
    assertCondition(isNonEmptyString(membership.groupId), "membership has an invalid Group id");
    assertCondition(
      isNonEmptyString(membership.principalId),
      "membership has an invalid Principal id",
    );

    const group = groups.get(membership.groupId);
    const principal = identities.get(membership.principalId);
    assertCondition(
      group !== undefined,
      `membership references unknown Group ${membership.groupId}`,
    );
    assertCondition(
      principal?.kind === "principal",
      `membership references non-Principal ${membership.principalId}`,
    );
    assertCondition(
      sameOptionalScope(group.namespaceId, membership.namespaceId),
      `membership for Group ${membership.groupId} crosses a Namespace`,
    );

    const membershipKey = `${membership.namespaceId ?? ""}\u0000${membership.groupId}\u0000${membership.principalId}`;
    assertCondition(
      !membershipKeys.has(membershipKey),
      `membership for Group ${membership.groupId} and Principal ${membership.principalId} is duplicated`,
    );
    membershipKeys.add(membershipKey);
  }

  for (const role of state.roles) {
    assertScope(role, "roles");
    assertCondition(
      role.name === undefined || isNonEmptyString(role.name),
      `Role ${role.id} has an invalid name`,
    );
    assertCondition(Array.isArray(role.permissions), `Role ${role.id} has invalid permissions`);

    const permissionKeys = new Set<string>();
    for (const permission of role.permissions) {
      assertCondition(ACTIONS.includes(permission.action), `Role ${role.id} has an invalid action`);
      assertCondition(
        RESOURCE_KINDS.includes(permission.resourceKind),
        `Role ${role.id} has an invalid resource kind`,
      );
      const permissionKey = `${permission.action}\u0000${permission.resourceKind}`;
      assertCondition(
        !permissionKeys.has(permissionKey),
        `Role ${role.id} has a duplicate Permission`,
      );
      permissionKeys.add(permissionKey);
    }
  }

  for (const binding of state.bindings) {
    assertScope(binding, "bindings");
    assertCondition(
      binding.subjectKind === "identity" || binding.subjectKind === "group",
      `AccessBinding ${binding.id} has an invalid subject kind`,
    );
    assertCondition(
      isNonEmptyString(binding.subjectId),
      `AccessBinding ${binding.id} has an invalid subject`,
    );
    assertCondition(
      isNonEmptyString(binding.roleId),
      `AccessBinding ${binding.id} has an invalid Role`,
    );
    assertCondition(
      (binding.resourceKind === undefined) === (binding.resourceId === undefined),
      `AccessBinding ${binding.id} has a partial exact-resource target`,
    );
    assertCondition(
      binding.resourceKind === undefined || RESOURCE_KINDS.includes(binding.resourceKind),
      `AccessBinding ${binding.id} has an invalid resource kind`,
    );
    assertCondition(
      optionalNonempty(binding.resourceId),
      `AccessBinding ${binding.id} has an invalid resource id`,
    );
    assertCondition(
      !["configuration", "preset"].includes(binding.resourceKind ?? "") ||
        isNonEmptyString(binding.namespaceId),
      `AccessBinding ${binding.id} targets a Namespace resource without a Namespace`,
    );
    assertCondition(
      binding.resourceKind !== "service_account" || isNonEmptyString(binding.namespaceId),
      `AccessBinding ${binding.id} targets a ServiceAccount without a Namespace`,
    );

    const role = roles.get(binding.roleId);
    assertCondition(role !== undefined, `AccessBinding ${binding.id} references an unknown Role`);
    assertCondition(
      role.namespaceId === undefined || role.namespaceId === binding.namespaceId,
      `AccessBinding ${binding.id} and Role cross a Namespace`,
    );

    const subject =
      binding.subjectKind === "identity"
        ? identities.get(binding.subjectId)
        : groups.get(binding.subjectId);
    assertCondition(
      subject !== undefined,
      `AccessBinding ${binding.id} references an unknown subject`,
    );
    // An Installation identity or Group, such as Default users, can be bound in one Namespace;
    // a Namespace subject is bound only in its own Namespace.
    assertCondition(
      subject.namespaceId === undefined || subject.namespaceId === binding.namespaceId,
      `AccessBinding ${binding.id} and subject cross a Namespace`,
    );
  }

  for (const restriction of state.restrictions) {
    assertScope(restriction, "restrictions");
    assertCondition(
      ACTIONS.includes(restriction.action),
      `Restriction ${restriction.id} has an invalid action`,
    );
    assertCondition(
      RESOURCE_KINDS.includes(restriction.resourceKind),
      `Restriction ${restriction.id} has an invalid resource kind`,
    );
    assertCondition(
      optionalNonempty(restriction.resourceId),
      `Restriction ${restriction.id} has an invalid resource id`,
    );
    assertCondition(
      restriction.effect === "deny",
      `Restriction ${restriction.id} must be deny-only`,
    );
    assertCondition(
      restriction.namespaceId === undefined || restriction.resourceKind !== "installation",
      `Restriction ${restriction.id} cannot scope an Installation resource to a Namespace`,
    );
    assertCondition(
      restriction.namespaceId === undefined ||
        restriction.resourceKind !== "namespace" ||
        restriction.resourceId === undefined ||
        restriction.resourceId === restriction.namespaceId,
      `Restriction ${restriction.id} targets another Namespace`,
    );
  }

  const identitiesByExternal = new Map<string, Map<string, Identity[]>>();
  for (const identity of state.identities) {
    if (!("issuer" in identity) || !("subject" in identity)) {
      continue;
    }
    // A lookup compares nonempty strings with ===, so no other value can ever match.
    if (typeof identity.issuer === "string" && typeof identity.subject === "string") {
      nestedAppendTo(identitiesByExternal, identity.issuer, identity.subject, identity);
    }
  }
  const membershipsByPrincipal = new Map<string, GroupMembership[]>();
  for (const membership of state.memberships) {
    appendTo(membershipsByPrincipal, membership.principalId, membership);
  }
  const identityBindings = new Map<string, AccessBinding[]>();
  const groupBindings = new Map<string, AccessBinding[]>();
  for (const binding of state.bindings) {
    appendTo(
      binding.subjectKind === "identity" ? identityBindings : groupBindings,
      binding.subjectId,
      binding,
    );
  }
  const restrictions = new Map<string, Map<string, Restriction[]>>();
  for (const restriction of state.restrictions) {
    nestedAppendTo(restrictions, restriction.action, restriction.resourceKind, restriction);
  }

  return {
    roles,
    identities,
    externalIdentities: identitiesByExternal,
    membershipsByPrincipal,
    identityBindings,
    groupBindings,
    restrictions,
  };
}

export function validatePersistedNativeIAMState(state: NativeIAMState): void {
  validateNativeIAMState(state);
  assertCondition(
    state.identities.length > 0 && state.roles.length > 0 && state.bindings.length > 0,
    "persisted policy identities, roles, and bindings must be nonempty",
  );
  for (const role of state.roles) {
    assertCondition(role.permissions.length > 0, `Role ${role.id} has no permissions`);
  }
}

function sortedUnique(values: Iterable<string>): readonly string[] {
  return Object.freeze([...new Set(values)].sort());
}

interface EvidenceInput {
  readonly identityId?: string;
  readonly groupIds?: Iterable<string>;
  readonly bindingIds?: Iterable<string>;
  readonly roleIds?: Iterable<string>;
  readonly restrictionIds?: Iterable<string>;
}

function evidence(input: EvidenceInput = {}): AuthorizationEvidence {
  return Object.freeze({
    ...(input.identityId === undefined ? {} : { identityId: input.identityId }),
    groupIds: sortedUnique(input.groupIds ?? []),
    bindingIds: sortedUnique(input.bindingIds ?? []),
    roleIds: sortedUnique(input.roleIds ?? []),
    restrictionIds: sortedUnique(input.restrictionIds ?? []),
  });
}

function decision(
  driverId: string,
  allowed: boolean,
  reason: string,
  authorizationEvidence: AuthorizationEvidence = evidence(),
): AuthorizationDecision {
  return Object.freeze({ allowed, reason, driverId, evidence: authorizationEvidence });
}

function validRequest(request: AuthorizationRequest): boolean {
  return (
    typeof request === "object" &&
    request !== null &&
    typeof request.resource === "object" &&
    request.resource !== null &&
    !Object.hasOwn(request, "installationId") &&
    !Object.hasOwn(request.resource, "installationId") &&
    isNonEmptyString(request.principalId) &&
    isNonEmptyString(request.resource.id) &&
    optionalNonempty(request.resource.namespaceId) &&
    (!["configuration", "preset"].includes(request.resource.kind) ||
      isNonEmptyString(request.resource.namespaceId)) &&
    (request.resource.kind !== "service_account" ||
      isNonEmptyString(request.resource.namespaceId)) &&
    (!["credential_source", "sandbox_policy"].includes(request.resource.kind) ||
      isNonEmptyString(request.resource.namespaceId)) &&
    (request.parentAgentId === undefined ||
      (isNonEmptyString(request.parentAgentId) &&
        isNonEmptyString(request.resource.namespaceId) &&
        AGENT_CHILD_RESOURCE_KINDS.some((kind) => kind === request.resource.kind))) &&
    ACTIONS.includes(request.action) &&
    RESOURCE_KINDS.includes(request.resource.kind)
  );
}

function sameResource(binding: AccessBinding, request: AuthorizationRequest): boolean {
  if (binding.resourceKind === undefined) {
    return true;
  }
  const { resource } = request;
  return (
    (binding.resourceKind === resource.kind && binding.resourceId === resource.id) ||
    // An Agent's revisions and sandbox policy belong to it, so its exact bindings apply to them.
    (request.parentAgentId !== undefined &&
      binding.resourceKind === "agent" &&
      binding.resourceId === request.parentAgentId)
  );
}

function bindingScopeMatches(binding: AccessBinding, request: AuthorizationRequest): boolean {
  return (
    (binding.namespaceId === undefined || binding.namespaceId === request.resource.namespaceId) &&
    sameResource(binding, request)
  );
}

function isDirectAgentAuditBinding(identity: Identity, binding: AccessBinding): boolean {
  return (
    identity.kind === "principal" &&
    binding.subjectKind === "identity" &&
    binding.namespaceId !== undefined &&
    binding.resourceKind === "agent" &&
    typeof binding.resourceId === "string" &&
    binding.resourceId.length > 0
  );
}

function restrictionMatches(restriction: Restriction, request: AuthorizationRequest): boolean {
  return (
    (restriction.namespaceId === undefined ||
      restriction.namespaceId === request.resource.namespaceId) &&
    restriction.action === request.action &&
    restriction.resourceKind === request.resource.kind &&
    (restriction.resourceId === undefined || restriction.resourceId === request.resource.id)
  );
}

function evaluateValidatedAuthorization(
  request: AuthorizationRequest,
  policy: NativeIAMPolicy,
  driverId: string,
): AuthorizationDecision {
  if (!validRequest(request)) {
    return decision(driverId, false, "The exact authorization request is invalid.");
  }

  // Validation proved identity ids unique, so at most one identity has this id.
  const identity = policy.identities.get(request.principalId);
  if (identity === undefined) {
    return decision(
      driverId,
      false,
      "The identity is not explicitly provisioned for the singleton Installation.",
    );
  }

  const identityEvidence = { identityId: identity.id };
  if (identity.namespaceId !== undefined && identity.namespaceId !== request.resource.namespaceId) {
    return decision(
      driverId,
      false,
      "The identity cannot access another namespace.",
      evidence(identityEvidence),
    );
  }

  const applicableGroupIds = new Set(
    identity.kind !== "principal"
      ? []
      : (policy.membershipsByPrincipal.get(identity.id) ?? [])
          .filter(
            (membership) =>
              membership.namespaceId === undefined ||
              membership.namespaceId === request.resource.namespaceId,
          )
          .map((membership) => membership.groupId),
  );
  const matchedBindingIds = new Set<string>();
  const matchedRoleIds = new Set<string>();
  const grantingGroupIds = new Set<string>();

  // Exactly the bindings whose subject is this identity or one of its applicable Groups.
  const subjectBindings = [
    ...(policy.identityBindings.get(identity.id) ?? []),
    ...[...applicableGroupIds].flatMap((groupId) => policy.groupBindings.get(groupId) ?? []),
  ];
  for (const binding of subjectBindings) {
    if (
      (request.action === "read_audit" ||
        request.action === "read_audit_content" ||
        request.action === "delete_audit") &&
      (request.resource.kind !== "agent" || !isDirectAgentAuditBinding(identity, binding))
    ) {
      continue;
    }
    if (!bindingScopeMatches(binding, request)) {
      continue;
    }

    const role = policy.roles.get(binding.roleId);
    if (
      role === undefined ||
      (role.namespaceId !== undefined && role.namespaceId !== request.resource.namespaceId) ||
      !role.permissions.some(
        (permission) =>
          permission.action === request.action && permission.resourceKind === request.resource.kind,
      )
    ) {
      continue;
    }

    matchedBindingIds.add(binding.id);
    matchedRoleIds.add(role.id);
    if (binding.subjectKind === "group") {
      grantingGroupIds.add(binding.subjectId);
    }
  }

  const applicableRestrictionIds = (
    policy.restrictions.get(request.action)?.get(request.resource.kind) ?? []
  )
    .filter((restriction) => restrictionMatches(restriction, request))
    .map((restriction) => restriction.id);
  const authorizationEvidence = evidence({
    identityId: identity.id,
    groupIds: grantingGroupIds,
    bindingIds: matchedBindingIds,
    roleIds: matchedRoleIds,
    restrictionIds: applicableRestrictionIds,
  });

  if (matchedBindingIds.size === 0) {
    return decision(
      driverId,
      false,
      "No explicit scoped binding grants the exact action and resource.",
      authorizationEvidence,
    );
  }

  if (applicableRestrictionIds.length > 0) {
    return decision(
      driverId,
      false,
      "An applicable Restriction denies the exact action and resource.",
      authorizationEvidence,
    );
  }

  return decision(
    driverId,
    true,
    "An explicit scoped binding grants the exact action and resource.",
    authorizationEvidence,
  );
}

interface EffectiveGrant {
  readonly namespaceId: string | undefined;
  readonly resourceKind: ResourceKind | undefined;
  readonly resourceId: string | undefined;
  readonly permissions: readonly Permission[];
}

/** Every binding that can grant `identity` anything, with its combined scope. */
function effectiveGrants(identity: Identity, policy: NativeIAMPolicy): EffectiveGrant[] {
  const subjects: { groupId?: string; namespaceId?: string | undefined }[] = [{}];
  if (identity.kind === "principal") {
    for (const membership of policy.membershipsByPrincipal.get(identity.id) ?? []) {
      subjects.push({ groupId: membership.groupId, namespaceId: membership.namespaceId });
    }
  }
  const grants: EffectiveGrant[] = [];
  for (const subject of subjects) {
    const bindings =
      subject.groupId === undefined
        ? policy.identityBindings.get(identity.id)
        : policy.groupBindings.get(subject.groupId);
    for (const binding of bindings ?? []) {
      const role = policy.roles.get(binding.roleId);
      if (role === undefined) {
        continue;
      }
      const namespaces = new Set(
        [identity.namespaceId, subject.namespaceId, binding.namespaceId, role.namespaceId].filter(
          (namespaceId) => namespaceId !== undefined,
        ),
      );
      if (namespaces.size > 1) {
        continue; // Conflicting Namespace scopes can never match a request.
      }
      grants.push({
        namespaceId: [...namespaces][0],
        resourceKind: binding.resourceKind,
        resourceId: binding.resourceId,
        permissions: role.permissions.filter((permission) => {
          if (
            permission.action === "read_audit" ||
            permission.action === "read_audit_content" ||
            permission.action === "delete_audit"
          ) {
            return (
              permission.resourceKind === "agent" && isDirectAgentAuditBinding(identity, binding)
            );
          }
          return (
            binding.resourceKind === undefined ||
            permission.resourceKind === binding.resourceKind ||
            // An exact Agent binding also grants these permissions on the Agent's own children.
            (binding.resourceKind === "agent" &&
              AGENT_CHILD_RESOURCE_KINDS.some((kind) => kind === permission.resourceKind))
          );
        }),
      });
    }
  }
  return grants;
}

/**
 * Agent `read_logs` admits only runtime log text, which Agent `administer` also admits (the
 * log route accepts either), so for coverage an `administer` grant stands in for it. This
 * changes coverage only: authorization still treats the two actions as unrelated. No other
 * action pair is related this way.
 */
function coveringActions(permission: Permission): readonly string[] {
  return permission.resourceKind === "agent" && permission.action === "read_logs"
    ? ["read_logs", "administer"]
    : [permission.action];
}

function grantCovers(holder: EffectiveGrant, target: EffectiveGrant, permission: Permission) {
  const actions = coveringActions(permission);
  return (
    (holder.namespaceId === undefined || holder.namespaceId === target.namespaceId) &&
    (holder.resourceKind === undefined ||
      (holder.resourceKind === target.resourceKind && holder.resourceId === target.resourceId)) &&
    holder.permissions.some(
      (candidate) =>
        actions.includes(candidate.action) && candidate.resourceKind === permission.resourceKind,
    )
  );
}

/**
 * Restrictions apply to every identity alike, so the holder covers the target
 * when each target grant is matched by a holder grant at the same or a broader scope.
 */
function identityAccessCovered(
  request: IdentityAccessCoverageRequest,
  policy: NativeIAMPolicy,
): boolean {
  if (
    typeof request !== "object" ||
    request === null ||
    !isNonEmptyString(request.principalId) ||
    !isNonEmptyString(request.targetIdentityId)
  ) {
    return false;
  }
  // Validation proved identity ids unique.
  const holder = policy.identities.get(request.principalId);
  const target = policy.identities.get(request.targetIdentityId);
  if (holder === undefined || target === undefined) {
    return false;
  }
  const holderGrants = effectiveGrants(holder, policy);
  return effectiveGrants(target, policy).every((grant) =>
    grant.permissions.every((permission) =>
      holderGrants.some((held) => grantCovers(held, grant, permission)),
    ),
  );
}

export function evaluateAuthorization(
  request: AuthorizationRequest,
  state: NativeIAMState,
  driverId = "occ-native-iam",
): AuthorizationDecision {
  if (!isNonEmptyString(driverId)) {
    return decision("occ-native-iam", false, "The selected IAM Driver is invalid.");
  }

  try {
    return evaluateValidatedAuthorization(request, nativeIAMPolicy(state), driverId);
  } catch {
    return decision(driverId, false, "The native IAM policy is invalid.");
  }
}

export class NativeIAMDriver implements IAMDriver {
  static readonly configurationSchema: JSONSchema = Object.freeze({
    type: "object",
    properties: Object.freeze({}),
    additionalProperties: false,
  });

  static validateConfiguration(): readonly ErrorDetail[] {
    return [];
  }

  readonly id: string;
  readonly capability = "iam" as const;
  readonly implementation: string;
  readonly namespacePolicyTransaction = "platform-unit-of-work" as const;
  private readonly state: NativeIAMStateStore;

  /** Identifies the original native decision method bound to this exact state store. */
  static usesStateForAuthorization(
    driver: IAMDriver,
    authorize: IAMDriver["authorize"],
    state: unknown,
  ): boolean {
    return (
      authorize === nativeAuthorize &&
      nativeAuthorityStates.has(driver) &&
      nativeAuthorityStates.get(driver) === state
    );
  }

  constructor(state: NativeIAMStateStore, options: NativeIAMDriverOptions = {}) {
    this.id = options.id ?? "occ-native-iam";
    this.implementation = options.implementation ?? "native";
    if (!isNonEmptyString(this.id)) {
      throw new TypeError("Native IAM Driver id must be nonempty.");
    }
    if (!isNonEmptyString(this.implementation)) {
      throw new TypeError("Native IAM Driver implementation must be nonempty.");
    }
    if (
      !state ||
      typeof state.loadNativeIAMState !== "function" ||
      typeof state.loadNativeIAMIdentityLookupState !== "function" ||
      typeof state.loadNativeIAMAuthorizationState !== "function"
    ) {
      throw new TypeError("Native IAM Driver requires a platform state store.");
    }
    this.state = state;
    if (new.target === NativeIAMDriver) {
      Object.defineProperty(this, "state", { writable: false, configurable: false });
      nativeAuthorityStates.set(this, state);
    }
  }

  async lookupIdentity(input: IdentityLookup): Promise<Identity | undefined> {
    if (
      typeof input !== "object" ||
      input === null ||
      Object.hasOwn(input, "installationId") ||
      (input.servicePrincipalId === undefined
        ? !isNonEmptyString(input.issuer) || !isNonEmptyString(input.subject)
        : !isNonEmptyString(input.servicePrincipalId) ||
          input.issuer !== undefined ||
          input.subject !== undefined)
    ) {
      return undefined;
    }
    if (!optionalNonempty(input.namespaceId)) {
      return undefined;
    }

    const state = await this.state.loadNativeIAMIdentityLookupState(input);
    let policy: NativeIAMPolicy;
    try {
      policy = nativeIAMPolicy(state);
    } catch {
      return undefined;
    }

    // The candidates are exactly the identities whose id, or issuer and subject, match.
    let candidates: readonly Identity[];
    if (input.servicePrincipalId !== undefined) {
      const identity = policy.identities.get(input.servicePrincipalId);
      candidates = identity?.kind === "service_principal" ? [identity] : [];
    } else {
      candidates =
        policy.externalIdentities.get(input.issuer as string)?.get(input.subject as string) ?? [];
    }
    const matches = candidates.filter(
      (identity) =>
        identity.namespaceId === undefined || identity.namespaceId === input.namespaceId,
    );

    const identity = matches.length === 1 ? matches[0] : undefined;
    return identity === undefined ? undefined : (Object.freeze({ ...identity }) as Identity);
  }

  async authorize(request: AuthorizationRequest): Promise<AuthorizationDecision> {
    const listStore = nativeIAMListDomain.getStore();
    const state = validRequest(request)
      ? await this.state.loadNativeIAMAuthorizationState({
          principalId: request.principalId,
          action: request.action,
          resourceKind: request.resource.kind,
          ...(request.resource.namespaceId === undefined
            ? {}
            : { namespaceId: request.resource.namespaceId }),
          resourceId: request.resource.id,
          ...(request.parentAgentId === undefined ? {} : { parentAgentId: request.parentAgentId }),
          ...(nativeIAMCallerSlice.getStore() === true
            ? { callerSlice: true }
            : listStore !== undefined
              ? {
                  listDomain:
                    listStore.namespaceId !== undefined &&
                    request.resource.namespaceId === listStore.namespaceId
                      ? "namespace"
                      : "installation",
                }
              : {}),
        })
      : await this.state.loadNativeIAMState();
    let policy: NativeIAMPolicy;
    try {
      policy = nativeIAMPolicy(state);
    } catch {
      return decision(this.id, false, "The native IAM policy is invalid.");
    }
    return evaluateValidatedAuthorization(request, policy, this.id);
  }

  async coversIdentityAccess(request: IdentityAccessCoverageRequest): Promise<boolean> {
    const state = await this.state.loadNativeIAMState();
    let policy: NativeIAMPolicy;
    try {
      policy = nativeIAMPolicy(state);
    } catch {
      return false;
    }
    return identityAccessCovered(request, policy);
  }

  async listNamespaceRoles(
    context: IAMPolicyReadContext,
    namespaceId: string,
  ): Promise<readonly Readonly<Role>[]> {
    const repository = this.policyRepository(context, ["listRoles"]);
    this.assertNamespace(namespaceId);
    return Object.freeze((await repository.listRoles(namespaceId)).map(immutableRole));
  }

  async getNamespaceRole(
    context: IAMPolicyReadContext,
    namespaceId: string,
    roleId: string,
  ): Promise<Readonly<Role> | undefined> {
    const repository = this.policyRepository(context, ["getRole"]);
    this.assertNamespace(namespaceId);
    this.assertIdentifier(roleId, "Role");
    const role = await repository.getRole(namespaceId, roleId);
    return role === undefined ? undefined : immutableRole(role);
  }

  async createNamespaceRole(
    context: IAMPolicyManagementContext,
    input: IAMManagedRoleInput,
  ): Promise<Readonly<Role>> {
    const repository = this.policyRepository(context, ["createRole"]);
    return immutableRole(await repository.createRole(managedRole(input)));
  }

  async deleteNamespaceRole(
    context: IAMPolicyManagementContext,
    namespaceId: string,
    roleId: string,
  ): Promise<boolean> {
    const repository = this.policyRepository(context, ["deleteRole"]);
    this.assertNamespace(namespaceId);
    this.assertIdentifier(roleId, "Role");
    return repository.deleteRole(namespaceId, roleId);
  }

  async listNamespaceAccessBindings(
    context: IAMPolicyReadContext,
    namespaceId: string,
  ): Promise<readonly Readonly<AccessBinding>[]> {
    const repository = this.policyRepository(context, ["listAccessBindings"]);
    this.assertNamespace(namespaceId);
    return Object.freeze((await repository.listAccessBindings(namespaceId)).map(immutableBinding));
  }

  async getNamespaceAccessBinding(
    context: IAMPolicyReadContext,
    namespaceId: string,
    bindingId: string,
  ): Promise<Readonly<AccessBinding> | undefined> {
    const repository = this.policyRepository(context, ["getAccessBinding"]);
    this.assertNamespace(namespaceId);
    this.assertIdentifier(bindingId, "AccessBinding");
    const binding = await repository.getAccessBinding(namespaceId, bindingId);
    return binding === undefined ? undefined : immutableBinding(binding);
  }

  async createNamespaceAccessBinding(
    context: IAMPolicyManagementContext,
    input: IAMManagedAccessBindingInput,
  ): Promise<Readonly<AccessBinding>> {
    const repository = this.policyRepository(context, ["createAccessBinding"]);
    return immutableBinding(await repository.createAccessBinding(managedAccessBinding(input)));
  }

  async deleteNamespaceAccessBinding(
    context: IAMPolicyManagementContext,
    namespaceId: string,
    bindingId: string,
  ): Promise<boolean> {
    const repository = this.policyRepository(context, ["deleteAccessBinding"]);
    this.assertNamespace(namespaceId);
    this.assertIdentifier(bindingId, "AccessBinding");
    return repository.deleteAccessBinding(namespaceId, bindingId);
  }

  async listNamespaceServicePrincipals(
    context: IAMPolicyReadContext,
    namespaceId: string,
  ): Promise<readonly Readonly<ServicePrincipal>[]> {
    const repository = this.policyRepository(context, ["listServicePrincipals"]);
    this.assertNamespace(namespaceId);
    return Object.freeze(
      (await repository.listServicePrincipals(namespaceId)).map((principal) =>
        Object.freeze({ ...principal }),
      ),
    );
  }

  async getNamespaceServicePrincipal(
    context: IAMPolicyReadContext,
    namespaceId: string,
    servicePrincipalId: string,
  ): Promise<Readonly<ServicePrincipal> | undefined> {
    const repository = this.policyRepository(context, ["getServicePrincipal"]);
    this.assertNamespace(namespaceId);
    this.assertIdentifier(servicePrincipalId, "ServicePrincipal");
    const principal = await repository.getServicePrincipal(namespaceId, servicePrincipalId);
    return principal === undefined ? undefined : Object.freeze({ ...principal });
  }

  /** Creates an automation identity with no grant; bindings and keys are separate steps. */
  async createNamespaceServicePrincipal(
    context: IAMPolicyManagementContext,
    input: IAMManagedServicePrincipalInput,
  ): Promise<Readonly<ServicePrincipal>> {
    const repository = this.policyRepository(context, ["createServicePrincipal"]);
    assertCondition(
      typeof input === "object" && input !== null && exactKeys(input, ["id", "namespaceId"]),
      "managed ServicePrincipal input contains unsupported fields",
    );
    this.assertIdentifier(input.id, "ServicePrincipal");
    this.assertNamespace(input.namespaceId);
    return Object.freeze({
      ...(await repository.createServicePrincipal({
        kind: "service_principal",
        id: input.id,
        namespaceId: input.namespaceId,
      })),
    });
  }

  async createOwnerBinding(
    context: IAMPolicyManagementContext,
    input: IAMOwnerBindingInput,
  ): Promise<Readonly<AccessBinding>> {
    const repository = this.policyRepository(context, ["createOCCBinding"]);
    assertCondition(
      typeof input === "object" &&
        input !== null &&
        exactOptionalKeys(
          input,
          ["id", "namespaceId", "principalId", "roleId"],
          ["resourceKind", "resourceId"],
        ),
      "Owner binding input contains unsupported fields",
    );
    this.assertIdentifier(input.id, "AccessBinding");
    this.assertNamespace(input.namespaceId);
    this.assertIdentifier(input.principalId, "Principal");
    assertCondition(isConfiguredRoleId(input.roleId), "An owner binding names a configured Role");
    assertCondition(
      (input.resourceKind === undefined) === (input.resourceId === undefined) &&
        input.resourceKind !== "namespace" &&
        input.resourceKind !== "installation" &&
        (input.resourceKind === undefined || RESOURCE_KINDS.includes(input.resourceKind)),
      "An owner binding names one resource inside its Namespace, or none for the Namespace",
    );
    if (input.resourceId !== undefined) {
      this.assertIdentifier(input.resourceId, "resource");
    }
    const binding: AccessBinding = {
      id: input.id,
      namespaceId: input.namespaceId,
      subjectKind: "identity",
      subjectId: input.principalId,
      roleId: input.roleId,
      ...(input.resourceKind === undefined
        ? {}
        : { resourceKind: input.resourceKind, resourceId: input.resourceId }),
    };
    assertCondition(
      await repository.createOCCBinding(binding),
      "The server generated an existing IAM AccessBinding identity",
    );
    return immutableBinding(binding);
  }

  async applyConfiguredPolicy(
    context: IAMPolicyManagementContext,
    input: IAMConfiguredPolicyInput,
  ): Promise<IAMConfiguredPolicyChanges> {
    const repository = this.policyRepository(context, [
      "listConfiguredPolicy",
      "putConfiguredRole",
      "deleteConfiguredRole",
      "createConfiguredGroup",
      "deleteConfiguredGroup",
      "createOCCBinding",
      "deleteConfiguredBinding",
    ]);
    assertCondition(
      typeof input === "object" &&
        input !== null &&
        exactOptionalKeys(input, ["policy"], ["namespaceId"]),
      "Configured policy input contains unsupported fields",
    );
    const { policy } = input;
    for (const role of policy.roles) {
      assertCondition(
        isConfiguredRoleId(role.id) &&
          role.namespaceId === undefined &&
          role.permissions.length > 0 &&
          role.permissions.every(
            (permission) =>
              permission.resourceKind !== "installation" && isSupportedPermission(permission),
          ),
        `Configured Role ${role.id} is invalid`,
      );
    }
    const roleIds = new Set(policy.roles.map((role) => role.id));
    const groupIds = new Set(policy.groups.map((group) => group.id));
    for (const group of policy.groups) {
      assertCondition(
        group.id.startsWith(CONFIGURED_IAM_ID_PREFIXES.group) && group.namespaceId === undefined,
        `Configured Group ${group.id} is invalid`,
      );
    }
    for (const binding of policy.bindings) {
      assertCondition(
        binding.id.startsWith(CONFIGURED_IAM_ID_PREFIXES.binding) &&
          binding.subjectKind === "group" &&
          groupIds.has(binding.subjectId) &&
          roleIds.has(binding.roleId) &&
          binding.resourceKind === undefined &&
          binding.resourceId === undefined,
        `Configured AccessBinding ${binding.id} is invalid`,
      );
    }
    if (input.namespaceId !== undefined) {
      this.assertNamespace(input.namespaceId);
    }

    const current = await repository.listConfiguredPolicy();
    const inScope = (binding: AccessBinding): boolean =>
      input.namespaceId === undefined || binding.namespaceId === input.namespaceId;
    const created: { roles: Role[]; groups: string[]; bindings: AccessBinding[] } = {
      roles: [],
      groups: [],
      bindings: [],
    };
    const updatedRoles: Role[] = [];
    const deleted: { roles: string[]; groups: string[]; bindings: AccessBinding[] } = {
      roles: [],
      groups: [],
      bindings: [],
    };
    // For one Namespace, only the missing Roles and Groups are written, so its bindings can
    // name them; changes to existing ones wait for the whole policy.
    const wholePolicy = input.namespaceId === undefined;
    const existingRoles = new Set(current.roles.map((role) => role.id));
    for (const role of policy.roles) {
      if (!wholePolicy && existingRoles.has(role.id)) {
        continue;
      }
      const outcome = await repository.putConfiguredRole(role);
      if (outcome === "created") {
        created.roles.push(role);
      } else if (outcome === "updated") {
        updatedRoles.push(role);
      }
    }
    const existingGroups = new Set(current.groups.map((group) => group.id));
    for (const group of policy.groups) {
      if (!existingGroups.has(group.id)) {
        await repository.createConfiguredGroup(group);
        created.groups.push(group.id);
      }
    }
    const desired = new Map(
      policy.bindings.filter(inScope).map((binding) => [binding.id, binding]),
    );
    for (const binding of current.bindings.filter(inScope)) {
      const wanted = desired.get(binding.id);
      if (wanted !== undefined && sameBinding(wanted, binding)) {
        desired.delete(binding.id);
        continue;
      }
      if (await repository.deleteConfiguredBinding(binding.id)) {
        deleted.bindings.push(binding);
      }
    }
    for (const binding of desired.values()) {
      if (await repository.createOCCBinding(binding)) {
        created.bindings.push(binding);
      }
    }
    if (wholePolicy) {
      for (const group of current.groups) {
        if (!groupIds.has(group.id)) {
          await repository.deleteConfiguredGroup(group.id);
          deleted.groups.push(group.id);
        }
      }
      for (const role of current.roles) {
        if (!roleIds.has(role.id)) {
          await repository.deleteConfiguredRole(role.id);
          deleted.roles.push(role.id);
        }
      }
    }
    return Object.freeze({
      roles: Object.freeze({
        created: Object.freeze(created.roles),
        updated: Object.freeze(updatedRoles),
        deleted: Object.freeze(deleted.roles),
      }),
      groups: Object.freeze({
        created: Object.freeze(created.groups),
        deleted: Object.freeze(deleted.groups),
      }),
      bindings: Object.freeze({
        created: Object.freeze(created.bindings.map(immutableBinding)),
        deleted: Object.freeze(deleted.bindings.map(immutableBinding)),
      }),
    });
  }

  private policyRepository<Repository extends IAMPolicyReadRepository>(
    context: { readonly policy: Repository },
    methods: readonly (keyof Repository)[],
  ): Repository {
    const repository = context?.policy;
    if (
      typeof repository !== "object" ||
      repository === null ||
      !methods.every((method) => typeof repository[method] === "function")
    ) {
      throw new TypeError("Native IAM management requires a policy repository.");
    }
    return repository;
  }

  private assertNamespace(namespaceId: string): void {
    this.assertIdentifier(namespaceId, "Namespace");
  }

  private assertIdentifier(value: string, label: string): void {
    if (!isNonEmptyString(value)) {
      throw new TypeError(`Native IAM management requires an exact ${label} identity.`);
    }
  }
}

const nativeAuthorityStates = new WeakMap<IAMDriver, NativeIAMStateStore>();
const nativeAuthorize = NativeIAMDriver.prototype.authorize;

export { NativeIAMDriver as OCCIAMDriver };

export function createNativeIAMDriver(
  state: NativeIAMStateStore,
  options: NativeIAMDriverOptions = {},
): NativeIAMDriver {
  return new NativeIAMDriver(state, options);
}
