import type {
  RepositoryApiLevel,
  RepositoryApiLimits,
  RepositoryApiMaximum,
  RepositoryNetworkGrant,
} from "@openclaw-enterprise/contracts";

export type RepositoryGitRestAuthority = readonly Readonly<{
  repository: string;
  readIssues: boolean;
  createIssues?: true;
  readPullRequests?: true;
  createPullRequests?: true;
}>[];

/** A PR may name another repository covered by the same installation token as its head. */
export function restrictRepositoryPullRequestCreation(
  authority: RepositoryGitRestAuthority,
  credentialRepositories: readonly Readonly<{ repository: string }>[],
  grants: readonly RepositoryNetworkGrant[],
): RepositoryGitRestAuthority {
  const granted = new Set(grants.map(({ repository }) => repository.toLowerCase()));
  if (
    credentialRepositories.length > 0 &&
    credentialRepositories.every(({ repository }) => granted.has(repository.toLowerCase()))
  ) {
    return authority;
  }
  return Object.freeze(authority.map(({ createPullRequests, ...rest }) => Object.freeze(rest)));
}

export function limitRepositoryApi(
  limits: RepositoryApiLimits | undefined,
  resource: "issues" | "pull_requests",
  read: boolean,
  create: boolean,
): RepositoryApiLevel {
  const limit = limits?.[resource] ?? limits?.default;
  if (!read || limit === "none") {
    return "none";
  }
  return create && limit !== "read" ? "write" : "read";
}

/** Apply the saved Git access and API limits to the owner's scoped REST authority. */
export function repositoryGitRestOperations(
  grants: readonly RepositoryNetworkGrant[],
  authority: RepositoryGitRestAuthority | undefined,
): readonly RepositoryApiMaximum[] {
  return Object.freeze(
    grants.map(({ repository, access, apiLimits }) => {
      const rest = authority?.find((entry) => entry.repository === repository);
      const write = access === "write";
      return Object.freeze({
        repository,
        access,
        issues: limitRepositoryApi(
          apiLimits,
          "issues",
          rest?.readIssues === true,
          write && rest?.createIssues === true,
        ),
        pull_requests: limitRepositoryApi(
          apiLimits,
          "pull_requests",
          rest?.readPullRequests === true,
          write && rest?.createPullRequests === true,
        ),
      });
    }),
  );
}
