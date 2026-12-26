import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { evaluateAuthorization } from "@openclaw-enterprise/iam";
import {
  configuredScimGroupId,
  isConfiguredScimGroup,
  type ResolveScimGroups,
} from "../iam-policy-operations.ts";
import { capLocalTimeoutsMs } from "./postgres-audit-client.ts";
import type { PostgresPlatformState } from "./postgres-state.ts";
import type { AuthorizedScimContext } from "./scim-configuration.ts";
import { ScimError } from "./scim-users.ts";

export interface ScimGroupPin {
  readonly externalId: string;
  readonly allowRemovalsWithoutExternalId: boolean;
}

/** Exact directory name mapped to an ID policy, or null for name-only approval. */
export type ScimGroupAllowlist = ReadonlyMap<string, ScimGroupPin | null>;

export interface ScimGroupProfile {
  [attribute: string]: unknown;
  schemas: string[];
  displayName: string;
}

export interface ScimGroupInput {
  externalId?: string;
  profile: ScimGroupProfile;
  members: string[];
  /** Check intermediate additions even when a later PATCH operation removes them. */
  addedMembers?: readonly string[];
}

interface GroupClaim {
  suppliedExternalId: string | undefined;
  removalWithoutId: boolean;
}

type GroupMutation =
  | { update(current: ScimGroupRecord): GroupClaim & { next: ScimGroupInput } }
  | { delete(): GroupClaim };

export interface ScimGroupMember {
  value: string;
}

export interface ScimGroupRecord {
  id: string;
  externalId: string | null;
  profile: ScimGroupProfile;
  members: ScimGroupMember[];
  created: Date;
  modified: Date;
}

export interface ScimGroupFilter {
  attribute: "id" | "externalId" | "displayName" | "member";
  value: string;
}

export interface ScimUserGroupReference {
  value: string;
}

export const scimGroupMemberLimit = 5000;

const scope = "g.installation_id=$1 AND g.source_id=$2 AND g.provider_id=$3 AND NOT g.deleted";

// A rename waits for the Installation IAM lock after reading the Group. Allow
// grant resolutions that already hold that lock to finish their KEY SHARE reads.
const mutationLocks = {
  update: "FOR NO KEY UPDATE OF g",
  delete: "FOR UPDATE OF g",
};

function projection(includeMembers: boolean): string {
  const members = includeMembers
    ? `coalesce((SELECT json_agg(json_build_object('value',m.user_id) ORDER BY m.user_id)
       FROM occ.scim_group_memberships m
       WHERE m.group_id=g.group_id),'[]'::json)`
    : "'[]'::json";
  return `g.group_id AS id,g.external_id AS "externalId",g.profile,
    ${members} AS members,g.created_at AS created,g.updated_at AS modified`;
}

type BindScimGroup = (unit: AuthorizedScimContext["unit"], groupId: string) => Promise<void>;

function allows(allowlist: ScimGroupAllowlist, name: string, externalId: string | null): boolean {
  const required = allowlist.get(name);
  return required === null || required?.externalId === externalId;
}

function onlyRemovesMembers(current: ScimGroupRecord, next: ScimGroupInput): boolean {
  // The parser uses null-prototype objects for extension attributes. Compare their values.
  if (
    (next.externalId !== undefined && next.externalId !== current.externalId) ||
    !isDeepStrictEqual(current.profile, next.profile, { skipPrototype: true })
  ) {
    return false;
  }
  const existing = new Set(current.members.map(({ value }) => value));
  return (
    next.members.every((id) => existing.has(id)) &&
    (next.addedMembers ?? []).every((id) => existing.has(id))
  );
}

/** PostgreSQL mirrors directory membership writes to the linked native IAM Group. */
export class PostgresScimGroups {
  private readonly state: PostgresPlatformState;
  private readonly allowlist: ScimGroupAllowlist | undefined;

  private readonly bindGroup: BindScimGroup | undefined;

  constructor(
    state: PostgresPlatformState,
    allowlist?: ScimGroupAllowlist,
    bindGroup?: BindScimGroup,
  ) {
    this.state = state;
    this.allowlist = allowlist;
    this.bindGroup = bindGroup;
  }

  get displayNameCaseExact(): boolean {
    return this.allowlist !== undefined;
  }

  isPinned(name: string): boolean {
    return this.allowlist?.get(name) != null;
  }

  /** Check new grants against the current directory and pin, even after a rename. */
  static resolveBindings(
    state: PostgresPlatformState,
    installationId: string,
    sourceId: string,
    providerId: string,
    allowlist: ScimGroupAllowlist,
  ): ResolveScimGroups {
    return async (unit, ids) => {
      // Keep the unique iam_group_id link until the grant commits. A concurrent
      // deletion must either wait for the grant or finish first and be excluded.
      const result = await state.queryInTransaction(
        unit,
        `SELECT g.iam_group_id AS id,g.profile->>'displayName' AS name,g.external_id
         FROM occ.scim_groups g WHERE ${scope} AND g.iam_group_id=ANY($4::text[])
         ORDER BY g.group_id FOR KEY SHARE OF g`,
        [installationId, sourceId, providerId, [...ids]],
      );
      const rows = result.rows as { id: string; name: string; external_id: string | null }[];
      return rows
        .filter((row) => allows(allowlist, row.name, row.external_id))
        .map(({ id, name }) => ({ id, name }));
    };
  }

  private key(context: AuthorizedScimContext): string[] {
    return [context.installationId, context.sourceId, context.providerId];
  }

  private query(context: AuthorizedScimContext, sql: string, args: unknown[] = []) {
    return this.state.queryInTransaction(context.unit, sql, args);
  }

  private async holdMutation(context: AuthorizedScimContext): Promise<void> {
    await capLocalTimeoutsMs(
      (statement, parameters) => this.query(context, statement, [...(parameters ?? [])]),
      [["lock_timeout", 5000]],
    );
    await this.query(context, "SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      JSON.stringify(["scim-membership", context.installationId, context.sourceId]),
    ]);
  }

  private async audit(
    context: AuthorizedScimContext,
    groupId: string,
    action: "create" | "update" | "delete",
    membersAdded: number,
    membersRemoved: number,
    externalIdOmitted = false,
  ): Promise<void> {
    await this.state.appendAuditReceipt(context.unit, {
      id: "aud_" + randomUUID(),
      installationId: context.installationId,
      occurredAt: new Date().toISOString(),
      kind: "mutation",
      actorId: "scim:" + context.sourceId,
      action: "authentication.scim.group." + action,
      resource: { kind: "installation", id: context.installationId },
      outcome: "success",
      details: {
        groupId,
        membersAdded,
        membersRemoved,
        ...(externalIdOmitted ? { externalIdOmitted } : {}),
      },
    });
  }

  async list(
    context: AuthorizedScimContext,
    start: number,
    count: number,
    filter: readonly ScimGroupFilter[] = [],
    includeMembers = true,
  ): Promise<{ total: number; records: ScimGroupRecord[] }> {
    if (
      !Number.isSafeInteger(start) ||
      start < 1 ||
      !Number.isSafeInteger(count) ||
      count < 0 ||
      count > 200
    ) {
      throw new ScimError(400, "Invalid Group pagination.", "invalidValue");
    }
    if (filter.length > 8) {
      throw new ScimError(400, "Invalid Group filter.", "invalidFilter");
    }
    const args: unknown[] = this.key(context);
    let condition = scope;
    for (const term of filter) {
      // Directories can use a name lookup to select the ID for a members-only PATCH.
      const exactName = this.displayNameCaseExact && term.attribute === "displayName";
      const parameter = "$" + args.push(exactName ? term.value.trim() : term.value);
      const expressions = {
        id: "g.group_id=" + parameter,
        externalId: "g.external_id=" + parameter,
        displayName: exactName
          ? `(g.profile->>'displayName') COLLATE "C"=` + parameter
          : "lower(g.profile->>'displayName')=lower(" + parameter + ")",
        member:
          "EXISTS (SELECT FROM occ.scim_group_memberships m WHERE m.group_id=g.group_id AND m.user_id=" +
          parameter +
          ")",
      };
      condition += " AND " + expressions[term.attribute];
    }
    const result = await this.query(
      context,
      `WITH matches AS MATERIALIZED (
         SELECT g.group_id FROM occ.scim_groups g WHERE ${condition}
       ), selected AS (
         SELECT group_id FROM matches ORDER BY group_id OFFSET $${args.length + 1} LIMIT $${args.length + 2}
       )
       SELECT (SELECT count(*)::int FROM matches) AS total,
         coalesce((SELECT json_agg(record ORDER BY record.id) FROM (
           SELECT ${projection(includeMembers)} FROM occ.scim_groups g
           JOIN selected s USING(group_id)
         ) record),'[]'::json) AS records`,
      [...args, start - 1, count],
    );
    return result.rows[0] as { total: number; records: ScimGroupRecord[] };
  }

  async get(
    context: AuthorizedScimContext,
    id: string,
    includeMembers = true,
    operation?: keyof typeof mutationLocks,
  ): Promise<ScimGroupRecord> {
    const lock = operation === undefined ? "" : mutationLocks[operation];
    const result = await this.query(
      context,
      `SELECT ${projection(includeMembers)} FROM occ.scim_groups g
       WHERE ${scope} AND g.group_id=$4 ${lock}`,
      [...this.key(context), id],
    );
    if (result.rows[0] === undefined) {
      throw new ScimError(404, "Group not found.");
    }
    return result.rows[0] as unknown as ScimGroupRecord;
  }

  private async removeMembersExcept(
    context: AuthorizedScimContext,
    groupId: string,
    members: readonly string[],
  ): Promise<number> {
    const removed = await this.query(
      context,
      "DELETE FROM occ.scim_group_memberships WHERE group_id=$1 AND NOT (user_id=ANY($2::text[]))",
      [groupId, members],
    );
    return removed.rowCount ?? 0;
  }

  private async replaceMembers(
    context: AuthorizedScimContext,
    groupId: string,
    input: ScimGroupInput,
    previous: readonly ScimGroupMember[],
  ): Promise<{ added: number; removed: number }> {
    const members = [...new Set(input.members)].sort();
    if (members.length > scimGroupMemberLimit) {
      throw new ScimError(400, "A Group has too many members.", "invalidValue");
    }
    const checked = [...new Set([...members, ...(input.addedMembers ?? [])])];
    if (checked.length > 0) {
      const users = await this.query(
        context,
        `SELECT resource_id FROM occ.scim_users
         WHERE installation_id=$1 AND source_id=$2 AND provider_id=$3
           AND NOT deleted AND resource_id=ANY($4::text[])
         ORDER BY resource_id FOR UPDATE`,
        [...this.key(context), checked],
      );
      if (users.rows.length !== checked.length) {
        throw new ScimError(
          400,
          "A member does not identify a current User from this directory.",
          "invalidValue",
        );
      }
    }
    const removed = await this.removeMembersExcept(context, groupId, members);
    const existing = new Set(previous.map((member) => member.value));
    const additions = members.filter((id) => !existing.has(id));
    if (!additions.length) {
      return { added: 0, removed };
    }
    // A foreign-key check planned against a small directory can scan the
    // provider's Users for each new member after a bulk import.
    await this.query(context, "DISCARD PLANS");
    const added = await this.query(
      context,
      `INSERT INTO occ.scim_group_memberships(installation_id,source_id,provider_id,group_id,user_id)
       SELECT $1,$2,$3,$4,member FROM unnest($5::text[]) member
       ON CONFLICT (group_id,user_id) DO NOTHING`,
      [...this.key(context), groupId, additions],
    );
    return { added: added.rowCount ?? 0, removed };
  }

  private async linkedGroup(context: AuthorizedScimContext, id: string) {
    const result = await this.query(
      context,
      "SELECT iam_group_id FROM occ.scim_groups WHERE group_id=$1",
      [id],
    );
    return (result.rows[0] as { iam_group_id: string | null }).iam_group_id;
  }

  // A rename changes the visible IAM name, but the initial name still selects
  // this Group in role bindings. Only the original owner can rename back.
  private async checkReservedName(context: AuthorizedScimContext, name: string, groupId?: string) {
    const result = await this.query(
      context,
      `SELECT 1 FROM occ.iam_groups g WHERE g.id=$1 AND NOT EXISTS
        (SELECT FROM occ.scim_groups s WHERE s.group_id=$2 AND s.iam_group_id=g.id)`,
      [configuredScimGroupId(name), groupId ?? null],
    );
    if (result.rowCount) {
      throw new ScimError(409, "This name is reserved by another directory Group.", "uniqueness");
    }
  }

  private async denyGroup(
    context: AuthorizedScimContext,
    action: "create" | "update" | "delete",
    groupId?: string,
    detail = "The SCIM allowlist blocks this change. Ask your OCE administrator to check the Group name and externalId.",
  ): Promise<never> {
    // The write transaction rolls back. Deliver the denial independently of its receipt.
    await this.state.auditSink.append({
      id: "aud_" + randomUUID(),
      installationId: context.installationId,
      occurredAt: new Date().toISOString(),
      kind: "authorization_denial",
      actorId: "scim:" + context.sourceId,
      action: "authentication.scim.group." + action,
      resource: { kind: "installation", id: context.installationId },
      outcome: "denied",
      reasonCode: "SCIM_GROUP_NOT_ALLOWED",
      ...(groupId === undefined ? {} : { details: { groupId } }),
    });
    throw new ScimError(403, detail);
  }

  async create(context: AuthorizedScimContext, input: ScimGroupInput): Promise<ScimGroupRecord> {
    if (
      this.allowlist &&
      !allows(this.allowlist, input.profile.displayName, input.externalId ?? null)
    ) {
      return this.denyGroup(context, "create");
    }
    await this.holdMutation(context);
    // Default enrollment and configured policy replacement must see either side of takeover.
    await context.unit.installations.holdIAMConfiguration("exclusive");
    // Reserve a fresh target in this transaction. An exact collision fails the IAM
    // unique constraint. A case or whitespace variant makes link_scim_group reject
    // the ambiguous match. Neither path can adopt a local or previously detached Group.
    const reserved = this.allowlist ? configuredScimGroupId(input.profile.displayName) : undefined;
    if (reserved) {
      await this.query(context, "INSERT INTO occ.iam_groups(id,name) VALUES ($1,$2)", [
        reserved,
        input.profile.displayName,
      ]);
    } else {
      await this.checkReservedName(context, input.profile.displayName);
    }
    const recovery = await this.query(
      context,
      `SELECT m.group_id, r.principal_id FROM occ.human_authentication_recovery r
       JOIN occ.iam_group_memberships m ON m.principal_id=r.principal_id
       WHERE r.installation_id=$1 AND m.namespace_id IS NULL`,
      [context.installationId],
    );
    const id = randomUUID();
    await this.query(
      context,
      `INSERT INTO occ.scim_groups(installation_id,source_id,provider_id,group_id,external_id,profile)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb)`,
      [...this.key(context), id, input.externalId ?? null, JSON.stringify(input.profile)],
    );
    const linked = await this.linkedGroup(context, id);
    if (reserved && linked !== reserved) {
      return this.denyGroup(context, "create");
    }
    // Omitting the list later must not expose retained members and grants to a new owner.
    if (!reserved && linked && isConfiguredScimGroup(linked)) {
      throw new ScimError(
        409,
        "This Group name is reserved by a previous directory Group.",
        "uniqueness",
      );
    }
    const changed = await this.replaceMembers(context, id, input, []);
    if (reserved) {
      await this.bindGroup?.(context.unit, reserved);
    }
    const memberships = recovery.rows as { group_id: string; principal_id: string }[];
    const removed = memberships.find((row) => row.group_id === linked);
    if (removed) {
      await this.protectRecovery(context, removed.principal_id, removed.group_id);
    }
    await this.audit(context, id, "create", changed.added, changed.removed);
    return this.get(context, id);
  }

  private async protectRecovery(
    { unit, installationId }: AuthorizedScimContext,
    principalId: string,
    groupId: string,
  ) {
    // First sync can withdraw the recovery administrator's last grant. Compare
    // the two policies under lock so an unrelated recovery outage cannot veto sync.
    await this.state.holdNativeIAMPolicyForRead(unit, installationId);
    const policy = await this.state.loadNativeIAMStateInTransaction(unit, installationId);
    const request = {
      principalId,
      action: "administer",
      resource: { kind: "installation", id: installationId },
    } as const;
    if (
      !evaluateAuthorization(request, policy).allowed &&
      evaluateAuthorization(request, {
        ...policy,
        memberships: [...policy.memberships, { principalId, groupId }],
      }).allowed
    ) {
      throw new ScimError(409, "Group provisioning would remove recovery administrator access.");
    }
  }

  async change(
    context: AuthorizedScimContext,
    id: string,
    mutation: GroupMutation,
  ): Promise<ScimGroupRecord | null> {
    await this.holdMutation(context);
    const deleting = "delete" in mutation;
    const current = await this.get(context, id, true, deleting ? "delete" : "update");
    const { next, suppliedExternalId, removalWithoutId } = deleting
      ? { ...mutation.delete(), next: null }
      : mutation.update(current);
    if (
      this.allowlist &&
      (!allows(this.allowlist, current.profile.displayName, current.externalId) ||
        (await this.linkedGroup(context, id)) === null)
    ) {
      return this.denyGroup(context, next === null ? "delete" : "update", id);
    }
    const pin = this.allowlist?.get(current.profile.displayName);
    const withdraw =
      pin?.allowRemovalsWithoutExternalId === true &&
      removalWithoutId &&
      suppliedExternalId === undefined;
    if (withdraw && next !== null) {
      if (!onlyRemovesMembers(current, next)) {
        return this.denyGroup(context, "update", id);
      }
      // An unchanged profile or a replay must not supply the pin for a later grant.
      if (next.members.length === current.members.length) {
        return { ...current, externalId: null };
      }
      // Keep the stored pin and never insert memberships on this path.
      const removed = await this.removeMembersExcept(context, id, next.members);
      if (removed > 0) {
        await this.audit(context, id, "update", 0, removed, true);
      }
      return { ...(await this.get(context, id)), externalId: null };
    }
    if (this.allowlist && next !== null) {
      // Never move an existing Group's grants to another name on name approval alone.
      const rename = next.profile.displayName !== current.profile.displayName;
      if (
        (next.externalId ?? null) !== current.externalId ||
        (rename &&
          (!current.externalId ||
            this.allowlist.get(next.profile.displayName)?.externalId !== current.externalId))
      ) {
        return this.denyGroup(context, "update", id);
      }
    }
    // Check the request itself under the same lock as the roster and directory link.
    const pinned = this.isPinned(next?.profile.displayName ?? current.profile.displayName);
    if (
      !withdraw &&
      (pinned || (next === null && suppliedExternalId !== undefined)) &&
      suppliedExternalId !== current.externalId
    ) {
      return next === null
        ? this.denyGroup(
            context,
            "delete",
            current.id,
            "Send the Group's directory externalId in X-OCC-SCIM-External-Id to confirm deletion.",
          )
        : this.denyGroup(
            context,
            "update",
            current.id,
            "The SCIM allowlist requires the Group's directory externalId in each update.",
          );
    }
    if (next === null) {
      // The membership trigger needs the native group ID, which retirement clears.
      await this.query(context, "DELETE FROM occ.scim_group_memberships WHERE group_id=$1", [id]);
      await this.query(
        context,
        "UPDATE occ.scim_groups SET deleted=true,updated_at=clock_timestamp() WHERE group_id=$1",
        [id],
      );
      await this.audit(context, id, "delete", 0, current.members.length, withdraw);
      return null;
    }
    if (current.profile.displayName !== next.profile.displayName) {
      await context.unit.installations.holdIAMConfiguration("exclusive");
      await this.checkReservedName(context, next.profile.displayName, id);
    }
    const members = await this.replaceMembers(context, id, next, current.members);
    const profile = await this.query(
      context,
      `UPDATE occ.scim_groups SET external_id=$2,profile=$3::jsonb,updated_at=clock_timestamp()
       WHERE group_id=$1 AND (external_id IS DISTINCT FROM $2 OR profile IS DISTINCT FROM $3::jsonb)`,
      [id, next.externalId ?? null, JSON.stringify(next.profile)],
    );
    if (members.added > 0 || members.removed > 0 || (profile.rowCount ?? 0) > 0) {
      await this.audit(context, id, "update", members.added, members.removed);
    }
    return this.get(context, id);
  }

  async forUsers(
    context: AuthorizedScimContext,
    userIds: readonly string[],
  ): Promise<Map<string, ScimUserGroupReference[]>> {
    const references = new Map(userIds.map((id) => [id, [] as ScimUserGroupReference[]]));
    if (references.size === 0) {
      return references;
    }
    const result = await this.query(
      context,
      `SELECT m.user_id,g.group_id
       FROM occ.scim_group_memberships m JOIN occ.scim_groups g USING(group_id)
       WHERE ${scope} AND m.user_id=ANY($4::text[])
       ORDER BY m.user_id,g.group_id`,
      [...this.key(context), [...references.keys()]],
    );
    for (const row of result.rows as { user_id: string; group_id: string }[]) {
      references.get(row.user_id)!.push({ value: row.group_id });
    }
    return references;
  }
}
