import { randomUUID } from "node:crypto";
import { NAME_MAX_CHARACTERS } from "@openclaw-enterprise/contracts";
import { createAuthPrincipalSeed } from "@openclaw-enterprise/iam";
import type { PostgresPlatformState } from "./postgres-state.ts";
import type { AuthorizedScimContext } from "./scim-configuration.ts";

export interface ScimProfile {
  [attribute: string]: unknown;
  externalId?: string;
  userName: string;
  active: boolean;
  displayName?: string;
  name?: { givenName?: string; familyName?: string; formatted?: string };
  emails?: { value: string; type?: string; primary?: boolean }[];
}

export interface ScimUserRecord {
  id: string;
  displayName: string;
  externalId: string | null;
  profile: ScimProfile;
  created: Date;
  modified: Date;
}

type Filter = {
  attribute: "id" | "externalId" | "userName" | "active" | "email";
  value: string;
  emailType?: string;
};

export class ScimError extends Error {
  readonly status: number;
  readonly scimType: string | undefined;
  constructor(status: number, detail: string, scimType?: string) {
    super(detail);
    this.status = status;
    this.scimType = scimType;
  }
}

function accountProfile(profile: ScimProfile) {
  const addresses = profile.emails ?? [];
  const selected = addresses.length === 1 ? addresses[0] : addresses.find((entry) => entry.primary);
  const email = (addresses.length ? selected?.value : profile.userName)?.trim().toLowerCase();
  if (!email || email.length > 254 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/u.test(email)) {
    throw new ScimError(400, "A unique usable email address is required.", "invalidValue");
  }
  if (selected) {
    selected.value = email;
  }
  const name = profile.displayName?.trim() || profile.name?.formatted?.trim();
  if (name && Array.from(name).length > NAME_MAX_CHARACTERS) {
    throw new ScimError(400, "The account name is too long.", "invalidValue");
  }
  return { email, name: name || Array.from(email).slice(0, NAME_MAX_CHARACTERS).join("") };
}

const projection = `u.resource_id AS id, a.name AS "displayName", u.external_id AS "externalId",
  u.profile || jsonb_build_object('active',NOT h.disabled) AS profile,
  u.created_at AS created, greatest(u.updated_at,h.changed_at) AS modified`;
const joined =
  'occ.scim_users u JOIN occ.human_authentication_accounts h USING (user_id) JOIN occ."user" a ON a.id=u.user_id';
const scope = "u.installation_id=$1 AND u.source_id=$2 AND u.provider_id=$3 AND NOT u.deleted";

export class PostgresScimUsers {
  private readonly state: PostgresPlatformState;
  private readonly issuer: string;
  private readonly acceptsDirectoryAnchor: ((id: string) => boolean) | undefined;
  private readonly defaultGroupIds: readonly string[];
  constructor(
    state: PostgresPlatformState,
    issuer: string,
    acceptsDirectoryAnchor?: (id: string) => boolean,
    defaultGroupIds: readonly string[] = [],
  ) {
    this.state = state;
    this.issuer = issuer;
    this.defaultGroupIds = defaultGroupIds;
    this.acceptsDirectoryAnchor = acceptsDirectoryAnchor;
  }

  private key(context: AuthorizedScimContext) {
    return [context.installationId, context.sourceId, context.providerId];
  }

  async list(
    context: AuthorizedScimContext,
    start: number,
    count: number,
    filter?: readonly Filter[],
  ) {
    if (
      !Number.isSafeInteger(start) ||
      start < 1 ||
      !Number.isSafeInteger(count) ||
      count < 0 ||
      count > 200
    ) {
      throw new ScimError(400, "Invalid User pagination.", "invalidValue");
    }
    if ((filter?.length ?? 0) > 8) {
      throw new ScimError(400, "Invalid User filter.", "invalidFilter");
    }
    const { unit } = context;
    const args: unknown[] = this.key(context);
    let condition = scope;
    for (const term of filter ?? []) {
      const valueParameter = "$" + args.push(term.value);
      if (term.attribute === "email") {
        const typeParameter = "$" + args.push(term.emailType ?? null);
        condition += ` AND ((${typeParameter}::text IS NULL AND a.email=lower(${valueParameter})) OR EXISTS (SELECT FROM jsonb_array_elements(CASE WHEN jsonb_typeof(u.profile->'emails')='array'
          THEN u.profile->'emails' ELSE '[]'::jsonb END) AS item(address)
          WHERE lower(item.address->>'value')=lower(${valueParameter}) AND (${typeParameter}::text IS NULL OR lower(item.address->>'type')=lower(${typeParameter}))))`;
      } else {
        const expressions = {
          id: `u.resource_id=${valueParameter}`,
          externalId: `u.external_id=${valueParameter}`,
          userName: `lower(u.profile->>'userName')=lower(${valueParameter})`,
          active: `(NOT h.disabled)=${valueParameter}::boolean`,
        };
        condition += " AND " + expressions[term.attribute];
      }
    }
    const rows = await this.state.queryInTransaction(
      unit,
      `WITH matches AS MATERIALIZED (
         SELECT u.user_id, u.resource_id AS id FROM ${joined} WHERE ${condition}
       ), selected AS (
         SELECT user_id FROM matches ORDER BY id OFFSET $${args.length + 1} LIMIT $${args.length + 2}
       )
       SELECT (SELECT count(*)::int FROM matches) AS total,
         coalesce((SELECT json_agg(record ORDER BY record.id) FROM (
           SELECT ${projection} FROM ${joined} JOIN selected s USING (user_id)
         ) record),'[]'::json) AS records`,
      [...args, start - 1, count],
    );
    return rows.rows[0] as { total: number; records: ScimUserRecord[] };
  }

  async get(context: AuthorizedScimContext, id: string, lock = false): Promise<ScimUserRecord> {
    const { unit } = context;
    const result = await this.state.queryInTransaction(
      unit,
      `SELECT ${projection} FROM ${joined} WHERE ${scope} AND u.resource_id=$4 ${lock ? "FOR UPDATE OF u,h" : ""}`,
      [...this.key(context), id],
    );
    if (!result.rows[0]) {
      throw new ScimError(404, "User not found.");
    }
    return result.rows[0] as unknown as ScimUserRecord;
  }

  private async audit(context: AuthorizedScimContext, id: string, action: string) {
    const { unit, installationId, sourceId } = context;
    await unit.audit.append({
      id: "aud_" + randomUUID(),
      installationId,
      occurredAt: new Date().toISOString(),
      kind: "mutation",
      actorId: "scim:" + sourceId,
      action: "authentication.scim." + action,
      resource: { kind: "installation", id: installationId },
      outcome: "success",
      details: { userId: id },
    });
  }

  // Compare the native login identifier too. Account display names are not identifiers.
  private async checkUserName(
    context: AuthorizedScimContext,
    userId: string,
    name: string,
    previous?: string,
  ) {
    if (name === previous) {
      return;
    }
    const result = await this.state.queryInTransaction(
      context.unit,
      `SELECT 1 FROM occ."user" WHERE lower(btrim(email))=lower($1) AND id<>$2
       AND lower($1) IS DISTINCT FROM lower($3) LIMIT 1`,
      [name, userId, previous ?? null],
    );
    if (result.rows.length) {
      throw new ScimError(409, "An account already uses this identifier.", "uniqueness");
    }
  }

  private async protectRecovery(context: AuthorizedScimContext, userId: string) {
    const { unit, installationId } = context;
    // A source enabled under the recovery fence excludes transfers. Only the
    // designated target matters here, never the health of another credential.
    const rows = await this.state.queryInTransaction(
      unit,
      "SELECT 1 FROM occ.human_authentication_recovery WHERE installation_id=$1 AND user_id=$2",
      [installationId, userId],
    );
    if (rows.rows.length) {
      throw new ScimError(409, "The recovery account cannot be managed by the directory.");
    }
  }

  private async existing(context: AuthorizedScimContext, anchor: string) {
    const { unit, installationId, providerId } = context;
    const query = (sql: string, args: unknown[]) => this.state.queryInTransaction(unit, sql, args);
    await query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      JSON.stringify(["external-enrollment", installationId, providerId, anchor]),
    ]);
    const candidates = await query(
      `SELECT user_id FROM occ.account WHERE provider_id=$1 AND account_id=$2
      UNION SELECT user_id FROM occ.scim_users WHERE provider_id=$1 AND directory_anchor=$2 LIMIT 2`,
      [providerId, anchor],
    );
    if (!candidates.rows.length) {
      return undefined;
    }
    const conflict = () => new ScimError(409, "Directory identity already assigned.", "uniqueness");
    const userId = (candidates.rows[0] as { user_id: string }).user_id;
    if (candidates.rows.length !== 1) {
      throw conflict();
    }
    // Account administration and sign-in take this same lock. Re-read the
    // association after waiting, so a concurrent detach cannot become a match.
    await query('SELECT id FROM occ."user" WHERE id=$1 FOR UPDATE', [userId]);
    await this.protectRecovery(context, userId);
    const account = (
      await query(
        `SELECT h.principal_id,d.deleted,d.source_id,d.provider_id,
      d.directory_anchor,m.id AS method_id,m.identity_only FROM occ.human_authentication_accounts h
      LEFT JOIN occ.scim_users d ON d.user_id=h.user_id
      LEFT JOIN occ.account m ON m.user_id=h.user_id AND m.provider_id=$3 AND m.account_id=$4
      WHERE h.user_id=$1 AND h.installation_id=$2 FOR UPDATE OF h`,
        [userId, installationId, providerId, anchor],
      )
    ).rows[0] as Record<string, unknown> | undefined;
    if (!account || account.deleted === false) {
      throw conflict();
    }
    const restore = account.deleted === true;
    if (
      restore
        ? account.source_id !== context.sourceId ||
          account.provider_id !== providerId ||
          account.directory_anchor !== anchor ||
          account.method_id !== null
        : account.identity_only !== true || !account.method_id
    ) {
      throw conflict();
    }
    return {
      restore,
      userId,
      principalId: account.principal_id as string,
      method: account.method_id as string | null,
    };
  }

  private async withdrawSessions(context: AuthorizedScimContext, userId: string, active: boolean) {
    const { unit } = context;
    await this.state.queryInTransaction(
      unit,
      `UPDATE occ.human_authentication_accounts SET disabled=$2,version=version+1,
        changed_at=clock_timestamp() WHERE user_id=$1`,
      [userId, !active],
    );
    await this.state.queryInTransaction(unit, "DELETE FROM occ.session WHERE user_id=$1", [userId]);
  }

  async create(context: AuthorizedScimContext, input: ScimProfile) {
    const { unit, installationId } = context;
    const { externalId, ...profile } = input;
    const { name, email } = accountProfile(profile);
    if (
      externalId !== undefined &&
      this.acceptsDirectoryAnchor &&
      !this.acceptsDirectoryAnchor(externalId)
    ) {
      throw new ScimError(400, "Invalid directory anchor.", "invalidValue");
    }
    const query = (sql: string, args: unknown[]) => this.state.queryInTransaction(unit, sql, args);
    const previous =
      externalId === undefined ? undefined : await this.existing(context, externalId);
    const id = randomUUID();
    const userId = previous?.userId ?? id;
    await this.checkUserName(context, userId, profile.userName);
    let principalId: string;
    if (previous) {
      principalId = previous.principalId;
      await query(
        `UPDATE occ."user" SET name=$2,email=$3,email_verified=false,updated_at=clock_timestamp() WHERE id=$1`,
        [userId, name, email],
      );
    } else {
      const seed = createAuthPrincipalSeed(
        installationId,
        this.issuer,
        { id: userId },
        { grant: "none" },
      );
      principalId = seed.principal.id;
      await query(
        `INSERT INTO occ."user"(id,name,email,email_verified,created_at,updated_at)
        VALUES ($1,$2,$3,false,clock_timestamp(),clock_timestamp())`,
        [userId, name, email],
      );
      if ((await this.state.insertNativeIAMPrincipal(unit, seed)) !== installationId) {
        throw new Error("Installation changed.");
      }
      await query(
        `INSERT INTO occ.human_authentication_accounts(user_id,installation_id,principal_id,disabled)
        VALUES ($1,$2,$3,$4)`,
        [userId, installationId, principalId, !profile.active],
      );
    }
    const method = previous?.method ?? (externalId !== undefined ? randomUUID() : null);
    if (method && !previous?.method) {
      await query(
        `INSERT INTO occ.account(id,user_id,account_id,provider_id,identity_only,created_at,updated_at)
        VALUES ($1,$2,$3,$4,true,clock_timestamp(),clock_timestamp())`,
        [method, userId, externalId, context.providerId],
      );
    }
    if (previous?.restore) {
      await query(
        `UPDATE occ.scim_users SET resource_id=$2,method_id=$3,external_id=$4,profile=$5,deleted=false,
        created_at=clock_timestamp(),updated_at=clock_timestamp() WHERE user_id=$1`,
        [userId, id, method, externalId, JSON.stringify(profile)],
      );
    } else {
      await query(
        `INSERT INTO occ.scim_users(installation_id,source_id,provider_id,user_id,method_id,external_id,
        directory_anchor,profile,resource_id) VALUES ($1,$2,$3,$4,$5,$6,$6,$7::jsonb,$8)`,
        [...this.key(context), userId, method, externalId ?? null, JSON.stringify(profile), id],
      );
    }
    if (previous) {
      await this.withdrawSessions(context, userId, profile.active);
    }
    if (!previous || previous.restore) {
      await this.state.addLocalGroupMemberships(unit, principalId, this.defaultGroupIds);
    }
    await this.audit(context, id, "create");
    return this.get(context, id);
  }

  async change(
    context: AuthorizedScimContext,
    id: string,
    transform: ((current: ScimUserRecord) => ScimProfile) | null,
  ) {
    const { unit, installationId, sourceId } = context;
    const query = (sql: string, args: unknown[]) => this.state.queryInTransaction(unit, sql, args);
    if (transform === null) {
      await query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
        JSON.stringify(["scim-membership", installationId, sourceId]),
      ]);
    }
    const locked = await query(
      `SELECT a.id FROM occ."user" a JOIN occ.scim_users u ON u.user_id=a.id
       WHERE ${scope} AND u.resource_id=$4 FOR UPDATE OF a`,
      [...this.key(context), id],
    );
    if (!locked.rows[0]) {
      throw new ScimError(404, "User not found.");
    }
    const current = await this.get(context, id, true);
    const userId = (locked.rows[0] as { id: string }).id;
    const next = transform === null ? null : transform(current);
    if (!next?.active) {
      await this.protectRecovery(context, userId);
    }
    if (!next) {
      await query("DELETE FROM occ.scim_group_memberships WHERE user_id=$1", [id]);
      await query(
        `UPDATE occ.scim_users SET profile='{"active":false}'::jsonb,deleted=true,
        external_id=NULL,method_id=NULL,updated_at=clock_timestamp() WHERE user_id=$1`,
        [userId],
      );
      await this.withdrawSessions(context, userId, false);
      await query("DELETE FROM occ.account WHERE user_id=$1", [userId]);
      // Release the former login address while retaining the Principal and its resources.
      await query(
        `UPDATE occ."user" SET name='Deleted user', email=$2, email_verified=false,
        updated_at=clock_timestamp() WHERE id=$1`,
        [userId, randomUUID() + "@scim.invalid"],
      );
      await this.audit(context, id, "delete");
      return null;
    }
    const { externalId, ...profile } = next;
    const { name, email } = accountProfile(profile);
    await this.checkUserName(context, userId, profile.userName, current.profile.userName);
    await query(
      `UPDATE occ.scim_users SET profile=$2,external_id=$3,updated_at=clock_timestamp()
      WHERE user_id=$1`,
      [userId, JSON.stringify(profile), externalId ?? null],
    );
    await query(
      `UPDATE occ."user" SET name=$2,email=$3,email_verified=false,updated_at=clock_timestamp() WHERE id=$1`,
      [userId, name, email],
    );
    if (current.profile.active !== next.active) {
      await this.withdrawSessions(context, userId, profile.active);
    }
    await this.audit(context, id, "update");
    return this.get(context, id);
  }
}
