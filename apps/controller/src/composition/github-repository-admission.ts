import { isDeepStrictEqual } from "node:util";
import {
  injectionRequestMatch,
  isCanonicalRepositoryGrantList,
  sandboxDeploymentNetworkRequests,
  sandboxNetworkGrantsWithinCeiling,
  type AdmittedRepositoryBinding,
  type AgentRevision,
  type CredentialInjectionRule,
  type DeploymentRequestMatch,
  type GitHubAppInstallationCredentialSource,
  type RepositoryNetworkGrant,
  type RepositoryNetworkPolicyCeiling,
  type SandboxDeploymentNetworkGrant,
} from "@openclaw-enterprise/contracts";
import {
  repositoryNetworkLimitForSelection,
  type ControllerOptions,
  type ResolveStagedRepositoryBinding,
} from "@openclaw-enterprise/occ";
import {
  repositoryGitRestOperations,
  restrictRepositoryPullRequestCreation,
} from "../drivers/repo/access/delivery.ts";
import { githubActionsDownloadGrants } from "../drivers/repo/github/actions-downloads.ts";
import {
  githubCredentialRule,
  githubActionsReadRequests,
  githubCheckStatusReadRequests,
  githubRepositoryGitRequests,
  githubPullRequestCreationRequest,
  githubIssueCreationRequest,
  githubRepositoryWriteRequests,
  githubRepositoryMetadataRequest,
  githubRepositoryReadRequests,
  matchesConfiguredGitHubRepository,
  resolveGitHubAdmittedRepository,
  resolveSelectedRepositoryScope,
  type GitHubRepositoryRegistry,
  type GitHubRepositoryRequestScope,
} from "../drivers/repo/github/access/registry.ts";
import {
  isGitHubAppSourceScopeCurrent,
  qualifyGitHubAppSourceScopeWithCeiling,
} from "../connections/github-app-enrollment.ts";
import { OpenShellSandboxDriver } from "../drivers/sandbox/openshell/driver.ts";
import { StrandsBoxSandboxDriver } from "../drivers/sandbox/strands-box/driver.ts";
import { openShellRepositoryRequestScope } from "../drivers/sandbox/openshell/repository-admission.ts";
import { strandsBoxRepositoryRequestScope } from "../drivers/sandbox/strands-box/repository-admission.ts";
import {
  currentRepositoryRequest,
  frozenRepositoryRequestsApproved,
  isGitHubHttps,
} from "../drivers/credential-proxy/openshell/repository-requests.ts";
import { openShellCredentialPathsOverlap } from "../drivers/sandbox/openshell/credential-policy.ts";

type GitHubRepositorySourceSelection = {
  readonly namespaceId: string;
  readonly source: Readonly<GitHubAppInstallationCredentialSource>;
  readonly bindings: readonly AdmittedRepositoryBinding[];
  readonly ceiling: RepositoryNetworkPolicyCeiling;
};

function selectedSourceRepositories(
  registry: GitHubRepositoryRegistry,
  { namespaceId, source, bindings, ceiling }: GitHubRepositorySourceSelection,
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
export function resolveGitHubRepositorySourceBinding(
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

export function githubRepositorySourceCeiling(
  registry: GitHubRepositoryRegistry,
  input: GitHubRepositorySourceSelection,
): RepositoryNetworkPolicyCeiling {
  try {
    return applyInstallationCeiling(selectedSourceRepositories(registry, input), input.ceiling);
  } catch {
    return [];
  }
}

export function prepareGitHubRepositorySource(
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
    if (publish && selected.permissions.pull_requests !== "write") {
      // Do not request PR Write for the entire token when only a subset permits it.
      return undefined;
    }
    const issues = selected.createIssues && requested.every(({ access }) => access === "write");
    const hasApiEligibleRepo = access.repositories.some((selection) =>
      registry.repositories.some(
        (repository) =>
          repository.repositoryRef === selection.repositoryRef &&
          repository.namespaces.some(
            (policy) => policy.namespaceId === namespaceId && policy.apiLimits?.default !== "none",
          ),
      ),
    );
    const actions =
      (selected.permissions.actions === "read" || selected.permissions.actions === "write") &&
      hasApiEligibleRepo;
    const checks =
      (selected.permissions.checks === "read" || selected.permissions.checks === "write") &&
      hasApiEligibleRepo;
    const statuses =
      (selected.permissions.statuses === "read" || selected.permissions.statuses === "write") &&
      hasApiEligibleRepo;
    const permissions = {
      ...(actions && { actions: "read" }),
      ...(checks && { checks: "read" }),
      ...(statuses && { statuses: "read" }),
      ...(registry.repositoryReads && { issues: "read", pull_requests: "read" }),
      ...(issues && { issues: "write" }),
      metadata: "read",
      contents: write ? "write" : "read",
      ...(write && selected.permissions.workflows === "write" && { workflows: "write" }),
      ...(publish && { pull_requests: "write" }),
    };
    return {
      scope: qualifyGitHubAppSourceScopeWithCeiling(
        {
          appId: registry.appId,
          installationId: registry.githubInstallationId,
          repositories: selected.repositories,
          permissions,
        },
        ceiling,
      ),
      resolveGrants(source) {
        if (!isDeepStrictEqual(source.scope.permissions, permissions)) {
          return undefined;
        }
        const verified = selectedSourceRepositories(
          registry,
          {
            namespaceId,
            source,
            bindings,
            ceiling,
          },
          selected,
        );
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
        if (grants.length !== requested.length) {
          return undefined;
        }
        return grants.sort((a, b) =>
          a.repository < b.repository ? -1 : a.repository > b.repository ? 1 : 0,
        );
      },
    };
  } catch {
    return undefined;
  }
}

/** Verify Source + grants against the Namespace registry and resolve eligible GitHub requests. */
function resolveStagedRepositoryEligibility(
  registry: GitHubRepositoryRegistry | undefined,
  input: GitHubRepositorySourceSelection & {
    readonly grants: readonly RepositoryNetworkGrant[];
  },
):
  | {
      readonly pullRequestRepositories: readonly string[];
      readonly issueRepositories: readonly string[];
      readonly reads: readonly DeploymentRequestMatch[];
      readonly checksRepositories: readonly string[];
      readonly statusesRepositories: readonly string[];
      readonly actionsRepositories: readonly string[];
    }
  | undefined {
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
  const eligibleApiRepositories = (permission: "actions" | "checks" | "statuses") => {
    const sourceLevel = source.scope.permissions[permission];
    const scopeLevel = scope.permissions[permission];
    if (
      (sourceLevel !== "read" && sourceLevel !== "write") ||
      (scopeLevel !== "read" && scopeLevel !== "write")
    ) {
      return [];
    }
    return grants.flatMap((grant) => {
      const verified = source.scope.repositories.find(
        ({ repository }) => repository.toLowerCase() === grant.repository.toLowerCase(),
      );
      if (!verified || grant.apiLimits?.default === "none") {
        return [];
      }
      const eligible = bindings.some(({ repositoryRef }) => {
        const configured = registry.repositories.find(
          (entry) => entry.repositoryRef === repositoryRef,
        );
        const policy = configured?.namespaces.find((entry) => entry.namespaceId === namespaceId);
        return (
          configured !== undefined &&
          policy !== undefined &&
          policy.apiLimits?.default !== "none" &&
          matchesConfiguredGitHubRepository(configured, verified)
        );
      });
      return eligible ? [verified.repository.toLowerCase()] : [];
    });
  };
  const actionsRepositories = eligibleApiRepositories("actions");
  const checksRepositories = eligibleApiRepositories("checks");
  const statusesRepositories = eligibleApiRepositories("statuses");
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
  const operations = repositoryGitRestOperations(grants, authority);
  const pullRequestRepositories =
    source.scope.permissions.pull_requests === "write"
      ? operations.flatMap(({ repository, pull_requests }) =>
          pull_requests === "write" ? [repository] : [],
        )
      : [];
  const issues =
    scope.createIssues &&
    source.scope.permissions.issues === "write" &&
    source.scope.repositories.every(({ repository }) =>
      operations.some((op) => op.repository === repository.toLowerCase() && op.issues === "write"),
    );
  const members = source.scope.repositories;
  const readable = (resource: "issues" | "pull_requests") =>
    (source.scope.permissions[resource] === "read" ||
      source.scope.permissions[resource] === "write") &&
    members.every(({ repository }) =>
      operations.some(
        (op) => op.repository === repository.toLowerCase() && op[resource] !== "none",
      ),
    );
  const reads =
    registry.repositoryReads &&
    members.length === grants.length &&
    readable("issues") &&
    readable("pull_requests")
      ? [
          ...grants.flatMap(({ repository }) => githubRepositoryReadRequests("repos", repository)),
          ...members
            .map(({ repositoryId }) => repositoryId)
            .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
            .flatMap((repositoryId) => githubRepositoryReadRequests("repositories", repositoryId)),
        ]
      : [];
  return {
    reads,
    checksRepositories,
    statusesRepositories,
    actionsRepositories,
    pullRequestRepositories,
    issueRepositories: issues ? operations.map(({ repository }) => repository) : [],
  };
}

/** Admit GitHub authority once; the selected Driver supplies its supported request subjects and routes. */
export function admitGitHubRepositoryCredentials(
  registry: GitHubRepositoryRegistry | undefined,
  input: Parameters<NonNullable<ControllerOptions["repositoryCredentialAdmission"]>>[0],
): ReturnType<NonNullable<ControllerOptions["repositoryCredentialAdmission"]>> {
  try {
    const sandbox = input.sandbox;
    let scope: GitHubRepositoryRequestScope | undefined;
    if (sandbox instanceof OpenShellSandboxDriver) {
      scope = openShellRepositoryRequestScope(sandbox, input.enforceAdmissionOptOut);
    } else if (sandbox instanceof StrandsBoxSandboxDriver) {
      scope = strandsBoxRepositoryRequestScope(sandbox, input.enforceAdmissionOptOut);
    }
    if (
      !scope ||
      !isCanonicalRepositoryGrantList(input.grants) ||
      input.grants.some(
        ({ apiLimits }) =>
          (apiLimits?.issues !== undefined && apiLimits.issues !== "none") ||
          (apiLimits?.pull_requests !== undefined && apiLimits.pull_requests !== "none"),
      )
    ) {
      return undefined;
    }
    const eligibility = resolveStagedRepositoryEligibility(registry, input);
    if (!eligibility) {
      return undefined;
    }
    const api = scope.api;
    const downloads = scope.downloads;
    const checkStatusScope = (repository: string) => ({
      checks: eligibility.checksRepositories.includes(repository.toLowerCase()),
      statuses: eligibility.statusesRepositories.includes(repository.toLowerCase()),
    });
    // Issue routes also change pull requests, so both write subtrees need pull request
    // creation on every repository, and only where reads are admitted.
    const subtrees =
      eligibility.reads.length > 0 &&
      eligibility.pullRequestRepositories.length === input.grants.length;
    const apiRequests = api
      ? [
          ...eligibility.pullRequestRepositories.flatMap((repository) => [
            githubPullRequestCreationRequest(repository, api.publication),
            ...(subtrees ? githubRepositoryWriteRequests(repository, "pulls", api.read) : []),
          ]),
          ...eligibility.issueRepositories.flatMap((repository) => [
            githubIssueCreationRequest(repository, api.read),
            ...(subtrees ? githubRepositoryWriteRequests(repository, "issues", api.read) : []),
          ]),
          ...eligibility.reads.map(({ host, ports, requestPolicy }) => ({
            ...api.read,
            host,
            ports,
            ...(requestPolicy && { requestPolicy }),
          })),
          ...input.grants.flatMap(({ repository }) =>
            githubCheckStatusReadRequests(
              "repos",
              repository,
              api.read,
              checkStatusScope(repository),
            ),
          ),
          // GitHub's pagination links name the repository by numeric ID.
          ...input.source.scope.repositories
            .filter(({ repository }) =>
              input.grants.some((grant) => grant.repository === repository.toLowerCase()),
            )
            .sort((a, b) =>
              a.repositoryId < b.repositoryId ? -1 : a.repositoryId > b.repositoryId ? 1 : 0,
            )
            .flatMap(({ repository, repositoryId }) =>
              githubCheckStatusReadRequests(
                "repositories",
                repositoryId,
                api.read,
                checkStatusScope(repository),
              ),
            ),
          ...(downloads
            ? eligibility.actionsRepositories.flatMap((repository) =>
                githubActionsReadRequests(repository, downloads),
              )
            : []),
        ]
      : [];
    const deploymentNetworkGrants =
      eligibility.actionsRepositories.length && downloads
        ? githubActionsDownloadGrants(downloads)
        : [];
    return {
      credentialRequests: [
        ...githubRepositoryGitRequests(input.grants, scope.git),
        ...apiRequests,
      ].map(githubCredentialRule),
      publicNetworkRequests: api
        ? input.grants.map(({ repository }) =>
            githubRepositoryMetadataRequest(repository, api.metadata),
          )
        : [],
      ...(deploymentNetworkGrants.length && { deploymentNetworkGrants }),
    };
  } catch {
    return undefined;
  }
}

/** Retained OpenShell Actions download grants pinned to `gh` remain within `/**` approval. */
export function stagedRepositoryDownloadGrantsApproved(
  saved: readonly SandboxDeploymentNetworkGrant[],
  admitted: readonly SandboxDeploymentNetworkGrant[] | undefined,
): boolean {
  return sandboxNetworkGrantsWithinCeiling(
    sandboxDeploymentNetworkRequests(saved).map(currentRepositoryRequest),
    sandboxDeploymentNetworkRequests(admitted ?? []),
  );
}

/** Every frozen Git and publication route must still be approved. Newly eligible
 * publication routes do not change an existing revision. A revision admitted before every
 * process could use the Git routes names one request per Git executable, so the frozen and
 * admitted requests are compared by destination. */
export function stagedRepositoryRequestsApproved(
  policy: NonNullable<AgentRevision["credentialDeployment"]>,
  bindingRef: string,
  matches: readonly CredentialInjectionRule[] | undefined,
): boolean {
  const injections = policy.injectionPolicies.filter((entry) => entry.bindingRef === bindingRef);
  const frozen = injections[0]?.allowedRequests ?? [];
  if (injections.length !== 1 || !frozenRepositoryRequestsApproved(frozen, matches)) {
    return false;
  }

  // A direct Source may share github.com with Git. Exclude only its exact
  // requests, and only when their paths are disjoint from every Git route.
  const directBindings = new Set(
    policy.bindings
      .filter(({ consumer }) => consumer.kind === "credential_source")
      .map(({ bindingRef }) => bindingRef),
  );
  const direct = policy.injectionPolicies
    .filter(({ bindingRef }) => directBindings.has(bindingRef))
    .flatMap(({ allowedRequests }) =>
      allowedRequests.filter(isGitHubHttps).map(injectionRequestMatch),
    );
  const git = frozen.filter(isGitHubHttps);
  for (const { requestPolicy, ports } of direct) {
    if (
      requestPolicy?.type !== "http" ||
      ports.length !== 1 ||
      ports[0]?.from !== 443 ||
      ports[0].to !== 443 ||
      git.some(
        (rule) =>
          !rule.requestPolicy ||
          openShellCredentialPathsOverlap(requestPolicy.path, rule.requestPolicy.path),
      )
    ) {
      return false;
    }
  }

  const requestedNetwork = frozen.map(injectionRequestMatch);
  const network = policy.networkAccessPolicy.allowed.filter(
    (request) =>
      (isGitHubHttps(request) && !direct.some((saved) => isDeepStrictEqual(saved, request))) ||
      requestedNetwork.some((saved) => isDeepStrictEqual(saved, request)),
  );
  return isDeepStrictEqual(network, requestedNetwork);
}
