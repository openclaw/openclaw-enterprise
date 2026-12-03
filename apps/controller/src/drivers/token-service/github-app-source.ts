import type {
  GitHubAppClient,
  GitHubAppInstallationCredentialSource,
  RepositoryNetworkPolicyCeiling,
  ResolvedCredential,
  SourceRegistrationInput,
} from "@openclaw-enterprise/contracts";
import {
  type PlatformReadView,
  type PlatformUnitOfWork,
  repositoryNetworkLimitForSelection,
  ResourceStateConflictError,
  TokenServiceSourceInputError,
} from "@openclaw-enterprise/occ";
import { asRecord, isNonEmptyString } from "@openclaw-enterprise/utils";

import {
  matchesConfiguredGitHubRepository,
  resolveGitHubRepositorySourceScope,
  type GitHubRepositoryRegistry,
} from "../repo/github/access/registry.ts";
import type { GitHubAppRepositorySelection } from "../repo/github/access/repository-grant.ts";

export const minimumGitHubAppRenewalLeadMs = 45_000;
export const maximumGitHubAppRenewalLeadMs = 120_000;

export interface GitHubAppEnrollment {
  readonly registry: GitHubRepositoryRegistry;
  readonly repositoryNetworkPolicyCeiling: RepositoryNetworkPolicyCeiling;
}

export type GitHubAppPolicy = (
  view: PlatformReadView,
  namespaceId: string,
  clientId: string,
  installationId: string,
) => Promise<(GitHubAppEnrollment & { readonly version: string }) | undefined>;

type EnrollmentInput = Extract<SourceRegistrationInput, { type: "github-app-installation" }>;

/** Hold the exact Client and reviewed policy through the write. The Namespace is already locked. */
export async function lockGitHubEnrollment(
  tx: PlatformUnitOfWork,
  input: EnrollmentInput,
  live: boolean,
): ReturnType<PlatformUnitOfWork["credentialClients"]["lock"]> {
  const client = await tx.credentialClients.lock(input.clientId);
  if (
    live &&
    (!input.policyVersion ||
      (await tx.credentialClients.lockGitHubPolicy()) !== input.policyVersion)
  ) {
    throw new ResourceStateConflictError(
      "GitHub policy changed. Review the selected repositories.",
    );
  }
  return client;
}

/** A live policy can deny access. Never fill a missing approval from startup configuration. */
export async function githubAppEnrollment(
  view: PlatformReadView,
  policy: GitHubAppEnrollment | GitHubAppPolicy | undefined,
  {
    namespaceId,
    clientId,
    policyVersion,
  }: { readonly namespaceId: string; readonly clientId: string; readonly policyVersion?: string },
  installationId?: string,
) {
  let config: GitHubAppEnrollment | undefined;
  if (typeof policy === "function") {
    const current = installationId
      ? await policy(view, namespaceId, clientId, installationId)
      : undefined;
    if (policyVersion !== undefined && current?.version !== policyVersion) {
      throw new ResourceStateConflictError(
        "GitHub policy changed. Review the selected repositories.",
      );
    }
    config = current;
  } else {
    config = policy;
  }
  if (
    !config ||
    (installationId !== undefined && config.registry.githubInstallationId !== installationId)
  ) {
    throw new ResourceStateConflictError("GitHub App Source enrollment is unavailable.");
  }
  return config;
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

/** OpenShell retains its original URLs after removal. A configured registry cannot revive them. */
export function requireInstallationTokenUrl(
  client: GitHubAppClient,
  endpoint: string,
  live: boolean,
) {
  const approved = live
    ? client.installations?.some((item) => !item.suspended && item.tokenUrl === endpoint)
    : client.installations === undefined;
  if (!approved || !client.allowedTokenUrls.includes(endpoint)) {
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
  {
    namespaceId,
    repositoryRefs,
    deploymentPermissions,
  }: {
    readonly namespaceId: string;
    readonly repositoryRefs: readonly string[];
    readonly deploymentPermissions?: Readonly<Record<string, string>>;
  },
  registry: GitHubRepositoryRegistry,
): GitHubAppRepositorySelection {
  try {
    const { repositories, permissions } = resolveGitHubRepositorySourceScope(
      registry,
      namespaceId,
      repositoryRefs,
    );
    if (deploymentPermissions && !withinPermissions(deploymentPermissions, permissions)) {
      throw new Error("Repository permissions exceed the registry.");
    }
    return {
      appId: registry.appId,
      installationId: registry.githubInstallationId,
      repositories,
      permissions: deploymentPermissions ?? permissions,
    };
  } catch {
    throw new TokenServiceSourceInputError(
      "The GitHub App repository selection is unavailable in this Namespace.",
    );
  }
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

export function isGitHubAppRepositoriesWithinCeiling(
  repositories: readonly Readonly<{ repository: string; repositoryId?: string }>[],
  registry: GitHubRepositoryRegistry,
  ceiling: RepositoryNetworkPolicyCeiling,
): boolean {
  return (
    repositories.length > 0 &&
    repositories.every((verified) => {
      const configured = registry.repositories.find((entry) =>
        matchesConfiguredGitHubRepository(entry, verified),
      );
      if (configured === undefined) {
        return false;
      }
      const limit = repositoryNetworkLimitForSelection(ceiling, configured.repository, true);
      return limit !== undefined && matchesConfiguredGitHubRepository(limit, verified);
    })
  );
}

export function isGitHubAppSourceScopeCurrent(
  { namespaceId, scope }: Readonly<GitHubAppInstallationCredentialSource>,
  registry: GitHubRepositoryRegistry,
  ceiling: RepositoryNetworkPolicyCeiling,
): boolean {
  const repositoryRefs = scope.repositories.map(
    (verified) =>
      registry.repositories.find((entry) => matchesConfiguredGitHubRepository(entry, verified))
        ?.repositoryRef,
  );
  if (!repositoryRefs.every((ref) => ref !== undefined)) {
    return false;
  }
  if (!isGitHubAppRepositoriesWithinCeiling(scope.repositories, registry, ceiling)) {
    return false;
  }
  try {
    const current = admitGitHubAppSourceScope({ namespaceId, repositoryRefs }, registry);
    return (
      current.appId === scope.appId &&
      current.installationId === scope.installationId &&
      withinPermissions(scope.permissions, current.permissions)
    );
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
