import {
  authoredAgentConfiguration,
  configurationReviewId,
  draftConfigurationReview,
} from "./agent-configuration.ts";
import {
  normalizeNetworkDestinationRules,
  type PlatformSnapshot,
} from "@openclaw-enterprise/contracts";
import {
  requireCredentialDelivery,
  type CredentialDeliveryPolicy,
} from "./agent-credential-delivery.ts";
import { pluginCredentialRequests, selectedPluginBindings } from "./plugin-credential-bindings.ts";
import { assertAgentConfiguration } from "./deployment-policy.ts";
import { admitDeploymentRepositoryPolicy } from "./repository-network-policy.ts";
import { validateRepositoryBrokerNetworkProxy } from "./repository-policy.ts";
import { driverOperation } from "./driver-operation.ts";
import type { createSandboxPolicyOperations } from "./sandbox-policy.ts";
import { isDeepStrictEqual } from "node:util";
import {
  ANY_EXECUTABLE,
  hostPatternsMayOverlap,
  splitSandboxNetworkAdditions,
  type ScopedSandboxNetworkGrant,
  type SandboxPolicySnapshot,
  type PluginDesiredState,
  sandboxDeploymentNetworkRequests,
  type SandboxDeploymentNetworkGrant,
  assertExecutionAdmission,
  assertExecutionReleaseAllowed,
  startupModelSourceAuth,
  injectionRequestMatch,
  validateInjectionRules,
  inferenceKeyDestination,
  isAllowedDirectCredentialEnvironment,
  isSourceProviderPresetId,
  modelProviderRequestApproved,
  normalizeOpenClawConfigEnvironmentKey,
  sandboxNetworkGrantsWithinCeiling,
  deploymentNetworkDisjointFromCredentials,
  validRequestPath,
  SOURCE_PROVIDER_PRESET_CONFIG_KEY,
  type Agent,
  type SandboxPolicy,
  type AgentRevision,
  type AuditEvent,
  type BackendRef,
  type ComputeDriver,
  type Configuration,
  type ConfigurationDriver,
  type ConnectionTemplateVersion,
  type ConnectionTemplateSettings,
  type CredentialProxyDriver,
  type CredentialInjectionPolicy,
  type CredentialInjectionRule,
  type CredentialPresentation,
  type CredentialSource,
  type DeploymentCredentialBinding,
  type DeploymentPolicy,
  type DeploymentRequestMatch,
  type FirstDeploymentReceipt,
  type HarnessExecutionMode,
  type HarnessAuthSnapshot,
  type LoggingLevel,
  type Namespace,
  type ModelProviderSettings,
  type OpenClawConfigurationDocument,
  type PluginDriver,
  type PluginDeploymentDescription,
  type PluginRevisionState,
  type ResourceKind,
  type ResourceRef,
  type RevisionHarnessDescriptor,
  type SandboxDriver,
  type SandboxNetworkGrant,
  type SecretBindings,
  type SourceProviderPresetId,
  type TokenServiceDriver,
  type GitHubAppInstallationCredentialSource,
  type HttpRequestDestination,
} from "@openclaw-enterprise/contracts";
import { asRecord, immutableCopy, isNonEmptyString } from "@openclaw-enterprise/utils";
import { canonicalProvisioningJson, validExecutionMode } from "./agent-provisioning.ts";
import {
  admitNetworkProxy,
  type createNetworkProxySourceAuthorization,
} from "./agent-network-proxy.ts";
import {
  authorizeFirstDeploymentReceipt,
  requireExpectedPlatformDrivers,
  type AuthorizedAgentDeployment,
  type FirstDeploymentIntent,
  type NormalizedDeploymentInput,
} from "./deployment-authorization.ts";
import {
  agentRuntimeConfiguration,
  GATEWAY_MANAGED_MODE_UNSUPPORTED,
  requireDedicatedNativeSupport,
  requireSandboxExecutionMode,
  resolveAgentHarness,
  renderNamedModelProvider,
  validateAgentHarnessAuth,
  validateWorkspaceSetupTopology,
  type HarnessResolver,
} from "./agent-harness-topology.ts";
import {
  pluginOwner,
  validatePluginSettings,
  type createAgentPluginValidation,
} from "./agent-plugin-validation.ts";
import { refuseUndeployableConfigurationValues } from "./configuration-settings.ts";
import {
  resolveConfiguredHarness,
  resolveConfiguredHarnessId,
  type ConfiguredHarness,
  type ModelPolicyAgent,
} from "./configured-harness.ts";
import type { ControllerAuthority } from "./controller-authority.ts";
import type { ControllerTransactions } from "./controller-transactions.ts";
import type { ControllerWorkRecorder } from "./controller-work-recorder.ts";
import {
  qualifyStaticModelTemplate,
  type AgentCredentialAccess,
  type DirectTemplateCredentialBinding,
} from "./agent-credential-access.ts";
import {
  runtimeCredentialOperation,
  runtimeCredentialStatus,
} from "./agent-runtime-credentials.ts";
import type { createProvisioningWorker } from "./agent-provisioning-worker.ts";
import {
  exactConfiguration,
  storedSecretBindings,
  type createConfigurationOperations,
} from "./configuration-operations.ts";
import { credentialSourceRef } from "./credential-source-metadata.ts";
import type {
  createDeploymentChannelChecks,
  PreparedDeploymentChannels,
} from "./deployment-channels.ts";
import { prepareComputeRevision } from "./deployment-revision.ts";
import {
  AgentDeletingError,
  NativeWorkerSupportError,
  PluginPolicyValidationError,
  ConfigurationSizeError,
  ComputeGatewaySettingError,
  ConfigurationHarnessError,
  DependencyUnavailableError,
  NamespaceNotReadyError,
  CREDENTIAL_PROXY_SELECTION_CONFLICT_MESSAGE,
  ResourceStateConflictError,
  ScopeViolationError,
} from "./errors.ts";
import type { createHarnessAuthOperations } from "./harness-auth.ts";
import type { ManagedCredentialSources } from "./managed-credential-sources.ts";
import type { InstalledDriver } from "./installed-driver.ts";
import type { NativeWorkerSupportSource } from "./native-worker-support.ts";
import type { PlatformUnitOfWork } from "./ports/platform-unit-of-work.ts";
import type { PlatformReadView } from "./ports/platform-read-view.ts";
import type { createPluginDiscovery } from "./plugin-discovery.ts";
import type {
  createRepositoryPolicyOperations,
  StagedRepositorySelection,
} from "./repository-policy.ts";
import { exactNamespace, lockNamespace, namespaceIdentity } from "./resource-scope.ts";

export interface FirstDeploymentGuard {
  readonly digest: string;
  readonly intent: FirstDeploymentIntent;
  readonly preparation:
    { readonly prepared: PreparedDeploymentChannels } | { readonly error: unknown };
}

/** Input for resolving a model credential profile from a built-in preset or Connection Template. */
export type ModelCredentialPresetInput = (
  | { readonly presetId: string; readonly template?: undefined }
  | { readonly template: ConnectionTemplateSettings; readonly presetId?: undefined }
) & {
  readonly configuration: Readonly<Record<string, unknown>>;
  readonly harness: RevisionHarnessDescriptor;
};

/** A composition-owned, reviewed credential profile for an explicitly selected model. */
export interface ModelCredentialPreset {
  readonly providerId: string;
  readonly provider?: Pick<ModelProviderSettings, "baseUrl" | "protocol">;
  readonly destinations: readonly (HttpRequestDestination & {
    readonly presentation: CredentialPresentation;
  })[];
  /** Required only when a hosted Plugin sends requests on this model account. */
  readonly hostedAccountPresentation?: CredentialPresentation;
  readonly projection: DeploymentCredentialBinding["projection"];
}

// Guided setup checks these fields before there is a saved Agent.
type ModelGrantAgent = Readonly<
  Pick<Agent, "namespaceId" | "harnessAuth" | "plugins" | "networkProxy" | "modelProviderId">
>;

/** Installation approval for one model request by every process of this Agent. */
export type AgentModelGrant = (input: {
  readonly sandbox: SandboxDriver | undefined;
  readonly agent: ModelGrantAgent;
  readonly source: Readonly<CredentialSource> | undefined;
  readonly harness: RevisionHarnessDescriptor;
}) => DeploymentRequestMatch | undefined;

type ModelCredentialAuthority =
  | { readonly kind: "preset"; readonly presetId: SourceProviderPresetId | "builtin_codex" }
  | {
      readonly kind: "template";
      readonly template: ConnectionTemplateVersion;
    };

interface PreparedModelCredentialDeployment {
  readonly agentGrant: ReturnType<AgentModelGrant>;
  readonly source: Readonly<CredentialSource>;
  readonly authority: ModelCredentialAuthority;
  readonly preset: ModelCredentialPreset;
  readonly hostedAccountRequests?: Awaited<
    ReturnType<NonNullable<PluginDriver["hostedAccountRequests"]>>
  >;
  readonly owner: InstalledDriver;
  readonly proxy: CredentialProxyDriver;
  readonly sandbox: SandboxDriver;
}

export type SupportsCredentialDeployment = (input: {
  /** Available at deployment, when the selected pair can render the complete policy. */
  readonly revision?: Readonly<AgentRevision> | undefined;
  readonly deploymentGrants?: readonly SandboxDeploymentNetworkGrant[] | undefined;
  readonly sandbox: SandboxDriver;
  readonly proxy: CredentialProxyDriver;
  readonly policy: DeploymentPolicy;
  /** Receives a refusal reason the Agent's owner can act on. The result alone decides support. */
  readonly explain?: (reason: string) => void;
}) => boolean;

export interface DeploymentAdmissionDependencies {
  readonly credentialPolicy: CredentialDeliveryPolicy;
  readonly transactions: Pick<ControllerTransactions, "read" | "transact">;
  readonly authority: Pick<
    ControllerAuthority,
    "canRead" | "authorize" | "authorizeAgentPrincipal" | "holdAuthority"
  >;
  readonly channels: Pick<
    ReturnType<typeof createDeploymentChannelChecks>,
    | "prepareOrdinaryDeploymentChannels"
    | "validatePreparedChannels"
    | "assertPreparedDeploymentDrivers"
    | "assertEnabledChannelsInstalled"
  >;
  readonly harnessAuth: Pick<
    ReturnType<typeof createHarnessAuthOperations>,
    "admitHarnessAuth" | "requireCredentialSourceDrivers" | "credentialSourceHarnessAuthSnapshot"
  >;
  readonly repositoryPolicy: Pick<
    ReturnType<typeof createRepositoryPolicyOperations>,
    | "admitRepositoryCredentials"
    | "applyRepositoryStandingApproval"
    | "usesLiveGitHubPolicy"
    | "reviewRepositoryAccess"
    | "lockLiveReview"
    | "prepareRepositorySource"
  >;
  readonly prepareGitHubAppSource: ManagedCredentialSources["prepareDeploymentGitHubAppSource"];
  readonly sandboxPolicy: Pick<
    ReturnType<typeof createSandboxPolicyOperations>,
    "admitDeploymentSnapshot" | "authorizeRepositoryDeployment"
  >;
  readonly plugins: Pick<
    ReturnType<typeof createAgentPluginValidation>,
    "validatePluginPlacement" | "selectedNamespacePluginReleases"
  >;
  readonly prepareHostedAccountRequests: ReturnType<
    typeof createPluginDiscovery
  >["prepareHostedAccountRequests"];
  readonly enabledPluginDrivers: () => readonly PluginDriver[];
  readonly pluginDriver: (harnessId: string, selections: PluginDesiredState) => PluginDriver;
  readonly platformDrivers: (
    ids?: readonly string[],
  ) => readonly import("@openclaw-enterprise/contracts").PlatformBinding[];
  readonly selectedCompute: () => ComputeDriver;
  readonly sandboxDriver: () => SandboxDriver | undefined;
  readonly nativeWorkers: NativeWorkerSupportSource | undefined;
  readonly loggingLevel: LoggingLevel;
  readonly provisioningWorker: Pick<
    ReturnType<typeof createProvisioningWorker>,
    "guardAgentProvisioning"
  >;
  readonly backendId: (requested: BackendRef | undefined) => BackendRef;
  readonly configurationDriver: () => ConfigurationDriver;
  readonly configuration: Pick<
    ReturnType<typeof createConfigurationOperations>,
    "authorizeBindings" | "savedConfigurationReader"
  >;
  readonly requireGatewaySourceDelivery: (instanceId: string, compute: ComputeDriver) => void;
  readonly modelPolicyAgent: (
    mode: HarnessExecutionMode,
    resolveHarness: HarnessResolver,
  ) => ModelPolicyAgent;
  readonly credentialAccess: Pick<
    AgentCredentialAccess,
    | "grantDeployedAgentSources"
    | "admitCredentialSources"
    | "reviewCredentialSources"
    | "networkPolicySources"
    | "selectedModelProvider"
  >;
  readonly authorizeNetworkProxySource: ReturnType<typeof createNetworkProxySourceAuthorization>;
  readonly validateComputeConfiguration: (values: Readonly<OpenClawConfigurationDocument>) => void;
  readonly timestamp: () => string;
  readonly nextIdentifier: (kind: ResourceKind) => string;
  readonly selectedCredentialDeliveryOwner: () => InstalledDriver;
  readonly ownedTokenServiceDriver: (instanceId: string) => TokenServiceDriver;
  readonly sandboxNetworkPolicyCeiling: () => Promise<readonly SandboxNetworkGrant[]>;
  readonly modelCredentialPreset:
    ((input: ModelCredentialPresetInput) => ModelCredentialPreset | undefined) | undefined;
  readonly agentModelGrant: AgentModelGrant | undefined;
  readonly supportsCredentialDeployment: SupportsCredentialDeployment | undefined;
  readonly workRecorder: Pick<ControllerWorkRecorder, "record">;
}

// The port range limit of a saved network rule and of a deployment request.
const MAX_REQUEST_PORT_RANGES = 16;

function managedCredentialReplacementConflict(
  desiredRuntimeState: Agent["desiredRuntimeState"],
  reason: string,
) {
  return new ResourceStateConflictError(
    desiredRuntimeState === "stopped"
      ? "Stop has been requested. On the Configuration tab, use Refresh stop status in Danger zone until you see No current version, then deploy again. Ask an operator to check the Stop status if needed."
      : `${reason} On the Configuration tab, select Stop Agent in Danger zone. Use Refresh stop status until you see No current version, then deploy again. Ask an operator to stop it if needed.`,
  );
}

function stripPortFromRanges(
  ports: readonly { readonly from: number; readonly to: number }[],
  port: number,
): { readonly from: number; readonly to: number }[] {
  const remaining: { readonly from: number; readonly to: number }[] = [];
  for (const { from, to } of ports) {
    if (to < port || from > port) {
      remaining.push({ from, to });
      continue;
    }
    if (from < port) {
      remaining.push({ from, to: port - 1 });
    }
    if (to > port) {
      remaining.push({ from: port + 1, to });
    }
  }
  return remaining;
}

// A large saved policy can contain thousands of distinct grants. Keep the first
// occurrence of each complete match without comparing every pair.
function dedupeMatches(matches: readonly DeploymentRequestMatch[]) {
  const seen = new Set<string>();
  return matches.filter((match) => {
    const key = canonicalProvisioningJson(match);
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

export interface CredentialNetworkRestriction {
  readonly host: string;
  readonly port: number;
  readonly requests: readonly { readonly method: string; readonly path: string }[];
}

type NetworkAdditions = Pick<SandboxPolicySnapshot, "additions" | "publicOnlyAdditions">;
type EffectiveAddition = ScopedSandboxNetworkGrant & { readonly narrowed: boolean };

// Only an approved model or direct binding can replace transport access. Every matching
// executable loses the protected port, including executables with their own saved rule.
function compileSandboxAdditions(
  snapshot: NetworkAdditions,
  bindings: readonly DeploymentCredentialBinding[],
) {
  const { additions } = snapshot;
  type Requests = { method: string; path: string }[];
  const replacedL4Ports = new Map<string, Map<number, Requests>>();
  function replaceSavedL4Port(
    request: CredentialInjectionRule,
    consumer: "model" | "credential_source",
  ) {
    const { ports, requestPolicy } = request;
    const host = request.host.toLowerCase();
    const port = ports[0]?.from;
    if (!port || ports.length !== 1 || ports[0]?.to !== port || requestPolicy?.type !== "http") {
      throw new ResourceStateConflictError("A protected request requires one HTTP destination.");
    }
    let requests = replacedL4Ports.get(host)?.get(port);
    if (!requests) {
      let exact = false;
      for (const grant of additions) {
        if (!grant.ports.some(({ from, to }) => from <= port && port <= to)) {
          continue;
        }
        if (grant.host === host) {
          exact = true;
        } else if (grant.host.includes("*") && hostPatternsMayOverlap(grant.host, host)) {
          const message =
            consumer === "model"
              ? "A saved wildcard network rule covers the model credential host. Make the rule exact or remove it."
              : "A saved wildcard network rule covers a direct credential host. Make the rule exact or remove it.";
          throw new ResourceStateConflictError(message, [
            { path: "/additions", code: "INVALID_VALUE", message },
          ]);
        }
      }
      if (!exact) {
        return;
      }
      requests = [];
      const byPort = replacedL4Ports.get(host) ?? new Map<number, Requests>();
      byPort.set(port, requests);
      replacedL4Ports.set(host, byPort);
    }
    const { method, path } = requestPolicy;
    if (!requests.some((rule) => rule.method === method && rule.path === path)) {
      requests.push({ method, path });
    }
  }
  for (const { consumer, injectionPolicy } of bindings) {
    if (consumer.kind === "model" || consumer.kind === "credential_source") {
      for (const request of injectionPolicy.allowedRequests) {
        replaceSavedL4Port(request, consumer.kind);
      }
    }
  }
  // Split by address permission first. One saved ID can lose a port on only one side.
  // Retain empty parts so native renderers can identify fully replaced rules.
  const grants = splitSandboxNetworkAdditions(snapshot).map((grant): EffectiveAddition => {
    let ports = grant.ports;
    for (const port of replacedL4Ports.get(grant.host)?.keys() ?? []) {
      if (ports.some(({ from, to }) => from <= port && port <= to)) {
        ports = stripPortFromRanges(ports, port);
      }
    }
    return { ...grant, ports, narrowed: ports !== grant.ports };
  });
  const restrictions: CredentialNetworkRestriction[] = [];
  for (const [host, ports] of replacedL4Ports) {
    for (const [port, requests] of ports) {
      restrictions.push({ host, port, requests });
    }
  }
  return { grants, restrictions };
}

// Removing an interior port may split a range. Only the transport projection
// has a per-request limit; preserve the grant ID and scope for native rendering.
function transportRequests(grants: readonly EffectiveAddition[]): DeploymentRequestMatch[] {
  const requests: DeploymentRequestMatch[] = [];
  for (const { binary, host, ports } of grants) {
    for (let index = 0; index < ports.length; index += MAX_REQUEST_PORT_RANGES) {
      requests.push({ binary, host, ports: ports.slice(index, index + MAX_REQUEST_PORT_RANGES) });
    }
  }
  return requests;
}

/** Replace only ordinary transport grants. Keep all approved requests and bindings
 * from the running revision, even if the draft now selects different Sources. */
export function sandboxPolicyForLiveEdit(
  revision: Readonly<AgentRevision>,
  snapshot: SandboxPolicySnapshot,
): NonNullable<AgentRevision["credentialDeployment"]> {
  const deployment = revision.credentialDeployment;
  if (!deployment) {
    throw new ResourceStateConflictError("The revision has no staged credential policy.");
  }
  const { grants } = compileSandboxAdditions(snapshot, deployment.bindings);
  const requests = deployment.networkAccessPolicy.allowed.filter(
    (request) => request.requestPolicy,
  );
  return {
    ...deployment,
    networkAccessPolicy: { allowed: dedupeMatches([...transportRequests(grants), ...requests]) },
  };
}

/** Project the immutable revision inputs, even if a binding has since been withdrawn. */
export function effectiveSandboxAdditions(
  snapshot: NetworkAdditions,
  deployment?: DeploymentPolicy,
): readonly EffectiveAddition[] {
  const { grants } = compileSandboxAdditions(snapshot, deployment?.bindings ?? []);
  if (deployment) {
    // Never restore a transport grant that the approved policy omitted.
    const allowed = new Set(
      deployment.networkAccessPolicy.allowed
        .filter((request) => !request.requestPolicy)
        .map(canonicalProvisioningJson),
    );
    if (
      transportRequests(grants).some((request) => !allowed.has(canonicalProvisioningJson(request)))
    ) {
      throw new ResourceStateConflictError(
        "The saved network additions differ from the approved deployment.",
      );
    }
  }
  return grants;
}

function pluginNetworkRefusal(
  requests: readonly DeploymentRequestMatch[],
  ceiling: readonly SandboxNetworkGrant[],
): string | undefined {
  if (!requests.length) {
    return undefined;
  }
  if (!sandboxNetworkGrantsWithinCeiling(requests, ceiling)) {
    return "The selected Sandbox and Credential Proxy cannot enforce the Plugin credential policy.";
  }
  // A Plugin route has no saved addition ID to carry a public-only restriction.
  if (
    !sandboxNetworkGrantsWithinCeiling(
      requests.filter(({ host }) => !host.includes("*")),
      ceiling.filter(({ host }) => !host.includes("*")),
    )
  ) {
    return "An exact Plugin destination needs an exact hostname in the Installation network ceiling.";
  }
  return undefined;
}

/** Recheck the frozen Plugin requests without resolving a Source or consulting the draft. */
export function pluginNetworkAuthorityRetained(
  revision: Readonly<AgentRevision>,
  ceiling: readonly SandboxNetworkGrant[],
  repositoryMetadata: readonly DeploymentRequestMatch[] = [],
): boolean {
  const deployment = revision.credentialDeployment;
  if (!deployment) {
    return true;
  }
  // Older snapshots lack the public Plugin approvals. Keep history readable,
  // but never treat missing authority as an empty list at a Worker handoff.
  const publicNetworkRequests = revision.plugins ? revision.plugins.publicNetworkRequests : [];
  if (!publicNetworkRequests) {
    return false;
  }
  const requests = publicNetworkRequests.map(({ request }) => request);
  // The union can contain the same request under several authorities. Keep
  // checking every Plugin approval and reject a route with no recorded owner.
  const approved = new Set(
    [
      ...requests,
      ...repositoryMetadata,
      ...sandboxDeploymentNetworkRequests(revision.sandboxPolicy?.deploymentGrants ?? []),
    ].map(canonicalProvisioningJson),
  );
  for (const { consumer, injectionPolicy } of deployment.bindings) {
    for (const rule of injectionPolicy.allowedRequests) {
      const request = injectionRequestMatch(rule);
      approved.add(canonicalProvisioningJson(request));
      if (consumer.kind === "plugin") {
        requests.push(request);
      }
    }
  }
  return (
    deployment.networkAccessPolicy.allowed.every(
      (request) => !request.requestPolicy || approved.has(canonicalProvisioningJson(request)),
    ) && pluginNetworkRefusal(requests, ceiling) === undefined
  );
}

function expandEnvironmentNames(rawName: string): readonly string[] {
  const names = new Set<string>();
  if (rawName.length > 0) {
    names.add(rawName);
  }
  for (const normalized of normalizeOpenClawConfigEnvironmentKey(rawName)) {
    names.add(normalized);
  }
  return [...names];
}

function reservedDeploymentEnvironments(
  secretBindings: SecretBindings,
  configuration: Readonly<OpenClawConfigurationDocument>,
  modelProjectionEnvironment?: string,
): ReadonlySet<string> {
  const reserved = new Set<string>();
  const reserve = (rawName: string): void => {
    for (const name of expandEnvironmentNames(rawName)) {
      reserved.add(name);
    }
  };
  for (const key of Object.keys(secretBindings)) {
    reserve(key);
  }
  const providers = asRecord(asRecord(configuration.models)?.providers);
  for (const provider of Object.values(providers ?? {})) {
    const apiKey = asRecord(provider)?.apiKey;
    if (typeof apiKey === "string") {
      const match = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(apiKey);
      if (match?.[1] !== undefined && match[1] !== modelProjectionEnvironment) {
        reserve(match[1]);
      }
    } else {
      const ref = asRecord(apiKey);
      if (
        ref?.source === "env" &&
        typeof ref.id === "string" &&
        ref.id.length > 0 &&
        ref.id !== modelProjectionEnvironment
      ) {
        reserve(ref.id);
      }
    }
  }
  const envConfig = asRecord(configuration.env);
  if (envConfig !== undefined) {
    const vars = asRecord(envConfig.vars);
    for (const key of Object.keys(vars ?? {})) {
      reserve(key);
    }
    for (const [key, value] of Object.entries(envConfig)) {
      if (key !== "shellEnv" && key !== "vars" && typeof value === "string") {
        reserve(key);
      }
    }
  }
  return reserved;
}

function isFixedCodexModel(authority: ModelCredentialAuthority): boolean {
  return (
    authority.kind === "preset" &&
    (authority.presetId === "builtin_codex" || authority.presetId === "codex-pat")
  );
}

function frozenModelRouteMatches(
  harness: RevisionHarnessDescriptor,
  authority: ModelCredentialAuthority,
  preset: ModelCredentialPreset,
): boolean {
  if (isFixedCodexModel(authority)) {
    return !Object.hasOwn(harness.configuration ?? {}, "modelProvider");
  }
  const resolved = asRecord(harness.configuration?.modelProvider);
  try {
    const { provider } = preset;
    if (
      !provider ||
      !resolved ||
      resolved.protocol !== provider.protocol ||
      typeof resolved.baseUrl !== "string"
    ) {
      return false;
    }
    const approved = inferenceKeyDestination(provider.baseUrl, provider.protocol);
    const frozen = inferenceKeyDestination(resolved.baseUrl, provider.protocol);
    if (!isDeepStrictEqual(frozen, approved)) {
      return false;
    }
    if (authority.kind === "preset") {
      return true;
    }
    const [destination] = preset.destinations;
    if (preset.destinations.length !== 1 || !destination) {
      return false;
    }
    const { presentation: _presentation, ...target } = destination;
    return (
      modelProviderRequestApproved(provider, authority.template) &&
      isDeepStrictEqual(target, approved)
    );
  } catch {
    return false;
  }
}

export function createAgentDeploymentAdmission(dependencies: DeploymentAdmissionDependencies) {
  function prepareCredentialDelivery(sandbox: SandboxDriver | undefined) {
    if (sandbox === undefined || dependencies.supportsCredentialDeployment === undefined) {
      throw new ResourceStateConflictError(
        "The selected Sandbox and Credential Proxy have no qualified staged credential enforcement.",
      );
    }
    try {
      const owner = dependencies.selectedCredentialDeliveryOwner();
      const proxy = owner.require("credential_proxy");
      return { owner, proxy, sandbox };
    } catch {
      // Report a fixed admission refusal when the selected enforcing pair is unavailable.
    }
    throw new ResourceStateConflictError(
      "The selected Sandbox and Credential Proxy have no qualified staged credential enforcement.",
    );
  }

  async function resolveModelCredentialAuthority(
    state: PlatformReadView,
    source: Readonly<CredentialSource>,
  ): Promise<ModelCredentialAuthority> {
    if (source.type === "static") {
      if (source.connectionTemplateId !== undefined) {
        const template = await qualifyStaticModelTemplate(
          state,
          source.namespaceId,
          source.connectionTemplateId,
        );
        return { kind: "template", template };
      }
      const presetId = source.config[SOURCE_PROVIDER_PRESET_CONFIG_KEY];
      if (isSourceProviderPresetId(presetId)) {
        return { kind: "preset", presetId };
      }
    } else if (source.type === "oauth2-refresh-token" && source.consent.kind === "builtin_codex") {
      return { kind: "preset", presetId: "builtin_codex" };
    }
    throw new ResourceStateConflictError(
      "The Harness credential source has no permitted model provider preset.",
    );
  }

  function prepareModelCredentialDeployment(
    agent: ModelGrantAgent,
    source: CredentialSource | undefined,
    authority: ModelCredentialAuthority | undefined,
    harness: RevisionHarnessDescriptor,
    configuration: OpenClawConfigurationDocument,
    sandbox: SandboxDriver | undefined,
  ): PreparedModelCredentialDeployment | undefined {
    const agentGrant = dependencies.agentModelGrant?.({ agent, source, harness, sandbox });
    if (!source || !authority) {
      return undefined;
    }
    const delivery = prepareCredentialDelivery(sandbox);
    let preset: ModelCredentialPreset | undefined;
    try {
      preset = dependencies.modelCredentialPreset?.(
        authority.kind === "preset"
          ? { presetId: authority.presetId, configuration, harness }
          : { template: authority.template, configuration, harness },
      );
    } catch {
      preset = undefined;
    }
    if (preset === undefined) {
      throw new ResourceStateConflictError(
        authority.kind === "template"
          ? "The selected model route is not approved by the Harness credential source's Connection Template."
          : "The selected model has no matching approved source preset and explicit inference route.",
      );
    }
    if (!frozenModelRouteMatches(harness, authority, preset)) {
      throw new ResourceStateConflictError(
        "The frozen Harness model route does not match the admitted source preset.",
      );
    }
    return { source, authority, preset, agentGrant, ...delivery };
  }

  async function prepareHarnessDeployment(
    state: PlatformReadView,
    compute: ComputeDriver,
    harness: RevisionHarnessDescriptor,
    auth: HarnessAuthSnapshot,
    configured: ConfiguredHarness,
    sandbox: SandboxDriver | undefined,
    modelSource: CredentialSource | undefined,
    agent: ModelGrantAgent,
  ) {
    const selection = await dependencies.credentialAccess.selectedModelProvider(
      state,
      agent.modelProviderId,
      modelSource,
    );
    const provider = selection?.provider;
    const authority: ModelCredentialAuthority | undefined = selection
      ? { kind: "template", template: selection.template }
      : modelSource && (await resolveModelCredentialAuthority(state, modelSource));
    const resolved = renderNamedModelProvider(compute, provider, harness, configured);
    const values = resolved?.values ?? configured.values;
    const presetId = authority?.kind === "preset" ? authority.presetId : undefined;
    const revisionHarness = immutableCopy({
      ...harness,
      ...(provider === undefined ? {} : { modelProviderId: provider.id }),
      overrides: harness.overrides ?? {},
      configuration:
        resolved?.settings ??
        compute.resolveHarnessConfiguration?.(harness, auth, configured.values, presetId) ??
        {},
    });
    return {
      revisionHarness,
      values,
      stagedModel: prepareModelCredentialDeployment(
        agent,
        modelSource,
        authority,
        revisionHarness,
        values,
        sandbox,
      ),
    };
  }

  function requireStartupModelDelivery(
    startupModel: ReturnType<typeof startupModelSourceAuth>,
    source: Readonly<CredentialSource> | undefined,
    compute: ComputeDriver,
    secretBindings: SecretBindings | undefined,
  ): void {
    if (
      startupModel?.startup &&
      Object.values(secretBindings ?? {}).some(({ source }) => source.id === startupModel.sourceId)
    ) {
      throw new ResourceStateConflictError(
        "A Dedicated startup model Source cannot also be bound to the separate Gateway.",
      );
    }
    if (startupModel) {
      if (!source || source.id !== startupModel.sourceId) {
        throw new ResourceStateConflictError("The startup model Source is unavailable.");
      }
      dependencies.requireGatewaySourceDelivery(source.tokenServiceInstanceId, compute);
    }
  }

  async function validateProvisioningModel(
    state: PlatformUnitOfWork,
    agent: ModelGrantAgent,
    modelSource: Readonly<CredentialSource>,
    auth: HarnessAuthSnapshot,
    compute: ComputeDriver,
    harness: RevisionHarnessDescriptor,
    configured: ConfiguredHarness,
    secretBindings: SecretBindings | undefined,
  ): Promise<void> {
    const startupModel = startupModelSourceAuth(harness, auth);
    requireStartupModelDelivery(startupModel, modelSource, compute, secretBindings);
    const source = startupModel ? undefined : modelSource;
    const sandbox = dependencies.sandboxDriver();
    const {
      revisionHarness,
      stagedModel,
      values: resolvedValues,
    } = await prepareHarnessDeployment(
      state,
      compute,
      harness,
      auth,
      configured,
      sandbox,
      source,
      agent,
    );
    validateAgentHarnessAuth(
      compute,
      revisionHarness,
      auth,
      agentRuntimeConfiguration(
        resolvedValues,
        revisionHarness,
        compute,
        sandbox,
        dependencies.loggingLevel,
      ).values,
      secretBindings,
    );
    if (stagedModel) {
      const { deployment } = buildCredentialPolicy(
        stagedModel,
        stagedModel,
        new Map(),
        new Map(),
        { additions: [] },
        await dependencies.sandboxNetworkPolicyCeiling(),
      );
      requireCredentialPolicySupport(stagedModel, deployment);
    }
  }

  function admitInjectionPolicy(
    allowedRequests: readonly CredentialInjectionRule[],
  ): CredentialInjectionPolicy {
    if (!allowedRequests.length || validateInjectionRules(allowedRequests, "").length) {
      throw new ResourceStateConflictError(
        "The credential requires approved requests with unambiguous HTTP headers.",
      );
    }
    return {
      allowedRequests: allowedRequests.map((rule) => ({
        ...rule,
        presentation: { header: rule.presentation.header.toLowerCase() },
      })),
    };
  }

  function admitModelCredentialBinding({
    source,
    preset,
    agentGrant,
    hostedAccountRequests = [],
  }: PreparedModelCredentialDeployment) {
    const requests: CredentialInjectionRule[] = preset.destinations.map((destination) => {
      const request: DeploymentRequestMatch = {
        binary: ANY_EXECUTABLE,
        host: destination.host,
        ports: [{ from: destination.port, to: destination.port }],
        requestPolicy: { type: "http", method: destination.method, path: destination.path },
      };
      if (
        agentGrant &&
        (preset.destinations.length !== 1 || !isDeepStrictEqual(request, agentGrant))
      ) {
        throw new ResourceStateConflictError(
          "The selected Sandbox requires its exact approved model route.",
        );
      }
      if (destination.path.includes("*")) {
        throw new ResourceStateConflictError(
          "The staged model credential needs an exact path for each approved request.",
        );
      }
      // The preset or Template is the approval: every process in the Sandbox may use the route.
      return { ...request, presentation: destination.presentation };
    });
    for (const { host, port, method, path } of hostedAccountRequests) {
      const accountRoute = requests.find(
        (request) => request.host === host && request.ports[0]?.from === port,
      );
      if (
        !accountRoute ||
        !preset.hostedAccountPresentation ||
        !validRequestPath(path, false) ||
        (method !== "GET" && method !== "POST")
      ) {
        throw new ResourceStateConflictError(
          "The Plugin needs an exact request on an admitted Harness account origin.",
        );
      }
      const request = {
        ...injectionRequestMatch(accountRoute),
        requestPolicy: { type: "http", method, path },
      } as const;
      requests.push({ ...request, presentation: preset.hostedAccountPresentation });
    }
    const binding: DeploymentCredentialBinding = {
      bindingRef: "model",
      sourceRef: credentialSourceRef(source),
      consumer: { kind: "model", providerId: preset.providerId },
      projection: preset.projection,
      injectionPolicy: admitInjectionPolicy(requests),
    };
    return {
      binding,
      automaticNetwork: requests.map(injectionRequestMatch),
    };
  }

  function buildCredentialPolicy(
    delivery: ReturnType<typeof prepareCredentialDelivery>,
    stagedModel: PreparedModelCredentialDeployment | undefined,
    descriptions: ReadonlyMap<string, PluginDeploymentDescription>,
    templates: ReadonlyMap<string, ConnectionTemplateVersion>,
    snapshot: NetworkAdditions,
    ceiling: readonly SandboxNetworkGrant[],
    repository?: {
      readonly source: Readonly<GitHubAppInstallationCredentialSource>;
      readonly credentialRequests: readonly CredentialInjectionRule[];
      readonly publicRepositoryMetadataRequests: readonly DeploymentRequestMatch[];
      readonly deploymentNetworkGrants?: readonly SandboxDeploymentNetworkGrant[];
    },
    directBindings: readonly DirectTemplateCredentialBinding[] = [],
    reservedEnvironments: ReadonlySet<string> = new Set(),
    managedMcpBinaries?: readonly string[],
  ): {
    deployment: NonNullable<AgentRevision["credentialDeployment"]>;
    publicNetworkRequests: NonNullable<PluginRevisionState["publicNetworkRequests"]>;
    restrictions: readonly CredentialNetworkRestriction[];
  } {
    const extraNetwork: DeploymentRequestMatch[] = [];
    const publicRequests: { owner: "Plugin" | "repository"; request: DeploymentRequestMatch }[] =
      [];
    function addPublicRequests(
      owner: "Plugin" | "repository",
      requests: readonly DeploymentRequestMatch[],
    ): void {
      for (const request of requests) {
        publicRequests.push({ owner, request });
        extraNetwork.push(request);
      }
    }
    const bindings: DeploymentCredentialBinding[] = [];
    const publicNetworkRequests: { pluginId: string; request: DeploymentRequestMatch }[] = [];
    const pluginNetwork: DeploymentRequestMatch[] = [];
    const environments = new Set<string>();
    function reserveEnvironment(name: string): void {
      const expanded = expandEnvironmentNames(name);
      if (expanded.some((candidate) => environments.has(candidate))) {
        throw new ResourceStateConflictError(
          "Credential bindings require distinct environment variables.",
        );
      }
      for (const candidate of expanded) {
        environments.add(candidate);
      }
    }
    if (stagedModel !== undefined) {
      const { binding, automaticNetwork } = admitModelCredentialBinding(stagedModel);
      reserveEnvironment(binding.projection.environment);
      extraNetwork.push(...automaticNetwork);
      bindings.push(binding);
    }
    for (const [pluginId, description] of descriptions) {
      const roles = new Map(description.tools.map(({ id, role }) => [id, role]));
      if (description.networkRequirements.some(({ toolId }) => !roles.has(toolId))) {
        throw new ResourceStateConflictError("The Plugin network requirement has no consumer.");
      }
      const credentialRequirements = new Set<string>();
      const credentialNetwork: DeploymentRequestMatch[] = [];
      for (const [requirement, accounts] of Object.entries(description.credentials)) {
        for (const [connection, account] of Object.entries(accounts)) {
          reserveEnvironment(account.projection.environment);
          const allowedRequests = pluginCredentialRequests(
            description,
            account,
            templates.get(account.sourceRef.id),
            managedMcpBinaries,
          );
          for (const request of account.requests) {
            credentialRequirements.add(request.networkRequirementId);
          }
          credentialNetwork.push(...allowedRequests.map(injectionRequestMatch));
          const bindingRef = JSON.stringify(["plugin", pluginId, requirement, connection]);
          bindings.push({
            bindingRef,
            sourceRef: account.sourceRef,
            consumer: { kind: "plugin", pluginId, requirement, connection },
            projection: account.projection,
            injectionPolicy: admitInjectionPolicy(allowedRequests),
          });
        }
      }
      const publicNetwork = description.networkRequirements
        .filter(
          ({ id, toolId }) => !credentialRequirements.has(id) && roles.get(toolId) === "harness",
        )
        .map(({ match }) => match);
      // Record all approvers before equal requests collapse into one native rule.
      publicNetworkRequests.push(...publicNetwork.map((request) => ({ pluginId, request })));
      pluginNetwork.push(...publicNetwork, ...credentialNetwork);
      addPublicRequests("Plugin", publicNetwork);
      extraNetwork.push(...credentialNetwork);
    }
    const repositoryNetwork = repository?.credentialRequests.map(injectionRequestMatch) ?? [];
    const uncredentialedNetwork: DeploymentRequestMatch[] = [];
    if (repository) {
      reserveEnvironment("GITHUB_TOKEN");
      bindings.push({
        bindingRef: "repository",
        sourceRef: credentialSourceRef(repository.source),
        consumer: { kind: "repository" },
        projection: { environment: "GITHUB_TOKEN" },
        injectionPolicy: admitInjectionPolicy(repository.credentialRequests),
      });
      const bundleRequests = sandboxDeploymentNetworkRequests(
        repository.deploymentNetworkGrants ?? [],
      );
      uncredentialedNetwork.push(...bundleRequests);
      // The repository integration derives one public metadata GET per admitted grant.
      // Its authority is independent of ordinary Agent additions and Plugin requests.
      addPublicRequests("repository", repository.publicRepositoryMetadataRequests);
    }
    for (const { environment, source, destinations } of directBindings) {
      // Configuration and Secret binding names are reserved against direct bindings only, so
      // Agents without one keep the model, Plugin and repository names they deployed with.
      if (!isAllowedDirectCredentialEnvironment(environment)) {
        throw new ResourceStateConflictError(
          "A direct credential Source uses a reserved environment variable name. Choose another name.",
        );
      }
      if (expandEnvironmentNames(environment).some((name) => reservedEnvironments.has(name))) {
        throw new ResourceStateConflictError(
          "Credential bindings require distinct environment variables.",
        );
      }
      reserveEnvironment(environment);
      const allowedNetworkRequests = dedupeMatches(
        destinations.map(({ host, port, method, path }) => ({
          binary: ANY_EXECUTABLE,
          host,
          ports: [{ from: port, to: port }],
          requestPolicy: { type: "http", method, path },
        })),
      );
      // A public request must not share a destination with a direct route. The compile would
      // refuse the pair too, but only with its generic message; this check names the cause.
      // A direct route covers every executable, including any named by a public rule.
      for (const { owner, request } of publicRequests) {
        if (
          allowedNetworkRequests.some(
            (direct) =>
              direct.host.toLowerCase() === request.host.toLowerCase() &&
              isDeepStrictEqual(direct.ports, request.ports) &&
              isDeepStrictEqual(direct.requestPolicy, request.requestPolicy),
          )
        ) {
          throw new ResourceStateConflictError(
            `A public ${owner} request cannot receive a direct credential.`,
          );
        }
      }
      extraNetwork.push(...allowedNetworkRequests);
      const bindingRef = `credential_source:${source.id}`;
      bindings.push({
        bindingRef,
        sourceRef: credentialSourceRef(source),
        consumer: { kind: "credential_source" },
        projection: { environment },
        injectionPolicy: admitInjectionPolicy(
          allowedNetworkRequests.map((request) => ({
            ...request,
            presentation: { header: "authorization" },
          })),
        ),
      });
    }
    const pluginRefusal = pluginNetworkRefusal(pluginNetwork, ceiling);
    if (pluginRefusal) {
      throw new ResourceStateConflictError(pluginRefusal);
    }
    const { grants, restrictions } = compileSandboxAdditions(snapshot, bindings);
    const network = [...transportRequests(grants), ...extraNetwork];
    if (!deploymentNetworkDisjointFromCredentials(uncredentialedNetwork, bindings)) {
      throw new ResourceStateConflictError(
        "Deployment network grants cannot overlap credential injection routes.",
      );
    }
    const allowedNetwork = dedupeMatches(
      repository ? [...network, ...repositoryNetwork, ...uncredentialedNetwork] : network,
    );
    const policy: DeploymentPolicy = {
      networkAccessPolicy: { allowed: allowedNetwork },
      bindings,
    };
    return {
      deployment: immutableCopy({
        ...policy,
        driver: delivery.owner.ref,
        proxyDriverId: delivery.proxy.id,
      }),
      publicNetworkRequests,
      restrictions,
    };
  }

  function requireCredentialPolicySupport(
    delivery: ReturnType<typeof prepareCredentialDelivery>,
    policy: DeploymentPolicy,
    revision?: Readonly<AgentRevision>,
  ) {
    const deploymentGrants = revision?.sandboxPolicy?.deploymentGrants;
    let supported = false;
    let refusal: string | undefined;
    try {
      supported =
        dependencies.supportsCredentialDeployment?.({
          sandbox: delivery.sandbox,
          proxy: delivery.proxy,
          policy,
          revision,
          ...(deploymentGrants?.length && { deploymentGrants }),
          explain: (reason) => {
            refusal ??= reason;
          },
        }) === true;
    } catch {
      // Qualification failure has the same fixed admission refusal as an unsupported pair.
    }
    if (supported) {
      return;
    }
    if (refusal) {
      throw new ResourceStateConflictError(refusal);
    }
    const consumers: string[] = [];
    if (policy.bindings.some(({ consumer }) => consumer.kind === "plugin")) {
      consumers.push("Plugin");
    }
    if (policy.bindings.some(({ consumer }) => consumer.kind === "credential_source")) {
      consumers.push("credential source");
    }
    throw new ResourceStateConflictError(
      consumers.length
        ? `The selected Sandbox and Credential Proxy cannot enforce the ${consumers.join(" or ")} policy.`
        : "The staged model credential and network policy cannot be enforced.",
    );
  }

  function checkLiveCredentialNetwork(
    sandbox: SandboxDriver,
    revision: Readonly<AgentRevision>,
    snapshot: SandboxPolicySnapshot,
    ceiling: readonly SandboxNetworkGrant[],
  ) {
    if (!pluginNetworkAuthorityRetained(revision, ceiling)) {
      throw new ResourceStateConflictError(
        "The running revision's network policy is outside the Installation ceiling.",
      );
    }
    try {
      const delivery = prepareCredentialDelivery(sandbox);
      const credentialDeployment = sandboxPolicyForLiveEdit(revision, snapshot);
      requireCredentialPolicySupport(delivery, credentialDeployment, {
        ...revision,
        sandboxPolicy: snapshot,
        credentialDeployment,
      });
    } catch (error) {
      if (!(error instanceof ResourceStateConflictError)) {
        throw error;
      }
      // Draft read permissions do not cover Sources detached since deployment.
      throw new ResourceStateConflictError(
        "The requested additions conflict with the running revision's credential policy.",
      );
    }
  }

  // A save targets the next deployment. The running revision keeps its own policy
  // even when the Agent draft has attached or removed a Source since activation.
  async function reviewCredentialNetwork(
    state: PlatformReadView,
    agent: Readonly<Agent>,
    snapshot: NetworkAdditions,
    resolveHarness: HarnessResolver | undefined,
  ): Promise<readonly CredentialNetworkRestriction[]> {
    const { sources, directBindings } = await dependencies.credentialAccess.networkPolicySources(
      state,
      agent,
    );
    const sandbox = dependencies.sandboxDriver();
    let model: PreparedModelCredentialDeployment | undefined;
    const binding = agent.harnessAuth;
    if (binding?.method === "credential_source") {
      const metadata = await state.configurations.findConfiguration(
        agent.namespaceId,
        agent.configurationId,
      );
      assertAgentConfiguration(metadata, agent.namespaceId, agent.configurationId);
      const { values } = await dependencies.configuration.savedConfigurationReader(metadata)();
      const configured = resolveConfiguredHarness(values);
      const { harnessId } = configured;
      const harness = resolveHarness?.(harnessId, agent.executionMode);
      const source = sources.find(({ id }) => id === binding.sourceId);
      if (harness?.id !== harnessId || !isNonEmptyString(harness.version) || source === undefined) {
        throw new ResourceStateConflictError("The model network policy is unavailable.");
      }
      const selected = { ...harness, mode: agent.executionMode };
      const auth = dependencies.harnessAuth.credentialSourceHarnessAuthSnapshot(source, selected);
      if (!startupModelSourceAuth(selected, auth)) {
        const deployment = await prepareHarnessDeployment(
          state,
          dependencies.selectedCompute(),
          selected,
          auth,
          configured,
          sandbox,
          source,
          agent,
        );
        model = deployment.stagedModel;
      }
    }
    if (!model && !directBindings.length) {
      return [];
    }
    // Qualify the selections without creating grants or resolving a token.
    const delivery = model ?? prepareCredentialDelivery(sandbox);
    const { deployment, restrictions } = buildCredentialPolicy(
      delivery,
      model,
      new Map(),
      new Map(),
      snapshot,
      [],
      undefined,
      directBindings,
    );
    requireCredentialPolicySupport(delivery, deployment);
    return restrictions;
  }

  function authorizeDeploymentConfiguration(
    principalId: string,
    agent: Pick<Agent, "configurationId" | "namespaceId">,
  ) {
    return dependencies.authority.authorize(principalId, "read", {
      kind: "configuration",
      id: agent.configurationId,
      namespaceId: agent.namespaceId,
    });
  }

  async function admitConfiguration(
    state: PlatformUnitOfWork,
    principalId: string,
    agent: Readonly<Agent>,
    prepared: PreparedDeploymentChannels | undefined,
    guarded: boolean,
  ) {
    await authorizeDeploymentConfiguration(principalId, agent);
    const metadata = await state.configurations.lockConfiguration(
      agent.namespaceId,
      agent.configurationId,
    );
    assertAgentConfiguration(metadata, agent.namespaceId, agent.configurationId);
    if (prepared !== undefined && metadata.generation !== prepared.configuration.generation) {
      throw new ResourceStateConflictError(
        !guarded
          ? "The Configuration changed after credential validation. Review the current Configuration before deploying."
          : "The expected Configuration generation is unavailable. Recover the original first-deployment receipt after an uncertain result, then review the current Configuration before deploying.",
      );
    }
    const configurationDriver = dependencies.configurationDriver();
    const configuration = exactConfiguration(
      await driverOperation(() =>
        configurationDriver.read({ id: metadata.id, namespaceId: agent.namespaceId }),
      ),
      metadata,
    );
    if (prepared !== undefined && !isDeepStrictEqual(configuration, prepared.configuration)) {
      throw new ResourceStateConflictError(
        !guarded
          ? "The Configuration changed after credential validation. Review the current Configuration before deploying."
          : "The Configuration changed after credential validation. Recover the original first-deployment receipt after an uncertain result, then review the current Configuration before deploying.",
      );
    }
    return { metadata, configuration, configurationDriver };
  }

  async function admitConfigurationSecrets(
    state: PlatformUnitOfWork,
    principalId: string,
    agent: Readonly<Agent>,
    compute: ComputeDriver,
    metadataBindings: Configuration["secretBindings"],
  ) {
    const secretBindings = storedSecretBindings(metadataBindings);
    const gatewayTokenServiceInstanceId = await dependencies.configuration.authorizeBindings(
      state,
      principalId,
      agent.namespaceId,
      secretBindings,
    );
    if (gatewayTokenServiceInstanceId !== undefined) {
      dependencies.requireGatewaySourceDelivery(gatewayTokenServiceInstanceId, compute);
    }
    const gatewaySources = new Map(
      Object.values(secretBindings).map(({ source }) => [source.id, source] as const),
    );
    for (const source of gatewaySources.values()) {
      await dependencies.authority.authorizeAgentPrincipal(principalId, agent, "operate", source);
    }
    return {
      secretBindings,
      gatewayTokenServiceInstanceId,
    };
  }

  async function ensureRuntimeCredentials(
    compute: ComputeDriver,
    principalId: string,
    namespace: Readonly<Namespace>,
    agent: Readonly<Agent>,
    priorRevisionCount: number,
    assertProvidersCurrent: () => void,
  ): Promise<void> {
    if (
      compute.getAgentRuntimeCredentialStatus === undefined ||
      compute.provisionAgentRuntimeCredentials === undefined
    ) {
      throw new DependencyUnavailableError(
        "The selected Compute Driver cannot manage required Agent runtime credentials.",
      );
    }
    const binding = { namespace, agent };
    assertProvidersCurrent();
    const status = runtimeCredentialStatus(
      await runtimeCredentialOperation(() => compute.getAgentRuntimeCredentialStatus!(binding)),
    );
    if (!status.transportConfigured) {
      if (priorRevisionCount > 0) {
        throw new ResourceStateConflictError(
          "Agent runtime credentials are missing after a historical revision. Ask an operator to restore them before deploying.",
        );
      }
      for (const action of ["read", "operate"] as const) {
        await dependencies.authority.authorize(principalId, action, {
          kind: "agent",
          id: agent.id,
          namespaceId: namespace.id,
        });
      }
      // The Driver creates only missing owned Secrets; a failed admission can reuse them.
      assertProvidersCurrent();
      const provisioned = runtimeCredentialStatus(
        await runtimeCredentialOperation(() =>
          compute.provisionAgentRuntimeCredentials!(binding, {}),
        ),
      );
      if (!provisioned.transportConfigured) {
        throw new DependencyUnavailableError(
          "The selected Compute Driver did not confirm Agent runtime credentials.",
        );
      }
    }
  }

  async function admitAgentDeployment(
    principalId: string,
    input: NormalizedDeploymentInput,
    resolveHarness: HarnessResolver,
    auditEvent?: (result: Readonly<AuthorizedAgentDeployment>) => AuditEvent,
  ): Promise<Readonly<AuthorizedAgentDeployment>>;
  async function admitAgentDeployment(
    principalId: string,
    input: NormalizedDeploymentInput,
    resolveHarness: HarnessResolver,
    auditEvent: ((result: Readonly<AuthorizedAgentDeployment>) => AuditEvent) | undefined,
    first: FirstDeploymentGuard,
  ): Promise<Readonly<AuthorizedAgentDeployment> | Readonly<FirstDeploymentReceipt>>;
  async function admitAgentDeployment(
    principalId: string,
    input: NormalizedDeploymentInput,
    resolveHarness: HarnessResolver,
    auditEvent?: (result: Readonly<AuthorizedAgentDeployment>) => AuditEvent,
    first?: FirstDeploymentGuard,
  ): Promise<Readonly<AuthorizedAgentDeployment> | Readonly<FirstDeploymentReceipt>> {
    if (!isNonEmptyString(input.agentId)) {
      throw new ScopeViolationError("The exact Agent identity is missing.");
    }
    const ordinaryPreparation =
      first === undefined
        ? await dependencies.channels.prepareOrdinaryDeploymentChannels(principalId, input)
        : undefined;
    const repository =
      first && "error" in first.preparation
        ? undefined
        : await prepareGitHubRepository(principalId, input);
    let preparedPlatform: AdmissionRequest["preparedPlatform"];
    if (!first || !("error" in first.preparation)) {
      try {
        preparedPlatform = await preparePlatform(principalId, input);
      } catch (error) {
        if (!first) {
          throw error;
        }
        // A concurrently committed first receipt still wins inside the Agent lock.
        first = { ...first, preparation: { error } };
      }
    }
    const request: AdmissionRequest = {
      preparedPlatform,
      principalId,
      input,
      resolveHarness,
      ordinaryPreparation,
      hosted: undefined,
      first,
      auditEvent,
      repository,
    };
    const prepared =
      ordinaryPreparation ??
      (first && "prepared" in first.preparation ? first.preparation.prepared : undefined);
    try {
      // Finish remote reads before taking the deployment locks.
      if (!first || prepared) {
        request.hosted = await dependencies.prepareHostedAccountRequests(principalId, input);
      }
      if (prepared) {
        await dependencies.channels.validatePreparedChannels(principalId, input, prepared);
      }
    } catch (error) {
      if (!first) {
        throw error;
      }
      // A concurrent matching first-deployment receipt wins over validation failure.
      request.first = { ...first, preparation: { error } };
    }
    return admitPreparedDeployment(request);
  }

  function deploymentGitHubAgent(principalId: string, input: NormalizedDeploymentInput) {
    return dependencies.transactions.read(async (state) => {
      const candidate = await state.agents.findAgent(input.namespaceId, input.agentId);
      if (
        !candidate?.repositoryAccess?.githubAppClientId ||
        !candidate.repositoryAccess.repositories.length
      ) {
        return undefined;
      }
      await dependencies.authority.authorize(principalId, "deploy", {
        kind: "agent",
        id: input.agentId,
        namespaceId: input.namespaceId,
      });
      await authorizeDeploymentConfiguration(principalId, candidate);
      assertAgentConfiguration(
        await state.configurations.findConfiguration(
          candidate.namespaceId,
          candidate.configurationId,
        ),
        candidate.namespaceId,
        candidate.configurationId,
      );
      await dependencies.sandboxPolicy.authorizeRepositoryDeployment(
        principalId,
        input.namespaceId,
        input.agentId,
      );
      if ((await exactNamespace(state, input.namespaceId)).status !== "ready") {
        throw new NamespaceNotReadyError();
      }
      if (candidate.status !== "active") {
        throw new AgentDeletingError();
      }
      await refuseActiveStagedReplacement(state, candidate);
      if (
        candidate.executionMode !== "dedicated" ||
        candidate.harnessAuth?.method !== "credential_source"
      ) {
        throw new ResourceStateConflictError(
          "GitHub App repository access requires a Dedicated Agent using a TokenService model credential.",
        );
      }
      const modelSourceId = candidate.harnessAuth.sourceId;
      await dependencies.authority.authorize(principalId, "operate", {
        kind: "credential_source",
        id: modelSourceId,
        namespaceId: input.namespaceId,
      });
      const model = await state.credentialSources.findCredentialSource(
        input.namespaceId,
        modelSourceId,
      );
      if (
        model === undefined ||
        model.type === "github-app-installation" ||
        model.state !== "ready"
      ) {
        throw new ResourceStateConflictError(
          "Select a ready TokenService model credential before deploying GitHub access.",
        );
      }
      // GitHub review and Source preparation can run before locked deployment admission.
      requireCredentialDelivery(
        dependencies.credentialPolicy,
        dependencies.sandboxDriver(),
        candidate,
        input.development,
      );
      dependencies.ownedTokenServiceDriver(model.tokenServiceInstanceId);
      return candidate;
    });
  }

  async function prepareGitHubRepository(principalId: string, input: NormalizedDeploymentInput) {
    const agent = await deploymentGitHubAgent(principalId, input);
    if (!agent?.repositoryAccess) {
      return undefined;
    }
    const access = agent.repositoryAccess;
    const live = dependencies.repositoryPolicy.usesLiveGitHubPolicy()
      ? await dependencies.repositoryPolicy.reviewRepositoryAccess(
          principalId,
          agent.namespaceId,
          access,
          async () => {
            const current = await deploymentGitHubAgent(principalId, input);
            if (!isDeepStrictEqual(current?.repositoryAccess, access)) {
              throw new ResourceStateConflictError(
                "Review the Agent's current GitHub access before deploying.",
              );
            }
          },
        )
      : undefined;
    const registration = dependencies.repositoryPolicy.prepareRepositorySource(agent, live);
    if (!registration) {
      return undefined;
    }
    const sourceId = await dependencies.prepareGitHubAppSource(principalId, agent.namespaceId, {
      credentialClientId: access.githubAppClientId!,
      scope: registration.scope,
      ...(live && { policyVersion: live.version }),
      matches: (source) => registration.resolveGrants(source) !== undefined,
    });
    return { access, resolveGrants: registration.resolveGrants, sourceId, live };
  }

  function platformInputs(ids: readonly string[]) {
    const selected = dependencies.platformDrivers(ids);
    const inputs: Omit<PlatformSnapshot, "digest" | "configMaps">[] = [];
    for (const driver of selected) {
      try {
        const rules = normalizeNetworkDestinationRules(driver.enableRouting());
        const destinations = rules.filter(
          (rule, index) => rules.findIndex((other) => isDeepStrictEqual(rule, other)) === index,
        );
        inputs.push({
          id: driver.id,
          registration: driver.registration,
          implementation: driver.implementation,
          manifest: { ...driver.manifest, destinations },
        });
      } catch {
        throw new ConfigurationHarnessError("Invalid Platform routing declaration.");
      }
    }
    return immutableCopy(inputs);
  }

  async function preparePlatform(principalId: string, input: NormalizedDeploymentInput) {
    if (!dependencies.platformDrivers().length) {
      return undefined;
    }
    const { namespaceId, agentId } = input;
    const inputs = await dependencies.transactions.read(async (state) => {
      const agent = await state.agents.findAgent(namespaceId, agentId);
      if (!agent?.platformDrivers?.length) {
        return undefined;
      }
      await dependencies.authority.authorize(principalId, "deploy", {
        kind: "agent",
        id: agentId,
        namespaceId,
      });
      await dependencies.authority.authorize(principalId, "read", {
        kind: "configuration",
        id: agent.configurationId,
        namespaceId,
      });
      return platformInputs(agent.platformDrivers);
    });
    if (!inputs) {
      return undefined;
    }
    const compute = dependencies.selectedCompute();
    if (!compute.admitPlatform || !compute.validatePlatform) {
      throw new ConfigurationHarnessError("Compute cannot enforce Platform contributions.");
    }
    try {
      const snapshots = immutableCopy(await compute.admitPlatform(namespaceId, inputs));
      if (
        !isDeepStrictEqual(
          snapshots.map(({ digest: _digest, configMaps: _maps, ...input }) => input),
          inputs,
        )
      ) {
        throw new Error("Platform inputs changed.");
      }
      return { inputs, snapshots, compute };
    } catch {
      throw new ConfigurationHarnessError("Platform inputs are unavailable or incompatible.");
    }
  }

  type AdmissionRequest = {
    preparedPlatform: Awaited<ReturnType<typeof preparePlatform>>;
    principalId: string;
    input: NormalizedDeploymentInput;
    resolveHarness: HarnessResolver;
    ordinaryPreparation: PreparedDeploymentChannels | undefined;
    repository: Awaited<ReturnType<typeof prepareGitHubRepository>>;
    hosted: Awaited<ReturnType<typeof dependencies.prepareHostedAccountRequests>>;
    first: FirstDeploymentGuard | undefined;
    auditEvent: ((result: Readonly<AuthorizedAgentDeployment>) => AuditEvent) | undefined;
  };

  async function selectAgentSettings(
    state: PlatformReadView,
    principalId: string,
    lockedAgent: Agent,
    configuration: Configuration,
    resolveHarness: HarnessResolver,
    input: Pick<NormalizedDeploymentInput, "development" | "harnessOverrides">,
    sandbox: SandboxDriver | undefined,
  ) {
    const configured = resolveConfiguredHarness(
      configuration.values,
      dependencies.modelPolicyAgent(lockedAgent.executionMode, resolveHarness),
    );
    const { harnessId: configuredHarnessId } = configured;
    const approvedHarness = resolveAgentHarness(
      resolveHarness,
      configuredHarnessId,
      lockedAgent.executionMode,
    );
    if (
      approvedHarness === undefined ||
      !isNonEmptyString(approvedHarness.id) ||
      !isNonEmptyString(approvedHarness.version)
    ) {
      throw new DependencyUnavailableError("The selected Harness runtime is not approved.");
    }
    if (approvedHarness.id !== configuredHarnessId) {
      throw new ScopeViolationError("The approved Harness does not match the native runtime.");
    }
    const requestedHarness = Object.freeze({
      ...approvedHarness,
      mode: lockedAgent.executionMode,
      overrides: input.harnessOverrides,
    });
    // Capability refusals precede Agent principal grants: a grant cannot make an unsupported
    // topology deployable, so the refusal the operator can act on must surface first. A
    // missing Sandbox Driver is a permanent 409 here; provisioning handoff reaches this only
    // after fenceAgentProvisioning applied the stored-work check, which stays a retryable 503.
    requireDedicatedNativeSupport(requestedHarness, sandbox, dependencies.nativeWorkers, {
      configuration: configuration.values,
    });
    requireCredentialDelivery(
      dependencies.credentialPolicy,
      sandbox,
      lockedAgent,
      input.development,
    );
    const driver =
      lockedAgent.plugins && Object.keys(lockedAgent.plugins).length
        ? dependencies.pluginDriver(requestedHarness.id, lockedAgent.plugins)
        : undefined;
    const releases =
      driver && lockedAgent.plugins
        ? await dependencies.plugins.selectedNamespacePluginReleases(
            state,
            lockedAgent.namespaceId,
            principalId,
            driver,
            lockedAgent.plugins,
          )
        : undefined;
    // Keep files in the release store. The revision pins only enabled component metadata.
    const importedReleases = Object.fromEntries(
      Object.entries(releases ?? {}).filter(([id]) => lockedAgent.plugins?.[id]?.enabled),
    );
    const pluginState =
      driver && lockedAgent.plugins
        ? immutableCopy({
            driver: pluginOwner(driver, lockedAgent),
            plugins: driver.revisionSelections?.(lockedAgent.plugins) ?? lockedAgent.plugins,
            ...(Object.keys(importedReleases).length && { importedReleases }),
          } satisfies PluginRevisionState)
        : undefined;
    const selectedPlugins = selectedPluginBindings(driver, pluginState?.plugins);
    return {
      configured,
      configuredHarnessId,
      approvedHarness,
      requestedHarness,
      driver,
      releases,
      pluginState,
      selectedPlugins,
    };
  }

  /** Resolve native settings once using the same Harness, Workspace and Plugin constraints. */
  async function resolveRuntimeConfiguration(
    state: PlatformReadView,
    agent: Agent,
    configuration: Configuration,
    configurationDriver: ConfigurationDriver,
    compute: ComputeDriver,
    sandbox: SandboxDriver | undefined,
    {
      configuredHarnessId,
      driver,
      pluginState,
      releases,
    }: Awaited<ReturnType<typeof selectAgentSettings>>,
    revisionHarness: AgentRevision["harness"],
    harnessAuth: HarnessAuthSnapshot,
    resolvedValues: OpenClawConfigurationDocument,
  ) {
    const runtimeConfiguration = agentRuntimeConfiguration(
      resolvedValues,
      revisionHarness,
      compute,
      sandbox,
      dependencies.loggingLevel,
    );
    const admittedConfiguration = runtimeConfiguration.values;
    // The model provider settings, then the Compute rules, as on Configuration save, so a
    // stored Configuration that predates a rule gets the message its next save would. A
    // baseUrl or api the runtime cannot use would otherwise fail later, as an unexplained
    // model probe failure (finding 1549). Native workspace setup refuses an invalid bootstrap
    // setting only after the deployment starts (finding 2699); the Gateway refuses a setting
    // the pinned OpenClaw retired and does not start (finding 2709), and fails every turn in
    // OpenClaw's sandbox (finding 2767). The upgrade preflight runs the same values-only rules.
    refuseUndeployableConfigurationValues(configuration.values);
    dependencies.validateComputeConfiguration(configuration.values);
    await configurationDriver.validate({ ...configuration, values: admittedConfiguration });
    if (resolveConfiguredHarnessId(admittedConfiguration) !== configuredHarnessId) {
      throw new ScopeViolationError("A Sandbox Driver cannot change the selected Harness runtime.");
    }
    validateAgentHarnessAuth(
      compute,
      revisionHarness,
      harnessAuth,
      admittedConfiguration,
      configuration.secretBindings,
    );
    // After the Compute's own channel rules, which name more specific fixes; this refuses
    // what a Compute that resolves no channels, such as SSH, would admit.
    dependencies.channels.assertEnabledChannelsInstalled(configuration.values);
    // Every preparation attempt would refuse such a gateway setting and the deployment would
    // fail as an unavailable dependency, so refuse it here with the 409 provisioning answers.
    // Any other refusal stays with preparation, which checks the same document again.
    try {
      compute.validateGatewaySettings?.(admittedConfiguration);
    } catch (error) {
      if (
        error instanceof ComputeGatewaySettingError ||
        error instanceof DependencyUnavailableError
      ) {
        throw error;
      }
    }
    // Agent save checks pending initial workspace files against its Configuration; an Agent
    // stored before that check, or whose Configuration changed since, is refused here with the
    // same message instead of failing in preparation. A completed setup is checked too: every
    // deployment delivers it as the workspace's restart guard, and preparation applies the
    // same rule, where a refusal was retried until the deployment failed (finding 2286).
    const workspaceSetup = await state.workspaceSetups.find(agent.namespaceId, agent.id);
    if (workspaceSetup !== undefined) {
      validateWorkspaceSetupTopology(compute, revisionHarness, admittedConfiguration, sandbox?.id);
    }
    // Configuration saves can change the native settings independently of their Agents.
    if (driver && pluginState) {
      if (!dependencies.enabledPluginDrivers().includes(driver)) {
        throw new ResourceStateConflictError("The plugin catalog changed. Refresh and retry.");
      }
      validatePluginSettings(
        driver,
        agent.plugins,
        agent.pluginApprovers,
        admittedConfiguration,
        "deployment",
        releases,
      );
    }
    return runtimeConfiguration;
  }

  async function resolveDeploymentPolicies({
    principalId,
    lockedAgent,
    stagedModel,
    admittedSources,
    revisionHarness,
    driver,
    pluginState,
    hosted,
    secretBindings,
    admittedConfiguration,
    policy,
    sandbox,
    stagedRepository,
    repositoryCredentials,
    policyAlreadyAuthorized,
  }: {
    principalId: string;
    lockedAgent: Agent;
    stagedModel: PreparedModelCredentialDeployment | undefined;
    admittedSources: Awaited<ReturnType<AgentCredentialAccess["admitCredentialSources"]>>;
    revisionHarness: AgentRevision["harness"];
    driver: PluginDriver | undefined;
    pluginState: PluginRevisionState | undefined;
    hosted: AdmissionRequest["hosted"];
    secretBindings: SecretBindings;
    admittedConfiguration: OpenClawConfigurationDocument;
    policy: SandboxPolicy | undefined;
    sandbox: SandboxDriver | undefined;
    stagedRepository: Parameters<typeof buildCredentialPolicy>[6];
    repositoryCredentials: AgentRevision["repositoryCredentials"];
    policyAlreadyAuthorized: boolean;
  }) {
    const delivery =
      stagedModel ??
      (admittedSources.descriptions.size > 0 || admittedSources.directBindings.length > 0
        ? prepareCredentialDelivery(sandbox)
        : undefined);
    const dedicatedCodex = revisionHarness.id === "codex" && revisionHarness.mode === "dedicated";
    const supportsHostedAccount = stagedModel?.preset.hostedAccountPresentation !== undefined;
    const hasHostedPlugin =
      driver?.hostedAccountRequests !== undefined &&
      Object.values(pluginState?.plugins ?? {}).some(({ enabled }) => enabled);
    // Recheck the inputs under lock before granting any of the discovered routes.
    let hostedAccountRequests: PreparedModelCredentialDeployment["hostedAccountRequests"];
    if (supportsHostedAccount && hasHostedPlugin) {
      if (
        hosted?.driver !== driver ||
        !isDeepStrictEqual(hosted.plugins, pluginState?.plugins) ||
        !isDeepStrictEqual(hosted.source, stagedModel?.source)
      ) {
        throw new ResourceStateConflictError(
          "The plugin selection or account changed. Retry deployment.",
        );
      }
      hostedAccountRequests = hosted.requests;
    }
    const reservedEnvironments = reservedDeploymentEnvironments(
      secretBindings,
      admittedConfiguration,
      stagedModel?.preset.projection.environment,
    );
    const policyScope = {
      ...(stagedRepository?.deploymentNetworkGrants?.length && {
        deploymentGrants: stagedRepository.deploymentNetworkGrants,
      }),
      repositoryCredentials: repositoryCredentials !== undefined,
      // Model routes use ANY_EXECUTABLE, so a hosted plugin qualifies and keeps the
      // Installation's credential-free artifact rules for each declared Codex executable.
      ...(dedicatedCodex &&
        (supportsHostedAccount || !hasHostedPlugin) && {
          pluginArtifactConsumer: hostedAccountRequests?.length ? ANY_EXECUTABLE : null,
        }),
    };
    const sandboxSnapshot = await dependencies.sandboxPolicy.admitDeploymentSnapshot(
      policy,
      principalId,
      lockedAgent,
      sandbox,
      policyScope,
      policyAlreadyAuthorized,
    );
    const compiledPolicy =
      delivery === undefined
        ? undefined
        : buildCredentialPolicy(
            delivery,
            stagedModel && hostedAccountRequests
              ? { ...stagedModel, hostedAccountRequests }
              : stagedModel,
            admittedSources.descriptions,
            admittedSources.templates,
            sandboxSnapshot ?? { additions: [] },
            await dependencies.sandboxNetworkPolicyCeiling(),
            stagedRepository,
            admittedSources.directBindings,
            reservedEnvironments,
            // A different Harness must identify its client. It cannot inherit
            // the executable in the package's native credential routes.
            delivery.sandbox.managedMcpBinaries?.[revisionHarness.id] ??
              (driver && driver.harnessId !== revisionHarness.id ? [] : undefined),
          );
    const credentialDeployment = compiledPolicy?.deployment;
    if (
      credentialDeployment &&
      !deploymentNetworkDisjointFromCredentials(
        admittedSources.publicEndpoints,
        credentialDeployment.bindings,
      )
    ) {
      throw new ResourceStateConflictError(
        "A public MCP server cannot share a host and port with a credential route.",
      );
    }
    if (driver && pluginState) {
      const stagedPluginIds = new Set(
        credentialDeployment?.bindings.flatMap(({ consumer }) =>
          consumer.kind === "plugin" ? [consumer.pluginId] : [],
        ),
      );
      dependencies.plugins.validatePluginPlacement(
        driver,
        pluginState.plugins,
        revisionHarness,
        stagedPluginIds,
      );
    }
    const plugins =
      pluginState && compiledPolicy
        ? { ...pluginState, publicNetworkRequests: compiledPolicy.publicNetworkRequests }
        : pluginState;
    return { delivery, policyScope, sandboxSnapshot, plugins, credentialDeployment };
  }

  /** Render a candidate for Driver qualification. Only admission can persist it or start work. */
  function buildCandidate(
    agent: Agent,
    configuration: Configuration,
    input: Pick<NormalizedDeploymentInput, "development">,
    sandbox: SandboxDriver | undefined,
    settings: Omit<
      AgentRevision,
      | "agentId"
      | "namespaceId"
      | "configurationId"
      | "configurationKind"
      | "configurationGeneration"
      | "development"
      | "gatewayManagedMode"
      | "servicePrincipalId"
    >,
  ): AgentRevision {
    return {
      ...settings,
      namespaceId: agent.namespaceId,
      agentId: agent.id,
      configurationId: configuration.id,
      configurationKind: configuration.kind,
      configurationGeneration: configuration.generation,
      development: input.development,
      gatewayManagedMode: agent.gatewayManagedMode,
      ...(agent.networkProxy && { networkProxy: agent.networkProxy }),
      ...(sandbox && { sandboxDriverId: sandbox.id }),
      ...(agent.pluginApprovers && { pluginApprovers: agent.pluginApprovers }),
      servicePrincipalId: agent.servicePrincipalId,
    };
  }

  /** Read the same saved inputs as admission, without grants, token reads or runtime preparation. */
  function reviewAgentConfiguration(
    principalId: string,
    agent: Agent,
    resolveHarness: HarnessResolver,
  ) {
    return dependencies.transactions.read(async (state) => {
      const metadata = await state.configurations.findConfiguration(
        agent.namespaceId,
        agent.configurationId,
      );
      assertAgentConfiguration(metadata, agent.namespaceId, agent.configurationId);
      const canRead = await dependencies.authority.canRead(principalId, {
        kind: "configuration",
        namespaceId: agent.namespaceId,
        id: metadata.id,
      });
      const configuration = await dependencies.configuration.savedConfigurationReader(metadata)();
      const policy = await state.sandboxPolicies.find(agent.namespaceId, agent.id);
      const compute = dependencies.selectedCompute();
      const sandbox = dependencies.sandboxDriver();
      const input = {
        development: false,
        harnessOverrides: compute.normalizeHarnessOverrides?.({}) ?? {},
      };
      const authored = authoredAgentConfiguration(
        agent,
        configuration,
        policy?.additions ?? [],
        input,
      );
      const unavailable = (
        reason = "OCC cannot resolve the saved settings with the selected Drivers and default deployment options.",
      ) => draftConfigurationReview(agent.id, authored, canRead, { reason });
      const auth = agent.harnessAuth;
      // These deployments need external preparation. A read must not acquire a repository
      // session, discover hosted accounts or ask a Platform Driver to prepare a workload.
      if (!auth) {
        return unavailable("Select Harness authentication before reviewing the draft.");
      }
      if (agent.repositoryAccess || agent.platformDrivers?.length) {
        return unavailable("Draft review does not prepare Repository or Platform Driver inputs.");
      }
      try {
        requireSandboxExecutionMode(sandbox, agent.executionMode);
        const selection = await selectAgentSettings(
          state,
          principalId,
          agent,
          configuration,
          resolveHarness,
          input,
          sandbox,
        );
        const { configured, requestedHarness, driver, releases, pluginState, selectedPlugins } =
          selection;
        let harnessAuth: HarnessAuthSnapshot;
        let modelSource: CredentialSource | undefined;
        if (auth.method === "credential_source") {
          modelSource = await state.credentialSources.findCredentialSource(
            agent.namespaceId,
            auth.sourceId,
          );
          if (!modelSource || modelSource.state !== "ready") {
            return unavailable();
          }
          harnessAuth = dependencies.harnessAuth.credentialSourceHarnessAuthSnapshot(
            modelSource,
            requestedHarness,
          );
        } else if (auth.method === "runtime") {
          harnessAuth = auth;
        } else {
          return unavailable();
        }
        const startupModel = startupModelSourceAuth(requestedHarness, harnessAuth);
        requireStartupModelDelivery(startupModel, modelSource, compute, metadata.secretBindings);
        const { revisionHarness, stagedModel, values } = await prepareHarnessDeployment(
          state,
          compute,
          requestedHarness,
          harnessAuth,
          configured,
          sandbox,
          startupModel ? undefined : modelSource,
          agent,
        );
        if (!startupModel) {
          dependencies.harnessAuth.requireCredentialSourceDrivers(harnessAuth, sandbox);
        }
        const admittedSources = await dependencies.credentialAccess.reviewCredentialSources(
          state,
          pluginState ? { ...agent, plugins: pluginState.plugins } : agent,
          sandbox,
          driver,
          revisionHarness,
          compute,
          selectedPlugins,
          releases,
          modelSource,
          stagedModel?.authority.kind === "template" ? stagedModel.authority.template : undefined,
        );
        const runtime = await resolveRuntimeConfiguration(
          state,
          agent,
          configuration,
          dependencies.configurationDriver(),
          compute,
          sandbox,
          selection,
          revisionHarness,
          harnessAuth,
          values,
        );
        if (agent.gatewayManagedMode && compute.supportsGatewayManagedMode !== true) {
          return unavailable(GATEWAY_MANAGED_MODE_UNSUPPORTED);
        }
        const { delivery, sandboxSnapshot, plugins, credentialDeployment } =
          await resolveDeploymentPolicies({
            principalId,
            lockedAgent: agent,
            stagedModel,
            admittedSources,
            revisionHarness,
            driver,
            pluginState,
            hosted: undefined,
            secretBindings: storedSecretBindings(metadata.secretBindings),
            admittedConfiguration: runtime.values,
            policy,
            sandbox,
            stagedRepository: undefined,
            repositoryCredentials: undefined,
            // Reading this view requires Agent read, not the permission to edit a SandboxPolicy.
            policyAlreadyAuthorized: true,
          });
        // The installed pair checks the complete rendered policy, including native size limits.
        // This candidate has no persisted identity. Review IDs exclude its transient coordinates.
        const latest = await state.revisions.pageRevisionSummaries(agent.namespaceId, agent.id, {
          limit: 1,
        });
        const settings = buildCandidate(agent, configuration, input, sandbox, {
          id: dependencies.nextIdentifier("agent_revision"),
          revision: (latest.revisions[0]?.revision ?? 0) + 1,
          createdAt: dependencies.timestamp(),
          backendId: dependencies.backendId(agent.backendId),
          harness: revisionHarness,
          harnessAuth,
          configuration: runtime.forRevision(agent.name),
          compute: { id: compute.id, implementation: compute.implementation },
          ...(admittedSources.snapshots.length && { credentialSources: admittedSources.snapshots }),
          ...(sandboxSnapshot && { sandboxPolicy: sandboxSnapshot }),
          ...(credentialDeployment && { credentialDeployment }),
          ...(plugins && { plugins }),
          ...(configuration.secretBindings && { secretBindings: configuration.secretBindings }),
        });
        if (delivery && credentialDeployment) {
          try {
            requireCredentialPolicySupport(delivery, credentialDeployment, settings);
          } catch (error) {
            if (error instanceof ResourceStateConflictError) {
              return unavailable(error.message);
            }
            throw error;
          }
        }
        return draftConfigurationReview(agent.id, authored, canRead, {
          sourceNames: admittedSources.sourceNames,
          settings,
        });
      } catch (error) {
        if (
          error instanceof ResourceStateConflictError ||
          error instanceof NativeWorkerSupportError ||
          error instanceof ConfigurationSizeError ||
          error instanceof PluginPolicyValidationError ||
          error instanceof ScopeViolationError ||
          error instanceof DependencyUnavailableError
        ) {
          return unavailable();
        }
        throw error;
      }
    });
  }

  function admitPreparedDeployment({
    principalId,
    input,
    resolveHarness,
    ordinaryPreparation,
    preparedPlatform,
    repository,
    hosted,
    first,
    auditEvent,
  }: AdmissionRequest) {
    namespaceIdentity(input.namespaceId);
    const admit = async (state: PlatformUnitOfWork) => {
      await dependencies.authority.holdAuthority(state);
      const target: ResourceRef = {
        kind: "agent",
        id: input.agentId,
        namespaceId: input.namespaceId,
      };
      await dependencies.authority.authorize(principalId, "deploy", target);
      await state.installations.holdSandboxNetworkPolicyCeiling("shared");
      const namespace = await lockNamespace(state, input.namespaceId);
      if (repository?.live) {
        await dependencies.repositoryPolicy.lockLiveReview(
          state,
          namespace.id,
          repository.access,
          repository.live,
        );
      }
      // AccessBinding deletes hold this lock: authorize again so a revocation that committed
      // while this deploy waited stops it before it writes Agent grants.
      let authorization = await dependencies.authority.authorize(principalId, "deploy", target);
      const agent = await state.agents.findAgent(namespace.id, input.agentId);
      if (!agent) {
        throw new ScopeViolationError(
          "The Agent does not belong to the exact Installation and Namespace.",
        );
      }
      if (first === undefined) {
        await dependencies.provisioningWorker.guardAgentProvisioning(
          state,
          namespace.id,
          agent.id,
          true,
        );
      }
      const lockedAgent = await state.agents.lockAgent(namespace.id, agent.id);
      if (!lockedAgent) {
        throw new ScopeViolationError("The Agent does not belong to the exact Namespace.");
      }
      let prepared = ordinaryPreparation;
      if (prepared !== undefined) {
        dependencies.channels.assertPreparedDeploymentDrivers(prepared);
        if (lockedAgent.configurationId !== prepared.configuration.id) {
          throw new ResourceStateConflictError(
            "The Agent Configuration changed after credential validation. Review the current binding before deploying.",
          );
        }
      }
      if (first !== undefined) {
        authorization = await authorizeFirstDeploymentReceipt(
          dependencies.authority,
          principalId,
          input,
          first.intent,
        );
        const receipt = await state.revisions.findFirstDeploymentReceipt(
          namespace.id,
          lockedAgent.id,
          first.digest,
        );
        if (receipt !== undefined) {
          return receipt;
        }
        if (lockedAgent.status !== "active") {
          throw new AgentDeletingError();
        }
        if ("error" in first.preparation) {
          throw first.preparation.error;
        }
        prepared = first.preparation.prepared;
        dependencies.channels.assertPreparedDeploymentDrivers(prepared);
        if (lockedAgent.configurationId !== first.intent.expectedConfigurationId) {
          throw new ResourceStateConflictError(
            "The Agent uses a different Configuration. Recover the original first-deployment receipt after an uncertain result, then review the current binding before deploying.",
          );
        }
        if (
          (await state.revisions.listRevisionMetadata(namespace.id, lockedAgent.id)).length !== 0
        ) {
          throw new ResourceStateConflictError(
            "The Agent already has revision history. Recover the original first-deployment receipt after an uncertain result; use ordinary deploy only for an intentional later revision.",
          );
        }
        requireExpectedPlatformDrivers(first.intent, lockedAgent.platformDrivers);
        if (lockedAgent.desiredRuntimeState !== "stopped") {
          throw new ResourceStateConflictError(
            "The Agent is not stopped. Recover the original first-deployment receipt after an uncertain result and inspect deployment status before proceeding.",
          );
        }
        if (
          prepared.configuration.id !== first.intent.expectedConfigurationId ||
          prepared.configuration.generation !== first.intent.expectedGeneration
        ) {
          throw new ResourceStateConflictError(
            "The expected Configuration generation is unavailable. Recover the original first-deployment receipt after an uncertain result, then review the current Configuration before deploying.",
          );
        }
      }
      await refuseActiveStagedReplacement(state, lockedAgent);
      if (repository) {
        await dependencies.sandboxPolicy.authorizeRepositoryDeployment(
          principalId,
          namespace.id,
          lockedAgent.id,
        );
      }
      const policy = await state.sandboxPolicies.find(namespace.id, lockedAgent.id);
      const desiredRepository =
        lockedAgent.repositoryAccess?.githubAppClientId &&
        lockedAgent.repositoryAccess.repositories.length !== 0
          ? lockedAgent.repositoryAccess
          : undefined;
      if (!isDeepStrictEqual(repository?.access, desiredRepository)) {
        throw new ResourceStateConflictError(
          "The saved GitHub App or repository access changed. Review the Agent before deploying.",
        );
      }
      if (namespace.status !== "ready") {
        throw new NamespaceNotReadyError();
      }
      if (typeof resolveHarness !== "function") {
        throw new DependencyUnavailableError("The selected Harness descriptor is unavailable.");
      }

      let compute: ComputeDriver;
      try {
        compute = dependencies.selectedCompute();
      } catch {
        throw new DependencyUnavailableError("The selected compute Driver is unavailable.");
      }
      const sandbox = dependencies.sandboxDriver();

      if (!isNonEmptyString(lockedAgent.servicePrincipalId)) {
        throw new ScopeViolationError(
          "The Agent or its service principal does not belong to the exact Namespace.",
        );
      }
      if (lockedAgent.status !== "active") {
        throw new AgentDeletingError();
      }
      const backendId = dependencies.backendId(lockedAgent.backendId);
      if (!validExecutionMode(lockedAgent.executionMode)) {
        throw new ScopeViolationError("The persisted Agent Harness execution mode is invalid.");
      }
      requireSandboxExecutionMode(sandbox, lockedAgent.executionMode);
      const { metadata, configuration, configurationDriver } = await admitConfiguration(
        state,
        principalId,
        lockedAgent,
        prepared,
        first !== undefined,
      );
      if (first !== undefined) {
        await dependencies.provisioningWorker.guardAgentProvisioning(
          state,
          namespace.id,
          agent.id,
          true,
        );
      }
      const selection = await selectAgentSettings(
        state,
        principalId,
        lockedAgent,
        configuration,
        resolveHarness,
        input,
        sandbox,
      );
      const {
        configured,
        approvedHarness,
        requestedHarness,
        driver,
        releases,
        pluginState,
        selectedPlugins,
      } = selection;
      const credentialAgent =
        repository === undefined ||
        lockedAgent.credentialSources?.some(({ sourceId }) => sourceId === repository.sourceId)
          ? lockedAgent
          : {
              ...lockedAgent,
              credentialSources: [
                ...(lockedAgent.credentialSources ?? []),
                { sourceId: repository.sourceId },
              ],
            };
      await dependencies.credentialAccess.grantDeployedAgentSources(
        state,
        principalId,
        credentialAgent,
        storedSecretBindings(metadata.secretBindings),
        selectedPlugins,
      );
      const { harnessAuth, source: modelSource } = await dependencies.harnessAuth.admitHarnessAuth(
        state,
        principalId,
        lockedAgent,
        requestedHarness,
      );
      const startupModel = startupModelSourceAuth(requestedHarness, harnessAuth);
      if (
        lockedAgent.activeRevisionId !== undefined &&
        modelSource !== undefined &&
        startupModel === undefined
      ) {
        throw managedCredentialReplacementConflict(
          lockedAgent.desiredRuntimeState,
          "Stop the current version before the new version can use managed credentials.",
        );
      }
      requireStartupModelDelivery(startupModel, modelSource, compute, metadata.secretBindings);
      const stagedSource = startupModel ? undefined : modelSource;
      const {
        revisionHarness,
        stagedModel,
        values: resolvedValues,
      } = await prepareHarnessDeployment(
        state,
        compute,
        requestedHarness,
        harnessAuth,
        configured,
        sandbox,
        stagedSource,
        lockedAgent,
      );
      if (!startupModel) {
        dependencies.harnessAuth.requireCredentialSourceDrivers(harnessAuth, sandbox);
      }
      const admittedSources = await dependencies.credentialAccess.admitCredentialSources(
        state,
        principalId,
        pluginState ? { ...credentialAgent, plugins: pluginState.plugins } : credentialAgent,
        sandbox,
        driver,
        revisionHarness,
        compute,
        selectedPlugins,
        releases,
        modelSource,
        stagedModel?.authority.kind === "template" ? stagedModel.authority.template : undefined,
      );
      const credentialSources = admittedSources.snapshots;
      const { secretBindings, gatewayTokenServiceInstanceId } = await admitConfigurationSecrets(
        state,
        principalId,
        lockedAgent,
        compute,
        metadata.secretBindings,
      );
      const runtimeConfiguration = await resolveRuntimeConfiguration(
        state,
        lockedAgent,
        configuration,
        configurationDriver,
        compute,
        sandbox,
        selection,
        revisionHarness,
        harnessAuth,
        resolvedValues,
      );
      const admittedConfiguration = runtimeConfiguration.values;
      // Stop and retirement require readable runtime revisions. Retired snapshots
      // still occupy their original revision numbers and count as prior deployments.
      await state.revisions.listRevisions(namespace.id, lockedAgent.id);
      const previous = await state.revisions.listRevisionMetadata(namespace.id, lockedAgent.id);
      const createdAt = dependencies.timestamp();
      const stagedCredential =
        stagedModel !== undefined ||
        admittedSources.descriptions.size > 0 ||
        admittedSources.directBindings.length > 0;
      const repositorySources = credentialSources.filter(
        ({ sourceType }) => sourceType === "github-app-installation",
      );
      let repositorySelection: StagedRepositorySelection | undefined;
      if (repository) {
        const source = await state.credentialSources.lockCredentialSource(
          namespace.id,
          repository.sourceId,
        );
        if (
          repositorySources.length !== 1 ||
          repositorySources[0]?.sourceId !== repository.sourceId ||
          !stagedModel ||
          source === undefined ||
          source.type !== "github-app-installation" ||
          source.state !== "ready" ||
          source.tokenServiceInstanceId !== stagedModel.source.tokenServiceInstanceId
        ) {
          throw new ResourceStateConflictError(
            "GitHub repository access requires a ready Source owned by the Agent's TokenService.",
          );
        }
        const grants = repository.resolveGrants(source);
        if (!grants?.length) {
          throw new ResourceStateConflictError(
            "The approved GitHub installation does not cover the saved repository access. Review the selected App and repositories.",
          );
        }
        repositorySelection = { source, grants };
      } else if (repositorySources.length > 0) {
        throw new ResourceStateConflictError(
          "Configure GitHub access on the Agent to deploy with a GitHub App Source.",
        );
      }
      const admitRepository = () =>
        dependencies.repositoryPolicy.admitRepositoryCredentials(
          lockedAgent,
          compute,
          { ...approvedHarness, mode: lockedAgent.executionMode },
          sandbox?.id,
          Date.parse(createdAt),
          repositorySelection,
          repository?.live,
        );
      const admittedRepository = admitRepository();
      const resolvedRepositoryCredentials = admittedRepository?.credentials;
      if (resolvedRepositoryCredentials !== undefined && repositorySelection === undefined) {
        validateRepositoryBrokerNetworkProxy(revisionHarness, admittedConfiguration, sandbox);
      }
      const repositoryCredentials =
        await dependencies.repositoryPolicy.applyRepositoryStandingApproval(
          state,
          namespace.id,
          lockedAgent.id,
          resolvedRepositoryCredentials,
        );
      let stagedRepository: Parameters<typeof buildCredentialPolicy>[6];
      if (repositorySelection) {
        if (
          !admittedRepository?.stagedAdmission ||
          repositoryCredentials?.authorization !== "credential_source"
        ) {
          throw new ResourceStateConflictError(
            "The selected Repository Source and repository grants cannot be admitted.",
          );
        }
        stagedRepository = {
          source: repositorySelection.source,
          ...admittedRepository.stagedAdmission,
        };
      }
      // PostgreSQL restamps createdAt on its own clock; the response carries the stored value.
      // Independent Repository broker sessions use this controller's clock.
      const revisionId = dependencies.nextIdentifier("agent_revision");
      if (stagedCredential && policy !== undefined && policy.additions.length > 0) {
        await dependencies.authority.authorize(principalId, "read", {
          kind: "sandbox_policy",
          id: policy.id,
          namespaceId: namespace.id,
        });
      }
      if (
        stagedCredential &&
        repositoryCredentials !== undefined &&
        stagedRepository === undefined
      ) {
        throw new ResourceStateConflictError(
          "Staged credential delivery cannot share an execution with other credential delivery.",
        );
      }
      const { delivery, policyScope, sandboxSnapshot, plugins, credentialDeployment } =
        await resolveDeploymentPolicies({
          principalId,
          lockedAgent,
          stagedModel,
          admittedSources,
          revisionHarness,
          driver,
          pluginState,
          hosted,
          secretBindings,
          admittedConfiguration,
          policy,
          sandbox,
          stagedRepository,
          repositoryCredentials,
          policyAlreadyAuthorized: stagedCredential,
        });
      if (
        credentialDeployment === undefined &&
        repositoryCredentials?.authorization === "credential_source"
      ) {
        throw new ResourceStateConflictError(
          "Repository Source access requires staged credential delivery.",
        );
      }
      if (stagedRepository === undefined && admittedRepository?.requiresNetworkPolicy) {
        throw new ResourceStateConflictError(
          "Repository restrictions require a native repository network policy.",
        );
      }
      const admission = {
        ...(credentialDeployment === undefined ? {} : { credentialDeployment }),
        harness: revisionHarness,
        harnessAuth,
        credentialSources,
        ...(repositoryCredentials === undefined ? {} : { repositoryCredentials }),
      };
      assertExecutionAdmission(admission);
      try {
        if (compute.validateExecutionAdmission === undefined) {
          assertExecutionReleaseAllowed(admission);
        } else {
          compute.validateExecutionAdmission(admission, delivery?.owner);
        }
      } catch {
        throw new DependencyUnavailableError(
          "The selected Compute cannot admit this execution mode with the required credential delivery safeguards.",
        );
      }
      const { sandboxPolicy, ownerUnchanged } = admitDeploymentRepositoryPolicy(
        sandboxSnapshot,
        admittedRepository?.stagedPolicy,
        sandbox,
        policyScope,
      );
      const gatewayProxyAdmission = await admitNetworkProxy(
        compute,
        lockedAgent.networkProxy,
        lockedAgent.executionMode,
        configuration.values,
      );
      const proxySource = await dependencies.authorizeNetworkProxySource(
        principalId,
        namespace.id,
        lockedAgent.networkProxy,
        (id) => state.credentialSources.lockCredentialSource(namespace.id, id),
      );
      if (proxySource) {
        await dependencies.authority.authorizeAgentPrincipal(
          principalId,
          lockedAgent,
          "operate",
          proxySource.sourceRef,
        );
      }
      const revisionDraft = buildCandidate(lockedAgent, configuration, input, sandbox, {
        id: revisionId,
        revision: previous.length + 1,
        createdAt,
        backendId,
        configuration: runtimeConfiguration.forRevision(lockedAgent.name),
        harness: revisionHarness,
        harnessAuth,
        compute: {
          id: compute.id,
          implementation: compute.implementation,
          ...(gatewayProxyAdmission === undefined
            ? {}
            : { networkProxyAdmission: gatewayProxyAdmission }),
        },
        ...(credentialDeployment && { credentialDeployment }),
        ...(sandboxPolicy && { sandboxPolicy }),
        ...(plugins && { plugins }),
        ...(credentialSources.length && { credentialSources }),
        ...(Object.keys(secretBindings).length && { secretBindings }),
        ...(proxySource && {
          networkProxyTokenServiceInstanceId: proxySource.tokenServiceInstanceId,
        }),
        ...(gatewayTokenServiceInstanceId === undefined ? {} : { gatewayTokenServiceInstanceId }),
        ...(repositoryCredentials && { repositoryCredentials }),
      });
      const authoredConfiguration = authoredAgentConfiguration(
        lockedAgent,
        configuration,
        policy?.additions ?? [],
        input,
      );
      if (input.expectedReviewId !== undefined) {
        await dependencies.authority.authorize(principalId, "read", target);
        if (
          input.expectedReviewId !==
          configurationReviewId(revisionDraft, authoredConfiguration, admittedSources.sourceNames)
        ) {
          throw new ResourceStateConflictError(
            "The reviewed Agent configuration changed. Review it again before deploying.",
          );
        }
      }
      if (delivery && credentialDeployment) {
        requireCredentialPolicySupport(delivery, credentialDeployment, revisionDraft);
      }
      if (
        revisionDraft.gatewayManagedMode === true &&
        compute.supportsGatewayManagedMode !== true
      ) {
        throw new ConfigurationHarnessError(GATEWAY_MANAGED_MODE_UNSUPPORTED);
      }
      const assertRepositoryPolicyCurrent = () => {
        if (stagedRepository) {
          const current = admitRepository();
          if (
            !isDeepStrictEqual(current?.credentials, admittedRepository?.credentials) ||
            !isDeepStrictEqual(current?.stagedAdmission, admittedRepository?.stagedAdmission) ||
            ownerUnchanged?.() === false
          ) {
            throw new ResourceStateConflictError(
              "The selected Repository Source or registry changed during deployment.",
            );
          }
        }
      };
      if (compute.requiresAgentRuntimeCredentials === true) {
        await ensureRuntimeCredentials(
          compute,
          principalId,
          namespace,
          lockedAgent,
          previous.length,
          assertRepositoryPolicyCurrent,
        );
      }

      const inputs = platformInputs(lockedAgent.platformDrivers ?? []);
      if (
        !isDeepStrictEqual(inputs, preparedPlatform?.inputs ?? []) ||
        (preparedPlatform && preparedPlatform.compute !== compute)
      ) {
        throw new ResourceStateConflictError("Platform inputs changed during admission.");
      }
      const platform = preparedPlatform?.snapshots;
      if (platform) {
        if (!compute.validatePlatform) {
          throw new ConfigurationHarnessError("Compute cannot enforce Platform contributions.");
        }
        try {
          compute.validatePlatform({ ...revisionDraft, platform });
        } catch {
          throw new ConfigurationHarnessError(
            "Platform policy, inputs or Gateway are incompatible.",
          );
        }
      }
      const candidate = prepareComputeRevision(compute, {
        ...revisionDraft,
        ...(platform && { platform }),
      });
      if (delivery !== undefined) {
        // Namespace locks alone cannot serialize owners admitted by overlapping API processes.
        await state.installations.holdCredentialProxyAdmission();
        if (await state.revisions.hasConflictingCredentialProxyRevision(delivery.owner.ref)) {
          throw new ResourceStateConflictError(CREDENTIAL_PROXY_SELECTION_CONFLICT_MESSAGE);
        }
      }
      await admittedSources.assertTemplatesCurrent();
      const startupOwner =
        gatewayTokenServiceInstanceId ??
        (startupModel ? modelSource?.tokenServiceInstanceId : undefined);
      if (startupOwner !== undefined) {
        dependencies.requireGatewaySourceDelivery(startupOwner, compute);
      }
      // Database locks do not freeze process-local selections across awaited Driver calls.
      if (prepared !== undefined) {
        dependencies.channels.assertPreparedDeploymentDrivers(prepared);
      }
      if (delivery !== undefined) {
        for (const source of credentialSources) {
          dependencies.ownedTokenServiceDriver(source.tokenServiceInstanceId);
        }
        let owner: InstalledDriver | undefined;
        try {
          owner = dependencies.selectedCredentialDeliveryOwner();
        } catch {
          // Process-local selections can change while awaited Driver work is in progress.
        }
        if (
          owner === undefined ||
          owner !== delivery.owner ||
          dependencies.sandboxDriver() !== delivery.sandbox ||
          owner.require("credential_proxy") !== delivery.proxy
        ) {
          throw new DependencyUnavailableError(
            "The staged credential enforcing Drivers changed during admission.",
          );
        }
      }
      assertRepositoryPolicyCurrent();
      const revision = await state.revisions.createRevision(
        candidate,
        first?.digest,
        admittedSources.activePluginBindings,
        driver?.revisionSelections?.bind(driver),
        { authoredConfiguration, sourceNames: admittedSources.sourceNames },
      );
      if (
        lockedAgent.activeRevisionId &&
        (lockedAgent.desiredRuntimeState === "stopped" ||
          compute.requiresStoppedPredecessors?.(revision) === true)
      ) {
        const replacement = await state.agents.findPredecessorReplacement(
          namespace.id,
          lockedAgent.id,
        );
        const predecessor = previous.find(({ id }) => id === lockedAgent.activeRevisionId);
        // Legacy replacement attempts may already have stopped the active pointer.
        // Only the first replacement, or a recorded boundary, proves it may still serve.
        const knownBoundary = replacement?.predecessorRevisionId === lockedAgent.activeRevisionId;
        const firstReplacement =
          predecessor !== undefined &&
          !previous.some(({ revision: number }) => number > predecessor.revision);
        if (lockedAgent.desiredRuntimeState === "stopped" || knownBoundary || firstReplacement) {
          await state.agents.recordPredecessorReplacement(namespace.id, lockedAgent.id, {
            predecessorRevisionId: lockedAgent.activeRevisionId,
            candidateRevisionId: revision.id,
            phase: lockedAgent.desiredRuntimeState === "stopped" ? "stopping" : "pre-stop",
          });
        }
      }
      const running = await state.agents.transitionAgentDesiredRuntimeState(
        namespace.id,
        lockedAgent.id,
        lockedAgent.desiredRuntimeState,
        "running",
      );
      if (running === undefined) {
        throw new ResourceStateConflictError("The Agent lifecycle changed during deployment.");
      }
      await dependencies.workRecorder.record(state, {
        kind: "agent_revision",
        action: "reconcile",
        namespaceId: namespace.id,
        resourceId: revision.id,
        actorId: principalId,
      });
      const result = Object.freeze({ revision, authorization });
      if (auditEvent) {
        await state.audit.append(auditEvent(result));
      }
      return result;
    };
    // Authorization after a lock wait must see IAM changes committed by the lock holder.
    return dependencies.transactions.transact(admit, { readCommitted: true });
  }

  async function refuseActiveStagedReplacement(
    state: Pick<PlatformReadView, "revisions">,
    agent: Readonly<Agent>,
  ) {
    if (agent.activeRevisionId === undefined) {
      return;
    }
    const active = await state.revisions.findRevision(
      agent.namespaceId,
      agent.id,
      agent.activeRevisionId,
    );
    if (active?.credentialDeployment !== undefined) {
      throw managedCredentialReplacementConflict(
        agent.desiredRuntimeState,
        "Stop the current version to remove its access to managed credentials.",
      );
    }
  }

  return {
    admitAgentDeployment,
    validateProvisioningModel,
    reviewAgentConfiguration,
    reviewCredentialNetwork,
    checkLiveCredentialNetwork,
  };
}
