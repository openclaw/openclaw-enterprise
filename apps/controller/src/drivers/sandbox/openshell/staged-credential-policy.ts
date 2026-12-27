import { isDeepStrictEqual } from "node:util";
import {
  hostPatternsMayOverlap,
  validRequestPath,
  validateSandboxDeploymentNetworkGrants,
  type AgentRevision,
  type SandboxPolicySnapshot,
} from "@openclaw-enterprise/contracts";
import {
  sandboxPolicyForLiveEdit,
  SandboxNetworkPolicyConflictError,
} from "@openclaw-enterprise/occ";
import { asRecord, sha256Hex } from "@openclaw-enterprise/utils";

import {
  compileOpenShellCredentialPolicy,
  credentialPolicyFailure,
  openShellCredentialPathsOverlap,
  openShellCredentialMethodLimits,
  openShellNetworksOverlappingCredentialPath,
  type OpenShellCredentialRoute,
  OPEN_SHELL_PROXY_CREDENTIAL_RULE_PREFIX,
  type OpenShellPublicRoute,
} from "./credential-policy.ts";
import { assertPublicGitReads, isPublicGitReadRule } from "./git-network-policy.ts";
import { githubRepositoryMetadataRequest } from "../../repo/github/access/registry.ts";
import {
  AGENT_POLICY_PREFIX,
  OPEN_SHELL_EXTRA_RULE_PREFIX,
  OPEN_SHELL_STAGED_HTTP_RULE_PREFIX,
  isAgentNetworkRule,
  openShellEffectiveAgentRules,
  openShellNetworkRouteMayOverlap,
  sameOpenShellPolicy,
} from "./policy.ts";
import { OpenShellSandboxConfigurationFailure } from "./errors.ts";

function publicRouteDenyRules(
  route: OpenShellPublicRoute,
): readonly { readonly method: "HEAD"; readonly path: string }[] {
  const allowsGet = route.rules.some(({ allow }) => allow.method === "GET");
  const allowsHead = route.rules.some(({ allow }) => allow.method === "HEAD");
  if (!allowsGet || allowsHead) {
    return [];
  }
  const paths =
    route.path === "/**"
      ? ["/**"]
      : route.path.endsWith("/**")
        ? [route.path.slice(0, -3), route.path]
        : [route.path];
  return paths.map((path) => ({ method: "HEAD" as const, path }));
}

export function stagedCredentialPolicies(
  policy: Readonly<Record<string, unknown>>,
  revision: Readonly<AgentRevision>,
  snapshot: SandboxPolicySnapshot,
  activeBindingRefs?: ReadonlySet<string>,
  nativeSourceOwner = false,
) {
  const initial = revision.sandboxPolicy ?? snapshot;
  // Reapplying the same saved version can change address scope under a new ceiling.
  const liveEdit =
    initial.version !== snapshot.version ||
    !isDeepStrictEqual(initial.publicOnlyAdditions, snapshot.publicOnlyAdditions);
  const deployment = liveEdit
    ? sandboxPolicyForLiveEdit(revision, snapshot)
    : revision.credentialDeployment;
  if (!deployment) {
    credentialPolicyFailure();
  }
  const { credentialRoutes: routes, publicRoutes: anonymousRoutes } =
    compileOpenShellCredentialPolicy(deployment, snapshot.defaults, nativeSourceOwner, revision);
  const publicRoutes = [...anonymousRoutes];
  const httpDestinations = [...routes, ...publicRoutes];
  const networks = asRecord(policy.network_policies);
  const defaults = asRecord(snapshot.defaults);
  if (!networks || !defaults) {
    credentialPolicyFailure();
  }
  const withoutHttpRoutes = (value: unknown): unknown => {
    const rule = asRecord(value);
    if (!rule || !Array.isArray(rule.endpoints)) {
      return value;
    }
    const endpoints = rule.endpoints.flatMap((value) => {
      const endpoint = asRecord(value);
      if (typeof endpoint?.host !== "string" || !Array.isArray(endpoint.ports)) {
        return [value];
      }
      const ports = endpoint.ports.filter(
        (port) =>
          !httpDestinations.some(
            (route) =>
              route.host.toLowerCase() === (endpoint.host as string).toLowerCase() &&
              route.port === port,
          ),
      );
      return ports.length === endpoint.ports.length
        ? [value]
        : ports.length === 0
          ? []
          : [{ ...endpoint, ports }];
    });
    return endpoints.length === 0 ? undefined : { ...rule, endpoints };
  };
  const desiredDefaults: Record<string, unknown> = {};
  for (const [name, rule] of Object.entries(defaults)) {
    // The public Git rule belongs to the revision even while the Proxy stages or
    // withdraws the narrower credentialed routes on the same host.
    const desired = isPublicGitReadRule(name, rule) ? rule : withoutHttpRoutes(rule);
    if (
      !sameOpenShellPolicy(networks[name], rule) &&
      !sameOpenShellPolicy(networks[name], desired)
    ) {
      throw new OpenShellSandboxConfigurationFailure(
        "The staged Sandbox defaults differ from the admitted revision.",
      );
    }
    if (desired !== undefined) {
      desiredDefaults[name] = desired;
    }
  }
  const trusted = Object.fromEntries(
    Object.entries(networks).filter(
      ([name]) =>
        !name.startsWith(AGENT_POLICY_PREFIX) &&
        !name.startsWith(OPEN_SHELL_EXTRA_RULE_PREFIX) &&
        !name.startsWith(OPEN_SHELL_STAGED_HTTP_RULE_PREFIX) &&
        !name.startsWith(OPEN_SHELL_PROXY_CREDENTIAL_RULE_PREFIX) &&
        !Object.hasOwn(defaults, name),
    ),
  );
  // At deployment a credential route can take the name of a narrowed grant.
  // That name stays with the route, even when an editor removes or reuses the ID.
  const { rules, replaced } = openShellEffectiveAgentRules(initial, revision.credentialDeployment);
  const additions = liveEdit
    ? openShellEffectiveAgentRules(snapshot, deployment, undefined, replaced).rules
    : rules;
  if (Object.keys(additions).some((name) => Object.hasOwn(defaults, name))) {
    credentialPolicyFailure();
  }
  const idleNetworks = { ...trusted, ...desiredDefaults, ...additions };
  assertPublicGitReads(defaults, idleNetworks);
  const admitted: Record<string, unknown> = { ...idleNetworks };
  const repositoryPublicRuleNames = new Set<string>();
  const deploymentRuleBindings = new Map<string, string>();
  const repositoryMetadata = (revision.sandboxPolicy?.repositoryNetworkPolicy?.grants ?? []).map(
    ({ repository }) => githubRepositoryMetadataRequest(repository),
  );
  const metadataRoutes = new Set<OpenShellPublicRoute>();
  const metadataRuleNames = new Map<string, string>();
  for (const metadata of repositoryMetadata) {
    // Keep a credential-free baseline for staging and withdrawal. The active policy
    // replaces this exact rule with the Repository provider on newly admitted revisions.
    const injected = routes.find(
      (candidate) =>
        candidate.binding.consumer.kind === "repository" &&
        candidate.host === metadata.host &&
        candidate.port === metadata.ports[0]!.from &&
        candidate.path === metadata.requestPolicy.path,
    );
    if (injected?.protocol === "rest") {
      const { binary, host, port, path, rules } = injected;
      publicRoutes.push({ binary, host, port, path, rules });
    }
    const route = publicRoutes.find(
      (candidate) =>
        candidate.host.toLowerCase() === metadata.host &&
        candidate.port === metadata.ports[0]!.from &&
        candidate.path === metadata.requestPolicy.path,
    );
    // Never add a missing grant on restart or widen a saved executable-specific GET.
    if (
      !route &&
      !deployment.networkAccessPolicy.allowed.some((request) =>
        sameOpenShellPolicy(request, metadata),
      )
    ) {
      continue;
    }
    if (
      !route ||
      route.binary !== metadata.binary ||
      route.rules.length !== 1 ||
      route.rules[0]?.allow.method !== metadata.requestPolicy.method ||
      route.rules[0].allow.path !== metadata.requestPolicy.path ||
      openShellNetworkRouteMayOverlap(idleNetworks, route) ||
      publicRoutes.some(
        (other) =>
          other !== route &&
          other.host.toLowerCase() === metadata.host &&
          other.port === route.port &&
          openShellCredentialPathsOverlap(other.path, route.path),
      )
    ) {
      credentialPolicyFailure();
    }
    metadataRoutes.add(route);
  }
  const deploymentRoutes = new Map<OpenShellPublicRoute, string>();
  validateSandboxDeploymentNetworkGrants(snapshot.deploymentGrants ?? []);
  for (const grant of snapshot.deploymentGrants ?? []) {
    if (!deployment.bindings.some(({ bindingRef }) => bindingRef === grant.bindingRef)) {
      credentialPolicyFailure();
    }
    for (const range of grant.ports) {
      for (let port = range.from; port <= range.to; port += 1) {
        const route = publicRoutes.find(
          (candidate) =>
            candidate.binary === grant.binary &&
            candidate.host === grant.host &&
            candidate.port === port &&
            candidate.path === grant.requestPolicy.path &&
            candidate.rules.length === 1 &&
            candidate.rules[0]?.allow.method === grant.requestPolicy.method,
        );
        if (
          !route ||
          metadataRoutes.has(route) ||
          deploymentRoutes.has(route) ||
          openShellNetworkRouteMayOverlap(idleNetworks, route) ||
          publicRoutes.some(
            (other) =>
              other !== route &&
              hostPatternsMayOverlap(other.host, route.host) &&
              other.port === port &&
              openShellCredentialPathsOverlap(other.path, route.path),
          )
        ) {
          credentialPolicyFailure();
        }
        deploymentRoutes.set(route, grant.bindingRef);
      }
    }
  }
  const compiled: readonly ((typeof routes)[number] | OpenShellPublicRoute)[] = [
    ...routes,
    ...publicRoutes,
  ];
  function stagedRuleName(route: (typeof compiled)[number], index: number) {
    const matching = initial.additions.filter(
      (grant) =>
        grant.binary === route.binary &&
        grant.host.toLowerCase() === route.host.toLowerCase() &&
        grant.ports.some(({ from, to }) => from <= route.port && route.port <= to),
    );
    const originalName =
      matching.length === 1 ? `${AGENT_POLICY_PREFIX}${matching[0]!.id}` : undefined;
    const matchingRoutes =
      originalName === undefined
        ? []
        : compiled.filter(
            (candidate) =>
              candidate.binary === route.binary &&
              candidate.host.toLowerCase() === route.host.toLowerCase() &&
              matching[0]!.ports.some(
                ({ from, to }) => from <= candidate.port && candidate.port <= to,
              ),
          );
    return originalName !== undefined && matchingRoutes.length === 1 && replaced.has(originalName)
      ? originalName
      : `${OPEN_SHELL_STAGED_HTTP_RULE_PREFIX}${sha256Hex(JSON.stringify([route.binary, route.host.toLowerCase(), route.port, route.path, "provider" in route ? route.provider : "public", index]), 16)}`;
  }
  const groupedPublicRoutes = new Map<
    string,
    {
      readonly bindingRef: string;
      readonly binary: string;
      readonly port: number;
      readonly path: string;
      readonly rules: OpenShellPublicRoute["rules"];
      readonly denyRules: readonly { readonly method: "HEAD"; readonly path: string }[];
      readonly entries: { readonly route: OpenShellPublicRoute; readonly index: number }[];
    }
  >();
  for (const [index, route] of compiled.entries()) {
    // Repository delivery is compiled by the selected Proxy with exact Git query rules.
    if ("provider" in route && route.binding.consumer.kind === "repository") {
      continue;
    }
    if (
      "provider" in route &&
      activeBindingRefs !== undefined &&
      !activeBindingRefs.has(route.binding.bindingRef)
    ) {
      continue;
    }
    const isPublic = !("provider" in route);
    const metadata = isPublic && metadataRoutes.has(route);
    if (isPublic && deploymentRoutes.has(route)) {
      const bindingRef = deploymentRoutes.get(route)!;
      if (activeBindingRefs !== undefined && !activeBindingRefs.has(bindingRef)) {
        continue;
      }
      const denyRules = publicRouteDenyRules(route);
      const groupKey = JSON.stringify([
        bindingRef,
        route.binary,
        route.port,
        route.path,
        route.rules,
        denyRules,
      ]);
      let group = groupedPublicRoutes.get(groupKey);
      if (!group) {
        group = {
          bindingRef,
          binary: route.binary,
          port: route.port,
          path: route.path,
          rules: route.rules,
          denyRules,
          entries: [],
        };
        groupedPublicRoutes.set(groupKey, group);
      }
      group.entries.push({ route, index });
      continue;
    }
    const name = stagedRuleName(route, index);
    if (Object.hasOwn(admitted, name)) {
      credentialPolicyFailure();
    }
    const endpointPath = "provider" in route ? route.endpointPath : route.path;
    const rule = {
      name,
      binaries: [{ path: route.binary }],
      endpoints: [
        {
          host: route.host,
          ports: [route.port],
          ...(endpointPath === undefined ? {} : { path: endpointPath }),
          protocol: "provider" in route ? route.protocol : "rest",
          ...("provider" in route && route.protocol === "mcp" ? { mcp: route.mcp } : {}),
          enforcement: "NETWORK_ENFORCEMENT_MODE_ENFORCE",
          rules: route.rules,
          ...("provider" in route ? openShellCredentialMethodLimits(route) : {}),
          // OpenShell treats HEAD as a GET match unless an explicit deny takes precedence.
          ...(metadata ? { deny_rules: [{ method: "HEAD", path: route.path }] } : {}),
          ...("provider" in route ? { credential_binding: { provider: route.provider } } : {}),
        },
      ],
    };
    admitted[name] = rule;
    if (metadata) {
      // A Source withdrawal can reach the Sandbox before credential deployment finishes.
      idleNetworks[name] = rule;
      metadataRuleNames.set(route.path, name);
    }
  }
  for (const group of groupedPublicRoutes.values()) {
    let name: string;
    if (group.entries.length === 1) {
      const { route, index } = group.entries[0]!;
      name = stagedRuleName(route, index);
    } else {
      name = `${OPEN_SHELL_STAGED_HTTP_RULE_PREFIX}${sha256Hex(
        JSON.stringify([
          "public-group",
          group.bindingRef,
          group.binary,
          group.port,
          group.path,
          group.rules,
          group.denyRules,
          group.entries.map(({ route }) => route.host.toLowerCase()),
        ]),
        16,
      )}`;
    }
    if (Object.hasOwn(admitted, name)) {
      credentialPolicyFailure();
    }
    admitted[name] = {
      name,
      binaries: [{ path: group.binary }],
      endpoints: group.entries.map(({ route }) => ({
        host: route.host,
        ports: [route.port],
        path: route.path,
        protocol: "rest",
        enforcement: "NETWORK_ENFORCEMENT_MODE_ENFORCE",
        rules: group.rules,
        ...(group.denyRules.length > 0 ? { deny_rules: group.denyRules } : {}),
      })),
    };
    deploymentRuleBindings.set(name, group.bindingRef);
    if (group.bindingRef === "repository") {
      repositoryPublicRuleNames.add(name);
    }
  }
  return {
    metadataRuleNames,
    ordinary: additions,
    credentialRoutes: routes,
    idle: { ...policy, network_policies: idleNetworks },
    admitted: { ...policy, network_policies: admitted },
    repositoryPublicRuleNames,
    deploymentRuleBindings,
    activeRoutes: activeBindingRefs
      ? routes.filter(({ binding }) => activeBindingRefs.has(binding.bindingRef))
      : routes,
  };
}

// A Worker can lose its lease after OpenShell accepts a write. Withdrawal must
// remove the credential even then, without restoring or granting any Agent rule.
export function withLoadedAgentRules(
  { admitted, ordinary }: ReturnType<typeof stagedCredentialPolicies>,
  current: Readonly<Record<string, unknown>>,
) {
  const networks = { ...admitted.network_policies };
  for (const name of Object.keys(ordinary)) {
    delete networks[name];
  }
  for (const [name, rule] of Object.entries(asRecord(current.network_policies) ?? {})) {
    if (!Object.hasOwn(networks, name) && isAgentNetworkRule(name, rule)) {
      networks[name] = rule;
    }
  }
  return { ...admitted, network_policies: networks };
}

/** Withdraw only the selected binding. Never restore a route already removed by another withdrawal. */
export function reduceStagedCredentialPolicy(
  admitted: Readonly<Record<string, unknown>>,
  current: Readonly<Record<string, unknown>>,
  routes: readonly OpenShellCredentialRoute[],
  bindingRef: string,
  deploymentRuleBindings: ReadonlyMap<string, string> = new Map(),
  metadataFallbacks: ReadonlyMap<string, unknown> = new Map(),
) {
  const networks = asRecord(admitted.network_policies);
  const loaded = asRecord(current.network_policies);
  if (!networks || !loaded) {
    throw new SandboxNetworkPolicyConflictError(
      "The current staged Sandbox policy is unavailable.",
    );
  }
  const expected = { ...networks };
  const remaining = { ...networks };
  const matched = new Set<OpenShellCredentialRoute>();
  const retained: OpenShellCredentialRoute[] = [];
  for (const [name, value] of Object.entries(networks)) {
    const rule = asRecord(value);
    const endpoints = rule?.endpoints;
    if (!Array.isArray(endpoints) || endpoints.length !== 1) {
      continue;
    }
    const endpoint = asRecord(endpoints[0]);
    const provider = asRecord(endpoint?.credential_binding)?.provider;
    const route = routes.find(
      (candidate) =>
        candidate.provider === provider &&
        candidate.endpointPath === endpoint?.path &&
        candidate.host === endpoint?.host &&
        sameOpenShellPolicy(rule?.binaries, [{ path: candidate.binary }]) &&
        sameOpenShellPolicy(endpoint?.ports, [candidate.port]),
    );
    if (!route) {
      continue;
    }
    if (matched.has(route)) {
      throw new SandboxNetworkPolicyConflictError("A staged credential route is duplicated.");
    }
    matched.add(route);
    // A prior withdrawal may already have restored the exact, unbound metadata GET.
    const fallback = metadataFallbacks.get(name);
    if (fallback && sameOpenShellPolicy(loaded[name], fallback)) {
      expected[name] = fallback;
      remaining[name] = fallback;
      continue;
    }
    if (!Object.hasOwn(loaded, name)) {
      delete expected[name];
      delete remaining[name];
      continue;
    }

    // Earlier Plugin reads used literal paths and lacked the HEAD denial. Accept
    // that exact shape only for withdrawal. Write the stricter rule if it stays.
    if (
      route.binding.consumer.kind === "plugin" &&
      validRequestPath(route.endpointPath, false) &&
      sameOpenShellPolicy(endpoint?.deny_rules, [{ method: "HEAD", path: route.endpointPath }])
    ) {
      const previous = { ...rule, endpoints: [{ ...endpoint, deny_rules: undefined }] };
      if (sameOpenShellPolicy(loaded[name], previous)) {
        expected[name] = previous;
      }
    }
    if (route.binding.bindingRef === bindingRef) {
      if (fallback) {
        remaining[name] = fallback;
      } else {
        delete remaining[name];
      }
    } else {
      retained.push(route);
    }
  }
  const selected = routes.filter((route) => route.binding.bindingRef === bindingRef);
  const retainedBindings = new Set(retained.map(({ binding }) => binding.bindingRef));
  for (const [name, owner] of deploymentRuleBindings) {
    if (!retainedBindings.has(owner) && !Object.hasOwn(loaded, name)) {
      delete expected[name];
    }
    if (owner === bindingRef || !Object.hasOwn(loaded, name)) {
      delete remaining[name];
    }
  }
  if (
    matched.size !== routes.length ||
    selected.length === 0 ||
    !sameOpenShellPolicy(current, { ...admitted, network_policies: expected })
  ) {
    throw new SandboxNetworkPolicyConflictError(
      "The current Sandbox policy differs from the admitted credential routes.",
    );
  }
  const overlapsSelected = (policies: Record<string, unknown>) => {
    const checked = { ...policies };
    for (const [name, fallback] of metadataFallbacks) {
      if (sameOpenShellPolicy(checked[name], fallback)) {
        delete checked[name];
      }
    }
    return (
      selected.some((route) =>
        openShellNetworkRouteMayOverlap(
          openShellNetworksOverlappingCredentialPath(checked, route),
          route,
        ),
      ) ||
      [...deploymentRuleBindings].some(
        ([name, owner]) => owner === bindingRef && Object.hasOwn(policies, name),
      )
    );
  };
  if (overlapsSelected(remaining)) {
    throw new SandboxNetworkPolicyConflictError(
      "The reduced Sandbox policy still permits the selected credential path.",
    );
  }
  return { reduced: { ...admitted, network_policies: remaining }, retained, overlapsSelected };
}
