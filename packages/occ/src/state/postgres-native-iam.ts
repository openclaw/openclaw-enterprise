import type {
  AccessBinding,
  Group,
  GroupMembership,
  Identity,
  IdentityLookup,
  Installation,
  Principal,
  Restriction,
  Role,
} from "@openclaw-enterprise/contracts";
import type { NativeIAMAuthorizationScope } from "@openclaw-enterprise/iam";
import { freezeSnapshot } from "@openclaw-enterprise/utils";
import {
  DependencyUnavailableError,
  PersistedStateInvalidError,
  ScopeViolationError,
} from "../errors.ts";
import {
  IAM_CONFIGURATION_LOCK_KEY,
  PERMISSION_ACTIONS,
  permissions,
  RESOURCE_KINDS,
  restrictionFromRow,
} from "./postgres-iam-policy.ts";
import {
  decodeQueryRows,
  decodeRows,
  optionalText,
  text,
  type PostgresRow,
} from "./postgres-row-helpers.ts";
import type { PostgresQueryClient } from "./postgres-work-queue.ts";

export interface PersistedNativeIAMState {
  readonly identities: readonly Identity[];
  readonly groups: readonly Group[];
  readonly memberships: readonly GroupMembership[];
  readonly roles: readonly Role[];
  readonly bindings: readonly AccessBinding[];
  readonly restrictions: readonly Restriction[];
}

export interface PersistedNativeIAMPrincipalSeed {
  readonly principal: Principal;
  readonly roles: readonly Role[];
  readonly bindings: readonly AccessBinding[];
  /** Configured Installation Groups the new Principal joins, such as `iam.defaultUserGroups`. */
  readonly groupIds?: readonly string[];
}

export interface NativeIAMReadContext {
  readonly client: PostgresQueryClient;
  readonly readOnly: boolean;
  readonly statements: number;
  nativeIAM: { readonly state: PersistedNativeIAMState; readonly statement: number } | undefined;
  nativeIAMInFlight: Promise<PersistedNativeIAMState> | undefined;
  scopedIAM: Map<string, PersistedNativeIAMState> | undefined;
  scopedIAMInFlight: Map<string, Promise<PersistedNativeIAMState>> | undefined;
}

function decodeNativeIAMIdentities(identityRows: readonly PostgresRow[]): Identity[] {
  return identityRows.map((row): Identity => {
    const id = text(row, "id");
    const kind = text(row, "kind");
    const namespaceId = optionalText(row, "namespace_id");
    if (kind === "principal") {
      return {
        id,
        kind,
        issuer: text(row, "issuer"),
        subject: text(row, "subject"),
      };
    }
    if (kind === "service_principal") {
      const agentId = optionalText(row, "agent_id");
      if (agentId !== undefined && namespaceId === undefined) {
        throw new PersistedStateInvalidError("Persisted IAM identity has an invalid owner.");
      }
      return {
        id,
        kind,
        ...(namespaceId === undefined ? {} : { namespaceId }),
        ...(agentId === undefined ? {} : { agentId }),
      };
    }
    throw new PersistedStateInvalidError("Persisted IAM identity has an invalid owner.");
  });
}

function decodeNativeIAMSnapshot(
  snapshot: PostgresRow | undefined,
  requireComplete: boolean,
): PersistedNativeIAMState {
  const collection = (key: keyof PersistedNativeIAMState): PostgresRow[] => {
    const value = snapshot?.[key];
    if (!Array.isArray(value)) {
      throw new PersistedStateInvalidError("Persisted IAM collections are invalid.");
    }
    return decodeRows(value);
  };
  const identities = decodeNativeIAMIdentities(collection("identities"));
  const roles = collection("roles").map((row): Role => {
    const namespaceId = optionalText(row, "namespace_id");
    const name = optionalText(row, "name");
    return {
      id: text(row, "id"),
      ...(namespaceId === undefined ? {} : { namespaceId }),
      ...(name === undefined ? {} : { name }),
      permissions: permissions(row.permissions),
    };
  });
  const groups = collection("groups").map((row): Group => {
    const namespaceId = optionalText(row, "namespace_id");
    return {
      id: text(row, "id"),
      ...(namespaceId === undefined ? {} : { namespaceId }),
      name: text(row, "name"),
    };
  });
  const memberships = collection("memberships").map((row): GroupMembership => {
    const namespaceId = optionalText(row, "namespace_id");
    return {
      ...(namespaceId === undefined ? {} : { namespaceId }),
      groupId: text(row, "group_id"),
      principalId: text(row, "principal_id"),
    };
  });
  const bindings = collection("bindings").map((row): AccessBinding => {
    const namespaceId = optionalText(row, "namespace_id");
    const resourceKind = optionalText(row, "resource_kind");
    const resourceId = optionalText(row, "resource_id");
    if (
      (resourceKind === undefined) !== (resourceId === undefined) ||
      (resourceKind !== undefined && !RESOURCE_KINDS.has(resourceKind))
    ) {
      throw new PersistedStateInvalidError("Persisted IAM binding has an invalid resource.");
    }
    const identitySubjectId = optionalText(row, "identity_subject_id");
    const groupSubjectId = optionalText(row, "group_subject_id");
    if ((identitySubjectId === undefined) === (groupSubjectId === undefined)) {
      throw new PersistedStateInvalidError("Persisted IAM binding has an ambiguous subject.");
    }
    return {
      id: text(row, "id"),
      ...(namespaceId === undefined ? {} : { namespaceId }),
      subjectKind: identitySubjectId === undefined ? "group" : "identity",
      subjectId: identitySubjectId ?? groupSubjectId!,
      roleId: text(row, "role_id"),
      ...(resourceKind === undefined
        ? {}
        : { resourceKind: resourceKind as NonNullable<AccessBinding["resourceKind"]> }),
      ...(resourceId === undefined ? {} : { resourceId }),
    };
  });
  const restrictions = collection("restrictions").map(restrictionFromRow);
  const state = { identities, groups, memberships, roles, bindings, restrictions };
  validateIAMState(state, requireComplete);
  return freezeSnapshot(state);
}

function cachedScopedIAM(
  context: NativeIAMReadContext,
  key: string,
): PersistedNativeIAMState | undefined {
  const full = context.nativeIAM;
  if (full !== undefined) {
    return full.state;
  }
  return context.scopedIAM?.get(key);
}

function storeScopedIAM(
  context: NativeIAMReadContext,
  key: string,
  state: PersistedNativeIAMState,
): PersistedNativeIAMState {
  context.scopedIAM ??= new Map();
  context.scopedIAM.set(key, state);
  return state;
}

function assertScopedPolicyCompleteness(row: PostgresRow | undefined): void {
  if (row?.has_principal !== true || row?.has_role !== true || row?.has_binding !== true) {
    throw new PersistedStateInvalidError("Persisted native IAM state is incomplete.");
  }
}

function dedupeScopedIAMRead(
  context: NativeIAMReadContext,
  key: string,
  load: () => Promise<PersistedNativeIAMState>,
): Promise<PersistedNativeIAMState> {
  const hit = cachedScopedIAM(context, key);
  if (hit !== undefined) {
    return Promise.resolve(hit);
  }
  const existing = context.scopedIAMInFlight?.get(key);
  if (existing !== undefined) {
    return existing;
  }
  const inFlight = load().finally(() => {
    context.scopedIAMInFlight?.delete(key);
  });
  context.scopedIAMInFlight ??= new Map();
  context.scopedIAMInFlight.set(key, inFlight);
  return inFlight;
}

export async function readNativeIAMIdentityLookupState(
  context: NativeIAMReadContext,
  currentInstallation: () => Promise<Readonly<Installation> | undefined>,
  input: IdentityLookup,
  installationId?: string,
): Promise<PersistedNativeIAMState> {
  if (!context.readOnly) {
    return readNativeIAMState(context, currentInstallation, installationId);
  }
  const installation = await currentInstallation();
  if (installation === undefined) {
    throw new DependencyUnavailableError("The platform Installation has not been initialized.");
  }
  if (installationId !== undefined && installation.id !== installationId) {
    throw new ScopeViolationError("IAM state belongs to another Installation.");
  }
  const cacheKey =
    input.servicePrincipalId !== undefined
      ? `id:${input.servicePrincipalId}`
      : `ext:${input.issuer ?? ""}\u0000${input.subject ?? ""}`;
  return dedupeScopedIAMRead(context, cacheKey, async () => {
    const pending =
      input.servicePrincipalId !== undefined
        ? context.client.query(
            `SELECT
               COALESCE((
                 SELECT jsonb_agg(v ORDER BY id)
                   FROM (
                     SELECT i.id, i.namespace_id, i.agent_id, i.kind, i.issuer, i.subject
                       FROM occ.iam_identities AS i
                      WHERE i.id = $1
                   ) AS v
               ), '[]'::jsonb) AS identities,
               EXISTS (SELECT 1 FROM occ.iam_identities WHERE kind = 'principal') AS has_principal,
               EXISTS (SELECT 1 FROM occ.iam_roles) AS has_role,
               EXISTS (SELECT 1 FROM occ.iam_access_bindings) AS has_binding`,
            [input.servicePrincipalId],
          )
        : context.client.query(
            `SELECT
               COALESCE((
                 SELECT jsonb_agg(v ORDER BY id)
                   FROM (
                     SELECT i.id, i.namespace_id, i.agent_id, i.kind, i.issuer, i.subject
                       FROM occ.iam_identities AS i
                      WHERE i.kind = 'principal' AND i.issuer = $1 AND i.subject = $2
                   ) AS v
               ), '[]'::jsonb) AS identities,
               EXISTS (SELECT 1 FROM occ.iam_identities WHERE kind = 'principal') AS has_principal,
               EXISTS (SELECT 1 FROM occ.iam_roles) AS has_role,
               EXISTS (SELECT 1 FROM occ.iam_access_bindings) AS has_binding`,
            [input.issuer, input.subject],
          );
    const [row] = decodeQueryRows(await pending);
    assertScopedPolicyCompleteness(row);
    const rawIdentities = row?.identities;
    if (!Array.isArray(rawIdentities)) {
      throw new PersistedStateInvalidError("Persisted IAM collections are invalid.");
    }
    const slice = {
      identities: decodeNativeIAMIdentities(decodeRows(rawIdentities)),
      groups: [],
      memberships: [],
      roles: [],
      bindings: [],
      restrictions: [],
    };
    validateIAMState(slice, false);
    return storeScopedIAM(context, cacheKey, freezeSnapshot(slice));
  });
}

export async function readNativeIAMAuthorizationState(
  context: NativeIAMReadContext,
  currentInstallation: () => Promise<Readonly<Installation> | undefined>,
  scope: NativeIAMAuthorizationScope,
  installationId?: string,
): Promise<PersistedNativeIAMState> {
  if (!context.readOnly) {
    return readNativeIAMState(context, currentInstallation, installationId);
  }
  const installation = await currentInstallation();
  if (installation === undefined) {
    throw new DependencyUnavailableError("The platform Installation has not been initialized.");
  }
  if (installationId !== undefined && installation.id !== installationId) {
    throw new ScopeViolationError("IAM state belongs to another Installation.");
  }
  const callerSlice = scope.callerSlice === true;
  const listNamespaceDomain =
    !callerSlice && scope.listDomain === "namespace" && scope.namespaceId !== undefined;
  const listInstallDomain =
    !callerSlice &&
    (scope.listDomain === "installation" ||
      (scope.listDomain === "namespace" && scope.namespaceId === undefined));
  const callerKey = `caller:${scope.principalId}`;
  const cacheKey = callerSlice
    ? callerKey
    : listNamespaceDomain
      ? `list-ns:${scope.principalId}\u0000${scope.action}\u0000${scope.resourceKind}\u0000${scope.namespaceId}`
      : listInstallDomain
        ? `list:${scope.principalId}\u0000${scope.action}\u0000${scope.resourceKind}`
        : `pt:${scope.principalId}\u0000${scope.action}\u0000${scope.resourceKind}\u0000${scope.namespaceId ?? ""}\u0000${scope.resourceId ?? ""}\u0000${scope.parentAgentId ?? ""}`;
  const callerHit = context.scopedIAM?.get(callerKey);
  if (callerHit !== undefined) {
    return callerHit;
  }
  return dedupeScopedIAMRead(context, cacheKey, async () => {
    // Runs only in READ ONLY REPEATABLE READ units as one atomic CTE statement.
    // target_memberships intentionally loads ALL memberships of target_identity (without a
    // namespace prefilter) so malformed cross-Namespace memberships belonging to the caller
    // are still validated and fail closed.
    const bindingFilter =
      callerSlice || listInstallDomain
        ? ""
        : listNamespaceDomain
          ? `
            AND (b.namespace_id IS NULL OR b.namespace_id = $4)`
          : `
            AND (b.namespace_id IS NULL OR ($2::text IS NOT NULL AND b.namespace_id = $2))
            AND (
              b.resource_kind IS NULL
              OR (b.resource_kind = $3 AND b.resource_id = $4)
              OR ($5::text IS NOT NULL AND b.resource_kind = 'agent' AND b.resource_id = $5)
            )`;
    const restrictionFilter = callerSlice
      ? ""
      : listNamespaceDomain
        ? `
            WHERE r.action = $2
              AND r.resource_kind = $3
              AND (r.namespace_id IS NULL OR r.namespace_id = $4)`
        : listInstallDomain
          ? `
            WHERE r.action = $2 AND r.resource_kind = $3`
          : `
            WHERE r.action = $6
              AND r.resource_kind = $3
              AND (r.namespace_id IS NULL OR ($2::text IS NOT NULL AND r.namespace_id = $2))
              AND (r.resource_id IS NULL OR r.resource_id = $4)`;
    const params: readonly unknown[] = callerSlice
      ? [scope.principalId]
      : listNamespaceDomain
        ? [scope.principalId, scope.action, scope.resourceKind, scope.namespaceId]
        : listInstallDomain
          ? [scope.principalId, scope.action, scope.resourceKind]
          : [
              scope.principalId,
              scope.namespaceId ?? null,
              scope.resourceKind,
              scope.resourceId ?? null,
              scope.parentAgentId ?? null,
              scope.action,
            ];
    const pending = context.client.query(
      `WITH target_identity AS (
         SELECT i.id, i.namespace_id, i.agent_id, i.kind, i.issuer, i.subject
           FROM occ.iam_identities AS i
          WHERE i.id = $1
       ),
       target_memberships AS (
         SELECT m.namespace_id, m.group_id, m.principal_id
           FROM occ.iam_group_memberships AS m
           JOIN target_identity AS i ON i.id = m.principal_id
       ),
       target_groups AS (
         SELECT g.id, g.namespace_id, g.name
           FROM occ.iam_groups AS g
          WHERE g.id IN (SELECT m.group_id FROM target_memberships AS m)
       ),
       target_bindings AS (
         SELECT b.id, b.namespace_id, b.identity_subject_id, b.group_subject_id,
                b.role_id, b.resource_kind, b.resource_id
           FROM occ.iam_access_bindings AS b
          WHERE (
            b.identity_subject_id IN (SELECT i.id FROM target_identity AS i)
            OR b.group_subject_id IN (SELECT g.id FROM target_groups AS g)
          )${bindingFilter}
       ),
       target_roles AS (
         SELECT r.id, r.namespace_id, r.name, r.permissions
           FROM occ.iam_roles AS r
          WHERE r.id IN (SELECT b.role_id FROM target_bindings AS b)
       ),
       target_restrictions AS (
         SELECT r.id, r.namespace_id, r.action, r.resource_kind, r.resource_id, r.effect
           FROM occ.iam_restrictions AS r${restrictionFilter}
       )
       SELECT
         COALESCE((SELECT jsonb_agg(v ORDER BY id) FROM target_identity AS v), '[]'::jsonb) AS identities,
         COALESCE((SELECT jsonb_agg(v ORDER BY id) FROM target_roles AS v), '[]'::jsonb) AS roles,
         COALESCE((SELECT jsonb_agg(v ORDER BY id) FROM target_groups AS v), '[]'::jsonb) AS groups,
         COALESCE((SELECT jsonb_agg(v ORDER BY group_id, principal_id) FROM target_memberships AS v), '[]'::jsonb) AS memberships,
         COALESCE((SELECT jsonb_agg(v ORDER BY id) FROM target_bindings AS v), '[]'::jsonb) AS bindings,
         COALESCE((SELECT jsonb_agg(v ORDER BY id) FROM target_restrictions AS v), '[]'::jsonb) AS restrictions,
         EXISTS (SELECT 1 FROM occ.iam_identities WHERE kind = 'principal') AS has_principal,
         EXISTS (SELECT 1 FROM occ.iam_roles) AS has_role,
         EXISTS (SELECT 1 FROM occ.iam_access_bindings) AS has_binding`,
      params,
    );
    const [snapshot] = decodeQueryRows(await pending);
    assertScopedPolicyCompleteness(snapshot);
    const policy = decodeNativeIAMSnapshot(snapshot, false);
    return storeScopedIAM(context, cacheKey, policy);
  });
}

export async function readNativeIAMState(
  context: NativeIAMReadContext,
  currentInstallation: () => Promise<Readonly<Installation> | undefined>,
  installationId?: string,
): Promise<PersistedNativeIAMState> {
  const installation = await currentInstallation();
  if (installation === undefined) {
    throw new DependencyUnavailableError("The platform Installation has not been initialized.");
  }
  if (installationId !== undefined && installation.id !== installationId) {
    throw new ScopeViolationError("IAM state belongs to another Installation.");
  }

  // Read the policy once per unit of work, not once per decision. A READ ONLY REPEATABLE
  // READ unit sees one snapshot and writes nothing, so its policy cannot change. Any other
  // unit reuses the policy only while no statement has been issued since it was read, so
  // its own IAM writes (and anything else it does) are always seen. A commit by another
  // unit, even one nested in this unit's callback, is not a statement here: back-to-back
  // decisions do not see it, as if it had committed just after them. Nothing outlives the
  // unit: a new unit always reads again.
  const cached = context.nativeIAM;
  if (cached !== undefined && (context.readOnly || cached.statement === context.statements)) {
    return cached.state;
  }
  if (context.readOnly && context.nativeIAMInFlight !== undefined) {
    return context.nativeIAMInFlight;
  }

  const loadFull = async (): Promise<PersistedNativeIAMState> => {
    // One statement gives the borrowed READ COMMITTED unit one policy snapshot.
    const pending = context.client.query(`SELECT
        COALESCE((SELECT jsonb_agg(v ORDER BY id) FROM
          (SELECT id, namespace_id, agent_id, kind, issuer, subject FROM occ.iam_identities) v),
          '[]'::jsonb) AS identities,
        COALESCE((SELECT jsonb_agg(v ORDER BY id) FROM
          (SELECT id, namespace_id, name, permissions FROM occ.iam_roles) v),
          '[]'::jsonb) AS roles,
        COALESCE((SELECT jsonb_agg(v ORDER BY id) FROM
          (SELECT id, namespace_id, name FROM occ.iam_groups) v),
          '[]'::jsonb) AS groups,
        COALESCE((SELECT jsonb_agg(v ORDER BY group_id, principal_id) FROM
          (SELECT namespace_id, group_id, principal_id FROM occ.iam_group_memberships) v),
          '[]'::jsonb) AS memberships,
        COALESCE((SELECT jsonb_agg(v ORDER BY id) FROM
          (SELECT id, namespace_id, identity_subject_id, group_subject_id, role_id,
            resource_kind, resource_id FROM occ.iam_access_bindings) v),
          '[]'::jsonb) AS bindings,
        COALESCE((SELECT jsonb_agg(v ORDER BY id) FROM
          (SELECT id, namespace_id, action, resource_kind, resource_id, effect
            FROM occ.iam_restrictions) v), '[]'::jsonb) AS restrictions`);
    // The query counted itself when it was issued; a later statement makes this policy stale.
    const statement = context.statements;
    const [snapshot] = decodeQueryRows(await pending);
    const policy = decodeNativeIAMSnapshot(snapshot, true);
    context.nativeIAM = { state: policy, statement };
    return policy;
  };

  if (!context.readOnly) {
    return loadFull();
  }
  const inFlight = loadFull().finally(() => {
    if (context.nativeIAMInFlight === inFlight) {
      context.nativeIAMInFlight = undefined;
    }
  });
  context.nativeIAMInFlight = inFlight;
  return inFlight;
}

export async function insertNativeIAMPrincipal(
  client: PostgresQueryClient,
  currentInstallation: () => Promise<Readonly<Installation> | undefined>,
  seed: PersistedNativeIAMPrincipalSeed,
): Promise<string> {
  const installation = await currentInstallation();
  if (installation === undefined) {
    throw new ScopeViolationError("IAM state requires an initialized Installation.");
  }
  if (seed.roles.length > 0) {
    throw new ScopeViolationError("Account provisioning must bind an existing IAM Role.");
  }
  for (const binding of seed.bindings) {
    if (
      binding.subjectKind !== "identity" ||
      binding.subjectId !== seed.principal.id ||
      (binding.resourceKind !== undefined &&
        (binding.resourceKind !== "installation" ||
          binding.resourceId !== installation.id ||
          binding.namespaceId !== undefined)) ||
      (binding.resourceKind === undefined && binding.resourceId !== undefined)
    ) {
      throw new ScopeViolationError(
        "Account provisioning requires a supported initial Role binding.",
      );
    }
  }
  await client.query(
    `INSERT INTO occ.iam_identities (id, namespace_id, agent_id, kind, issuer, subject)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      seed.principal.id,
      null,
      null,
      seed.principal.kind,
      seed.principal.issuer,
      seed.principal.subject,
    ],
  );
  for (const binding of seed.bindings) {
    await client.query(
      `INSERT INTO occ.iam_access_bindings
       (id, namespace_id, identity_subject_id, group_subject_id, role_id,
        resource_kind, resource_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        binding.id,
        binding.namespaceId ?? null,
        binding.subjectId,
        null,
        binding.roleId,
        binding.resourceKind,
        binding.resourceId,
      ],
    );
  }
  await addLocalGroupMemberships(client, seed.principal.id, seed.groupIds ?? []);
  return installation.id;
}

/** Directory-linked Groups only accept membership changes from SCIM. */
export async function addLocalGroupMemberships(
  client: PostgresQueryClient,
  principalId: string,
  groupIds: readonly string[],
): Promise<readonly string[]> {
  if (groupIds.length === 0) {
    return [];
  }
  await client.query("SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))", [
    IAM_CONFIGURATION_LOCK_KEY,
  ]);
  const result = await client.query(
    `WITH requested AS (SELECT DISTINCT unnest($1::text[]) AS id),
       targets AS (
         SELECT g.id FROM requested r JOIN occ.iam_groups g USING (id) WHERE g.namespace_id IS NULL
       ), added AS (
         INSERT INTO occ.iam_group_memberships(namespace_id,group_id,principal_id)
         SELECT NULL,t.id,$2 FROM targets t
         WHERE NOT EXISTS (SELECT FROM occ.scim_groups g WHERE g.iam_group_id=t.id)
         ORDER BY t.id ON CONFLICT (group_id,principal_id) DO NOTHING RETURNING group_id
       )
       SELECT (SELECT id FROM requested EXCEPT SELECT id FROM targets LIMIT 1) AS missing,
              ARRAY(SELECT group_id FROM added ORDER BY group_id) AS added`,
    [groupIds, principalId],
  );
  const { missing, added } = result.rows[0] as { missing: string | null; added: string[] };
  if (missing !== null) {
    throw new ScopeViolationError(`The configured IAM Group ${missing} does not exist.`);
  }
  return added;
}

export function validateIAMState(state: PersistedNativeIAMState, requireComplete: boolean): void {
  const identities = new Map<string, Identity>();
  const groups = new Map<string, Group>();
  const roles = new Map<string, Role>();
  const membershipKeys = new Set<string>();
  const bindingIds = new Set<string>();
  const restrictionIds = new Set<string>();
  for (const identity of state.identities) {
    if (identities.has(identity.id)) {
      throw new PersistedStateInvalidError("Persisted IAM identities are invalid or ambiguous.");
    }
    identities.set(identity.id, identity);
  }
  for (const group of state.groups) {
    if (groups.has(group.id)) {
      throw new PersistedStateInvalidError("Persisted IAM groups are invalid or ambiguous.");
    }
    groups.set(group.id, group);
  }
  for (const membership of state.memberships) {
    const group = groups.get(membership.groupId);
    const principal = identities.get(membership.principalId);
    const key = `${membership.groupId}\u0000${membership.principalId}`;
    if (
      group === undefined ||
      principal?.kind !== "principal" ||
      group.namespaceId !== membership.namespaceId ||
      membershipKeys.has(key)
    ) {
      throw new PersistedStateInvalidError("Persisted IAM group memberships violate scope.");
    }
    membershipKeys.add(key);
  }
  for (const role of state.roles) {
    if (roles.has(role.id)) {
      throw new PersistedStateInvalidError("Persisted IAM roles are invalid or ambiguous.");
    }
    permissions(role.permissions);
    roles.set(role.id, role);
  }
  for (const binding of state.bindings) {
    const identity =
      binding.subjectKind === "identity" ? identities.get(binding.subjectId) : undefined;
    const group = binding.subjectKind === "group" ? groups.get(binding.subjectId) : undefined;
    const role = roles.get(binding.roleId);
    if (
      bindingIds.has(binding.id) ||
      (binding.subjectKind === "identity" && identity === undefined) ||
      (binding.subjectKind === "group" && group === undefined) ||
      (binding.subjectKind !== "identity" && binding.subjectKind !== "group") ||
      role === undefined ||
      (identity?.namespaceId !== undefined && identity.namespaceId !== binding.namespaceId) ||
      // An Installation Group, such as a configured one, can be bound in one Namespace.
      (group?.namespaceId !== undefined && group.namespaceId !== binding.namespaceId) ||
      (role.namespaceId !== undefined && role.namespaceId !== binding.namespaceId) ||
      (binding.resourceKind === undefined) !== (binding.resourceId === undefined) ||
      (binding.resourceKind !== undefined && !RESOURCE_KINDS.has(binding.resourceKind)) ||
      (binding.namespaceId !== undefined && binding.resourceKind === "installation") ||
      (binding.namespaceId !== undefined &&
        binding.resourceKind === "namespace" &&
        binding.resourceId !== undefined &&
        binding.resourceId !== binding.namespaceId)
    ) {
      throw new PersistedStateInvalidError("Persisted IAM access bindings violate exact scope.");
    }
    bindingIds.add(binding.id);
  }
  for (const restriction of state.restrictions) {
    if (
      restrictionIds.has(restriction.id) ||
      restriction.effect !== "deny" ||
      !PERMISSION_ACTIONS.has(restriction.action) ||
      !RESOURCE_KINDS.has(restriction.resourceKind) ||
      (restriction.namespaceId !== undefined &&
        restriction.resourceKind === "namespace" &&
        restriction.resourceId !== undefined &&
        restriction.resourceId !== restriction.namespaceId) ||
      (restriction.namespaceId !== undefined && restriction.resourceKind === "installation")
    ) {
      throw new PersistedStateInvalidError("Persisted IAM restrictions violate exact scope.");
    }
    restrictionIds.add(restriction.id);
  }
  if (
    requireComplete &&
    (!state.identities.some((identity) => identity.kind === "principal") ||
      state.roles.length === 0 ||
      state.bindings.length === 0)
  ) {
    throw new PersistedStateInvalidError("Persisted native IAM state is incomplete.");
  }
}

export async function insertIAMState(
  client: PostgresQueryClient,
  state: PersistedNativeIAMState,
): Promise<void> {
  validateIAMState(state, true);
  for (const identity of state.identities) {
    await client.query(
      `INSERT INTO occ.iam_identities (id, namespace_id, agent_id, kind, issuer, subject)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        identity.id,
        identity.namespaceId ?? null,
        identity.kind === "service_principal" ? (identity.agentId ?? null) : null,
        identity.kind,
        identity.kind === "principal" ? identity.issuer : null,
        identity.kind === "principal" ? identity.subject : null,
      ],
    );
  }
  for (const role of state.roles) {
    await client.query(
      "INSERT INTO occ.iam_roles (id, namespace_id, name, permissions) VALUES ($1, $2, $3, $4::jsonb)",
      [role.id, role.namespaceId ?? null, role.name ?? null, JSON.stringify(role.permissions)],
    );
  }
  for (const group of state.groups) {
    await client.query("INSERT INTO occ.iam_groups (id, namespace_id, name) VALUES ($1, $2, $3)", [
      group.id,
      group.namespaceId ?? null,
      group.name,
    ]);
  }
  for (const membership of state.memberships) {
    await client.query(
      `INSERT INTO occ.iam_group_memberships (namespace_id, group_id, principal_id)
       VALUES ($1, $2, $3)`,
      [membership.namespaceId ?? null, membership.groupId, membership.principalId],
    );
  }
  for (const binding of state.bindings) {
    await client.query(
      `INSERT INTO occ.iam_access_bindings
       (id, namespace_id, identity_subject_id, group_subject_id, role_id,
        resource_kind, resource_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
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
  }
  for (const restriction of state.restrictions) {
    await client.query(
      `INSERT INTO occ.iam_restrictions
       (id, namespace_id, action, resource_kind, resource_id, effect)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        restriction.id,
        restriction.namespaceId ?? null,
        restriction.action,
        restriction.resourceKind,
        restriction.resourceId ?? null,
        restriction.effect,
      ],
    );
  }
}
