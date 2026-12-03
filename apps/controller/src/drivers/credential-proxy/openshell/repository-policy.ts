import {
  githubActionsReadRepositoryId,
  githubActionsLogRequests,
  githubIssueCreationRequest,
  githubPullRequestCreationRequest,
  isGitHubIssueCreationRequest,
} from "../../repo/github/access/registry.ts";
import { isDeepStrictEqual } from "node:util";

import {
  ANY_EXECUTABLE,
  isCanonicalRepositoryGrantList,
  injectionRequestMatch,
  bindingUsesHeader,
  type AgentRevision,
  type DeploymentRequestMatch,
  type RepositoryNetworkGrant,
} from "@openclaw-enterprise/contracts";

import { asRecord, sha256Hex } from "@openclaw-enterprise/utils";

import { limitRepositoryApi } from "../../repo/access/delivery.ts";
import {
  openShellHostedPluginMethodLimits,
  compileOpenShellCredentialPolicy,
  OPEN_SHELL_PROXY_CREDENTIAL_RULE_PREFIX,
  type OpenShellCredentialRoute,
} from "../../sandbox/openshell/credential-policy.ts";
import {
  AGENT_POLICY_PREFIX,
  openShellAgentNetworkRules,
  openShellNetworkRouteMayOverlap,
} from "../../sandbox/openshell/policy.ts";
import { stagedCredentialPolicies } from "../../sandbox/openshell/staged-credential-policy.ts";
import {
  OPEN_SHELL_GIT_CREDENTIAL_BINARIES,
  openShellGitServiceRules,
} from "../../sandbox/openshell/git-network-policy.ts";

function checkedGrants(
  grants: readonly RepositoryNetworkGrant[],
): readonly RepositoryNetworkGrant[] {
  if (
    !isCanonicalRepositoryGrantList(grants) ||
    grants.length === 0 ||
    grants.some(
      ({ apiLimits }) =>
        apiLimits?.pull_requests !== undefined && apiLimits.pull_requests !== "none",
    )
  ) {
    throw new Error("Expected finite canonical Git-only repository grants.");
  }
  return grants;
}

/** Generic admission bounds. Exact Git service-query narrowing remains owned by this Proxy. */
export function openShellRepositoryCredentialRequests(
  grants: readonly RepositoryNetworkGrant[],
): readonly DeploymentRequestMatch[] {
  return checkedGrants(grants).flatMap((grant) => {
    // Discovery may allow two service queries with the same generic method and path.
    const requests = new Map(
      openShellGitServiceRules(grant).map(({ allow }) => [allow.path, allow]),
    );
    return OPEN_SHELL_GIT_CREDENTIAL_BINARIES.flatMap((binary) =>
      [...requests.values()].map(({ method, path }) => ({
        binary,
        host: "github.com",
        ports: [{ from: 443, to: 443 }],
        requestPolicy: { type: "http" as const, method, path },
      })),
    );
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
  const requests = injection.allowedRequests.map(injectionRequestMatch);
  // The Worker revalidates current Source authority. This boundary checks the frozen tuple.
  const publication = grants.flatMap(({ repository, access, apiLimits }) => {
    if (limitRepositoryApi(apiLimits, "pull_requests", true, access === "write") !== "write") {
      return [];
    }
    const request = githubPullRequestCreationRequest(repository);
    return requests.some((allowed) => isDeepStrictEqual(request, allowed)) ? [request] : [];
  });
  const reads = requests.filter((r) => githubActionsReadRepositoryId(r) !== undefined);
  if (reads.length) {
    const ids =
      revision.repositoryCredentials?.bindings.map(({ grant }) => grant.repositoryId) ?? [];
    const expected = ids.flatMap((id) => githubActionsLogRequests(id));
    if (
      grants.some(({ apiLimits }) => apiLimits?.default === "none") ||
      ids.length !== grants.length ||
      new Set(ids).size !== ids.length ||
      reads.length !== expected.length ||
      !expected.every((r) => reads.some((s) => isDeepStrictEqual(s, r)))
    ) {
      throw new Error("Actions differ from the pinned repository selection.");
    }
  }
  const issues = requests.filter(isGitHubIssueCreationRequest);
  if (issues.length) {
    const members = revision.repositoryCredentials?.bindings ?? [];
    const allowed = members.map(({ grant }) => githubIssueCreationRequest(grant.repositoryId));
    if (
      members.length !== grants.length ||
      issues.length !== members.length ||
      new Set(members.map(({ grant }) => grant.repositoryId)).size !== members.length ||
      !allowed.every((expected) =>
        issues.some((request) => isDeepStrictEqual(request, expected)),
      ) ||
      !grants.every(
        ({ access, apiLimits }) =>
          limitRepositoryApi(apiLimits, "issues", true, access === "write") === "write",
      )
    ) {
      throw new Error("The issue routes differ from the frozen repository scope.");
    }
  }
  if (
    !isDeepStrictEqual(requests, [
      ...openShellRepositoryCredentialRequests(grants),
      ...publication,
      ...issues,
      ...reads,
    ])
  ) {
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
  return routes.flatMap((route): OpenShellCredentialRoute | readonly OpenShellCredentialRoute[] => {
    if (route.binding.bindingRef !== binding.bindingRef) {
      return route;
    }
    if (route.protocol !== "rest") {
      throw new Error("The repository credential needs a REST network rule.");
    }
    const allowed = route.rules[0]?.allow;
    if (
      route.binary === "/**" &&
      route.host === "api.github.com" &&
      route.port === 443 &&
      route.endpointPath === route.path &&
      route.rules.length === 1 &&
      isDeepStrictEqual(allowed, { method: "GET", path: route.path }) &&
      reads.some((r) => r.requestPolicy?.path === route.path)
    ) {
      const paths = route.path.includes("{number}")
        ? Array.from({ length: 19 }, (_, i) =>
            route.path.replace("{number}", "[1-9]" + "[0-9]".repeat(i)),
          )
        : [route.path];
      return paths.map((endpointPath) => ({
        ...route,
        endpointPath,
        rules: route.rules.map(({ allow }) => ({ allow: { ...allow, path: endpointPath } })),
      }));
    }
    if (
      route.binary === "/**" &&
      route.host === "api.github.com" &&
      route.port === 443 &&
      route.endpointPath === route.path &&
      route.rules.length === 1 &&
      isDeepStrictEqual(allowed, { method: "POST", path: route.path }) &&
      issues.some((issue) => issue.requestPolicy?.path === route.path)
    ) {
      return route;
    }
    if (
      publication.some(
        ({ binary, host, requestPolicy }) =>
          route.binary === binary &&
          route.host === host &&
          route.port === 443 &&
          route.path === requestPolicy.path &&
          route.endpointPath === requestPolicy.path &&
          route.rules.length === 1 &&
          allowed?.method === requestPolicy.method &&
          allowed.path === requestPolicy.path,
      )
    ) {
      // TODO: Require HTTPS and the socket-opening executable when OpenShell supports them.
      return route;
    }
    const rules = rulesByPath.get(route.path);
    if (
      !rules ||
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
  readonly repositoryPublicRuleNames: ReadonlySet<string>;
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
  const {
    idle,
    admitted: generic,
    repositoryPublicRuleNames,
  } = stagedCredentialPolicies(baseline, revision, snapshot, activeBindingRefs, nativeSourceOwner);
  const genericNetworks = asRecord(generic.network_policies);
  if (!genericNetworks) {
    throw new Error("The admitted Sandbox network policy is unavailable.");
  }
  const networks = { ...genericNetworks };
  for (const route of repositoryRoutes) {
    const expected = openShellRepositoryRule(route);
    const { name } = expected;
    if (Object.hasOwn(networks, name)) {
      throw new Error("The Repository credential rule collides with another policy rule.");
    }
    networks[name] = expected;
  }
  return {
    idle,
    generic,
    combined: { ...generic, network_policies: networks },
    repositoryPublicRuleNames,
  };
}

export function openShellRepositoryRule(route: OpenShellCredentialRoute) {
  const name = `${OPEN_SHELL_PROXY_CREDENTIAL_RULE_PREFIX}${sha256Hex(JSON.stringify([route.binary, route.host, route.port, route.endpointPath ?? route.path, route.provider]), 16)}`;
  return {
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
        ...openShellHostedPluginMethodLimits(route),
        credential_binding: { provider: route.provider },
      },
    ],
  };
}
