import { isDeepStrictEqual } from "node:util";

import { injectionRequestMatch } from "@openclaw-enterprise/contracts";
import type {
  AdmittedRepositoryBinding,
  AgentRevision,
  CredentialInjectionRule,
  DeploymentRequestMatch,
  RepositoryApiLevel,
  RepositoryApiLimits,
  RepositoryApiMaximum,
  RepositoryNetworkGrant,
} from "@openclaw-enterprise/contracts";

/**
 * Repository requests without the executable that may send them, deduplicated. A revision
 * admitted before every process could use the Git routes names one request per Git
 * executable; it must still deploy, refresh and withdraw. The subject is kept: a request
 * shaped for a whole-Agent Sandbox is not the same request.
 */
export function repositoryRequestDestinations(
  requests: readonly (DeploymentRequestMatch | CredentialInjectionRule)[],
): readonly Readonly<Record<string, unknown>>[] {
  const destinations: Record<string, unknown>[] = [];
  for (const { binary: _binary, ...destination } of requests) {
    if (!destinations.some((existing) => isDeepStrictEqual(existing, destination))) {
      destinations.push(destination);
    }
  }
  return destinations;
}

const isGitHubHttps = ({ host, ports }: DeploymentRequestMatch) =>
  host.toLowerCase() === "github.com" && ports.some(({ from, to }) => from <= 443 && 443 <= to);

/**
 * Whether the frozen repository requests of a revision still match the current admission of
 * its grants. A revision retained across the upgrade names one Git request per executable, so
 * the comparison ignores executables. Newly eligible publication does not change the policy
 * of an existing revision; publication that is no longer eligible is refused.
 */
export function frozenRepositoryRequestsApproved({
  frozen,
  admitted,
  network,
}: Readonly<{
  frozen: readonly CredentialInjectionRule[];
  admitted: readonly CredentialInjectionRule[] | undefined;
  network: readonly DeploymentRequestMatch[];
}>): boolean {
  const frozenDestinations = repositoryRequestDestinations(frozen);
  const isRepositoryRequest = (request: CredentialInjectionRule) =>
    isGitHubHttps(request) ||
    frozenDestinations.some((saved) =>
      isDeepStrictEqual(saved, repositoryRequestDestinations([request])[0]),
    );
  const approved = repositoryRequestDestinations(admitted?.filter(isRepositoryRequest) ?? []);
  // Only the repository requests: a direct Template route may also use github.com.
  const requestedNetwork = frozen.map(injectionRequestMatch);
  const frozenNetwork = network.filter((request) =>
    requestedNetwork.some((saved) => isDeepStrictEqual(saved, request)),
  );
  return (
    admitted?.some(isGitHubHttps) === true &&
    isDeepStrictEqual(frozenDestinations, approved) &&
    isDeepStrictEqual(frozenNetwork, requestedNetwork)
  );
}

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

/** Nonsecret delivery scope resolved by Repo, independently of token issuance or transport. */
export interface RepositoryGitDeliveryBinding {
  readonly binding: AdmittedRepositoryBinding;
  readonly delivery:
    | {
        readonly scope: "github-repository";
        readonly repository?: never;
        readonly installationId: string;
        readonly repositories: readonly Readonly<{ repositoryId: string; repository: string }>[];
        readonly nativeGit?: "v1";
        readonly scopedRest?: RepositoryGitRestAuthority;
        readonly permissions: Readonly<Record<string, string>>;
      }
    | { readonly repository: string; readonly installationId?: never }
    | { readonly repository?: never; readonly installationId: string };
  readonly repository?: {
    readonly pushRef: string;
    readonly draftPullRequest: boolean;
    readonly pullRequestBase?: string;
  };
}

export type RepositoryGitDeliveryResolver = (
  revision: Readonly<AgentRevision>,
) => RepositoryGitDeliveryBinding;
