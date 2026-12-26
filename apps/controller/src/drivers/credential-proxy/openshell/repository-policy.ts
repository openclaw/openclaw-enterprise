import { isDeepStrictEqual } from "node:util";

import {
  ANY_EXECUTABLE,
  isCanonicalRepositoryGrantList,
  injectionRequestMatch,
  bindingUsesHeader,
  pathCovered,
  hostPatternsMayOverlap,
  type AgentRevision,
  type DeploymentRequestMatch,
  type RepositoryNetworkGrant,
} from "@openclaw-enterprise/contracts";

import { asRecord, sha256Hex } from "@openclaw-enterprise/utils";

import { limitRepositoryApi } from "../../repo/access/delivery.ts";
import { parseGitHubNumericId } from "../../repo/github/access/repository-grant.ts";
import {
  canonicalizeRepositoryRequests,
  currentRepositoryRequest,
  isAllowedOpenShellGitBinary,
} from "./repository-requests.ts";
import {
  GITHUB_CLI,
  githubRepositoryGitRequests,
  githubRepositoryMetadataRequests,
  githubMetadataSelector,
  githubMetadataParameter,
  githubIssueCreationRequest,
  githubPullRequestCreationRequest,
  githubRepositoryReadRequests,
  githubRepositoryWriteRequests,
  githubActionsReadRequests,
  githubCheckStatusReadRequests,
  isGitHubActionsReadRequest,
  isGitHubCheckStatusReadRequest,
  isGitHubIssueCreationRequest,
  isGitHubRepositoryReadRequest,
} from "../../repo/github/access/registry.ts";
import {
  openShellCredentialMethodLimits,
  openShellCredentialPathsOverlap,
  requestPaths,
  OPEN_SHELL_PROXY_CREDENTIAL_RULE_PREFIX,
  type OpenShellCredentialRoute,
} from "../../sandbox/openshell/credential-policy.ts";
import { openShellNetworkRouteMayOverlap } from "../../sandbox/openshell/policy.ts";
import { stagedCredentialPolicies } from "../../sandbox/openshell/staged-credential-policy.ts";
import { openShellGitServiceRules } from "../../sandbox/openshell/git-network-policy.ts";

function checkedGrants(
  grants: readonly RepositoryNetworkGrant[],
): readonly RepositoryNetworkGrant[] {
  if (
    !isCanonicalRepositoryGrantList(grants) ||
    grants.length === 0 ||
    grants.some(
      ({ apiLimits }) =>
        (apiLimits?.issues !== undefined && apiLimits.issues !== "none") ||
        (apiLimits?.pull_requests !== undefined && apiLimits.pull_requests !== "none"),
    )
  ) {
    throw new Error("Expected finite canonical Git-only repository grants.");
  }
  return grants;
}

/**
 * Generic admission bounds for every process in the Sandbox. Exact Git service-query
 * narrowing remains owned by this Proxy.
 */
export function openShellRepositoryCredentialRequests(
  grants: readonly RepositoryNetworkGrant[],
): readonly DeploymentRequestMatch[] {
  return githubRepositoryGitRequests(checkedGrants(grants));
}

/** Narrow admitted method/path bounds using the frozen Agent repository grants. */
export function narrowOpenShellRepositoryRoutes(
  revision: Readonly<AgentRevision>,
  routes: readonly OpenShellCredentialRoute[],
): readonly OpenShellCredentialRoute[] {
  const deployment = revision.credentialDeployment;
  if (!deployment) {
    return routes;
  }
  const bindings = deployment.bindings.filter(({ consumer }) => consumer.kind === "repository");
  if (bindings.length === 0) {
    return routes;
  }
  const binding = bindings[0]!;
  const grants = revision.sandboxPolicy?.repositoryNetworkPolicy?.grants;
  if (
    bindings.length !== 1 ||
    binding.bindingRef !== "repository" ||
    !bindingUsesHeader(binding, "authorization") ||
    binding.projection.environment !== "GITHUB_TOKEN" ||
    !grants
  ) {
    throw new Error("The admitted repository credential policy is unsupported.");
  }
  // A retained revision renders, reads back and withdraws with its own executables.
  const admitted = binding.injectionPolicy.allowedRequests.map(injectionRequestMatch);
  const requests = canonicalizeRepositoryRequests(admitted);
  if (!requests) {
    throw new Error("The admitted repository credential policy is unsupported.");
  }
  // Write subtrees render as admitted; SQL checked that each rides its creation route.
  const writes = (family: "issues" | "pulls", repository: string) =>
    githubRepositoryWriteRequests(repository, family).filter((request) =>
      admitted.some((allowed) => isDeepStrictEqual(request, allowed)),
    );
  // The Worker revalidates current Source authority. This boundary checks the frozen tuple.
  const publication = grants.flatMap(({ repository, access, apiLimits }) => {
    if (limitRepositoryApi(apiLimits, "pull_requests", true, access === "write") !== "write") {
      return [];
    }
    // A retained revision keeps its `gh` route; it renders and withdraws as admitted.
    const request = githubPullRequestCreationRequest(repository);
    const allowed = admitted.find((saved) =>
      isDeepStrictEqual(currentRepositoryRequest(saved), request),
    );
    return [...(allowed ? [allowed] : []), ...writes("pulls", repository)];
  });
  const git = openShellRepositoryCredentialRequests(grants);
  const issues =
    admitted.some(isGitHubIssueCreationRequest) &&
    grants.every(
      ({ access, apiLimits }) =>
        limitRepositoryApi(apiLimits, "issues", true, access === "write") === "write",
    )
      ? grants.flatMap(({ repository }) => [
          githubIssueCreationRequest(repository),
          ...writes("issues", repository),
        ])
      : [];
  const reads: DeploymentRequestMatch[] = [];
  if (admitted.some(isGitHubRepositoryReadRequest)) {
    const ids = (revision.repositoryCredentials?.bindings ?? [])
      .map(({ grant }) => grant.repositoryId)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    if (
      ids.length !== grants.length ||
      new Set(ids).size !== ids.length ||
      grants.some(
        ({ apiLimits }) =>
          limitRepositoryApi(apiLimits, "issues", true, false) === "none" ||
          limitRepositoryApi(apiLimits, "pull_requests", true, false) === "none",
      )
    ) {
      throw new Error("The admitted repository credential policy is unsupported.");
    }
    reads.push(
      ...grants.flatMap(({ repository }) => githubRepositoryReadRequests("repos", repository)),
      ...ids.flatMap((id) => githubRepositoryReadRequests("repositories", id)),
    );
  }
  // Render checks and statuses reads as admitted, as for Actions; SQL checked each request,
  // including the numeric-ID form GitHub uses in pagination links.
  const all = { checks: true, statuses: true };
  const checkStatuses = [
    ...grants.flatMap(({ repository, apiLimits }) =>
      apiLimits?.default === "none" ? [] : githubCheckStatusReadRequests("repos", repository, all),
    ),
    ...(revision.repositoryCredentials?.bindings ?? [])
      .map(({ grant }) => grant.repositoryId)
      .filter((id) => parseGitHubNumericId(id) !== undefined)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      .flatMap((id) => githubCheckStatusReadRequests("repositories", id, all)),
  ].filter((request) =>
    admitted.some(
      (allowed) => isGitHubCheckStatusReadRequest(allowed) && isDeepStrictEqual(request, allowed),
    ),
  );
  const actions = grants.flatMap(({ repository, apiLimits }) =>
    apiLimits?.default === "none"
      ? []
      : githubActionsReadRequests(repository, GITHUB_CLI).filter((request) =>
          admitted.some(
            (allowed) => isGitHubActionsReadRequest(allowed) && isDeepStrictEqual(request, allowed),
          ),
        ),
  );
  // A retained revision can have the public GET without the credential binding.
  const metadata = githubRepositoryMetadataRequests(
    grants
      .filter(({ apiLimits }) => apiLimits?.default !== "none")
      .map(({ repository }) => repository),
  ).filter((request) => admitted.some((allowed) => isDeepStrictEqual(request, allowed)));
  const otherApi = [...publication, ...issues, ...reads, ...checkStatuses, ...actions];
  const api = [...metadata, ...otherApi];
  const expected = canonicalizeRepositoryRequests([...metadata, ...git, ...otherApi]);
  if (!expected || !isDeepStrictEqual(requests, expected)) {
    throw new Error("The admitted repository credential policy is unsupported.");
  }
  const rulesByPath = new Map<string, ReturnType<typeof openShellGitServiceRules>>();
  for (const rule of grants.flatMap(openShellGitServiceRules)) {
    const rules = rulesByPath.get(rule.allow.path);
    if (rules) {
      rules.push(rule);
    } else {
      rulesByPath.set(rule.allow.path, [rule]);
    }
  }
  const narrowed = routes.map((route) => {
    if (route.binding.bindingRef !== binding.bindingRef) {
      return route;
    }
    if (route.protocol !== "rest") {
      throw new Error("The repository credential needs a REST network rule.");
    }
    const allowed = route.rules[0]?.allow;
    const expectedApi = api.filter(
      ({ binary, host, requestPolicy }) =>
        requestPolicy?.type === "http" &&
        route.binary === binary &&
        route.host === host &&
        route.port === 443 &&
        route.endpointPath === route.path &&
        pathCovered(route.path, requestPolicy.path),
    );
    // An exact creation route and its write subtree both yield the creation rule; it compiles once.
    const expectedRules = expectedApi
      .flatMap(({ requestPolicy }) =>
        requestPolicy?.type === "http"
          ? requestPaths(requestPolicy.path).map((p) => ({
              allow: { method: requestPolicy.method, path: p },
            }))
          : [],
      )
      .filter(
        ({ allow }, index, rules) =>
          rules.findIndex(
            (rule) => rule.allow.method === allow.method && rule.allow.path === allow.path,
          ) === index,
      );
    if (
      expectedApi.some(({ requestPolicy }) => requestPolicy?.path === route.path) &&
      isDeepStrictEqual(route.rules, expectedRules)
    ) {
      // TODO: Require HTTPS and the socket-opening executable when OpenShell supports them.
      return route;
    }
    const rules = rulesByPath.get(route.path);
    if (
      !rules ||
      !isAllowedOpenShellGitBinary(route.binary) ||
      route.host !== "github.com" ||
      route.port !== 443 ||
      route.endpointPath !== route.path ||
      route.rules.length !== 1 ||
      allowed?.method !== rules[0]?.allow.method ||
      allowed?.path !== route.path
    ) {
      throw new Error("The repository route differs from its admitted grant.");
    }
    return { ...route, rules };
  });

  // Each OpenShell endpoint repeats the cluster address filters. Share one endpoint
  // per repository for the additional metadata GETs. Keep the anonymous root separate.
  const grouped = new Map<string, { allow: { method: "GET"; path: string } }[]>();
  const result: OpenShellCredentialRoute[] = [];
  for (const route of narrowed) {
    const selector = githubMetadataSelector(route.path);
    if (
      route.binding.bindingRef !== binding.bindingRef ||
      route.host !== "api.github.com" ||
      route.protocol !== "rest" ||
      !selector?.suffix
    ) {
      result.push(route);
      continue;
    }
    const path = `/repos/${selector.repository}/**`;
    let rules = grouped.get(path);
    if (!rules) {
      // The Provider resolver sees endpoint paths before it sees individual REST rules.
      if (
        routes.some(
          (other) =>
            other.binding.bindingRef !== binding.bindingRef &&
            hostPatternsMayOverlap(other.host.toLowerCase(), route.host) &&
            other.port === route.port &&
            openShellCredentialPathsOverlap(other.path, path),
        )
      ) {
        throw new Error("Another credential overlaps the repository metadata endpoint.");
      }
      rules = [];
      grouped.set(path, rules);
      result.push({ ...route, path, endpointPath: path, rules });
    }
    const parameter = githubMetadataParameter(route.path);
    // OpenShell REST globs use "/" as a delimiter. Never inherit the commits subtree here.
    rules.push({
      allow: {
        method: "GET",
        path: parameter ? parameter.prefix + "*" + parameter.suffix : route.path,
      },
    });
  }
  return result;
}

/** Compose the Proxy's exact Repository rules with the Sandbox-owned baseline and other bindings. */
export function openShellRepositoryDeploymentPolicy(
  revision: Readonly<AgentRevision>,
  baseline: Readonly<Record<string, unknown>>,
  routes: readonly OpenShellCredentialRoute[],
  nativeSourceOwner = false,
): {
  readonly idle: Readonly<Record<string, unknown>>;
  readonly generic: Readonly<Record<string, unknown>>;
  readonly combined: Readonly<Record<string, unknown>>;
  readonly metadataFallbacks: ReadonlyMap<string, unknown>;
  readonly repositoryPublicRuleNames: ReadonlySet<string>;
  readonly deploymentRuleBindings: ReadonlyMap<string, string>;
} {
  const snapshot = revision.sandboxPolicy;
  const deployment = revision.credentialDeployment;
  const repositoryRoutes = routes.filter(({ binding }) => binding.consumer.kind === "repository");
  if (!snapshot || !deployment?.bindings.some(({ consumer }) => consumer.kind === "repository")) {
    throw new Error("The admitted Repository policy is unavailable.");
  }
  const activeBindingRefs = new Set(routes.map(({ binding }) => binding.bindingRef));
  const {
    idle,
    ordinary,
    credentialRoutes,
    admitted: generic,
    metadataRuleNames,
    repositoryPublicRuleNames,
    deploymentRuleBindings,
  } = stagedCredentialPolicies(baseline, revision, snapshot, activeBindingRefs, nativeSourceOwner);
  // A retained executable-specific binding cannot stand in for another
  // executable on the Repository port. Use the frozen routes even after withdrawal.
  const nonRepository = credentialRoutes.filter(
    ({ binding }) => binding.consumer.kind !== "repository",
  );
  for (const route of repositoryRoutes) {
    const executables = new Set(
      nonRepository
        .filter(({ host, port }) => host === route.host && port === route.port)
        .map(({ binary }) => binary),
    );
    if (
      openShellNetworkRouteMayOverlap(ordinary, route) ||
      (executables.size > 0 &&
        !executables.has(ANY_EXECUTABLE) &&
        snapshot.additions.some(
          (grant) =>
            grant.host === route.host &&
            !executables.has(grant.binary) &&
            grant.ports.some(({ from, to }) => from <= route.port && route.port <= to),
        ))
    ) {
      throw new Error("A generic network grant overlaps the Repository credential route.");
    }
  }
  const genericNetworks = asRecord(generic.network_policies);
  if (!genericNetworks) {
    throw new Error("The admitted Sandbox network policy is unavailable.");
  }
  const networks = { ...genericNetworks };
  const metadataFallbacks = new Map<string, unknown>();
  for (const route of repositoryRoutes) {
    // Replace the staged anonymous GET in place. Two matching rules can bypass injection.
    const metadataName =
      route.host === "api.github.com" ? metadataRuleNames.get(route.path) : undefined;
    const name =
      metadataName ??
      `${OPEN_SHELL_PROXY_CREDENTIAL_RULE_PREFIX}${sha256Hex(JSON.stringify([route.binary, route.host, route.port, route.path, route.provider]), 16)}`;
    if (metadataName) {
      metadataFallbacks.set(name, networks[name]);
    } else if (Object.hasOwn(networks, name)) {
      throw new Error("The Repository credential rule collides with another policy rule.");
    }
    networks[name] = {
      name,
      binaries: [{ path: route.binary }],
      endpoints: [
        {
          host: route.host,
          ports: [route.port],
          path: route.endpointPath,
          protocol: "rest",
          enforcement: "NETWORK_ENFORCEMENT_MODE_ENFORCE",
          rules: route.rules,
          ...openShellCredentialMethodLimits(route),
          credential_binding: { provider: route.provider },
        },
      ],
    };
  }
  return {
    idle,
    generic,
    combined: { ...generic, network_policies: networks },
    metadataFallbacks,
    repositoryPublicRuleNames,
    deploymentRuleBindings,
  };
}
