import {
  githubActionsLogRequests,
  githubActionsDownloadRequests,
  githubActionsReadRepositoryId,
  isGitHubActionsStorageRequest,
  githubCredentialRule,
  githubIssueCreationRequest,
  isGitHubIssueCreationRequest,
  githubPullRequestCreationRequest,
  matchesConfiguredGitHubRepository,
  resolveGitHubAdmittedRepository,
  resolveSelectedRepositoryScope,
  resolveGitHubRepositorySourceScope,
  type GitHubRepositoryRegistry,
} from "../drivers/repo/github/access/registry.ts";
import { isDeepStrictEqual } from "node:util";
import {
  pathCovered,
  injectionRequestMatch,
  type DeploymentPolicy,
  type AdmittedRepositoryBinding,
  type AgentRevision,
  type ConnectionTemplateVersion,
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

import { OpenShellCredentialProxyDriver } from "../drivers/credential-proxy/openshell/driver.ts";
import { openShellRepositoryCredentialRequests } from "../drivers/credential-proxy/openshell/repository-policy.ts";
import {
  repositoryGitRestOperations,
  restrictRepositoryCreation,
} from "../drivers/repo/access/delivery.ts";
import { validateGitHubFiniteInstallationScope } from "../drivers/repo/github/access/repository-grant.ts";
import { OpenShellSandboxDriver } from "../drivers/sandbox/openshell/driver.ts";
import {
  compileOpenShellCredentialPolicy,
  openShellCredentialPathsOverlap,
  openShellHostedPluginMethodLimits,
} from "../drivers/sandbox/openshell/credential-policy.ts";
import { openShellRepositoryMetadataRequest } from "../drivers/sandbox/openshell/git-network-policy.ts";
import { isGitHubAppSourceScopeCurrent } from "../drivers/token-service/github-app-source.ts";

function templateAllowsRouteMethod(
  template: ConnectionTemplateVersion,
  route: { readonly host: string; readonly port: number; readonly path: string },
  method: "HEAD",
): boolean {
  const routeHost = route.host.toLowerCase();
  if (template.mode === "static") {
    return template.destinations.some(
      ({ host, port, path, method: allowed }) =>
        host.toLowerCase() === routeHost &&
        port === route.port &&
        pathCovered(route.path, path) &&
        allowed === method,
    );
  }
  return template.destinations.some(
    ({ host, port, path, methods }) =>
      host.toLowerCase() === routeHost &&
      port === route.port &&
      pathCovered(route.path, path) &&
      (methods === undefined || methods.includes(method)),
  );
}

/** At reconciliation only classify the scoped repository requests. The Worker rechecks
 * current Source authority separately; other consumers retain their original admission. */
export function supportsOpenShellRepositorySubject(
  sandbox: unknown,
  proxy: unknown,
  policy: DeploymentPolicy,
): boolean {
  if (
    !(sandbox instanceof OpenShellSandboxDriver) ||
    !(proxy instanceof OpenShellCredentialProxyDriver) ||
    proxy.nativeSourceOwner ||
    sandbox.id !== proxy.id
  ) {
    return false;
  }
  const requests = policy.networkAccessPolicy.allowed.filter(
    (request) => request.subject === "agent",
  );
  return (
    requests.length > 0 &&
    requests.every(
      (r) =>
        isGitHubIssueCreationRequest(r) ||
        githubActionsReadRepositoryId(r) !== undefined ||
        isGitHubActionsStorageRequest(r),
    ) &&
    policy.injectionPolicies.every(({ bindingRef, allowedRequests }) =>
      allowedRequests.every(
        (request) =>
          request.subject !== "agent" ||
          (bindingRef === "repository" &&
            (isGitHubIssueCreationRequest(injectionRequestMatch(request)) ||
              githubActionsReadRepositoryId(injectionRequestMatch(request)) !== undefined)),
      ),
    )
  );
}

/** Qualify the installed native pair against the complete admitted deployment policy. */
export const supportsOpenShellCredentialDeployment: NonNullable<
  ControllerOptions["supportsCredentialDeployment"]
> = ({ sandbox, proxy, policy, templates }): boolean => {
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
    const { credentialRoutes } = compileOpenShellCredentialPolicy(
      policy,
      sandbox.admitNetworkPolicy([], 1).defaults,
      proxy.nativeSourceOwner,
    );
    // OpenShell also accepts HEAD for a GET rule unless deny_rules explicitly blocks HEAD.
    // Direct credential_source GET-only routes emit explicit HEAD deny_rules via
    // openShellHostedPluginMethodLimits; check any remaining GET route against the Source's Template.
    for (const route of credentialRoutes) {
      if (
        (route.binding.consumer.kind !== "plugin" &&
          route.binding.consumer.kind !== "credential_source") ||
        route.protocol !== "rest" ||
        !route.rules.some(({ allow }) => allow.method === "GET")
      ) {
        continue;
      }
      const { deny_rules } = openShellHostedPluginMethodLimits(route);
      if (deny_rules) {
        // A deny wins across matching endpoints, even when a narrower route grants HEAD.
        // Only fresh admissions must reject this. Withdrawal still compiles saved policies.
        if (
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
        continue;
      }
      const template = templates?.get(route.binding.sourceRef.id);
      if (!template || !templateAllowsRouteMethod(template, route, "HEAD")) {
        return false;
      }
    }
    // TODO(1.0 strict policy): require HTTPS when native support is available.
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
  supportsIssueCreation = false,
  supportsActionsRead = false,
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
    const createIssues =
      supportsIssueCreation &&
      requested.every(
        ({ repository, access }) =>
          access === "write" &&
          repository.repositoryId !== undefined &&
          selected.scopedRest.some(
            (entry) => entry.repository === repository.repository && entry.createIssues === true,
          ),
      );
    const actionsRead =
      supportsActionsRead &&
      resolveGitHubRepositorySourceScope(
        registry,
        namespaceId,
        access.repositories.map(({ repositoryRef }) => repositoryRef),
      ).allowsActionsRead;
    const permissions = {
      ...(actionsRead && { actions: "read" }),
      metadata: "read",
      contents: write ? "write" : "read",
      ...(write && selected.permissions.workflows === "write" && { workflows: "write" }),
      ...(publish && { pull_requests: "write" }),
      ...(createIssues && { issues: "write" }),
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
        if (grants.length !== requested.length) {
          return undefined;
        }
        // Saved selections retain the operator's order. Admission expects verified names in canonical order.
        return grants.sort((a, b) =>
          a.repository < b.repository ? -1 : a.repository > b.repository ? 1 : 0,
        );
      },
    };
  } catch {
    return undefined;
  }
}

/** Recheck the finite token identity before authorizing cross-repository issue effects. */
function hasIssueWriteScope(source: Readonly<GitHubAppInstallationCredentialSource>): boolean {
  if (source.scope.permissions.issues !== "write") {
    return false;
  }
  try {
    validateGitHubFiniteInstallationScope(source.scope);
    return true;
  } catch {
    return false;
  }
}

/** Verify Source and grants against the Namespace registry for each publication operation. */
export function resolveStagedRepositoryEligibility(
  registry: GitHubRepositoryRegistry | undefined,
  input: OpenShellRepositorySourceSelection & {
    readonly grants: readonly RepositoryNetworkGrant[];
  },
):
  | {
      readonly pullRequestRepositories: readonly string[];
      readonly actionsRepositories: readonly Readonly<{
        repository: string;
        repositoryId: string;
      }>[];
      readonly issueRepositories: readonly Readonly<{ repository: string; repositoryId: string }>[];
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
  // A PR may name a fork head. An issue may link a parent covered by the same token.
  const authority = restrictRepositoryCreation(scopedRest, source.scope.repositories, grants);
  const operations = repositoryGitRestOperations(grants, authority);
  const pullRequestRepositories =
    source.scope.permissions.pull_requests === "write"
      ? operations.flatMap(({ repository, pull_requests }) =>
          pull_requests === "write" ? [repository] : [],
        )
      : [];
  // Pair the canonical name used for grants with the ID GitHub actually issued. Never
  // infer an ID from grant order or fall back to an owner/name route.
  const issueRepositories =
    hasIssueWriteScope(source) &&
    scope.repositories.every(({ repositoryId }) => repositoryId !== undefined) &&
    source.scope.repositories.every(({ repository }) =>
      operations.some((op) => op.repository === repository.toLowerCase() && op.issues === "write"),
    )
      ? source.scope.repositories.map(({ repository, repositoryId }) => ({
          repository: repository.toLowerCase(),
          repositoryId,
        }))
      : [];
  const actionsRepositories =
    source.scope.permissions.actions === "read" &&
    grants.every(({ apiLimits }) => apiLimits?.default !== "none") &&
    scope.repositories.every(({ repositoryId }) => repositoryId !== undefined)
      ? source.scope.repositories
          .filter(({ repository }) => grants.some((g) => g.repository === repository.toLowerCase()))
          .map(({ repository, repositoryId }) => ({
            repository: repository.toLowerCase(),
            repositoryId,
          }))
      : [];
  return { pullRequestRepositories, issueRepositories, actionsRepositories };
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
        ...eligibility.issueRepositories.map(({ repositoryId }) =>
          githubIssueCreationRequest(repositoryId),
        ),
        ...eligibility.actionsRepositories.flatMap(({ repositoryId }) =>
          githubActionsLogRequests(repositoryId),
        ),
      ].map(githubCredentialRule),
      publicNetworkRequests,
      uncredentialedNetworkRequests: eligibility.actionsRepositories.length
        ? githubActionsDownloadRequests()
        : [],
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
