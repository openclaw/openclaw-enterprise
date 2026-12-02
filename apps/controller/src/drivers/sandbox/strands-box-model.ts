import { immutableCopy } from "@openclaw-enterprise/utils";
import {
  isAllowedDirectCredentialEnvironment,
  isNativeStagedRepositoryRevision,
  validateDeploymentPolicy,
  validRequestPath,
  type DeploymentPolicy,
  type DeploymentRequestMatch,
  type SandboxHarnessContext,
} from "@openclaw-enterprise/contracts";
import type { StrandsBoxOptions } from "./strands-box.ts";
import { SandboxRevisionUnsupportedError } from "@openclaw-enterprise/occ";
import { isDeepStrictEqual } from "node:util";
import {
  PLUGIN_RUNTIME_CODEX_CONFIG,
  PLUGIN_RUNTIME_CODEX_CONFIG_ENVIRONMENT,
  PLUGIN_RUNTIME_MANIFEST,
  PLUGIN_RUNTIME_MANIFEST_ENVIRONMENT,
  pluginRuntimeSpecForRevision,
  pluginRuntimeConfigMapData,
} from "../compute/plugin-runtime.ts";
import {
  boxDestinationPattern,
  compileStockRoutes,
  GITHUB_GIT_ENV,
  OPENAI_RESPONSES,
  pathPrefixCovers,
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
const STRICT_DNS_HOST =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;

function validStockEndpoints(
  endpoints: StrandsBoxOptions["policy"]["network"]["endpoints"],
  options: {
    readonly allowRepositoryAccess: boolean;
    readonly allowManagedApiSources: boolean;
  },
): boolean {
  const { allowRepositoryAccess, allowManagedApiSources } = options;
  if (!allowRepositoryAccess && !allowManagedApiSources) {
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
      endpoint.host.length > 253 ||
      !STRICT_DNS_HOST.test(endpoint.host) ||
      seenHosts.has(endpoint.host) ||
      (!allowManagedApiSources && !REPOSITORY_HOSTS.has(endpoint.host)) ||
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

export function validStockConfiguration(options: StrandsBoxOptions): boolean {
  const launcher = options.kubernetes.stockLauncher;
  const grants = launcher?.agentGrants;
  const grant = grants?.[0];
  if (
    typeof launcher?.namespace !== "string" ||
    !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(launcher.namespace) ||
    launcher.namespace === options.kubernetes.controlPlanePeer?.namespace ||
    options.kubernetes.seccompProfile !== `${STOCK_BOX_PROFILE}.json`
  ) {
    return false;
  }
  if (grants === undefined) {
    return (
      Object.keys(launcher).length === 1 &&
      validStockEndpoints(options.policy.network.endpoints, {
        allowRepositoryAccess: false,
        allowManagedApiSources: false,
      })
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
    (grant.allowManagedApiSources !== undefined &&
      typeof grant.allowManagedApiSources !== "boolean") ||
    Object.keys(grant).some(
      (key) =>
        ![
          "profile",
          "agentId",
          "sourceId",
          "allowRepositoryAccess",
          "allowManagedApiSources",
        ].includes(key),
    )
  ) {
    return false;
  }
  return validStockEndpoints(options.policy.network.endpoints, {
    allowRepositoryAccess: grant.allowRepositoryAccess === true,
    allowManagedApiSources: grant.allowManagedApiSources === true,
  });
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
  readonly allowManagedApiSources?: boolean;
}

function isAgentHttpMatch(
  match: DeploymentRequestMatch,
  endpoints: StrandsBoxOptions["policy"]["network"]["endpoints"],
): boolean {
  if (
    match.subject !== "agent" ||
    match.binary !== undefined ||
    !STRICT_DNS_HOST.test(match.host) ||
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

function isValidRepositoryMetadataMatch(match: DeploymentRequestMatch): boolean {
  return (
    match.subject === "agent" &&
    match.host === "api.github.com" &&
    match.ports.length === 1 &&
    match.ports[0]!.from === 443 &&
    match.ports[0]!.to === 443 &&
    match.requestPolicy?.type === "http" &&
    match.requestPolicy.method === "GET" &&
    /^\/repos\/[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9][a-z0-9._-]{0,99}$/u.test(match.requestPolicy.path)
  );
}

type DestinationPrefix = {
  readonly host: string;
  readonly port: number;
  readonly path: string;
};

function destinationPrefixOf(match: DeploymentRequestMatch): DestinationPrefix | undefined {
  const port = match.ports[0]?.from;
  const req = match.requestPolicy;
  if (port === undefined || req?.type !== "http") {
    return undefined;
  }
  const pattern = boxDestinationPattern(match.host, port, req.path);
  const authority = `${match.host}:${port}`;
  return { host: match.host, port, path: pattern.slice(authority.length) };
}

// All matches must authorize every contained process (subject: "agent") on configured endpoints.
export function supportsStockPolicy(
  policy: DeploymentPolicy,
  capabilities: StockPolicyCapabilities = {},
): boolean {
  const allowRepositoryAccess = capabilities.allowRepositoryAccess === true;
  const allowManagedApiSources = capabilities.allowManagedApiSources === true;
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
  const directBindings = policy.bindings.filter(
    (
      binding,
    ): binding is typeof binding & {
      readonly consumer: { readonly kind: "credential_source"; readonly sourceId: string };
    } => binding.consumer.kind === "credential_source",
  );
  const model = models[0];
  if (
    models.length !== 1 ||
    !model ||
    !model.sourceRef.id ||
    !model.sourceRef.namespaceId ||
    model.bindingRef !== "model" ||
    !["openai", "codex"].includes(model.consumer.providerId) ||
    repositories.length > (allowRepositoryAccess ? 1 : 0) ||
    (!allowManagedApiSources && directBindings.length > 0) ||
    policy.bindings.length !== models.length + repositories.length + directBindings.length ||
    policy.injectionPolicies.length !== policy.bindings.length ||
    new Set(policy.bindings.map(({ sourceRef }) => sourceRef.id)).size !== policy.bindings.length
  ) {
    return false;
  }
  if (
    !allowRepositoryAccess &&
    !allowManagedApiSources &&
    !isDeepStrictEqual(policy.networkAccessPolicy.allowed, [STOCK_RESPONSES_MATCH])
  ) {
    return false;
  }
  if (
    policy.networkAccessPolicy.allowed.length === 0 ||
    !policy.networkAccessPolicy.allowed.every((match) => isAgentHttpMatch(match, endpoints))
  ) {
    return false;
  }
  const injections = new Map(
    policy.injectionPolicies.map((entry) => [entry.bindingRef, entry.allowedRequests]),
  );
  if (injections.size !== policy.bindings.length) {
    return false;
  }
  const modelRequests = injections.get("model");
  if (!isDeepStrictEqual(modelRequests, [STOCK_RESPONSES_MATCH])) {
    return false;
  }
  const usedEnvironments = new Set<string>([model.projection.environment, GITHUB_GIT_ENV]);
  const repository = repositories[0];
  if (repository) {
    const repoRequests = injections.get(repository.bindingRef);
    if (
      repository.bindingRef !== "repository" ||
      repository.projection.environment !== "GITHUB_TOKEN" ||
      repository.projection.presentation !== "github_repository" ||
      usedEnvironments.has(repository.projection.environment) ||
      !repoRequests?.length ||
      !repoRequests.some((m) => m.host === "github.com") ||
      !repoRequests.every((m) => isAgentHttpMatch(m, endpoints) && isValidRepositoryMatch(m))
    ) {
      return false;
    }
    usedEnvironments.add(repository.projection.environment);
  }
  for (const direct of directBindings) {
    const directRequests = injections.get(direct.bindingRef);
    if (
      !direct.bindingRef ||
      direct.sourceRef.kind !== "credential_source" ||
      !direct.sourceRef.id ||
      !direct.sourceRef.namespaceId ||
      direct.consumer.sourceId !== direct.sourceRef.id ||
      direct.projection.presentation !== "bearer" ||
      !isAllowedDirectCredentialEnvironment(direct.projection.environment) ||
      usedEnvironments.has(direct.projection.environment) ||
      !directRequests?.length ||
      !directRequests.every(
        (m) =>
          isAgentHttpMatch(m, endpoints) &&
          m.ports[0]?.from === 443 &&
          m.requestPolicy?.type === "http" &&
          validRequestPath(m.requestPolicy.path, true),
      )
    ) {
      return false;
    }
    usedEnvironments.add(direct.projection.environment);
  }
  if (!allowManagedApiSources) {
    const allowedHosts = allowRepositoryAccess
      ? REPOSITORY_HOSTS
      : new Set([OPENAI_RESPONSES.host]);
    if (policy.networkAccessPolicy.allowed.some((m) => !allowedHosts.has(m.host))) {
      return false;
    }
  }
  const bindingPrefixes = policy.bindings.map((binding) => {
    const requests = injections.get(binding.bindingRef) ?? [];
    const prefixes = requests
      .map(destinationPrefixOf)
      .filter((prefix): prefix is DestinationPrefix => prefix !== undefined);
    return { bindingRef: binding.bindingRef, prefixes };
  });
  for (let i = 0; i < bindingPrefixes.length; i += 1) {
    for (let j = i + 1; j < bindingPrefixes.length; j += 1) {
      for (const left of bindingPrefixes[i]!.prefixes) {
        for (const right of bindingPrefixes[j]!.prefixes) {
          if (
            left.host === right.host &&
            left.port === right.port &&
            (pathPrefixCovers(left.path, right.path) || pathPrefixCovers(right.path, left.path))
          ) {
            return false;
          }
        }
      }
    }
  }
  const allInjected = policy.injectionPolicies.flatMap((entry) => entry.allowedRequests);
  const repositoryRequests = repository ? injections.get(repository.bindingRef) : undefined;
  const publicRoutes = policy.networkAccessPolicy.allowed.filter((match) => {
    if (!allInjected.some((injected) => isDeepStrictEqual(injected, match))) {
      return true;
    }
    // OCC deduplicates the network union. The metadata GET for a selected
    // repository stays public even when a direct binding requests that same GET.
    if (
      !repositoryRequests ||
      match.requestPolicy?.type !== "http" ||
      !isValidRepositoryMetadataMatch(match)
    ) {
      return false;
    }
    const gitRoot = `${match.requestPolicy.path.slice("/repos".length)}.git/`;
    return repositoryRequests.some(
      (request) =>
        request.host === "github.com" &&
        request.requestPolicy?.type === "http" &&
        request.requestPolicy.path.startsWith(gitRoot),
    );
  });
  if (
    publicRoutes.length > 0 &&
    (!repository || !publicRoutes.every((match) => isValidRepositoryMetadataMatch(match)))
  ) {
    return false;
  }
  for (const pub of publicRoutes) {
    const pubPrefix = destinationPrefixOf(pub);
    if (!pubPrefix) {
      return false;
    }
    for (const { prefixes } of bindingPrefixes) {
      if (
        prefixes.some(
          (cred) =>
            cred.host === pubPrefix.host &&
            cred.port === pubPrefix.port &&
            pathPrefixCovers(cred.path, pubPrefix.path),
        )
      ) {
        return false;
      }
    }
  }

  return (
    validateDeploymentPolicy(policy, {
      ceiling: policy.networkAccessPolicy.allowed,
      targetMayHoldPlaceholders: true,
      sandbox: {
        wildcards: false,
        portRanges: false,
        supportsAgentSubject: true,
        supportsNetworkPolicy: (network) =>
          network.allowed.every((match) => isAgentHttpMatch(match, endpoints)),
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
          if (requested.consumer.kind === "credential_source") {
            return (
              match.ports[0]?.from === 443 &&
              match.requestPolicy?.type === "http" &&
              validRequestPath(match.requestPolicy.path, true)
            );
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
  const allowManagedApiSources = fromDriver
    ? grant?.allowManagedApiSources === true
    : options?.allowManagedApiSources === true;
  const endpoints = (fromDriver ? options.policy.network.endpoints : options?.endpoints) ?? [
    { host: OPENAI_RESPONSES.host, ports: [OPENAI_RESPONSES.port] },
  ];
  const hasRepository = revision.repositoryCredentials !== undefined;
  const hasManagedApi =
    policy?.bindings.some(({ consumer }) => consumer.kind === "credential_source") === true;
  if (
    !isDeepStrictEqual(revision.executionAdmission, { version: 8, mode: "standalone" }) ||
    !revision.configurationId ||
    revision.harness.id !== "codex" ||
    revision.harness.mode !== "dedicated" ||
    (hasRepository && !allowRepositoryAccess) ||
    (hasRepository && !isNativeStagedRepositoryRevision(revision)) ||
    (hasManagedApi && !allowManagedApiSources) ||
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
      allowManagedApiSources,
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
    const snapshotSourceIds = new Set(revision.credentialSources.map(({ sourceId }) => sourceId));
    if (
      revision.credentialSources.length !== bindingSourceIds.size ||
      snapshotSourceIds.size !== revision.credentialSources.length ||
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
    for (const direct of policy.bindings) {
      if (direct.consumer.kind !== "credential_source") {
        continue;
      }
      const snapshot = revision.credentialSources.find(
        ({ sourceId }) => sourceId === direct.sourceRef.id,
      );
      if (
        !snapshot ||
        (snapshot.sourceType !== "static" && snapshot.sourceType !== "oauth2-refresh-token") ||
        snapshot.connectionTemplate === undefined ||
        snapshot.tokenServiceInstanceId !== auth.tokenServiceInstanceId
      ) {
        refuse();
      }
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
