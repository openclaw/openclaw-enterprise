import { isDeepStrictEqual } from "node:util";
import {
  ANY_EXECUTABLE,
  injectionRequestMatch,
  pathCovered,
  type AdmittedRepositoryBinding,
  type AgentRevision,
  type CredentialInjectionRule,
  type DeploymentPolicy,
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

import type { OpenShellCredentialProxyDriver } from "../drivers/credential-proxy/openshell/driver.ts";
import { openShellRepositoryCredentialRequests } from "../drivers/credential-proxy/openshell/repository-policy.ts";
import {
  repositoryGitRestOperations,
  restrictRepositoryPullRequestCreation,
} from "../drivers/repo/access/delivery.ts";
import {
  githubCredentialRule,
  githubPullRequestCreationRequest,
  githubIssueCreationRequest,
  githubRepositoryReadRequests,
  matchesConfiguredGitHubRepository,
  resolveGitHubAdmittedRepository,
  resolveSelectedRepositoryScope,
  type GitHubRepositoryRegistry,
} from "../drivers/repo/github/access/registry.ts";
import { OpenShellSandboxDriver } from "../drivers/sandbox/openshell/driver.ts";
import {
  compileOpenShellCredentialPolicy,
  OPEN_SHELL_UNSUPPORTED_CREDENTIAL_POLICY,
  openShellCredentialPathsOverlap,
  openShellCredentialMethodLimits,
} from "../drivers/sandbox/openshell/credential-policy.ts";
import { OpenShellSandboxConfigurationFailure } from "../drivers/sandbox/openshell/errors.ts";
import { openShellRepositoryMetadataRequest } from "../drivers/sandbox/openshell/git-network-policy.ts";
import { openShellNetworkRouteMayOverlap } from "../drivers/sandbox/openshell/policy.ts";
import {
  isGitHubAppSourceScopeCurrent,
  qualifyGitHubAppSourceScopeWithCeiling,
} from "../connections/github-app-enrollment.ts";

// OpenShell selects a credential by endpoint path, so two direct bindings on the same host and
// port need disjoint paths. Identify bindings only by their saved environment variable names so
// a deployer with operate-only Source access never learns Source display names or Template hosts.
function directRouteOverlapReason(policy: DeploymentPolicy): string | undefined {
  const direct = policy.bindings
    .filter(({ consumer }) => consumer.kind === "credential_source")
    .map(({ bindingRef, projection }) => ({
      environment: projection.environment,
      requests: (
        policy.injectionPolicies.find((entry) => entry.bindingRef === bindingRef)
          ?.allowedRequests ?? []
      ).flatMap(({ host, ports, requestPolicy }) => {
        const port = ports[0]?.from;
        return port !== undefined &&
          ports.length === 1 &&
          ports[0]?.to === port &&
          requestPolicy?.type === "http"
          ? [{ host: host.toLowerCase(), port, path: requestPolicy.path }]
          : [];
      }),
    }));
  for (let index = 1; index < direct.length; index += 1) {
    const current = direct[index]!;
    for (let earlierIndex = 0; earlierIndex < index; earlierIndex += 1) {
      const earlier = direct[earlierIndex]!;
      if (
        current.requests.some((request) =>
          earlier.requests.some(
            (other) =>
              request.host === other.host &&
              request.port === other.port &&
              openShellCredentialPathsOverlap(request.path, other.path),
          ),
        )
      ) {
        return `The direct credential Sources bound to ${earlier.environment} and ${current.environment} approve overlapping paths on the same host and port. Make their Template paths disjoint or remove one binding.`;
      }
    }
  }
  return undefined;
}

// The compile refuses a credential route that an Installation default network rule may reach,
// unless the model route owns that host and port; name the direct route it refused for that.
function directRouteDefaultsReason(
  policy: DeploymentPolicy,
  defaults: unknown,
): string | undefined {
  const requests = (kind: "model" | "credential_source") =>
    policy.bindings
      .filter(({ consumer }) => consumer.kind === kind)
      .flatMap(({ bindingRef, projection }) =>
        (
          policy.injectionPolicies.find((entry) => entry.bindingRef === bindingRef)
            ?.allowedRequests ?? []
        ).map(({ host, ports }) => ({
          environment: projection.environment,
          host: host.toLowerCase(),
          port: ports[0]?.from ?? 0,
        })),
      );
  const model = requests("model");
  const reached = requests("credential_source").find(
    ({ host, port }) =>
      !model.some((route) => route.host === host && route.port === port) &&
      openShellNetworkRouteMayOverlap(defaults, { host, port }),
  );
  return (
    reached &&
    `An Installation default network rule already reaches a destination that the direct credential Source bound to ${reached.environment} approves. Remove that destination from the Source's Template, or ask an Installation administrator to remove it from the Sandbox defaults.`
  );
}

// The OpenShell Sandbox adds a node enrollment rule for the Workspace route's host and port, on
// every path unless the route is inspected, so a direct route there is admitted but never
// confirmed ready. Refuse that host and port whatever the Template path, naming the binding.
function directRouteWorkspaceReason(
  policy: DeploymentPolicy,
  gatewayEndpoint: string | undefined,
): string | undefined {
  if (gatewayEndpoint === undefined) {
    return undefined;
  }
  let endpoint: URL;
  try {
    endpoint = new URL(gatewayEndpoint);
  } catch {
    return undefined;
  }
  const host = endpoint.hostname.toLowerCase();
  const port =
    endpoint.port === ""
      ? endpoint.protocol === "ws:" || endpoint.protocol === "http:"
        ? 80
        : 443
      : Number(endpoint.port);
  for (const binding of policy.bindings) {
    if (binding.consumer.kind !== "credential_source") {
      continue;
    }
    const requests =
      policy.injectionPolicies.find((entry) => entry.bindingRef === binding.bindingRef)
        ?.allowedRequests ?? [];
    if (
      requests.some(
        (request) =>
          request.host.toLowerCase() === host &&
          request.ports.some(({ from, to }) => from <= port && port <= to),
      )
    ) {
      return `The direct credential Source bound to ${binding.projection.environment} approves the Installation's Workspace route host and port. Remove that destination from its Template or remove the binding.`;
    }
  }
  return undefined;
}

/** Qualify the installed native pair against the complete admitted deployment policy. */
export function supportsOpenShellCredentialDeployment({
  sandbox,
  proxy,
  policy,
  gatewayEndpoint,
  explain,
}: {
  sandbox: OpenShellSandboxDriver;
  proxy: OpenShellCredentialProxyDriver;
  policy: DeploymentPolicy;
  gatewayEndpoint?: string | undefined;
  explain?: ((reason: string) => void) | undefined;
}): boolean {
  try {
    const defaults = sandbox.admitNetworkPolicy([], 1).defaults;
    let credentialRoutes: ReturnType<typeof compileOpenShellCredentialPolicy>["credentialRoutes"];
    try {
      ({ credentialRoutes } = compileOpenShellCredentialPolicy(
        policy,
        defaults,
        proxy.nativeSourceOwner,
      ));
    } catch {
      const reason =
        directRouteOverlapReason(policy) ?? directRouteDefaultsReason(policy, defaults);
      if (reason !== undefined) {
        explain?.(reason);
      }
      return false;
    }
    // OCC already intersected the requests with each Source Template. In OpenShell
    // a denial wins across endpoints, so a narrower HEAD grant could be ineffective.
    // Refuse that conflict on admission. Withdrawal must still compile saved policies.
    for (const route of credentialRoutes) {
      const { deny_rules } = openShellCredentialMethodLimits(route);
      if (
        deny_rules &&
        credentialRoutes.some(
          (grant) =>
            grant.protocol === "rest" &&
            grant.binding.bindingRef === route.binding.bindingRef &&
            grant.binary === route.binary &&
            grant.host.toLowerCase() === route.host.toLowerCase() &&
            grant.port === route.port &&
            grant.rules.some(({ allow }) => allow.method === "HEAD") &&
            deny_rules.some((deny) => pathCovered(grant.path, deny.path)),
        )
      ) {
        return false;
      }
    }
    const workspaceReason = directRouteWorkspaceReason(policy, gatewayEndpoint);
    if (workspaceReason !== undefined) {
      explain?.(workspaceReason);
      return false;
    }
    // TODO(1.0 strict policy): require HTTPS when native support is available.
    return true;
  } catch (error) {
    // A named compile refusal tells the operator what to change; the generic one does not.
    if (
      error instanceof OpenShellSandboxConfigurationFailure &&
      error.message !== OPEN_SHELL_UNSUPPORTED_CREDENTIAL_POLICY
    ) {
      explain?.(error.message);
    }
    return false;
  }
}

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
    if (publish && selected.permissions.pull_requests !== "write") {
      // Do not request PR Write for the entire token when only a subset permits it.
      return undefined;
    }
    const issues = selected.createIssues && requested.every(({ access }) => access === "write");
    const permissions = {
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
export function resolveStagedRepositoryEligibility(
  registry: GitHubRepositoryRegistry | undefined,
  input: OpenShellRepositorySourceSelection & {
    readonly grants: readonly RepositoryNetworkGrant[];
  },
):
  | {
      readonly pullRequestRepositories: readonly string[];
      readonly issueRepositories: readonly string[];
      readonly reads: readonly DeploymentRequestMatch[];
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
    pullRequestRepositories,
    issueRepositories: issues ? operations.map(({ repository }) => repository) : [],
  };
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
      credentialRequests: [
        ...gitRequests,
        ...publication,
        ...eligibility.issueRepositories.map((repository) =>
          githubIssueCreationRequest(repository, { binary: ANY_EXECUTABLE }),
        ),
        ...eligibility.reads,
      ].map(githubCredentialRule),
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
  const targetsGitHost = ({ host, ports }: DeploymentRequestMatch) =>
    host.toLowerCase() === "github.com" && ports.some(({ from, to }) => from <= 443 && 443 <= to);
  if (injections.length !== 1 || !matches?.some(targetsGitHost)) {
    return false;
  }
  const approved = matches.filter(
    (request) =>
      targetsGitHost(request) || frozen.some((saved) => isDeepStrictEqual(saved, request)),
  );
  if (!isDeepStrictEqual(frozen, approved)) {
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
      allowedRequests.filter(targetsGitHost).map(injectionRequestMatch),
    );
  const git = frozen.filter(targetsGitHost);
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
      (targetsGitHost(request) && !direct.some((saved) => isDeepStrictEqual(saved, request))) ||
      requestedNetwork.some((saved) => isDeepStrictEqual(saved, request)),
  );
  return isDeepStrictEqual(network, requestedNetwork);
}
