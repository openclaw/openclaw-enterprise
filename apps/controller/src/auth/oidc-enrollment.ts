import { createHash } from "node:crypto";
import type { AccountEnrollmentRole } from "@openclaw-enterprise/iam";

/** One exact groups-claim value and the configured Installation Groups it selects. */
export interface OidcGroupMapping {
  readonly claimValue: string;
  readonly groupIds: readonly string[];
}

export interface OidcEnrollmentPolicy {
  readonly admission: { readonly groupsClaim: string; readonly anyOf: readonly string[] };
  readonly additionalScopes: readonly string[];
  readonly createAccount:
    | { readonly enabled: false; readonly role: null; readonly requireVerifiedEmail: boolean }
    | {
        readonly enabled: true;
        readonly role: AccountEnrollmentRole | null;
        readonly requireVerifiedEmail: boolean;
      };
  readonly groupIds?: readonly string[];
  readonly groupMappings?: readonly OidcGroupMapping[];
}

export interface ResolvedOidcEnrollmentPolicy extends OidcEnrollmentPolicy {
  readonly groupIds: readonly string[];
  readonly policyId: string;
}

/** Resolve installation defaults once, before binding attempts to this policy. */
export function resolveOidcEnrollmentPolicy(
  policy: OidcEnrollmentPolicy,
  defaultGroupIds: readonly string[],
): ResolvedOidcEnrollmentPolicy {
  const resolved = { ...policy, groupIds: policy.groupIds ?? strings(defaultGroupIds) };
  // A mapped Group gets members only from its rules, so sign-in can remove a membership
  // without recording which source added it.
  const assigned = new Set([...resolved.groupIds, ...defaultGroupIds]);
  if (oidcMappedGroupIds(policy).some((groupId) => assigned.has(groupId))) {
    throw new Error(
      "OIDC enrollment groupMappings cannot name a Group from groupIds or iam.defaultUserGroups.",
    );
  }
  return Object.freeze({
    ...resolved,
    policyId: createHash("sha256").update(JSON.stringify(resolved)).digest("hex"),
  });
}

function object(value: unknown, fields: readonly string[]): Record<string, unknown> {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !fields.includes(key))
  ) {
    throw new Error("OIDC enrollment contains an invalid object or unknown field.");
  }
  return value as Record<string, unknown>;
}

function text(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.includes("\0")) {
    throw new Error("OIDC enrollment requires nonempty strings.");
  }
  return value;
}

function strings(value: unknown): readonly string[] {
  if (!Array.isArray(value)) {
    throw new Error("OIDC enrollment requires an array of strings.");
  }
  return Object.freeze([...new Set(value.map(text))].sort());
}

/** The sorted Groups whose memberships this policy's rules control. */
export function oidcMappedGroupIds(
  policy: Pick<OidcEnrollmentPolicy, "groupMappings">,
): readonly string[] {
  return [...new Set(policy.groupMappings?.flatMap(({ groupIds }) => groupIds))].sort();
}

function groupMappings(value: unknown): readonly OidcGroupMapping[] {
  if (!Array.isArray(value)) {
    throw new Error("OIDC enrollment groupMappings must be an array.");
  }
  const mappings = value
    .map((entry) => {
      const mapping = object(entry, ["claimValue", "groupIds"]);
      const groupIds = strings(mapping.groupIds);
      if (
        groupIds.length === 0 ||
        groupIds.length !== (mapping.groupIds as readonly unknown[]).length
      ) {
        throw new Error("OIDC enrollment groupMappings groupIds must list distinct Group IDs.");
      }
      return Object.freeze({ claimValue: text(mapping.claimValue), groupIds });
    })
    .sort((left, right) =>
      left.claimValue < right.claimValue ? -1 : left.claimValue > right.claimValue ? 1 : 0,
    );
  if (mappings.some((mapping, index) => mapping.claimValue === mappings[index - 1]?.claimValue)) {
    throw new Error("OIDC enrollment groupMappings repeat a claimValue.");
  }
  return Object.freeze(mappings);
}

/** Canonical ordering binds browser attempts to the effective operator policy. */
export function oidcEnrollmentPolicy(value: unknown): OidcEnrollmentPolicy {
  const policy = object(value, [
    "admission",
    "additionalScopes",
    "createAccount",
    "groupIds",
    "groupMappings",
  ]);
  const admission = object(policy.admission, ["groupsClaim", "anyOf"]);
  const anyOf = strings(admission.anyOf);
  if (anyOf.length === 0) {
    throw new Error("OIDC enrollment admission requires a nonempty allowlist.");
  }
  const create = object(policy.createAccount === undefined ? {} : policy.createAccount, [
    "enabled",
    "role",
    "requireVerifiedEmail",
  ]);
  const enabled = create.enabled === undefined ? false : create.enabled;
  if (typeof enabled !== "boolean" || (!enabled && create.role !== undefined)) {
    throw new Error("OIDC enrollment has an invalid account creation policy.");
  }
  const requireVerifiedEmail =
    create.requireVerifiedEmail === undefined ? true : create.requireVerifiedEmail;
  if (typeof requireVerifiedEmail !== "boolean") {
    throw new Error("OIDC enrollment requireVerifiedEmail must be a boolean.");
  }
  let role: AccountEnrollmentRole | null = null;
  if (enabled) {
    if (create.role === null) {
      role = null;
    } else {
      const input = object(create.role, ["id", "scope"]);
      const scope = input.scope;
      role = Object.freeze({
        id: text(input.id),
        scope:
          scope === "all" || scope === "installation"
            ? scope
            : Object.freeze({ namespaceId: text(object(scope, ["namespaceId"]).namespaceId) }),
      });
    }
  }
  const additionalScopes = strings(
    policy.additionalScopes === undefined ? [] : policy.additionalScopes,
  );
  if (additionalScopes.some((scope) => !/^[\x21\x23-\x5B\x5D-\x7E]+$/.test(scope))) {
    throw new Error("OIDC enrollment scopes must be OAuth scope tokens.");
  }
  const mappings = policy.groupMappings === undefined ? [] : groupMappings(policy.groupMappings);
  return Object.freeze({
    admission: Object.freeze({ groupsClaim: text(admission.groupsClaim), anyOf }),
    additionalScopes,
    createAccount: Object.freeze(
      enabled
        ? { enabled, role, requireVerifiedEmail }
        : { enabled, role: null, requireVerifiedEmail },
    ),
    ...(policy.groupIds === undefined ? {} : { groupIds: strings(policy.groupIds) }),
    // An empty list keeps the canonical policy, and its policyId, unchanged.
    ...(mappings.length === 0 ? {} : { groupMappings: mappings }),
  });
}
