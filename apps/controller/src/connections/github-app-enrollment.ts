import type {
  GitHubAppClient,
  GitHubAppInstallationCredentialSource,
  RepositoryNetworkPolicyCeiling,
  GitHubAppRepositorySelection,
  GitHubAppSourceRegistrationInput,
} from "@openclaw-enterprise/contracts";
import {
  type PlatformReadView,
  type PlatformUnitOfWork,
  repositoryNetworkLimitForSelection,
  ResourceStateConflictError,
  TokenServiceSourceInputError,
} from "@openclaw-enterprise/occ";

import {
  matchesConfiguredGitHubRepository,
  resolveGitHubRepositorySourceScope,
  type GitHubRepositoryRegistry,
} from "../drivers/repo/github/access/registry.ts";

export interface GitHubAppEnrollment {
  readonly registry: GitHubRepositoryRegistry;
  readonly repositoryNetworkPolicyCeiling: RepositoryNetworkPolicyCeiling;
}

type LoadGitHubAppPolicy = (
  view: PlatformReadView,
  namespaceId: string,
  clientId: string,
  installationId: string,
) => Promise<(GitHubAppEnrollment & { readonly version: string }) | undefined>;

export type GitHubAppPolicy = GitHubAppEnrollment | LoadGitHubAppPolicy;

/** Hold the exact Client and reviewed policy through the write. The Namespace is already locked. */
export async function lockGitHubEnrollment(
  tx: PlatformUnitOfWork,
  input: GitHubAppSourceRegistrationInput,
  policy: GitHubAppPolicy | undefined,
): ReturnType<PlatformUnitOfWork["credentialClients"]["lock"]> {
  const client = await tx.credentialClients.lock(input.credentialClientId);
  if (
    typeof policy === "function" &&
    (!input.policyVersion ||
      (await tx.credentialClients.lockGitHubPolicy()) !== input.policyVersion)
  ) {
    throw new ResourceStateConflictError(
      "GitHub policy changed. Review the selected repositories.",
    );
  }
  return client;
}

/** Read one approved account. A missing live grant cannot fall back to the file. */
async function currentPolicy(
  view: PlatformReadView,
  policy: GitHubAppPolicy | undefined,
  selection: GitHubAppSourceRegistrationInput | Readonly<GitHubAppInstallationCredentialSource>,
) {
  if (typeof policy === "function") {
    return policy(
      view,
      selection.namespaceId,
      selection.credentialClientId,
      selection.scope.installationId,
    );
  }
  return policy && { ...policy, version: undefined };
}

/** Check even direct issuer calls before minting. A caller cannot invent an ID
 * to skip GitHub's owner lookup for a configured short name. */
export async function approvedGitHubScope(
  view: PlatformReadView,
  policy: GitHubAppPolicy | undefined,
  input: GitHubAppSourceRegistrationInput,
) {
  const current = await currentPolicy(view, policy, input);
  if (!current || current.version !== input.policyVersion) {
    throw new ResourceStateConflictError(
      "GitHub policy changed. Review the selected repositories.",
    );
  }
  return checkedGitHubScope(
    current,
    input.namespaceId,
    input.scope,
    (entry, requested) =>
      entry.repository === requested.repository && entry.repositoryId === requested.repositoryId,
    input.deployment === true,
  );
}

/** A saved Source keeps its original scope. Reject it if today's grants no longer cover it. */
export async function requireCurrentGitHubScope(
  view: PlatformReadView,
  policy: GitHubAppPolicy | undefined,
  source: Readonly<GitHubAppInstallationCredentialSource>,
  instanceId: string,
) {
  const current = await currentPolicy(view, policy, source);
  if (
    !current ||
    source.tokenServiceInstanceId !== instanceId ||
    source.state !== "ready" ||
    !isGitHubAppSourceScopeCurrent(source, current.registry, current.repositoryNetworkPolicyCeiling)
  ) {
    throw new ResourceStateConflictError("The GitHub App Source scope is no longer approved.");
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
  { registry, repositoryNetworkPolicyCeiling }: GitHubAppEnrollment,
  namespaceId: string,
  selection: readonly string[] | GitHubAppRepositorySelection["repositories"],
  deployment = false,
  actionsDownloads = false,
  checksReads = false,
  statusesReads = false,
): GitHubAppRepositorySelection {
  let approved: ReturnType<typeof resolveGitHubRepositorySourceScope>;
  try {
    approved = resolveGitHubRepositorySourceScope(
      registry,
      namespaceId,
      selection,
      deployment,
      actionsDownloads,
      checksReads,
      statusesReads,
    );
  } catch {
    throw new TokenServiceSourceInputError(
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
    if (!limit || (scope.permissions.issues === "write" && limit.access !== "write")) {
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

function checkedGitHubScope(
  config: GitHubAppEnrollment,
  namespaceId: string,
  scope: GitHubAppRepositorySelection,
  matchesRepository: typeof matchesConfiguredGitHubRepository,
  deployment: boolean,
): GitHubAppRepositorySelection {
  const approved = admitGitHubAppSourceScope(
    config,
    namespaceId,
    scope.repositories,
    // Only a deployment can add repository reads or issue creation to the approved ceiling.
    deployment &&
      ((config.registry.repositoryReads === true && scope.permissions.issues !== "write") ||
        (scope.permissions.contents === "write" && scope.permissions.issues === "write")),
    // A saved Source without Actions, checks, or statuses keeps that narrower scope during renewal.
    deployment && scope.permissions.actions === "read",
    deployment && scope.permissions.checks === "read",
    deployment && scope.permissions.statuses === "read",
  );
  if (
    approved.appId !== scope.appId ||
    approved.installationId !== scope.installationId ||
    !withinPermissions(scope.permissions, approved.permissions) ||
    !scope.repositories.every((requested) =>
      approved.repositories.some((entry) => matchesRepository(entry, requested)),
    )
  ) {
    throw new TokenServiceSourceInputError(
      "The GitHub App scope does not match the approved selection.",
    );
  }
  return { ...approved, permissions: scope.permissions };
}

export function isGitHubAppSourceScopeCurrent(
  { namespaceId, scope }: Readonly<GitHubAppInstallationCredentialSource>,
  registry: GitHubRepositoryRegistry,
  ceiling: RepositoryNetworkPolicyCeiling,
): boolean {
  try {
    // Only a verified Source can supply the ID and owner of a configured short name.
    checkedGitHubScope(
      { registry, repositoryNetworkPolicyCeiling: ceiling },
      namespaceId,
      scope,
      matchesConfiguredGitHubRepository,
      true,
    );
    return true;
  } catch {
    return false;
  }
}
