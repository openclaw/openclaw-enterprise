import {
  pathCovered,
  type AdmittedRepositoryBinding,
  type ConnectionTemplateVersion,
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
import {
  compileOpenShellCredentialPolicy,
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
  const basicBindings = policy.bindings.filter(
    ({ projection }) => projection.authorizationStyle === "basic",
  );
  if (basicBindings.length > 0) {
    if (!sandbox.supportsPreCredentialHttpsRequestGuard()) {
      return false;
    }
    const injections = new Map(
      policy.injectionPolicies.map(({ bindingRef, allowedRequests }) => [
        bindingRef,
        allowedRequests,
      ]),
    );
    if (
      basicBindings.some((binding) => {
        const requests = injections.get(binding.bindingRef);
        return (
          binding.consumer.kind !== "plugin" ||
          !requests?.length ||
          requests.some(
            (request) =>
              !("binary" in request) ||
              !request.binary.startsWith("/") ||
              request.ports.length !== 1 ||
              request.ports[0]?.from !== 443 ||
              request.ports[0]?.to !== 443 ||
              request.requestPolicy?.type !== "http",
          )
        );
      })
    ) {
      return false;
    }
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
export function openShellRepositorySourceCeiling(
  registry: GitHubRepositoryRegistry,
  input: OpenShellRepositorySourceSelection,
): RepositoryNetworkPolicyCeiling {
  try {
    return selectedSourceRepositories(registry, input).flatMap((selected) => {
      const configured = input.ceiling.filter((limit) =>
        matchesConfiguredGitHubRepository(limit, selected),
      );
      if (!configured.length) {
        return [];
      }
      return [
        {
          repository: selected.repository,
          access: configured.every(({ access }) => access === "write") ? selected.access : "read",
        },
      ];
    });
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
    return {
      appId: registry.appId,
      installationId: registry.githubInstallationId,
      resolveGrants(source) {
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
  const selected = selectedSourceRepositories(registry, input, scope);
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
