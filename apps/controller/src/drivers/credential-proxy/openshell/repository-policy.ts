import { isDeepStrictEqual } from "node:util";

import {
  ANY_EXECUTABLE,
  isCanonicalRepositoryGrantList,
  injectionRequestMatch,
  bindingUsesHeader,
  pathCovered,
  type AgentRevision,
  type DeploymentRequestMatch,
  type RepositoryNetworkGrant,
} from "@openclaw-enterprise/contracts";

import { asRecord, sha256Hex } from "@openclaw-enterprise/utils";

import { limitRepositoryApi } from "../../repo/access/delivery.ts";
import {
  canonicalizeRepositoryRequests,
  currentRepositoryRequest,
  isAllowedOpenShellGitBinary,
} from "./repository-requests.ts";
import {
  githubIssueCreationRequest,
  githubJobLogRequest,
  isGitHubJobLogRequest,
  githubPullRequestCreationRequest,
  githubRepositoryReadRequests,
  isGitHubIssueCreationRequest,
  isGitHubRepositoryReadRequest,
} from "../../repo/github/access/registry.ts";
import {
  compileOpenShellCredentialPolicy,
  openShellCredentialMethodLimits,
  requestPaths,
  OPEN_SHELL_PROXY_CREDENTIAL_RULE_PREFIX,
  type OpenShellCredentialRoute,
} from "../../sandbox/openshell/credential-policy.ts";
import {
  AGENT_POLICY_PREFIX,
  openShellAgentNetworkRules,
  openShellNetworkRouteMayOverlap,
} from "../../sandbox/openshell/policy.ts";
import {
  assertNoDownloadOverlap,
  downloadRule,
  downloadRuleName,
  hasSavedDownloads,
} from "../../sandbox/openshell/repository-downloads.ts";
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
  return checkedGrants(grants).flatMap((grant) => {
    // Discovery may allow two service queries with the same generic method and path.
    const requests = new Map(
      openShellGitServiceRules(grant).map(({ allow }) => [allow.path, allow]),
    );
    return [...requests.values()].map(({ method, path }) => ({
      binary: ANY_EXECUTABLE,
      host: "github.com",
      ports: [{ from: 443, to: 443 }],
      requestPolicy: { type: "http" as const, method, path },
    }));
  });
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
  const injection = deployment.injectionPolicies.find(
    ({ bindingRef }) => bindingRef === binding.bindingRef,
  );
  if (
    bindings.length !== 1 ||
    binding.bindingRef !== "repository" ||
    !bindingUsesHeader(deployment, binding.bindingRef, "authorization") ||
    binding.projection.environment !== "GITHUB_TOKEN" ||
    !grants ||
    !injection
  ) {
    throw new Error("The admitted repository credential policy is unsupported.");
  }
  // A retained revision renders, reads back and withdraws with its own executables.
  const admitted = injection.allowedRequests.map(injectionRequestMatch);
  const requests = canonicalizeRepositoryRequests(admitted);
  if (!requests) {
    throw new Error("The admitted repository credential policy is unsupported.");
  }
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
    return allowed ? [allowed] : [];
  });
  const git = openShellRepositoryCredentialRequests(grants);
  const issues =
    admitted.some(isGitHubIssueCreationRequest) &&
    grants.every(
      ({ access, apiLimits }) =>
        limitRepositoryApi(apiLimits, "issues", true, access === "write") === "write",
    )
      ? grants.map(({ repository }) =>
          githubIssueCreationRequest(repository, { binary: ANY_EXECUTABLE }),
        )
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
  const jobLogs = admitted.find(isGitHubJobLogRequest);
  const members = revision.repositoryCredentials?.bindings;
  if (
    jobLogs &&
    (!members ||
      members.length !== 1 ||
      grants.length !== 1 ||
      grants[0]!.apiLimits?.default === "none" ||
      !members[0]!.grant.repositoryId ||
      !isDeepStrictEqual(jobLogs, githubJobLogRequest(members[0]!.grant.repositoryId)))
  ) {
    throw new Error("The admitted repository credential policy is unsupported.");
  }
  const api = [...publication, ...issues, ...reads, ...(jobLogs ? [jobLogs] : [])];
  const expected = canonicalizeRepositoryRequests([...git, ...api]);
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
  return routes.map((route) => {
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
    if (
      expectedApi.some(({ requestPolicy }) => requestPolicy?.path === route.path) &&
      isDeepStrictEqual(
        route.rules,
        expectedApi.flatMap(({ requestPolicy }) =>
          requestPolicy?.type === "http"
            ? requestPaths(requestPolicy.path).map((p) => ({
                allow: { method: requestPolicy.method, path: p },
              }))
            : [],
        ),
      )
    ) {
      if (jobLogs && expectedApi.includes(jobLogs)) {
        // OpenShell matches bracket expressions one character at a time. Never
        // emit the admitted subtree as a credential-bearing allow rule.
        const prefix = route.path.slice(0, -2);
        return {
          ...route,
          rules: Array.from({ length: 19 }, (_, n) => ({
            allow: { method: "GET", path: prefix + "[1-9]" + "[0-9]".repeat(n) + "/logs" },
          })),
        };
      }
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
} {
  const snapshot = revision.sandboxPolicy;
  const deployment = revision.credentialDeployment;
  const repositoryRoutes = routes.filter(({ binding }) => binding.consumer.kind === "repository");
  if (!snapshot || !deployment || repositoryRoutes.length === 0) {
    throw new Error("The admitted Repository policy is unavailable.");
  }
  const admittedNonRepoRoutes = compileOpenShellCredentialPolicy(
    deployment,
    snapshot.defaults,
  ).credentialRoutes.filter(({ binding }) => binding.consumer.kind !== "repository");
  const additions = openShellAgentNetworkRules(snapshot.additions);
  // A repository overlap check considers one port at a time. Ignore the exact generic
  // rules replaced on that port, even after the non-repository binding is withdrawn.
  const replacedByPort = new Map<number, string[]>();
  for (const route of admittedNonRepoRoutes) {
    const names = replacedByPort.get(route.port) ?? [];
    for (const grant of snapshot.additions) {
      if (
        (route.binary === grant.binary || route.binary === ANY_EXECUTABLE) &&
        route.host.toLowerCase() === grant.host.toLowerCase()
      ) {
        names.push(`${AGENT_POLICY_PREFIX}${grant.id}`);
      }
    }
    replacedByPort.set(route.port, names);
  }
  if (
    repositoryRoutes.some((route) =>
      openShellNetworkRouteMayOverlap(additions, route, replacedByPort.get(route.port)),
    )
  ) {
    throw new Error("A generic network grant overlaps the Repository credential route.");
  }
  const activeBindingRefs = new Set(routes.map(({ binding }) => binding.bindingRef));
  const { idle, admitted: generic } = stagedCredentialPolicies(
    baseline,
    revision,
    snapshot,
    activeBindingRefs,
    nativeSourceOwner,
  );
  const genericNetworks = asRecord(generic.network_policies);
  if (!genericNetworks) {
    throw new Error("The admitted Sandbox network policy is unavailable.");
  }
  const networks = { ...genericNetworks };
  for (const route of repositoryRoutes) {
    const name = `${OPEN_SHELL_PROXY_CREDENTIAL_RULE_PREFIX}${sha256Hex(JSON.stringify([route.binary, route.host, route.port, route.path, route.provider]), 16)}`;
    if (Object.hasOwn(networks, name)) {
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
  if (hasSavedDownloads(deployment)) {
    assertNoDownloadOverlap(networks);
    networks[downloadRuleName] = downloadRule();
  }
  return { idle, generic, combined: { ...generic, network_policies: networks } };
}
