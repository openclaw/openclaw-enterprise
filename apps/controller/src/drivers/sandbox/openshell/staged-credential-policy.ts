import {
  ANY_EXECUTABLE,
  type AgentRevision,
  type SandboxNetworkGrant,
  type SandboxPolicySnapshot,
} from "@openclaw-enterprise/contracts";
import { SandboxNetworkPolicyConflictError } from "@openclaw-enterprise/occ";
import { asRecord, sha256Hex } from "@openclaw-enterprise/utils";

import {
  compileOpenShellCredentialPolicy,
  credentialPolicyFailure,
  openShellCredentialPathsOverlap,
  openShellHostedPluginMethodLimits,
  openShellNetworksOverlappingCredentialPath,
  OPEN_SHELL_PROXY_CREDENTIAL_RULE_PREFIX,
  type OpenShellCredentialRoute,
} from "./credential-policy.ts";
import { openShellRepositoryMetadataRequest } from "./git-network-policy.ts";
import {
  AGENT_POLICY_PREFIX,
  OPEN_SHELL_STAGED_EXTRA_RULE_PREFIX,
  OPEN_SHELL_STAGED_HTTP_RULE_PREFIX,
  isCredentialFreeAgentL4Rule,
  openShellAgentNetworkRules,
  openShellNetworkRouteMayOverlap,
  sameOpenShellPolicy,
} from "./policy.ts";
import { OpenShellSandboxConfigurationFailure } from "./errors.ts";

type OpenShellPublicRoute = ReturnType<
  typeof compileOpenShellCredentialPolicy
>["publicRoutes"][number];

function isDirectOrModelConsumer(kind: OpenShellCredentialRoute["binding"]["consumer"]["kind"]) {
  return kind === "model" || kind === "credential_source";
}

function assertNoDisallowedGrantOverlap(
  additions: readonly SandboxNetworkGrant[],
  originalRules: Readonly<Record<string, unknown>>,
  routes: readonly OpenShellCredentialRoute[],
  httpDestinations: readonly (OpenShellCredentialRoute | OpenShellPublicRoute)[],
): void {
  const ruleFor = (grant: SandboxNetworkGrant) => ({
    [`${AGENT_POLICY_PREFIX}${grant.id}`]: originalRules[`${AGENT_POLICY_PREFIX}${grant.id}`],
  });
  for (const grant of additions) {
    const grantRule = ruleFor(grant);
    const host = grant.host.toLowerCase();
    for (const route of httpDestinations) {
      if (!openShellNetworkRouteMayOverlap(grantRule, route)) {
        continue;
      }
      const matchesGrant = (candidate: OpenShellCredentialRoute, binary: string) =>
        isDirectOrModelConsumer(candidate.binding.consumer.kind) &&
        candidate.binary === binary &&
        candidate.host.toLowerCase() === host &&
        candidate.port === route.port;
      const replaced =
        routes.find((candidate) => matchesGrant(candidate, ANY_EXECUTABLE)) ??
        routes.find((candidate) => matchesGrant(candidate, grant.binary));
      const conflictsWithNonReplaceableRoute =
        (route.binary === grant.binary || route.binary === ANY_EXECUTABLE) &&
        (!("binding" in route) || !isDirectOrModelConsumer(route.binding.consumer.kind));
      const singleExecutableMultiOverlap =
        replaced !== undefined &&
        replaced.binary !== ANY_EXECUTABLE &&
        additions.filter((candidate) =>
          openShellNetworkRouteMayOverlap(ruleFor(candidate), replaced),
        ).length !== 1;
      if (!replaced || conflictsWithNonReplaceableRoute || singleExecutableMultiOverlap) {
        throw new SandboxNetworkPolicyConflictError(
          "The requested network additions overlap a staged credential route.",
        );
      }
    }
  }
}

/** Match single-endpoint credential rules in a policy map back to their compiled routes. */
export function matchOpenShellCredentialRules(
  networks: Readonly<Record<string, unknown>>,
  routes: readonly OpenShellCredentialRoute[],
): Map<
  string,
  { readonly route: OpenShellCredentialRoute; readonly rule: Record<string, unknown> }
> {
  const matched = new Map<
    string,
    { readonly route: OpenShellCredentialRoute; readonly rule: Record<string, unknown> }
  >();
  for (const [name, value] of Object.entries(networks)) {
    const rule = asRecord(value);
    const endpoints = rule?.endpoints;
    if (!rule || !Array.isArray(endpoints) || endpoints.length !== 1) {
      continue;
    }
    const endpoint = asRecord(endpoints[0]);
    const provider = asRecord(endpoint?.credential_binding)?.provider;
    const route = routes.find(
      (candidate) =>
        candidate.provider === provider &&
        candidate.endpointPath === endpoint?.path &&
        candidate.host === endpoint?.host &&
        sameOpenShellPolicy(rule.binaries, [{ path: candidate.binary }]) &&
        sameOpenShellPolicy(endpoint?.ports, [candidate.port]),
    );
    if (route) {
      matched.set(name, { route, rule });
    }
  }
  return matched;
}

/** Whether any network rule in `networks` can reach any of the compiled credential routes. */
export function openShellNetworksOverlapRoutes(
  networks: Readonly<Record<string, unknown>>,
  routes: readonly OpenShellCredentialRoute[],
): boolean {
  return routes.some((route) =>
    openShellNetworkRouteMayOverlap(
      openShellNetworksOverlappingCredentialPath(networks, route.path),
      route,
    ),
  );
}

/**
 * Whether a live rule is an exact untouched pre-upgrade credential-free Agent L4 addition
 * that overlaps one of `targetRoutes`.
 */
export function isRetainedOverlappingAgentAddition(
  name: string,
  value: unknown,
  admittedNetworks: Readonly<Record<string, unknown>>,
  ownedRuleNames: ReadonlySet<string>,
  targetRoutes: readonly OpenShellCredentialRoute[],
): boolean {
  return (
    !ownedRuleNames.has(name) &&
    Object.hasOwn(admittedNetworks, name) &&
    isCredentialFreeAgentL4Rule(name, admittedNetworks[name]) &&
    sameOpenShellPolicy(value, admittedNetworks[name]) &&
    openShellNetworksOverlapRoutes({ [name]: value }, targetRoutes)
  );
}

/** Verify the live staged policy against `admitted` and remove `bindingRef`'s credential routes. */
export function reduceStagedCredentialPolicy(input: {
  readonly admitted: Readonly<Record<string, unknown>>;
  readonly admittedNetworks: Readonly<Record<string, unknown>>;
  readonly currentPolicy: Readonly<Record<string, unknown>>;
  readonly currentNetworks: Readonly<Record<string, unknown>>;
  readonly routes: readonly OpenShellCredentialRoute[];
  readonly publicRoutes: readonly OpenShellPublicRoute[];
  readonly selected: readonly OpenShellCredentialRoute[];
  readonly bindingRef: string;
}): Readonly<Record<string, unknown>> & { readonly network_policies: Record<string, unknown> } {
  const {
    admitted,
    admittedNetworks,
    currentPolicy,
    currentNetworks,
    routes,
    selected,
    bindingRef,
  } = input;
  const httpDestinations = [...routes, ...input.publicRoutes];
  const removable = matchOpenShellCredentialRules(admittedNetworks, routes);
  const removableNames = new Set(removable.keys());
  if (
    removable.size !== routes.length ||
    [...removable.values()].filter(({ route }) => route.binding.bindingRef === bindingRef)
      .length !== selected.length
  ) {
    throw new SandboxNetworkPolicyConflictError(
      "The admitted staged credential routes differ from the revision.",
    );
  }
  // Live Agent policy edits can rename a model or direct credential rule between
  // `oce-agent-<grantId>` and `oce-staged-http-<hash>` without altering its binaries, endpoint,
  // rules, or provider binding. Match current credential rules 1-to-1 by exact rule content.
  const currentRemovable = new Map<string, string>();
  const matchedAdmittedRemovable = new Map<string, string>();
  for (const [currentName, currentValue] of Object.entries(currentNetworks)) {
    for (const [admittedName, { route, rule }] of removable.entries()) {
      if (matchedAdmittedRemovable.has(admittedName)) {
        continue;
      }
      const nameAllowed =
        currentName === admittedName ||
        (isDirectOrModelConsumer(route.binding.consumer.kind) &&
          (currentName.startsWith(OPEN_SHELL_STAGED_HTTP_RULE_PREFIX) ||
            currentName.startsWith(AGENT_POLICY_PREFIX)));
      if (nameAllowed && sameOpenShellPolicy({ ...rule, name: currentName }, currentValue)) {
        currentRemovable.set(currentName, route.binding.bindingRef);
        matchedAdmittedRemovable.set(admittedName, currentName);
        break;
      }
    }
  }
  // Classify current Agent L4 additions from current content and matches (not admitted names),
  // because a live edit can reuse a grant ID (e.g. `oce-agent-model`) for a disjoint destination.
  const isCurrentAgentAddition = (name: string, value: unknown): boolean =>
    !currentRemovable.has(name) &&
    isCredentialFreeAgentL4Rule(name, value) &&
    !httpDestinations.some((route) => openShellNetworkRouteMayOverlap({ [name]: value }, route));
  const retained: Record<string, unknown> = {};
  for (const [admittedName, admittedValue] of Object.entries(admittedNetworks)) {
    if (removable.has(admittedName)) {
      const currentName = matchedAdmittedRemovable.get(admittedName);
      if (currentName !== undefined) {
        retained[currentName] = currentNetworks[currentName];
      }
    } else if (isCredentialFreeAgentL4Rule(admittedName, admittedValue)) {
      if (
        Object.hasOwn(currentNetworks, admittedName) &&
        (isCurrentAgentAddition(admittedName, currentNetworks[admittedName]) ||
          (!currentRemovable.has(admittedName) &&
            sameOpenShellPolicy(currentNetworks[admittedName], admittedValue)))
      ) {
        retained[admittedName] = currentNetworks[admittedName];
      }
    } else if (!Object.hasOwn(currentNetworks, admittedName)) {
      throw new SandboxNetworkPolicyConflictError(
        "The current Sandbox policy differs from the admitted credential routes.",
      );
    } else {
      retained[admittedName] = admittedValue;
    }
  }
  for (const [currentName, currentValue] of Object.entries(currentNetworks)) {
    if (
      !Object.hasOwn(retained, currentName) &&
      isCurrentAgentAddition(currentName, currentValue)
    ) {
      retained[currentName] = currentValue;
    }
  }
  if (!sameOpenShellPolicy(currentPolicy, { ...admitted, network_policies: retained })) {
    throw new SandboxNetworkPolicyConflictError(
      "The current Sandbox policy differs from the admitted credential routes.",
    );
  }
  // Remove the selected binding's credential rules plus any exact untouched pre-upgrade
  // overlapping L4 addition so verified withdrawal and retirement succeed fail-closed.
  const reduced = {
    ...admitted,
    network_policies: Object.fromEntries(
      Object.entries(currentNetworks).filter(
        ([name, value]) =>
          currentRemovable.get(name) !== bindingRef &&
          !isRetainedOverlappingAgentAddition(
            name,
            value,
            admittedNetworks,
            removableNames,
            selected,
          ),
      ),
    ),
  };
  if (openShellNetworksOverlapRoutes(reduced.network_policies, selected)) {
    throw new SandboxNetworkPolicyConflictError(
      "The reduced Sandbox policy still permits the selected credential path.",
    );
  }
  return reduced;
}

function stagedHttpRuleName(
  route: {
    readonly binary: string;
    readonly host: string;
    readonly port: number;
    readonly path: string;
    readonly provider?: string;
  },
  index: number,
): string {
  return `${OPEN_SHELL_STAGED_HTTP_RULE_PREFIX}${sha256Hex(JSON.stringify([route.binary, route.host.toLowerCase(), route.port, route.path, route.provider ?? "public", index]), 16)}`;
}

export function stagedAdmittedHttpRuleNames(
  revision: Readonly<AgentRevision>,
  defaults: SandboxPolicySnapshot["defaults"],
  nativeSourceOwner = false,
): ReadonlySet<string> {
  const deployment = revision.credentialDeployment;
  if (!deployment) {
    return new Set();
  }
  const { credentialRoutes, publicRoutes } = compileOpenShellCredentialPolicy(
    deployment,
    defaults,
    nativeSourceOwner,
  );
  const compiled = [...credentialRoutes, ...publicRoutes];
  const names = new Set<string>();
  for (const [index, route] of compiled.entries()) {
    if ("provider" in route && route.binding.consumer.kind === "repository") {
      continue;
    }
    names.add(stagedHttpRuleName(route, index));
  }
  return names;
}

export function stagedCredentialPolicies(
  policy: Readonly<Record<string, unknown>>,
  revision: Readonly<AgentRevision>,
  snapshot: SandboxPolicySnapshot,
  activeBindingRefs?: ReadonlySet<string>,
  nativeSourceOwner = false,
  options?: { readonly allowRetainedOverlap?: boolean },
): {
  readonly idle: Readonly<Record<string, unknown>>;
  readonly admitted: Readonly<Record<string, unknown>>;
} {
  const deployment = revision.credentialDeployment;
  if (!deployment) {
    credentialPolicyFailure();
  }
  const { credentialRoutes: routes, publicRoutes } = compileOpenShellCredentialPolicy(
    deployment,
    snapshot.defaults,
    nativeSourceOwner,
  );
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
    const desired = withoutHttpRoutes(rule);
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
        !name.startsWith(OPEN_SHELL_STAGED_EXTRA_RULE_PREFIX) &&
        !name.startsWith(OPEN_SHELL_STAGED_HTTP_RULE_PREFIX) &&
        !name.startsWith(OPEN_SHELL_PROXY_CREDENTIAL_RULE_PREFIX) &&
        !Object.hasOwn(defaults, name),
    ),
  );
  const additions = openShellAgentNetworkRules(snapshot.additions) as Record<string, unknown>;
  const original = { ...additions };
  if (options?.allowRetainedOverlap !== true) {
    assertNoDisallowedGrantOverlap(snapshot.additions, original, routes, httpDestinations);
  }
  for (const [name, rule] of Object.entries(additions)) {
    const desired = withoutHttpRoutes(rule);
    if (sameOpenShellPolicy(rule, desired)) {
      continue;
    }
    delete additions[name];
    if (desired !== undefined) {
      const extraName = `${OPEN_SHELL_STAGED_EXTRA_RULE_PREFIX}${sha256Hex(name, 12)}`;
      if (Object.hasOwn(defaults, extraName) || Object.hasOwn(additions, extraName)) {
        credentialPolicyFailure();
      }
      additions[extraName] = { ...asRecord(desired), name: extraName };
    }
  }
  const idleNetworks = { ...trusted, ...desiredDefaults, ...additions };
  const admitted: Record<string, unknown> = { ...idleNetworks };
  const repositoryMetadata = (revision.sandboxPolicy?.repositoryNetworkPolicy?.grants ?? []).map(
    ({ repository }) => openShellRepositoryMetadataRequest(repository),
  );
  const metadataRoutes = new Set<(typeof publicRoutes)[number]>();
  for (const metadata of repositoryMetadata) {
    if (
      !deployment.networkAccessPolicy.allowed.some((request) =>
        sameOpenShellPolicy(request, metadata),
      )
    ) {
      continue;
    }
    const route = publicRoutes.find(
      (candidate) =>
        candidate.binary === metadata.binary &&
        candidate.host.toLowerCase() === metadata.host &&
        candidate.port === metadata.ports[0]!.from &&
        candidate.path === metadata.requestPolicy.path,
    );
    if (
      !route ||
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
  const compiled: readonly ((typeof routes)[number] | (typeof publicRoutes)[number])[] = [
    ...routes,
    ...publicRoutes,
  ];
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
    const matching = snapshot.additions.filter(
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
    const name =
      originalName !== undefined &&
      matchingRoutes.length === 1 &&
      Object.hasOwn(original, originalName)
        ? originalName
        : stagedHttpRuleName(route, index);
    if (Object.hasOwn(admitted, name)) {
      credentialPolicyFailure();
    }
    const metadata = !("provider" in route) && metadataRoutes.has(route);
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
          ...("provider" in route ? openShellHostedPluginMethodLimits(route) : {}),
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
    }
  }
  return {
    idle: { ...policy, network_policies: idleNetworks },
    admitted: { ...policy, network_policies: admitted },
  };
}
