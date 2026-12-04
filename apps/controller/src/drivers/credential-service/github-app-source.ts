import type {
  GitHubAppInstallationCredentialSource,
  GitHubAppRepositorySelection,
  GitHubAppSourceRegistrationInput,
  RepositoryNetworkPolicyCeiling,
  ResolvedCredential,
} from "@openclaw-enterprise/contracts";
import {
  repositoryNetworkLimitForSelection,
  ResourceStateConflictError,
  CredentialServiceSourceInputError,
} from "@openclaw-enterprise/occ";
import { asRecord, isNonEmptyString } from "@openclaw-enterprise/utils";

import {
  matchesConfiguredGitHubRepository,
  resolveGitHubRepositorySourceScope,
  type GitHubRepositoryRegistry,
} from "../repo/github/access/registry.ts";

export const minimumGitHubAppRenewalLeadMs = 45_000;
export const maximumGitHubAppRenewalLeadMs = 120_000;

export interface GitHubAppEnrollment {
  readonly registry: GitHubRepositoryRegistry;
  readonly repositoryNetworkPolicyCeiling: RepositoryNetworkPolicyCeiling;
}

interface GitHubAppSourceReceipt extends Required<
  Pick<ResolvedCredential, "credential" | "version" | "expiresAt">
> {
  readonly providerExpiresAt: string;
  readonly providerRevoked?: true;
  readonly deliveryPending?: true;
  readonly mintBeforeRedelivery?: true;
  readonly renewalLeadMs?: number;
}

function parseJsonRecord(value: string): Record<string, unknown> | undefined {
  try {
    return asRecord(JSON.parse(value));
  } catch {
    // This may contain an installation token.
    return undefined;
  }
}

/** Check the exact destination before a signing key can authorize issuance. */
export function requireInstallationTokenUrl(allowed: readonly string[], endpoint: string) {
  if (!allowed.includes(endpoint)) {
    throw new ResourceStateConflictError(
      "Register a GitHub App Client that allows this installation access token URL.",
    );
  }
}

function withinPermissions(
  requested: Readonly<Record<string, string>>,
  approved: Readonly<Record<string, string>>,
) {
  return (
    requested.metadata === "read" &&
    (requested.contents === "read" || requested.contents === "write") &&
    Object.entries(requested).every(
      ([key, level]) => approved[key] === level || (level === "read" && approved[key] === "write"),
    )
  );
}

export function admitGitHubAppSourceScope(
  { registry, repositoryNetworkPolicyCeiling }: GitHubAppEnrollment,
  namespaceId: string,
  selection: readonly string[] | GitHubAppRepositorySelection["repositories"],
): GitHubAppRepositorySelection {
  let approved: ReturnType<typeof resolveGitHubRepositorySourceScope>;
  try {
    approved = resolveGitHubRepositorySourceScope(registry, namespaceId, selection);
  } catch {
    throw new CredentialServiceSourceInputError(
      "The GitHub App repository selection is unavailable in this Namespace.",
    );
  }
  return qualifyGitHubAppSourceScopeWithCeiling(
    {
      appId: registry.appId,
      installationId: registry.githubInstallationId,
      ...approved,
    },
    repositoryNetworkPolicyCeiling,
  );
}

export function qualifyGitHubAppSourceScopeWithCeiling(
  scope: GitHubAppRepositorySelection,
  ceiling: RepositoryNetworkPolicyCeiling,
): GitHubAppRepositorySelection {
  const repositories = scope.repositories.map((entry) => {
    const limit = repositoryNetworkLimitForSelection(ceiling, entry.repository, true);
    if (limit === undefined) {
      throw new ResourceStateConflictError(
        "The GitHub App repository selection exceeds the Installation ceiling.",
      );
    }
    return entry.repository.includes("/") || !limit.repository.includes("/")
      ? entry
      : { ...entry, repository: limit.repository };
  });
  const pinnedOwners = new Set(
    repositories
      .filter(({ repository }) => repository.includes("/"))
      .map(({ repository }) => repository.slice(0, repository.indexOf("/")).toLowerCase()),
  );
  if (pinnedOwners.size > 1) {
    throw new ResourceStateConflictError(
      "The GitHub App repository selection exceeds the Installation ceiling.",
    );
  }
  return { ...scope, repositories };
}

function checkedConfiguredScope(
  config: GitHubAppEnrollment,
  namespaceId: string,
  scope: GitHubAppRepositorySelection,
  matchesRepository: typeof matchesConfiguredGitHubRepository,
): GitHubAppRepositorySelection {
  const approved = admitGitHubAppSourceScope(config, namespaceId, scope.repositories);
  if (
    approved.appId !== scope.appId ||
    approved.installationId !== scope.installationId ||
    !withinPermissions(scope.permissions, approved.permissions) ||
    !scope.repositories.every((requested) =>
      approved.repositories.some((entry) => matchesRepository(entry, requested)),
    )
  ) {
    throw new CredentialServiceSourceInputError(
      "The GitHub App scope does not match the configured selection.",
    );
  }
  return { ...approved, permissions: scope.permissions };
}

export function requireConfiguredGitHubScope(
  input: GitHubAppSourceRegistrationInput,
  config: GitHubAppEnrollment,
): GitHubAppRepositorySelection {
  if (input.policyVersion !== undefined) {
    throw new ResourceStateConflictError("The Installation uses a configured repository registry.");
  }
  // A direct caller cannot supply an ID to skip GitHub's owner lookup for a name-only entry.
  return checkedConfiguredScope(
    config,
    input.namespaceId,
    input.scope,
    (entry, requested) =>
      entry.repository === requested.repository && entry.repositoryId === requested.repositoryId,
  );
}

export function isGitHubAppSourceScopeCurrent(
  { namespaceId, scope }: Readonly<GitHubAppInstallationCredentialSource>,
  registry: GitHubRepositoryRegistry,
  ceiling: RepositoryNetworkPolicyCeiling,
): boolean {
  try {
    // Only a verified Source can supply the ID and owner of a configured short name.
    checkedConfiguredScope(
      { registry, repositoryNetworkPolicyCeiling: ceiling },
      namespaceId,
      scope,
      matchesConfiguredGitHubRepository,
    );
    return true;
  } catch {
    return false;
  }
}

export function decodeGitHubAppSourceCredential(value: string): GitHubAppSourceReceipt {
  const record = parseJsonRecord(value);
  if (
    !isNonEmptyString(record?.credential) ||
    !isNonEmptyString(record.version) ||
    typeof record.expiresAt !== "string" ||
    !Number.isFinite(Date.parse(record.expiresAt)) ||
    typeof record.providerExpiresAt !== "string" ||
    !Number.isFinite(Date.parse(record.providerExpiresAt)) ||
    (record.providerRevoked !== undefined && record.providerRevoked !== true) ||
    (record.renewalLeadMs !== undefined &&
      (typeof record.renewalLeadMs !== "number" ||
        !Number.isSafeInteger(record.renewalLeadMs) ||
        record.renewalLeadMs < minimumGitHubAppRenewalLeadMs ||
        record.renewalLeadMs > maximumGitHubAppRenewalLeadMs)) ||
    (record.mintBeforeRedelivery !== undefined &&
      (record.mintBeforeRedelivery !== true || record.deliveryPending !== true)) ||
    (record.deliveryPending !== undefined && record.deliveryPending !== true)
  ) {
    throw new ResourceStateConflictError("The stored GitHub App Source credential is invalid.");
  }
  const { credential, version, expiresAt, providerExpiresAt } = record;
  return {
    credential,
    version,
    expiresAt,
    providerExpiresAt,
    ...(record.providerRevoked === true && { providerRevoked: true }),
    ...(record.renewalLeadMs !== undefined && { renewalLeadMs: record.renewalLeadMs }),
    ...(record.mintBeforeRedelivery === true && { mintBeforeRedelivery: true }),
    ...(record.deliveryPending === true && { deliveryPending: true }),
  };
}

export function resolveGitHubAppSourceCredential(value: string, now: number) {
  const { credential, version, expiresAt } = decodeGitHubAppSourceCredential(value);
  if (Date.parse(expiresAt) <= now) {
    throw new ResourceStateConflictError("The GitHub App Source credential has expired.");
  }
  return { credential, version, expiresAt };
}
