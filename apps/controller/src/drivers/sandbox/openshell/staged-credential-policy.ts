import {
  ANY_EXECUTABLE,
  type AgentRevision,
  type SandboxPolicySnapshot,
} from "@openclaw-enterprise/contracts";
import { SandboxNetworkPolicyConflictError } from "@openclaw-enterprise/occ";
import { asRecord, sha256Hex } from "@openclaw-enterprise/utils";

import {
  compileOpenShellCredentialPolicy,
  credentialPolicyFailure,
  openShellCredentialPathsOverlap,
  openShellHostedPluginMethodLimits,
  OPEN_SHELL_PROXY_CREDENTIAL_RULE_PREFIX,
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
  if (options?.allowRetainedOverlap !== true) {
    for (const grant of snapshot.additions) {
      const name = `${AGENT_POLICY_PREFIX}${grant.id}`;
      const rule = original[name];
      for (const route of httpDestinations) {
        if (!openShellNetworkRouteMayOverlap({ [name]: rule }, route)) {
          continue;
        }
        const replaced =
          routes.find(
            (candidate) =>
              (candidate.binding.consumer.kind === "model" ||
                candidate.binding.consumer.kind === "credential_source") &&
              candidate.binary === ANY_EXECUTABLE &&
              candidate.host.toLowerCase() === grant.host.toLowerCase() &&
              candidate.port === route.port,
          ) ??
          routes.find(
            (candidate) =>
              (candidate.binding.consumer.kind === "model" ||
                candidate.binding.consumer.kind === "credential_source") &&
              candidate.binary === grant.binary &&
              candidate.host.toLowerCase() === grant.host.toLowerCase() &&
              candidate.port === route.port,
          );
        if (
          !replaced ||
          ((route.binary === grant.binary || route.binary === ANY_EXECUTABLE) &&
            (!("binding" in route) ||
              (route.binding.consumer.kind !== "model" &&
                route.binding.consumer.kind !== "credential_source"))) ||
          (replaced.binary !== ANY_EXECUTABLE &&
            snapshot.additions.filter((candidate) =>
              openShellNetworkRouteMayOverlap(
                {
                  [`${AGENT_POLICY_PREFIX}${candidate.id}`]:
                    original[`${AGENT_POLICY_PREFIX}${candidate.id}`],
                },
                replaced,
              ),
            ).length !== 1)
        ) {
          throw new SandboxNetworkPolicyConflictError(
            "The requested network additions overlap a staged credential route.",
          );
        }
      }
    }
  }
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
