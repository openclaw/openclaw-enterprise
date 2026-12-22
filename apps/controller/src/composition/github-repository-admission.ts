import { isDeepStrictEqual } from "node:util";
import {
  ANY_EXECUTABLE,
  injectionRequestMatch,
  isCanonicalRepositoryGrantList,
  isRepositoryTokenSource,
  readSourceRepositoryCeiling,
  SOURCE_REPOSITORIES_CONFIG_KEY,
  sandboxDeploymentNetworkRequests,
  sandboxNetworkGrantsWithinCeiling,
  type AdmittedRepositoryBinding,
  type AgentRevision,
  type CredentialInjectionRule,
  type DeploymentRequestMatch,
  type GitHubAppInstallationCredentialSource,
  type RepositoryNetworkGrant,
  type RepositoryNetworkPolicyCeiling,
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
  requireGitHubApp,
  resolveSelectedRepositoryScope,
  type GitHubRepositoryRegistry,
  GITHUB_CLI,
} from "../drivers/repo/github/access/registry.ts";
import {
  isGitHubAppSourceScopeCurrent,
  qualifyGitHubAppSourceScopeWithCeiling,
} from "../connections/github-app-enrollment.ts";
import { OpenShellSandboxDriver } from "../drivers/sandbox/openshell/driver.ts";
import { StrandsBoxSandboxDriver } from "../drivers/sandbox/strands-box/driver.ts";
import {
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
  if (source.type === "static") {
    if (!registry || !isRepositoryTokenSource(source)) {
      return undefined;
    }
    try {
      const selected = resolveSelectedRepositoryScope(registry, namespaceId, [binding]);
      return selected.credentialSource === source.id
        ? selected.repositories[0]?.repository
        : undefined;
    } catch {
      return undefined;
    }
  }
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

type StagedRepositorySourceInput = Parameters<
  NonNullable<ControllerOptions["stagedRepositoryCeiling"]>
>[0];

function repositoryTokenCeiling(
  registry: GitHubRepositoryRegistry,
  { namespaceId, source, bindings, ceiling }: StagedRepositorySourceInput,
): RepositoryNetworkPolicyCeiling {
  if (
    source.type !== "static" ||
    source.namespaceId !== namespaceId ||
    source.state !== "ready" ||
    !isRepositoryTokenSource(source)
  ) {
    return [];
  }
  const selected = resolveSelectedRepositoryScope(registry, namespaceId, bindings);
  const configured = source.config[SOURCE_REPOSITORIES_CONFIG_KEY];
  const contents = selected.permissions.contents;
  if (
    selected.credentialSource !== source.id ||
    selected.nativeGit !== "v1" ||
    !configured ||
    (contents !== "read" && contents !== "write")
  ) {
    return [];
  }
  const available = readSourceRepositoryCeiling(configured);
  return selected.repositories.flatMap(({ repository }) => {
    const sourceGrant = available.find((entry) => entry.repository === repository);
    const limit = repositoryNetworkLimitForSelection(ceiling, repository, false);
    if (!sourceGrant || !limit) {
      return [];
    }
    return [
      {
        repository,
        access:
          sourceGrant.access === "write" && limit.access === "write" && contents === "write"
            ? ("write" as const)
            : ("read" as const),
      },
    ];
  });
}

export function githubRepositorySourceCeiling(
  registry: GitHubRepositoryRegistry,
  input: StagedRepositorySourceInput,
): RepositoryNetworkPolicyCeiling {
  try {
    const { source } = input;
    return source.type === "static"
      ? repositoryTokenCeiling(registry, input)
      : applyInstallationCeiling(
          selectedSourceRepositories(registry, { ...input, source }),
          input.ceiling,
        );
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
    const sourceId = selected.credentialSource;
    if (sourceId !== undefined) {
      return {
        sourceId,
        resolveGrants(source: StagedRepositorySourceInput["source"]) {
          const allowed = repositoryTokenCeiling(registry, {
            namespaceId,
            source,
            bindings,
            ceiling,
          });
          const grants = requested
            .map(({ repository, access }) => ({
              repository: repository.repository,
              access,
            }))
            .sort((a, b) => (a.repository < b.repository ? -1 : 1));
          return grants.every((grant) =>
            allowed.some(
              (entry) =>
                entry.repository === grant.repository &&
                (entry.access === "write" || entry.access === grant.access),
            ),
          )
            ? grants
            : undefined;
        },
      };
    }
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
          ...requireGitHubApp(registry),
          repositories: selected.repositories,
          permissions,
        },
        ceiling,
      ),
      resolveGrants(source: StagedRepositorySourceInput["source"]) {
        if (
          source.type !== "github-app-installation" ||
          !isDeepStrictEqual(source.scope.permissions, permissions)
        ) {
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
      readonly metadataRepositories: readonly string[];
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
  const eligibleApiRepositories = (permission: "metadata" | "actions" | "checks" | "statuses") => {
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
    metadataRepositories: eligibleApiRepositories("metadata"),
    checksRepositories,
    statusesRepositories,
    actionsRepositories,
    pullRequestRepositories,
    issueRepositories: issues ? operations.map(({ repository }) => repository) : [],
  };
}

/** Both managed Sandboxes admit GitHub requests from the same repository policy. */
export function admitGitHubRepositoryCredentials(
  registry: GitHubRepositoryRegistry | undefined,
  input: Parameters<NonNullable<ControllerOptions["repositoryCredentialAdmission"]>>[0],
): ReturnType<NonNullable<ControllerOptions["repositoryCredentialAdmission"]>> {
  try {
    const sandbox = input.sandbox;
    if (
      (!(sandbox instanceof OpenShellSandboxDriver) &&
        !(sandbox instanceof StrandsBoxSandboxDriver && sandbox.managedNamespace)) ||
      !isCanonicalRepositoryGrantList(input.grants) ||
      input.grants.some(
        ({ apiLimits }) =>
          (apiLimits?.issues !== undefined && apiLimits.issues !== "none") ||
          (apiLimits?.pull_requests !== undefined && apiLimits.pull_requests !== "none"),
      )
    ) {
      return undefined;
    }
    const { source } = input;
    if (source.type === "static") {
      if (!registry || !(sandbox instanceof OpenShellSandboxDriver)) {
        return undefined;
      }
      const allowed = repositoryTokenCeiling(registry, input);
      if (
        !input.grants.length ||
        input.grants.length !== input.bindings.length ||
        input.grants.some(
          (grant) =>
            grant.apiLimits !== undefined ||
            !allowed.some(
              (entry) =>
                entry.repository === grant.repository &&
                (entry.access === "write" || entry.access === grant.access),
            ),
        )
      ) {
        return undefined;
      }
      return {
        repositoryAccess: input.grants.map(({ repository, access }) => ({
          repository,
          access,
          operations: [],
        })),
        credentialRequests: githubRepositoryGitRequests(input.grants).map(githubCredentialRule),
        publicRepositoryMetadataRequests: [],
      };
    }
    const eligibility = resolveStagedRepositoryEligibility(registry, { ...input, source });
    if (!eligibility) {
      return undefined;
    }
    // The opt-out affects admission. Rechecking a frozen revision must never add grants.
    const actionsRepositories =
      input.enforceAdmissionOptOut === false || sandbox.deploymentNetworkGrantsEnabled
        ? eligibility.actionsRepositories
        : [];
    const actionsBinary = sandbox instanceof OpenShellSandboxDriver ? GITHUB_CLI : ANY_EXECUTABLE;
    const checkStatusScope = (repository: string) => ({
      checks: eligibility.checksRepositories.includes(repository.toLowerCase()),
      statuses: eligibility.statusesRepositories.includes(repository.toLowerCase()),
    });
    // Issue routes also change pull requests, so both write subtrees need pull request
    // creation on every repository, and only where reads are admitted.
    const subtrees =
      eligibility.reads.length > 0 &&
      eligibility.pullRequestRepositories.length === input.grants.length;
    // Checks and commit statuses share routes. Keep the distinct grant decisions.
    const repositoryAccess = input.grants.map(({ repository, access }) => {
      const { checks, statuses } = checkStatusScope(repository);
      const operations = [
        ...(eligibility.reads.length > 0 ? ["read issues", "read pull requests"] : []),
        ...(actionsRepositories.includes(repository) ? ["read Actions logs"] : []),
        ...(checks ? ["read checks"] : []),
        ...(statuses ? ["read commit statuses"] : []),
      ];
      if (eligibility.issueRepositories.includes(repository)) {
        operations.push("create issues");
        if (subtrees) {
          operations.push("update issues");
        }
      }
      if (eligibility.pullRequestRepositories.includes(repository)) {
        operations.push("create pull requests");
        if (subtrees) {
          operations.push("update pull requests", "request pull request merges");
        }
      }
      return { repository, access, operations };
    });
    const credentialRequests = [
      // The metadata GET is already first in the network policy. Bind only its verified slug.
      ...eligibility.metadataRepositories.map(githubRepositoryMetadataRequest),
      ...githubRepositoryGitRequests(input.grants),
      ...eligibility.pullRequestRepositories.flatMap((repository) => [
        githubPullRequestCreationRequest(repository),
        ...(subtrees ? githubRepositoryWriteRequests(repository, "pulls") : []),
      ]),
      ...eligibility.issueRepositories.flatMap((repository) => [
        githubIssueCreationRequest(repository),
        ...(subtrees ? githubRepositoryWriteRequests(repository, "issues") : []),
      ]),
      ...eligibility.reads,
      ...input.grants.flatMap(({ repository }) =>
        githubCheckStatusReadRequests("repos", repository, checkStatusScope(repository)),
      ),
      // GitHub's pagination links name the repository by numeric ID.
      ...source.scope.repositories
        .filter(({ repository }) =>
          input.grants.some((grant) => grant.repository === repository.toLowerCase()),
        )
        .sort((a, b) =>
          a.repositoryId < b.repositoryId ? -1 : a.repositoryId > b.repositoryId ? 1 : 0,
        )
        .flatMap(({ repository, repositoryId }) =>
          githubCheckStatusReadRequests("repositories", repositoryId, checkStatusScope(repository)),
        ),
      ...actionsRepositories.flatMap((repository) =>
        githubActionsReadRequests(repository, actionsBinary),
      ),
    ].map(githubCredentialRule);
    return {
      repositoryAccess,
      credentialRequests,
      publicRepositoryMetadataRequests: publicRepositoryMetadataRequests(input.grants),
      ...(actionsRepositories.length > 0 && {
        deploymentNetworkGrants: githubActionsDownloadGrants(actionsBinary),
      }),
    };
  } catch {
    return undefined;
  }
}

export function publicRepositoryMetadataRequests(grants: readonly RepositoryNetworkGrant[]) {
  return grants.map(({ repository }) => githubRepositoryMetadataRequest(repository));
}

/** Recheck the frozen routes before Worker recovery and before every token renewal. */
export function stagedRepositoryAccessApproved(
  revision: Readonly<AgentRevision>,
  bindingRef: string,
  admitted: ReturnType<typeof admitGitHubRepositoryCredentials>,
): boolean {
  return (
    revision.credentialDeployment !== undefined &&
    admitted !== undefined &&
    stagedRepositoryRequestsApproved(
      revision.credentialDeployment,
      bindingRef,
      admitted.credentialRequests,
    ) &&
    sandboxNetworkGrantsWithinCeiling(
      sandboxDeploymentNetworkRequests(revision.sandboxPolicy?.deploymentGrants ?? []),
      sandboxDeploymentNetworkRequests(admitted.deploymentNetworkGrants ?? []),
    )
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
  const bindings = policy.bindings.filter((entry) => entry.bindingRef === bindingRef);
  const frozen = bindings[0]?.injectionPolicy.allowedRequests ?? [];
  if (bindings.length !== 1 || !frozenRepositoryRequestsApproved(frozen, matches)) {
    return false;
  }

  // A direct Source may share github.com with Git. Exclude only its exact
  // requests, and only when their paths are disjoint from every Git route.
  const direct = policy.bindings
    .filter(({ consumer }) => consumer.kind === "credential_source")
    .flatMap(({ injectionPolicy: { allowedRequests } }) =>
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
