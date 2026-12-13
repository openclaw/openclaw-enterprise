import { isDeepStrictEqual } from "node:util";
import { isLabelGlob, hostPatternsMayOverlap } from "@openclaw-enterprise/contracts";
import {
  ANY_EXECUTABLE,
  bindingUsesHeader,
  DIRECT_CREDENTIAL_ENVIRONMENT_MAX_LENGTH,
  isStandardHttpMethod,
  validateInjectionRules,
  pathCovered,
  validRequestPath,
  type AgentRevision,
  type DeploymentCredentialBinding,
  type DeploymentPolicy,
  type DeploymentRequestMatch,
} from "@openclaw-enterprise/contracts";
import { asRecord, numericLastLabel, sha256Hex } from "@openclaw-enterprise/utils";

import { openShellProviderName } from "../../../backends/openshell/backend.ts";
import { CODEX_HOSTED_PLUGIN_API } from "../../plugin/hosted-catalog.ts";
import {
  deploymentForRevision,
  managedMcpRequests,
  managedMcpSettings,
  managedPluginRequestAllowed,
} from "../../plugin/managed-catalog.ts";
import { OPEN_SHELL_CODEX_BINARIES } from "./codex-artifacts.ts";
import { managedMcpRule } from "./managed-mcp-policy.ts";
import { OpenShellSandboxConfigurationFailure } from "./errors.ts";
import {
  hasPublicGitReads,
  isPublicGitReadRule,
  PUBLIC_GIT_DESTINATION,
  PUBLIC_GIT_READ_RULE_NAME,
} from "./git-network-policy.ts";
import {
  openShellHostCovers,
  openShellHostMayOverlap,
  openShellNetworkRouteMayOverlap,
} from "./policy.ts";

export { OPEN_SHELL_PROXY_CREDENTIAL_RULE_PREFIX } from "./policy.ts";

interface OpenShellCredentialRouteBase {
  readonly binding: DeploymentCredentialBinding;
  readonly provider: string;
  readonly binary: string;
  readonly host: string;
  readonly port: number;
  readonly path: string;
  readonly endpointPath?: string;
}

type RestRule = {
  allow: {
    method: string;
    path: string;
    query?: Readonly<Record<string, { readonly glob: string }>>;
  };
};
type McpRule = ReturnType<typeof managedMcpRule>;
type RestCredentialRoute = OpenShellCredentialRouteBase & {
  readonly protocol: "rest";
  readonly rules: readonly RestRule[];
};
type McpCredentialRoute = OpenShellCredentialRouteBase & {
  readonly protocol: "mcp";
  readonly mcp: { readonly strict_tool_names: true; readonly versions: readonly string[] };
  readonly rules: readonly McpRule[];
};

export type OpenShellCredentialRoute = RestCredentialRoute | McpCredentialRoute;

/** OpenShell also matches HEAD on GET. Keep it out of read grants unless explicitly admitted. */
export function openShellCredentialMethodLimits(route: OpenShellCredentialRoute) {
  const denyHeadWhenGetOnly =
    (route.binding.consumer.kind === "repository" && route.host === "api.github.com") ||
    (route.binding.consumer.kind === "model" &&
      route.host === CODEX_HOSTED_PLUGIN_API.host &&
      route.port === CODEX_HOSTED_PLUGIN_API.port &&
      route.path.startsWith(CODEX_HOSTED_PLUGIN_API.pathPrefix)) ||
    route.binding.consumer.kind === "plugin" ||
    route.binding.consumer.kind === "credential_source";
  if (
    denyHeadWhenGetOnly &&
    route.protocol === "rest" &&
    route.rules.some(({ allow }) => allow.method === "GET") &&
    !route.rules.some(({ allow }) => allow.method === "HEAD")
  ) {
    return { deny_rules: requestPaths(route.path).map((path) => ({ method: "HEAD", path })) };
  }
  return {};
}

type MutableCredentialRoute =
  | (Omit<RestCredentialRoute, "rules"> & { rules: RestRule[] })
  | (Omit<McpCredentialRoute, "rules"> & { rules: McpRule[] });

export function openShellProjectedCredentialProviderName(sourceId: string, environment: string) {
  return `${openShellProviderName(sourceId)}-${sha256Hex(environment, 24)}`;
}

export function openShellBindingProviderName(
  binding: DeploymentCredentialBinding,
  nativeSourceOwner: boolean,
): string {
  return nativeSourceOwner
    ? openShellProviderName(binding.sourceRef.id)
    : openShellCredentialProviderName(binding);
}

export function openShellCredentialProviderName(binding: DeploymentCredentialBinding): string {
  // Keep the deployed model Provider identity so retained revisions can still be observed and removed.
  if (binding.consumer.kind === "model" && binding.bindingRef === "model") {
    return openShellProviderName(binding.sourceRef.id);
  }
  return openShellProjectedCredentialProviderName(
    binding.sourceRef.id,
    binding.projection.environment,
  );
}

/** Only compiler-owned route explanations reach the deployment caller. */
export class OpenShellCredentialRouteConflict extends OpenShellSandboxConfigurationFailure {}

export function credentialPolicyFailure(): never {
  throw new OpenShellSandboxConfigurationFailure(
    "The staged native credential policy is unsupported.",
  );
}

/** Only managed Git may share the destination of the public Git read default. */
export class OpenShellPublicGitReadConflict extends OpenShellCredentialRouteConflict {
  constructor() {
    super(
      "A Source Template destination or request-scoped grant on github.com:443 conflicts with public Git reads. Remove it, or set sandboxNetworkPolicyDefaults to [] in the Installation.",
    );
  }
}

/** Only exact and terminal subtree selectors can establish that Source routes are disjoint. */
export function openShellCredentialPathsOverlap(left: string, right: string): boolean {
  return (
    !validRequestPath(left, true) ||
    !validRequestPath(right, true) ||
    pathCovered(right, left) ||
    pathCovered(left, right)
  );
}

function usesPublicGitDestination(route: { readonly host: string; readonly port: number }) {
  return (
    route.host.toLowerCase() === PUBLIC_GIT_DESTINATION.host &&
    route.port === PUBLIC_GIT_DESTINATION.port
  );
}

// The public read rule has no Provider. Only managed Git can share its destination.
function isManagedGitRoute(route: OpenShellCredentialRoute | OpenShellPublicRoute): boolean {
  return (
    "binding" in route &&
    route.binding.consumer.kind === "repository" &&
    route.protocol === "rest" &&
    usesPublicGitDestination(route)
  );
}

/** Retain opaque endpoints and paths that can overlap the selected credential. */
export function openShellNetworksOverlappingCredentialPath(
  networks: Record<string, unknown>,
  route: OpenShellCredentialRoute,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(networks)
      .filter(([name, value]) => !isManagedGitRoute(route) || !isPublicGitReadRule(name, value))
      .map(([name, value]) => {
        const rule = asRecord(value);
        if (!rule || !Array.isArray(rule.endpoints)) {
          return [name, value];
        }
        return [
          name,
          {
            ...rule,
            endpoints: rule.endpoints.filter((endpoint) => {
              const endpointPath = asRecord(endpoint)?.path;
              return (
                typeof endpointPath !== "string" ||
                openShellCredentialPathsOverlap(endpointPath, route.path)
              );
            }),
          },
        ];
      }),
  );
}

function inheritSubtreeRules(
  routes: readonly {
    readonly binary: string;
    readonly host: string;
    readonly port: number;
    readonly path: string;
    readonly provider?: string;
    readonly rules: { allow: { method: string; path: string } }[];
  }[],
): void {
  for (const route of routes) {
    for (const ancestor of routes) {
      if (
        route !== ancestor &&
        route.binary === ancestor.binary &&
        route.host.toLowerCase() === ancestor.host.toLowerCase() &&
        route.port === ancestor.port &&
        route.provider === ancestor.provider &&
        pathCovered(route.path, ancestor.path)
      ) {
        for (const rule of ancestor.rules) {
          if (
            !route.rules.some(
              ({ allow }) => allow.method === rule.allow.method && allow.path === rule.allow.path,
            )
          ) {
            route.rules.push(rule);
          }
        }
      }
    }
  }
}

export function requestPaths(path: string): readonly string[] {
  if (path === "/**") {
    return [path];
  }
  return path.endsWith("/**") ? [path.slice(0, -3), path] : [path];
}

type CheckedRequest =
  | {
      readonly protocol: "rest";
      readonly method: string;
      readonly path: string;
      readonly port: number;
    }
  | {
      readonly protocol: "mcp";
      readonly method: string;
      readonly toolName?: string;
      readonly path: string;
      readonly port: number;
    };

type ExecutableRequest = Extract<DeploymentRequestMatch, { readonly binary: string }>;

function requireExecutable(request: DeploymentRequestMatch): asserts request is ExecutableRequest {
  if (
    "subject" in request ||
    typeof request.binary !== "string" ||
    !request.binary.startsWith("/")
  ) {
    credentialPolicyFailure();
  }
}

function checkedRequest(request: ExecutableRequest, publicHost = false): CheckedRequest {
  const selector = request.requestPolicy;
  const port = request.ports[0]?.from;
  const path = selector?.path;
  if (
    (selector?.type !== "http" && selector?.type !== "mcp") ||
    // A credentialed route may name every executable; any other glob stays refused.
    (request.binary !== ANY_EXECUTABLE && /[\0*?[\]]/.test(request.binary)) ||
    request.binary.split("/").includes("..") ||
    !(publicHost
      ? isLabelGlob(request.host)
      : /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(request.host)) ||
    !/[a-z]/i.test(request.host) ||
    request.ports.length !== 1 ||
    !Number.isInteger(port) ||
    !port ||
    port > 65535 ||
    request.ports[0]?.to !== port ||
    !validRequestPath(path, selector.type === "http")
  ) {
    credentialPolicyFailure();
  }
  if (selector.type === "http") {
    if (!/^[!#$%&'*+.^_`|~0-9A-Z-]{1,16}$/.test(selector.method)) {
      credentialPolicyFailure();
    }
    return { protocol: "rest", method: selector.method, path, port };
  }
  if (
    !/^[A-Za-z0-9_./-]{1,128}$/.test(selector.method) ||
    (selector.method === "tools/call") !== (selector.toolName !== undefined) ||
    (selector.toolName !== undefined && !/^[A-Za-z0-9_.-]{1,128}$/.test(selector.toolName))
  ) {
    credentialPolicyFailure();
  }
  return {
    protocol: "mcp",
    method: selector.method,
    ...(selector.toolName === undefined ? {} : { toolName: selector.toolName }),
    path,
    port,
  };
}

function checkedHttpRequest(request: ExecutableRequest, publicHost = false) {
  const checked = checkedRequest(request, publicHost);
  if (checked.protocol !== "rest") {
    credentialPolicyFailure();
  }
  return checked;
}

function networkCoversRequest(
  network: DeploymentRequestMatch,
  request: DeploymentRequestMatch,
): boolean {
  if (
    network.binary !== request.binary ||
    network.host.toLowerCase() !== request.host.toLowerCase() ||
    !request.ports.every((port) =>
      network.ports.some((allowed) => allowed.from <= port.from && allowed.to >= port.to),
    )
  ) {
    return false;
  }
  const selector = network.requestPolicy;
  if (selector === undefined) {
    return true;
  }
  const requested = request.requestPolicy;
  if (selector.type === "http" && requested?.type === "http") {
    return selector.method === requested.method && pathCovered(requested.path, selector.path);
  }
  return (
    selector.type === "mcp" &&
    requested?.type === "mcp" &&
    selector.method === requested.method &&
    selector.path === requested.path &&
    selector.toolName === requested.toolName
  );
}

function codexBinary(binary: string | undefined) {
  return OPEN_SHELL_CODEX_BINARIES.some((path) => path === binary);
}

/** Both architectures receive the same endpoint and exact RPCs. */
function verifyCodexMcpRoutes(
  routes: readonly MutableCredentialRoute[],
  selectedTools?: readonly string[],
) {
  const first = routes[0];
  if (!first || first.protocol !== "mcp" || routes.length !== OPEN_SHELL_CODEX_BINARIES.length) {
    credentialPolicyFailure();
  }
  const tools =
    selectedTools ??
    first.rules.flatMap(({ allow }) => (allow.params ? [allow.params.name.glob] : []));
  const expected = new Set(managedMcpRequests(tools).map(managedMcpRule));
  if (
    !tools.length ||
    !OPEN_SHELL_CODEX_BINARIES.every((binary) =>
      routes.some(
        (route) =>
          route.binary === binary &&
          route.protocol === "mcp" &&
          isDeepStrictEqual(new Set(route.rules), expected),
      ),
    )
  ) {
    credentialPolicyFailure();
  }
}

/** A default that names the model host, exactly or by wildcard, and that the render leaves in place. */
function defaultLeftOnModelRoute(
  defaults: Readonly<Record<string, unknown>>,
  route: { readonly host: string; readonly port: number },
): boolean {
  return Object.values(defaults).some((value) => {
    const endpoints = asRecord(value)?.endpoints;
    return (
      Array.isArray(endpoints) &&
      endpoints.some((entry) => {
        const endpoint = asRecord(entry);
        if (typeof endpoint?.host !== "string" || !openShellHostCovers(endpoint.host, route.host)) {
          return false;
        }
        const listed: readonly unknown[] = Array.isArray(endpoint.ports) ? endpoint.ports : [];
        if (listed.includes(route.port)) {
          // The render strips the listed port of an exactly named host.
          return endpoint.host.toLowerCase() !== route.host.toLowerCase();
        }
        // Without a port list the rule names its singular port, or every port.
        return (
          listed.length === 0 &&
          (typeof endpoint.port !== "number" || endpoint.port <= 0 || endpoint.port === route.port)
        );
      })
    );
  });
}

/** Compile admitted credential selectors; the Provider resolver also uses endpoint paths. */
export function compileOpenShellCredentialPolicy(
  policy: DeploymentPolicy,
  defaultNetworks?: Readonly<Record<string, unknown>>,
  nativeSourceOwner = false,
  revision?: Readonly<AgentRevision>,
  operation?: "withdraw",
): {
  readonly credentialRoutes: readonly OpenShellCredentialRoute[];
  readonly publicRoutes: readonly OpenShellPublicRoute[];
} {
  const injections = new Map(
    policy.injectionPolicies.map(({ bindingRef, allowedRequests }) => [
      bindingRef,
      allowedRequests,
    ]),
  );
  if (
    policy.bindings.length < 1 ||
    injections.size !== policy.injectionPolicies.length ||
    injections.size !== policy.bindings.length
  ) {
    credentialPolicyFailure();
  }
  // One native Provider has one placeholder. Reusing it would let either binding present the
  // other's placeholder on an endpoint admitted for the same Provider.
  if (
    nativeSourceOwner &&
    new Set(policy.bindings.map(({ sourceRef }) => sourceRef.id)).size !== policy.bindings.length
  ) {
    throw new OpenShellCredentialRouteConflict(
      "The same native credential Source cannot be bound twice in one Sandbox.",
    );
  }
  let deployment: ReturnType<typeof deploymentForRevision> | undefined;
  const environments = new Set<string>();
  const routes = new Map<string, MutableCredentialRoute>();
  for (const network of policy.networkAccessPolicy.allowed) {
    requireExecutable(network);
    if (network.requestPolicy !== undefined) {
      checkedRequest(network, true);
    }
  }
  for (const binding of policy.bindings) {
    const environment = binding.projection.environment;
    const requests = injections.get(binding.bindingRef);
    if (
      !binding.bindingRef ||
      !requests?.length ||
      (binding.consumer.kind !== "model" &&
        binding.consumer.kind !== "plugin" &&
        binding.consumer.kind !== "repository" &&
        binding.consumer.kind !== "credential_source") ||
      binding.sourceRef.kind !== "credential_source" ||
      !binding.sourceRef.id ||
      !binding.sourceRef.namespaceId ||
      // A saved policy is checked by shape only: admission applied the reserved-name rule,
      // whose blocked lists follow the OpenClaw pin and must not strand a running revision.
      (binding.consumer.kind === "credential_source" &&
        (binding.consumer.sourceId !== binding.sourceRef.id ||
          environment.length > DIRECT_CREDENTIAL_ENVIRONMENT_MAX_LENGTH)) ||
      (binding.consumer.kind === "repository" && environment !== "GITHUB_TOKEN") ||
      validateInjectionRules(requests, "").length !== 0 ||
      // Both enrolled and pushed Providers currently have an Authorization-only profile.
      !bindingUsesHeader(policy, binding.bindingRef, "authorization") ||
      !/^[A-Z][A-Z0-9_]*$/.test(environment) ||
      environments.has(environment)
    ) {
      credentialPolicyFailure();
    }
    injections.delete(binding.bindingRef);
    environments.add(environment);
    const provider = openShellBindingProviderName(binding, nativeSourceOwner);
    const plugin = binding.consumer.kind === "plugin" ? binding.consumer : undefined;
    let install: ReturnType<typeof managedMcpSettings> | undefined;
    const codex =
      plugin &&
      requests.some(({ requestPolicy }) => requestPolicy?.type === "mcp") &&
      (revision
        ? revision.harness.id === "codex"
        : requests.some(({ binary }) => codexBinary(binary)));
    let selectedTools: readonly string[] | undefined;
    if (codex && revision) {
      const state = revision.plugins;
      if (
        !state ||
        revision.harness.mode !== "dedicated" ||
        binding.sourceRef.namespaceId !== revision.namespaceId
      ) {
        credentialPolicyFailure();
      }
      // Recheck both bundled and imported servers against the exact revision on replay.
      try {
        deployment ??= deploymentForRevision(state);
      } catch {
        credentialPolicyFailure();
      }
      const selected = deployment.servers.find(
        ({ install }) => install.id === plugin.pluginId && install.slotId === plugin.requirement,
      );
      if (!selected || selected.sourceId !== binding.sourceRef.id) {
        credentialPolicyFailure();
      }
      install = selected.install;
      selectedTools = selected.toolNames;
    }
    for (const request of requests) {
      requireExecutable(request);
      const checked = checkedRequest(request);
      const { method, path, port, protocol } = checked;
      if (plugin && !managedPluginRequestAllowed(plugin, environment, request)) {
        credentialPolicyFailure();
      }
      // Only the OCC issuer admits repository API reads on the current live App path.
      if (
        nativeSourceOwner &&
        binding.consumer.kind === "repository" &&
        request.host === "api.github.com" &&
        method === "GET"
      ) {
        credentialPolicyFailure();
      }
      if (binding.consumer.kind === "credential_source") {
        if (
          protocol !== "rest" ||
          port !== 443 ||
          !isStandardHttpMethod(method) ||
          !validRequestPath(path, true) ||
          numericLastLabel(request.host)
        ) {
          credentialPolicyFailure();
        }
      }
      if (protocol === "mcp") {
        if (!install && plugin) {
          try {
            install = managedMcpSettings(plugin.pluginId, {
              name: plugin.requirement,
              url: `https://${request.host}${port === 443 ? "" : `:${port}`}${path}`,
            });
          } catch {
            credentialPolicyFailure();
          }
        }
        if (
          !install ||
          install.slotId !== plugin?.requirement ||
          (codex ? !codexBinary(request.binary) : install.binaryPath !== request.binary) ||
          install.endpoint.host.toLowerCase() !== request.host.toLowerCase() ||
          install.endpoint.port !== port ||
          install.endpoint.path !== path ||
          install.credentialEnvironment !== environment
        ) {
          credentialPolicyFailure();
        }
        // TODO(strict MCP injection): remove the accepted SSE GET and unsolicited response-frame exceptions when native policy can restrict substitution to admitted RPC requests.
      }
      if (
        !policy.networkAccessPolicy.allowed.some((network) =>
          networkCoversRequest(network, request),
        )
      ) {
        credentialPolicyFailure();
      }
      for (const route of routes.values()) {
        if (
          hostPatternsMayOverlap(route.host.toLowerCase(), request.host.toLowerCase()) &&
          route.port === port &&
          (route.binding.bindingRef !== binding.bindingRef ||
            route.binary !== request.binary ||
            route.protocol !== protocol) &&
          !(
            (binding.consumer.kind === "repository" || codex) &&
            route.binding.bindingRef === binding.bindingRef &&
            route.protocol === protocol
          ) &&
          openShellCredentialPathsOverlap(route.path, path)
        ) {
          // OpenShell's Source resolver distinguishes endpoint paths, but not HTTP methods or executables.
          // Name direct bindings only by environment variable: an operate-only deployer reads the 409.
          if (
            binding.consumer.kind === "credential_source" &&
            route.binding.consumer.kind === "credential_source" &&
            route.binding.bindingRef !== binding.bindingRef
          ) {
            throw new OpenShellCredentialRouteConflict(
              `The direct credential Sources bound to ${route.binding.projection.environment} and ${environment} approve overlapping paths on the same host and port. Make their Template paths disjoint or remove one binding.`,
            );
          }
          credentialPolicyFailure();
        }
      }
      const key = JSON.stringify([
        binding.bindingRef,
        request.binary,
        request.host.toLowerCase(),
        port,
        path,
        protocol,
      ]);
      let route = routes.get(key);
      if (!route) {
        const common = {
          binding,
          provider,
          binary: request.binary,
          host: request.host,
          port,
          path,
        };
        route =
          protocol === "rest"
            ? { ...common, protocol, rules: [] }
            : {
                ...common,
                protocol,
                mcp: { strict_tool_names: true, versions: install!.mcpVersions },
                rules: [],
              };
        routes.set(key, route);
      }
      if (route.protocol === "rest") {
        for (const allowedPath of requestPaths(path)) {
          if (
            !route.rules.some(({ allow }) => allow.method === method && allow.path === allowedPath)
          ) {
            route.rules.push({ allow: { method, path: allowedPath } });
          }
        }
      } else if (checked.protocol === "mcp") {
        const rule = managedMcpRule(checked);
        if (
          !route.rules.some(
            ({ allow }) => allow.method === method && allow.params?.name.glob === checked.toolName,
          )
        ) {
          route.rules.push(rule);
        }
      }
    }
    if (codex) {
      verifyCodexMcpRoutes(
        [...routes.values()].filter((route) => route.binding === binding),
        selectedTools,
      );
    }
  }
  const credentialRoutes = [...routes.values()];
  // OpenShell selects the most specific endpoint path before it evaluates REST rules.
  inheritSubtreeRules(
    credentialRoutes.filter(
      (route): route is Extract<MutableCredentialRoute, { protocol: "rest" }> =>
        route.protocol === "rest",
    ),
  );
  const publicRoutes = openShellPublicRoutes(policy, credentialRoutes);
  const stagedRoutes = [...credentialRoutes, ...publicRoutes];
  const modelRoutes = credentialRoutes.filter(
    ({ binding }) => binding.consumer.kind === "model" && binding.bindingRef === "model",
  );
  // Model staging already narrows its admitted destination. A new route cannot remove
  // installed network access at another destination.
  if (defaultNetworks !== undefined) {
    const publicReads = hasPublicGitReads(defaultNetworks);
    for (const route of stagedRoutes) {
      const usesPublicHost = publicReads && usesPublicGitDestination(route);
      if (usesPublicHost && !isManagedGitRoute(route)) {
        throw new OpenShellPublicGitReadConflict();
      }
      if (
        !usesPublicHost &&
        modelRoutes.some(
          (model) =>
            model.host.toLowerCase() === route.host.toLowerCase() && model.port === route.port,
        )
      ) {
        // Withdrawal must reconstruct the exact policy saved before this admission check.
        // The reducer compares it with the loaded policy and refuses any remaining access
        // to the selected route before writing the reduction.
        if (operation !== "withdraw" && defaultLeftOnModelRoute(defaultNetworks, route)) {
          throw new OpenShellCredentialRouteConflict(
            "An Installation default network rule covers the model credential host. Name the host exactly and list its ports, or remove the rule.",
          );
        }
        continue;
      }
      const shared = usesPublicHost ? [PUBLIC_GIT_READ_RULE_NAME] : [];
      if (openShellNetworkRouteMayOverlap(defaultNetworks, route, shared)) {
        if ("binding" in route && route.binding.consumer.kind === "credential_source") {
          throw new OpenShellCredentialRouteConflict(
            `An Installation default network rule already reaches a destination that the direct credential Source bound to ${route.binding.projection.environment} approves. Remove it from the Source's Template, or ask an Installation administrator to remove the rule.`,
          );
        }
        credentialPolicyFailure();
      }
    }
  }
  for (const grant of policy.networkAccessPolicy.allowed) {
    if (grant.requestPolicy !== undefined) {
      continue;
    }
    for (const route of stagedRoutes) {
      if (
        !openShellHostMayOverlap(grant.host, route.host) ||
        !grant.ports.some(({ from, to }) => from <= route.port && route.port <= to)
      ) {
        continue;
      }
      // Model routes replace their saved L4 grant (or, when scoped to every process, a lone
      // exact L4 grant on the model host) with approved requests from that same binding.
      // Other routes or unrelated credential-free grants must not be silently narrowed.
      const model = credentialRoutes.find(
        (candidate) =>
          candidate.binding.consumer.kind === "model" &&
          (candidate.binary === grant.binary || candidate.binary === ANY_EXECUTABLE) &&
          candidate.host.toLowerCase() === grant.host.toLowerCase() &&
          candidate.port === route.port,
      );
      if (
        !model ||
        ((model.binary === ANY_EXECUTABLE || route.binary === grant.binary) &&
          (!("binding" in route) || route.binding.bindingRef !== model.binding.bindingRef)) ||
        ("binding" in route && route.binding.consumer.kind === "credential_source") ||
        policy.networkAccessPolicy.allowed.filter(
          (candidate) =>
            candidate.requestPolicy === undefined &&
            openShellHostMayOverlap(candidate.host, model.host) &&
            candidate.ports.some(({ from, to }) => from <= model.port && model.port <= to),
        ).length !== 1
      ) {
        credentialPolicyFailure();
      }
    }
  }
  // Keep the established single-model endpoint shape. Aggregate routes need endpoint
  // paths so OpenShell can select the correct Provider before evaluating REST rules.
  const singleModel =
    credentialRoutes.length === 1 &&
    publicRoutes.length === 0 &&
    credentialRoutes[0]!.binding.consumer.kind === "model";
  return {
    credentialRoutes: credentialRoutes.map((route) =>
      singleModel ? route : { ...route, endpointPath: route.path },
    ),
    publicRoutes,
  };
}

export interface OpenShellPublicRoute {
  readonly binary: string;
  readonly host: string;
  readonly port: number;
  readonly path: string;
  readonly rules: readonly { readonly allow: { readonly method: string; readonly path: string } }[];
}

function openShellPublicRoutes(
  policy: DeploymentPolicy,
  routes: readonly OpenShellCredentialRoute[],
): readonly OpenShellPublicRoute[] {
  const credentialRequests = policy.injectionPolicies.flatMap(
    (injection) => injection.allowedRequests,
  );
  const networkOnly = policy.networkAccessPolicy.allowed.filter(
    (request) =>
      request.requestPolicy !== undefined &&
      !credentialRequests.some(
        (credential) =>
          networkCoversRequest(credential, request) && networkCoversRequest(request, credential),
      ),
  );
  const publicRoutes = new Map<
    string,
    {
      binary: string;
      host: string;
      port: number;
      path: string;
      rules: { allow: { method: string; path: string } }[];
    }
  >();
  for (const request of networkOnly) {
    requireExecutable(request);
    const { method, path, port } = checkedHttpRequest(request, true);
    if (
      routes.some(
        (route) =>
          hostPatternsMayOverlap(route.host.toLowerCase(), request.host.toLowerCase()) &&
          route.port === port &&
          openShellCredentialPathsOverlap(route.path, path),
      )
    ) {
      credentialPolicyFailure();
    }
    const key = JSON.stringify([request.binary, request.host.toLowerCase(), port, path]);
    let route = publicRoutes.get(key);
    if (!route) {
      route = { binary: request.binary, host: request.host, port, path, rules: [] };
      publicRoutes.set(key, route);
    }
    for (const allowedPath of requestPaths(path)) {
      if (!route.rules.some(({ allow }) => allow.method === method && allow.path === allowedPath)) {
        route.rules.push({ allow: { method, path: allowedPath } });
      }
    }
  }
  const compiled = [...publicRoutes.values()];
  inheritSubtreeRules(compiled);
  return compiled;
}
