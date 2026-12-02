import { immutableCopy } from "@openclaw-enterprise/utils";
import {
  isNativeStagedRepositoryRevision,
  uncredentialedEgressDisjointFromCredentials,
  validateDeploymentPolicy,
  type DeploymentPolicy,
  type DeploymentRequestMatch,
  type SandboxHarnessContext,
} from "@openclaw-enterprise/contracts";
import type { StrandsBoxOptions } from "./strands-box.ts";
import { SandboxRevisionUnsupportedError } from "@openclaw-enterprise/occ";
import { isDeepStrictEqual } from "node:util";
import { GITHUB_ACTIONS_DOWNLOAD_HOSTS } from "../repo/github/actions-downloads.ts";
import {
  PLUGIN_RUNTIME_CODEX_CONFIG,
  PLUGIN_RUNTIME_CODEX_CONFIG_ENVIRONMENT,
  PLUGIN_RUNTIME_MANIFEST,
  PLUGIN_RUNTIME_MANIFEST_ENVIRONMENT,
  pluginRuntimeSpecForRevision,
  pluginRuntimeConfigMapData,
} from "../compute/plugin-runtime.ts";
import {
  compileStockRoutes,
  OPENAI_RESPONSES,
  parseStrandsBoxExcludedCidr,
  responsesRoute,
  STOCK_HTTP_METHODS,
  workspacePolicy,
  type StockStagedSourceDescriptor,
} from "./strands-box-config.ts";
import { DEFAULT_MODEL_BASE_URL, savedModelProvider } from "../compute/model-provider.ts";

export {
  compileStockPolicy,
  compileStockRoutes,
  GITHUB_GIT_ENV,
  OPENAI_RESPONSES,
  responsesRoute,
  receiverEndpointPermits,
  type StockStagedSourceDescriptor,
} from "./strands-box-config.ts";

const MODEL_WORKLOAD_ENVIRONMENT = new Set([
  "CODEX_LOGIN_MODE",
  "LOG_FORMAT",
  "RUST_LOG",
  "OPENCLAW_HARNESS_MODEL",
  "OPENCLAW_PLUGIN_READY_MARKER",
  "APP_SERVER_PORT",
  "HOME",
  "PATH",
  "CODEX_HOME",
  "OPENCLAW_NODE_STATE_DIR",
  "OPENCLAW_NODE_DISPLAY_NAME",
  "OPENCLAW_NODE_CA_PEM",
  "OPENCLAW_WORKSPACE_BOOTSTRAP",
  "OPENCLAW_WORKSPACE_DIR",
]);

export function refuse(): never {
  throw new SandboxRevisionUnsupportedError(
    "SANDBOX_HARNESS_UNSUPPORTED",
    "Strands Box cannot preserve these prepared workload requirements.",
  );
}

export const STOCK_BOX_PROFILE = "oce-strands-box-v0.3.1";

const REPOSITORY_HOSTS = new Set([OPENAI_RESPONSES.host, "github.com", "api.github.com"]);
const EXACT_DNS_HOST = /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/u;

function validStockEndpoints(
  endpoints: StrandsBoxOptions["policy"]["network"]["endpoints"],
  allowRepositoryAccess: boolean,
): boolean {
  if (!allowRepositoryAccess) {
    return isDeepStrictEqual(endpoints, [
      { host: OPENAI_RESPONSES.host, ports: [OPENAI_RESPONSES.port] },
    ]);
  }
  if (!Array.isArray(endpoints) || endpoints.length === 0 || endpoints.length > 32) {
    return false;
  }
  const seenHosts = new Set<string>();
  let hasOpenAi = false;
  for (const endpoint of endpoints) {
    if (
      !endpoint ||
      typeof endpoint.host !== "string" ||
      !EXACT_DNS_HOST.test(endpoint.host) ||
      endpoint.host.length > 253 ||
      seenHosts.has(endpoint.host) ||
      !REPOSITORY_HOSTS.has(endpoint.host) ||
      !isDeepStrictEqual(endpoint.ports, [443])
    ) {
      return false;
    }
    if (endpoint.host === OPENAI_RESPONSES.host) {
      hasOpenAi = true;
    }
    seenHosts.add(endpoint.host);
  }
  return hasOpenAi;
}

export type StrandsBoxNetworkEgressMode = "pinned-endpoints" | "public-https-443";

/** Stock Box defaults to public-https-443 (Cedar L7 allowlist); receiver defaults to pinned-endpoints. */
export function defaultStrandsBoxNetworkEgressMode(
  options: Pick<StrandsBoxOptions, "kubernetes">,
): StrandsBoxNetworkEgressMode {
  return options.kubernetes?.stockLauncher !== undefined ? "public-https-443" : "pinned-endpoints";
}

export function effectiveStrandsBoxNetworkEgressMode(
  options: Pick<StrandsBoxOptions, "kubernetes" | "policy">,
): StrandsBoxNetworkEgressMode {
  return options.policy.network.egressMode ?? defaultStrandsBoxNetworkEgressMode(options);
}

export function validStrandsBoxNetworkMode(
  network: StrandsBoxOptions["policy"]["network"],
  defaultMode: StrandsBoxNetworkEgressMode = "pinned-endpoints",
): boolean {
  const mode = network.egressMode ?? defaultMode;
  if (mode !== "pinned-endpoints" && mode !== "public-https-443") {
    return false;
  }
  if (
    Object.keys(network).some((key) => !["endpoints", "egressMode", "excludedCidrs"].includes(key))
  ) {
    return false;
  }
  if (mode === "pinned-endpoints") {
    return network.excludedCidrs === undefined;
  }
  if (network.excludedCidrs !== undefined) {
    if (
      !Array.isArray(network.excludedCidrs) ||
      network.excludedCidrs.length === 0 ||
      network.excludedCidrs.length > 64
    ) {
      return false;
    }
    const seen = new Set<string>();
    for (const cidr of network.excludedCidrs) {
      const parsed = parseStrandsBoxExcludedCidr(cidr);
      if (!parsed || seen.has(parsed.canonical)) {
        return false;
      }
      seen.add(parsed.canonical);
    }
  }
  if (network.endpoints.some((endpoint) => endpoint.ports.some((port) => port !== 443))) {
    return false;
  }
  return true;
}

export function validStockConfiguration(options: StrandsBoxOptions): boolean {
  const launcher = options.kubernetes.stockLauncher;
  const grants = launcher?.agentGrants;
  const grant = grants?.[0];
  const egressMode = effectiveStrandsBoxNetworkEgressMode(options);
  if (
    typeof launcher?.namespace !== "string" ||
    !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(launcher.namespace) ||
    launcher.namespace === options.kubernetes.controlPlanePeer?.namespace ||
    options.kubernetes.seccompProfile !== `${STOCK_BOX_PROFILE}.json` ||
    !validStrandsBoxNetworkMode(options.policy.network, "public-https-443")
  ) {
    return false;
  }
  if (grants === undefined) {
    return (
      Object.keys(launcher).length === 1 &&
      validStockEndpoints(options.policy.network.endpoints, false)
    );
  }
  if (
    Object.keys(launcher).length !== 2 ||
    !Array.isArray(grants) ||
    grants.length !== 1 ||
    !grant ||
    grant.profile !== "openai-responses" ||
    typeof grant.agentId !== "string" ||
    grant.agentId.length === 0 ||
    typeof grant.sourceId !== "string" ||
    grant.sourceId.length === 0 ||
    (grant.allowRepositoryAccess !== undefined &&
      typeof grant.allowRepositoryAccess !== "boolean") ||
    (grant.allowActionsDownloads !== undefined &&
      typeof grant.allowActionsDownloads !== "boolean") ||
    (grant.allowActionsDownloads === true &&
      (grant.allowRepositoryAccess !== true || egressMode !== "public-https-443")) ||
    Object.keys(grant).some(
      (key) =>
        ![
          "profile",
          "agentId",
          "sourceId",
          "allowRepositoryAccess",
          "allowActionsDownloads",
        ].includes(key),
    )
  ) {
    return false;
  }
  return validStockEndpoints(
    options.policy.network.endpoints,
    grant.allowRepositoryAccess === true,
  );
}

export const STOCK_RESPONSES_MATCH = immutableCopy({
  subject: "agent",
  host: OPENAI_RESPONSES.host,
  ports: [{ from: OPENAI_RESPONSES.port, to: OPENAI_RESPONSES.port }],
  requestPolicy: { type: "http", method: OPENAI_RESPONSES.method, path: OPENAI_RESPONSES.path },
} satisfies DeploymentRequestMatch);

export interface StockPolicyCapabilities {
  readonly endpoints?: StrandsBoxOptions["policy"]["network"]["endpoints"];
  readonly allowRepositoryAccess?: boolean;
  readonly allowActionsDownloads?: boolean;
  readonly egressMode?: StrandsBoxOptions["policy"]["network"]["egressMode"];
}

function isValidActionsDownloadMatch(match: DeploymentRequestMatch): boolean {
  return (
    match.subject === "agent" &&
    match.binary === undefined &&
    GITHUB_ACTIONS_DOWNLOAD_HOSTS.has(match.host) &&
    match.ports.length === 1 &&
    match.ports[0]!.from === 443 &&
    match.ports[0]!.to === 443 &&
    match.requestPolicy?.type === "http" &&
    match.requestPolicy.method === "GET" &&
    match.requestPolicy.path === "/**"
  );
}

function isAgentHttpMatch(
  match: DeploymentRequestMatch,
  endpoints: StrandsBoxOptions["policy"]["network"]["endpoints"],
): boolean {
  if (
    match.subject !== "agent" ||
    match.binary !== undefined ||
    !EXACT_DNS_HOST.test(match.host) ||
    match.ports.length !== 1 ||
    match.ports[0]!.from !== match.ports[0]!.to ||
    match.requestPolicy?.type !== "http" ||
    !STOCK_HTTP_METHODS.has(match.requestPolicy.method)
  ) {
    return false;
  }
  const port = match.ports[0]!.from;
  return endpoints.some(
    (endpoint) => endpoint.host === match.host && endpoint.ports.includes(port),
  );
}

function isValidRepositoryMatch(match: DeploymentRequestMatch): boolean {
  if (
    match.subject !== "agent" ||
    match.ports.length !== 1 ||
    match.ports[0]!.from !== 443 ||
    match.ports[0]!.to !== 443 ||
    match.requestPolicy?.type !== "http"
  ) {
    return false;
  }
  const { method, path } = match.requestPolicy;
  if (match.host === "github.com") {
    return (
      (method === "GET" &&
        /^\/[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9][a-z0-9._-]{0,99}\.git\/info\/refs$/u.test(path)) ||
      (method === "POST" &&
        /^\/[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9][a-z0-9._-]{0,99}\.git\/git-(?:upload|receive)-pack$/u.test(
          path,
        ))
    );
  }
  if (match.host === "api.github.com") {
    return (
      method === "POST" &&
      /^\/repos\/[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9][a-z0-9._-]{0,99}\/pulls$/u.test(path)
    );
  }
  return false;
}

// All matches must authorize every contained process (subject: "agent") on configured endpoints.
export function supportsStockPolicy(
  policy: DeploymentPolicy,
  capabilities: StockPolicyCapabilities = {},
): boolean {
  const allowRepositoryAccess = capabilities.allowRepositoryAccess === true;
  const egressMode = capabilities.egressMode ?? "public-https-443";
  const allowActionsDownloads =
    allowRepositoryAccess &&
    egressMode === "public-https-443" &&
    capabilities.allowActionsDownloads !== false;
  const endpoints = capabilities.endpoints ?? [
    { host: OPENAI_RESPONSES.host, ports: [OPENAI_RESPONSES.port] },
  ];
  const models = policy.bindings.filter(
    (
      binding,
    ): binding is typeof binding & {
      readonly consumer: { readonly kind: "model"; readonly providerId: string };
    } => binding.consumer.kind === "model",
  );
  const repositories = policy.bindings.filter(({ consumer }) => consumer.kind === "repository");
  const model = models[0];
  if (
    models.length !== 1 ||
    !model ||
    !model.sourceRef.id ||
    !model.sourceRef.namespaceId ||
    model.bindingRef !== "model" ||
    !["openai", "codex"].includes(model.consumer.providerId) ||
    repositories.length > (allowRepositoryAccess ? 1 : 0) ||
    policy.bindings.length !== models.length + repositories.length ||
    policy.injectionPolicies.length !== policy.bindings.length
  ) {
    return false;
  }
  if (
    !allowRepositoryAccess &&
    !isDeepStrictEqual(policy.networkAccessPolicy.allowed, [STOCK_RESPONSES_MATCH])
  ) {
    return false;
  }
  const allowedHosts = allowRepositoryAccess ? REPOSITORY_HOSTS : new Set([OPENAI_RESPONSES.host]);
  const isAllowedNetworkMatch = (match: DeploymentRequestMatch): boolean =>
    (isAgentHttpMatch(match, endpoints) && allowedHosts.has(match.host)) ||
    (allowActionsDownloads && repositories.length === 1 && isValidActionsDownloadMatch(match));
  if (
    policy.networkAccessPolicy.allowed.length === 0 ||
    !policy.networkAccessPolicy.allowed.every(isAllowedNetworkMatch)
  ) {
    return false;
  }
  const injections = new Map(
    policy.injectionPolicies.map((entry) => [entry.bindingRef, entry.allowedRequests]),
  );
  const modelRequests = injections.get("model");
  if (!isDeepStrictEqual(modelRequests, [STOCK_RESPONSES_MATCH])) {
    return false;
  }
  const repository = repositories[0];
  if (repository) {
    const repoRequests = injections.get(repository.bindingRef);
    if (
      repository.bindingRef !== "repository" ||
      repository.projection.environment !== "GITHUB_TOKEN" ||
      repository.projection.presentation !== "github_repository" ||
      !repoRequests?.length ||
      !repoRequests.some((m) => m.host === "github.com") ||
      !repoRequests.every((m) => isAgentHttpMatch(m, endpoints) && isValidRepositoryMatch(m))
    ) {
      return false;
    }
  }
  const actionsDownloadMatches = policy.networkAccessPolicy.allowed.filter((match) =>
    GITHUB_ACTIONS_DOWNLOAD_HOSTS.has(match.host),
  );
  if (
    actionsDownloadMatches.length > 0 &&
    !uncredentialedEgressDisjointFromCredentials(actionsDownloadMatches, policy.injectionPolicies)
  ) {
    return false;
  }

  return (
    validateDeploymentPolicy(policy, {
      ceiling: policy.networkAccessPolicy.allowed,
      targetMayHoldPlaceholders: true,
      sandbox: {
        wildcards: false,
        portRanges: false,
        supportsAgentSubject: true,
        supportsNetworkPolicy: (network) => network.allowed.every(isAllowedNetworkMatch),
      },
      authorityForBinding: (requested) => {
        const binding = policy.bindings.find(
          (item) =>
            item.bindingRef === requested.bindingRef &&
            isDeepStrictEqual(item.sourceRef, requested.sourceRef) &&
            isDeepStrictEqual(item.consumer, requested.consumer),
        );
        if (!binding) {
          return undefined;
        }
        const allowedRequests = injections.get(binding.bindingRef);
        if (!allowedRequests?.length) {
          return undefined;
        }
        if (binding.consumer.kind === "model") {
          return {
            destinations: [OPENAI_RESPONSES],
            allowedRequests: [STOCK_RESPONSES_MATCH],
            projection: { environment: OPENAI_RESPONSES.key, presentation: "bearer" },
          };
        }
        const destinations = allowedRequests.flatMap((match) => {
          const port = match.ports[0]?.from;
          const req = match.requestPolicy;
          return port !== undefined && req?.type === "http"
            ? [{ host: match.host, port, method: req.method, path: req.path }]
            : [];
        });
        return {
          destinations,
          allowedRequests,
          projection: binding.projection,
        };
      },
      proxy: {
        supportsAgentSubject: true,
        distinguishesExecutable: false,
        distinguishesPort: true,
        rejectsStaleAndMisplacedPlaceholders: true,
        supportsBindingRequest: (requested, match) => {
          if (!isAgentHttpMatch(match, endpoints)) {
            return false;
          }
          if (requested.consumer.kind === "model") {
            return isDeepStrictEqual(match, STOCK_RESPONSES_MATCH);
          }
          if (requested.consumer.kind === "repository") {
            return isValidRepositoryMatch(match);
          }
          return false;
        },
      },
    }).length === 0
  );
}

type Revision = SandboxHarnessContext["revision"];

export interface ValidatedStockStaged {
  readonly sourceId: string;
  readonly configurationId: string;
  readonly sources?: readonly StockStagedSourceDescriptor[];
}

export function validateStockRevision(
  revision: Revision,
  options?: Pick<StrandsBoxOptions, "kubernetes" | "policy"> | StockPolicyCapabilities,
): ValidatedStockStaged {
  const {
    harnessAuth: auth,
    sandboxPolicy,
    sandboxDriverId,
    credentialDeployment: policy,
  } = revision;
  const fromDriver = options !== undefined && "kubernetes" in options;
  const grant = fromDriver ? options.kubernetes.stockLauncher?.agentGrants?.[0] : undefined;
  const allowRepositoryAccess = fromDriver
    ? grant?.allowRepositoryAccess === true
    : options?.allowRepositoryAccess === true;
  const egressMode = fromDriver
    ? effectiveStrandsBoxNetworkEgressMode(options)
    : (options?.egressMode ?? "public-https-443");
  // Saved-revision execution preserves frozen Actions download grants even if
  // the admission-only opt-out (grant.allowActionsDownloads: false) is later toggled.
  const allowActionsDownloads = fromDriver
    ? allowRepositoryAccess && egressMode === "public-https-443"
    : options?.allowActionsDownloads;
  const endpoints = (fromDriver ? options.policy.network.endpoints : options?.endpoints) ?? [
    { host: OPENAI_RESPONSES.host, ports: [OPENAI_RESPONSES.port] },
  ];
  const hasRepository = revision.repositoryCredentials !== undefined;
  if (
    !isDeepStrictEqual(revision.executionAdmission, { version: 8, mode: "standalone" }) ||
    !revision.configurationId ||
    revision.harness.id !== "codex" ||
    revision.harness.mode !== "dedicated" ||
    (hasRepository && !allowRepositoryAccess) ||
    (hasRepository && !isNativeStagedRepositoryRevision(revision)) ||
    revision.egressPlan !== undefined ||
    revision.networkProxy !== undefined ||
    Object.keys(revision.plugins?.plugins ?? {}).length !== 0 ||
    auth.method !== "credential_source" ||
    auth.sourceType !== "static" ||
    !auth.tokenServiceInstanceId ||
    auth.credentialGatewayId !== undefined ||
    auth.loginMode !== undefined ||
    !sandboxDriverId ||
    !sandboxPolicy ||
    !Number.isSafeInteger(sandboxPolicy.version) ||
    sandboxPolicy.version < 1 ||
    !isDeepStrictEqual(sandboxPolicy, {
      driverId: sandboxDriverId,
      implementation: "strands-box",
      version: sandboxPolicy.version,
      defaults: {},
      additions: [],
      ...(hasRepository && sandboxPolicy.repositoryNetworkPolicy !== undefined
        ? { repositoryNetworkPolicy: sandboxPolicy.repositoryNetworkPolicy }
        : {}),
    }) ||
    policy?.proxyDriverId !== sandboxDriverId ||
    policy.driver.id !== sandboxDriverId ||
    policy.driver.implementation !== "strands-box" ||
    !supportsStockPolicy(policy, {
      endpoints,
      allowRepositoryAccess,
      ...(egressMode !== undefined && { egressMode }),
      ...(allowActionsDownloads !== undefined && { allowActionsDownloads }),
    })
  ) {
    refuse();
  }
  const modelBinding = policy.bindings.find(({ consumer }) => consumer.kind === "model");
  if (
    !modelBinding ||
    modelBinding.sourceRef.namespaceId !== revision.namespaceId ||
    modelBinding.sourceRef.id !== auth.sourceId ||
    policy.bindings.some(({ sourceRef }) => sourceRef.namespaceId !== revision.namespaceId)
  ) {
    refuse();
  }
  const bindingSourceIds = new Set(policy.bindings.map(({ sourceRef }) => sourceRef.id));
  if (revision.credentialSources?.length) {
    if (
      revision.credentialSources.length !== bindingSourceIds.size ||
      revision.credentialSources.some(
        (snapshot) =>
          !bindingSourceIds.has(snapshot.sourceId) ||
          snapshot.tokenServiceInstanceId !== auth.tokenServiceInstanceId,
      )
    ) {
      refuse();
    }
    const modelSnapshot = revision.credentialSources.find(
      ({ sourceId }) => sourceId === auth.sourceId,
    );
    if (modelSnapshot?.sourceType !== auth.sourceType) {
      refuse();
    }
  } else if (policy.bindings.length > 1) {
    refuse();
  }
  requireResponsesProvider(revision);
  const { descriptors } = compileStockRoutes(policy, revision.credentialSources);
  if (policy.bindings.length === 1 && !hasRepository) {
    return { sourceId: auth.sourceId, configurationId: revision.configurationId };
  }
  return {
    sourceId: auth.sourceId,
    configurationId: revision.configurationId,
    sources: descriptors,
  };
}

export function stockModelDelivery(
  { namespace, requirements, revision }: SandboxHarnessContext,
  options: StrandsBoxOptions,
) {
  const launcher = options.kubernetes.stockLauncher;
  if (launcher === undefined) {
    if (
      revision.executionAdmission.mode === "standalone" ||
      revision.credentialDeployment !== undefined
    ) {
      refuse();
    }
    return undefined;
  }
  if (
    !validStockConfiguration(options) ||
    launcher.namespace !== namespace.name ||
    revision.namespaceId !== namespace.id ||
    requirements.loginMode !== "api_key" ||
    requirements.proxyWiring !== undefined ||
    requirements.workloadIdentity !== undefined
  ) {
    refuse();
  }
  const grant = launcher.agentGrants?.[0];
  if (grant) {
    const staged = validateStockRevision(revision, options);
    if (grant.agentId !== revision.agentId || grant.sourceId !== staged.sourceId) {
      refuse();
    }
    requireResponsesRuntime(revision, requirements);
    const managedEnvs = new Set((staged.sources ?? []).map((source) => source.environment));
    requireModelEnvironment(requirements, undefined, managedEnvs);
    return { staged };
  }
  if (
    revision.credentialDeployment !== undefined ||
    revision.repositoryCredentials !== undefined ||
    revision.sandboxPolicy !== undefined ||
    revision.harness.id !== "codex" ||
    revision.harness.mode !== "dedicated" ||
    revision.harnessAuth.method !== "api_key" ||
    revision.executionAdmission.mode !== "unprotected" ||
    revision.egressPlan !== undefined
  ) {
    refuse();
  }
  requireResponsesProvider(revision);
  requireResponsesRuntime(revision, requirements);
  return { secretKeyRef: preparedModelKey(requirements) };
}

function requireResponsesProvider(revision: Revision): void {
  // Admit the ordinary Compute-generated HTTPS provider. An arbitrary TOML file
  // or another endpoint could direct Codex away from this model route.
  const provider = savedModelProvider(revision.harness.configuration);
  if (
    provider?.baseUrl !== DEFAULT_MODEL_BASE_URL ||
    provider.protocol !== "openai-responses" ||
    provider.supportsStandaloneWebSearch
  ) {
    refuse();
  }
}

function requireResponsesRuntime(
  revision: Revision,
  requirements: SandboxHarnessContext["requirements"],
): void {
  const runtime = pluginRuntimeSpecForRevision(revision, undefined, DEFAULT_MODEL_BASE_URL);
  if (runtime?.kind !== "codex" || Object.keys(runtime.selections).length) {
    refuse();
  }
  const data = pluginRuntimeConfigMapData(runtime);
  const files = new Map([
    [PLUGIN_RUNTIME_MANIFEST, PLUGIN_RUNTIME_MANIFEST_ENVIRONMENT],
    [PLUGIN_RUNTIME_CODEX_CONFIG, PLUGIN_RUNTIME_CODEX_CONFIG_ENVIRONMENT],
  ]);
  if (requirements.files.length !== files.size) {
    refuse();
  }
  for (const file of requirements.files) {
    if (
      files.get(file.name) !== file.environmentVariable ||
      data[file.name] !== file.content ||
      !files.delete(file.name)
    ) {
      refuse();
    }
  }
}

function preparedModelKey(requirements: SandboxHarnessContext["requirements"]) {
  // transportVerifier checks namespace, Agent and revision ownership. Require
  // the model key from that exact Secret and refuse a second projection of it.
  const model = requirements.environment.find(({ name }) => name === OPENAI_RESPONSES.key);
  const transport = requirements.environment.find(({ name }) => name === "APP_SERVER_TOKEN");
  if (
    !model ||
    !("valueFrom" in model) ||
    "value" in model ||
    !transport ||
    !("valueFrom" in transport)
  ) {
    refuse();
  }
  const reference = model.valueFrom.secretKeyRef;
  if (
    !reference.name ||
    reference.name !== transport.valueFrom.secretKeyRef.name ||
    reference.key !== OPENAI_RESPONSES.key ||
    Object.keys(reference).length !== 2
  ) {
    refuse();
  }
  requireModelEnvironment(requirements, model);
  return { name: reference.name, key: reference.key };
}

function requireModelEnvironment(
  requirements: SandboxHarnessContext["requirements"],
  model?: SandboxHarnessContext["requirements"]["environment"][number],
  managedEnvs: ReadonlySet<string> = new Set(),
) {
  const reference = model && "valueFrom" in model ? model.valueFrom.secretKeyRef : undefined;
  const aliasesModelKey = (other: { name: string; key: string }) =>
    other.name === reference?.name && other.key === reference.key;

  for (const item of requirements.environment) {
    if (item === model) {
      continue;
    }
    if ("valueFrom" in item) {
      if (
        (item.name !== "APP_SERVER_TOKEN" && item.name !== "OPENCLAW_NODE_SETUP_CODE") ||
        aliasesModelKey(item.valueFrom.secretKeyRef)
      ) {
        refuse();
      }
    } else if (!MODEL_WORKLOAD_ENVIRONMENT.has(item.name) && !managedEnvs.has(item.name)) {
      refuse();
    }
  }
  if (requirements.workspaceSetup && aliasesModelKey(requirements.workspaceSetup.secretKeyRef)) {
    refuse();
  }
}
export const STOCK_RESPONSES_POLICY = workspacePolicy(
  [responsesRoute().policy],
  "/home/node/workspace",
);
