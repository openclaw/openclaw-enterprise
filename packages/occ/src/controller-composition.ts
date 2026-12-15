import { driverOperation } from "./driver-operation.ts";
import {
  parseRepositoryNetworkPolicyCeiling,
  type RepositoryNetworkPolicyCeiling,
} from "@openclaw-enterprise/contracts";
import {
  reconcileNamespaceLifecycle,
  type NamespaceLifecycleBinding,
  type NamespaceLifecycleEvidence,
  type NamespaceLifecycleOptions,
} from "./namespace-lifecycle.ts";
import { createNamespaceOperations, type NamespaceOperations } from "./namespace-operations.ts";
import {
  createConnectionAdministration,
  type OAuthIssuerOperations,
} from "./connection-administration.ts";
import { createCredentialClientAdministration } from "./credential-client-administration.ts";
import { CONNECTION_OPERATION_TIMEOUT_MS, createOAuthConsent } from "./oauth-consent.ts";
import { NativeIAMDriver } from "@openclaw-enterprise/iam";
import {
  createIAMPolicyOperations,
  type IAMPolicyOperations,
  type InstallationIAMConfiguration,
} from "./iam-policy-operations.ts";
import {
  createRepositoryPolicyOperations,
  type InstallationRepositoryAdmission,
  type StagedRepositoryCredentialAdmission,
  type SupportsStagedRepositoryRecipient,
  validateRepositoryBrokerNetworkProxy,
} from "./repository-policy.ts";
import {
  createCredentialSourceOperations,
  type CredentialSourceOperations,
} from "./credential-source-operations.ts";
import { AgentRuntimeCredentials } from "./agent-runtime-credentials.ts";
import { createPresetOperations, type BundledPresetVersion } from "./preset-operations.ts";
import {
  DriverConfigurationRegistry,
  type DriverConfigurationRegistration,
} from "./configuration-registry.ts";
import type { SandboxNetworkGrant } from "@openclaw-enterprise/contracts";
import { validateSandboxNetworkGrants } from "@openclaw-enterprise/contracts";
import { createSandboxPolicyOperations } from "./sandbox-policy.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { createAgentAuditReader } from "./agent-audit-reader.ts";
import {
  createControllerWorkRecorder,
  type ControllerWorkRecorder,
} from "./controller-work-recorder.ts";
import {
  createControllerResourceValues,
  type ControllerResourceValues,
} from "./controller-resource-values.ts";
import { AgentRuntimeObservations } from "./agent-runtime-observations.ts";
import { createPluginDiscovery } from "./plugin-discovery.ts";
import { createModelProviderOperations } from "./model-provider-operations.ts";
import { createPluginReleases } from "./plugin-releases.ts";
import { deviceAuthorizationCipher } from "./device-authorization.ts";
import { createDeviceAuthorizationFlow } from "./device-authorization-flow.ts";
import type {
  Agent,
  AgentRevision,
  ComputeDriver,
  ConfigurationValidationOptions,
  CredentialProxyDriver,
  CredentialSourceReference,
  Installation,
  InstallationCapabilities,
  InstallationDeploymentInventory,
  Namespace,
  NamespaceDeleteResult,
  NamespaceEnsureResult,
  LoggingLevel,
  OpenClawConfigurationDocument,
  PresetDraftDefinition,
  BackendDefinition,
  ResourceKind,
  SecretBindings,
  TokenServiceDriver,
} from "@openclaw-enterprise/contracts";
import { isName, NAME_RULE, normalizeLoggingLevel } from "@openclaw-enterprise/contracts";
import { immutableCopy, isNonEmptyString } from "@openclaw-enterprise/utils";
import { createAgentQueries, type ActiveAgentRevisionSelection } from "./agent-queries.ts";
import { createDeploymentChannelChecks } from "./deployment-channels.ts";
import { createAgentDeploymentOperations } from "./agent-deployment-requests.ts";
import type {
  AgentModelGrant,
  ModelCredentialPreset,
  ModelCredentialPresetInput,
  SupportsCredentialDeployment,
} from "./agent-deployment-admission.ts";
import type { DeployAgentInput } from "./deployment-authorization.ts";
import { createNetworkProxySourceAuthorization } from "./agent-network-proxy.ts";
import { createAgentDraftOperations } from "./agent-drafts.ts";
import { createAgentPluginValidation } from "./agent-plugin-validation.ts";
import { DriverRegistry } from "./driver-registry.ts";
import { readDeploymentInventory } from "./deployment-inventory.ts";
import { SetupDiscovery } from "./setup-discovery.ts";
import { createInstallationCapabilityQueries } from "./installation-capabilities.ts";
import {
  DependencyUnavailableError,
  ConfigurationHarnessError,
  configurationSettingMessage,
  ResourceStateConflictError,
  ScopeViolationError,
} from "./errors.ts";
import { createAgentCredentialWithdrawal } from "./agent-credential-withdrawal.ts";
import { createAgentCredentialRetry } from "./agent-credential-retry.ts";
import { createAgentTermination } from "./agent-termination.ts";
import { enabledChannelEntries, requireChannelSecretBindings } from "./channel-secret-bindings.ts";
import {
  createModelPolicyAgent,
  createSavedAgentTopologyValidator,
  type HarnessResolver,
} from "./agent-harness-topology.ts";
import { createHarnessAuthOperations } from "./harness-auth.ts";
import {
  nativeWorkerSupportSource,
  type NativeWorkerSupport,
  type NativeWorkerSupportSource,
} from "./native-worker-support.ts";
import {
  backendDefinitionMap,
  resolveAgentBackendId,
  validateBackendDefinitions,
  validateSelectedBackendDrivers,
} from "./backends.ts";
import {
  createManagedCredentialSources,
  type ManagedCredentialSources,
} from "./managed-credential-sources.ts";
import type { AgentAuditState } from "./ports/agent-audit.ts";
import {
  createControllerAuthority,
  type ControllerAuthority,
  type ControllerAuthorizationOverride,
} from "./controller-authority.ts";
import {
  createControllerTransactions,
  type ControllerTransactions,
} from "./controller-transactions.ts";
import {
  createAgentCredentialAccess,
  type AgentCredentialAccess,
} from "./agent-credential-access.ts";
import { InMemoryPlatformState } from "./state/platform-state.ts";
import type { PlatformOperation } from "./ports/platform-operations.ts";
import type { PlatformStateStore } from "./ports/platform-state-store.ts";
import type { PlatformUnitOfWork } from "./ports/platform-unit-of-work.ts";
import type { CredentialDeliveryPolicy } from "./agent-credential-delivery.ts";
import { createProvisioningRequests } from "./agent-provisioning-requests.ts";
import { createProvisioningWorker } from "./agent-provisioning-worker.ts";
import { createConfigurationOperations } from "./configuration-operations.ts";
import { createServiceAccountOperations } from "./service-account-operations.ts";

export interface ControllerOptions extends CredentialDeliveryPolicy {
  readonly oauthIssuer?: OAuthIssuerOperations;
  /** Key material for sealed authentication-state payloads (device-login challenge and handle). */
  readonly authenticationStateEncryptionSecret?: string;
  readonly namespaceLifecycleBindings?: readonly NamespaceLifecycleBinding[] | undefined;
  /** Code-only binding for Source-scoped cleanup owned by the selected delivery Proxy. */
  readonly credentialSourceDelivery?:
    | ((
        proxy: CredentialProxyDriver,
        namespace: Readonly<Namespace>,
        source: CredentialSourceReference,
        signal: AbortSignal,
      ) => Promise<void>)
    | undefined;
  /** Checks whether OCC can read a Source for direct delivery with the selected Compute. */
  readonly gatewayStartupSourceDelivery?: (
    compute: ComputeDriver,
    owner: TokenServiceDriver,
  ) => boolean;
  readonly modelCredentialSourcePresets?: InstallationCapabilities["modelCredentialSourcePresets"];
  readonly agentModelGrant?: AgentModelGrant;
  readonly modelCredentialPreset?: (
    input: ModelCredentialPresetInput,
  ) => ModelCredentialPreset | undefined;
  /** Bundled composition verifies finite Git Source coverage against the current Repo registry. */
  readonly repositoryCredentialAdmission?: StagedRepositoryCredentialAdmission;
  /** Qualify the exact selected native recipient without extending a Driver contract. */
  readonly supportsStagedRepositoryRecipient?: SupportsStagedRepositoryRecipient;
  /** Composition qualifies the selected implementations against the complete deployment policy. */
  readonly supportsCredentialDeployment?: SupportsCredentialDeployment;
  readonly driverConfigurations?: readonly DriverConfigurationRegistration[];
  readonly stagedRepositoryCeiling?: import("./repository-policy.ts").StagedRepositoryCeiling;
  readonly prepareStagedRepositorySource?: import("./repository-policy.ts").PrepareStagedRepositorySource;
  readonly resolveStagedRepositoryBinding?: import("./repository-credential-validation.ts").ResolveStagedRepositoryBinding;
  readonly repositoryNetworkPolicyCeiling?: RepositoryNetworkPolicyCeiling;
  readonly sandboxNetworkPolicyCeiling?: readonly SandboxNetworkGrant[];
  /** Installation configuration `iam`; `applyIAMConfiguration` writes it to IAM policy. */
  readonly iamConfiguration?: InstallationIAMConfiguration;
  readonly authorize?: ControllerAuthorizationOverride;
  readonly now?: () => Date;
  readonly createId?: (kind: ResourceKind) => string;
  readonly state?: PlatformStateStore;
  readonly agentAuditState?: AgentAuditState<PlatformUnitOfWork>;
  readonly recordOperations?: boolean;
  readonly backends?: readonly BackendDefinition[];
  readonly defaultPresets?: readonly PresetDraftDefinition[];
  /**
   * Every shipped version of the bundled default Presets, current and superseded, loaded
   * whether or not `presets.includeDefaults` seeds them. Startup refreshes Namespace copies
   * still equal to a superseded version, and Namespace deletion treats any of them as
   * unmodified release content.
   */
  readonly bundledPresetVersions?: readonly BundledPresetVersion[];
  /**
   * Installation startup `presets.includeDefaults`. Only then are `defaultPresets` the bundled
   * defaults whose superseded copies startup refreshes; a `presets.files` entry never is, even
   * one that repeats a bundled file. Default: false.
   */
  readonly refreshBundledDefaultPresets?: boolean;
  readonly loggingLevel?: LoggingLevel;
  readonly configuredServiceAccountDriverId?: string;
  /** Installation startup `runtime.nativeWorkerSupport`; never set from the API. */
  readonly nativeWorkerSupport?: NativeWorkerSupport;
}
export type ReconciliationOperation = PlatformOperation;
// The bundled Kubernetes Compute Driver's implementations: the Installation default and the
// Driver's own default.
const BUNDLED_KUBERNETES_COMPUTE: ReadonlySet<string> = new Set([
  "occ/kubernetes",
  "kubernetes-local",
]);
/** Public methods that workflows call after the controller has been constructed. */
interface ControllerDispatch
  extends
    Pick<DriverRegistry, "selectedDriver">,
    Pick<ControllerTransactions, "transact" | "registerRollback">,
    Pick<NamespaceOperations, "getNamespace">,
    Pick<ReturnType<typeof createAgentQueries>, "getRevision">,
    Pick<ReturnType<typeof createSandboxPolicyOperations>, "getAgentSandboxPolicy">,
    Pick<ManagedCredentialSources, "deleteCredentialSource">,
    Pick<ReturnType<typeof createConfigurationOperations>, "updateConfiguration"> {
  refreshTokenServiceSource(
    namespaceId: string,
    sourceId: string,
  ): Promise<import("@openclaw-enterprise/contracts").CredentialRefreshStatus>;
  getAgent(principalId: string, namespaceId: string, agentId: string): Promise<Readonly<Agent>>;
  getReadableActiveAgentRevision(
    principalId: string,
    namespaceId: string,
    agentId: string,
  ): Promise<ActiveAgentRevisionSelection>;
  deployAgent(
    principalId: string,
    input: DeployAgentInput,
    resolveHarness: HarnessResolver,
  ): Promise<Readonly<AgentRevision>>;
  observeNamespaceLifecycle(
    namespace: Readonly<Namespace>,
    target: "ready" | "deleted",
    signal: AbortSignal,
    record: (evidence: NamespaceLifecycleEvidence) => void | Promise<void>,
    options?: NamespaceLifecycleOptions,
  ): Promise<NamespaceEnsureResult | NamespaceDeleteResult>;
}
function validatedInstallation(installation: Installation): Readonly<Installation> {
  if (!isNonEmptyString(installation.id)) {
    throw new ScopeViolationError("The controller requires one valid server-owned Installation.");
  }
  if (!isName(installation.name)) {
    throw new ScopeViolationError(
      `The stored Installation name breaks the Name rule: ${NAME_RULE}.`,
    );
  }
  if (
    !isNonEmptyString(installation.createdAt) ||
    Number.isNaN(Date.parse(installation.createdAt))
  ) {
    throw new ScopeViolationError("The server-owned Installation has an invalid creation time.");
  }
  return Object.freeze({
    id: installation.id,
    name: installation.name,
    createdAt: installation.createdAt,
  });
}

function createComputeConfigurationPolicy(
  drivers: Pick<DriverRegistry, "selection">,
  selectCompute: () => ComputeDriver,
) {
  function requireNamespaceAdoptionSupport(): void {
    let compute: ComputeDriver;
    try {
      compute = selectCompute();
    } catch {
      throw new ResourceStateConflictError(
        "Existing namespace adoption requires the bundled Kubernetes Compute Driver.",
      );
    }
    if (!BUNDLED_KUBERNETES_COMPUTE.has(compute.implementation)) {
      throw new ResourceStateConflictError(
        "Existing namespace adoption requires the bundled Kubernetes Compute Driver.",
      );
    }
  }

  // Configuration writes and Kubernetes admission apply the same channel binding rule.
  function requireBundledChannelBindings(
    values: OpenClawConfigurationDocument,
    secretBindings?: SecretBindings,
  ): void {
    if (bundledKubernetesCompute()) {
      requireChannelSecretBindings(
        values,
        enabledChannelEntries(values),
        secretBindings === undefined ? undefined : (name) => Object.hasOwn(secretBindings, name),
        (setting, requirement) =>
          new ConfigurationHarnessError(configurationSettingMessage(setting, requirement)),
      );
    }
  }

  // The bundled Kubernetes Compute Driver: OCC applies its documented facts that no Driver member
  // carries (existing namespace adoption, channel credentials delivered only from bindings).
  function bundledKubernetesCompute(): boolean {
    const implementation = drivers.selection("compute")?.driver.implementation;
    return implementation !== undefined && BUNDLED_KUBERNETES_COMPUTE.has(implementation);
  }

  // Configuration content every topology of the selected Compute Driver refuses is refused
  // where it is written (Configuration create and update, provisioning, Preset defaults), with
  // the Driver's ConfigurationHarnessError naming the setting. A stored Configuration that
  // predates a rule still reads; deployment refuses it with the same message.
  function validateComputeConfiguration(
    values: Readonly<OpenClawConfigurationDocument>,
    options?: ConfigurationValidationOptions,
  ): void {
    const compute = drivers.selection("compute")?.driver as ComputeDriver | undefined;
    compute?.validateConfiguration?.(values, options);
  }

  return {
    requireNamespaceAdoptionSupport,
    requireBundledChannelBindings,
    validateComputeConfiguration,
  };
}

export type ControllerComposition = ReturnType<typeof createControllerComposition>;
function initializeInstallationDrivers(
  installation: Installation,
  options: Pick<
    ControllerOptions,
    | "namespaceLifecycleBindings"
    | "repositoryNetworkPolicyCeiling"
    | "sandboxNetworkPolicyCeiling"
    | "driverConfigurations"
  >,
  hasBuiltInRepositoryPolicy: () => boolean,
) {
  const configurations = new DriverConfigurationRegistry();
  const drivers = new DriverRegistry({
    configurations,
    namespaceLifecycleBindings: options.namespaceLifecycleBindings ?? [],
    hasBuiltInRepositoryPolicy,
  });
  const admittedInstallation = validatedInstallation(installation);
  validateSandboxNetworkGrants(
    options.sandboxNetworkPolicyCeiling ?? [],
    "/sandboxNetworkPolicyCeiling",
  );
  const sandboxNetworkPolicyCeiling = immutableCopy(options.sandboxNetworkPolicyCeiling ?? []);
  for (const registration of options.driverConfigurations ?? []) {
    configurations.register(registration);
  }
  return {
    installation: admittedInstallation,
    configurations,
    drivers,
    sandboxNetworkPolicyCeiling,
  };
}

function createStateAndAuthority(
  installation: Readonly<Installation>,
  options: Pick<ControllerOptions, "now" | "createId" | "state" | "iamConfiguration">,
  authorization: ControllerOptions["authorize"],
  publicController: Pick<ControllerDispatch, "selectedDriver">,
) {
  const now = options.now ?? (() => new Date());
  const createId = options.createId;
  const resourceValues: ControllerResourceValues = createControllerResourceValues(
    () => Reflect.apply(now, publicController, []),
    createId ? (kind) => Reflect.apply(createId, publicController, [kind]) : undefined,
  );
  const platformState: PlatformStateStore = options.state ?? new InMemoryPlatformState();
  const transactions: ControllerTransactions = createControllerTransactions({
    platformState,
    installation,
  });
  const selectedIAM = () => publicController.selectedDriver("iam");
  const authority: ControllerAuthority = createControllerAuthority({
    selectedIAM,
    authorizeOverride: authorization
      ? (request) => Reflect.apply(authorization, publicController, [request])
      : undefined,
  });
  const iamPolicy: IAMPolicyOperations = createIAMPolicyOperations({
    installationId: installation.id,
    configuration: options.iamConfiguration,
    authority,
    transactions,
    selectedIAM,
    hasAuthorizationOverride: authorization !== undefined,
    ownsPolicy: (driver) =>
      !(driver instanceof NativeIAMDriver) ||
      NativeIAMDriver.usesStateForAuthorization(driver, driver.authorize, platformState),
    timestamp: resourceValues.timestamp,
  });
  return { platformState, transactions, authority, iamPolicy, resourceValues };
}

function createAgentTeardownOperations(
  installationId: string,
  transactions: Pick<ControllerTransactions, "read" | "transact">,
  authority: Pick<ControllerAuthority, "authorize" | "authorizationDecision" | "holdAuthority">,
  resourceValues: Pick<ControllerResourceValues, "now" | "timestamp">,
  audit: {
    readonly record: ControllerWorkRecorder["record"];
    readonly requestAuditId: () => string | undefined;
  },
) {
  const agentCredentialWithdrawal = createAgentCredentialWithdrawal({
    now: resourceValues.now,
    timestamp: resourceValues.timestamp,
    record: audit.record,
    transactions,
    authority,
  });
  const agentTermination = createAgentTermination({
    installationId,
    requestAuditId: audit.requestAuditId,
    timestamp: resourceValues.timestamp,
    record: audit.record,
    transactions,
    authority,
    now: resourceValues.now,
  });

  return { agentCredentialWithdrawal, agentTermination };
}

function createCredentialServices({
  liveRepositoryPolicy,
  installationId,
  stateAndAuthority: { transactions, authority, iamPolicy, resourceValues },
  drivers,
  publicController,
  credentialSourceDelivery,
  oauthIssuer,
  deviceCipher,
}: {
  installationId: string;
  liveRepositoryPolicy: () =>
    import("./live-repository-policy.ts").LoadRepositoryPolicy | undefined;
  stateAndAuthority: ReturnType<typeof createStateAndAuthority>;
  drivers: Pick<DriverRegistry, "hasSelection" | "enabledPluginDrivers">;
  publicController: Pick<
    ControllerDispatch,
    "selectedDriver" | "getNamespace" | "refreshTokenServiceSource"
  >;
  credentialSourceDelivery: ControllerOptions["credentialSourceDelivery"];
  oauthIssuer: ControllerOptions["oauthIssuer"];
  deviceCipher: ReturnType<typeof deviceAuthorizationCipher> | undefined;
}) {
  const credentialSourceOperations: CredentialSourceOperations = createCredentialSourceOperations({
    transactions,
    authority,
    getNamespace: (principalId, namespaceId) =>
      publicController.getNamespace(principalId, namespaceId),
    readConnectionStatus: async (namespaceId, sourceId) => {
      const source = await transactions.read((state) =>
        state.credentialSources.findCredentialSource(namespaceId, sourceId),
      );
      if (source?.ownerCapability !== "token_service" || source.type !== "oauth2-refresh-token") {
        throw new ScopeViolationError("The OAuth Source is unavailable.");
      }
      return driverOperation(
        () =>
          publicController.selectedDriver("token_service").getRefreshStatus(
            {
              sourceRef: { kind: "credential_source", namespaceId, id: sourceId },
              tokenServiceInstanceId: source.tokenServiceInstanceId,
              operationId: crypto.randomUUID(),
            },
            AbortSignal.timeout(CONNECTION_OPERATION_TIMEOUT_MS),
          ),
        "TokenService",
      );
    },
    refreshTokenServiceSource: (namespaceId, sourceId) =>
      publicController.refreshTokenServiceSource(namespaceId, sourceId),
    directTemplateCapable: (state, source) =>
      agentCredentialAccess.directTemplateCapable(state, source),
  });
  const deviceAuthorization = createDeviceAuthorizationFlow({
    holdNamespaceAuthority: iamPolicy.holdNamespaceAuthority,
    installationId,
    cipher: deviceCipher,
    nextSessionId: resourceValues.nextDeviceAuthorizationSessionId,
    timestamp: resourceValues.timestamp,
    transactions,
    authority,
    hasTokenService: () => drivers.hasSelection("token_service"),
    ownedTokenServiceDriver: (instanceId) =>
      managedCredentialSources.ownedTokenServiceDriver(instanceId),
    currentTokenServiceInstanceId: () => managedCredentialSources.currentTokenServiceInstanceId(),
    bindCreator: iamPolicy.bindCreator,
  });
  const managedCredentialSources: ManagedCredentialSources = createManagedCredentialSources({
    liveRepositoryPolicy,
    installationId,
    transactions,
    authority,
    iamPolicy,
    clock: resourceValues.now,
    selectedTokenServiceDriver: () => publicController.selectedDriver("token_service"),
    pluginDrivers: () => drivers.enabledPluginDrivers(),
    retireDelivery: async (namespace, source, signal) => {
      if (!drivers.hasSelection("credential_proxy")) {
        return;
      }
      if (!credentialSourceDelivery) {
        throw new DependencyUnavailableError(
          "The selected credential delivery Proxy cannot retire this Source.",
        );
      }
      await credentialSourceDelivery(
        publicController.selectedDriver("credential_proxy"),
        namespace,
        source,
        signal,
      );
    },
    tokenServiceTimeoutMs: CONNECTION_OPERATION_TIMEOUT_MS,
  });
  const agentCredentialAccess: AgentCredentialAccess = createAgentCredentialAccess({
    authority,
    iamPolicy,
    installationId,
    timestamp: resourceValues.timestamp,
    requireTokenServiceOwner: (instanceId) => {
      managedCredentialSources.ownedTokenServiceDriver(instanceId);
    },
  });
  const connectionAdministration = createConnectionAdministration({
    installationId,
    transactions,
    authority,
    timestamp: resourceValues.timestamp,
  });
  const credentialClientAdministration = createCredentialClientAdministration({
    liveGitHub: () => liveRepositoryPolicy() !== undefined,
    installationId,
    transactions,
    authority,
    githubApp: managedCredentialSources.githubApp,
    tokenServiceDriver: managedCredentialSources.ownedTokenServiceDriver,
    tokenServiceInstanceId: managedCredentialSources.currentTokenServiceInstanceId,
    tokenServiceTimeoutMs: CONNECTION_OPERATION_TIMEOUT_MS,
    now: resourceValues.now,
    timestamp: resourceValues.timestamp,
  });
  const oauthConsent = createOAuthConsent({
    pluginDrivers: () => drivers.enabledPluginDrivers(),
    holdNamespaceAuthority: iamPolicy.holdNamespaceAuthority,
    read: transactions.read,
    transact: transactions.transact,
    authorize: authority.authorize,
    iamPolicyDriver: iamPolicy.iamPolicyDriver,
    selectedTokenServiceDriver: () => managedCredentialSources.ownedTokenServiceDriver(),
    currentTokenServiceInstanceId: managedCredentialSources.currentTokenServiceInstanceId,
    withOAuthClientSecret: credentialClientAdministration.withOAuthClientSecret,
    oauthIssuer,
    timestamp: resourceValues.timestamp,
  });
  return {
    agentCredentialAccess,
    connectionAdministration,
    credentialClientAdministration,
    credentialSourceOperations,
    deviceAuthorization,
    managedCredentialSources,
    oauthConsent,
  };
}

export function createControllerComposition(
  installation: Installation,
  options: ControllerOptions,
  publicController: ControllerDispatch,
) {
  const requestAuditId = new AsyncLocalStorage<string>();
  const currentRequestAuditId = () => requestAuditId.getStore();
  const selectedCompute = () => publicController.selectedDriver("compute");
  const getNamespace = (principalId: string, namespaceId: string) =>
    publicController.getNamespace(principalId, namespaceId);

  const {
    installation: admittedInstallation,
    configurations,
    drivers,
    sandboxNetworkPolicyCeiling,
  } = initializeInstallationDrivers(installation, options, () =>
    repositoryPolicy.hasBuiltInRepositoryPolicy(),
  );
  const {
    requireNamespaceAdoptionSupport,
    requireBundledChannelBindings,
    validateComputeConfiguration,
  } = createComputeConfigurationPolicy(drivers, selectedCompute);

  const authorization: ControllerOptions["authorize"] | undefined = options.authorize;
  const stateAndAuthority = createStateAndAuthority(
    admittedInstallation,
    options,
    authorization,
    publicController,
  );
  const { platformState, transactions, authority, iamPolicy, resourceValues } = stateAndAuthority;
  const configurationOperations = createConfigurationOperations({
    transactions,
    authority,
    registerRollback: (compensate) => publicController.registerRollback(compensate),
    iamPolicy,
    guardProvisioningConfiguration: (state, namespaceId, id, readOnly) =>
      provisioningWorker.guardProvisioningConfiguration(state, namespaceId, id, readOnly),
    selectDriver: () => publicController.selectedDriver("configuration"),
    validateComputeConfiguration,
    requireBundledChannelBindings,
    ownedTokenServiceDriver: (instanceId) =>
      managedCredentialSources.ownedTokenServiceDriver(instanceId),
    nextIdentifier: resourceValues.nextIdentifier,
    timestamp: resourceValues.timestamp,
  });
  const deviceCipher = options.authenticationStateEncryptionSecret
    ? deviceAuthorizationCipher(options.authenticationStateEncryptionSecret)
    : undefined;
  const credentials = createCredentialServices({
    liveRepositoryPolicy: () => repositoryPolicy.livePolicy(),
    installationId: admittedInstallation.id,
    stateAndAuthority,
    drivers,
    publicController,
    credentialSourceDelivery: options.credentialSourceDelivery,
    oauthIssuer: options.oauthIssuer,
    deviceCipher,
  });
  const { agentCredentialAccess, managedCredentialSources } = credentials;
  const agentCredentialRetry = createAgentCredentialRetry({
    transactions,
    authority,
    proxyOwner: () => drivers.selectedCredentialDeliveryOwner(),
    tokenService: (instanceId) => managedCredentialSources.ownedTokenServiceDriver(instanceId),
    timeoutMs: CONNECTION_OPERATION_TIMEOUT_MS,
  });
  const agentAuditReader = createAgentAuditReader({
    installationId: admittedInstallation.id,
    platformState,
    auditState: options.agentAuditState,
    authority,
    hasAuthorizationOverride: authorization !== undefined,
  });
  const workRecorder: ControllerWorkRecorder = createControllerWorkRecorder(
    requestAuditId,
    options.recordOperations ?? true,
  );
  const { agentCredentialWithdrawal, agentTermination } = createAgentTeardownOperations(
    admittedInstallation.id,
    transactions,
    authority,
    resourceValues,
    { record: workRecorder.record, requestAuditId: currentRequestAuditId },
  );
  const sandboxPolicyOperations = createSandboxPolicyOperations({
    repositoryCeiling: (namespaceId) =>
      repositoryPolicy.namespaceRepositoryNetworkPolicyCeiling(namespaceId),
    installationId: admittedInstallation.id,
    ceilingSeed: sandboxNetworkPolicyCeiling,
    ceilingSeedSupplied: options.sandboxNetworkPolicyCeiling !== undefined,
    authority,
    transactions,
    record: workRecorder.record,
    resolveConfiguration: (capability, driverId, scope, key) =>
      configurations.resolve(capability, driverId, scope, key),
    hasSandboxSelection: () => drivers.hasSelection("sandbox"),
    selectSandbox: () => publicController.selectedDriver("sandbox"),
    selectedCompute,
    timestamp: resourceValues.timestamp,
  });
  const agentQueries = createAgentQueries({
    transactions,
    authority,
    getNamespace,
    selectCompute: selectedCompute,
    clock: resourceValues.now,
  });
  const backends: readonly BackendDefinition[] = validateBackendDefinitions(options.backends ?? []);
  const presets = createPresetOperations(options, {
    installationId: admittedInstallation.id,
    transactions,
    authority,
    bindCreator: iamPolicy.bindCreator,
    getNamespace,
    nextPresetId: () => resourceValues.nextIdentifier("preset"),
    timestamp: resourceValues.timestamp,
    configurationDriver: configurationOperations.selectedDriver,
    validateConfigurationContent: configurationOperations.validateConfigurationContent,
    validateAgentBackend: (backendId) => resolveAgentBackendId(backendMap, backendId),
    drivers,
  });
  const namespaces: NamespaceOperations = createNamespaceOperations({
    installationId: admittedInstallation.id,
    transactions,
    authority,
    iamPolicy,
    presets,
    record: workRecorder.record,
    observeLifecycle: (namespace, target, signal, record, options) =>
      publicController.observeNamespaceLifecycle(namespace, target, signal, record, options),
    selectedCompute,
    selectedIAMId: () => publicController.selectedDriver("iam").id,
    allocateNamespaceId: () => resourceValues.nextIdentifier("namespace"),
    requireAdoptionSupport: requireNamespaceAdoptionSupport,
    timestamp: resourceValues.timestamp,
    requestAuditId: currentRequestAuditId,
  });
  const loggingLevel: LoggingLevel = normalizeLoggingLevel(options.loggingLevel);
  if (options.nativeWorkerSupport !== undefined && options.nativeWorkerSupport !== "custom-image") {
    throw new ScopeViolationError("The native worker support declaration is invalid.");
  }
  const nativeWorkers: NativeWorkerSupportSource | undefined = nativeWorkerSupportSource(
    options.nativeWorkerSupport,
  );
  const modelPolicyAgent = createModelPolicyAgent(
    sandboxPolicyOperations.sandboxDriver,
    nativeWorkers,
  );
  const backendMap: ReadonlyMap<string, BackendDefinition> = backendDefinitionMap(backends);
  const repositoryPolicy = createRepositoryPolicyOperations({
    verifyGitHubMembership: managedCredentialSources.verifyGitHubMembership,
    tokenServiceInstanceId: managedCredentialSources.currentTokenServiceInstanceId,
    discoveryTimeoutMs: CONNECTION_OPERATION_TIMEOUT_MS,
    installationId: admittedInstallation.id,
    selectedCredentialDeliveryOwner: () => drivers.selectedCredentialDeliveryOwner(),
    repositoryCredentialAdmission: options.repositoryCredentialAdmission,
    stagedRepositoryCeiling: options.stagedRepositoryCeiling,
    prepareStagedRepositorySource: options.prepareStagedRepositorySource,
    resolveStagedRepositoryBinding: options.resolveStagedRepositoryBinding,
    validateDeploymentGitHubAppClient: managedCredentialSources.validateDeploymentGitHubAppClient,
    supportsStagedRepositoryRecipient: options.supportsStagedRepositoryRecipient,
    repositoryNetworkPolicyCeiling: parseRepositoryNetworkPolicyCeiling(
      options.repositoryNetworkPolicyCeiling ?? [],
      options.stagedRepositoryCeiling !== undefined,
    ),
    drivers,
    selectedRepository: () => publicController.selectedDriver("repo"),
    selectedCompute,
    backends: backendMap,
    sandboxDriver: sandboxPolicyOperations.sandboxDriver,
    authority,
    holdNamespacePolicyActor: (state, principalId) =>
      iamPolicy.holdNamespacePolicyActor(state, principalId),
    transactions,
    getUpdatableAgent: (principalId, namespaceId, agentId) =>
      agentQueries.getAuthorizedAgent(principalId, namespaceId, agentId, "update"),
    timestamp: resourceValues.timestamp,
    requestAuditId: currentRequestAuditId,
  });
  const agentPlugins = createAgentPluginValidation({
    authority,
    pluginDriver: (harnessId, selections) => drivers.pluginDriver(harnessId, selections),
    selectedCompute,
    sandboxImplementation: () => drivers.selection("sandbox")?.implementation,
  });
  function dedicatedModelDelivery() {
    const sandbox = sandboxPolicyOperations.sandboxDriver();
    return (
      options.dedicatedModelDelivery?.(sandbox) ??
      (sandbox?.provisionHarness ? undefined : "direct")
    );
  }
  const pluginDiscovery = createPluginDiscovery({
    enabledPluginDrivers: () => drivers.enabledPluginDrivers(),
    transactions,
    authority,
    qualifyPluginCredentialSource: agentCredentialAccess.qualifyPluginCredentialSource,
    ownedTokenServiceDriver: (instanceId) =>
      managedCredentialSources.ownedTokenServiceDriver(instanceId),
    readConfiguration: (metadata) => configurationOperations.savedConfigurationReader(metadata)(),
    modelPolicyAgent,
    pluginDriver: (harnessId) => drivers.pluginDriver(harnessId),
    validatePluginPlacement: agentPlugins.validatePluginPlacement,
  });
  const pluginReleases = createPluginReleases({
    installationId: admittedInstallation.id,
    authority,
    transactions,
    pluginDriver: () => drivers.enabledPluginDrivers().find((driver) => driver.inspectPackage),
  });
  const modelCredentialSourcePresets = () =>
    drivers.hasSelection("credential_proxy") && drivers.hasSelection("token_service")
      ? options.modelCredentialSourcePresets
      : undefined;
  const validateSavedAgentTopology = createSavedAgentTopologyValidator({
    credentialPolicy: options,
    sandboxDriver: sandboxPolicyOperations.sandboxDriver,
    selectedCompute: () => drivers.selection("compute")?.driver as ComputeDriver | undefined,
    validatePluginPlacement: agentPlugins.validatePluginPlacement,
    validateRepositoryBrokerNetworkProxy,
    loggingLevel,
  });
  if (
    options.configuredServiceAccountDriverId !== undefined &&
    !isNonEmptyString(options.configuredServiceAccountDriverId)
  ) {
    throw new ScopeViolationError("The configured ServiceAccount Driver ID is invalid.");
  }
  const configuredServiceAccountDriverId = options.configuredServiceAccountDriverId;
  const installationCapabilityQueries = createInstallationCapabilityQueries({
    dedicatedModelDelivery: (sandbox) => {
      const delivery = options.dedicatedModelDelivery?.(sandbox);
      return delivery === "proxy" && !drivers.hasSelection("credential_proxy")
        ? undefined
        : delivery;
    },
    installation: admittedInstallation,
    nativeWorkers,
    authority,
    transactions,
    sandboxDriver: sandboxPolicyOperations.sandboxDriver,
    tokenServiceDriver: () =>
      drivers.hasSelection("token_service") ? drivers.selectedDriver("token_service") : undefined,
    supportsStartupModelSources(owner) {
      const compute = drivers.selection("compute")?.driver as ComputeDriver | undefined;
      return (
        compute !== undefined && options.gatewayStartupSourceDelivery?.(compute, owner) === true
      );
    },
    modelCredentialSourcePresets,
    enabledPluginDrivers: () => drivers.enabledPluginDrivers(),
  });
  const runtimeObservations: AgentRuntimeObservations = new AgentRuntimeObservations({
    getAgent: (principalId, namespaceId, agentId) =>
      publicController.getAgent(principalId, namespaceId, agentId),
    getRevision: (principalId, namespaceId, agentId, deploymentId) =>
      publicController.getRevision(principalId, namespaceId, agentId, deploymentId),
    getReadableActiveAgentRevision: (principalId, namespaceId, agentId) =>
      publicController.getReadableActiveAgentRevision(principalId, namespaceId, agentId),
    transactions,
    authority,
    selectCompute: selectedCompute,
    selectSandbox: () => publicController.selectedDriver("sandbox"),
    hasSandbox: () => drivers.hasSelection("sandbox"),
    clock: resourceValues.now,
  });
  function requireGatewaySourceDelivery(instanceId: string, expectedCompute?: ComputeDriver) {
    const owner = managedCredentialSources.ownedTokenServiceDriver(instanceId);
    const compute = selectedCompute();
    if (
      (expectedCompute !== undefined && compute !== expectedCompute) ||
      options.gatewayStartupSourceDelivery?.(compute, owner) !== true
    ) {
      throw new ResourceStateConflictError(
        "The selected Compute and TokenService do not support direct Source delivery for this binding. For OpenShell, configure operator TLS. The Worker needs the operator certificate to stage a copy. API operations that read values also need it.",
      );
    }
    return { owner, compute };
  }
  const setupDiscovery: SetupDiscovery = new SetupDiscovery({
    installationId: admittedInstallation.id,
    transactions,
    authority,
    configurations,
    drivers,
    getAgentSandboxPolicy: (principalId, namespaceId, agentId, facet) =>
      publicController.getAgentSandboxPolicy(principalId, namespaceId, agentId, facet),
    selectCompute: selectedCompute,
    channelDriver: (provider) => drivers.channelDriver(provider),
    requireGatewaySourceDelivery,
  });
  const runtimeCredentials: AgentRuntimeCredentials = new AgentRuntimeCredentials({
    transactions,
    authority,
    guardAgentProvisioning: (state, namespaceId, agentId) =>
      provisioningWorker.guardAgentProvisioning(state, namespaceId, agentId),
    selectCompute: selectedCompute,
  });
  const serviceAccountOperations = createServiceAccountOperations({
    transactions,
    authority,
    iamPolicy,
    getNamespace,
    hasSelection: () => drivers.hasSelection("service_account"),
    selectDriver: () => publicController.selectedDriver("service_account"),
    configuredDriverId: configuredServiceAccountDriverId,
    nextIdentifier: resourceValues.nextIdentifier,
    ownedTokenServiceDriver: managedCredentialSources.ownedTokenServiceDriver,
    currentTokenServiceInstanceId: managedCredentialSources.currentTokenServiceInstanceId,
    supportsCodexPatSource: () => modelCredentialSourcePresets()?.includes("codex-pat") === true,
    installationId: admittedInstallation.id,
    clock: resourceValues.now,
  });
  const harnessAuthOperations = createHarnessAuthOperations({
    dedicatedModelDelivery,
    authority,
    authorizeBoundCredentialSources: agentCredentialAccess.authorizeBoundCredentialSources,
    hasCredentialProxyDelivery: () => drivers.hasSelection("credential_proxy"),
    selectedCredentialDeliveryOwner: () => drivers.selectedCredentialDeliveryOwner(),
    ownedTokenServiceDriver: (id) => managedCredentialSources.ownedTokenServiceDriver(id),
  });
  const authorizeNetworkProxySource = createNetworkProxySourceAuthorization({
    authority,
    requireSourceDelivery: requireGatewaySourceDelivery,
  });
  const agentDrafts = createAgentDraftOperations({
    platformDrivers: (ids) => drivers.platformDrivers(ids),
    authority,
    transactions,
    harnessAuth: harnessAuthOperations,
    repositoryPolicy,
    validateSavedAgentTopology,
    pluginDrivers: () => drivers.enabledPluginDrivers(),
    validateAgentPlugins: agentPlugins.validateAgentPlugins,
    guardAgentProvisioning: (state, namespaceId, agentId) =>
      provisioningWorker.guardAgentProvisioning(state, namespaceId, agentId),
    guardProvisioningConfiguration: (state, namespaceId, id) =>
      provisioningWorker.guardProvisioningConfiguration(state, namespaceId, id),
    backendId: (value, preserve) => resolveAgentBackendId(backendMap, value, preserve),
    credentialAccess: agentCredentialAccess,
    authorizeBindings: configurationOperations.authorizeBindings,
    configurationDriver: configurationOperations.selectedDriver,
    validateConfigurationContent: (values, bindings) =>
      configurationOperations.validateConfigurationContent(values, undefined, bindings),
    savedConfigurationReader: configurationOperations.savedConfigurationReader,
    updatePreparedConfiguration: (actorId, input) =>
      publicController.updateConfiguration(actorId, input),
    installationId: admittedInstallation.id,
    selectedCompute: () => drivers.selection("compute")?.driver as ComputeDriver | undefined,
    authorizeNetworkProxySource,
    refuseRepositoryNetworkOverlap: (actorId, policy) =>
      sandboxPolicyOperations.refuseRepositoryNetworkOverlap(actorId, policy),
    bindCreator: iamPolicy.bindCreator,
    nextAgentId: () => resourceValues.nextIdentifier("agent"),
    timestamp: resourceValues.timestamp,
  });
  const deploymentChannels = createDeploymentChannelChecks({
    credentialPolicy: options,
    sandboxDriver: sandboxPolicyOperations.sandboxDriver,
    transactions,
    authority,
    drivers,
    configurationDriver: configurationOperations.selectedDriver,
    requireBundledChannelBindings,
    requireGatewaySourceDelivery,
  });
  const provisioningRequests = createProvisioningRequests({
    credentialPolicy: options,
    installationId: admittedInstallation.id,
    resourceValues,
    requestAuditId: currentRequestAuditId,
    backendId: (value) => resolveAgentBackendId(backendMap, value),
    transactions,
    authority,
    runtimeCredentials,
    settings: configurationOperations,
    requireGatewaySourceDelivery,
    sandboxPolicy: sandboxPolicyOperations,
    authorizeNetworkProxySource,
    selectedIAM: () => publicController.selectedDriver("iam"),
    channels: deploymentChannels,
    modelPolicyAgent,
    validateProvisioningModel: (...args) => deploymentRequests.validateProvisioningModel(...args),
    harness: harnessAuthOperations,
    plugins: agentPlugins,
    repository: repositoryPolicy,
    nativeWorkers,
  });
  const provisioningWorker = createProvisioningWorker({
    holdAuthority: authority.holdAuthority,
    installationId: admittedInstallation.id,
    now: resourceValues.now,
    timestamp: resourceValues.timestamp,
    nextId: resourceValues.nextIdentifier,
    transactions,
    authorizeRecord: provisioningRequests.authorizeProvisioningRecord,
    bindCreator: iamPolicy.bindCreator,
    ensureAgentOperateGrants: agentCredentialAccess.ensureAgentOperateGrants,
    auditAgentOperateGrant: agentCredentialAccess.auditAgentOperateGrant,
    backendId: (ref) => resolveAgentBackendId(backendMap, ref),
    repository: repositoryPolicy,
    hasConfigurationDriver: () => drivers.hasSelection("configuration"),
    configuration: configurationOperations,
    runtimeCredentials,
    deploy: (principalId, input, resolveHarness) =>
      publicController.deployAgent(principalId, input, resolveHarness),
  });
  const deploymentRequests = createAgentDeploymentOperations(admittedInstallation.id, {
    platformDrivers: (ids) => drivers.platformDrivers(ids),
    credentialPolicy: options,
    transactions,
    authority,
    channels: deploymentChannels,
    harnessAuth: harnessAuthOperations,
    repositoryPolicy,
    prepareGitHubAppSource: managedCredentialSources.prepareDeploymentGitHubAppSource,
    sandboxPolicy: sandboxPolicyOperations,
    plugins: agentPlugins,
    prepareHostedAccountRequests: async (principalId, input) => {
      const delivery = dedicatedModelDelivery();
      if (delivery === "direct" || delivery === "interceptor") {
        return undefined;
      }
      return pluginDiscovery.prepareHostedAccountRequests(principalId, input);
    },
    enabledPluginDrivers: () => drivers.enabledPluginDrivers(),
    pluginDriver: (harnessId, selections) => drivers.pluginDriver(harnessId, selections),
    selectedCompute,
    sandboxDriver: sandboxPolicyOperations.sandboxDriver,
    nativeWorkers,
    loggingLevel,
    provisioningWorker,
    backendId: (requested) => resolveAgentBackendId(backendMap, requested),
    configurationDriver: configurationOperations.selectedDriver,
    configuration: configurationOperations,
    requireGatewaySourceDelivery,
    modelPolicyAgent,
    agentModelGrant: options.agentModelGrant,
    modelCredentialPreset: options.modelCredentialPreset,
    supportsCredentialDeployment: options.supportsCredentialDeployment,
    sandboxNetworkPolicyCeiling: () =>
      transactions.read(
        async (state) => (await sandboxPolicyOperations.requireInstallationCeiling(state)).rules,
      ),
    ownedTokenServiceDriver: (id) => managedCredentialSources.ownedTokenServiceDriver(id),
    selectedCredentialDeliveryOwner: () => drivers.selectedCredentialDeliveryOwner(),
    credentialAccess: agentCredentialAccess,
    authorizeNetworkProxySource,
    validateComputeConfiguration,
    timestamp: resourceValues.timestamp,
    nextIdentifier: resourceValues.nextIdentifier,
    workRecorder,
  });
  function validateBackendConfiguration(): void {
    const selected = drivers.backendDrivers();
    const builtInRepository = repositoryPolicy.builtInBackendDriver();
    if (builtInRepository !== undefined) {
      selected.repo = builtInRepository;
    }
    validateSelectedBackendDrivers(backends, selected);
  }
  function getInstallationDeploymentInventory(
    principalId: string,
  ): Promise<Readonly<InstallationDeploymentInventory>> {
    return readDeploymentInventory(
      {
        installationId: admittedInstallation.id,
        authorize: authority.authorize,
        read: transactions.read,
        driverSelection: (capability) => drivers.selection(capability),
        selectCompute: selectedCompute,
      },
      principalId,
    );
  }
  async function ensurePlatform(
    namespace: Namespace,
    driver: import("@openclaw-enterprise/contracts").PlatformBinding,
    signal: AbortSignal,
  ) {
    await transactions.transact(
      async (unit) => {
        if (!(await unit.agents.tryHoldPlatformEffect(namespace.id + ":" + driver.id))) {
          throw new Error("Platform setup is pending.");
        }
        const current = await unit.namespaces.findNamespaceRecord(namespace.id);
        if (!current || !["ready", "provisioning"].includes(current.status)) {
          throw new Error("Namespace is unavailable.");
        }
        if (current.platformReady?.includes(driver.id)) {
          return;
        }
        await driver.ensureNamespace({
          installationId: admittedInstallation.id,
          namespace,
          signal,
          registration: driver.registration,
          settings: driver.manifest,
        });
        signal.throwIfAborted();
        const latest = await unit.namespaces.lockNamespace(namespace.id);
        if (!latest || !["ready", "provisioning"].includes(latest.status)) {
          throw new Error("Namespace is unavailable.");
        }
        await unit.namespaces.markPlatformReady(namespace.id, driver.id);
      },
      { readCommitted: true },
    );
  }

  function observeNamespaceLifecycle(
    namespace: Readonly<Namespace>,
    target: "ready" | "deleted",
    signal: AbortSignal,
    record: (evidence: NamespaceLifecycleEvidence) => void | Promise<void>,
    options?: NamespaceLifecycleOptions,
  ): Promise<NamespaceEnsureResult | NamespaceDeleteResult> {
    const { compute, participants } = drivers.namespaceLifecycle(selectedCompute);
    return reconcileNamespaceLifecycle(
      compute,
      [
        ...participants,
        ...drivers.platformDrivers().map((driver) => {
          const context = {
            installationId: admittedInstallation.id,
            namespace,
            signal,
            registration: driver.registration,
            settings: driver.manifest,
          };
          return {
            id: "platform:" + driver.id,
            hooks: {
              ensureNamespace: async () => {
                await ensurePlatform(namespace, driver, signal);
                return { namespaceId: namespace.id, namespaceReady: true };
              },
              deleteNamespace: async () => {
                await driver.deleteNamespace(context);
                return { namespaceId: namespace.id, namespaceDeleted: true };
              },
            },
          };
        }),
      ],
      namespace,
      target,
      signal,
      record,
      options,
      (mode) =>
        credentials.credentialClientAdministration.recoverNamespaceClients(
          namespace.id,
          mode,
          signal,
        ),
    );
  }
  function pendingOperations(): readonly Readonly<ReconciliationOperation>[] {
    if (platformState instanceof InMemoryPlatformState) {
      return platformState.pendingOperations();
    }
    return Object.freeze([]);
  }
  function bindInstallationRepository(
    repositoryAdmission: InstallationRepositoryAdmission | undefined,
  ): void {
    repositoryPolicy.bindInstallation(repositoryAdmission, backends);
  }
  return {
    installation: admittedInstallation,
    agentCredentialRetry,
    agentCredentialWithdrawal,
    agentDrafts,
    agentQueries,
    agentTermination,
    bindInstallationRepository,
    configurationOperations,
    credentials,
    deploymentRequests,
    drivers,
    getInstallationDeploymentInventory,
    iamPolicy,
    installationCapabilityQueries,
    modelProviders: createModelProviderOperations({
      installationId: admittedInstallation.id,
      authority,
      transactions,
    }),
    namespaces,
    ensurePlatform,
    observeNamespaceLifecycle,
    pendingOperations,
    pluginDiscovery,
    pluginReleases,
    presets,
    provisioningRequests,
    provisioningWorker,
    agentAuditReader,
    repositoryPolicy,
    runtimeCredentials,
    runtimeObservations,
    sandboxPolicyOperations,
    serviceAccountOperations,
    setupDiscovery,
    transactions,
    validateBackendConfiguration,
    withAuthorityFence: authority.withAuthorityFence,
    withRequestAuditId: workRecorder.withRequestAuditId,
  };
}
