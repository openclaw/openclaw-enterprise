import {
  validRequestPath,
  type AgentRevision,
  type SandboxPolicySnapshot,
} from "@openclaw-enterprise/contracts";
import { SandboxNetworkPolicyConflictError } from "@openclaw-enterprise/occ";
import { asRecord, sha256Hex } from "@openclaw-enterprise/utils";

import { GITHUB_ACTIONS_DOWNLOAD_HOSTS } from "../../repo/github/actions-downloads.ts";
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
import { openShellRepositoryMetadataRequest } from "./git-network-policy.ts";
import {
  AGENT_POLICY_PREFIX,
  OPEN_SHELL_STAGED_HTTP_RULE_PREFIX,
  openShellAgentNetworkRules,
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
): {
  readonly idle: Readonly<Record<string, unknown>>;
  readonly admitted: Readonly<Record<string, unknown>>;
  readonly repositoryPublicRuleNames: ReadonlySet<string>;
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
  const extraPrefix = "oce-staged-extra-";
  const trusted = Object.fromEntries(
    Object.entries(networks).filter(
      ([name]) =>
        !name.startsWith(AGENT_POLICY_PREFIX) &&
        !name.startsWith(extraPrefix) &&
        !name.startsWith(OPEN_SHELL_STAGED_HTTP_RULE_PREFIX) &&
        !name.startsWith(OPEN_SHELL_PROXY_CREDENTIAL_RULE_PREFIX) &&
        !Object.hasOwn(defaults, name),
    ),
  );
  const additions = openShellAgentNetworkRules(snapshot.additions) as Record<string, unknown>;
  const original = { ...additions };
  for (const [name, rule] of Object.entries(additions)) {
    const desired = withoutHttpRoutes(rule);
    if (sameOpenShellPolicy(rule, desired)) {
      continue;
    }
    delete additions[name];
    if (desired !== undefined) {
      const extraName = `${extraPrefix}${sha256Hex(name, 12)}`;
      if (Object.hasOwn(defaults, extraName) || Object.hasOwn(additions, extraName)) {
        credentialPolicyFailure();
      }
      additions[extraName] = { ...asRecord(desired), name: extraName };
    }
  }
  const idleNetworks = { ...trusted, ...desiredDefaults, ...additions };
  const admitted: Record<string, unknown> = { ...idleNetworks };
  const repositoryPublicRuleNames = new Set<string>();
  const repositoryMetadata = (revision.sandboxPolicy?.repositoryNetworkPolicy?.grants ?? []).map(
    ({ repository }) => openShellRepositoryMetadataRequest(repository),
  );
  const metadataRoutes = new Set<OpenShellPublicRoute>();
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
  const hasRepositoryBinding = deployment.bindings.some(
    ({ consumer, bindingRef }) => consumer.kind === "repository" && bindingRef === "repository",
  );
  const actionsDownloadRoutes = new Set<OpenShellPublicRoute>();
  if (hasRepositoryBinding) {
    for (const route of publicRoutes) {
      if (metadataRoutes.has(route)) {
        continue;
      }
      if (
        route.binary === "/usr/local/bin/gh" &&
        GITHUB_ACTIONS_DOWNLOAD_HOSTS.has(route.host.toLowerCase()) &&
        route.port === 443 &&
        route.path === "/**" &&
        route.rules.length === 1 &&
        route.rules[0]?.allow.method === "GET" &&
        route.rules[0].allow.path === "/**"
      ) {
        if (
          openShellNetworkRouteMayOverlap(idleNetworks, route) ||
          publicRoutes.some(
            (other) =>
              other !== route &&
              other.host.toLowerCase() === route.host.toLowerCase() &&
              other.port === route.port &&
              openShellCredentialPathsOverlap(other.path, route.path),
          )
        ) {
          credentialPolicyFailure();
        }
        actionsDownloadRoutes.add(route);
      }
    }
  }
  const compiled: readonly ((typeof routes)[number] | OpenShellPublicRoute)[] = [
    ...routes,
    ...publicRoutes,
  ];
  const groupedPublicRoutes = new Map<
    string,
    {
      readonly repositoryScoped: boolean;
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
    if (isPublic && actionsDownloadRoutes.has(route)) {
      if (activeBindingRefs !== undefined && !activeBindingRefs.has("repository")) {
        continue;
      }
      const denyRules = publicRouteDenyRules(route);
      const groupKey = JSON.stringify([
        true,
        route.binary,
        route.port,
        route.path,
        route.rules,
        denyRules,
      ]);
      let group = groupedPublicRoutes.get(groupKey);
      if (!group) {
        group = {
          repositoryScoped: true,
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
        : `${OPEN_SHELL_STAGED_HTTP_RULE_PREFIX}${sha256Hex(JSON.stringify([route.binary, route.host.toLowerCase(), route.port, route.path, "provider" in route ? route.provider : "public", index]), 16)}`;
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
    }
  }
  for (const group of groupedPublicRoutes.values()) {
    let name: string;
    if (group.entries.length === 1) {
      const { route, index } = group.entries[0]!;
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
      name =
        originalName !== undefined &&
        matchingRoutes.length === 1 &&
        Object.hasOwn(original, originalName)
          ? originalName
          : `${OPEN_SHELL_STAGED_HTTP_RULE_PREFIX}${sha256Hex(JSON.stringify([route.binary, route.host.toLowerCase(), route.port, route.path, "public", index]), 16)}`;
    } else {
      name = `${OPEN_SHELL_STAGED_HTTP_RULE_PREFIX}${sha256Hex(
        JSON.stringify([
          "public-group",
          group.repositoryScoped,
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
    if (group.repositoryScoped) {
      repositoryPublicRuleNames.add(name);
    }
  }
  return {
    idle: { ...policy, network_policies: idleNetworks },
    admitted: { ...policy, network_policies: admitted },
    repositoryPublicRuleNames,
  };
}

/** Withdraw only the selected binding. Never restore a route already removed by another withdrawal. */
export function reduceStagedCredentialPolicy(
  admitted: Readonly<Record<string, unknown>>,
  current: Readonly<Record<string, unknown>>,
  routes: readonly OpenShellCredentialRoute[],
  bindingRef: string,
  repositoryPublicRuleNames: ReadonlySet<string> = new Set(),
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
      delete remaining[name];
    } else {
      retained.push(route);
    }
  }
  const selected = routes.filter((route) => route.binding.bindingRef === bindingRef);
  const withdrawingRepository = selected.some(({ binding }) => binding.consumer.kind === "repository");
  const retainingRepository = retained.some(({ binding }) => binding.consumer.kind === "repository");
  for (const name of repositoryPublicRuleNames) {
    if (!retainingRepository && !Object.hasOwn(loaded, name)) {
      delete expected[name];
    }
    if (withdrawingRepository || !Object.hasOwn(loaded, name)) {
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
  const overlapsSelected = (policies: Record<string, unknown>) =>
    selected.some((route) =>
      openShellNetworkRouteMayOverlap(
        openShellNetworksOverlappingCredentialPath(policies, route.path),
        route,
      ),
    ) || (withdrawingRepository && [...repositoryPublicRuleNames].some((name) => Object.hasOwn(policies, name)));
  if (overlapsSelected(remaining)) {
    throw new SandboxNetworkPolicyConflictError(
      "The reduced Sandbox policy still permits the selected credential path.",
    );
  }
  return { reduced: { ...admitted, network_policies: remaining }, retained, overlapsSelected };
}
