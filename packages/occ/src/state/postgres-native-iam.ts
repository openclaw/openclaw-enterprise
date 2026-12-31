import { isKnownPermissionAction } from "@openclaw-enterprise/contracts";
import type {
  AccessBinding,
  Group,
  GroupMembership,
  Identity,
  Installation,
  Principal,
  Restriction,
  Role,
} from "@openclaw-enterprise/contracts";
import { freezeSnapshot } from "@openclaw-enterprise/utils";
import {
  DependencyUnavailableError,
  PersistedStateInvalidError,
  ScopeViolationError,
} from "../errors.ts";
import { isConfiguredScimGroup, scimGroupPrefix } from "../iam-policy-operations.ts";
import {
  IAM_CONFIGURATION_LOCK_KEY,
  permissions,
  RESOURCE_KINDS,
  restrictionFromRow,
} from "./postgres-iam-policy.ts";
import {
  boolean,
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
}

export class NativeIAMReader {
  private scimGroupsPresent = false;

  private async hasScimGroups(client: PostgresQueryClient): Promise<boolean> {
    if (this.scimGroupsPresent) {
      return true;
    }

    // Bootstrap also runs against pre-SCIM schemas. Don't cache absence across an upgrade.
    const [row] = decodeQueryRows(
      await client.query("SELECT pg_catalog.to_regclass('occ.scim_groups') IS NOT NULL AS present"),
    );
    if (!row) {
      throw new DependencyUnavailableError(
        "Cannot determine whether the SCIM Groups table exists.",
      );
    }
    const present = boolean(row, "present");
    if (present) {
      this.scimGroupsPresent = true;
    }
    return present;
  }

  async scimLinkedGroupIds(client: PostgresQueryClient, ids: readonly string[]) {
    if (ids.length === 0 || !(await this.hasScimGroups(client))) {
      return [];
    }
    const links = await client.query(
      "SELECT iam_group_id FROM occ.scim_groups WHERE iam_group_id = ANY($1::text[])",
      [ids],
    );
    return decodeQueryRows(links).map((row) => text(row, "iam_group_id"));
  }

  async read(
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

    return readPolicySnapshot(context, await this.hasScimGroups(context.client));
  }
}

async function readPolicySnapshot(
  context: NativeIAMReadContext,
  hasScimGroups: boolean,
): Promise<PersistedNativeIAMState> {
  const linked = hasScimGroups
    ? "EXISTS (SELECT FROM occ.scim_groups WHERE iam_group_id=g.id)"
    : "false";
  // One statement gives the borrowed READ COMMITTED unit one policy snapshot.
  const pending = context.client.query(`SELECT
      COALESCE((SELECT jsonb_agg(v ORDER BY id) FROM
        (SELECT id, namespace_id, agent_id, kind, issuer, subject FROM occ.iam_identities) v),
        '[]'::jsonb) AS identities,
      COALESCE((SELECT jsonb_agg(v ORDER BY id) FROM
        (SELECT id, namespace_id, name, permissions FROM occ.iam_roles) v),
        '[]'::jsonb) AS roles,
      COALESCE((SELECT jsonb_agg(v ORDER BY id) FROM
        (SELECT id, namespace_id, name,
           ${linked} AS directory_linked
         FROM occ.iam_groups g) v),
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
  const collection = (key: keyof PersistedNativeIAMState): PostgresRow[] => {
    const value = snapshot?.[key];
    if (!Array.isArray(value)) {
      throw new PersistedStateInvalidError("Persisted IAM collections are invalid.");
    }
    return decodeRows(value);
  };
  const identityRows = collection("identities");
  const roleRows = collection("roles");
  const groupRows = collection("groups");
  const membershipRows = collection("memberships");
  const bindingRows = collection("bindings");
  const restrictionRows = collection("restrictions");

  const identities = identityRows.map((row): Identity => {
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

  const roles = roleRows.map((row): Role => {
    const namespaceId = optionalText(row, "namespace_id");
    const name = optionalText(row, "name");
    return {
      id: text(row, "id"),
      ...(namespaceId === undefined ? {} : { namespaceId }),
      ...(name === undefined ? {} : { name }),
      permissions: permissions(row.permissions),
    };
  });

  const retired = new Set<string>();
  const groups = groupRows.map((row): Group => {
    const namespaceId = optionalText(row, "namespace_id");
    const id = text(row, "id");
    if (isConfiguredScimGroup(id) && !boolean(row, "directory_linked")) {
      retired.add(id);
    }
    return {
      id,
      ...(namespaceId === undefined ? {} : { namespaceId }),
      name: text(row, "name"),
    };
  });

  const memberships = membershipRows.map((row): GroupMembership => {
    const namespaceId = optionalText(row, "namespace_id");
    return {
      ...(namespaceId === undefined ? {} : { namespaceId }),
      groupId: text(row, "group_id"),
      principalId: text(row, "principal_id"),
    };
  });

  const bindings = bindingRows.map((row): AccessBinding => {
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

  const restrictions = restrictionRows.map(restrictionFromRow);

  const state = { identities, groups, memberships, roles, bindings, restrictions };
  validateIAMState(state, true);
  // Older builds could enroll a local member after SCIM deleted the Group.
  // Validate the stored membership above, then exclude it from authorization.
  if (retired.size > 0) {
    state.memberships = memberships.filter(({ groupId }) => !retired.has(groupId));
  }
  // Everything above was built from this query's rows and is shared with nobody, so freezing
  // it in place makes the whole policy immutable without a copy (permissions and restrictions
  // come back already frozen all the way down). An immutable snapshot also lets the IAM
  // Driver validate and index it once per unit.
  const policy = freezeSnapshot(state);
  context.nativeIAM = { state: policy, statement };
  return policy;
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

/** Deletion can return an adopted Group to local control. An allowlisted Group ID stays reserved. */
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
         WHERE NOT starts_with(t.id,$3)
           AND NOT EXISTS (SELECT FROM occ.scim_groups g WHERE g.iam_group_id=t.id)
         ORDER BY t.id ON CONFLICT (group_id,principal_id) DO NOTHING RETURNING group_id
       )
       SELECT (SELECT id FROM requested EXCEPT SELECT id FROM targets LIMIT 1) AS missing,
              ARRAY(SELECT group_id FROM added ORDER BY group_id) AS added`,
    [groupIds, principalId, scimGroupPrefix],
  );
  const { missing, added } = result.rows[0] as { missing: string | null; added: string[] };
  if (missing !== null) {
    throw new ScopeViolationError(`The configured IAM Group ${missing} does not exist.`);
  }
  return added;
}

/** Removes memberships from Groups that SCIM does not link. */
export async function removeLocalGroupMemberships(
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
    `WITH removed AS (
       DELETE FROM occ.iam_group_memberships m
       WHERE m.principal_id = $2 AND m.group_id = ANY($1::text[])
         AND NOT EXISTS (SELECT FROM occ.scim_groups s WHERE s.iam_group_id = m.group_id)
       RETURNING m.group_id
     )
     SELECT ARRAY(SELECT group_id FROM removed ORDER BY group_id) AS removed`,
    [groupIds, principalId],
  );
  return (result.rows[0] as { removed: string[] }).removed;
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
      !isKnownPermissionAction(restriction.action, restriction.resourceKind) ||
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
