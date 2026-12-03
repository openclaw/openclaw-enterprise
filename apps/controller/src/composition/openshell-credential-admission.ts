import { isDeepStrictEqual } from "node:util";
import { injectionRequestMatch } from "@openclaw-enterprise/contracts";
import type {
  AgentRevision,
  CredentialInjectionRule,
  DeploymentRequestMatch,
  AdmittedRepositoryBinding,
  GitHubAppInstallationCredentialSource,
  RepositoryNetworkGrant,
  RepositoryNetworkPolicyCeiling,
} from "@openclaw-enterprise/contracts";
import {
  repositoryNetworkLimitForSelection,
  type ControllerOptions,
  type ResolveStagedRepositoryBinding,
} from "@openclaw-enterprise/occ";

import { OpenShellCredentialProxyDriver } from "../drivers/credential-proxy/openshell/driver.ts";
import { openShellRepositoryCredentialRequests } from "../drivers/credential-proxy/openshell/repository-policy.ts";
import {
  repositoryGitRestOperations,
  restrictRepositoryPullRequestCreation,
} from "../drivers/repo/access/delivery.ts";
import {
  githubCredentialRule,
  githubPullRequestCreationRequest,
  matchesConfiguredGitHubRepository,
  resolveGitHubAdmittedRepository,
  resolveSelectedRepositoryScope,
  type GitHubRepositoryRegistry,
} from "../drivers/repo/github/access/registry.ts";
import { OpenShellSandboxDriver } from "../drivers/sandbox/openshell/driver.ts";
import { compileOpenShellCredentialPolicy } from "../drivers/sandbox/openshell/credential-policy.ts";
import { openShellRepositoryMetadataRequest } from "../drivers/sandbox/openshell/git-network-policy.ts";
import { isGitHubAppSourceScopeCurrent } from "../drivers/token-service/github-app-source.ts";

/** Qualify the installed native pair against the complete admitted deployment policy. */
export const supportsOpenShellCredentialDeployment: NonNullable<
  ControllerOptions["supportsCredentialDeployment"]
> = ({ sandbox, proxy, policy }): boolean => {
  if (
    !(sandbox instanceof OpenShellSandboxDriver) ||
    !(proxy instanceof OpenShellCredentialProxyDriver) ||
    sandbox.id !== proxy.id ||
    sandbox.implementation !== proxy.implementation ||
    typeof sandbox.provisionStagedHarness !== "function" ||
    typeof sandbox.prepareStagedHarness !== "function" ||
    typeof sandbox.activateStagedHarness !== "function" ||
    typeof sandbox.applyNetworkPolicy !== "function" ||
    typeof sandbox.observeNetworkPolicy !== "function"
  ) {
    return false;
  }
  try {
    compileOpenShellCredentialPolicy(
      policy,
      sandbox.admitNetworkPolicy([], 1).defaults,
      proxy.nativeSourceOwner,
    );
    // TODO(1.0 strict policy): require HTTPS and exact executable matching when native support is available.
    return true;
  } catch {
    return false;
  }
};

type OpenShellRepositorySourceSelection = {
  readonly namespaceId: string;
  readonly source: Readonly<GitHubAppInstallationCredentialSource>;
  readonly bindings: readonly AdmittedRepositoryBinding[];
  readonly ceiling: RepositoryNetworkPolicyCeiling;
};

function selectedSourceRepositories(
  registry: GitHubRepositoryRegistry,
  { namespaceId, source, bindings, ceiling }: OpenShellRepositorySourceSelection,
  selected = resolveSelectedRepositoryScope(registry, namespaceId, bindings),
): RepositoryNetworkPolicyCeiling {
  if (
    source.namespaceId !== namespaceId ||
    source.state !== "ready" ||
    !isGitHubAppSourceScopeCurrent(source, registry, ceiling)
  ) {
    return [];
  }
  const access = source.scope.permissions.contents;
  if (selected.nativeGit !== "v1" || (access !== "read" && access !== "write")) {
    return [];
  }
  return source.scope.repositories
    .filter((verified) =>
      selected.repositories.some((configured) =>
        matchesConfiguredGitHubRepository(configured, verified),
      ),
    )
    .map(({ repository }) => ({ repository: repository.toLowerCase(), access }));
}

/** Resolve an admitted binding's verified repository through the owning GitHub registry boundary. */
export function resolveOpenShellRepositoryBinding(
  registry: GitHubRepositoryRegistry | undefined,
  { namespaceId, binding, source }: Parameters<ResolveStagedRepositoryBinding>[0],
): string | undefined {
  return resolveGitHubAdmittedRepository(registry, namespaceId, binding, source);
}

/** Qualify Installation limits using only GitHub identities in this authorized Source. */
function applyInstallationCeiling(
  selected: RepositoryNetworkPolicyCeiling,
  ceiling: RepositoryNetworkPolicyCeiling,
): RepositoryNetworkPolicyCeiling {
  return selected.flatMap((repository) => {
    const configured = ceiling.filter((limit) =>
      matchesConfiguredGitHubRepository(limit, repository),
    );
    if (!configured.length) {
      return [];
    }
    return [
      {
        repository: repository.repository,
        access: configured.every(({ access }) => access === "write") ? repository.access : "read",
      },
    ];
  });
}

export function openShellRepositorySourceCeiling(
  registry: GitHubRepositoryRegistry,
  input: OpenShellRepositorySourceSelection,
): RepositoryNetworkPolicyCeiling {
  try {
    return applyInstallationCeiling(selectedSourceRepositories(registry, input), input.ceiling);
  } catch {
    return [];
  }
}

export function prepareOpenShellRepositorySource(
  registry: GitHubRepositoryRegistry,
  {
    namespaceId,
    access,
    bindings,
    ceiling,
  }: Parameters<NonNullable<ControllerOptions["prepareStagedRepositorySource"]>>[0],
): ReturnType<NonNullable<ControllerOptions["prepareStagedRepositorySource"]>> {
  try {
    const selected = resolveSelectedRepositoryScope(registry, namespaceId, bindings);
    const contents = selected.permissions.contents;
    if (selected.nativeGit !== "v1" || (contents !== "read" && contents !== "write")) {
      return undefined;
    }
    const requested = access.repositories.flatMap(({ repositoryRef, access: level }) => {
      const repository = registry.repositories.find(
        (entry) => entry.repositoryRef === repositoryRef,
      );
      if (!repository || !level) {
        return [];
      }
      const limit = repositoryNetworkLimitForSelection(ceiling, repository.repository, true);
      if (!limit || (level === "write" && (contents !== "write" || limit.access !== "write"))) {
        return [];
      }
      return [{ repository, limit, access: level }];
    });
    if (requested.length !== bindings.length || requested.length !== access.repositories.length) {
      return undefined;
    }
    // GitHub takes one permission map for the entire selection. The Sandbox
    // continues to enforce each repository's individual read and write rules.
    const write = requested.some(({ access }) => access === "write");
    const publish = requested.some(
      ({ repository, access }) =>
        access === "write" &&
        selected.scopedRest.some(
          (rule) => rule.repository === repository.repository && rule.createPullRequests,
        ),
    );
    const permissions = {
      metadata: "read",
      contents: write ? "write" : "read",
      ...(write && selected.permissions.workflows === "write" && { workflows: "write" }),
      ...(publish && { pull_requests: "write" }),
    };
    return {
      appId: registry.appId,
      installationId: registry.githubInstallationId,
      permissions,
      resolveGrants(source) {
        if (!isDeepStrictEqual(source.scope.permissions, permissions)) {
          return undefined;
        }
        const verified = selectedSourceRepositories(registry, {
          namespaceId,
          source,
          bindings,
          ceiling,
        });
        if (
          source.scope.repositories.length !== requested.length ||
          verified.length !== requested.length
        ) {
          return undefined;
        }
        const grants = requested.flatMap(({ repository, limit, access }) => {
          const match = source.scope.repositories.find(
            (entry) =>
              matchesConfiguredGitHubRepository(repository, entry) &&
              matchesConfiguredGitHubRepository(limit, entry),
          );
          return match ? [{ repository: match.repository.toLowerCase(), access }] : [];
        });
        return grants.length === requested.length ? grants : undefined;
      },
    };
  } catch {
    return undefined;
  }
}

/** Verify Source + grants against the Namespace registry and resolve PR-eligible repositories. */
export function resolveStagedRepositoryEligibility(
  registry: GitHubRepositoryRegistry | undefined,
  input: OpenShellRepositorySourceSelection & {
    readonly grants: readonly RepositoryNetworkGrant[];
  },
): { readonly pullRequestRepositories: readonly string[] } | undefined {
  if (!registry || !input.grants.length) {
    return undefined;
  }
  const { namespaceId, source, bindings, grants } = input;
  const scope = resolveSelectedRepositoryScope(registry, namespaceId, bindings);
  const selected = applyInstallationCeiling(
    selectedSourceRepositories(registry, input, scope),
    input.ceiling,
  );
  if (
    !grants.every((grant) =>
      selected.some(
        ({ repository, access }) =>
          repository === grant.repository.toLowerCase() &&
          (access === "write" || grant.access === "read"),
      ),
    )
  ) {
    return undefined;
  }
  if (source.scope.permissions.pull_requests !== "write") {
    return { pullRequestRepositories: [] };
  }
  // Registry policy can use a short name. The request must use GitHub's verified full name.
  const scopedRest = scope.scopedRest.flatMap((authority) => {
    const verified = selected.find((entry) => matchesConfiguredGitHubRepository(authority, entry));
    return verified ? [{ ...authority, repository: verified.repository }] : [];
  });
  // A PR body can name a private fork head covered by the shared installation token.
  const authority = restrictRepositoryPullRequestCreation(
    scopedRest,
    source.scope.repositories,
    grants,
  );
  const pullRequestRepositories = repositoryGitRestOperations(grants, authority).flatMap(
    ({ repository, pull_requests }) => (pull_requests === "write" ? [repository] : []),
  );
  return { pullRequestRepositories };
}

/** Revalidate the Source and saved Agent grants against the currently selected Namespace registry. */
export function admitOpenShellRepositoryCredentials(
  registry: GitHubRepositoryRegistry | undefined,
  input: OpenShellRepositorySourceSelection & {
    readonly grants: readonly RepositoryNetworkGrant[];
  },
): ReturnType<NonNullable<ControllerOptions["repositoryCredentialAdmission"]>> {
  try {
    const eligibility = resolveStagedRepositoryEligibility(registry, input);
    if (!eligibility) {
      return undefined;
    }
    const { grants } = input;
    const gitRequests = openShellRepositoryCredentialRequests(grants);
    const publicNetworkRequests = grants.map(({ repository }) =>
      openShellRepositoryMetadataRequest(repository),
    );
    const publication = eligibility.pullRequestRepositories.map((repository) =>
      githubPullRequestCreationRequest(repository),
    );
    return {
      credentialRequests: [...gitRequests, ...publication].map(githubCredentialRule),
      publicNetworkRequests,
    };
  } catch {
    return undefined;
  }
}

/** Every frozen Git and publication route must still be approved. Newly eligible
 * publication routes do not change an existing revision. */
export function stagedRepositoryRequestsApproved(
  policy: NonNullable<AgentRevision["credentialDeployment"]>,
  bindingRef: string,
  matches: readonly CredentialInjectionRule[] | undefined,
): boolean {
  const injections = policy.injectionPolicies.filter((entry) => entry.bindingRef === bindingRef);
  const frozen = injections[0]?.allowedRequests ?? [];
  const isGit = ({ host, ports }: DeploymentRequestMatch) =>
    host.toLowerCase() === "github.com" && ports.some(({ from, to }) => from <= 443 && 443 <= to);
  if (injections.length !== 1 || !matches?.some(isGit)) {
    return false;
  }
  const approved = matches.filter(
    (request) => isGit(request) || frozen.some((saved) => isDeepStrictEqual(saved, request)),
  );
  const requestedNetwork = frozen.map(injectionRequestMatch);
  const network = policy.networkAccessPolicy.allowed.filter(
    (request) =>
      isGit(request) || requestedNetwork.some((saved) => isDeepStrictEqual(saved, request)),
  );
  return isDeepStrictEqual(frozen, approved) && isDeepStrictEqual(network, requestedNetwork);
}
