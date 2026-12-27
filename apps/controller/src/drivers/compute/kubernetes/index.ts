import { requireGatewayVersionCommissioning } from "../gateway-version-commissioning.ts";
import {
  reservedGatewayPluginIds,
  gatewayExtensionConflict,
  EXTENSION_ROOT,
} from "./gateway-extension-policy.ts";
import {
  measureGatewayVersion,
  cleanupGatewayVersion,
  observeReleasedGatewayVersion,
} from "./gateway-version.ts";
import { GATEWAY_MANIFEST_BASE64_LIMIT } from "./gateway-version-image.ts";
import { gatewaySystemPromptDocument, SYSTEM_PROMPT_FILE } from "./gateway-system-prompt.ts";
import { GatewayPlatformPolicy, platformResource } from "../../platform/gateway-policy.ts";
import { checkConsumer, digest as platformDigest } from "../../platform/manifest.ts";
import type { GatewayExtensionDescriptor, PlatformSnapshot } from "@openclaw-enterprise/contracts";
import type { LookupGatewayExtension } from "../../platform/manifest.ts";
import {
  EXTENSION_INPUT,
  gatewayExtensionData,
  gatewayExtensions,
  prepareGatewayExtensions,
} from "./gateway-extensions.ts";
import {
  bindingUsesHeader,
  injectionRequestMatch,
  isNativeStagedRepositoryRevision,
} from "@openclaw-enterprise/contracts";
import { admitsRepositoryWorkspace } from "../../sandbox/openshell/repository-workspace.ts";
import { currentRepositoryRequest } from "../../credential-proxy/openshell/repository-requests.ts";
import { runtimeAuditReplayVerifier } from "@openclaw-enterprise/audit";
import { enabledChannelEntries } from "@openclaw-enterprise/occ";
import { match } from "ts-pattern";
import { resolveChannelCallbacks, type ChannelCallback } from "./channel-callbacks.ts";
import { resolveChannelRouting } from "../../channel/routing.ts";
import {
  ChannelPublicEgressPolicyConflict,
  KubernetesChannelEgress,
  CHANNEL_EGRESS_BINDING_LABEL,
  type PreparedChannelRouting,
} from "./channel-egress.ts";
import {
  channelEgressConfigurationSchema,
  requireSupportedChannelDestinations,
  validateChannelEgressOptions,
  validateClusterExclusions,
  type ChannelEgressOptions,
} from "./channel-egress-policy.ts";
import {
  observeWorkspaceNodeRead,
  recordWorkspaceNodeObservation,
} from "../../../gateway/workspace-node-observation.ts";

import { GatewayProjectionError } from "../configuration-failure.ts";
import {
  ConfigurationFailure,
  OwnershipFailure,
  RevisionGatewayConfigurationError,
  RevisionSnapshotConflict,
} from "./failures.ts";
import { AppliedManifests } from "./applied-manifests.ts";
import {
  harnessCommand,
  type HarnessNode,
  type HarnessOwner,
  type HarnessProgram,
  workspaceNodeSetupFile,
} from "./harness/program.ts";
import {
  GATEWAY_TRACE_CA_FILE,
  GATEWAY_TRACE_SETTINGS_FILE,
  GatewayTracePluginConflict,
  checkNewTracePluginPolicy,
  gatewayTraceAuthority,
  gatewayTraceDocument,
  type GatewayTraceSettings,
} from "./gateway-tracing.ts";
import {
  createHarnessRuntime,
  type HarnessNamespace as KubernetesNamespaceAddress,
  KubernetesHarnessRuntime,
  ManagedOpenShellHarnessRuntime,
  type HarnessResources,
  type HarnessRuntime,
  WORKLOAD_TERMINATION_TIMEOUT_MS,
} from "./harness/runtime.ts";
import type { ChannelProviderDriver } from "@openclaw-enterprise/contracts";
import { OpenShellSandboxConfigurationFailure } from "../../sandbox/openshell/errors.ts";
import { networkPolicySpecToJson, resolverEgress } from "../../kubernetes/network-policy.ts";
import { podQuotaFull, podQuotaRefusal } from "../../kubernetes/pod-quota.ts";
import {
  KubernetesRequestTimeout,
  unreachableSocketCause,
  unreachableSocketFailure,
} from "../../kubernetes/request.ts";
import {
  assertExecutionAdmission,
  embeddedModelSourceAuth,
  codexProxiesRepositoryBroker,
  codexRepositoryBrokerNetworkProxy,
} from "@openclaw-enterprise/contracts";
import {
  decodeReplacementRuntime,
  encodeReplacementRuntime,
  IMMUTABLE_IMAGE_DIGEST,
  immutableRuntimeImages,
  replacementCompatibility,
  type ReplacementRuntime,
} from "./replacement-runtime.ts";
import type { GatewayRuntimeAuditGrant } from "@openclaw-enterprise/occ";
import {
  requireConfiguration,
  ConfigurationValidationError,
  isManagedPluginId,
} from "@openclaw-enterprise/contracts";
import { rewrittenIpv4Hostname } from "../../../auth/configuration.ts";
import { nativeOpenAiModelSelections } from "../../native-openai-catalog.ts";
import {
  normalizeOpenAiBaseUrl,
  openAiBaseUrlSpellingMessage,
  openAiBaseUrlSpellingProblem,
} from "../../openai-endpoint.ts";
import {
  compareResourceQuantities,
  hasIntegerQuotaPrecision,
  isNonNegativeResourceQuantity,
  resourceQuantityPairProblem,
} from "./resource-quantities.ts";
import {
  asRecord,
  baseUrlRewritesIpv4,
  hasControlCharacter,
  isNonEmptyString,
  isPositiveSafeInteger,
  numericErrorStatus,
  publicCaBundle,
  sha256Hex,
  splitModelRef,
} from "@openclaw-enterprise/utils";
import { createHash, randomBytes, X509Certificate } from "node:crypto";
import { BlockList, isIP } from "node:net";
import { isAbsolute, posix } from "node:path";
import { endsInAddressLabel, gatewayRoutingHostname } from "./gateway-routing-hostname.ts";
import {
  gatewayRoutingSchema,
  type KubernetesGatewayRoutingOptions,
} from "./gateway-routing-schema.ts";
import { managedNamespaceName } from "./namespace-name.ts";
import { isKubernetesNamespaceName, isKubernetesResourceName } from "./resource-name.ts";
import { auditMessageRoute, AUDIT_MESSAGE_SCOPE } from "../../../gateway/audit-message-route.ts";
import {
  MODEL_EGRESS_EXCLUDED_IPV4_CIDRS,
  MODEL_EGRESS_PORT,
  modelEgressWarning,
} from "./model-egress.ts";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import type {
  AppsV1Api,
  BatchV1Api,
  AuthorizationV1Api,
  CoreV1Api,
  DiscoveryV1Api,
  KubernetesObject,
  KubernetesObjectApi,
  NetworkingV1Api,
  VersionApi,
  V1ConfigMap,
  V1EndpointSliceList,
  V1EnvVar,
  V1NetworkPolicyPeer,
  V1NetworkPolicySpec,
  V1ObjectMeta,
  V1DeleteOptions,
  V1ResourceRequirements,
  V1Secret,
  V1ServiceAccount,
  V1Volume,
  V1VolumeMount,
} from "@kubernetes/client-node";
import type {
  ErrorDetail,
  AgentDeploymentDiagnostics,
  AgentRevision,
  AgentNetworkProxy,
  HarnessExecutionMode,
  SandboxHarnessObservation,
  AgentRuntimeContainerStatus,
  AgentRuntimeDescribeOptions,
  AgentRuntimeDescription,
  AgentRuntimeEvent,
  AgentRuntimeLogChunk,
  AgentRuntimeLogRequest,
  AgentRuntimeLogSource,
  AgentRuntimePodStatus,
  RuntimeLogContainerSourceId,
  AgentRuntimeCredentialsInput,
  AgentRuntimeCredentialStatus,
  ComputeAgentProvisioningInput,
  ComputeDriver,
  ReleasedGatewayInspection,
  AgentChatCompletionsResolution,
  ComputeAgentBinding,
  ComputeAgentRevisionBinding,
  ComputePendingReason,
  ComputeReadiness,
  ComputePreflightResult,
  ComputePrepareRevisionFailureDiagnostic,
  ComputeRevisionContext,
  RepositoryWorkerRestartDisposition,
  DriverRegistrationRef,
  SelectedDriverRegistration,
  ConfigurationValidationOptions,
  CredentialAttachmentStatus,
  CredentialDeploymentContext,
  CredentialProxyDriver,
  CredentialSource,
  ExecutionAdmissionRevision,
  WorkspaceSetup,
  Driver,
  HarnessWorkloadRequirements,
  HarnessLaunchDescription,
  HarnessRetainedDirectory,
  HarnessAuthSnapshot,
  PlannedModelAuth,
  SourceProviderPresetId,
  PluginDeploymentWarning,
  ResolvedHarnessAuth,
  RevisionHarnessDescriptor,
  OpenClawConfigurationDocument,
  Namespace,
  NamespaceDeleteResult,
  NamespaceEnsureResult,
  SandboxDriver,
  SandboxHarnessEndpoint,
  SandboxHarnessStatus,
  SandboxEnvironmentVariable,
  SandboxNamespaceContext,
  CredentialDeploymentConfiguration,
  SandboxWorkloadFile,
  SecretBindings,
  LoggingLevel,
  RuntimeDiagnosticCheck,
  RuntimeDiagnosticState,
  RuntimeFailureEvidence,
  RuntimeImage,
  OpenClawConfigurationValue,
} from "@openclaw-enterprise/contracts";
import {
  admittedLoggingLevel,
  credentialSourceMatchesSnapshot,
  revisionCredentialSourceSnapshot,
  startupModelSourceAuth,
  isServiceAccountHarnessAuth,
  normalizeSecretBindings,
} from "@openclaw-enterprise/contracts";
import {
  ActivationFailedError,
  ActivationPendingError,
  agentEntryMessage,
  ComputeGatewaySettingError,
  ConfigurationHarnessError,
  configurationSettingMessage,
  CredentialDeploymentFailedError,
  CredentialSourceRevisionError,
  CredentialWithdrawalRefusedError,
  DEDICATED_OPENCLAW_SANDBOX_REQUIRED,
  DependencyUnavailableError,
  RuntimeDiagnosticsTransportError,
  SandboxRepositoryRecipientUnverifiedError,
  imageReferenceProblem,
  keyedSettingPath,
  KubernetesSecretWriteForbiddenError,
  provisionsDedicatedOpenClaw,
  requireChannelSecretBindings,
  requireOpenClawRoster,
  resolveConfiguredHarnessId,
  ResourceConflictError,
  RuntimeCredentialsForbiddenByClusterError,
  RuntimeLogsForbiddenByClusterError,
  runtimeFailureCause,
  SandboxNamespaceRefusedError,
  SandboxPodQuotaExceededError,
  SandboxWorkspaceSetupRefusedError,
  TransientDependencyError,
  validRuntimeLogFrontierTime,
  waitsOnVariable,
} from "@openclaw-enterprise/occ";
import {
  createKubernetesClientConfiguration,
  createKubernetesObjectClient,
  KubernetesApiUnavailableError,
} from "../../kubernetes/client.ts";
import {
  ADMITTED_WORKSPACE_SETUP_RUNTIME,
  HARNESS_WORKSPACE,
  MANAGED_WORKSPACE,
  requireWorkspaceSetupConfiguration,
  WORKSPACE_SETUP_REFUSED_EXIT_STATUS,
  WORKSPACE_SETUP_RUNTIME,
  workspaceSetupMainEntry,
  workspaceSetupVerifier,
} from "../workspace-setup-runtime.ts";
import { requireHarnessAuthMethod } from "../harness-auth-method.ts";
import { startChannelTimer } from "../channel-preparation-timing.ts";
import { ComputeLifecycleDispatcher, RESERVED_ENVIRONMENT_NAME } from "../lifecycle-hooks.ts";
import { deploymentForRevision } from "../../plugin/managed-catalog.ts";
import {
  managedRuntimePackages,
  requireManagedCredentialRuntime,
} from "../../plugin/managed-runtime.ts";
import {
  validatePlaintextNativeGateway,
  validateRoutableNativeListener,
} from "../native-gateway-transport.ts";
import { validateCodexApprovalPolicySetting } from "../../../gateway/codex-approval-policy.ts";
import {
  enabledChannelProviders,
  OPENCLAW_GATEWAY_PASSWORD,
  requireChannelTopology,
  requireChannelProxyEnvironment,
  requireCodexPlugin,
  refuseInvalidTrustedProxyIdentities,
  refuseKubernetesPluginEntryKeyVariants,
  refuseUnreadablePluginSecretInputs,
  requirePluginSecretInputs,
  type KubernetesHarnessTopology,
  kubernetesHarnessAuthMethods,
  providerWaitsOnVariable,
  requireHarnessCredentialBinding,
  requireSelectedModelProvider,
  requireWorkspaceNodeGatewayPassword,
  requireWorkspaceNodePlugins,
  TRUSTED_PROXY_IDENTITY,
  usesGatewayPasswordEnvironment,
} from "./configuration-rules.ts";
import { managedGatewayConfiguration, validateGatewayToolPolicy } from "../gateway-tool-policy.ts";
import { openClawProgram, type OpenClawProgram } from "../openclaw-program.ts";
import { nodeProgramArguments } from "../node-program.ts";
import { stagedCodexLogin, stagedModelLogin } from "../staged-codex-login.ts";
import { codexGatewayModelConfiguration } from "../codex-model-configuration.ts";
import {
  modelProviderBaseUrl,
  renderKubernetesModelProvider,
  normalizeHarnessSettings,
  savedModelProvider,
  DEFAULT_MODEL_BASE_URL,
  modelProviderReferenceSetting,
  MODEL_PROVIDER_REFERENCE_REQUIREMENT,
  modelProviderConfiguration,
  type ModelProviderConfiguration,
} from "../model-provider.ts";
import {
  DELIBERATE_RESTART_EXIT_STATUS,
  DELIBERATE_RESTART_MESSAGE,
  UNEXPLAINED_EXITS_MESSAGE,
} from "../runtime-startup.ts";
import { failureAfterCleanup, mapPrimaryFailure } from "../cleanup-failure.ts";
import {
  ComputeStopYieldedError,
  computeStopShouldYield,
  computeWorkWaiting,
  currentComputeAbortSignal,
  isYieldingComputeStop,
  withComputeAbortSignal,
  withTenantAccessHint,
} from "../operation-context.ts";
import { unsupportedNativeGatewayAuthFields } from "../../../gateway/auth-fields.ts";
import {
  isWorkspaceNodeDeviceId,
  type GatewayNodeEnrollment,
  type NodeSetupObservation,
} from "../../../gateway/node-enrollment-client.ts";
import {
  PLUGIN_RUNTIME_DIRECTORY,
  PLUGIN_RUNTIME_CODEX_CONFIG,
  PLUGIN_RUNTIME_CODEX_CONFIG_ENVIRONMENT,
  PLUGIN_RUNTIME_MANIFEST,
  PLUGIN_RUNTIME_MANIFEST_ENVIRONMENT,
  PLUGIN_RUNTIME_READY_MARKER,
  PLUGIN_RUNTIME_READY_MARKER_ENVIRONMENT,
  type CodexRepositoryBrokerNetworkPolicy,
  type PluginRuntimeSpec,
  pluginRuntimeEarlierConfigMapData,
  pluginRuntimeSpecForRevision,
  usesNativeCodexPlugins,
} from "../plugin-runtime.ts";
import {
  codexPublicGithubRead,
  PUBLIC_GITHUB_READ_PORT,
  PUBLIC_GITHUB_READ_SKILL,
} from "../../repo/github/public-read/codex.ts";
import {
  EMBEDDED_GATEWAY_OWNER_STARTUP,
  INITIALIZE_EMBEDDED_GATEWAY_OWNER,
} from "../embedded-gateway-owner.ts";
import {
  COMPUTE_AGENT_RUNTIME_ENTRYPOINT,
  COMPUTE_AGENT_WITH_NODE_ENTRYPOINT,
  LEGACY_COMPUTE_CODEX_ENTRYPOINTS,
  type CodexSettings,
  GATEWAY_STOP_TIMEOUT_MS,
  MANAGED_PLUGIN_ENVIRONMENT,
  MANAGED_CONFIGURATION_DIRECTORY,
  NATIVE_HOOK_CREDENTIAL_DIRECTORY,
  RUNTIME_READINESS_PATH,
  RUNTIME_WRAPPER_COMMAND,
  SETUP_WRAPPER_COMMAND,
  gatewayRuntimeEntrypoint,
} from "./runtime-entrypoints.ts";

import {
  pluginRuntimeFiles,
  withImportedPluginMaterial,
  type PluginRuntimeSnapshot,
} from "./imported-plugin-delivery.ts";
import {
  REPOSITORY_MATERIAL_GENERATION,
  repositoryMaterialCurrent,
  repositoryMaterialSpec,
  repositoryMaterialDeployment,
  type RepositoryMaterialSpec,
  type ResolvedRepositoryMaterialSpec,
} from "./repository-material.ts";
import {
  reconcilePreparedRepositoryIngress,
  type PreparedRepositoryIngressOwner,
} from "./repository-compute-ingress.ts";
import {
  RepositoryMaterialStore,
  completeKubernetesList,
  type RepositoryMaterialOwner,
} from "./repository-material-store.ts";
import {
  NETWORK_PROFILE_LABEL,
  ORDINARY_NETWORK_PROFILE,
  PROVIDER_FENCED_NETWORK_PROFILE,
  type NetworkProfile,
  ordinaryNetworkPolicySelector,
  profileNetworkPolicySelector,
  withoutNetworkProfile,
} from "./resources/network.ts";
import {
  BOX_SKILLS_DIRECTORY,
  copyImageSkills,
  includeDirectCredentialSkill,
  includeRepositoryRestSkill,
  REPOSITORY_CLIENT_BIN,
  repositoryNativeConfiguration,
  repositoryRestSkillConfiguration,
  usesBoxRepositoryRestSkill,
  withoutBundledSkills,
} from "./repository-native-configuration.ts";
import {
  githubPullRequestCreationRequest,
  isGitHubApiReadRequest,
  isGitHubIssueCreationRequest,
} from "../../repo/github/access/registry.ts";
import { harnessWorkspacePreparationScript } from "./harness/workspace-preparation.ts";
import {
  PLUGIN_RUNTIME_STATUS_PATH,
  PLUGIN_RUNTIME_STATUS_PORT,
  RUNTIME_DIAGNOSTICS_PATH,
  RUNTIME_IMAGE_PATH,
  RUNTIME_STATUS_PATH,
  readPrivateStatusProxy,
  type PrivateStatusPath,
} from "./private-status-proxy.ts";
import { collectDeploymentChecks } from "./deployment-diagnostics.ts";

export { harnessWorkspacePreparationScript } from "./harness/workspace-preparation.ts";
export { PLUGIN_RUNTIME_STATUS_PORT } from "./private-status-proxy.ts";

type KubernetesRecord = Record<string, unknown>;
type ManagedResourceKind =
  | "Namespace"
  | "ConfigMap"
  | "ServiceAccount"
  | "Service"
  | "ResourceQuota"
  | "LimitRange"
  | "PersistentVolumeClaim"
  | "Deployment"
  | "NetworkPolicy"
  | "HTTPRoute"
  | "SecurityPolicy";
type ReadableResourceKind = ManagedResourceKind | "Pod" | "Secret" | "Job";

// A Configuration setting the caller owns, refused at save or admission: HTTP returns the
// message, which names the setting and what is accepted.
const callerSettingError = (setting: string, requirement: string) =>
  new ConfigurationHarnessError(configurationSettingMessage(setting, requirement));

// The same rule refused in preparation, where the message reaches only diagnostics.
const preparationSettingError = (setting: string, requirement: string) =>
  new ConfigurationFailure(configurationSettingMessage(setting, requirement));

// Initial workspace files land in the managed workspace; a dedicated Harness also mounts that
// storage at its working directory.
const kubernetesSetupWorkspaces = (mode: "embedded" | "dedicated"): readonly string[] =>
  mode === "dedicated" ? [MANAGED_WORKSPACE, HARNESS_WORKSPACE] : [MANAGED_WORKSPACE];

export interface KubernetesWorkloadPeer {
  readonly namespace: string;
  readonly podLabels: Readonly<Record<string, string>>;
}

export type { KubernetesGatewayRoutingOptions } from "./gateway-routing-schema.ts";

export type {
  AgentRuntimeCredentialsInput,
  AgentRuntimeCredentialStatus,
} from "@openclaw-enterprise/contracts";

interface KubernetesApiClients {
  readonly version: VersionApi;
  readonly core: CoreV1Api;
  readonly apps: AppsV1Api;
  readonly batch: BatchV1Api;
  readonly authorization: AuthorizationV1Api;
  readonly discovery: DiscoveryV1Api;
  readonly networking: NetworkingV1Api;
  readonly objects: KubernetesObjectApi;
  /** The selected API server URL, named when the server is unreachable. */
  readonly server?: string;
}

export const MINIMUM_KUBERNETES_VERSION = "1.35.0";
const MINIMUM_KUBERNETES_VERSION_PARTS = [1, 35, 0] as const;
/** The profile-free workspace-node selector written before explicit network
 * profiles. Namespaces provisioned before the upgrade keep it. */
const LEGACY_WORKSPACE_NODE_POLICY_SELECTOR: {
  readonly matchLabels: Readonly<Record<string, string>>;
} = { matchLabels: { "openclaw.dev/workload-role": "agent" } };
/** Every Agent-scoped NetworkPolicy name agentNetworkPolicies and
 * pluginStatusNetworkPolicies can write (each gets the Agent's suffix), plus
 * `allow-workspace-node-gateway`, which earlier controllers wrote: listing it
 * lets activation delete that copy (finding 1127). */
const AGENT_NETWORK_POLICY_NAMES = Object.freeze([
  "allow-gateway-agent",
  "allow-gateway-workspace-node",
  "allow-workspace-node-gateway",
  "allow-agent-runtime",
  "allow-plugin-status-proxy",
  "allow-plugin-status-agent",
  "allow-plugin-status-gateway",
]);

interface LifecycleOwnerSelection {
  readonly driver: Driver;
  readonly capability: Driver["capability"];
  readonly id: string;
  readonly implementation: string;
}

function lifecycleOwnerSelection(drivers: readonly Driver[]): readonly LifecycleOwnerSelection[] {
  return Object.freeze(
    drivers.map((driver) =>
      Object.freeze({
        driver,
        capability: driver.capability,
        id: driver.id,
        implementation: driver.implementation,
      }),
    ),
  );
}

function sameLifecycleOwners(
  current: readonly LifecycleOwnerSelection[],
  drivers: readonly Driver[],
): boolean {
  return (
    current.length === drivers.length &&
    current.every((selected, index) => {
      const driver = drivers[index];
      return (
        selected.driver === driver &&
        selected.capability === driver.capability &&
        selected.id === driver.id &&
        selected.implementation === driver.implementation
      );
    })
  );
}

function kubernetesVersion(value: unknown): {
  readonly normalized: string;
  readonly parts: readonly [number, number, number];
} {
  if (typeof value !== "string") {
    throw new Error("The Kubernetes version preflight returned invalid data.");
  }
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(value);
  if (match === null) {
    throw new Error("The Kubernetes version preflight returned invalid data.");
  }
  const parts = match.slice(1, 4).map(Number) as [number, number, number];
  if (!parts.every(Number.isSafeInteger)) {
    throw new Error("The Kubernetes version preflight returned invalid data.");
  }
  return { normalized: parts.join("."), parts };
}

function versionIsOlder(
  candidate: readonly [number, number, number],
  minimum: readonly [number, number, number],
): boolean {
  for (const [index, value] of candidate.entries()) {
    if (value !== minimum[index]) {
      return value < minimum[index]!;
    }
  }
  return false;
}

interface KubernetesScratchVolume {
  readonly namespaceId: string;
  readonly agentId: string;
  readonly namespace: string;
  readonly claimName: string;
  readonly claimUid: string;
}

function scratchVolume(value: unknown): KubernetesScratchVolume {
  const record = asRecord(value);
  const fields = ["namespaceId", "agentId", "namespace", "claimName", "claimUid"];
  if (
    record === undefined ||
    Object.keys(record).length !== fields.length ||
    fields.some(
      (key) =>
        typeof record[key] !== "string" ||
        record[key].trim() !== record[key] ||
        record[key].length === 0 ||
        record[key].length > 253 ||
        !/^[\x21-\x7e]+$/.test(record[key]),
    ) ||
    !isKubernetesNamespaceName(record.namespace as string) ||
    !isKubernetesResourceName(record.claimName as string) ||
    /^(?:workspace|gateway-state)-[a-f0-9]{12}$/.test(record.claimName as string)
  ) {
    throw new ConfigurationFailure(
      "Scratch volume requires exact Agent and Namespace scope and a separate PVC name and UID.",
    );
  }
  return record as unknown as KubernetesScratchVolume;
}

export interface KubernetesComputeDriverOptions {
  readonly podIdentity?: "admission";
  readonly stockTenantAdmission?: {
    readonly namespaceId: string;
    readonly namespaceName: string;
    readonly namespaceUid: string;
    readonly policyVersion: "v1.36";
  };
  readonly authentication:
    | { readonly mode: "inCluster" }
    | { readonly mode: "kubeconfig"; readonly kubeconfigPath: string; readonly context: string };
  readonly executionCluster?: {
    readonly authentication: KubernetesComputeDriverOptions["authentication"];
    readonly harnessRouting: KubernetesGatewayRoutingOptions & { readonly hostname: string };
    readonly network: {
      readonly dns: KubernetesWorkloadPeer;
      readonly harnessEndpointCidrs: readonly string[];
      readonly gatewayEndpointCidrs: readonly string[];
      readonly pluginStatusProxySourceCidrs: readonly string[];
    };
    readonly caBundle?: string;
  };
  readonly images: {
    readonly gateway: string;
    readonly gatewayManifestBase64?: string;
    readonly agent: string;
    readonly requireImmutableDigest: boolean;
  };
  readonly resources: {
    readonly gateway: V1ResourceRequirements;
    readonly agent: V1ResourceRequirements;
    readonly namespace: {
      readonly quota: Readonly<Record<string, string>>;
      readonly containerDefaults: V1ResourceRequirements;
    };
  };
  readonly network: {
    readonly dns: KubernetesWorkloadPeer;
    readonly gatewayPort: number;
    readonly excludedCidrs?: readonly string[];
    readonly gatewayTrustedProxyCidrs: readonly string[];
    readonly gatewayClients?: readonly KubernetesWorkloadPeer[];
    readonly pluginStatusProxySourceCidrs?: readonly string[];
    readonly repositoryCredentials?: KubernetesWorkloadPeer & { readonly port: number };
    /** Private ClusterIP of the credential-free reader in this execution cluster. */
    readonly publicGithubRead?: KubernetesWorkloadPeer & { readonly address: string };
    /** Exact provider ingress used only when the selected Sandbox owns Harness transport. */
    readonly providerHarness?:
      | (KubernetesWorkloadPeer & {
          readonly mode?: "fixed";
          readonly address: string;
          readonly port: number;
        })
      | { readonly mode: "namespace"; readonly port: number };
  };
  readonly servicePrincipalCredentials:
    | { readonly mode: "disabled" }
    | {
        readonly mode: "projectedServiceAccountToken";
        readonly audience: string;
        readonly expirationSeconds: number;
      };
  readonly runtime?: {
    readonly scratchVolumes?: readonly KubernetesScratchVolume[];
    readonly transportSecretPrefix: string;
    readonly gatewayStorageClassName: string;
    readonly gatewayStorageSizeGiB?: number;
    readonly nativeOpenClawSessionCapacity?: number;
    readonly nodeSelector?: Readonly<Record<string, string>>;
    readonly gatewayNodeSelector?: Readonly<Record<string, string>>;
    readonly codexSeccompProfile?: string;
    /** Installation-owned OpenAI-compatible provider shared by supported Harnesses. */
    readonly modelProvider?: ModelProviderConfiguration;
    readonly channelEgress?: ChannelEgressOptions;
  };
  readonly gatewayRouting?: KubernetesGatewayRoutingOptions;
}

interface ManagedKubernetesObject<Kind extends ReadableResourceKind = ManagedResourceKind>
  extends
    KubernetesObject,
    Pick<V1ConfigMap, "binaryData" | "data" | "immutable">,
    Pick<V1Secret, "type">,
    Pick<V1ServiceAccount, "automountServiceAccountToken"> {
  readonly apiVersion: string;
  readonly kind: Kind;
  readonly metadata: V1ObjectMeta & { readonly name: string };
  readonly spec?: KubernetesRecord;
  readonly status?: KubernetesRecord;
}

type GatewayWithdrawal = (resource: ManagedKubernetesObject) => boolean | Promise<boolean>;

interface ReconcilePrecondition {
  // The Service whose selector determined the write. Null means a confirmed 404.
  readonly gatewayService?: ManagedKubernetesObject<"Service"> | null;
  readonly validateConfigMapData?: (data: Readonly<Record<string, string>>) => void;
  readonly serviceSelector?: Readonly<Record<string, string>>;
  readonly authorizePlatform?: ComputeRevisionContext["authorizePlatform"];
  readonly gatewayStartupCredentials?: ComputeRevisionContext["gatewayStartupCredentials"];
  readonly networkProxyCredential?: ComputeRevisionContext["networkProxyCredential"];
}

interface Ownership {
  readonly namespaceId: string;
  readonly agentId?: string;
  readonly serviceAccountId?: string;
  readonly servicePrincipalId?: string;
  readonly revisionId?: string;
}

type GatewayRuntimeAuditCredential = GatewayRuntimeAuditGrant & { readonly tokenDigest: string };

interface GatewayRuntimeAuditEnrollment {
  register(
    grant: GatewayRuntimeAuditCredential,
    replay: { readonly endpoint: string; readonly replayVerifier: string },
  ): Promise<void>;
  /** Revoke the revision's grant, whatever token it holds. */
  remove(grant: GatewayRuntimeAuditGrant): Promise<void>;
  exists(grant: GatewayRuntimeAuditGrant): Promise<boolean>;
}

interface GatewayRuntimeAuditTarget {
  readonly endpoint: string;
  readonly caBundle: string;
  readonly peer: KubernetesWorkloadPeer & { readonly port: "runtime-audit" };
}

interface GatewayConfigurationSnapshot {
  readonly hasSystemPrompt: boolean;
  readonly extensions: readonly GatewayExtensionDescriptor[];
  readonly hasConfiguredSecretBindings: boolean;
  readonly name: string;
  readonly revision: number;
  readonly revisionId: string;
  readonly gatewayManagedMode: boolean;
  readonly inspectedWorkspace?: true;
  readonly usesGatewayPasswordEnv: boolean;
  readonly usesWritableNativeAdminConfig: boolean;
  readonly annotations: Readonly<Record<string, string>>;
  readonly loggingLevel: LoggingLevel;
  readonly workspaceNodeId?: string;
  /** Agent-scoped ConfigMap that delivers workspaceNodeId to a dedicated Codex Gateway. */
  readonly workspaceNodeBinding?: string;
  readonly harnessNamespace?: KubernetesNamespaceAddress;
  readonly workspace: unknown;
  readonly nativeWorkerProfile?: string;
  readonly nativeWorkerNodeId?: string;
  /** The skill list names the Box Pod's skills copy, so the Gateway Pod makes it too. */
  readonly boxSkills?: true;
}

interface SecretEnvironmentProjection {
  readonly name: string;
  readonly namespaceId: string;
  readonly agentId: string;
  readonly backendRef: {
    readonly namespaceName: string;
    readonly name: string;
    readonly key: string;
    readonly uid: string;
  };
}

interface GatewaySecretEnvironmentProjection {
  readonly name: string;
  readonly backendRef: Pick<SecretEnvironmentProjection["backendRef"], "name" | "key">;
}

interface GatewayProgram {
  readonly kind: "gateway";
}

interface DeploymentInput {
  readonly program: GatewayProgram | HarnessProgram;
  readonly node?: HarnessNode | undefined;
  readonly name: string;
  readonly ownership: Ownership;
  readonly namespace: KubernetesNamespaceAddress;
  readonly images: { readonly runtime: string; readonly workspaceSetup: string };
  readonly serviceAccountName: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly loggingLevel: LoggingLevel;
  readonly configuration?: GatewayConfigurationSnapshot | undefined;
  readonly embedded?: boolean | undefined;
  readonly workloadServicePrincipalId?: string | undefined;
  readonly harnessAuth?: PreparedHarnessAuth | undefined;
  readonly enabledChannels?: PreparedChannelRouting | undefined;
  readonly secretEnvironment?: readonly GatewaySecretEnvironmentProjection[] | undefined;
  readonly pluginRuntime?: PluginRuntimeSnapshot | undefined;
  readonly pluginWarnings?: readonly PluginDeploymentWarning[] | undefined;
  readonly workspaceSetup?: WorkspaceSetup | undefined;
  readonly repositoryMaterial?: ResolvedRepositoryMaterialSpec | undefined;
  readonly providerEndpoint?: SandboxHarnessEndpoint | undefined;
  readonly runtimeAuditCredentialId?: string | undefined;
  readonly gatewayTracing?: { readonly authority: string; readonly hasPrivateCa: boolean };
  readonly scratch?: KubernetesScratchVolume | undefined;
}

const PROXY_CODEX_LAUNCH = "explicit-proxy-codex-launch:v1:";
const LEGACY_OPENSHELL_CODEX_LAUNCH = "openshell-codex-launch:v1:";
const OPENSHELL_CODEX_LAUNCH = "openshell-codex-launch:v2:";
const CODEX_LAUNCH_PREFIXES = [
  OPENSHELL_CODEX_LAUNCH,
  LEGACY_OPENSHELL_CODEX_LAUNCH,
  PROXY_CODEX_LAUNCH,
];
const MANAGED_OPENSHELL_ADMISSION_PREFIX = "openshell-managed:v1:";

function needsNativePluginFiles(revision: Readonly<AgentRevision>) {
  return (
    usesNativeCodexPlugins(revision) &&
    Object.values(revision.plugins?.plugins ?? {}).some(({ enabled }) => enabled)
  );
}

// The local Codex installer runs before readiness. Hosted selection status uses a separate protocol.
function statusPluginSelections(revision: AgentRevision) {
  return usesNativeCodexPlugins(revision) ? {} : (revision.plugins?.plugins ?? {});
}

interface PluginRuntimeStatus {
  readonly revisionId: string;
  readonly container: "agent" | "gateway";
  readonly startupId: string;
  readonly podUid: string;
  readonly phase: "starting" | "ready";
  readonly successfulPluginIds: readonly string[];
  readonly failures: readonly PluginDeploymentWarning[];
}

interface PrivateStatusReadback {
  readonly status: unknown;
  readonly podUid: string;
  readonly containerId: string | undefined;
}

/**
 * A gateway setting in the caller's own Configuration that Kubernetes Compute cannot
 * provision. It names the setting's path and what is accepted, never the submitted value.
 * Deployment admission and provisioning validation report it to the caller as a
 * ComputeGatewaySettingError; preparation treats it as any other ConfigurationFailure.
 */
class GatewaySettingFailure extends ConfigurationFailure {
  readonly setting: string;
  readonly requirement: string;

  constructor(setting: string, requirement: string) {
    super(`Configuration setting ${setting} ${requirement}.`);
    this.setting = setting;
    this.requirement = requirement;
  }
}

type KubernetesPreparationStage =
  | "prepare_revision"
  | "workspace_setup"
  | "gateway_configuration"
  | "gateway_routing"
  | "repository_material"
  | "gateway_config_map"
  | "plugin_runtime"
  | "gateway_service_account"
  | "gateway_network_policy"
  | "harness_workspace_claim"
  | "gateway_private_state_claim"
  | "harness_auth"
  | "gateway_secret_environment"
  | "gateway_channel_network_policy"
  | "gateway_workspace_node_binding"
  | "gateway_runtime_audit"
  | "gateway_deployment"
  | "gateway_service"
  | "gateway_route"
  | "sandbox_provision";

class KubernetesPreparationFailure extends Error {
  readonly stage: KubernetesPreparationStage;

  constructor(stage: KubernetesPreparationStage, cause: unknown) {
    super("Kubernetes revision preparation failed.", { cause });
    this.name = "KubernetesPreparationFailure";
    this.stage = stage;
  }
}

const kubernetesPreparationStages = new WeakMap<object, KubernetesPreparationStage>();

function preparationFailure(
  error: unknown,
  depth = 0,
): { readonly stage: KubernetesPreparationStage; readonly error: unknown } {
  if (depth > 4) {
    return { stage: "prepare_revision", error };
  }
  if ((typeof error === "object" && error !== null) || typeof error === "function") {
    const stage = kubernetesPreparationStages.get(error);
    if (stage !== undefined) {
      return { stage, error };
    }
  }
  if (error instanceof KubernetesPreparationFailure) {
    return { stage: error.stage, error: error.cause };
  }
  if (error instanceof AggregateError) {
    for (const nested of error.errors) {
      const failure = preparationFailure(nested, depth + 1);
      if (failure.stage !== "prepare_revision") {
        return failure;
      }
    }
  }
  // A request timeout is the failure itself. Its cause is whatever the in-flight call threw once
  // the deadline lapsed, usually the deadline's DOMException (finding 1386). Another
  // dependency's transient failure, such as the Agent Gateway's, is classified already: its
  // cause is that dependency's socket error, not a Kubernetes API failure (finding 1391).
  const cause = asRecord(error)?.cause;
  return cause === undefined ||
    error instanceof KubernetesRequestTimeout ||
    nonKubernetesTransientFailure(error)
    ? { stage: "prepare_revision", error }
    : preparationFailure(cause, depth + 1);
}

/**
 * A transient failure of a dependency other than the Kubernetes API. A Kubernetes API one
 * keeps the walk going: its cause is the API failure, whose status the diagnostic reports.
 */
function nonKubernetesTransientFailure(error: unknown): error is TransientDependencyError {
  return error instanceof TransientDependencyError && error.dependency !== "kubernetes_api";
}

/** The worker's bound on a diagnostic message: at most 256 printable characters. */
function diagnosticMessage(message: string): boolean {
  return message.length <= 256 && !hasControlCharacter(message);
}

function preparationFailureDiagnostic(error: unknown): ComputePrepareRevisionFailureDiagnostic {
  const failure = preparationFailure(error);
  const cause = privateWriteEvidence(failure.error) ?? failure.error;
  if (cause instanceof CredentialDeploymentFailedError) {
    return {
      code: cause.code,
      stage: failure.stage,
      errorClass: "CredentialDeploymentFailedError",
    };
  }
  if (cause instanceof CredentialSourceRevisionError) {
    return {
      code: cause.code,
      stage: failure.stage,
      errorClass: "CredentialSourceRevisionError",
      ...(cause.code === "GATEWAY_CREDENTIAL_DELIVERY_REFUSED" &&
      cause.message === GATEWAY_SECRET_LIMIT_MESSAGE
        ? { message: GATEWAY_SECRET_LIMIT_MESSAGE }
        : {}),
    };
  }
  if (cause instanceof OpenShellSandboxConfigurationFailure && cause.diagnosticCode !== undefined) {
    return {
      code: cause.diagnosticCode,
      stage: failure.stage,
      errorClass: "OpenShellSandboxConfigurationFailure",
    };
  }
  if (cause instanceof ChannelPublicEgressPolicyConflict) {
    return {
      code: "KUBERNETES_PREPARATION_FAILED",
      stage: failure.stage,
      errorClass: "ChannelPublicEgressPolicyConflict",
      message: cause.operatorMessage(),
    };
  }
  const status = numericErrorStatus(cause);
  if (nonKubernetesTransientFailure(cause)) {
    // The code names the dependency (AGENT_GATEWAY_UNAVAILABLE); the message is the
    // controller's own text, kept only while the worker would accept it: a message it
    // refuses would drop the whole diagnostic.
    return {
      code: cause.code,
      stage: failure.stage,
      errorClass: "TransientDependencyError",
      ...(diagnosticMessage(cause.message) ? { message: cause.message } : {}),
    };
  }
  if (cause instanceof RevisionGatewayConfigurationError) {
    // The log Collector exports only the code. Keep the deployment's code so
    // exported prepare-failed events stay distinct from retryable configuration errors.
    return {
      code: cause.code,
      stage: failure.stage,
      // The same class the worker's completion logs as its cause.
      errorClass: "RevisionGatewayConfigurationError",
      message: cause.message,
    };
  }
  if (cause instanceof ConfigurationFailure || cause instanceof ConfigurationHarnessError) {
    return {
      code: "KUBERNETES_CONFIGURATION_INVALID",
      stage: failure.stage,
      errorClass:
        cause instanceof ConfigurationHarnessError
          ? "ConfigurationHarnessError"
          : "ConfigurationFailure",
      message: cause.message,
    };
  }
  if (cause instanceof RevisionSnapshotConflict) {
    // The log Collector exports only the code. A changed snapshot keeps the deployment's
    // code, so an exported event does not read as a foreign object to remove.
    return {
      code: cause.code,
      stage: failure.stage,
      // The same class the worker's completion logs as its cause.
      errorClass: "RevisionSnapshotConflict",
      message: cause.message,
    };
  }
  if (cause instanceof OwnershipFailure) {
    return {
      code: "KUBERNETES_OWNERSHIP_CONFLICT",
      stage: failure.stage,
      errorClass: "OwnershipFailure",
      message: cause.message,
    };
  }
  if (cause instanceof KubernetesRequestTimeout) {
    return {
      code: "KUBERNETES_API_TIMEOUT",
      stage: failure.stage,
      errorClass: "KubernetesRequestTimeout",
      message: cause.message,
    };
  }
  if (cause instanceof KubernetesApiUnavailableError || unreachableSocketFailure(cause)) {
    return {
      code: "KUBERNETES_API_UNAVAILABLE",
      stage: failure.stage,
      errorClass: "KubernetesApiUnavailableError",
      message: "The Kubernetes API server is unreachable.",
    };
  }
  if (status !== undefined) {
    return {
      code:
        status === 429 || status >= 500 ? "KUBERNETES_API_UNAVAILABLE" : "KUBERNETES_API_REJECTED",
      stage: failure.stage,
      errorClass: "KubernetesApiError",
      message: "The Kubernetes API rejected revision preparation.",
      status,
    };
  }
  if (cause instanceof DependencyUnavailableError) {
    return {
      code: "KUBERNETES_DEPENDENCY_UNAVAILABLE",
      stage: failure.stage,
      errorClass: "DependencyUnavailableError",
      message: cause.message,
    };
  }
  return {
    code: "KUBERNETES_PREPARATION_FAILED",
    stage: failure.stage,
    errorClass: "KubernetesPreparationFailure",
    message: "Kubernetes revision preparation failed.",
  };
}

/**
 * What a private Secret write keeps of a Kubernetes API failure: the HTTP status and Status
 * reason, or the socket code. The client error stays behind, because its message, body and
 * request can echo the private data that was written.
 */
class KubernetesApiFailureEvidence extends Error {
  // Named like the client error's HTTP status and a socket error's code, so the
  // existing classifiers read the evidence unchanged.
  readonly code: number | string;
  readonly reason: string | undefined;

  constructor(code: number | string, reason?: string) {
    super(
      typeof code === "string"
        ? `The Kubernetes API was unreachable (${code}).`
        : `The Kubernetes API answered HTTP ${code}${reason === undefined ? "" : ` (${reason})`}.`,
    );
    this.name = "KubernetesApiFailureEvidence";
    this.code = code;
    this.reason = reason;
  }
}

/**
 * The bounded Status body of a Kubernetes API answer. The client keeps an error
 * answer's body as its JSON text.
 */
function kubernetesStatus(error: unknown): Record<string, unknown> | undefined {
  const body = asRecord(error)?.body;
  let status: unknown = body;
  if (typeof body === "string" && body.length <= 65_536) {
    try {
      status = JSON.parse(body);
    } catch {
      return undefined;
    }
  }
  return asRecord(status);
}

function kubernetesStatusReason(error: unknown): string | undefined {
  const reason = kubernetesStatus(error)?.reason;
  return typeof reason === "string" && /^[A-Za-z]{1,64}$/u.test(reason) ? reason : undefined;
}

function initialContainerLogUnavailable(error: unknown, pod: unknown, container: string): boolean {
  const statuses = asRecord(asRecord(pod)?.status)?.containerStatuses;
  const current = findContainerStatus(statuses, container);
  const reason = asRecord(asRecord(current?.state)?.waiting)?.reason;
  if (
    (reason !== "PodInitializing" && reason !== "ContainerCreating") ||
    current?.restartCount !== 0 ||
    isNonEmptyString(current.containerID) ||
    asRecord(asRecord(current.lastState)?.terminated) !== undefined
  ) {
    return false;
  }
  const status = kubernetesStatus(error);
  return (
    status?.code === 400 &&
    status.reason === "BadRequest" &&
    status.message ===
      `container "${container}" in pod "${asRecord(asRecord(pod)?.metadata)?.name}" is waiting to start: ${reason}`
  );
}

function kubernetesApiFailureEvidence(
  error: unknown,
): KubernetesApiFailureEvidence | KubernetesRequestTimeout | undefined {
  const socket = unreachableSocketCause(error);
  if (socket === "timeout") {
    return new KubernetesRequestTimeout("Kubernetes API request timed out.");
  }
  if (socket !== undefined) {
    return new KubernetesApiFailureEvidence(socket);
  }
  const status = numericErrorStatus(error);
  return status === undefined
    ? undefined
    : new KubernetesApiFailureEvidence(status, kubernetesStatusReason(error));
}

/**
 * The error a failed private Secret write raises in place of the client error: a transient
 * Kubernetes API failure stays transient, so the worker waits within the deadline instead of
 * spending its attempt budget; a 403 is a refusal that no retry clears (an RBAC grant, an
 * admission policy or a ResourceQuota), so the worker fails the deployment at once (finding
 * 1770); anything else becomes `message`. Each keeps only sanitized API evidence as its cause.
 */
function privateWriteFailure(message: string, error: unknown): Error {
  const evidence = kubernetesApiFailureEvidence(error);
  const transient = evidence === undefined ? undefined : transientKubernetesFailure(evidence);
  if (transient instanceof TransientDependencyError) {
    return transient;
  }
  const failure =
    evidence instanceof KubernetesApiFailureEvidence && evidence.code === 403
      ? new KubernetesSecretWriteForbiddenError()
      : new DependencyUnavailableError(message);
  if (evidence !== undefined) {
    failure.cause = evidence;
  }
  return failure;
}

/**
 * The sanitized API evidence beneath a private Secret write's own error, if any. The
 * preparation stage tags that outer error, so the cause walk in preparationFailure stops
 * there and never reaches the evidence by itself.
 */
function privateWriteEvidence(
  error: unknown,
): KubernetesApiFailureEvidence | KubernetesRequestTimeout | undefined {
  const cause = asRecord(error)?.cause;
  return (error instanceof TransientDependencyError ||
    error instanceof DependencyUnavailableError) &&
    (cause instanceof KubernetesApiFailureEvidence || cause instanceof KubernetesRequestTimeout)
    ? cause
    : undefined;
}

/**
 * Names a Kubernetes API failure that clears by itself, so the worker retries
 * it within the deployment deadline instead of spending its attempt budget: a
 * request that timed out or never reached the API server, or an answer of 429
 * or 5xx. Other errors, including a lost claim, pass through unchanged.
 */
function transientKubernetesFailure(error: unknown): unknown {
  if (error instanceof TransientDependencyError) {
    return error;
  }
  if (unreachableSocketFailure(error)) {
    const timedOut = error instanceof KubernetesRequestTimeout;
    return new TransientDependencyError(
      "kubernetes_api",
      timedOut ? "timeout" : "unreachable",
      timedOut ? "A Kubernetes API request timed out." : "The Kubernetes API was unreachable.",
      { cause: error },
    );
  }
  const status = numericErrorStatus(error);
  if (status === 429 || (status !== undefined && status >= 500 && status <= 599)) {
    return new TransientDependencyError(
      "kubernetes_api",
      "unavailable",
      `The Kubernetes API answered HTTP ${status}.`,
      { cause: error },
    );
  }
  return error;
}

function unreachableKubernetesApi(server: string | undefined, error: unknown): unknown {
  if (server === undefined || !unreachableSocketFailure(error)) {
    return error;
  }
  return new KubernetesApiUnavailableError(server, { cause: error });
}

const REPOSITORY_BROKER_CA_ENVIRONMENT = [
  "SSL_CERT_FILE",
  "GIT_SSL_CAINFO",
  "NODE_EXTRA_CA_CERTS",
] as const;
const REPOSITORY_BROKER_CA_BUNDLE = "ca-bundle.pem";

function repositoryBrokerPublicCaPath(
  material: ResolvedRepositoryMaterialSpec,
): string | undefined {
  const withCa = material.bindings.filter((binding) => Object.hasOwn(binding.files, "ca.pem"));
  if (withCa.length === 0) {
    return undefined;
  }
  if (
    withCa.length !== material.bindings.length ||
    withCa.some((binding) => binding.files["ca.pem"] !== withCa[0]?.files["ca.pem"])
  ) {
    throw new ConfigurationFailure(
      "Repository credential broker CA material must be present and identical for every binding.",
    );
  }
  return `${withCa[0]?.directory}/${REPOSITORY_BROKER_CA_BUNDLE}`;
}

function repositoryBrokerCaVariables(
  environment: readonly { readonly name: string }[],
  material: ResolvedRepositoryMaterialSpec | undefined,
): readonly { readonly name: string; readonly value: string }[] {
  const caPath = material === undefined ? undefined : repositoryBrokerPublicCaPath(material);
  if (caPath === undefined) {
    return [];
  }
  const conflict = environment.find(({ name }) =>
    REPOSITORY_BROKER_CA_ENVIRONMENT.some((variable) => variable === name),
  );
  if (conflict !== undefined) {
    throw new ConfigurationFailure(
      `Repository credential broker CA delivery cannot replace explicit ${conflict.name} environment configuration.`,
    );
  }
  return REPOSITORY_BROKER_CA_ENVIRONMENT.map((name) => ({ name, value: caPath }));
}

interface RuntimeCredentialSecretSpec {
  readonly name: string;
  readonly keys: readonly string[];
}

interface TargetedKubernetesResource {
  readonly namespace: KubernetesNamespaceAddress;
  readonly resource: ManagedKubernetesObject;
}

/** How preparation widens Agent-scoped policies while another revision serves. */
interface AgentPolicyPreparation {
  readonly anyRevision?: boolean;
  readonly unprofiledGateway?: boolean;
  /** A provisioned inbound Harness must have a reachable candidate before cutover. */
  readonly requireHarnessPeer?: boolean;
  /** The serving predecessor, whose Sandbox keeps its workspace-node peer. */
  readonly predecessorRevisionId?: string;
}

interface RuntimeCredentialContext {
  readonly namespaceId: string;
  readonly namespace: KubernetesNamespaceAddress;
  readonly agentId: string;
  readonly suffix: string;
  readonly ownership: Ownership;
  readonly transport: RuntimeCredentialSecretSpec;
  readonly gatewayPassword?: RuntimeCredentialSecretSpec;
}

interface PreparedHarnessAuth {
  readonly startupEnvironment?: string;
  readonly loginMode: HarnessWorkloadRequirements["loginMode"];
  readonly environment: readonly V1EnvVar[];
}

// Box computes the verifier from the revision-owned transport Secret. Its
// renderer omits that reference from the Pod and retains it in trusted inputs
// so Credential Proxy can authenticate read-only diagnostics.
function computeTransportVerifier(
  revision: Readonly<AgentRevision>,
  sandbox: string | undefined,
): boolean {
  return (
    ((revision.credentialDeployment !== undefined && sandbox !== "strands-box") ||
      sandbox === "openshell") &&
    (revision.harness.id === "codex" || revision.harness.id === "openclaw")
  );
}

function retainedBoxDeployment(
  revision: Readonly<AgentRevision>,
  sandboxId: string,
): CredentialDeploymentConfiguration {
  return {
    configurationId: revision.configurationId,
    targetRef: {
      namespaceId: revision.namespaceId,
      agentId: revision.agentId,
      revisionId: revision.id,
      sandboxId,
    },
  };
}

// Only managed delivery checks a requested destination against the Source policy.
// Startup copies use the provider selected by the Installation.
function allowsModelProviderOverride(
  harness: RevisionHarnessDescriptor,
  auth: HarnessAuthSnapshot,
) {
  return (
    harness.mode === "dedicated" &&
    auth.method === "credential_source" &&
    auth.startup === undefined
  );
}

/** One rendering step; neither credential values nor backend lookups belong here. */
function prepareHarnessAuth(
  revision: Readonly<AgentRevision>,
  resolvedAuth: ResolvedHarnessAuth,
  stagedName: string,
): PreparedHarnessAuth {
  const { harness, configuration } = revision;
  const secret = (
    name: string,
    reference: { readonly name: string; readonly key: string },
  ): V1EnvVar => ({
    name,
    valueFrom: { secretKeyRef: { name: reference.name, key: reference.key } },
  });
  const environment: V1EnvVar[] = [];
  const model = startupModelSourceAuth(harness, resolvedAuth);
  if (model?.startup) {
    const { loginMode } = model.startup;
    const key =
      loginMode === "codex_pat"
        ? CODEX_ACCESS_TOKEN
        : harnessModelAuthentication(configuration).environmentName;
    environment.push(secret(key, { name: stagedName, key }), {
      name: "CODEX_LOGIN_MODE",
      value: loginMode,
    });
    return { loginMode, environment, startupEnvironment: key };
  }
  if (embeddedModelSourceAuth(harness, resolvedAuth)) {
    // The Gateway's revision Secret supplies the same provider environment as an API key.
    return { loginMode: "api_key", environment };
  } else if (
    resolvedAuth.method === "credential_source" &&
    harness.mode === "dedicated" &&
    (harness.id === "codex" || harness.id === "openclaw")
  ) {
    const selected = harnessModelAuthentication(configuration);
    const login = stagedModelLogin(revision);
    if (
      login?.providerId !== selected.providerId ||
      (login.loginMode === "api_key" && login.environment !== selected.environmentName)
    ) {
      throw new DependencyUnavailableError(
        "The staged model binding does not match the configured Harness model operation.",
      );
    }
    const { loginMode } = login;
    if (harness.id === "codex") {
      environment.push({ name: "CODEX_LOGIN_MODE", value: loginMode });
      if (loginMode === "codex_pat") {
        environment.push({ name: "OCE_CODEX_CREDENTIAL_SOURCE", value: "1" });
      }
    }
    return { loginMode, environment };
  } else if (
    resolvedAuth.method === "codex_pat" &&
    harness.mode === "dedicated" &&
    harness.id === "codex"
  ) {
    environment.push(secret(CODEX_ACCESS_TOKEN, resolvedAuth.credential.secretRef));
  } else {
    throw new ConfigurationFailure("Harness authentication method is unsupported.");
  }
  const loginMode = resolvedAuth.method;
  if (harness.mode === "dedicated" && harness.id === "codex") {
    environment.push({ name: "CODEX_LOGIN_MODE", value: loginMode });
  }
  return { loginMode, environment };
}

const MANAGER = "openclaw-enterprise";
const FIELD_MANAGER = "openclaw-enterprise-compute";
const GATEWAY_CREATE_MANAGER = `${FIELD_MANAGER}-gateway-create`;
const TOKEN_PATH = "/var/run/secrets/openclaw/service-principal";
const RUNTIME_AUDIT_VOLUME = "runtime-audit";
const RUNTIME_AUDIT_PLUGIN = "oce-runtime-audit";
const RUNTIME_AUDIT_DIRECTORY = "/var/run/openclaw-runtime-audit";
const RUNTIME_AUDIT_TOKEN_KEY = "token";
const RUNTIME_AUDIT_CA_VOLUME = "runtime-audit-ca";
const RUNTIME_AUDIT_CA_DIRECTORY = "/etc/openclaw-runtime-audit";
const RUNTIME_AUDIT_CA_FILE = "ca.pem";
const RUNTIME_AUDIT_CREDENTIAL_ANNOTATION = "openclaw.dev/runtime-audit-credential";
const CONFIGURATION_DIRECTORY = "/etc/openclaw";
const WRITABLE_CONFIGURATION_PATH = "/home/node/.openclaw/openclaw.json";
const CONFIGURATION_DOCUMENT = "openclaw.json";
const CONFIGURATION_VOLUME = "openclaw-configuration";
const HARNESS_TRUST_VOLUME = "harness-trust";
const HARNESS_TRUST_DIRECTORY = "/etc/openclaw-harness-trust";
const HARNESS_TRUST_FILE = "ca-bundle.pem";
const PLUGIN_RUNTIME_VOLUME = "openclaw-plugin-runtime";
const COMPUTE_PRIVATE_STATUS_ENVIRONMENT = new Set([
  "OPENCLAW_AGENT_REVISION_ID",
  "OPENCLAW_RUNTIME_STATUS_CONTAINER",
  "OPENCLAW_RUNTIME_STATUS_PORT",
  "OPENCLAW_POD_UID",
]);
const AGENT_REVISION_ANNOTATION = "openclaw.dev/agent-revision";
const AGENT_REVISION_ID_ANNOTATION = "openclaw.dev/agent-revision-id";
const HARNESS_SOURCE_VERSION_ANNOTATION = "openclaw.dev/harness-source-version";
const GATEWAY_SOURCE_VERSION_ANNOTATION = "openclaw.dev/gateway-source-versions";
const APPLY_CONTENT_TYPE = "application/apply-patch+yaml";
const MERGE_PATCH_CONTENT_TYPE = "application/merge-patch+json";
const GATEWAY_API_VERSION = "gateway.networking.k8s.io/v1";
const GATEWAY_SECURITY_POLICY_API_VERSION = "gateway.envoyproxy.io/v1alpha1";
const GATEWAY_LISTENER_SECTION = "https";
const GATEWAY_MEMBERSHIP_LABEL = "openclaw-enterprise.io/gateway";
const REQUEST_TIMEOUT_MS = 10_000;
// A retry-safe call (not marked mutating) rides out a short API outage — a 429 from
// API priority and fairness, a 5xx while an API server restarts, a dropped connection —
// instead of surfacing it as DEPENDENCY_UNAVAILABLE. Waits grow exponentially with
// jitter, honor Retry-After on 429/503, and stay within a bounded total.
const REQUEST_RETRY_ATTEMPTS = 6;
const REQUEST_RETRY_BASE_DELAY_MS = 50;
const REQUEST_RETRY_MAX_DELAY_MS = 2_000;
const REQUEST_RETRY_BUDGET_MS = 2_000;
/** Each Kubernetes call on the runtime log path; the service bounds the whole request. */
const RUNTIME_LOG_CALL_TIMEOUT_MS = 5_000;
const RUNTIME_LOG_MAX_PODS = 8;
const RUNTIME_LOG_MAX_EVENTS = 100;
const RUNTIME_LOG_RETENTION =
  "Kubernetes keeps only the current and the previous instance of each container; older output and output from deleted Pods is gone.";
// Kubelet Events name their container as `spec.containers{name}` (or init/ephemeral).
const RUNTIME_EVENT_CONTAINER_FIELD_PATH =
  /^spec\.(?:containers|initContainers|ephemeralContainers)\{([a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?)\}$/;

function runtimeEventContainer(fieldPath: unknown): string | null {
  return typeof fieldPath === "string"
    ? (RUNTIME_EVENT_CONTAINER_FIELD_PATH.exec(fieldPath)?.[1] ?? null)
    : null;
}

// The scheduler's PVC bind lost an optimistic-concurrency race (usually with the PV
// controller) and retried: a fresh Agent's workspace claim often shows this once. Only
// this exact message, and only once the Pod has a node, is dropped from runtime status;
// every other FailedScheduling Event is kept.
const SETTLED_VOLUME_BINDING_CONFLICT =
  /^running PreBind plugin "VolumeBinding": Operation cannot be fulfilled on persistentvolumeclaims "[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?": the object has been modified; please apply your changes to the latest version and try again$/;

function settledSchedulingConflict(
  event: Record<string, unknown> | undefined,
  scheduled: boolean,
): boolean {
  return (
    scheduled &&
    event?.type === "Warning" &&
    event.reason === "FailedScheduling" &&
    typeof event.message === "string" &&
    SETTLED_VOLUME_BINDING_CONFLICT.test(event.message)
  );
}

const WORKLOAD_TERMINATION_POLL_MS = 100;
// A yielding stop asks the queue whether other Work waits at most once a second.
const WORKLOAD_TERMINATION_YIELD_CHECK_MS = 1_000;
const AGENT_TRANSPORT_PORT = 18_790;
const NATIVE_WORKER_PROFILE = "dedicated-native";
const DEFAULT_NATIVE_OPENCLAW_SESSION_CAPACITY = 8;
const NATIVE_WORKER_COMPILE_CACHE = "/home/node/.openclaw-node/.cache/node-compile";
const AGENT_TRANSPORT_TOKEN_KEY = "app-server-token";
const APP_TOKEN_SHA = "APP_TOKEN_SHA";
const GATEWAY_PASSWORD_KEY = "gateway-password";
const BROWSER_DELEGATION_KEY = "browser-key";
const BROWSER_DELEGATION_HEADER = "x-occ-browser-key";
const BROWSER_DELEGATION_DIRECTORY = "/var/run/openclaw/browser-delegation";
const BROWSER_SUBJECT_PREFIX = "oce:v1:";
const TRUSTED_PROXY_HEADER = "x-occ-identity";
// The proxy header that caps a trusted-proxy request's operator scopes. Native HTTP
// APIs ignore identityScopes: without it, OpenClaw grants its default operator scopes,
// operator.admin included (finding 2183).
const TRUSTED_PROXY_SCOPES_HEADER = "x-openclaw-scopes";
const HTTP_CHAT_ADMISSION = "http-chat:v1:";
// Request headers every Gateway HTTPRoute removes before the Gateway sees a request.
const ROUTE_REMOVED_REQUEST_HEADERS: ReadonlySet<string> = new Set([
  "authorization",
  "cookie",
  "forwarded",
  "x-forwarded-for",
]);
// Native Gateway scope enum at the supported OpenClaw runtime pin.
const NATIVE_OPERATOR_SCOPES: ReadonlySet<string> = new Set([
  "operator.admin",
  "operator.read",
  "operator.write",
  "operator.sessions.read",
  "operator.sessions.write",
  "operator.approvals",
  "operator.questions",
  "operator.pairing",
  "operator.talk",
  "operator.talk.secrets",
]);
const MODEL_API_KEY = "OPENAI_API_KEY";
const CUSTOM_MODEL_API_KEY = "OCE_MODEL_API_KEY";
const SERVICE_ACCOUNT_TOKEN_KEY = "token";
/** The provider credential whose token an account Secret holds, so a leftover can be revoked. */
const CODEX_ACCESS_TOKEN = "CODEX_ACCESS_TOKEN";
const MAX_RUNTIME_CREDENTIAL_BYTES = 65_536;
const MAX_KUBERNETES_DATA_BYTES = 1_048_576;
const GATEWAY_SNAPSHOT_LIMIT_MESSAGE =
  "The rendered Gateway ConfigMap exceeds 1 MiB. Shorten the Agent configuration and redeploy.";
const GATEWAY_SECRET_LIMIT_MESSAGE =
  "The staged Gateway credentials exceed the Kubernetes Secret limit of 1 MiB.";
const RUNTIME_STATUS_IDENTIFIER = /^[A-Za-z0-9._~:@-]{1,64}$/u;
const RUNTIME_DIAGNOSTIC_TIMESTAMP =
  /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$/u;
const RUNTIME_STATE_VOLUME_SIZE = "1Gi";
const GATEWAY_PRIVATE_STATE_VOLUME = "openclaw-gateway-state";
const DEFAULT_GATEWAY_STORAGE_SIZE_GIB = 10;
const MAX_GATEWAY_STORAGE_SIZE_GIB = 65536;
// Harness kinds that can own a workspace node. Naming refuses any other kind,
// so Agent deletion removes every node Secret preparation can create.
const WORKSPACE_NODE_HARNESS_IDS: readonly string[] = ["codex", "openclaw"];
// HOME of the Compute-owned Harness container; a SandboxDriver declares its own.
const HARNESS_HOME = "/home/node";
const NODE_STATE_PATH = "/home/node/.openclaw-node";
// A Deployment-backed Codex Harness reads its one-shot node setup code from an
// optional Secret volume, so the Harness can start before the Secret exists.
const NODE_SETUP_VOLUME = "openclaw-node-setup";
const WORKSPACE_SETUP_DIRECTORY = "/run/workspace-setup";
const NODE_SETUP_DIRECTORY = "/run/openclaw-node-setup";
const NODE_SETUP_FILE = "setup-code";
// Changing this Pod annotation is a Pod update event: the kubelet syncs the Pod
// and refreshes its Secret volumes at once instead of on its ~1 min resync.
const NODE_SETUP_ANNOTATION = "openclaw.dev/workspace-node-setup";
// A dedicated Codex Gateway learns its enrolled workspace node from an optional,
// Agent-scoped ConfigMap instead of its pod spec, so enrollment and activation
// do not replace the Gateway. The wrapper polls the file and hot-applies it.
const WORKSPACE_NODE_BINDING_VOLUME = "openclaw-workspace-node";
const WORKSPACE_NODE_BINDING_DIRECTORY = "/run/openclaw-workspace-node";
const WORKSPACE_NODE_BINDING_FILE = "workspace-node.json";
const WORKSPACE_NODE_BINDING_PATH =
  WORKSPACE_NODE_BINDING_DIRECTORY + "/" + WORKSPACE_NODE_BINDING_FILE;

function gatewayLaunch(
  managed: boolean,
  inspectedRevision?: string,
  nativeWorker = false,
  extensionIds?: readonly string[],
  hasSystemPrompt?: boolean,
): string {
  return gatewayRuntimeEntrypoint(
    managed,
    inspectedRevision === undefined
      ? undefined
      : nativeWorker
        ? { kind: "inspected-dedicated-openclaw", revisionId: inspectedRevision }
        : {
            kind: "inspected-dedicated-codex",
            revisionId: inspectedRevision,
            bindingPath: WORKSPACE_NODE_BINDING_PATH,
          },
    extensionIds,
    hasSystemPrompt,
  );
}

const WORKSPACE_NODE_BINDING_ANNOTATION = "openclaw.dev/workspace-node-binding";
// Kubelet refresh after the Pod nudge (1.3-1.7 s on k3d, #612), then the
// wrapper's 1 s poll, its config write and OpenClaw's plugin reload, confirmed
// through OpenClaw's plugin list (about 2.5 s from the file in the runtime
// image test), with margin. A slower Gateway retries on the next pass. Like the
// pairing wait below, this is a budget per binding, not per pass: activation
// that fails for want of the ack is retried, and the serial worker must not
// spend another full wait on every retry while other Agents' deploys queue (D221).
const WORKSPACE_NODE_BINDING_ACK_TIMEOUT_MS = 20_000;
const WORKSPACE_NODE_BINDING_ACK_POLL_MS = 250;
// After the setup reaches the Harness of a first dedicated deploy, its node host
// boots and pairs (7-12 s on a loaded dogfood k3d host, D25). The
// preparation pass that delivered it watches for the pairing on one Gateway
// connection for this long instead of ending pending and paying a full pass
// (about 1-3 s of reconciliation) per check. The worker is serial, so this is
// a budget per setup, not per pass: once a setup has spent it, later passes read
// the setup once and end pending, so a node that never pairs cannot hold the
// worker on every pass and delay other Agents' deploys (D88). Both this wait
// and the ack wait above also end at once when other Work could be claimed, so
// they only use a worker nobody else is waiting for (D221).
const WORKSPACE_NODE_PAIRING_WAIT_MS = 8_000;
// Remembered setups whose pairing budget is partly or fully spent. Forgetting
// one (a full map, or a controller restart) only grants that setup one more wait.
const MAX_WORKSPACE_NODE_PAIRING_BUDGETS = 1_024;

function recordedWorkspaceNodeDeviceId(encoded: unknown): string | undefined {
  if (encoded === undefined) {
    return undefined;
  }
  const bytes = typeof encoded === "string" ? Buffer.from(encoded, "base64") : undefined;
  const deviceId = bytes?.toString("utf8");
  if (
    typeof encoded !== "string" ||
    !isWorkspaceNodeDeviceId(deviceId) ||
    Buffer.from(deviceId, "utf8").toString("base64").replace(/=+$/u, "") !==
      encoded.replace(/=+$/u, "")
  ) {
    throw new DependencyUnavailableError("The workspace node device ID is invalid.");
  }
  return deviceId;
}

// The node Secret key naming the revision whose node readiness last saw connected;
// the device itself is the Agent's (finding 1671).
const WORKSPACE_NODE_ENROLLED_REVISION_KEY = "enrolledRevisionId";
// An observed handoff is not proof that the node received its saved credential.
const WORKSPACE_NODE_RECEIPT_DEVICE_KEY = "setupReceiptDeviceId";
const GATEWAY_PRIVATE_STATE_CATEGORIES = Object.freeze([
  ["state", "/home/node/.openclaw/state"],
  // Client migration receipts refer to the retained Gateway database.
  ["client", "/home/node/.openclaw/client"],
  ["agent", "/home/node/.openclaw/agents/main/agent"],
  ["media", "/home/node/.openclaw/media"],
  // Pending SQLite deliveries reference these copies independently of the media cache.
  ["delivery-queue-media", "/home/node/.openclaw/delivery-queue-media"],
  // Session records retain linked worktree paths and their shared Git metadata.
  ["worktrees", "/home/node/.openclaw/worktrees"],
  ["worktree-sources", "/home/node/.openclaw/worktree-sources"],
  // The library database lives in state/openclaw.sqlite; keep its immutable bundle trees with it.
  ["skill-library", "/home/node/.openclaw/skill-library"],
] as const);
const HARNESS_WORKSPACE_VOLUME = "openclaw-workspace";
const HARNESS_WORKSPACE_SIZE = "40Gi";
type WorkspaceRole = "agent" | "gateway";
const HARNESS_RETAINED_DIRECTORIES: readonly HarnessRetainedDirectory[] = Object.freeze([
  {
    purpose: "workspace",
    name: "workspace",
    path: "/home/node/workspace",
    environment: "OPENCLAW_WORKSPACE_DIR",
  },
  {
    purpose: "generated-images",
    name: "generated-images",
    path: "/home/node/.codex/generated_images",
  },
  // Only thread rollouts persist; credentials and configuration remain revision-local.
  { purpose: "sessions", name: "codex-sessions", path: "/home/node/.codex/sessions" },
]);
const GATEWAY_SESSION_DIRECTORY = "/home/node/.openclaw/agents/main/sessions";

// The published schema exposes mutable objects and arrays. Changing one cluster's
// list of authentication modes must leave the other cluster's list intact.
function kubernetesAuthenticationSchema() {
  return {
    type: "object",
    required: ["mode"],
    additionalProperties: false,
    properties: {
      mode: { enum: ["inCluster", "kubeconfig"] },
      kubeconfigPath: { type: "string" },
      context: { type: "string" },
    },
  };
}

function executionCidrListSchema() {
  return { type: "array", minItems: 1, items: { type: "string" } };
}

function nodeSelectorSchema() {
  return { type: "object", additionalProperties: { type: "string" }, writeOnly: true };
}

function resourceQuantitiesSchema() {
  return {
    type: "object",
    required: ["cpu", "memory"],
    additionalProperties: false,
    properties: { cpu: { type: "string" }, memory: { type: "string" } },
  };
}

const RESOURCE_REQUIREMENTS_SCHEMA = Object.freeze({
  type: "object",
  required: ["requests", "limits"],
  additionalProperties: false,
  properties: {
    requests: resourceQuantitiesSchema(),
    limits: resourceQuantitiesSchema(),
  },
});
const DEDICATED_GATEWAY_NODE_SELECTOR_REQUIRED =
  "Dedicated Gateways require runtime.gatewayNodeSelector for control-plane scheduling.";
const DEDICATED_STORAGE_ROUTING_REQUIRED =
  "Dedicated Harness storage requires gateway routing and node enrollment.";
const POD_LABEL_VALUE_PATTERN = "^(?:[A-Za-z0-9](?:[A-Za-z0-9_.-]*[A-Za-z0-9])?)?$";
const POD_LABEL_VALUE = new RegExp(POD_LABEL_VALUE_PATTERN);
const POD_LABELS_SCHEMA = {
  type: "object",
  writeOnly: true,
  minProperties: 1,
  additionalProperties: { type: "string", maxLength: 63, pattern: POD_LABEL_VALUE_PATTERN },
};

const WORKLOAD_PEER_SCHEMA = Object.freeze({
  type: "object",
  required: ["namespace", "podLabels"],
  additionalProperties: false,
  properties: {
    namespace: { type: "string" },
    podLabels: POD_LABELS_SCHEMA,
  },
});

type GatewayRevision = Pick<AgentRevision, "id" | "revision">;

function gatewayRevision({ metadata }: ManagedKubernetesObject): GatewayRevision {
  const revision = Number(metadata.annotations?.[AGENT_REVISION_ANNOTATION]);
  const id = metadata.annotations?.[AGENT_REVISION_ID_ANNOTATION];
  if (!Number.isSafeInteger(revision) || revision < 1 || !isNonEmptyString(id)) {
    throw new OwnershipFailure(`Refusing invalid Agent gateway revision ${metadata.name}.`);
  }
  return { revision, id };
}

function gatewayRevisionAnnotations(revision: GatewayRevision) {
  return {
    [AGENT_REVISION_ANNOTATION]: String(revision.revision),
    [AGENT_REVISION_ID_ANNOTATION]: revision.id,
  };
}

function mayReplaceGatewayRevision(current: GatewayRevision, desired: GatewayRevision): boolean {
  return (
    current.revision < desired.revision ||
    (current.revision === desired.revision && current.id === desired.id)
  );
}

// During a rolling upgrade an older Worker can Apply between POST and the
// handoff. FieldsV1 represents ownership of a leaf by {} and of a node that
// also has owned children by { ".": {}, ...children }.
function unionGatewayFields(left: unknown, right: unknown): Record<string, unknown> {
  const a = asRecord(left);
  const b = asRecord(right);
  if (!a || !b) {
    throw new OwnershipFailure("Invalid Gateway managed fields.");
  }
  if (!Object.keys(a).length || !Object.keys(b).length) {
    return Object.keys(a).length || Object.keys(b).length ? { ".": {}, ...a, ...b } : {};
  }
  const merged = { ...a, ...b };
  for (const [key, value] of Object.entries(a)) {
    if (Object.hasOwn(b, key)) {
      merged[key] = unionGatewayFields(value, b[key]);
    }
  }
  return merged;
}

function isLiveGatewayRevision(
  resource: ManagedKubernetesObject,
  revisionId: string | undefined,
): boolean {
  return (
    !resource.metadata.deletionTimestamp &&
    revisionId !== undefined &&
    resource.metadata.annotations?.[AGENT_REVISION_ID_ANNOTATION] === revisionId
  );
}

function hasSoleOwner(
  resource: ManagedKubernetesObject,
  kind: "Service" | "HTTPRoute",
  expected: { name: string; uid?: string } | undefined,
): boolean {
  const owners = resource.metadata.ownerReferences;
  return (
    expected !== undefined &&
    isNonEmptyString(expected.uid) &&
    owners?.length === 1 &&
    owners[0]?.kind === kind &&
    owners[0].name === expected.name &&
    owners[0].uid === expected.uid
  );
}

function matchesExceptionRoute(
  observed: ManagedKubernetesObject,
  desired: ManagedKubernetesObject<"HTTPRoute">,
): boolean {
  // Gateway API defaults an omitted backend weight to one. Compare every
  // other field so a second writer cannot retain a match, filter or backend.
  const spec = structuredClone(observed.spec);
  for (const rule of Array.isArray(spec?.rules) ? spec.rules : []) {
    const refs = asRecord(rule)?.backendRefs;
    for (const ref of Array.isArray(refs) ? refs : []) {
      const backend = asRecord(ref);
      if (backend?.weight === 1) {
        delete backend.weight;
      }
    }
  }
  return (
    isLiveGatewayRevision(observed, desired.metadata.annotations?.[AGENT_REVISION_ID_ANNOTATION]) &&
    isNonEmptyString(observed.metadata.uid) &&
    hasSoleOwner(observed, "Service", desired.metadata.ownerReferences?.[0]) &&
    observed.metadata.annotations?.[AGENT_REVISION_ANNOTATION] ===
      desired.metadata.annotations?.[AGENT_REVISION_ANNOTATION] &&
    isDeepStrictEqual(spec, desired.spec)
  );
}

function observeGatewayPreparation(
  gateway: ManagedKubernetesObject<"Deployment">,
  {
    requested,
    configuration,
    allowScaledDownPredecessor,
  }: {
    requested: GatewayRevision;
    configuration: Pick<GatewayConfigurationSnapshot, "name" | "workspaceNodeId">;
    allowScaledDownPredecessor: boolean;
  },
): { kind: "pending" } | { kind: "predecessor" | "current"; revisionId: string } {
  const { revision: currentRevision, id: revisionId } = gatewayRevision(gateway);
  const template = asRecord(gateway.spec?.template);
  const pod = asRecord(template?.spec);
  const volumes = Array.isArray(pod?.volumes) ? pod.volumes : [];
  const volume = volumes.find((candidate) => asRecord(candidate)?.name === CONFIGURATION_VOLUME);
  const currentConfiguration = asRecord(asRecord(volume)?.configMap)?.name;
  if (typeof currentConfiguration !== "string") {
    throw new OwnershipFailure(`Refusing unconfigured Agent gateway ${gateway.metadata.name}.`);
  }
  const replicas = gateway.spec?.replicas;
  if (
    replicas !== 1 &&
    !(allowScaledDownPredecessor && replicas === 0 && requested.revision > currentRevision)
  ) {
    return { kind: "pending" };
  }
  if (requested.revision < currentRevision) {
    return { kind: "pending" };
  }
  if (requested.revision !== currentRevision) {
    return { kind: "predecessor", revisionId };
  }
  if (requested.id !== revisionId || currentConfiguration !== configuration.name) {
    throw new ConfigurationFailure("Immutable AgentRevision gateway configuration cannot change.");
  }
  const containers = Array.isArray(pod?.containers) ? pod.containers : [];
  const environment = asRecord(containers[0])?.env;
  const binding = Array.isArray(environment)
    ? environment.find((entry) => asRecord(entry)?.name === "OPENCLAW_WORKSPACE_NODE_ID")
    : undefined;
  const currentNodeId = asRecord(binding)?.value;
  if (currentNodeId !== undefined && currentNodeId !== configuration.workspaceNodeId) {
    throw new ConfigurationFailure("The active revision's workspace node binding cannot change.");
  }
  return { kind: "current", revisionId };
}

function required(value: unknown, description: string, path?: string): string {
  if (!isNonEmptyString(value)) {
    throw configurationConstraintFailure(
      `${description} must be explicitly configured.`,
      path,
      "REQUIRED",
    );
  }
  return value;
}

/**
 * The provider credential ID an account Secret records, or undefined when it records none or
 * one outside a conservative identifier shape. Anyone with Secret write can edit the
 * annotation, and the ID becomes a provider URL path segment, so a value like `..` must never
 * reach a revocation (it would resolve to the provider account itself).
 */
function requestRetryDelay(attempt: number, status: number | undefined, error: unknown): number {
  const exponential = REQUEST_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1);
  const backoff = exponential / 2 + Math.random() * (exponential / 2);
  const retryAfter = status === 429 || status === 503 ? retryAfterMilliseconds(error) : 0;
  return Math.round(Math.min(Math.max(backoff, retryAfter), REQUEST_RETRY_MAX_DELAY_MS));
}

/** Retry-After (delay-seconds or an HTTP date) from a Kubernetes client ApiException. */
function retryAfterMilliseconds(error: unknown): number {
  const headers = asRecord(asRecord(error)?.headers) ?? {};
  const name = Object.keys(headers).find((key) => key.toLowerCase() === "retry-after");
  const value = name === undefined ? undefined : headers[name];
  if (typeof value !== "string") {
    return 0;
  }
  const seconds = /^\s*(\d+)\s*$/u.exec(value)?.[1];
  const ms = seconds === undefined ? Date.parse(value) - Date.now() : Number(seconds) * 1000;
  return Number.isFinite(ms) ? Math.max(0, ms) : 0;
}

function failure(error: unknown): "retryable" | "permanent" {
  return error instanceof OwnershipFailure ||
    error instanceof ConfigurationFailure ||
    error instanceof ConfigurationHarnessError ||
    error instanceof SandboxNamespaceRefusedError ||
    [400, 401, 403, 422].includes(numericErrorStatus(error) ?? 0)
    ? "permanent"
    : "retryable";
}

const MAX_NAMESPACE_FAILURE_REASON_LENGTH = 256;

/**
 * The operator reason for a failed Namespace ensure. Only this Driver's own refusal texts
 * pass through: they name this Namespace's own ID and Kubernetes placement, and a foreign
 * marker or object only by its key or kind. A Sandbox Driver's refusal of the controller's
 * identity names only the provider's refusal code. Anything else (Kubernetes response bodies,
 * lifecycle hooks, other Sandbox Driver errors) gets a fixed text, so no response text and no
 * value of another tenant reaches the worker log. GatewaySettingFailure names settings the
 * caller submitted, so it never passes through. Characters the worker log refuses become
 * `_`, so the log keeps the reason instead of dropping it.
 */
function namespaceFailureReason(error: unknown): string {
  if (
    (error instanceof OwnershipFailure ||
      error instanceof ConfigurationFailure ||
      error instanceof KubernetesRequestTimeout ||
      error instanceof SandboxNamespaceRefusedError) &&
    !(error instanceof GatewaySettingFailure)
  ) {
    const cleaned = error.message.replace(/[^A-Za-z0-9._: /@-]/gu, "_");
    return cleaned.length <= MAX_NAMESPACE_FAILURE_REASON_LENGTH
      ? cleaned
      : `${cleaned.slice(0, MAX_NAMESPACE_FAILURE_REASON_LENGTH - 3)}...`;
  }
  if (error instanceof KubernetesApiUnavailableError || unreachableSocketFailure(error)) {
    return "The Kubernetes API server is unreachable.";
  }
  const status = numericErrorStatus(error);
  return status === undefined
    ? "Namespace preparation failed."
    : `A Namespace preparation request failed with HTTP status ${status}.`;
}

function validatePort(value: number, description: string, path?: string): void {
  if (!Number.isInteger(value) || value < 1 || value > 65_535) {
    throw configurationConstraintFailure(`${description} must be a valid port.`, path);
  }
}

function repositoryCredentialBrokerOrigin(origin: string): URL {
  let url: URL;
  try {
    url = new URL(required(origin, "Repository credential gateway origin"));
  } catch {
    throw new ConfigurationFailure("Repository credential gateway origin must be an HTTPS origin.");
  }
  if (
    url.protocol !== "https:" ||
    url.origin !== origin ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== "/" ||
    url.search !== "" ||
    url.hash !== "" ||
    url.hostname !== url.hostname.toLowerCase() ||
    !/^[a-z0-9]([-a-z0-9]*[a-z0-9])?(?:\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/.test(url.hostname) ||
    (url.port !== "" && url.port !== "443")
  ) {
    throw new ConfigurationFailure("Repository credential gateway origin must be an HTTPS origin.");
  }
  return url;
}

function repositoryCredentialBrokerOriginFromMaterial(
  material: ResolvedRepositoryMaterialSpec,
): URL {
  let origin: URL | undefined;
  for (const binding of material.bindings) {
    const next = repositoryCredentialBrokerOrigin(binding.client.gatewayOrigin);
    if (origin !== undefined && origin.origin !== next.origin) {
      throw new ConfigurationFailure(
        "Repository credential broker origin must match across admitted runtime material.",
      );
    }
    origin = next;
  }
  if (origin === undefined) {
    throw new ConfigurationFailure("Repository credentials require resolved runtime material.");
  }
  return origin;
}

function normalizedNetworkHost(value: string, description: string): string {
  const host = required(value, description).trim().toLowerCase();
  if (host.length === 0) {
    throw new ConfigurationFailure(`${description} must be nonempty.`);
  }
  return host;
}

function validateResources(value: V1ResourceRequirements, description: string, path: string): void {
  const resources = asRecord(value);
  const requests = asRecord(resources?.requests);
  const limits = asRecord(resources?.limits);
  if (requests === undefined || limits === undefined) {
    throw configurationConstraintFailure(
      `${description} requests and limits must be configured.`,
      `/${path.replaceAll(".", "/")}`,
    );
  }
  for (const [resource, kind] of [
    ["cpu", "CPU"],
    ["memory", "memory"],
  ] as const) {
    const request = resourceQuantity(
      requests[resource],
      `${description} ${kind} request`,
      `${path}.requests.${resource}`,
    );
    const limit = resourceQuantity(
      limits[resource],
      `${description} ${kind} limit`,
      `${path}.limits.${resource}`,
    );
    const problem = resourceQuantityPairProblem(request, limit);
    if (problem === "negative-request" || problem === "negative-limit") {
      const field = problem === "negative-request" ? "requests" : "limits";
      throw configurationConstraintFailure(
        `${description} ${kind} ${field} must be non-negative Kubernetes quantity strings, such as ${resource === "cpu" ? "500m" : "128Mi"}.`,
        `/${path.replaceAll(".", "/")}/${field}/${resource}`,
      );
    }
    if (problem === "malformed") {
      throw configurationConstraintFailure(
        `${description} ${kind} requests and limits must be Kubernetes quantity strings.`,
        `/${path.replaceAll(".", "/")}`,
      );
    }
    if (problem === "request-exceeds-limit") {
      throw new ConfigurationValidationError([
        {
          path: `/${path.replaceAll(".", "/")}/requests/${resource}`,
          code: "INVALID_RANGE",
          message: `${description} ${kind} request (${path}.requests.${resource}) cannot exceed its limit (${path}.limits.${resource}).`,
        },
      ]);
    }
  }
}

// Quantities stay strings, as Kubernetes returns them: an unquoted YAML `4` is a
// number, so name the fix instead of reporting the value as missing.
function resourceQuantity(value: unknown, description: string, path: string): string {
  if (typeof value === "number") {
    throw configurationConstraintFailure(
      "Resource quantities must be quoted Kubernetes quantity strings.",
      `/${path.replaceAll(".", "/")}`,
    );
  }
  return required(value, description, `/${path.replaceAll(".", "/")}`);
}

function configurationConstraintFailure(
  message: string,
  path?: string,
  code: ErrorDetail["code"] = "INVALID_FORMAT",
): Error {
  return path === undefined
    ? new ConfigurationFailure(message)
    : new ConfigurationValidationError([{ path, code, message }]);
}

function validateKubernetesAuthentication(
  authentication: KubernetesComputeDriverOptions["authentication"],
  path: "/authentication" | "/executionCluster/authentication",
): void {
  if (asRecord(authentication) === undefined) {
    throw configurationConstraintFailure(
      "Exactly one explicit Kubernetes authentication mode is required.",
      path,
    );
  }
  if (authentication.mode === "inCluster") {
    if ("kubeconfigPath" in authentication || "context" in authentication) {
      throw configurationConstraintFailure(
        "In-cluster and kubeconfig authentication cannot be combined.",
        path,
      );
    }
  } else if (authentication.mode === "kubeconfig") {
    const kubeconfigPath = required(
      authentication.kubeconfigPath,
      "Dedicated kubeconfig path",
      `${path}/kubeconfigPath`,
    );
    if (!isAbsolute(kubeconfigPath)) {
      throw new ConfigurationValidationError([
        {
          path: `${path}/kubeconfigPath`,
          code: "INVALID_FORMAT",
          message: "Dedicated kubeconfig path must be absolute.",
        },
      ]);
    }
    required(authentication.context, "Explicit Kubernetes context", `${path}/context`);
  } else {
    throw configurationConstraintFailure(
      "Exactly one explicit Kubernetes authentication mode is required.",
      path,
    );
  }
}

function validatePeer(value: KubernetesWorkloadPeer, description: string, path?: string): void {
  if (asRecord(value) === undefined) {
    throw configurationConstraintFailure(`${description} is required.`, path, "REQUIRED");
  }
  // NetworkPolicies select the peer on kubernetes.io/metadata.name, which only ever holds a
  // Namespace name; anything else matches nothing, or is not even a valid label value.
  validateKubernetesNamespaceName(
    required(
      value.namespace,
      `${description} namespace`,
      path === undefined ? undefined : `${path}/namespace`,
    ),
    `${description} namespace`,
    path === undefined ? undefined : `${path}/namespace`,
  );
  const labels = asRecord(value.podLabels);
  if (labels === undefined || Object.keys(labels).length === 0) {
    throw configurationConstraintFailure(
      `${description} Pod labels cannot be empty.`,
      path === undefined ? undefined : `${path}/podLabels`,
    );
  }
  validateKubernetesLabels(
    labels,
    description,
    path === undefined ? undefined : `${path}/podLabels`,
  );
}

// Standard quota names for compute, storage, and hugepage quantities.
const STANDARD_QUOTA_QUANTITY_RESOURCE =
  /^(?:(?:requests\.|limits\.)?(?:cpu|memory|ephemeral-storage)|requests\.storage|(?:requests\.)?hugepages-.+)$/;

// Kubernetes core/helper IsIntegerResourceName: the standard object counts and
// extended resources, excluding requests.* and the native kubernetes.io/ namespace.
const INTEGER_QUOTA_RESOURCES = new Set([
  "pods",
  "services",
  "services.nodeports",
  "services.loadbalancers",
  "replicationcontrollers",
  "resourcequotas",
  "secrets",
  "configmaps",
  "persistentvolumeclaims",
]);

// An admitted qualified resource key has exactly one slash. Anchor that full
// shape while retaining Kubernetes's native namespace suffix, not a URL rule.
const NATIVE_QUOTA_RESOURCE = /^[^/]*kubernetes\.io\/[^/]+$/;

function isIntegerQuotaResource(key: string): boolean {
  return (
    INTEGER_QUOTA_RESOURCES.has(key) ||
    (key.includes("/") &&
      !NATIVE_QUOTA_RESOURCE.test(key) &&
      !key.startsWith("requests.") &&
      isKubernetesQualifiedName(`requests.${key}`))
  );
}

// A label key (also a ResourceQuota resource name) as the API server checks it: a qualified
// name, an optional DNS subdomain prefix and a name of at most 63 characters.
function isKubernetesQualifiedName(key: string): boolean {
  const parts = key.split("/");
  const name = parts.at(-1) ?? "";
  const prefix = parts.length === 2 ? parts[0] : undefined;
  return (
    parts.length <= 2 &&
    name.length > 0 &&
    name.length <= 63 &&
    POD_LABEL_VALUE.test(name) &&
    (prefix === undefined || isKubernetesResourceName(prefix))
  );
}

// NetworkPolicy peers and node selectors: the API server refuses a Pod, Deployment or
// NetworkPolicy whose labels break these rules, after a dedicated deploy stopped its predecessors.
function validateKubernetesLabels(
  labels: Readonly<Record<string, unknown>>,
  description: string,
  path?: string,
): void {
  for (const [key, label] of Object.entries(labels)) {
    required(key, `${description} label key`, path);
    if (typeof label !== "string") {
      throw configurationConstraintFailure(`${description} labels must be strings.`, path);
    }
    if (!isKubernetesQualifiedName(key)) {
      throw configurationConstraintFailure(
        `${description} label keys must be Kubernetes label keys.`,
        path,
      );
    }
    if (label.length > 63 || !POD_LABEL_VALUE.test(label)) {
      throw configurationConstraintFailure(
        `${description} label values must be Kubernetes label values.`,
        path,
      );
    }
  }
}

interface ParsedCidr {
  readonly value: string;
  readonly address: string;
  readonly family: 4 | 6;
  readonly prefix: number;
}

function parseCidr(value: unknown, description: string, path?: string): ParsedCidr {
  if (typeof value !== "string") {
    throw configurationConstraintFailure(`${description} must be a CIDR string.`, path);
  }
  const [address = "", prefix, extra] = value.split("/");
  const family = isIP(address);
  const prefixValue =
    typeof prefix === "string" && /^(0|[1-9]\d*)$/u.test(prefix) ? Number(prefix) : NaN;
  if (
    extra !== undefined ||
    family === 0 ||
    !Number.isInteger(prefixValue) ||
    prefixValue < 0 ||
    prefixValue > (family === 4 ? 32 : 128)
  ) {
    throw configurationConstraintFailure(`${description} must be a valid IPv4 or IPv6 CIDR.`, path);
  }
  return { value, address, family: family === 4 ? 4 : 6, prefix: prefixValue };
}

function providerHarnessUrl(
  endpoint: SandboxHarnessEndpoint,
  network: NonNullable<KubernetesComputeDriverOptions["network"]["providerHarness"]>,
  harnessHome: string,
  namespaceName?: string,
): URL {
  let url: URL;
  try {
    url = new URL(endpoint.url);
  } catch {
    throw new ConfigurationFailure("SandboxDriver returned an invalid Harness endpoint URL.");
  }
  const endpointPort = Number(url.port || (url.protocol === "wss:" ? 443 : 80));
  if (
    (url.protocol !== "ws:" && url.protocol !== "wss:") ||
    url.username.length > 0 ||
    url.password.length > 0 ||
    url.pathname !== "/" ||
    url.search.length > 0 ||
    url.hash.length > 0 ||
    endpointPort !== network.port
  ) {
    throw new ConfigurationFailure(
      "SandboxDriver Harness endpoint must be an exact WebSocket origin on the configured provider port.",
    );
  }
  if (network.mode === "namespace") {
    const suffix = `.${required(namespaceName, "Harness namespace")}.svc`;
    const host = url.hostname.endsWith(".cluster.local")
      ? url.hostname.slice(0, -14)
      : url.hostname;
    const serviceName = host.endsWith(suffix) ? host.slice(0, -suffix.length) : "";
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(serviceName)) {
      throw new ConfigurationFailure(
        "Namespace provider endpoint must name a Service in the prepared Namespace.",
      );
    }
  }
  if (
    endpoint.workspaceRoot !== undefined &&
    (!isAbsolute(endpoint.workspaceRoot) ||
      endpoint.workspaceRoot.trim() !== endpoint.workspaceRoot)
  ) {
    throw new ConfigurationFailure(
      "SandboxDriver Harness workspace root must be an absolute path without surrounding whitespace.",
    );
  }
  const hookDirectory = posix.join(harnessHome, NATIVE_HOOK_CREDENTIAL_DIRECTORY);
  const workspaceRoot = posix.resolve(endpoint.workspaceRoot ?? "/home/node/workspace");
  if (
    workspaceRoot === "/" ||
    hookDirectory === workspaceRoot ||
    hookDirectory.startsWith(`${workspaceRoot}/`) ||
    workspaceRoot.startsWith(`${hookDirectory}/`)
  ) {
    throw new ConfigurationFailure(
      "SandboxDriver Harness native hook credential directory must be outside the workspace.",
    );
  }
  if (endpoint.tlsPeerCertificate !== undefined) {
    const pem = endpoint.tlsPeerCertificate;
    try {
      if (
        url.protocol !== "wss:" ||
        typeof pem !== "string" ||
        pem.length > 16384 ||
        !/^-----BEGIN CERTIFICATE-----[\r\n]+[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----$/u.test(
          pem.trim(),
        ) ||
        !new X509Certificate(pem).checkHost(url.hostname, { subject: "never" })
      ) {
        throw new Error();
      }
    } catch {
      throw new ConfigurationFailure(
        "SandboxDriver TLS peer certificate must identify the WSS endpoint.",
      );
    }
  }
  if (endpoint.tls !== undefined) {
    if (
      url.protocol !== "wss:" ||
      asRecord(endpoint.tls) === undefined ||
      Object.keys(endpoint.tls).some((key) => key !== "caBundle")
    ) {
      throw new ConfigurationFailure(
        "SandboxDriver TLS trust requires a WSS endpoint and only a public CA bundle.",
      );
    }
    try {
      publicCaBundle(endpoint.tls.caBundle);
    } catch {
      throw new ConfigurationFailure(
        "SandboxDriver TLS trust must contain only valid PEM CA certificates.",
      );
    }
  }
  return url;
}

// Checked per family: BlockList matches every IPv4 address against ::ffff:0:0/96.
const unspecifiedOrIpv4MappedIpv6 = new BlockList();
unspecifiedOrIpv4MappedIpv6.addAddress("::", "ipv6");
unspecifiedOrIpv4MappedIpv6.addSubnet("::ffff:0:0", 96, "ipv6");

function cidrCoversEveryAddress(cidr: ParsedCidr): boolean {
  if (cidr.prefix === 0) {
    return true;
  }
  if (cidr.family !== 6) {
    return false;
  }
  const blockList = new BlockList();
  blockList.addSubnet(cidr.address, cidr.prefix, "ipv6");
  return blockList.check("0.0.0.0", "ipv4") && blockList.check("255.255.255.255", "ipv4");
}

// The one rule for every operator CIDR that grants reach (trusted proxies, status proxy
// sources, execution endpoints): a range covering every IPv4 or IPv6 address is refused.
// The profile renderer names the same rule with the same words.
function scopedCidr(value: unknown, description: string, index: number, path?: string): ParsedCidr {
  const parsed = parseCidr(value, `${description} ${index}`, path);
  if (cidrCoversEveryAddress(parsed)) {
    throw configurationConstraintFailure(`${description}s cannot cover every address.`, path);
  }
  return parsed;
}

function trustedProxyCidrSet(
  value: unknown,
  description: string,
  path?: string,
): ReadonlySet<string> {
  if (!Array.isArray(value) || value.length === 0) {
    throw configurationConstraintFailure(`${description} must contain at least one CIDR.`, path);
  }
  return new Set(
    value.map((entry, index) =>
      scopedCidr(
        entry,
        description,
        index,
        path === undefined ? undefined : `${path}/${index}`,
      ).value.toLowerCase(),
    ),
  );
}

// The documented status proxy source is the API server's own address. A wider range, such
// as the Pod CIDR, admits every Pod in it to each Agent's status port: Compute cannot know
// the cluster's ranges, so it warns rather than refuses.
function broadStatusProxySourceCidrs(options: KubernetesComputeDriverOptions): readonly string[] {
  return [
    ...(options.network.pluginStatusProxySourceCidrs ?? []),
    ...(options.executionCluster?.network.pluginStatusProxySourceCidrs ?? []),
  ].filter((cidr) => {
    const parsed = parseCidr(cidr, "Plugin status proxy CIDR");
    return parsed.prefix < (parsed.family === 4 ? 32 : 128);
  });
}

function cidrSetsEqual(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  return left.size === right.size && [...left].every((cidr) => right.has(cidr));
}

function validateDnsHostname(value: string, description: string, path: string): void {
  if (
    value.length > 253 ||
    !value.split(".").every(isKubernetesNamespaceName) ||
    rewrittenIpv4Hostname(value)
  ) {
    const addressHint = endsInAddressLabel(value)
      ? " A numeric or 0x last label parses as IPv4; use a DNS name resolving to the gateway that its TLS certificate covers."
      : "";
    throw configurationConstraintFailure(
      `${description} must be a DNS hostname without a port or path.${addressHint}`,
      path,
    );
  }
}

// Dedicated Agent sandbox routes use agent-<32 hex>.<domain>; the 39-character prefix must
// still fit the Gateway API Hostname limit of 253, so the domain itself stops at 214.
const SANDBOX_DOMAIN_MAX_LENGTH = 253 - "agent-.".length - 32;

function sandboxHostname(routing: KubernetesGatewayRoutingOptions | undefined): string | undefined {
  return routing?.public?.domains.find(({ purpose }) => purpose === "sandbox")?.hostname;
}

function validatePublicRouting(routing: KubernetesGatewayRoutingOptions): void {
  if (routing.public === undefined) {
    return;
  }
  const path = "/gatewayRouting/public";
  validatePort(routing.public.externalPort ?? 443, "Public Gateway port", `${path}/externalPort`);
  const privateHost = gatewayRoutingHostname(routing);
  const wildcard = sandboxHostname(routing);
  const seen = new Set<string>();
  for (const [index, { purpose, hostname }] of routing.public.domains.entries()) {
    const entry = `${path}/domains/${index}`;
    if (seen.has(purpose)) {
      throw configurationConstraintFailure(
        "Only one public domain is allowed per purpose.",
        `${entry}/purpose`,
      );
    }
    seen.add(purpose);
    const field = `${entry}/hostname`;
    const domain = purpose === "sandbox" ? hostname.slice(2) : hostname;
    validateDnsHostname(domain, "Public Gateway domain", field);
    if (endsInAddressLabel(domain)) {
      throw configurationConstraintFailure("Public domains cannot end in an address label.", field);
    }
    if (purpose === "sandbox") {
      // Wildcard certificates need at least two DNS labels below the wildcard.
      if (
        !hostname.startsWith("*.") ||
        !domain.includes(".") ||
        domain.length > SANDBOX_DOMAIN_MAX_LENGTH
      ) {
        throw configurationConstraintFailure(
          `Sandbox hostname requires *. followed by at least two DNS labels and a suffix of at most ${SANDBOX_DOMAIN_MAX_LENGTH} characters.`,
          field,
        );
      }
      if (privateHost === domain || privateHost.slice(privateHost.indexOf(".") + 1) === domain) {
        throw configurationConstraintFailure(
          "Sandbox hostname overlaps the private Gateway.",
          field,
        );
      }
    } else {
      if (hostname === privateHost) {
        throw configurationConstraintFailure(
          "Channels hostname matches the private Gateway.",
          field,
        );
      }
      // Reserve every generated Agent hostname before the first Agent is deployed.
      const reserved = /^agent-[0-9a-f]{32}\.(.+)$/.exec(hostname);
      if (reserved && wildcard === `*.${reserved[1]}`) {
        throw configurationConstraintFailure(
          "Channels hostname is reserved for an Agent preview.",
          field,
        );
      }
    }
  }
}

function validateKubernetesResourceName(value: string, description: string, path?: string): void {
  if (!isKubernetesResourceName(value)) {
    throw configurationConstraintFailure(
      `${description} must be a DNS-safe Kubernetes resource name.`,
      path,
    );
  }
}

function validateKubernetesNamespaceName(value: string, description: string, path?: string): void {
  if (!isKubernetesNamespaceName(value)) {
    throw configurationConstraintFailure(
      `${description} must be a Kubernetes namespace name: a DNS label of at most 63 characters.`,
      path,
    );
  }
}

// Gateway API allows a 253-character Gateway name, but Envoy Gateway labels the proxy Pods
// with it (gateway.envoyproxy.io/owning-gateway-name), and the NetworkPolicies select on that
// label. A label value stops at 63 characters, so a longer name could never be applied.
const GATEWAY_NAME_MAX_LENGTH = 63;

type GatewayRoutingSetting = "Gateway routing" | "Harness routing";

function validateGatewayName(value: string, setting: GatewayRoutingSetting, path: string): void {
  validateKubernetesResourceName(value, `${setting} Gateway name`, path);
  if (value.length > GATEWAY_NAME_MAX_LENGTH) {
    throw configurationConstraintFailure(
      `${setting} Gateway name must not exceed ${GATEWAY_NAME_MAX_LENGTH} characters, because it is also a Kubernetes label value.`,
      path,
    );
  }
}

/**
 * Checks the Gateway and Envoy fields that the top-level gatewayRouting and a two-cluster
 * executionCluster.harnessRouting share. `setting` is the block a refusal names.
 */
function validateGatewayRoutingTarget(
  routing: Partial<KubernetesGatewayRoutingOptions>,
  setting: GatewayRoutingSetting,
): void {
  const path =
    setting === "Gateway routing" ? "/gatewayRouting" : "/executionCluster/harnessRouting";
  validateGatewayName(
    required(routing.gatewayName, `${setting} Gateway name`, `${path}/gatewayName`),
    setting,
    `${path}/gatewayName`,
  );
  validateKubernetesNamespaceName(
    required(routing.gatewayNamespace, `${setting} Gateway namespace`, `${path}/gatewayNamespace`),
    `${setting} Gateway namespace`,
    `${path}/gatewayNamespace`,
  );
  validateKubernetesNamespaceName(
    required(routing.envoyNamespace, `${setting} Envoy namespace`, `${path}/envoyNamespace`),
    `${setting} Envoy namespace`,
    `${path}/envoyNamespace`,
  );
  validatePort(
    routing.envoyHttpsTargetPort ?? 10443,
    setting === "Harness routing"
      ? "Harness routing Envoy HTTPS target port"
      : "Envoy HTTPS target port",
    `${path}/envoyHttpsTargetPort`,
  );
}

export function validateGatewayRouting(routing: KubernetesGatewayRoutingOptions): void {
  if (asRecord(routing) === undefined) {
    throw configurationConstraintFailure(
      "Gateway routing must be explicitly configured.",
      "/gatewayRouting",
    );
  }
  if (routing.hostname !== undefined) {
    if (typeof routing.hostname !== "string") {
      throw configurationConstraintFailure(
        "Gateway routing hostname must be a DNS hostname without a port or path.",
        "/gatewayRouting/hostname",
      );
    }
    if (routing.hostname.length > 0) {
      validateDnsHostname(routing.hostname, "Gateway routing hostname", "/gatewayRouting/hostname");
    }
  }
  validatePort(
    routing.endpointPort ?? 443,
    "Gateway routing endpoint port",
    "/gatewayRouting/endpointPort",
  );
  validateGatewayRoutingTarget(routing, "Gateway routing");
  validatePublicRouting(routing);
}

function validateCodexSeccompProfile(value: unknown): string {
  const path = "/runtime/codexSeccompProfile";
  const profile = required(value, "Codex seccomp localhost profile", path);
  const segments = profile.split("/");
  if (
    isAbsolute(profile) ||
    profile.includes("\\") ||
    segments.some((segment) => segment === "" || segment === "." || segment === "..") ||
    segments.some((segment) => segment.toLowerCase() === "unconfined")
  ) {
    throw configurationConstraintFailure(
      "Codex seccomp localhost profile must be a relative profile path without traversal or unconfined mode.",
      path,
    );
  }
  return profile;
}

// The kubelet's waiting reasons while it cannot pull a container image: ErrImagePull on a
// failed pull, then ImagePullBackOff between retries (finding 1762).
const IMAGE_PULL_WAITING_REASONS: ReadonlySet<unknown> = new Set([
  "ErrImagePull",
  "ImagePullBackOff",
]);

// A runtime container with this many consecutive unexplained exits, waiting in the kubelet's
// crash-loop backoff, fails startup (finding 3041). A slow start, an image pull or one exit
// cannot reach it. Without a count, the exits are the restart count plus one: in backoff the
// kubelet has not yet counted the restart it waits for.
const CRASH_LOOP_EXITS = 3;

// The consecutive unexplained exits a Gateway wrapper states in its termination message: 0
// for a deliberate restart, even one that then exits with another status (killed while it
// stops), or undefined without a count (a Pod started before the wrapper kept one).
function unexplainedExitCount(message: unknown): number | undefined {
  if (typeof message === "string" && message.startsWith(DELIBERATE_RESTART_MESSAGE)) {
    return 0;
  }
  if (typeof message !== "string" || !message.startsWith(UNEXPLAINED_EXITS_MESSAGE)) {
    return undefined;
  }
  const count = message.slice(UNEXPLAINED_EXITS_MESSAGE.length);
  return /^[0-9]{1,6}$/u.test(count) ? Number(count) : undefined;
}

// True when one of a Pod's containers or init containers waits on an image pull.
function podWaitsOnImagePull(pod: unknown): boolean {
  const status = asRecord(asRecord(pod)?.status);
  return [status?.initContainerStatuses, status?.containerStatuses].some(
    (statuses) =>
      Array.isArray(statuses) &&
      statuses.some((item) =>
        IMAGE_PULL_WAITING_REASONS.has(asRecord(asRecord(asRecord(item)?.state)?.waiting)?.reason),
      ),
  );
}

function findContainerStatus(states: unknown, container: string): KubernetesRecord | undefined {
  return Array.isArray(states)
    ? states.map(asRecord).find((state) => state?.name === container)
    : undefined;
}

function runtimeImageCommit(value: unknown): string | null {
  return typeof value === "string" && /^[a-f0-9]{40}$/.test(value) ? value : null;
}

function observedPodMatchingSelector(
  item: unknown,
  namespace: string,
  labels: Readonly<Record<string, string>>,
): KubernetesRecord | undefined {
  const pod = asRecord(item);
  const metadata = asRecord(pod?.metadata);
  const podLabels = asRecord(metadata?.labels);
  if (
    pod === undefined ||
    (pod.apiVersion !== undefined && pod.apiVersion !== "v1") ||
    (pod.kind !== undefined && pod.kind !== "Pod") ||
    metadata === undefined ||
    !isNonEmptyString(metadata.name) ||
    metadata.namespace !== namespace ||
    podLabels === undefined ||
    Object.entries(labels).some(([key, value]) => podLabels[key] !== value)
  ) {
    return undefined;
  }
  return pod;
}

function labelsToSelector(labels: Readonly<Record<string, string>>): string {
  return Object.entries(labels)
    .map(([key, value]) => `${key}=${value}`)
    .join(",");
}

/** A staged revision's recorded Driver still names the selected Driver after a
 * configuration change: the same identity and implementation, and a well-formed
 * configuration digest that may differ from the current one. */
export function sameStagedDriverAcrossConfiguration(
  recorded: DriverRegistrationRef | undefined,
  current: DriverRegistrationRef | undefined,
): boolean {
  return (
    recorded !== undefined &&
    current !== undefined &&
    recorded.id === current.id &&
    recorded.implementation === current.implementation &&
    typeof recorded.configurationId === "string" &&
    /^[0-9a-f]{64}$/u.test(recorded.configurationId)
  );
}

export function kubernetesNamespaceName(namespaceId: string): string {
  const id = required(namespaceId, "Platform Namespace ID");
  return managedNamespaceName(id);
}

const KUBELET_LOG_UNAVAILABLE =
  /^unable to retrieve container logs for [a-z][a-z0-9+.-]{0,31}:\/\/[0-9a-f]{1,128}\r?\n?$/;

function kubernetesRuntimeLogLine(line: string): AgentRuntimeLogChunk["lines"][number] {
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d{1,9})?(Z|[+-]\d{2}:\d{2}) (.*)$/s.exec(
    line,
  );
  if (match === null) {
    return { time: null, raw: line };
  }
  const date = match[1]!;
  const fraction = match[2] ?? "";
  const zone = match[3]!;
  const raw = match[4]!;
  if (zone === "Z") {
    return { time: `${date}${fraction}Z`, raw };
  }
  const parsed = Date.parse(`${date}${zone}`);
  if (!Number.isFinite(parsed) || new Date(`${date}Z`).toISOString().slice(0, 19) !== date) {
    return { time: null, raw: line };
  }
  const utc = new Date(parsed).toISOString();
  // The existing UTC cursor format accepts four-digit years only.
  if (utc.length !== 24) {
    return { time: null, raw: line };
  }
  // Offset conversion changes whole seconds; retain the original nanosecond fraction.
  return { time: `${utc.slice(0, 19)}${fraction}Z`, raw };
}

function previousKubernetesNamespaceName(namespaceId: string): string {
  const id = required(namespaceId, "Platform Namespace ID");
  const slug =
    id
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 46)
      .replace(/-+$/g, "") || "ns";
  return `oce-${slug}-${sha256Hex(id, 12)}`;
}

function isManagedKubernetesNamespaceName(
  name: string,
  namespaceId: string,
  labels: Record<string, string>,
): boolean {
  return (
    name === kubernetesNamespaceName(namespaceId) ||
    name === previousKubernetesNamespaceName(namespaceId) ||
    // A released split-layout storage namespace adopted as the tenant namespace in place
    // (docs/guides/deploy/split-layout-upgrade.md). It keeps its storage label.
    (name === kubernetesGatewayNamespaceName(namespaceId) &&
      labels["openclaw.dev/gateway-namespace"] === namespaceId)
  );
}

export function kubernetesGatewayNamespaceName(namespaceId: string): string {
  return `oce-gateways-${sha256Hex(required(namespaceId, "Platform Namespace ID"), 24)}`;
}

/**
 * A single operator-provisioned Namespace, pinned after bootstrap by its server UID.
 * This is installation input, never a tenant-selected placement or an adoption path.
 */
export class PreprovisionedKubernetesNamespace {
  readonly namespaceId: string;
  readonly name: string;
  private readonly uid: string;
  private readonly gateway: string;

  readonly operatorPolicies: readonly { readonly name: string; readonly spec: unknown }[];

  constructor(
    binding: string,
    routing: KubernetesGatewayRoutingOptions,
    policies: readonly Readonly<Record<string, unknown>>[] = [],
  ) {
    const { namespaceId, uid } = JSON.parse(binding);
    if (
      typeof namespaceId !== "string" ||
      !/^ns_[a-zA-Z0-9_-]{1,60}$/.test(namespaceId) ||
      typeof uid !== "string" ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(uid)
    ) {
      throw new ConfigurationFailure(
        "A preprovisioned Namespace requires its exact OCE ID and Kubernetes UID.",
      );
    }
    this.namespaceId = namespaceId;
    this.name = kubernetesNamespaceName(namespaceId);
    this.uid = uid;
    this.operatorPolicies = Object.freeze(
      policies.map((policy) => {
        const metadata = asRecord(policy.metadata);
        if (
          policy.apiVersion !== "networking.k8s.io/v1" ||
          !isNonEmptyString(metadata?.name) ||
          (metadata.namespace !== undefined && metadata.namespace !== this.name) ||
          !asRecord(policy.spec)
        ) {
          throw new ConfigurationFailure(
            "Operator network policy must target this bound Namespace and declare its spec.",
          );
        }
        return Object.freeze({ name: metadata.name, spec: structuredClone(policy.spec) });
      }),
    );
    this.gateway = gatewayMembership(routing);
    Object.freeze(this);
  }

  async read(client: CoreV1Api, namespaceId: string): Promise<{ readonly name: string }> {
    if (namespaceId !== this.namespaceId) {
      throw new OwnershipFailure(
        "This Installation is bound to a different preprovisioned Namespace.",
      );
    }
    const observed = await client.readNamespace({ name: this.name });
    this.verify(observed);
    return { name: this.name };
  }

  verify(observed: { metadata?: V1ObjectMeta; status?: { phase?: unknown } }): void {
    const { metadata: m, status } = observed;
    const labels = m?.labels ?? {};
    if (
      m?.name !== this.name ||
      m.uid !== this.uid ||
      m.deletionTimestamp !== undefined ||
      status?.phase !== "Active" ||
      m.annotations?.["openclaw.dev/namespace-lifecycle"] !== "preprovisioned" ||
      m.annotations["openclaw.dev/namespace-id"] !== this.namespaceId ||
      labels["app.kubernetes.io/managed-by"] !== MANAGER ||
      labels["openclaw.dev/namespace"] !== this.namespaceId ||
      labels["openclaw.dev/gateway-namespace"] !== this.namespaceId ||
      labels[GATEWAY_MEMBERSHIP_LABEL] !== this.gateway ||
      ["enforce", "audit", "warn"].some(
        (mode) => labels[`pod-security.kubernetes.io/${mode}`] !== "restricted",
      )
    ) {
      throw new OwnershipFailure(
        "Preprovisioned Kubernetes Namespace identity, ownership, gateway membership, Pod Security or lifecycle does not match the Installation.",
      );
    }
  }
}

function gatewayMembership(routing: KubernetesGatewayRoutingOptions): string {
  return sha256Hex(`${routing.gatewayNamespace}/${routing.gatewayName}`, 12);
}

/** The commissioned identity shared by Compute and the tenant storage Drivers. */
export class StockKubernetesNamespace {
  readonly namespaceId: string;
  readonly namespaceName: string;
  readonly policyVersion: NonNullable<
    KubernetesComputeDriverOptions["stockTenantAdmission"]
  >["policyVersion"];
  private readonly namespaceUid: string;
  private readonly gateway: string;

  private constructor(
    pin: NonNullable<KubernetesComputeDriverOptions["stockTenantAdmission"]>,
    routing: KubernetesGatewayRoutingOptions,
  ) {
    this.namespaceId = pin.namespaceId;
    this.namespaceName = pin.namespaceName;
    this.namespaceUid = pin.namespaceUid;
    this.policyVersion = pin.policyVersion;
    this.gateway = gatewayMembership(routing);
    Object.freeze(this);
  }

  static from(options: KubernetesComputeDriverOptions): StockKubernetesNamespace | undefined {
    if (!options.stockTenantAdmission) {
      return undefined;
    }
    if (!options.gatewayRouting) {
      throw new ConfigurationFailure("Stock tenant admission requires Gateway routing.");
    }
    return new StockKubernetesNamespace(options.stockTenantAdmission, options.gatewayRouting);
  }

  isBound(namespaceId: string): boolean {
    return namespaceId === this.namespaceId;
  }

  matches(namespaceId: string, name?: string): boolean {
    return namespaceId === this.namespaceId || (name !== undefined && name === this.namespaceName);
  }

  assertClusterVersion(version: ReturnType<typeof kubernetesVersion>): void {
    if (`v${version.parts[0]}.${version.parts[1]}` !== this.policyVersion) {
      throw new OwnershipFailure(
        `Stock tenant admission requires Kubernetes ${this.policyVersion}.`,
      );
    }
  }

  assertNotExternal(namespaceId: string, selection: string): void {
    if (this.matches(namespaceId, selection)) {
      throw new OwnershipFailure("Stock tenant admission cannot adopt an external Namespace.");
    }
  }

  assertDeletionAllowed(namespace: Readonly<Namespace>): void {
    if (this.matches(namespace.id, namespace.existingNamespace)) {
      throw new OwnershipFailure(
        "Stop and clean up workloads, restore Restricted and remove the stock tenant binding before Namespace deletion.",
      );
    }
  }

  assertPlacement(namespaceId: string, name: string, external: boolean): void {
    if (namespaceId !== this.namespaceId || name !== this.namespaceName || external) {
      throw new OwnershipFailure("Stock tenant placement does not match the managed Namespace.");
    }
  }

  verify(
    namespaceId: string,
    namespace: { metadata?: V1ObjectMeta; status?: { phase?: unknown } },
    external = false,
  ): { readonly name: string; readonly external: boolean } {
    const { metadata } = namespace;
    const labels = metadata?.labels ?? {};
    if (
      external ||
      namespaceId !== this.namespaceId ||
      metadata?.name !== this.namespaceName ||
      metadata.uid !== this.namespaceUid ||
      metadata.deletionTimestamp !== undefined ||
      namespace.status?.phase !== "Active" ||
      metadata.annotations?.["openclaw.dev/namespace-lifecycle"] !== undefined ||
      labels["kubernetes.io/metadata.name"] !== this.namespaceName ||
      labels["openclaw.dev/gateway-namespace"] !== this.namespaceId ||
      labels[GATEWAY_MEMBERSHIP_LABEL] !== this.gateway ||
      ["enforce", "audit", "warn"].some((mode) => {
        const label = `pod-security.kubernetes.io/${mode}`;
        return (
          labels[label] !== (mode === "enforce" ? "baseline" : "restricted") ||
          labels[`${label}-version`] !== this.policyVersion
        );
      })
    ) {
      throw new OwnershipFailure(
        "Stock tenant identity, lifecycle, Gateway membership or Pod Security does not match the Installation.",
      );
    }
    return verifiedKubernetesNamespace(metadata, namespaceId);
  }
}

/** Resolve the exact-owned storage target: shared tenant or two-cluster control namespace. */
export async function resolveKubernetesControlNamespace(
  client: CoreV1Api,
  namespaceId: string,
  stockNamespace?: StockKubernetesNamespace,
): Promise<{ readonly name: string }> {
  const discovered = await client.listNamespace({
    labelSelector: `openclaw.dev/gateway-namespace=${namespaceId}`,
    timeoutSeconds: Math.ceil(REQUEST_TIMEOUT_MS / 1000),
  });
  if (!Array.isArray(discovered?.items) || discovered.items.length !== 1) {
    throw new OwnershipFailure("Canonical tenant storage requires exactly one namespace.");
  }
  const observed = discovered.items[0]!;
  const metadata = observed.metadata;
  const name = required(metadata?.name, "Canonical tenant storage namespace");
  if (
    metadata?.labels?.["openclaw.dev/gateway-namespace"] !== namespaceId ||
    metadata.annotations?.["openclaw.dev/namespace-id"] !== namespaceId
  ) {
    throw new OwnershipFailure("Refusing an unowned control-plane storage namespace.");
  }
  if (metadata.labels?.["openclaw.dev/namespace"] !== undefined) {
    verifiedKubernetesNamespace(metadata, namespaceId);
  } else if (
    name !== kubernetesGatewayNamespaceName(namespaceId) ||
    metadata.labels?.["app.kubernetes.io/managed-by"] !== MANAGER
  ) {
    throw new OwnershipFailure("Refusing an unowned control-plane storage namespace.");
  }
  if (observed.status?.phase !== "Active" || metadata.deletionTimestamp !== undefined) {
    throw new DependencyUnavailableError("Control-plane storage namespace is unavailable.");
  }
  if (stockNamespace?.matches(namespaceId, name)) {
    stockNamespace.verify(namespaceId, observed);
    // Discovery and the named read must both identify the commissioned Namespace.
    // Its lifecycle guard must also protect the interval before the namespaced operation.
    stockNamespace.verify(namespaceId, await client.readNamespace({ name }));
  }
  return { name };
}

function verifiedKubernetesNamespace(
  metadata: V1ObjectMeta | undefined,
  namespaceId: string,
): { readonly name: string; readonly external: boolean } {
  const name = metadata?.name;
  const labels = metadata?.labels;
  const annotations = metadata?.annotations;
  if (
    typeof name !== "string" ||
    name.length === 0 ||
    labels?.["openclaw.dev/namespace"] !== namespaceId ||
    annotations?.["openclaw.dev/namespace-id"] !== namespaceId
  ) {
    throw new OwnershipFailure(
      `Refusing an unowned Kubernetes namespace for tenant ${namespaceId}.`,
    );
  }
  if (annotations["openclaw.dev/namespace-lifecycle"] === "preprovisioned") {
    throw new OwnershipFailure(
      "This preprovisioned Namespace requires an explicit Installation binding.",
    );
  }
  const external = annotations["openclaw.dev/namespace-lifecycle"] === "external";
  if (!external) {
    if (
      !isManagedKubernetesNamespaceName(name, namespaceId, labels) ||
      labels["app.kubernetes.io/managed-by"] !== MANAGER
    ) {
      throw new OwnershipFailure(
        `Refusing Kubernetes namespace ${name} without external ownership.`,
      );
    }
  } else {
    for (const mode of ["enforce", "audit", "warn"]) {
      if (labels[`pod-security.kubernetes.io/${mode}`] !== "restricted") {
        throw new OwnershipFailure(
          `Existing Kubernetes namespace ${name} requires restricted Pod Security.`,
        );
      }
    }
  }
  return { name, external };
}

// Keeps the route diagnostic apart from the browser credential failure in operator logs.
class BrowserRouteUnavailableError extends DependencyUnavailableError {}

class InactiveKubernetesNamespace extends OwnershipFailure {
  readonly namespaceName: string;

  constructor(namespaceName: string) {
    super(`Existing Kubernetes namespace ${namespaceName} must be active.`);
    this.namespaceName = namespaceName;
  }
}

export async function resolveKubernetesNamespace(
  client: CoreV1Api,
  namespaceId: string,
  requireActiveManagedNamespace = false,
): Promise<{ readonly name: string; readonly external: boolean }> {
  const observed = await client.listNamespace({
    labelSelector: `openclaw.dev/namespace=${namespaceId}`,
    timeoutSeconds: Math.ceil(REQUEST_TIMEOUT_MS / 1000),
  });
  if (!Array.isArray(observed?.items)) {
    throw new OwnershipFailure("Kubernetes namespace discovery returned invalid resources.");
  }
  if (observed.items.length > 1) {
    throw new OwnershipFailure(`Multiple Kubernetes namespaces claim tenant ${namespaceId}.`);
  }
  let namespace = observed.items[0];
  if (observed.items.length === 0) {
    const name = kubernetesNamespaceName(namespaceId);
    const fallback = { name, external: false };
    if (!requireActiveManagedNamespace) {
      return fallback;
    }
    // A namespace without the tenant label is invisible to discovery.
    try {
      namespace = await client.readNamespace({ name });
    } catch (error) {
      if (numericErrorStatus(error) === 404) {
        return fallback;
      }
      throw error;
    }
    if (namespace?.metadata?.name !== name) {
      throw new OwnershipFailure("Kubernetes namespace discovery returned invalid resources.");
    }
  }
  const placement = verifiedKubernetesNamespace(namespace?.metadata, namespaceId);
  if (
    (placement.external || requireActiveManagedNamespace) &&
    (namespace?.status?.phase !== "Active" || namespace.metadata?.deletionTimestamp !== undefined)
  ) {
    throw new InactiveKubernetesNamespace(placement.name);
  }
  return placement;
}

// OCC admission requires every configured Agent entry to share this primary model.
// The isolated probe sets it explicitly instead of invoking native roster selection.
function harnessPrimaryModel(
  configuration: OpenClawConfigurationDocument,
  missing: () => Error = () =>
    new ConfigurationFailure("Harness authentication requires an explicit primary model."),
): string {
  const agents = asRecord(configuration.agents);
  const defaults = asRecord(agents?.defaults);
  const selection =
    defaults?.model ??
    Object.values(asRecord(agents?.entries) ?? {})
      .map((entry) => asRecord(entry)?.model)
      .find((model) => model !== undefined);
  const model = typeof selection === "string" ? selection : asRecord(selection)?.primary;
  if (typeof model !== "string" || model.trim().length === 0) {
    throw missing();
  }
  return model;
}

// The startup model probe gets only the selected provider's settings, the primary model's entry
// and the binding's credential, so a reference there (other than the binding's apiKey) cannot
// resolve. Another Compute may resolve it, so Configuration save accepts it; Kubernetes admission
// names the setting, never its value (finding 2828). On Dedicated OpenClaw (`nativeAuthMethod`
// set) the probe gets the primary model's entry as nativeRuntimeConfiguration renders it for the
// native worker: no other entry can supply its endpoint (findings 2882, 2883), and the probe
// resolves the same model ID and checked endpoint as the worker (finding 2903). The checked
// endpoint is the provider default, not a row setting (finding 2904). No other authored provider
// setting reaches that probe, as none reaches the worker (finding 2905).
function harnessProbeConfiguration(
  configuration: OpenClawConfigurationDocument,
  embedded = false,
  settingError: (setting: string, requirement: string) => Error = preparationSettingError,
  nativeAuthMethod?: HarnessAuthSnapshot["method"],
): object {
  const model = harnessPrimaryModel(configuration);
  const { providerId, environmentName } = harnessModelAuthentication(configuration, embedded);
  const provider = asRecord(asRecord(asRecord(configuration.models)?.providers)?.[providerId]);
  let fragment: Record<string, unknown> | undefined =
    provider === undefined ? undefined : { ...provider };
  if (fragment !== undefined) {
    delete fragment.apiKey;
  }
  const defaults = asRecord(asRecord(configuration.agents)?.defaults);
  const modelEntry = asRecord(asRecord(defaults?.models)?.[model]);
  const reference =
    modelProviderReferenceSetting(fragment, keyedSettingPath("models.providers", providerId)) ??
    modelProviderReferenceSetting(modelEntry, keyedSettingPath("agents.defaults.models", model));
  if (reference !== undefined) {
    throw settingError(reference, MODEL_PROVIDER_REFERENCE_REQUIREMENT);
  }
  // A custom provider has no ambient native key name. Its isolated probe uses only
  // the Compute-owned process environment, not caller Secret provider configuration.
  if (fragment !== undefined && environmentName === CUSTOM_MODEL_API_KEY) {
    fragment.apiKey = { source: "env", provider: "default", id: CUSTOM_MODEL_API_KEY };
  }
  if (nativeAuthMethod !== undefined) {
    // An authored row may carry the provider prefix (openai/<id>); OpenClaw's probe then cannot
    // route a known model whose row endpoint differs from the provider's, while the worker gets
    // the split ID. The rendered row also makes its checked endpoint the provider default, so an
    // unchecked provider baseUrl never reaches the probe.
    const rendered = nativeRuntimeConfiguration(configuration, settingError, nativeAuthMethod);
    const { id } = splitModelRef(model);
    // The rendering holds one row for each selected model, the primary included.
    const primary = rendered.models.providers.openai.models.find((row) => row.id === id)!;
    // The row inherits its endpoint from the provider and the provider API is the row's, so the
    // runtime's upfront credential check, which skips rows with their own baseUrl or another
    // API, still applies (finding 2904). The worker gets provider-level model metadata on the
    // row; on the provider it fails the probe's validation, and any other key skips that check.
    const { baseUrl, ...row } = primary;
    fragment = { baseUrl, api: row.api, models: [row] };
  }
  return {
    agents: {
      defaults: {
        model,
        models: { [model]: { ...modelEntry, agentRuntime: { id: "openclaw" } } },
      },
    },
    ...(fragment === undefined ? {} : { models: { providers: { [providerId]: fragment } } }),
  };
}

// The immutable model selection owns both native credential projection and probing.
function harnessModelAuthentication(
  configuration: OpenClawConfigurationDocument,
  embedded = false,
) {
  const providerId = splitModelRef(harnessPrimaryModel(configuration)).provider;
  if (providerId === "openai" || providerId === "codex") {
    return { providerId, environmentName: MODEL_API_KEY };
  }
  if (providerId === "anthropic") {
    return { providerId, environmentName: "ANTHROPIC_API_KEY" };
  }
  const provider = asRecord(asRecord(asRecord(configuration.models)?.providers)?.[providerId]);
  if (embedded && provider !== undefined) {
    if (provider.apiKey === undefined) {
      throw callerSettingError(
        `${keyedSettingPath("models.providers", providerId)}.apiKey`,
        `must reference ${CUSTOM_MODEL_API_KEY}, which the Agent's Harness authentication binding supplies`,
      );
    }
    return { providerId, environmentName: CUSTOM_MODEL_API_KEY };
  }
  throw new ConfigurationFailure("Harness authentication requires a compatible model provider.");
}

// Every provider is checked, selected or not: a bare model name or a `/model` switch can still
// reach one (finding 1291), as the credential header rule assumes. Dedicated Codex makes no
// model request from its Gateway, so it refuses every apiKey; OpenClaw accepts one only on the
// binding's provider, referencing the binding's environment. On a Preset save, a provider key
// that waits on an unfilled variable is checked once filled, and so is an apiKey whose value or
// `secrets` source does: only the rules that hold whatever fills it run here.
function requireProviderApiKeys(
  configuration: Readonly<OpenClawConfigurationDocument>,
  openclaw: boolean,
  authentication: { readonly providerId: string; readonly environmentName: string },
  referencesOnly = false,
  options?: ConfigurationValidationOptions,
): void {
  const providers = asRecord(asRecord(configuration.models)?.providers) ?? {};
  for (const [provider, value] of Object.entries(providers)) {
    const config = asRecord(value);
    if (
      config?.apiKey === undefined ||
      (referencesOnly && config.apiKey !== null && !isCredentialReference(config.apiKey)) ||
      options?.unresolved?.(["models", "providers", provider], true) !== undefined
    ) {
      continue;
    }
    const setting = `${keyedSettingPath("models.providers", provider)}.apiKey`;
    if (!openclaw) {
      throw callerSettingError(
        setting,
        "must be unset: Dedicated Codex receives model credentials from the Agent's Harness authentication binding",
      );
    }
    if (provider !== authentication.providerId) {
      throw callerSettingError(
        setting,
        `must be unset: the Agent's Harness authentication binding serves only ${authentication.providerId} models`,
      );
    }
    if (config.apiKey === `\${${authentication.environmentName}}`) {
      continue;
    }
    const ref = asRecord(config.apiKey);
    const secrets = asRecord(configuration.secrets);
    const sources = asRecord(secrets?.providers);
    // A string apiKey here is `${NAME}`, which holds no variable; a SecretRef, its secrets source
    // and the default env alias may wait on one (a source key that does may become ref.provider).
    if (
      waitsOnVariable(ref, ["models", "providers", provider, "apiKey"], options) ||
      waitsOnVariable(asRecord(secrets?.defaults)?.env, ["secrets", "defaults", "env"], options) ||
      Object.keys(sources ?? {}).some(
        (name) =>
          options?.unresolved?.(["secrets", "providers", name], true) !== undefined ||
          (name === ref?.provider &&
            waitsOnVariable(sources?.[name], ["secrets", "providers", name], options)),
      )
    ) {
      continue;
    }
    const source =
      typeof ref?.provider === "string" ? asRecord(sources?.[ref.provider]) : undefined;
    // OpenClaw reads an env ref on its default env provider alias (secrets.defaults.env, else
    // "default") from the process environment, unless that name is configured as an env provider
    // (isBuiltInDefaultSecretProviderRef), so such a ref needs no secrets.providers entry.
    const defaultEnv = asRecord(secrets?.defaults)?.env;
    const builtInEnv =
      source?.source !== "env" &&
      ref?.provider ===
        (typeof defaultEnv === "string" && defaultEnv.trim() !== ""
          ? defaultEnv.trim()
          : "default");
    if (
      !ref ||
      Object.keys(ref).length !== 3 ||
      ref.source !== "env" ||
      ref.id !== authentication.environmentName ||
      !(
        builtInEnv ||
        (source?.source === "env" &&
          (source.allowlist === undefined ||
            (Array.isArray(source.allowlist) &&
              source.allowlist.includes(authentication.environmentName))))
      )
    ) {
      throw callerSettingError(
        setting,
        `must be \${${authentication.environmentName}} or an env SecretRef to ${authentication.environmentName}, which the Agent's Harness authentication binding supplies`,
      );
    }
  }
}

// A `${NAME}` or SecretRef-shaped value, as the Configuration Driver admits in a credential field
// (model-auth.ts); it refuses anything else but null as an inline credential, with its own message.
function isCredentialReference(value: unknown): boolean {
  if (typeof value === "string") {
    return /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(value);
  }
  const reference = asRecord(value);
  return (
    reference !== undefined &&
    Object.keys(reference).length === 3 &&
    [reference.source, reference.provider, reference.id].every(isNonEmptyString)
  );
}

/**
 * The Configuration without the fallbacks and `models` policy keys whose provider waits on an
 * unfilled Preset variable, which the Harness resolution would refuse as another provider
 * (switching every rule off); the rules check the rest and the launch checks them once filled.
 * An agents.entries model whose own provider does is dropped too: the entry must select the
 * defaults' primary once filled, so it resolves as the defaults do.
 */
function withoutVariableProviders(
  configuration: Readonly<OpenClawConfigurationDocument>,
  options: ConfigurationValidationOptions | undefined,
): Readonly<OpenClawConfigurationDocument> {
  if (options?.unresolved === undefined) {
    return configuration;
  }
  const copy = structuredClone(configuration) as OpenClawConfigurationDocument;
  const agents = asRecord(copy.agents);
  const scopes: [readonly string[], Record<string, unknown> | undefined][] = [
    [["agents", "defaults"], asRecord(agents?.defaults)],
    ...Object.entries(asRecord(agents?.entries) ?? {}).map(
      ([id, entry]): [readonly string[], Record<string, unknown> | undefined] => [
        ["agents", "entries", id],
        asRecord(entry),
      ],
    ),
  ];
  for (const [at, scope] of scopes) {
    if (
      at[1] === "entries" &&
      scope !== undefined &&
      (providerWaitsOnVariable(options, [...at, "model"]) ||
        providerWaitsOnVariable(options, [...at, "model", "primary"]))
    ) {
      delete scope.model;
    }
    const model = asRecord(scope?.model);
    if (model !== undefined && Array.isArray(model.fallbacks)) {
      model.fallbacks = model.fallbacks.filter(
        (_: unknown, index: number) =>
          !providerWaitsOnVariable(options, [...at, "model", "fallbacks", index]),
      );
    }
    const policies = asRecord(scope?.models);
    if (scope !== undefined && policies !== undefined) {
      scope.models = Object.fromEntries(
        Object.entries(policies).filter(
          ([key]) => !providerWaitsOnVariable(options, [...at, "models", key], true),
        ),
      );
    }
  }
  return copy;
}

/**
 * The model provider rules of finding 1291 depend only on the Configuration: the provider is
 * its primary model's (harnessModelAuthentication), and the Harness, Dedicated Codex or
 * OpenClaw, is the one its model policy selects. Every deployment applies them, so Configuration
 * save does too (finding 1299). A draft whose model policy selects no Harness (or no model), or
 * whose primary provider Kubernetes Compute does not support, is left to deployment, which
 * refuses it first; OCC's requireFallbackProviders still names a fallback on another provider.
 * Preset defaults (`options.unresolved`) get the same rules (finding 1305): a primary provider
 * that waits on a variable names no supported provider yet, so the Configuration a launch
 * creates is checked instead, and so is any other setting whose provider waits on one.
 */
function requireConfiguredModelProviders(
  configuration: Readonly<OpenClawConfigurationDocument>,
  options?: ConfigurationValidationOptions,
): string | undefined {
  let harnessId: string;
  let authentication: ReturnType<typeof harnessModelAuthentication>;
  try {
    const resolvable = withoutVariableProviders(configuration, options);
    harnessId = resolveConfiguredHarnessId(resolvable);
    authentication = harnessModelAuthentication(resolvable, harnessId === "openclaw");
  } catch (error) {
    if (error instanceof ConfigurationHarnessError || error instanceof ConfigurationFailure) {
      return;
    }
    throw error;
  }
  requireSelectedModelProvider(
    configuration,
    authentication.providerId,
    harnessId === "codex",
    callerSettingError,
    options,
  );
  // An inline key is left to the Configuration Driver, whose message says to use a Secret.
  requireProviderApiKeys(configuration, harnessId === "openclaw", authentication, true, options);
  return harnessId;
}

// The Harness the Configuration's model policy selects, resolved as requireConfiguredModelProviders
// does, or undefined for a draft that selects none yet: deployment refuses that first.
function configuredHarnessId(
  configuration: Readonly<OpenClawConfigurationDocument>,
  options?: ConfigurationValidationOptions,
): string | undefined {
  try {
    return resolveConfiguredHarnessId(withoutVariableProviders(configuration, options));
  } catch (error) {
    if (error instanceof ConfigurationHarnessError || error instanceof ConfigurationFailure) {
      return undefined;
    }
    throw error;
  }
}

// The error contract caps the message a ConfigurationHarnessError becomes.
const HARNESS_MESSAGE_CAP = 256;

// A dedicated Codex Gateway entrypoint rewrites these settings at every start
// (excludeGatewayLocalCodexTools, pinCodexProviderTransport) and refuses to start
// on a shape it cannot rewrite. Reject those shapes here, before a deployment
// replaces a working Gateway with one that crash-loops. null and absent values
// are replaced at start, so they are accepted. The caller owns this Configuration,
// so the error names the setting path and admission returns it as invalid content.
function requireCodexGatewayConfigurationShape(configuration: OpenClawConfigurationDocument): void {
  const message = (path: string, shape: string) =>
    `Configuration setting ${path} must be ${shape}: a dedicated Codex Gateway cannot apply it otherwise.`;
  const unsupported = (path: string, shape: string) =>
    new ConfigurationHarnessError(message(path, shape));
  // A provider key is submitted and can be any length. Cut it (by whole characters, ending
  // in "…") so the message fits the 256-character error cap with its wording whole, as
  // contract messages cut long paths (configurationFieldMessage in occ's errors.ts cuts a
  // whole setting path the same way).
  const unsupportedProvider = (key: string, rest: string, shape: string) => {
    const room =
      HARNESS_MESSAGE_CAP - Array.from(message(`models.providers.${rest}`, shape)).length;
    const characters = Array.from(key);
    const shown = characters.length <= room ? key : `${characters.slice(0, room - 1).join("")}…`;
    return unsupported(`models.providers.${shown}${rest}`, shape);
  };
  const object = (value: unknown, path: string): Record<string, unknown> | undefined => {
    if (value === undefined || value === null) {
      return undefined;
    }
    const record = asRecord(value);
    if (record === undefined) {
      throw unsupported(path, "an object");
    }
    return record;
  };
  const codex = asRecord(asRecord(asRecord(configuration.plugins)?.entries)?.codex);
  if (codex !== undefined) {
    const excluded = object(codex.config, "plugins.entries.codex.config")?.codexDynamicToolsExclude;
    if (excluded !== undefined && excluded !== null && !Array.isArray(excluded)) {
      throw unsupported("plugins.entries.codex.config.codexDynamicToolsExclude", "a list");
    }
    object(object(configuration.cron, "cron")?.triggers, "cron.triggers");
    const defaults = object(object(configuration.agents, "agents")?.defaults, "agents.defaults");
    const compaction = object(defaults?.compaction, "agents.defaults.compaction");
    object(compaction?.memoryFlush, "agents.defaults.compaction.memoryFlush");
  }
  const providers = object(object(configuration.models, "models")?.providers, "models.providers");
  for (const [key, provider] of Object.entries(providers ?? {})) {
    // The entrypoint matches provider keys as OpenClaw does: trimmed, lowercased.
    const id = key.trim().toLowerCase();
    if (id !== "codex" && id !== "openai") {
      continue;
    }
    const row = asRecord(provider);
    if (row === undefined) {
      throw unsupportedProvider(key, "", "an object");
    }
    // validateConfiguration (requireHarnessCredentialBinding) refuses a models that is not a
    // list first, with the shared message; this keeps the entrypoint's own rule whole.
    if (
      row.models !== undefined &&
      (!Array.isArray(row.models) || !row.models.every((model) => asRecord(model) !== undefined))
    ) {
      throw unsupportedProvider(key, ".models", "a list of objects");
    }
  }
}

const NATIVE_HOOK_RELAY_PATH = ["plugins", "entries", "codex", "config", "appServer"] as const;

// Compute renders plugins.entries.codex.config.appServer.nativeHookRelay for Dedicated Codex
// (gatewayNativeHookRelayConfiguration), so each step of that path must be an object and the
// relay unset. Admission and preparation apply this one rule; preparation alone refused it
// after a dedicated deployment stopped its predecessors (finding 2315).
function requireComputeNativeHookRelay(
  configuration: Readonly<OpenClawConfigurationDocument>,
  createError: (setting: string, requirement: string) => Error,
): void {
  let step: Record<string, unknown> = configuration;
  for (const [index, key] of NATIVE_HOOK_RELAY_PATH.entries()) {
    const value = step[key];
    if (value === undefined || value === null) {
      return;
    }
    const record = asRecord(value);
    if (record === undefined) {
      throw createError(
        NATIVE_HOOK_RELAY_PATH.slice(0, index + 1).join("."),
        "must be an object on Dedicated Codex",
      );
    }
    step = record;
  }
  if (step.nativeHookRelay !== undefined) {
    throw createError(
      `${NATIVE_HOOK_RELAY_PATH.join(".")}.nativeHookRelay`,
      "must be unset on Dedicated Codex: the native hook relay is owned by the Compute Driver",
    );
  }
}

// Dedicated OpenClaw needs one explicit route per selected model. Leave omitted
// token limits and pricing to OpenClaw's catalog and defaults in both the worker and probe.
function nativeRuntimeConfiguration(
  configuration: OpenClawConfigurationDocument,
  createError: (setting: string, requirement: string) => Error,
  authMethod: HarnessAuthSnapshot["method"],
) {
  const defaults = asRecord(asRecord(configuration.agents)?.defaults);
  if (asRecord(defaults?.embeddedAgent)?.runtimeServer !== undefined) {
    throw createError(
      "agents.defaults.embeddedAgent.runtimeServer",
      "must be unset on Dedicated OpenClaw: the selected Compute Driver owns the runtime transport",
    );
  }
  const selections = nativeOpenAiModelSelections(configuration);
  if (selections === undefined) {
    throw new ConfigurationFailure("Harness authentication requires explicit model references.");
  }
  const providers = asRecord(asRecord(configuration.models)?.providers);
  const openai = asRecord(providers?.openai);
  const catalog = "models.providers.openai.models";
  if (openai === undefined || !Array.isArray(openai.models)) {
    throw createError(
      catalog,
      "must list the selected OpenAI models: Dedicated OpenClaw requires an explicit native model catalog",
    );
  }
  if (openai.headers !== undefined) {
    throw createError("models.providers.openai.headers", "must be unset on Dedicated OpenClaw");
  }
  const runtimeModels = selections.map(({ provider, id, matches }) => {
    if (provider !== "openai" || !id) {
      throw createError(
        "agents.defaults.model",
        "and every agents.entries.*.model must select openai/<model> references on Dedicated OpenClaw",
      );
    }
    if (matches.length !== 1) {
      throw createError(
        catalog,
        "must hold exactly one entry for each selected openai model on Dedicated OpenClaw",
      );
    }
    const { entry, index } = matches[0]!;
    const setting = `${catalog}.${index}`;
    if (entry.headers !== undefined) {
      throw createError(`${setting}.headers`, "must be unset on Dedicated OpenClaw");
    }
    const api = entry.api ?? openai.api;
    const baseUrl = entry.baseUrl ?? openai.baseUrl;
    if (!isNonEmptyString(api) || !isNonEmptyString(baseUrl)) {
      throw createError(setting, "must set api and baseUrl here or on models.providers.openai");
    }
    const {
      contextWindow = openai.contextWindow,
      maxTokens = openai.maxTokens,
      cost: pricing = openai.cost,
    } = entry;
    if (
      (contextWindow !== undefined && !isPositiveSafeInteger(contextWindow)) ||
      (maxTokens !== undefined && !isPositiveSafeInteger(maxTokens))
    ) {
      throw createError(
        setting,
        "must use positive integers for supplied contextWindow and maxTokens",
      );
    }
    const cost = asRecord(pricing);
    if (
      pricing !== undefined &&
      (cost === undefined ||
        ["input", "output", "cacheRead", "cacheWrite"].some(
          (key) => typeof cost[key] !== "number" || !Number.isFinite(cost[key]) || cost[key] < 0,
        ))
    ) {
      throw createError(
        `${setting}.cost`,
        "must supply non-negative input, output, cacheRead and cacheWrite prices",
      );
    }
    const endpoint = normalizeOpenAiBaseUrl(baseUrl);
    if (endpoint === undefined || baseUrlRewritesIpv4(baseUrl)) {
      throw createError(
        `${setting}.baseUrl`,
        "(or models.providers.openai.baseUrl) must be an HTTPS endpoint without credentials, query, fragment, or wildcard on Dedicated OpenClaw",
      );
    }
    if (authMethod !== "credential_source" && endpoint !== "https://api.openai.com/v1") {
      throw createError(
        `${setting}.baseUrl`,
        "(or models.providers.openai.baseUrl) must be https://api.openai.com/v1 unless harnessAuth.method is credential_source",
      );
    }
    if (entry.reasoning !== undefined && typeof entry.reasoning !== "boolean") {
      throw createError(`${setting}.reasoning`, "must be true or false");
    }
    const input = entry.input;
    if (
      input !== undefined &&
      (!Array.isArray(input) ||
        input.length === 0 ||
        input.some((kind) => kind !== "text" && kind !== "image"))
    ) {
      throw createError(`${setting}.input`, 'must be a nonempty list of "text" and "image"');
    }
    const thinkingLevelMap = asRecord(entry.thinkingLevelMap);
    if (
      entry.thinkingLevelMap !== undefined &&
      (thinkingLevelMap === undefined ||
        Object.values(thinkingLevelMap).some(
          (value) => value !== null && typeof value !== "string",
        ))
    ) {
      throw createError(
        `${setting}.thinkingLevelMap`,
        "must map thinking levels to strings or null",
      );
    }
    return {
      id,
      api,
      baseUrl: endpoint,
      name: isNonEmptyString(entry.name) ? entry.name : id,
      contextWindow,
      maxTokens,
      ...(entry.reasoning === undefined ? {} : { reasoning: entry.reasoning }),
      ...(thinkingLevelMap === undefined ? {} : { thinkingLevelMap }),
      cost: cost && {
        input: cost.input,
        output: cost.output,
        cacheRead: cost.cacheRead,
        cacheWrite: cost.cacheWrite,
      },
      ...(input === undefined ? {} : { input }),
    };
  });
  return {
    models: {
      providers: {
        openai: {
          baseUrl: runtimeModels[0]!.baseUrl,
          apiKey: { source: "env", provider: "model", id: MODEL_API_KEY },
          models: runtimeModels,
        },
      },
    },
    secrets: { providers: { model: { source: "env", allowlist: [MODEL_API_KEY] } } },
  };
}

// OpenClaw's default Agent (the sole entry, or a named session store or system owner) keeps
// its own workspace, while the Gateway, file transfer and workspace files address main. A
// dedicated Codex Gateway binds only main to its Harness workspace node (finding 969), and a
// non-main owner would make chats run as another Agent, so the same rules apply to it. A
// refusal, not a rewrite: OCC skips this on status reads. Each refusal names the setting and
// the rule it breaks, as requireOpenClawRoster's do. It runs after requireOpenClawRoster, so
// agents and agents.entries are objects when present, and an explicit roster has at least one
// entry.
function requireDedicatedMainAgentDefault(
  configuration: OpenClawConfigurationDocument,
  topology: "Dedicated OpenClaw" | "Dedicated Codex",
): void {
  const agents = asRecord(configuration.agents);
  const defaults = asRecord(agents?.defaults);
  // OpenClaw matches normalized ids case-insensitively, as the OpenShell workspace pin does.
  const isMain = (id: unknown) => typeof id === "string" && id.trim().toLowerCase() === "main";
  for (const owner of ["sessionStore", "systemAgent"] as const) {
    const agentId = asRecord(defaults?.[owner])?.agentId;
    if (agentId !== undefined && !isMain(agentId)) {
      throw new ConfigurationHarnessError(
        `${topology} serves the main Agent: set agents.defaults.${owner}.agentId to main, or remove it.`,
      );
    }
  }
  const entries = Object.entries(asRecord(agents?.entries) ?? {});
  // OpenClaw reads a missing or empty roster as `{ main: {} }` unless ownership is explicit,
  // which requireOpenClawRoster refuses.
  if (entries.length === 0) {
    return;
  }
  // Other spellings normalize to ids OpenClaw may match first, so keys must be canonical.
  const spelled = entries.find(([id]) => !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(id));
  if (spelled !== undefined) {
    throw new ConfigurationHarnessError(
      agentEntryMessage(
        spelled[0],
        (path) =>
          `${topology} rejects the Agent ID in ${path}: use up to 64 letters, digits, _ or -, starting with a letter or digit.`,
      ),
    );
  }
  if (!entries.some(([id]) => isMain(id))) {
    throw new ConfigurationHarnessError(
      `${topology} serves the main Agent: add agents.entries.main, or rename an entry to main.`,
    );
  }
}

function revisionProgram(revision: AgentRevision): OpenClawProgram {
  const program = openClawProgram(revision.harness);
  if (program === undefined) {
    throw new ConfigurationFailure("AgentRevision Harness execution topology is unsupported.");
  }
  return program;
}

function requireNativeWorkerSandbox(
  program: OpenClawProgram | undefined,
  sandboxDriver: SandboxDriver | undefined,
): void {
  if (program === "native-worker" && !provisionsDedicatedOpenClaw(sandboxDriver)) {
    throw new ConfigurationFailure(DEDICATED_OPENCLAW_SANDBOX_REQUIRED);
  }
}

function gatewayRuntimeAuditNames(agentId: string, revisionId: string) {
  const secret = `runtime-audit-${sha256Hex(JSON.stringify([agentId, revisionId]), 24)}`;
  return { secret, config: `${secret}-ca`, policy: `allow-${secret}` };
}

function gatewayAuditPluginDocument(
  config: OpenClawConfigurationDocument,
  rendering: "current" | "beforeConversationCapture",
): OpenClawConfigurationDocument {
  const id = RUNTIME_AUDIT_PLUGIN;
  const plugins = asRecord(config.plugins) ?? {};
  const allow = plugins.allow;
  const deny = plugins.deny;
  const entries = asRecord(plugins.entries);
  const plugin = asRecord(entries?.[id]);
  const hooks = asRecord(plugin?.hooks) ?? {};
  if (
    plugins.enabled === false ||
    plugin?.enabled === false ||
    (Array.isArray(deny) &&
      deny.some((entry) => typeof entry === "string" && entry.trim().toLowerCase() === id))
  ) {
    throw new ConfigurationFailure(
      `Control Plane audit requires the ${id} Gateway plugin. Enable plugins, enable ${id}, and remove it from plugins.deny.`,
    );
  }
  const load = asRecord(plugins.load) ?? {};
  const paths = Array.isArray(load.paths) ? load.paths : [];
  return {
    ...config,
    plugins: {
      ...plugins,
      ...(Array.isArray(allow) && allow.length > 0 ? { allow: [...new Set([...allow, id])] } : {}),
      load: { ...load, paths: [...new Set([...paths, "/app/oce-plugins/" + id])] },
      entries: {
        ...entries,
        [id]: {
          ...plugin,
          enabled: true,
          ...(rendering === "current"
            ? {
                hooks: {
                  ...hooks,
                  allowConversationAccess: hooks.allowConversationAccess !== false,
                },
              }
            : {}),
        },
      },
    } as Record<string, OpenClawConfigurationValue>,
  };
}

function validateGatewaySnapshotSize(
  data: Readonly<Record<string, string>>,
  Failure: new (message: string) => Error = ConfigurationFailure,
): void {
  const bytes = Object.values(data).reduce((sum, value) => sum + Buffer.byteLength(value), 0);
  if (bytes > MAX_KUBERNETES_DATA_BYTES) {
    throw new Failure(GATEWAY_SNAPSHOT_LIMIT_MESSAGE);
  }
}

function gatewayConfigurationDocument(
  revision: AgentRevision,
  program: OpenClawProgram,
  pluginRuntime?: PluginRuntimeSpec,
): OpenClawConfigurationDocument {
  const gateway = () =>
    pluginRuntime?.kind === "codex" && pluginRuntime.modelEndpoint !== undefined
      ? codexGatewayModelConfiguration(revision.configuration, pluginRuntime.modelEndpoint)
      : revision.configuration;
  return match(program)
    .with("gateway", gateway)
    .with("native-worker", () => nativeWorkerGatewayConfiguration(revision.configuration))
    .with("codex-app-server", () => codexGatewayWorkspace(gateway()))
    .exhaustive();
}

function nativeWorkerGatewayConfiguration(
  configuration: OpenClawConfigurationDocument,
): OpenClawConfigurationDocument {
  const cloudWorkers = asRecord(configuration.cloudWorkers) ?? {};
  const profiles = asRecord(cloudWorkers.profiles) ?? {};
  if (profiles[NATIVE_WORKER_PROFILE] !== undefined) {
    throw new ConfigurationFailure(
      `Dedicated OpenClaw profile ${NATIVE_WORKER_PROFILE} is owned by the selected Compute Driver.`,
    );
  }
  const copy = structuredClone(configuration);
  const openai = asRecord(asRecord(asRecord(copy.models)?.providers)?.openai);
  if (openai !== undefined) {
    delete openai.apiKey;
  }
  return copy;
}

function codexGatewayWorkspace(
  configuration: OpenClawConfigurationDocument,
): OpenClawConfigurationDocument {
  // The Gateway owns a local logical workspace. Codex and file transfer map it to
  // the Harness workspace through remoteWorkspaceRoot; that mount is not in this Pod.
  const copy = structuredClone(configuration);
  const agents = asRecord(copy.agents) ?? {};
  agents.defaults = { ...asRecord(agents.defaults), workspace: HARNESS_WORKSPACE };
  for (const [id, entry] of Object.entries(asRecord(agents.entries) ?? {})) {
    const agent = asRecord(entry);
    if (id.trim().toLowerCase() === "main" && agent !== undefined) {
      agent.workspace = HARNESS_WORKSPACE;
    }
  }
  return { ...copy, agents: agents as Record<string, OpenClawConfigurationValue> };
}

// Until finding 996, Compute rendered an omitted or auto gateway.bind as submitted. A revision
// prepared then keeps that immutable document, and its Pods, until the Agent is deployed again;
// any other difference from the current rendering is still refused.
function gatewayDocumentBeforeLanBind(
  submitted: OpenClawConfigurationDocument,
  rendered: OpenClawConfigurationDocument,
): string | undefined {
  const bind = asRecord(submitted.gateway)?.bind;
  const earlier = structuredClone(rendered);
  const gateway = asRecord(earlier.gateway) as
    Record<string, OpenClawConfigurationValue> | undefined;
  if ((bind !== undefined && bind !== "auto") || gateway === undefined) {
    return undefined;
  }
  if (bind === undefined) {
    delete gateway.bind;
  } else {
    gateway.bind = bind;
  }
  return JSON.stringify(earlier);
}

export class KubernetesComputeDriver implements ComputeDriver {
  requiresStoppedPredecessors(revision: AgentRevision): boolean {
    return revision.harness.mode === "dedicated";
  }

  private validateGatewayManagedMode(revision: Readonly<AgentRevision>): void {
    if (revision.gatewayManagedMode === true && this.options.runtime === undefined) {
      throw new ConfigurationHarnessError(
        "Agent setting gatewayManagedMode requires a supported Gateway runtime on Kubernetes Compute.",
      );
    }
  }

  static readonly configurationSchema = Object.freeze({
    type: "object",
    required: ["authentication", "images", "resources", "network", "servicePrincipalCredentials"],
    additionalProperties: false,
    properties: {
      podIdentity: { const: "admission" },
      stockTenantAdmission: {
        type: "object",
        additionalProperties: false,
        required: ["namespaceId", "namespaceName", "namespaceUid", "policyVersion"],
        properties: {
          namespaceId: { type: "string", pattern: "^ns_[a-zA-Z0-9_-]{1,60}$" },
          namespaceName: { type: "string" },
          namespaceUid: { type: "string", pattern: "^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$" },
          policyVersion: { const: "v1.36" },
        },
      },
      authentication: kubernetesAuthenticationSchema(),
      executionCluster: {
        type: "object",
        required: ["authentication", "harnessRouting", "network"],
        additionalProperties: false,
        properties: {
          authentication: kubernetesAuthenticationSchema(),
          harnessRouting: {
            type: "object",
            required: ["hostname", "gatewayName", "gatewayNamespace", "envoyNamespace"],
            additionalProperties: false,
            properties: {
              hostname: { type: "string" },
              gatewayName: { type: "string" },
              gatewayNamespace: { type: "string" },
              envoyNamespace: { type: "string" },
              envoyHttpsTargetPort: { type: "integer", minimum: 1, maximum: 65535 },
            },
          },
          caBundle: { type: "string", minLength: 1, maxLength: 65536, writeOnly: true },
          network: {
            type: "object",
            additionalProperties: false,
            required: [
              "dns",
              "harnessEndpointCidrs",
              "gatewayEndpointCidrs",
              "pluginStatusProxySourceCidrs",
            ],
            properties: {
              dns: WORKLOAD_PEER_SCHEMA,
              harnessEndpointCidrs: executionCidrListSchema(),
              gatewayEndpointCidrs: executionCidrListSchema(),
              pluginStatusProxySourceCidrs: executionCidrListSchema(),
            },
          },
        },
      },
      images: {
        type: "object",
        required: ["gateway", "agent", "requireImmutableDigest"],
        additionalProperties: false,
        properties: {
          gateway: { type: "string" },
          gatewayManifestBase64: {
            type: "string",
            minLength: 1,
            maxLength: GATEWAY_MANIFEST_BASE64_LIMIT,
          },
          agent: { type: "string" },
          requireImmutableDigest: { type: "boolean" },
        },
      },
      resources: {
        type: "object",
        required: ["gateway", "agent", "namespace"],
        additionalProperties: false,
        properties: {
          gateway: RESOURCE_REQUIREMENTS_SCHEMA,
          agent: RESOURCE_REQUIREMENTS_SCHEMA,
          namespace: {
            type: "object",
            required: ["quota", "containerDefaults"],
            additionalProperties: false,
            properties: {
              quota: { type: "object", additionalProperties: { type: "string" } },
              containerDefaults: RESOURCE_REQUIREMENTS_SCHEMA,
            },
          },
        },
      },
      network: {
        type: "object",
        required: ["dns", "gatewayPort", "gatewayTrustedProxyCidrs"],
        additionalProperties: false,
        properties: {
          dns: WORKLOAD_PEER_SCHEMA,
          gatewayPort: { type: "integer" },
          excludedCidrs: { type: "array", minItems: 1, maxItems: 128, items: { type: "string" } },
          gatewayTrustedProxyCidrs: { type: "array", items: { type: "string" } },
          gatewayClients: { type: "array", items: WORKLOAD_PEER_SCHEMA },
          pluginStatusProxySourceCidrs: { type: "array", items: { type: "string" } },
          repositoryCredentials: {
            type: "object",
            required: ["namespace", "podLabels", "port"],
            additionalProperties: false,
            properties: {
              ...WORKLOAD_PEER_SCHEMA.properties,
              port: { type: "integer", minimum: 1, maximum: 65535 },
            },
          },
          publicGithubRead: {
            type: "object",
            required: ["namespace", "podLabels", "address"],
            additionalProperties: false,
            properties: {
              ...WORKLOAD_PEER_SCHEMA.properties,
              address: { type: "string", minLength: 1 },
            },
          },
          providerHarness: {
            oneOf: [
              {
                type: "object",
                required: ["mode", "port"],
                additionalProperties: false,
                properties: {
                  mode: { const: "namespace" },
                  port: { type: "integer", minimum: 1, maximum: 65535 },
                },
              },
              {
                type: "object",
                required: ["namespace", "podLabels", "address", "port"],
                additionalProperties: false,
                properties: {
                  mode: { const: "fixed" },
                  ...WORKLOAD_PEER_SCHEMA.properties,
                  address: { type: "string", minLength: 1 },
                  port: { type: "integer", minimum: 1, maximum: 65535 },
                },
              },
            ],
          },
        },
      },
      servicePrincipalCredentials: {
        type: "object",
        required: ["mode"],
        additionalProperties: false,
        properties: {
          mode: { enum: ["disabled", "projectedServiceAccountToken"] },
          audience: { type: "string" },
          expirationSeconds: { type: "integer" },
        },
      },
      runtime: {
        type: "object",
        required: ["transportSecretPrefix", "gatewayStorageClassName"],
        additionalProperties: false,
        properties: {
          scratchVolumes: {
            type: "array",
            items: {
              type: "object",
              required: ["namespaceId", "agentId", "namespace", "claimName", "claimUid"],
              additionalProperties: false,
              properties: Object.fromEntries(
                ["namespaceId", "agentId", "namespace", "claimName", "claimUid"].map((name) => [
                  name,
                  { type: "string", minLength: 1 },
                ]),
              ),
            },
          },
          transportSecretPrefix: { type: "string" },
          gatewayStorageClassName: { type: "string", minLength: 1 },
          gatewayStorageSizeGiB: {
            type: "integer",
            minimum: 1,
            maximum: MAX_GATEWAY_STORAGE_SIZE_GIB,
          },
          nativeOpenClawSessionCapacity: { type: "integer", minimum: 1, maximum: 1024 },
          nodeSelector: nodeSelectorSchema(),
          gatewayNodeSelector: nodeSelectorSchema(),
          codexSeccompProfile: { type: "string", minLength: 1 },
          modelProvider: {
            type: "object",
            required: ["protocol", "baseUrl"],
            additionalProperties: false,
            properties: {
              protocol: { type: "string", enum: ["openai-responses", "openai-completions"] },
              baseUrl: { type: "string", minLength: 1 },
              supportsStandaloneWebSearch: { type: "boolean" },
            },
          },
          channelEgress: channelEgressConfigurationSchema,
        },
      },
      gatewayRouting: gatewayRoutingSchema,
    },
  });

  readonly id: string;
  readonly capability = "compute" as const;
  readonly implementation: string;
  // Declared only with a Gateway runtime, which managed revisions require (validateGatewayManagedMode).
  readonly supportsGatewayManagedMode?: true;
  readonly supportsSystemPrompt?: true;
  readonly supportsWorkspaceSetup = true as const;
  readonly supportsPluginFiles = true as const;
  readonly requiresAgentRuntimeCredentials?: true;
  readonly agentProvisioning = Object.freeze({
    executionModes: Object.freeze(["dedicated"] as const),
  });
  private readonly options: KubernetesComputeDriverOptions;
  private readonly gatewayRuntimeAudit: GatewayRuntimeAuditEnrollment | undefined;
  private readonly gatewayRuntimeAuditTarget: GatewayRuntimeAuditTarget | undefined;
  private readonly gatewayRuntimeAuditEnabled: boolean;
  private readonly gatewayTracing: (GatewayTraceSettings & { readonly ca?: string }) | undefined;
  private readonly sandboxDriver: SandboxDriver | undefined;
  private readonly nativeHarness: KubernetesHarnessRuntime<ManagedKubernetesObject>;
  private readonly selectedHarness: HarnessRuntime<ManagedKubernetesObject>;
  private readonly stockNamespace: StockKubernetesNamespace | undefined;
  private readonly preprovisionedNamespace: PreprovisionedKubernetesNamespace | undefined;
  private readonly preparedRepositoryIngress: boolean;
  private readonly credentialDeliveryRegistration: SelectedDriverRegistration | undefined;

  private get credentialDeploymentProxyDriver(): CredentialProxyDriver | undefined {
    return this.credentialDeliveryRegistration?.require("credential_proxy");
  }

  private readonly nodeEnrollment: GatewayNodeEnrollment | undefined;
  // How long, in total across passes, preparation may wait for one setup's node to pair.
  private workspaceNodePairingWaitMs = WORKSPACE_NODE_PAIRING_WAIT_MS;
  // Pairing wait already spent per workspace node setup ID.
  private readonly workspaceNodePairingSpentMs = new Map<string, number>();
  // How long, in total across activation attempts, one binding's ack may be awaited.
  private workspaceNodeBindingAckWaitMs = WORKSPACE_NODE_BINDING_ACK_TIMEOUT_MS;
  // Ack wait already spent per revision and workspace node.
  private readonly workspaceNodeBindingAckSpentMs = new Map<string, number>();
  private delay: (ms: number) => Promise<void> = (ms) =>
    new Promise<void>((resolve) => setTimeout(resolve, ms));
  private now: () => number = () => Date.now();
  private readonly readNodeCa: (() => Promise<string | undefined>) | undefined;
  private lifecycle: ComputeLifecycleDispatcher;
  private lifecycleOwners: readonly LifecycleOwnerSelection[];
  private lifecycleStarted = false;
  private readonly platformPolicy: GatewayPlatformPolicy;
  private readonly lookupGatewayExtension: LookupGatewayExtension | undefined;
  private readonly channelDrivers: readonly ChannelProviderDriver[];
  private readonly channelEgress: KubernetesChannelEgress | undefined;
  private readonly appliedManifests = new AppliedManifests(FIELD_MANAGER);
  private apiClients: Promise<KubernetesApiClients> | undefined;
  private executionApiClients: Promise<KubernetesApiClients> | undefined;
  private patchOptions:
    ReturnType<typeof import("@kubernetes/client-node").setHeaderOptions> | undefined;
  private mergePatchOptions:
    ReturnType<typeof import("@kubernetes/client-node").setHeaderOptions> | undefined;

  static validateConfiguration(
    configuration: Readonly<KubernetesComputeDriverOptions>,
  ): readonly ErrorDetail[] {
    try {
      const options = configuration;
      validateKubernetesAuthentication(options.authentication, "/authentication");
      const pin = options.stockTenantAdmission;
      if (options.podIdentity === "admission" && pin !== undefined) {
        throw configurationConstraintFailure(
          "Admission-assigned Pod identity is incompatible with guarded stock tenant admission.",
          "/podIdentity",
        );
      }
      if (
        pin !== undefined &&
        (options.executionCluster !== undefined ||
          options.gatewayRouting === undefined ||
          pin.namespaceName !== kubernetesNamespaceName(pin.namespaceId))
      ) {
        throw configurationConstraintFailure(
          "Stock tenant admission requires one cluster, Gateway routing and the canonical managed Namespace name.",
          "/stockTenantAdmission",
        );
      }
      if (
        asRecord(options.images) === undefined ||
        typeof options.images.requireImmutableDigest !== "boolean"
      ) {
        throw configurationConstraintFailure(
          "Image references and immutable-image policy must be configured.",
          "/images",
        );
      }
      for (const [description, image] of [
        ["Gateway", options.images.gateway],
        ["Agent", options.images.agent],
      ] as const) {
        const path = description === "Gateway" ? "/images/gateway" : "/images/agent";
        required(image, `${description} image`, path);
        if (options.images.requireImmutableDigest && !IMMUTABLE_IMAGE_DIGEST.test(image)) {
          throw configurationConstraintFailure(
            `${description} image must use an immutable SHA-256 digest.`,
            path,
          );
        }
        // Kubernetes refuses to pull a reference its parser refuses (InvalidImageName), such as
        // an uppercase repository path; profile preflight, the chart and the image tools apply the
        // same rule. Only the registry host and the tag may use uppercase.
        const problem = imageReferenceProblem(image);
        if (problem === "uppercase-repository") {
          throw configurationConstraintFailure(
            `${description} image repository path must be lowercase; Kubernetes refuses to pull an uppercase one.`,
            path,
          );
        }
        if (problem !== undefined) {
          throw configurationConstraintFailure(
            `${description} image must be a container image reference Kubernetes can pull.`,
            path,
          );
        }
      }
      if (
        asRecord(options.resources) === undefined ||
        asRecord(options.resources.namespace) === undefined
      ) {
        throw configurationConstraintFailure(
          "Workload and namespace resource policies are required.",
          "/resources",
        );
      }
      validateResources(options.resources.gateway, "Gateway", "resources.gateway");
      validateResources(options.resources.agent, "Agent", "resources.agent");
      validateResources(
        options.resources.namespace.containerDefaults,
        "Namespace default",
        "resources.namespace.containerDefaults",
      );
      const quota = asRecord(options.resources.namespace.quota);
      if (quota === undefined || Object.keys(quota).length === 0) {
        throw configurationConstraintFailure(
          "Namespace resource quota must be configured.",
          "/resources/namespace/quota",
        );
      }
      for (const [key, quantity] of Object.entries(quota)) {
        required(key, "Quota resource", "/resources/namespace/quota");
        // The API server refuses the Namespace's ResourceQuota otherwise, at the first deploy.
        if (
          !isKubernetesQualifiedName(key) ||
          (!key.includes("/") &&
            !INTEGER_QUOTA_RESOURCES.has(key) &&
            !STANDARD_QUOTA_QUANTITY_RESOURCE.test(key))
        ) {
          throw configurationConstraintFailure(
            `Namespace quota resource ${JSON.stringify(key)} must be a Kubernetes resource name, such as requests.cpu or count/pods.`,
            "/resources/namespace/quota",
          );
        }
        const value = resourceQuantity(
          quantity,
          "Namespace quota resource",
          "resources.namespace.quota",
        );
        if (!isNonNegativeResourceQuantity(value)) {
          throw configurationConstraintFailure(
            `Namespace quota resource ${key} must be a non-negative Kubernetes quantity string, such as 4 or 8Gi.`,
            "/resources/namespace/quota",
          );
        }
        if (isIntegerQuotaResource(key) && !hasIntegerQuotaPrecision(value)) {
          throw configurationConstraintFailure(
            `Namespace quota resource ${key} must satisfy Kubernetes integer precision; use a whole count such as 4.`,
            "/resources/namespace/quota",
          );
        }
      }
      if (asRecord(options.network) === undefined) {
        throw configurationConstraintFailure("Network policy is required.", "/network");
      }
      if (options.network.excludedCidrs !== undefined) {
        try {
          validateClusterExclusions(options.network.excludedCidrs);
        } catch {
          throw configurationConstraintFailure(
            "Supply unique, canonical cluster CIDRs for Pod, Service and node addresses.",
            "/network/excludedCidrs",
          );
        }
      }
      validatePeer(options.network.dns, "DNS peer", "/network/dns");
      validatePort(options.network.gatewayPort, "Gateway port", "/network/gatewayPort");
      // Plugin status also serves on 18791 without a native runtime (OpenClaw Gateways
      // with enabled plugins), so the reservation does not depend on options.runtime.
      if (options.network.gatewayPort === PLUGIN_RUNTIME_STATUS_PORT) {
        throw new ConfigurationValidationError([
          {
            path: "/network/gatewayPort",
            code: "INVALID_VALUE",
            message: `Gateway port cannot use the reserved runtime status port ${PLUGIN_RUNTIME_STATUS_PORT}.`,
          },
        ]);
      }
      trustedProxyCidrSet(
        options.network.gatewayTrustedProxyCidrs,
        "Trusted proxy CIDR",
        "/network/gatewayTrustedProxyCidrs",
      );
      if (options.network.pluginStatusProxySourceCidrs !== undefined) {
        if (!Array.isArray(options.network.pluginStatusProxySourceCidrs)) {
          throw configurationConstraintFailure(
            "Plugin status proxy source CIDRs must be an array.",
            "/network/pluginStatusProxySourceCidrs",
          );
        }
        options.network.pluginStatusProxySourceCidrs.forEach((cidr, index) =>
          scopedCidr(
            cidr,
            "Plugin status proxy CIDR",
            index,
            `/network/pluginStatusProxySourceCidrs/${index}`,
          ),
        );
      }
      if (options.network.repositoryCredentials !== undefined) {
        validatePeer(
          options.network.repositoryCredentials,
          "Repository credential gateway",
          "/network/repositoryCredentials",
        );
        validatePort(
          options.network.repositoryCredentials.port,
          "Repository credential gateway port",
          "/network/repositoryCredentials/port",
        );
      }
      if (options.network.publicGithubRead !== undefined) {
        const reader = options.network.publicGithubRead;
        validatePeer(reader, "Public GitHub reader", "/network/publicGithubRead");
        if (isIP(reader.address) !== 4 || options.executionCluster !== undefined) {
          throw configurationConstraintFailure(
            "Public GitHub reader requires an IPv4 ClusterIP in single-cluster execution.",
            "/network/publicGithubRead/address",
          );
        }
      }
      if (options.network.providerHarness !== undefined) {
        const provider = options.network.providerHarness;
        if (provider.mode === "namespace") {
          if (options.executionCluster !== undefined) {
            throw configurationConstraintFailure(
              "Namespace provider routing requires same-cluster execution.",
              "/network/providerHarness",
            );
          }
        } else {
          validatePeer(provider, "Provider Harness gateway", "/network/providerHarness");
          if (isIP(provider.address) === 0) {
            throw configurationConstraintFailure(
              "Provider Harness gateway address must be an IP address.",
              "/network/providerHarness/address",
            );
          }
        }
        validatePort(
          provider.port,
          "Provider Harness gateway port",
          "/network/providerHarness/port",
        );
      }
      const hasDirectGatewayClients = Object.hasOwn(options.network, "gatewayClients");
      if (options.gatewayRouting === undefined) {
        if (
          !Array.isArray(options.network.gatewayClients) ||
          options.network.gatewayClients.length === 0
        ) {
          throw configurationConstraintFailure(
            "At least one exact gateway client peer is required.",
            "/network/gatewayClients",
          );
        }
        options.network.gatewayClients.forEach((peer, index) =>
          validatePeer(peer, `Gateway client ${index}`, `/network/gatewayClients/${index}`),
        );
      } else if (hasDirectGatewayClients) {
        throw configurationConstraintFailure(
          "Gateway routing derives the Envoy gateway client peer; do not configure network.gatewayClients.",
          "/network/gatewayClients",
        );
      }
      const credentials = options.servicePrincipalCredentials;
      if (asRecord(credentials) === undefined) {
        throw configurationConstraintFailure(
          "ServicePrincipal credential projection must be explicitly configured.",
          "/servicePrincipalCredentials",
        );
      }
      if (credentials.mode === "projectedServiceAccountToken") {
        required(
          credentials.audience,
          "ServicePrincipal token audience",
          "/servicePrincipalCredentials/audience",
        );
        const expiration = credentials.expirationSeconds;
        if (!Number.isSafeInteger(expiration) || expiration < 600 || expiration > 86_400) {
          throw configurationConstraintFailure(
            "ServicePrincipal token expiration must be between 600 and 86400 seconds.",
            "/servicePrincipalCredentials/expirationSeconds",
          );
        }
      } else if (credentials.mode !== "disabled") {
        throw configurationConstraintFailure(
          "ServicePrincipal credential projection must be explicitly configured.",
          "/servicePrincipalCredentials",
        );
      }
      if (options.runtime !== undefined) {
        const { transportSecretPrefix, channelEgress } = options.runtime;
        const runtimeProperties = asRecord(
          KubernetesComputeDriver.configurationSchema.properties.runtime.properties,
        );
        if (runtimeProperties === undefined) {
          throw configurationConstraintFailure(
            "Kubernetes runtime configuration schema is invalid.",
            "/runtime",
          );
        }
        const runtimeKeys = new Set(Object.keys(runtimeProperties));
        for (const key of Object.keys(options.runtime)) {
          if (!runtimeKeys.has(key)) {
            throw configurationConstraintFailure(
              "The Kubernetes runtime configuration contains an unsupported option.",
              "/runtime",
              "UNKNOWN_FIELD",
            );
          }
        }
        required(
          transportSecretPrefix,
          "Agent transport Secret name prefix",
          "/runtime/transportSecretPrefix",
        );
        // Credential provisioning builds `<prefix>-<12 hex>` and refuses a name that is
        // not DNS-safe. Check that shape here so startup fails before an Agent is created.
        try {
          validateKubernetesResourceName(
            `${transportSecretPrefix}-${"a".repeat(12)}`,
            "Agent runtime credential Secret name",
          );
        } catch (error) {
          if (error instanceof ConfigurationFailure) {
            throw configurationConstraintFailure(
              "runtime.transportSecretPrefix must produce a DNS-safe Agent transport Secret name, including its 12-character suffix.",
              "/runtime/transportSecretPrefix",
            );
          }
          throw error;
        }
        for (const setting of ["nodeSelector", "gatewayNodeSelector"] as const) {
          const selector = options.runtime[setting];
          if (selector !== undefined) {
            validateKubernetesLabels(
              asRecord(selector) ?? {},
              `runtime.${setting}`,
              `/runtime/${setting}`,
            );
          }
        }
        if (options.runtime.scratchVolumes !== undefined) {
          const bindings = options.runtime.scratchVolumes;
          if (!Array.isArray(bindings)) {
            throw configurationConstraintFailure(
              "Scratch volumes must be an array.",
              "/runtime/scratchVolumes",
            );
          }
          const agents = new Set<string>();
          const claims = new Set<string>();
          const identities = new Set<string>();
          for (const value of bindings) {
            let binding: KubernetesScratchVolume;
            try {
              binding = scratchVolume(value);
            } catch {
              throw configurationConstraintFailure(
                "Scratch volumes require exact scope and a separate PVC name and UID.",
                "/runtime/scratchVolumes",
              );
            }
            const agent = JSON.stringify([binding.namespaceId, binding.agentId]);
            const claim = JSON.stringify([binding.namespace, binding.claimName]);
            if (agents.has(agent) || claims.has(claim) || identities.has(binding.claimUid)) {
              throw configurationConstraintFailure(
                "Scratch volumes require exclusive Agent and PVC assignments.",
                "/runtime/scratchVolumes",
              );
            }
            agents.add(agent);
            claims.add(claim);
            identities.add(binding.claimUid);
          }
        }
        const gatewayStorageClassName = required(
          options.runtime.gatewayStorageClassName,
          "SQLite-compatible gateway storage class",
          "/runtime/gatewayStorageClassName",
        );
        if (!isKubernetesResourceName(gatewayStorageClassName)) {
          throw new ConfigurationValidationError([
            {
              path: "/runtime/gatewayStorageClassName",
              code: "INVALID_FORMAT",
              message:
                "SQLite-compatible gateway storage class must be a DNS-safe Kubernetes resource name.",
            },
          ]);
        }
        const gatewayStorageSizeGiB = options.runtime.gatewayStorageSizeGiB;
        if (
          gatewayStorageSizeGiB !== undefined &&
          (!Number.isSafeInteger(gatewayStorageSizeGiB) ||
            gatewayStorageSizeGiB < 1 ||
            gatewayStorageSizeGiB > MAX_GATEWAY_STORAGE_SIZE_GIB)
        ) {
          throw configurationConstraintFailure(
            `Gateway storage size must be an integer between 1 and ${MAX_GATEWAY_STORAGE_SIZE_GIB} GiB.`,
            "/runtime/gatewayStorageSizeGiB",
          );
        }
        const nativeOpenClawSessionCapacity = options.runtime.nativeOpenClawSessionCapacity;
        if (
          nativeOpenClawSessionCapacity !== undefined &&
          (!Number.isSafeInteger(nativeOpenClawSessionCapacity) ||
            nativeOpenClawSessionCapacity < 1 ||
            nativeOpenClawSessionCapacity > 1024)
        ) {
          throw configurationConstraintFailure(
            "Native OpenClaw session capacity must be an integer between 1 and 1024.",
            "/runtime/nativeOpenClawSessionCapacity",
          );
        }
        const modelBaseUrl = options.runtime.modelProvider?.baseUrl;
        if (modelBaseUrl !== undefined) {
          const rewritten =
            openAiBaseUrlSpellingProblem(modelBaseUrl) === undefined &&
            baseUrlRewritesIpv4(modelBaseUrl);
          if (rewritten || normalizeOpenAiBaseUrl(modelBaseUrl) === undefined) {
            throw configurationConstraintFailure(
              openAiBaseUrlSpellingMessage("Model provider endpoint", modelBaseUrl) ??
                (rewritten
                  ? "Codex model endpoint IPv4 host must be four decimal octets from 0 to 255 with no leading zeros; other spellings parse as a different address."
                  : "Codex model endpoint requires HTTPS, a nonzero port, and no credentials, wildcards, query, or fragment."),
              "/runtime/modelProvider/baseUrl",
            );
          }
        }
        if (options.runtime.codexSeccompProfile !== undefined) {
          if (options.podIdentity === "admission") {
            throw configurationConstraintFailure(
              "Admission-assigned Pod identity requires RuntimeDefault, not a Codex Localhost seccomp profile.",
              "/runtime/codexSeccompProfile",
            );
          }
          validateCodexSeccompProfile(options.runtime.codexSeccompProfile);
        }
        if (channelEgress !== undefined) {
          if (
            options.gatewayRouting?.gatewayName === channelEgress.gatewayName &&
            options.gatewayRouting.gatewayNamespace === channelEgress.gatewayNamespace
          ) {
            throw configurationConstraintFailure(
              "Channel egress must use a Gateway separate from private workspace ingress.",
              "/runtime/channelEgress",
            );
          }
          try {
            validateChannelEgressOptions(channelEgress);
            if (
              options.network.excludedCidrs &&
              !isDeepStrictEqual(
                new Set(options.network.excludedCidrs),
                new Set(channelEgress.excludedCidrs),
              )
            ) {
              throw new Error("Channel and cluster exclusions must cover the same CIDRs.");
            }
          } catch {
            throw configurationConstraintFailure(
              "Managed channel egress configuration is invalid.",
              "/runtime/channelEgress",
            );
          }
        }
      }
      if (options.executionCluster !== undefined) {
        const execution = options.executionCluster;
        if (asRecord(execution) === undefined || execution.authentication?.mode !== "kubeconfig") {
          throw configurationConstraintFailure(
            "The execution cluster requires its own explicit kubeconfig.",
            "/executionCluster/authentication",
          );
        }
        if (options.runtime === undefined || !options.gatewayRouting?.hostname) {
          throw configurationConstraintFailure(
            "Two-cluster execution requires runtime storage and an explicit CP routing hostname.",
            "/executionCluster",
          );
        }
        const harnessHostname: unknown = execution.harnessRouting?.hostname;
        if (harnessHostname !== undefined && typeof harnessHostname !== "string") {
          throw configurationConstraintFailure(
            "Harness routing hostname must be a DNS hostname without a port or path.",
            "/executionCluster/harnessRouting/hostname",
          );
        }
        validateDnsHostname(
          required(
            harnessHostname,
            "Harness routing hostname",
            "/executionCluster/harnessRouting/hostname",
          ),
          "Harness routing hostname",
          "/executionCluster/harnessRouting/hostname",
        );
        validateGatewayRoutingTarget(execution.harnessRouting, "Harness routing");
        validateKubernetesAuthentication(
          execution.authentication,
          "/executionCluster/authentication",
        );
        validatePeer(execution.network.dns, "DNS peer", "/executionCluster/network/dns");
        for (const [key, description, cidrs] of [
          [
            "harnessEndpointCidrs",
            "Harness endpoint CIDR",
            execution.network?.harnessEndpointCidrs,
          ],
          [
            "gatewayEndpointCidrs",
            "Gateway endpoint CIDR",
            execution.network?.gatewayEndpointCidrs,
          ],
          [
            "pluginStatusProxySourceCidrs",
            "Execution status proxy CIDR",
            execution.network?.pluginStatusProxySourceCidrs,
          ],
        ] as const) {
          if (!Array.isArray(cidrs) || cidrs.length === 0) {
            throw configurationConstraintFailure(
              `${description}s must be explicit and nonempty.`,
              `/executionCluster/network/${key}`,
            );
          }
          cidrs.forEach((cidr, index) =>
            scopedCidr(cidr, description, index, `/executionCluster/network/${key}/${index}`),
          );
        }
        if (execution.caBundle !== undefined) {
          const begin = "-----BEGIN CERTIFICATE-----";
          const end = "-----END CERTIFICATE-----";
          const bundle = execution.caBundle;
          let offset = 0;
          let count = 0;
          const invalid = (message: string) =>
            new ConfigurationValidationError([
              {
                path: "/executionCluster/caBundle",
                code: "INVALID_FORMAT",
                message,
              },
            ]);
          // The schema bounds the bundle; each delimiter scan advances past its consumed block.
          while (offset < bundle.length) {
            while (offset < bundle.length && bundle[offset]!.trim() === "") {
              offset += 1;
            }
            if (offset === bundle.length) {
              break;
            }
            const finish = bundle.indexOf(end, offset + begin.length);
            if (!bundle.startsWith(begin, offset) || finish === -1) {
              throw invalid("Execution trust must contain only PEM certificates.");
            }
            const next = finish + end.length;
            try {
              new X509Certificate(bundle.slice(offset, next));
            } catch {
              throw invalid("Execution trust contains an invalid certificate.");
            }
            count += 1;
            offset = next;
          }
          if (count === 0) {
            throw invalid("Execution trust must contain only PEM certificates.");
          }
        }
      }
      if (options.gatewayRouting !== undefined) {
        const routing = options.gatewayRouting;
        validateGatewayRouting(routing);
        if (sandboxHostname(routing) !== undefined) {
          validatePort(
            options.network.gatewayPort + 1,
            "Gateway sandbox port",
            "/network/gatewayPort",
          );
          if (options.runtime === undefined) {
            throw configurationConstraintFailure(
              "Sandbox routing requires a native Gateway runtime.",
              "/gatewayRouting/public/domains",
            );
          }
          if (options.network.gatewayPort + 1 === PLUGIN_RUNTIME_STATUS_PORT) {
            throw new ConfigurationValidationError([
              {
                path: "/network/gatewayPort",
                code: "INVALID_VALUE",
                message: `Gateway sandbox port cannot use the reserved runtime status port ${PLUGIN_RUNTIME_STATUS_PORT}.`,
              },
            ]);
          }
        }
      }

      return [];
    } catch (error) {
      return error instanceof ConfigurationValidationError
        ? error.error.details
        : [
            {
              path: "",
              code: "INVALID_VALUE",
              message: "Configuration violates the Driver's constraints.",
            },
          ];
    }
  }

  constructor(
    options: KubernetesComputeDriverOptions,
    selection: {
      readonly id?: string;
      readonly implementation?: string;
      readonly lifecycleDrivers?: readonly Driver[];
      readonly gatewayRuntimeAudit?: GatewayRuntimeAuditEnrollment;
      readonly gatewayRuntimeAuditTarget?: GatewayRuntimeAuditTarget;
      readonly platformPolicy?: unknown;
      readonly lookupGatewayExtension?: LookupGatewayExtension;
      readonly gatewayRuntimeAuditEnabled?: boolean;
      readonly gatewayTracing?: GatewayTraceSettings & { readonly ca?: string };
      readonly channelDrivers?: readonly ChannelProviderDriver[];
      readonly sandboxDriver?: SandboxDriver;
      readonly preparedRepositoryIngress?: true;
      readonly preprovisionedNamespace?: PreprovisionedKubernetesNamespace | undefined;
      readonly credentialDeliveryRegistration?: SelectedDriverRegistration;
      readonly nodeEnrollment?: GatewayNodeEnrollment;
      readonly readNodeCa?: () => Promise<string | undefined>;
    } = {},
  ) {
    options = requireConfiguration(KubernetesComputeDriver, options);
    this.id = required(selection.id ?? "compute-kubernetes-local", "Kubernetes Compute Driver ID");
    this.implementation = required(
      selection.implementation ?? "kubernetes-local",
      "Kubernetes Compute Driver implementation",
    );
    // Keep the Driver-owned configuration isolated from its constructor caller.
    this.options = structuredClone(options);
    this.gatewayRuntimeAudit = selection.gatewayRuntimeAudit;
    this.gatewayRuntimeAuditEnabled =
      selection.gatewayRuntimeAuditEnabled === true ||
      selection.gatewayRuntimeAuditTarget !== undefined;
    if (selection.gatewayTracing !== undefined) {
      this.validateTraceReceiver(selection.gatewayTracing.receiver);
      this.gatewayTracing = structuredClone(selection.gatewayTracing);
    }
    if (selection.gatewayRuntimeAuditTarget !== undefined) {
      const target = structuredClone(selection.gatewayRuntimeAuditTarget);
      this.gatewayRuntimeAuditTarget = { ...target, caBundle: publicCaBundle(target.caBundle) };
    }
    this.platformPolicy = new GatewayPlatformPolicy(selection.platformPolicy ?? {});
    this.lookupGatewayExtension = selection.lookupGatewayExtension;
    this.channelDrivers = Object.freeze(
      (selection.channelDrivers ?? []).map(({ provider, driver }) =>
        Object.freeze({ provider, driver }),
      ),
    );
    this.channelEgress =
      options.runtime?.channelEgress === undefined
        ? undefined
        : new KubernetesChannelEgress(
            options.runtime.channelEgress,
            async (operation, mutating = false) => {
              const clients = await this.clients("control");
              return this.request(() => operation(clients.objects), { mutating });
            },
          );
    if (options.runtime !== undefined) {
      this.requiresAgentRuntimeCredentials = true;
      this.supportsGatewayManagedMode = true;
      this.supportsSystemPrompt = true;
    }
    this.credentialDeliveryRegistration = selection.credentialDeliveryRegistration;
    this.sandboxDriver = selection.sandboxDriver;
    if (this.credentialDeliveryRegistration !== undefined && this.sandboxDriver === undefined) {
      throw new ConfigurationFailure("Staged credential delivery requires a selected Sandbox.");
    }
    const harnessResources: HarnessResources<ManagedKubernetesObject> = {
      ensureWorkspace: (owner, namespace) =>
        this.reconcile(
          this.harnessWorkspaceClaim(owner.agentId, owner, namespace),
          owner,
          namespace,
        ),
      deleteWorkspace: (owner, namespace) =>
        this.deletePersistentVolumeClaim(
          this.harnessWorkspaceClaim(owner.agentId, owner, namespace),
          owner,
          namespace,
        ),
      workspaceClaimName: (agentId) => this.harnessWorkspaceClaimName(agentId),
      reconcileWorkload: ({ revision, namespace }, workload) =>
        this.reconcile(workload, this.harnessOwnership(revision), namespace),
      readWorkload: ({ revision, namespace }) =>
        this.getOwned(
          "Deployment",
          this.harnessWorkloadName(revision),
          namespace,
          this.harnessOwnership(revision),
        ),
      workloadReady: (workload) => this.deploymentReady(workload),
      deleteWorkload: ({ revision, namespace }) =>
        this.deleteRevisionAgentDeployment(revision, namespace),
      waitForPods: ({ revision, namespace }) =>
        this.waitForRevisionPodsToTerminate(revision, namespace, "agent"),
      podsReady: ({ revision, namespace }, labels) =>
        this.providerHarnessPodsReady(revision, namespace, labels),
      sandboxContext: ({ revision, namespace }) =>
        this.sandboxNamespaceContext(
          this.sandboxNamespaceForRevision(revision, namespace),
          namespace,
        ),
    };
    this.nativeHarness = new KubernetesHarnessRuntime(harnessResources);
    this.selectedHarness = createHarnessRuntime(harnessResources, this.sandboxDriver);
    if (this.selectedHarness instanceof ManagedOpenShellHarnessRuntime) {
      if (options.executionCluster !== undefined) {
        throw configurationConstraintFailure(
          "Managed OpenShell requires one Gateway cluster.",
          "/executionCluster",
          "INVALID_VALUE",
        );
      }
      if (options.servicePrincipalCredentials.mode !== "disabled") {
        throw configurationConstraintFailure(
          "Managed OpenShell requires disabled ServicePrincipal projection.",
          "/servicePrincipalCredentials",
          "INVALID_VALUE",
        );
      }
      if (options.runtime === undefined) {
        throw configurationConstraintFailure(
          "Managed OpenShell requires a configured runtime.",
          "/runtime",
          "REQUIRED",
        );
      }
    }
    if (selection.preprovisionedNamespace && options.stockTenantAdmission) {
      throw new ConfigurationFailure("Stock tenant admission requires a managed Namespace.");
    }
    this.preprovisionedNamespace = selection.preprovisionedNamespace;
    this.stockNamespace = StockKubernetesNamespace.from(this.options);
    if (this.preprovisionedNamespace && options.executionCluster) {
      throw new ConfigurationFailure(
        "A preprovisioned Namespace requires single-cluster Kubernetes execution.",
      );
    }
    this.preparedRepositoryIngress = selection.preparedRepositoryIngress === true;
    this.nodeEnrollment = selection.nodeEnrollment;
    this.readNodeCa = selection.readNodeCa;
    const lifecycleDrivers = selection.lifecycleDrivers ?? [];
    this.lifecycle = new ComputeLifecycleDispatcher(lifecycleDrivers);
    this.lifecycleOwners = lifecycleOwnerSelection(lifecycleDrivers);
  }

  setLifecycleDrivers(drivers: readonly Driver[]): void {
    if (this.lifecycleStarted) {
      if (sameLifecycleOwners(this.lifecycleOwners, drivers)) {
        return;
      }
      throw new Error("Compute lifecycle owners cannot change after lifecycle operations begin.");
    }
    this.lifecycleOwners = lifecycleOwnerSelection(drivers);
    this.lifecycle = new ComputeLifecycleDispatcher(drivers);
  }

  async preflight(): Promise<ComputePreflightResult> {
    const warnings: {
      code:
        | "KUBERNETES_VERSION_BELOW_MINIMUM"
        | "KUBERNETES_STATUS_PROXY_SOURCE_BROAD"
        | "KUBERNETES_MODEL_EGRESS_BLOCKED"
        | "CHANNEL_EGRESS_UNAVAILABLE";
      message: string;
    }[] = broadStatusProxySourceCidrs(this.options).map((cidr) => ({
      code: "KUBERNETES_STATUS_PROXY_SOURCE_BROAD",
      message:
        `Plugin status proxy CIDR ${cidr} covers more than one address: every Pod in it ` +
        "can reach the Agent status port. Use the API server /32 or /128 source addresses.",
    }));
    // A Codex model endpoint the generated model egress policy does not admit still starts: an
    // operator's own NetworkPolicy can open it (finding 2284). Startup validated the URL.
    const codexModelBaseUrl = this.options.runtime?.modelProvider?.baseUrl;
    const modelEgress =
      codexModelBaseUrl === undefined
        ? undefined
        : modelEgressWarning("Model provider endpoint", normalizeOpenAiBaseUrl(codexModelBaseUrl)!);
    if (modelEgress !== undefined) {
      warnings.push({ code: "KUBERNETES_MODEL_EGRESS_BLOCKED", message: modelEgress });
    }
    let controlIdentity: string | undefined;
    const planes =
      this.options.executionCluster === undefined
        ? (["control"] as const)
        : (["control", "execution"] as const);
    for (const plane of planes) {
      const clients = await this.clients(plane);
      const reachable = <T>(operation: () => Promise<T>) =>
        this.request(operation).catch((error: unknown) => {
          throw unreachableKubernetesApi(clients.server, error);
        });
      const observedVersion = kubernetesVersion(
        (await reachable(() => clients.version.getCode())).gitVersion,
      );
      if (this.stockNamespace) {
        // Keep the ordinary split-layout preflight below as well.
        await this.resolveNamespace(
          this.stockNamespace.namespaceId,
          undefined,
          false,
          observedVersion,
        );
      }
      if (this.preprovisionedNamespace) {
        const binding = this.preprovisionedNamespace;
        await this.request(() => binding.read(clients.core, binding.namespaceId));
      } else {
        let continuation: string | undefined;
        do {
          const namespaces = await reachable(() =>
            clients.core.listNamespace({
              limit: this.options.executionCluster === undefined ? 100 : 1,
              ...(continuation === undefined ? {} : { _continue: continuation }),
              ...(this.options.executionCluster === undefined
                ? { labelSelector: "openclaw.dev/gateway-namespace" }
                : {}),
              timeoutSeconds: Math.ceil(REQUEST_TIMEOUT_MS / 1000),
            }),
          );
          if (!Array.isArray(namespaces.items)) {
            throw new Error(
              "The authenticated Kubernetes Namespace preflight returned invalid data.",
            );
          }
          if (this.options.executionCluster === undefined) {
            for (const namespace of namespaces.items) {
              const metadata = namespace.metadata;
              const namespaceId = metadata?.labels?.["openclaw.dev/gateway-namespace"];
              if (
                isNonEmptyString(namespaceId) &&
                metadata?.name === kubernetesGatewayNamespaceName(namespaceId) &&
                metadata.labels?.["openclaw.dev/namespace"] === undefined
              ) {
                throw new ConfigurationFailure(
                  "Existing split-layout Gateway storage prevents this single-cluster upgrade. " +
                    "Keep the previous controller version and adopt each storage namespace as " +
                    "its tenant namespace first (scripts/split-layout-adopt.ts). See the " +
                    "Kubernetes Compute upgrade requirements.",
                );
              }
            }
          }
          continuation =
            this.options.executionCluster === undefined
              ? namespaces.metadata?._continue || undefined
              : undefined;
        } while (continuation !== undefined);
      }
      if (versionIsOlder(observedVersion.parts, MINIMUM_KUBERNETES_VERSION_PARTS)) {
        warnings.push({
          code: "KUBERNETES_VERSION_BELOW_MINIMUM",
          message: `Kubernetes ${observedVersion.normalized} is below the supported minimum ${MINIMUM_KUBERNETES_VERSION}.`,
        });
      }
      if (this.options.executionCluster !== undefined) {
        const system = await this.request(() =>
          clients.core.readNamespace({ name: "kube-system" }),
        );
        const identity = required(system.metadata?.uid, "Kubernetes cluster identity");
        if (plane === "control") {
          controlIdentity = identity;
        } else if (identity === controlIdentity) {
          throw new ConfigurationFailure(
            "The execution target must be a distinct Kubernetes cluster.",
          );
        }
      }
    }
    if (this.channelEgress && !(await this.channelEgress.available())) {
      warnings.push({
        code: "CHANNEL_EGRESS_UNAVAILABLE",
        message:
          "Managed channel egress is unavailable. Channel deployments will fail closed while OCC remains available.",
      });
    }
    return { warnings };
  }

  /** Forecast the direct-egress guard for saved channel drafts before the upgrade stops Agents. */
  async verifyUpgradeChannelDirectEgressGuard(
    drafts: readonly Readonly<{
      namespaceId: string;
      agentId: string;
      executionMode: AgentRevision["harness"]["mode"];
      values: OpenClawConfigurationDocument;
    }>[],
  ): Promise<void> {
    if (!this.channelEgress) {
      return;
    }
    const targets = new Map<string, { namespaceId: string; agentId: string }[]>();
    for (const { namespaceId, agentId, executionMode, values } of drafts) {
      if (
        executionMode !== "dedicated" ||
        !this.enabledChannels({
          configuration: values,
          harness: { mode: executionMode },
        })
      ) {
        continue;
      }
      const agents = targets.get(namespaceId) ?? [];
      agents.push({ namespaceId, agentId });
      targets.set(namespaceId, agents);
    }
    for (const [namespaceId, agents] of targets) {
      let gateway: KubernetesNamespaceAddress | undefined;
      try {
        const { name, external } = await this.resolveNamespace(
          namespaceId,
          undefined,
          this.options.executionCluster !== undefined,
        );
        gateway = this.gatewayNamespace({ namespaceId, harness: { mode: "dedicated" } }, name);
        const readiness = await this.gatewayNamespaceReadiness(gateway, namespaceId, external);
        if (readiness === "absent") {
          // Namespace provisioning will check ownership before creating any Gateway policies.
          continue;
        }
        if (readiness === "inactive") {
          throw new ConfigurationFailure(
            `Channel Gateway Kubernetes Namespace ${gateway.name} must be active.`,
          );
        }
        await this.channelEgress.verifyProspectiveGatewayDirectEgressGuard(gateway.name, agents);
      } catch (error) {
        if (error instanceof InactiveKubernetesNamespace) {
          const name = isKubernetesNamespaceName(error.namespaceName)
            ? ` ${error.namespaceName}`
            : "";
          const placement =
            this.options.executionCluster === undefined ? "Channel Gateway" : "Execution";
          throw new ConfigurationFailure(
            `${placement} Kubernetes Namespace${name} must be active.`,
          );
        }
        if (error instanceof OwnershipFailure) {
          throw new ConfigurationFailure(
            gateway
              ? `Channel Gateway Kubernetes Namespace ${gateway.name} is not owned by the expected tenant.`
              : "Could not resolve an owned Kubernetes Namespace for the saved Agent drafts.",
          );
        }
        if (error instanceof ChannelPublicEgressPolicyConflict && gateway) {
          const reason =
            error.peerKind === "unspecified-destinations"
              ? "an egress rule has unspecified destinations"
              : "an egress IP block falls outside the allowed ranges";
          throw new ConfigurationFailure(
            error.operatorMessage(
              `Candidate Worker would refuse channel activation at its direct-egress guard in Kubernetes Namespace ${gateway.name}: ${reason}.`,
            ),
          );
        }
        throw error;
      }
    }
  }

  /**
   * Upgrade-only check for the experimental two-cluster profile; startup does not run it.
   * The openclaw-execution chart, a separate Helm release, holds the tenant grants this
   * release needs. In every execution tenant Namespace where the calling identity holds its
   * older tenant grant, SelfSubjectAccessReviews ask for the newer rules, so an execution
   * chart left behind refuses the upgrade before anything stops. Namespaces without the
   * older grant are not bound to this component and are skipped.
   */
  async verifyExecutionTenantGrants(
    component: "api" | "worker",
    { runtimeLogs }: { readonly runtimeLogs: boolean },
  ): Promise<void> {
    if (this.options.executionCluster === undefined) {
      return;
    }
    type Rule = {
      readonly verb: string;
      readonly resource: string;
      readonly group?: string;
      readonly subresource?: string;
    };
    const bound: Rule =
      component === "api"
        ? { verb: "list", resource: "deployments" }
        : { verb: "get", resource: "pods" };
    const required: readonly Rule[] =
      component === "api"
        ? [
            { verb: "get", resource: "pods" },
            { verb: "list", resource: "pods" },
            { verb: "get", resource: "pods", subresource: "proxy" },
            ...(runtimeLogs
              ? [
                  { verb: "get", resource: "pods", subresource: "log" },
                  { verb: "get", resource: "events" },
                  { verb: "list", resource: "events" },
                ]
              : []),
          ]
        : [
            { verb: "patch", resource: "pods" },
            ...["get", "create", "delete"].map((verb) => ({
              verb,
              resource: "jobs",
              group: "batch",
            })),
          ];
    const describe = (rule: Rule) =>
      `${rule.verb} ${rule.resource}${rule.subresource === undefined ? "" : `/${rule.subresource}`}`;
    const clients = await this.clients("execution");
    const allowed = async (namespace: string, rule: Rule) => {
      const review = await this.request(() =>
        clients.authorization.createSelfSubjectAccessReview({
          body: {
            apiVersion: "authorization.k8s.io/v1",
            kind: "SelfSubjectAccessReview",
            spec: {
              resourceAttributes: {
                namespace,
                verb: rule.verb,
                group: rule.group ?? (rule.resource === "deployments" ? "apps" : ""),
                resource: rule.resource,
                ...(rule.subresource === undefined ? {} : { subresource: rule.subresource }),
              },
            },
          },
        }),
      );
      if (review.status?.allowed === true) {
        return true;
      }
      // A denial the authorizer could not evaluate is not proof of a missing grant.
      if (isNonEmptyString(review.status?.evaluationError)) {
        throw new Error(
          `could not evaluate ${describe(rule)} in Namespace ${namespace}: ` +
            review.status.evaluationError,
        );
      }
      return false;
    };
    try {
      // Read every page first: reviews between pages could outlive the continue token.
      const names: string[] = [];
      let continuation: string | undefined;
      do {
        const namespaces = await this.request(() =>
          clients.core.listNamespace({
            labelSelector: "openclaw.dev/namespace",
            limit: 100,
            ...(continuation === undefined ? {} : { _continue: continuation }),
            timeoutSeconds: Math.ceil(REQUEST_TIMEOUT_MS / 1000),
          }),
        );
        if (!Array.isArray(namespaces.items)) {
          throw new Error("the Namespace list returned invalid data.");
        }
        for (const item of namespaces.items) {
          if (isNonEmptyString(item.metadata?.name)) {
            names.push(item.metadata.name);
          }
        }
        continuation = namespaces.metadata?._continue || undefined;
      } while (continuation !== undefined);
      for (const namespace of names) {
        if (!(await allowed(namespace, bound))) {
          continue;
        }
        const missing: string[] = [];
        for (const rule of required) {
          if (!(await allowed(namespace, rule))) {
            missing.push(describe(rule));
          }
        }
        if (missing.length > 0) {
          throw new ConfigurationFailure(
            `The execution cluster's tenant ${component} grant in Namespace ${namespace} lacks ` +
              `${missing.join(", ")}. Upgrade the openclaw-execution chart before this release.`,
          );
        }
      }
    } catch (error) {
      if (error instanceof ConfigurationFailure) {
        throw error;
      }
      throw new Error(
        `The execution cluster tenant grant review failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
        { cause: error },
      );
    }
  }

  validateRepositoryCredentialSupport(sandboxDriverId?: string): void {
    // TODO(two-cluster acceptance): qualify a routable, authenticated repository
    // credential endpoint before allowing this currently cluster-local service.
    if (this.options.executionCluster !== undefined) {
      throw new ConfigurationFailure(
        "Repository credential delivery is not supported by the experimental two-cluster profile.",
      );
    }
    if (this.stagedRepositoryComposition(sandboxDriverId)) {
      return;
    }
    if (this.sandboxDriver !== undefined) {
      throw new SandboxRepositoryRecipientUnverifiedError();
    }
    if (
      this.options.runtime === undefined ||
      this.options.network.repositoryCredentials === undefined ||
      sandboxDriverId !== undefined
    ) {
      throw new ConfigurationFailure(
        "Repository credentials require a configured Kubernetes runtime and credential endpoint without a SandboxDriver.",
      );
    }
  }

  validateRepositoryCredentials(
    harness: RevisionHarnessDescriptor,
    sandboxDriverId?: string,
  ): void {
    this.validateRepositoryCredentialSupport(sandboxDriverId);
    if (this.stagedRepositoryComposition(sandboxDriverId)) {
      if (
        harness.mode === "dedicated" &&
        (harness.id === "codex" ||
          (harness.id === "openclaw" &&
            this.selectedHarness instanceof ManagedOpenShellHarnessRuntime))
      ) {
        return;
      }
      throw new ConfigurationFailure(
        "Staged repository credentials require a supported dedicated Harness.",
      );
    }
    if (!(
      (!this.preparedRepositoryIngress &&
        harness.id === "openclaw" &&
        harness.mode === "embedded") ||
      (harness.id === "codex" && harness.mode === "dedicated")
    )) {
      throw new ConfigurationFailure(
        this.preparedRepositoryIngress
          ? "Prepared repository credentials require a dedicated Compute-owned Codex Harness."
          : "Repository credentials require an embedded OpenClaw or dedicated Codex Kubernetes runtime.",
      );
    }
  }

  private stagedRepositoryComposition(sandboxDriverId: string | undefined): boolean {
    return (
      this.options.runtime !== undefined &&
      this.options.executionCluster === undefined &&
      sandboxDriverId !== undefined &&
      sandboxDriverId === this.sandboxDriver?.id &&
      this.selectedHarness.kind === "sandbox" &&
      this.credentialDeploymentProxyDriver?.capability === "credential_proxy"
    );
  }

  validateAgentProvisioning(input: ComputeAgentProvisioningInput): void {
    if (input.executionMode !== "dedicated") {
      throw new ConfigurationFailure(
        "Kubernetes Agent provisioning supports only dedicated execution mode.",
      );
    }
    this.verifyGatewayRoutingConfiguration({
      configuration: this.namedGatewayConfigurationDocument(input.configuration),
      harness: { mode: "dedicated" },
    });
  }

  validateGatewaySettings(configuration: Readonly<OpenClawConfigurationDocument>): void {
    try {
      this.namedGatewayConfigurationDocument(configuration);
    } catch (error) {
      if (error instanceof ComputeGatewaySettingError) {
        throw error;
      }
      // Other preparation-only refusals stay with preparation.
    }
  }

  private namedGatewayConfigurationDocument(
    configuration: Readonly<OpenClawConfigurationDocument>,
  ): OpenClawConfigurationDocument {
    try {
      return this.kubernetesGatewayConfigurationDocument(configuration);
    } catch (error) {
      if (error instanceof GatewaySettingFailure) {
        throw new ComputeGatewaySettingError(error.setting, error.requirement);
      }
      throw error;
    }
  }

  validateHarnessAuth(
    harness: RevisionHarnessDescriptor,
    auth: HarnessAuthSnapshot | PlannedModelAuth,
    configuration: OpenClawConfigurationDocument,
    secretBindings?: SecretBindings | null,
  ): void {
    if (
      harness.mode === "dedicated" &&
      this.sandboxDriver?.implementation === "openshell" &&
      this.options.servicePrincipalCredentials.mode === "projectedServiceAccountToken"
    ) {
      throw new ConfigurationHarnessError(
        "OpenShell cannot preserve an Agent ServiceAccount and projected identity token. Ask an operator to set Kubernetes Compute servicePrincipalCredentials.mode to disabled, or select a Sandbox Driver that supports the projection.",
      );
    }
    if (
      harness.mode === "dedicated" &&
      this.options.servicePrincipalCredentials.mode === "projectedServiceAccountToken" &&
      this.sandboxDriver?.implementation === "strands-box" &&
      (this.credentialDeliveryRegistration?.ref.implementation === "strands-box" ||
        (auth.method === "credential_source" && auth.startup?.delivery === "interceptor"))
    ) {
      throw new ConfigurationHarnessError(
        "The stock Strands Box launcher cannot use a projected service account token. Ask an operator to set Kubernetes Compute servicePrincipalCredentials.mode to disabled.",
      );
    }
    if (this.selectedHarness instanceof ManagedOpenShellHarnessRuntime) {
      this.selectedHarness.validateHarness(harness);
    }
    this.validateAdmittedHarnessAuth("admission", harness, auth, configuration, secretBindings);
    // The Agent's execution mode decides placement, so Agent save (null bindings) refuses it too
    // (finding 2376).
    this.requireDedicatedRuntimePlacement(harness);
    // Preparation renders these settings and checks the rendered document
    // (validateAdmittedHarnessAuth), so a conflicting caller value is refused here, before a
    // dedicated deployment stops its predecessors. They follow the Installation's runtime and
    // routing, so Agent save leaves them to deployment.
    if (secretBindings !== null) {
      this.requireComputeRenderedSettings(harness, configuration);
    }
  }

  // With runtime set, preparation refuses a dedicated Harness without these Installation
  // settings (DEDICATED_STORAGE_ROUTING_REQUIRED, DEDICATED_GATEWAY_NODE_SELECTOR_REQUIRED) only
  // after the deployment stopped its predecessors (finding 2349). Embedded and channel-runtime
  // Installations need none of them, so startup accepts them; Agent save and deployment admission
  // refuse here, naming the setting.
  private requireDedicatedRuntimePlacement(
    harness: Pick<RevisionHarnessDescriptor, "id" | "mode">,
  ): void {
    const runtime = this.options.runtime;
    if (harness.mode !== "dedicated" || runtime === undefined) {
      return;
    }
    // Composition supplies node enrollment in every controller, so gatewayRouting is the
    // setting an operator can change; only a Driver built without enrollment names both.
    const missing =
      this.nodeEnrollment === undefined
        ? "gateway routing and node enrollment"
        : this.options.gatewayRouting === undefined
          ? "gatewayRouting"
          : Object.keys(runtime.gatewayNodeSelector ?? {}).length === 0
            ? "runtime.gatewayNodeSelector"
            : undefined;
    if (missing !== undefined) {
      // Only OpenClaw has an embedded mode; Codex Agents name it as a harness change (finding 2391).
      const embedded =
        harness.id === "openclaw"
          ? "Select Embedded OpenClaw"
          : "Codex runs only as a Dedicated Agent: select Embedded OpenClaw";
      throw new ConfigurationHarnessError(
        `Dedicated Agents need ${missing} in this Installation's Kubernetes Compute configuration. ${embedded}, or ask an operator to configure it.`,
      );
    }
  }

  // validateHarnessAuth's rules for a document that may carry Compute's rendered settings:
  // preparation and activation pass the admitted revision's, also on maintenance and recovery
  // passes of the active revision.
  private validateAdmittedHarnessAuth(
    stage: "admission" | "preparation",
    harness: RevisionHarnessDescriptor,
    auth: HarnessAuthSnapshot | PlannedModelAuth,
    configuration: OpenClawConfigurationDocument,
    secretBindings?: SecretBindings | null,
    revision?: AgentRevision,
  ): OpenClawProgram {
    // Agent save passes null bindings and checks only what depends on the Agent. What the
    // Installation provides (a Sandbox Driver for dedicated OpenClaw, the channel runtime) waits
    // for deployment, and so do the Configuration's channel bindings: OCC's Configuration save
    // runs the same rule (requireChannelSecretBindings), and deployment repeats it for a row
    // stored before that.
    const agentSave = secretBindings === null;
    const program = openClawProgram(harness);
    if (!agentSave) {
      requireNativeWorkerSandbox(program, this.sandboxDriver);
    }
    const embedded = program === "gateway";
    const codex = program === "codex-app-server";
    const native = program === "native-worker";
    const dedicated = native || codex;
    const openclaw = embedded || native;
    if (native && asRecord(configuration.cloudWorkers)?.requiredProfile !== undefined) {
      throw callerSettingError(
        "cloudWorkers.requiredProfile",
        `must be unset on Dedicated OpenClaw: Kubernetes Compute owns the ${NATIVE_WORKER_PROFILE} profile`,
      );
    }
    // Every topology's Gateway rejects these rosters, so Configuration save refuses them too.
    // Only dedicated execution serves main, so that rule stays here, at deployment.
    requireOpenClawRoster(configuration);
    // The same rules as Configuration save, with its messages, for a row stored before them.
    this.validateConfigurationContent(configuration, undefined, stage === "admission");
    if (dedicated) {
      requireDedicatedMainAgentDefault(
        configuration,
        native ? "Dedicated OpenClaw" : "Dedicated Codex",
      );
    }
    if (program === undefined || !auth) {
      throw new ConfigurationFailure(
        "Harness authentication is incompatible with the selected topology.",
      );
    }
    // The method against the Agent's topology is the caller's to fix, so it is named; whether
    // the Installation supplies what a method needs (below) is not.
    const topology: KubernetesHarnessTopology = embedded
      ? "embedded OpenClaw"
      : native
        ? "Dedicated OpenClaw"
        : "Dedicated Codex";
    const method =
      auth.method !== "planned"
        ? auth.method
        : auth.loginMode === "codex_pat"
          ? "codex_pat"
          : "credential_source";
    requireHarnessAuthMethod(kubernetesHarnessAuthMethods(topology), method);
    if (auth.method === "planned" && (!agentSave || stage !== "admission")) {
      throw new ConfigurationFailure("The requested model login is unavailable for this Harness.");
    }
    if (
      auth.method === "codex_pat" &&
      isServiceAccountHarnessAuth(auth) &&
      (auth.credential.kind !== "access_token" ||
        auth.credential.secretRef.name !==
          `service-account-${sha256Hex(required(auth.source.id, "ServiceAccount ID"), 32)}` ||
        auth.credential.secretRef.key !== SERVICE_ACCOUNT_TOKEN_KEY)
    ) {
      throw new OwnershipFailure(
        "Harness authentication credential does not match the admitted account.",
      );
    }
    if (
      dedicated &&
      auth.method === "credential_source" &&
      !startupModelSourceAuth(harness, auth)
    ) {
      const proxy = this.credentialDeploymentProxyDriver;
      if (
        this.sandboxDriver?.provisionHarness === undefined ||
        this.sandboxDriver?.provisionStagedHarness === undefined ||
        this.sandboxDriver.prepareStagedHarness === undefined ||
        this.sandboxDriver.activateStagedHarness === undefined ||
        this.sandboxDriver.observeNetworkPolicy === undefined ||
        this.sandboxDriver.harnessStatus === undefined ||
        proxy?.capability !== "credential_proxy" ||
        proxy.deployProxy === undefined ||
        proxy.configureDeployment === undefined ||
        proxy.getDeploymentStatus === undefined ||
        proxy.removeDeployment === undefined
      ) {
        throw new ConfigurationFailure(
          "TokenService Harness authentication requires the staged Sandbox and Credential Proxy operations.",
        );
      }
    }
    // Configuration save keeps a draft that selects no model yet, and no topology here runs
    // without one, so admission names the setting instead of refusing the binding (finding 3022).
    if (stage === "admission") {
      harnessPrimaryModel(configuration, () =>
        callerSettingError(
          "agents.defaults.model",
          "is required to deploy on Kubernetes: set it, or each agents.entries model, to a model such as openai/gpt-5.1",
        ),
      );
    }
    const models = nativeOpenAiModelSelections(configuration)?.map(({ reference }) => reference);
    const authentication = harnessModelAuthentication(configuration, embedded);
    if (
      stage === "preparation" &&
      auth.method !== "planned" &&
      (this.usesModelProvider(harness, auth, configuration) &&
        !(revision && stagedCodexLogin(revision))) !==
        (savedModelProvider(harness.configuration) !== undefined)
    ) {
      throw new ConfigurationFailure(
        "Saved Harness settings do not match its authentication and model selection.",
      );
    }
    if (!agentSave && auth.method !== "planned") {
      configuration = modelProviderConfiguration(
        configuration,
        harness,
        savedModelProvider(
          stage === "admission" && harness.configuration === undefined
            ? this.resolveHarnessConfiguration(harness, auth, configuration)
            : harness.configuration,
        ),
      );
    }

    // Every model selection (fallbacks, subagents, image, PDF, per-channel, ...) and every Agent
    // entry uses the primary model's provider, named by the setting (finding 1291). Dedicated
    // Codex qualifies model policy selectors, so it refuses every bare one, a little more than
    // the projection fails on, and refuses media and voice models (finding 1306). Whether that
    // provider suits the topology is the rule below.
    requireSelectedModelProvider(
      configuration,
      authentication.providerId,
      codex,
      callerSettingError,
    );
    const prefixes = embedded
      ? [`${authentication.providerId}/`]
      : native
        ? ["openai/"]
        : ["openai/", "codex/"];
    if (
      (embedded && authentication.providerId === "codex") ||
      models === undefined ||
      models.length === 0 ||
      models.some(
        (model) =>
          !prefixes.some((prefix) => model.startsWith(prefix) && model.length > prefix.length),
      )
    ) {
      throw new ConfigurationFailure(
        "Harness authentication requires a compatible model provider.",
      );
    }
    // On Dedicated OpenClaw this renders the native catalog too (nativeRuntimeConfiguration).
    if (openclaw) {
      harnessProbeConfiguration(
        configuration,
        embedded,
        callerSettingError,
        native ? method : undefined,
      );
    }
    if (codex) {
      requireCodexGatewayConfigurationShape(configuration);
    }
    if (dedicated) {
      managedGatewayConfiguration(configuration, configuration, codex, callerSettingError);
    }
    // Preparation and the Gateway entrypoint would refuse these only after a dedicated
    // deployment stopped its predecessors. The caller owns them, so admission names the setting.
    if (this.hostsWorkspaceNode(harness)) {
      requireWorkspaceNodePlugins(configuration, callerSettingError, stage === "admission");
    }
    // After the workspace node's rule, so Agent save and provisioning (which run this admission
    // check before the save rules) name that plugin first. Configuration save and deploy run
    // validateConfiguration first, so there the codex message comes first. Preparation skips it,
    // as validateConfigurationContent does (finding 2694).
    if (codex && stage === "admission") {
      requireCodexPlugin(configuration, callerSettingError);
    }
    // Not a Configuration save rule: it depends on the Agent's execution mode and on the
    // Installation's channel runtime (runtime.channelEgress), which an operator may add later.
    const providers = enabledChannelProviders(
      configuration,
      this.channelDrivers.map(({ provider }) => provider),
      callerSettingError,
    );
    requireChannelTopology(
      providers,
      {
        embedded,
        channelRuntime: agentSave || this.options.runtime?.channelEgress !== undefined,
      },
      callerSettingError,
    );
    if (!agentSave && stage === "admission" && providers.length > 0) {
      this.requireChannelCallbacks(configuration);
      try {
        requireSupportedChannelDestinations(
          resolveChannelRouting(providers, this.channelDrivers).destinations,
        );
      } catch {
        throw new ConfigurationHarnessError(
          "Enabled channels require one installed Driver per provider and supported, valid routing declarations.",
        );
      }
    }
    // Every topology's Gateway would exit at every start on a plugin secret input it cannot
    // resolve, and the deployment would wait for its convergence deadline. Configuration save
    // refuses a reference OpenClaw cannot read at all; the Agent's mode decides the APP_SERVER_
    // case, so Agent save refuses it too; the rest waits for the bindings.
    this.requirePluginSecretInputs(configuration, topology, secretBindings);
    requireProviderApiKeys(configuration, openclaw, authentication);
    if (!agentSave) {
      this.validateChannelSecretBindings(configuration, secretBindings);
    }
    return program;
  }

  // Installation storage is checked again during preparation. A provider-owned Harness
  // validates the workspace its own initializer writes, instead of Compute's native mounts.
  validateWorkspaceSetup(
    harness: RevisionHarnessDescriptor,
    configuration: Readonly<OpenClawConfigurationDocument>,
    sandboxDriverId?: string,
  ): void {
    if (sandboxDriverId !== undefined) {
      const sandbox = this.sandboxDriver;
      if (
        sandbox?.id !== sandboxDriverId ||
        sandbox.provisionHarness === undefined ||
        sandbox.validateWorkspaceSetup === undefined
      ) {
        throw new ConfigurationFailure(
          "Initial workspace files cannot be delivered to a Harness in a Sandbox.",
        );
      }
      sandbox.validateWorkspaceSetup(harness, configuration);
      return;
    }
    requireWorkspaceSetupConfiguration(
      configuration,
      kubernetesSetupWorkspaces(harness.mode),
      callerSettingError,
    );
  }

  /**
   * Configuration rules every Kubernetes topology applies, so Configuration save, provisioning
   * and Preset defaults refuse the content where it is written: supported channel providers,
   * model credentials only through the Harness authentication binding, the Gateway tool policy,
   * model selections and provider apiKeys on the primary model's provider, another spelling of a
   * plugin entry key it renders (finding 3077), plugin secret inputs OpenClaw cannot read
   * (finding 3069), the trusted-proxy allowlist and deviceAutoApprove shape (finding 3032), and,
   * where this Installation applies a Dedicated Codex workspace node at runtime, the gateway
   * password its Gateway signs in with (finding 3132). Deployment admission applies each in its
   * own order (validateAdmittedHarnessAuth).
   */
  validateConfiguration(
    configuration: Readonly<OpenClawConfigurationDocument>,
    options?: ConfigurationValidationOptions,
  ): void {
    this.validateConfigurationContent(configuration, options);
    resolveChannelCallbacks(configuration, this.channelDrivers);
    const harnessId = requireConfiguredModelProviders(configuration, options);
    refuseUnreadablePluginSecretInputs(configuration, callerSettingError, options);
    // A Configuration whose model policy selects Codex runs only as Dedicated Codex.
    const dedicatedCodex = (harnessId ?? configuredHarnessId(configuration, options)) === "codex";
    if (dedicatedCodex) {
      requireCodexPlugin(configuration, callerSettingError, options);
    }
    // Deployment admission refuses the rest of the gateway shape in its own order.
    const trustedProxy = asRecord(asRecord(asRecord(configuration.gateway)?.auth)?.trustedProxy);
    if (trustedProxy !== undefined) {
      refuseInvalidTrustedProxyIdentities(trustedProxy, callerSettingError, options);
    }
    if (dedicatedCodex && this.appliesWorkspaceNodeAtRuntime()) {
      requireWorkspaceNodeGatewayPassword(configuration, callerSettingError);
    }
  }

  // validateHarnessAuth runs these first and the model provider rules in its own order.
  private validateConfigurationContent(
    configuration: Readonly<OpenClawConfigurationDocument>,
    options?: ConfigurationValidationOptions,
    admission = true,
  ): void {
    const providers = enabledChannelProviders(
      configuration,
      this.channelDrivers.map(({ provider }) => provider),
      callerSettingError,
    );
    if (providers.length > 0) {
      requireChannelProxyEnvironment(configuration, callerSettingError);
    }
    requireHarnessCredentialBinding(configuration, callerSettingError, options);
    // Every OpenClaw topology applies the tool policy, embedded too (findings 2688, 2689), and the
    // plugin entry key rule (finding 3077). Preparation and activation skip them: an active
    // revision saved before these rules keeps its maintenance and recovery passes until a
    // redeploy, which admission checks (finding 2694). Dedicated preparation still checks its
    // composed policy (managedGatewayConfiguration).
    if (admission) {
      validateGatewayToolPolicy(configuration, callerSettingError, options);
      refuseKubernetesPluginEntryKeyVariants(configuration);
    }
  }

  getGatewayEndpoint(revision: Pick<AgentRevision, "namespaceId" | "agentId">): string | undefined {
    const routing = this.options.gatewayRouting;
    if (routing === undefined) {
      return undefined;
    }
    const hostname = gatewayRoutingHostname(routing);
    const authority =
      routing.endpointPort === undefined || routing.endpointPort === 443
        ? hostname
        : `${hostname}:${routing.endpointPort}`;
    return `wss://${authority}${this.gatewayRoutePath(revision)}`;
  }

  async getGatewayBrowserRequest(
    revision: AgentRevision,
    input: {
      readonly installationId: string;
      readonly principalId: string;
      readonly mode: "admin" | "chat";
    },
    signal: AbortSignal,
  ): Promise<
    | {
        readonly endpoint: string;
        readonly subject: string;
        readonly headers: Readonly<Record<string, string>>;
      }
    | undefined
  > {
    const endpoint = this.getGatewayBrowserEndpoint(revision);
    if (endpoint === undefined) {
      return undefined;
    }
    return withComputeAbortSignal(signal, async () => {
      try {
        signal.throwIfAborted();
        const { name: namespace, external } = await this.resolveNamespace(revision.namespaceId);
        const observedNamespace = await this.getNamespace(namespace);
        if (
          observedNamespace === undefined ||
          observedNamespace.status?.phase !== "Active" ||
          observedNamespace.metadata.deletionTimestamp !== undefined
        ) {
          throw new DependencyUnavailableError("The Agent browser namespace is unavailable.");
        }
        this.verifyNamespaceOwnership(
          observedNamespace,
          { namespaceId: revision.namespaceId },
          external,
        );
        const gatewayNamespace = await this.requireGatewayNamespace(revision, namespace);
        const credential = await this.browserDelegationCredential(
          revision,
          gatewayNamespace,
          false,
        );
        await this.requireBrowserRulesPublished(revision, gatewayNamespace);
        const identity = createHash("sha256")
          .update(
            JSON.stringify([
              required(input.installationId, "Installation ID"),
              required(input.principalId, "Principal ID"),
            ]),
          )
          .digest("hex");
        const subject = `${BROWSER_SUBJECT_PREFIX}${identity}`;
        return {
          endpoint,
          subject,
          headers: {
            [TRUSTED_PROXY_HEADER]: subject,
            [BROWSER_DELEGATION_HEADER]: credential,
            [TRUSTED_PROXY_SCOPES_HEADER]:
              input.mode === "admin" ? "operator.admin" : "operator.sessions.write",
          },
        };
      } catch (error) {
        if (error instanceof BrowserRouteUnavailableError) {
          throw error;
        }
        throw new DependencyUnavailableError("The Agent browser credential is unavailable.");
      }
    });
  }

  // The active pointer precedes activation, and an activation that never completes leaves the
  // route without the browser rules. The endpoint would answer 404 until then.
  private async requireBrowserRulesPublished(
    revision: AgentRevision,
    gatewayNamespace: KubernetesNamespaceAddress,
  ): Promise<void> {
    let route: ManagedKubernetesObject<"HTTPRoute"> | undefined;
    try {
      route = await this.getOwned(
        "HTTPRoute",
        this.gatewayRouteName(revision.agentId),
        gatewayNamespace,
        { namespaceId: revision.namespaceId, agentId: revision.agentId },
      );
    } catch {
      // Kubernetes failures can carry private API details. Keep the diagnostic fixed.
      throw new BrowserRouteUnavailableError("The Agent browser route is unreadable.");
    }
    if (!this.browserRulesPublished(route, revision)) {
      throw new BrowserRouteUnavailableError("The Agent browser route is unpublished.");
    }
  }

  private getGatewayBrowserEndpoint(revision: AgentRevision): string | undefined {
    if (
      this.options.runtime === undefined ||
      !this.usesWritableNativeAdminConfig(revision.configuration)
    ) {
      return undefined;
    }
    const endpoint = this.getGatewayEndpoint(revision);
    if (endpoint === undefined) {
      return undefined;
    }
    const url = new URL(endpoint);
    url.pathname = `/native-browser${url.pathname}`;
    return url.href;
  }

  getChatCompletionsEndpoint(revision: AgentRevision): AgentChatCompletionsResolution {
    const admitted = revision.compute.admission?.startsWith(HTTP_CHAT_ADMISSION) === true;
    if (revision.compute.admission?.startsWith("http-chat:") && !admitted) {
      return { status: "unsupported" };
    }
    let configuration: OpenClawConfigurationDocument;
    try {
      configuration = this.kubernetesGatewayConfigurationDocument(revision.configuration, admitted);
    } catch {
      return { status: "unsupported" };
    }
    const gateway = asRecord(configuration.gateway);
    const requiredHeaders = asRecord(asRecord(gateway?.auth)?.trustedProxy)?.requiredHeaders;
    const agents = asRecord(revision.configuration.agents);
    const entries = Object.keys(asRecord(agents?.entries) ?? {});
    const configuredTarget = asRecord(asRecord(agents?.defaults)?.systemAgent)?.agentId;
    let target: string | undefined;
    if (revision.harness.mode === "dedicated") {
      // Dedicated Harness admission already binds workspace execution to native main.
      target = "main";
    } else if (typeof configuredTarget === "string") {
      target = configuredTarget.trim().toLowerCase();
    } else if (entries.length === 1) {
      target = entries[0]!.toLowerCase();
    } else if (entries.length === 0) {
      target = "main";
    }
    if (
      this.options.executionCluster !== undefined ||
      this.options.runtime === undefined ||
      !Array.isArray(requiredHeaders) ||
      !requiredHeaders.some(
        (header) =>
          typeof header === "string" && header.toLowerCase() === TRUSTED_PROXY_SCOPES_HEADER,
      ) ||
      target === undefined ||
      !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(target)
    ) {
      return { status: "unsupported" };
    }
    const chat = asRecord(asRecord(asRecord(gateway?.http)?.endpoints)?.chatCompletions);
    if (chat?.enabled === false) {
      return { status: "disabled" };
    }
    const endpoint = this.getGatewayEndpoint(revision);
    if (!admitted || chat?.enabled !== true || endpoint === undefined) {
      return { status: "unavailable" };
    }
    const url = new URL(endpoint);
    url.protocol = "https:";
    url.pathname = `/http-chat${url.pathname}/revisions/${revision.id}/v1/chat/completions`;
    return { status: "available", url: url.href, model: `openclaw:${target}` };
  }

  private browserDelegationSecretName(revision: Pick<AgentRevision, "agentId" | "id">): string {
    return `browser-delegation-${sha256Hex(revision.agentId, 12)}-${sha256Hex(revision.id, 12)}`;
  }

  private async browserDelegationCredential(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
    provision: boolean,
  ): Promise<string> {
    const name = this.browserDelegationSecretName(revision);
    const ownership = this.pluginRuntimeOwnership(revision);
    try {
      let observed = await this.getOwned("Secret", name, namespace, ownership);
      if (observed === undefined && provision) {
        const credential = randomBytes(32).toString("hex");
        const clients = await this.clients(namespace.plane);
        try {
          await this.request(
            () =>
              clients.core.createNamespacedSecret({
                namespace: namespace.name,
                body: {
                  ...this.manifest("v1", "Secret", name, ownership, namespace),
                  immutable: true,
                  type: "Opaque",
                  data: { [BROWSER_DELEGATION_KEY]: Buffer.from(credential).toString("base64") },
                },
              }),
            { mutating: true },
          );
        } catch (error) {
          if (numericErrorStatus(error) !== 409) {
            throw error;
          }
        }
        observed = await this.getOwned("Secret", name, namespace, ownership);
      }
      const data = observed?.data;
      const encoded = data?.[BROWSER_DELEGATION_KEY];
      const credential =
        typeof encoded === "string" ? Buffer.from(encoded, "base64").toString("utf8") : "";
      if (
        observed?.type !== "Opaque" ||
        observed.immutable !== true ||
        !observed.metadata.uid ||
        observed.metadata.deletionTimestamp !== undefined ||
        Object.keys(data ?? {}).length !== 1 ||
        !/^[a-f0-9]{64}$/.test(credential) ||
        Buffer.from(credential).toString("base64") !== encoded
      ) {
        throw new Error("Invalid browser delegation credential.");
      }
      return credential;
    } catch {
      // Kubernetes failures can contain the Secret body. Never propagate private API details.
      throw new DependencyUnavailableError("The Agent browser credential is unavailable.");
    }
  }

  async getAgentRuntimeCredentialStatus(
    binding: ComputeAgentBinding,
  ): Promise<AgentRuntimeCredentialStatus> {
    return this.withRuntimeCredentialErrors(async () => {
      const context = await this.runtimeCredentialContext(binding);
      const observed = await this.readRuntimeCredentialSecret(context);
      return {
        transportConfigured:
          observed.transport !== undefined &&
          (context.gatewayPassword === undefined || observed.gatewayPassword !== undefined),
      };
    });
  }

  async provisionAgentRuntimeCredentials(
    binding: ComputeAgentBinding,
    input: AgentRuntimeCredentialsInput,
  ): Promise<AgentRuntimeCredentialStatus> {
    return this.withRuntimeCredentialErrors(async () => {
      this.validRuntimeCredentialInput(input);
      const context = await this.runtimeCredentialContext(binding);
      const observed = await this.readRuntimeCredentialSecret(context);
      await this.assertNoAgentRuntimeDeployments(
        context,
        binding.agent.executionMode === "dedicated",
      );

      if (observed.transport === undefined) {
        await this.createRuntimeCredentialSecret(
          context,
          context.transport,
          Object.fromEntries(
            context.transport.keys.map((key) => [key, this.generateRuntimeCredentialToken()]),
          ),
        );
      }
      if (context.gatewayPassword !== undefined && observed.gatewayPassword === undefined) {
        await this.createRuntimeCredentialSecret(context, context.gatewayPassword, {
          [GATEWAY_PASSWORD_KEY]: this.generateRuntimeCredentialToken(),
        });
      }

      const confirmed = await this.readRuntimeCredentialSecret(context);
      if (
        confirmed.transport === undefined ||
        (context.gatewayPassword !== undefined && confirmed.gatewayPassword === undefined)
      ) {
        throw new DependencyUnavailableError(
          "The Kubernetes runtime credential backend did not confirm the stored credentials.",
        );
      }
      return { transportConfigured: true };
    });
  }

  async diagnoseAgentDeployment(
    binding: ComputeAgentRevisionBinding,
  ): Promise<AgentDeploymentDiagnostics> {
    const revision = binding.revision;
    if (
      revision.namespaceId !== binding.namespace.id ||
      revision.agentId !== binding.agent.id ||
      revision.compute.id !== this.id ||
      revision.compute.implementation !== this.implementation
    ) {
      throw new ResourceConflictError("The Agent deployment diagnostic binding is invalid.");
    }
    const deadline = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const ownerSignal = currentComputeAbortSignal();
    const signal = ownerSignal === undefined ? deadline : AbortSignal.any([ownerSignal, deadline]);
    try {
      return await withComputeAbortSignal(signal, async () => {
        const { name: namespace, external } = await this.resolveNamespace(revision.namespaceId);
        const observedNamespace = await this.getNamespace(namespace);
        if (observedNamespace === undefined || observedNamespace.status?.phase !== "Active") {
          throw new DependencyUnavailableError(
            "The Agent deployment Kubernetes namespace is unavailable.",
          );
        }
        this.verifyNamespaceOwnership(
          observedNamespace,
          { namespaceId: revision.namespaceId },
          external,
        );
        const checks = await collectDeploymentChecks({
          containers: this.runtimeStatusContainers(revision),
          deadline,
          ownerSignal,
          readChecks: (container) => this.runtimeDiagnosticChecks(revision, namespace, container),
          readHeldFailure: (container) =>
            this.heldRuntimeFailureCheck(revision, namespace, container),
        });
        return { revisionId: revision.id, observedAt: new Date().toISOString(), checks };
      });
    } catch (error) {
      if (ownerSignal?.aborted) {
        throw ownerSignal.reason;
      }
      if (deadline.aborted && !(error instanceof RuntimeDiagnosticsTransportError)) {
        throw new DependencyUnavailableError("Runtime diagnostics timed out.");
      }
      throw error;
    }
  }

  async describeAgentRuntime(
    binding: ComputeAgentRevisionBinding,
    signal: AbortSignal,
    options: AgentRuntimeDescribeOptions = {},
  ): Promise<AgentRuntimeDescription> {
    const revision = this.runtimeLogRevision(binding);
    const namespace = await this.runtimeLogNamespace(revision, signal);
    const pods: AgentRuntimePodStatus[] = [];
    const sources: AgentRuntimeLogSource[] = [];
    // A log read (every follow poll) asks for one source and no Events, which keeps
    // it to the Namespace read and one Pod list.
    const roles = this.runtimeStatusContainers(revision).filter(
      (role) => options.source === undefined || role === options.source,
    );
    for (const role of roles) {
      const target = role === "gateway" ? this.gatewayNamespace(revision, namespace) : namespace;
      // Terminating Pods are being replaced; their output is not offered as a source.
      const observed = (
        await this.runtimeLogStep(signal, () => this.revisionPods(revision, target, role))
      )
        .filter((pod) => asRecord(pod.metadata)?.deletionTimestamp === undefined)
        .slice(0, RUNTIME_LOG_MAX_PODS);
      const described = await Promise.all(
        observed.map(async (pod) => {
          const status = this.runtimePodStatus(pod, role, target);
          const events =
            options.events === false
              ? []
              : await this.runtimeLogStep(signal, () =>
                  this.runtimePodEvents(
                    target,
                    status.uid,
                    isNonEmptyString(asRecord(pod.spec)?.nodeName),
                  ),
                );
          return { ...status, events };
        }),
      );
      pods.push(...described);
      sources.push({
        id: role,
        kind: "container",
        pods: described.flatMap((pod, index) =>
          this.runtimeLogContainerNames(observed[index]!).map((container) => ({
            name: pod.name,
            uid: pod.uid,
            container,
            restartCount: pod.containers.find(({ name }) => name === container)?.restartCount ?? 0,
          })),
        ),
        available: described.length > 0,
        ...(described.length > 0 ? {} : { unavailableCode: "NO_POD" as const }),
        retention: RUNTIME_LOG_RETENTION,
      });
    }
    return {
      revisionId: revision.id,
      observedAt: new Date().toISOString(),
      pods,
      sources,
    };
  }

  async readAgentRuntimeLogs(
    binding: ComputeAgentRevisionBinding,
    request: AgentRuntimeLogRequest,
  ): Promise<AgentRuntimeLogChunk> {
    const revision = this.runtimeLogRevision(binding);
    const role = request.source;
    if (!this.runtimeStatusContainers(revision).includes(role)) {
      throw new ResourceConflictError("The runtime log request does not match the revision.");
    }
    const signal = request.signal;
    const namespace = await this.runtimeLogNamespace(revision, signal);
    const target = role === "gateway" ? this.gatewayNamespace(revision, namespace) : namespace;
    // Ownership re-check: the named Pod must still carry this revision's labels and UID.
    const owned = (
      await this.runtimeLogStep(signal, () => this.revisionPods(revision, target, role))
    ).find(
      (pod) =>
        asRecord(pod.metadata)?.name === request.pod &&
        asRecord(pod.metadata)?.uid === request.podUid,
    );
    if (owned === undefined) {
      throw new DependencyUnavailableError("The runtime log Pod is no longer available.");
    }
    if (!this.runtimeLogContainerNames(owned).includes(request.container)) {
      throw new ResourceConflictError(
        "The runtime log request does not match an owned Pod container.",
      );
    }
    const clients = await this.clients(target.plane);
    let raw: string;
    try {
      raw = await this.runtimeLogStep(signal, () =>
        this.request(() =>
          clients.core.readNamespacedPodLog({
            name: request.pod,
            namespace: target.name,
            container: request.container,
            follow: false,
            limitBytes: request.limitBytes,
            previous: request.previous,
            ...(request.sinceSeconds === undefined ? {} : { sinceSeconds: request.sinceSeconds }),
            tailLines: request.tailLines,
            timestamps: true,
          }),
        ),
      );
    } catch (error) {
      // Initial preparation has no current output yet. Require both owned stream
      // state and kubelet's exact answer; stale Pod status must not hide live logs.
      if (
        numericErrorStatus(error) === 400 &&
        (request.previous || initialContainerLogUnavailable(error, owned, request.container))
      ) {
        raw = "";
      } else {
        throw error;
      }
    }
    if (typeof raw !== "string") {
      throw new DependencyUnavailableError("The Kubernetes client returned invalid log output.");
    }
    // While a crash-looping container is being replaced, kubelet answers 200 with its own
    // error text instead of container output. Every container line carries a timestamp,
    // so this untimestamped line is not output: the instance has no readable log yet.
    if (KUBELET_LOG_UNAVAILABLE.test(raw)) {
      raw = "";
    }
    // Re-read after the log read so the caller can detect a replaced instance.
    const latest = (
      await this.runtimeLogStep(signal, () => this.revisionPods(revision, target, role))
    ).find((pod) => asRecord(pod.metadata)?.name === request.pod);
    const latestStatus =
      latest === undefined ? undefined : this.runtimePodStatus(latest, role, target);
    const truncated = Buffer.byteLength(raw, "utf8") >= request.limitBytes;
    const lines = raw.split("\n");
    if (lines.at(-1) === "") {
      lines.pop();
    }
    return {
      stream: {
        source: role,
        pod: request.pod,
        podUid: latestStatus?.uid ?? request.podUid,
        container: request.container,
        restartCount:
          latestStatus?.containers.find(({ name }) => name === request.container)?.restartCount ??
          this.runtimePodStatus(owned, role, target).containers.find(
            ({ name }) => name === request.container,
          )?.restartCount ??
          0,
      },
      observedAt: new Date().toISOString(),
      lines: lines.map(kubernetesRuntimeLogLine),
      truncated,
    };
  }

  private runtimeLogRevision(binding: ComputeAgentRevisionBinding): AgentRevision {
    const revision = binding.revision;
    if (
      revision.namespaceId !== binding.namespace.id ||
      revision.agentId !== binding.agent.id ||
      revision.compute.id !== this.id ||
      revision.compute.implementation !== this.implementation
    ) {
      throw new ResourceConflictError("The Agent runtime log binding is invalid.");
    }
    return revision;
  }

  private async runtimeLogNamespace(
    revision: AgentRevision,
    signal: AbortSignal,
  ): Promise<KubernetesNamespaceAddress> {
    const { name: namespace, external } = await this.runtimeLogStep(signal, () =>
      this.resolveNamespace(revision.namespaceId),
    );
    const observed = await this.runtimeLogStep(signal, () => this.getNamespace(namespace));
    if (observed === undefined || observed.status?.phase !== "Active") {
      throw new DependencyUnavailableError("The Agent Kubernetes namespace is unavailable.");
    }
    this.verifyNamespaceOwnership(observed, { namespaceId: revision.namespaceId }, external);
    return namespace;
  }

  /** One bounded Kubernetes step; a cluster 403 becomes a typed operator-facing error. */
  private async runtimeLogStep<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    const step = AbortSignal.any([signal, AbortSignal.timeout(RUNTIME_LOG_CALL_TIMEOUT_MS)]);
    try {
      return await withComputeAbortSignal(step, operation);
    } catch (error) {
      if (numericErrorStatus(error) === 403) {
        throw new RuntimeLogsForbiddenByClusterError();
      }
      throw error;
    }
  }

  private runtimeLogContainerNames(pod: KubernetesRecord): readonly string[] {
    const spec = asRecord(pod.spec) ?? {};
    // Main containers lead the default selection; init containers remain selectable.
    return [
      ...(Array.isArray(spec.containers) ? spec.containers : []),
      ...(Array.isArray(spec.initContainers) ? spec.initContainers : []),
    ]
      .map(asRecord)
      .map((container) => container?.name)
      .filter((name): name is string => isNonEmptyString(name))
      .slice(0, 16);
  }

  private runtimePodStatus(
    pod: KubernetesRecord,
    role: RuntimeLogContainerSourceId,
    namespace: KubernetesNamespaceAddress,
  ): Omit<AgentRuntimePodStatus, "events"> {
    const metadata = asRecord(pod.metadata) ?? {};
    const status = asRecord(pod.status) ?? {};
    const conditions = Array.isArray(status.conditions) ? status.conditions : [];
    const ready = conditions.some((condition) => {
      const value = asRecord(condition);
      return value?.type === "Ready" && value.status === "True";
    });
    const statuses = [
      ...(Array.isArray(status.initContainerStatuses) ? status.initContainerStatuses : []),
      ...(Array.isArray(status.containerStatuses) ? status.containerStatuses : []),
    ]
      .map((entry) => asRecord(entry))
      .filter((entry): entry is Record<string, unknown> => isNonEmptyString(entry?.name));
    return {
      role,
      cluster:
        namespace.plane === "execution" && this.options.executionCluster !== undefined
          ? "execution"
          : "control",
      name: String(metadata.name),
      uid: String(metadata.uid),
      phase: isNonEmptyString(status.phase) ? status.phase : "Unknown",
      ready,
      createdAt: isNonEmptyString(metadata.creationTimestamp)
        ? String(metadata.creationTimestamp)
        : metadata.creationTimestamp instanceof Date
          ? metadata.creationTimestamp.toISOString()
          : null,
      containers: this.runtimeLogContainerNames(pod).map((name) =>
        this.runtimeContainerStatus(statuses.find((entry) => entry.name === name) ?? { name }),
      ),
    };
  }

  private runtimeContainerStatus(entry: Record<string, unknown>): AgentRuntimeContainerStatus {
    const state = asRecord(entry.state) ?? {};
    const [kind, detail] = (["waiting", "running", "terminated"] as const)
      .map((name) => [name, asRecord(state[name])] as const)
      .find(([, value]) => value !== undefined) ?? ["unknown" as const, undefined];
    // A currently terminated instance is the latest exit; lastState is the prior one.
    const last = kind === "terminated" ? detail : asRecord(asRecord(entry.lastState)?.terminated);
    return {
      name: String(entry.name),
      state: kind,
      reason: isNonEmptyString(detail?.reason) ? detail.reason : null,
      ready: entry.ready === true,
      restartCount: Number.isSafeInteger(entry.restartCount) ? (entry.restartCount as number) : 0,
      startedAt: kubernetesTime(detail?.startedAt),
      lastTermination:
        last === undefined
          ? null
          : {
              reason: isNonEmptyString(last.reason) ? last.reason : null,
              exitCode: Number.isSafeInteger(last.exitCode) ? (last.exitCode as number) : null,
              finishedAt: kubernetesTime(last.finishedAt),
            },
    };
  }

  private async runtimePodEvents(
    namespace: KubernetesNamespaceAddress,
    podUid: string,
    scheduled: boolean,
  ): Promise<readonly AgentRuntimeEvent[]> {
    const clients = await this.clients(namespace.plane);
    const events: AgentRuntimeEvent[] = [];
    let continuation: string | undefined;
    // Kubernetes pages in storage order. Keep the newest results across all pages;
    // the surrounding runtimeLogStep applies one deadline to this entire operation.
    do {
      const list = asRecord(
        await this.request(() =>
          clients.core.listNamespacedEvent({
            namespace: namespace.name,
            fieldSelector: `involvedObject.uid=${podUid}`,
            limit: RUNTIME_LOG_MAX_EVENTS,
            ...(continuation === undefined ? {} : { _continue: continuation }),
            timeoutSeconds: Math.ceil(RUNTIME_LOG_CALL_TIMEOUT_MS / 1000),
          }),
        ),
      );
      if (!Array.isArray(list?.items)) {
        throw new DependencyUnavailableError(
          "The Kubernetes client returned an invalid Event list.",
        );
      }
      const page = list.items
        .map((item) => asRecord(item))
        .filter((event): event is Record<string, unknown> => {
          // The field selector is advisory to this code: keep only this Pod's Events.
          const involved = asRecord(event?.involvedObject);
          return (
            involved?.uid === podUid &&
            involved.kind === "Pod" &&
            (involved.namespace === undefined || involved.namespace === namespace.name) &&
            (event?.type === "Normal" || event?.type === "Warning") &&
            !settledSchedulingConflict(event, scheduled)
          );
        })
        .map((event) => {
          const series = asRecord(event.series);
          return {
            type: event.type as "Normal" | "Warning",
            container: runtimeEventContainer(asRecord(event.involvedObject)?.fieldPath),
            reason: isNonEmptyString(event.reason) ? event.reason : "Unknown",
            message: typeof event.message === "string" ? event.message : "",
            count: Math.max(
              1,
              Number.isSafeInteger(series?.count)
                ? (series!.count as number)
                : Number.isSafeInteger(event.count)
                  ? (event.count as number)
                  : 1,
            ),
            lastObservedAt:
              kubernetesTime(series?.lastObservedTime) ??
              kubernetesTime(event.lastTimestamp) ??
              kubernetesTime(event.eventTime) ??
              kubernetesTime(event.firstTimestamp),
          };
        })
        .sort((left, right) =>
          (right.lastObservedAt ?? "").localeCompare(left.lastObservedAt ?? ""),
        )
        .slice(0, RUNTIME_LOG_MAX_EVENTS);
      events.push(...page);
      events.sort((left, right) =>
        (right.lastObservedAt ?? "").localeCompare(left.lastObservedAt ?? ""),
      );
      events.splice(RUNTIME_LOG_MAX_EVENTS);
      const metadata = asRecord(list.metadata);
      const next = metadata?._continue ?? metadata?.continue;
      if (next !== undefined && typeof next !== "string") {
        throw new DependencyUnavailableError(
          "The Kubernetes client returned invalid Event pagination.",
        );
      }
      continuation = isNonEmptyString(next) ? next : undefined;
    } while (continuation !== undefined);
    return events;
  }

  async deleteAgentRuntimeCredentials(binding: ComputeAgentBinding): Promise<void> {
    if (this.selectedHarness instanceof ManagedOpenShellHarnessRuntime) {
      const owner = currentComputeAbortSignal();
      const timeout = AbortSignal.timeout(300_000);
      await this.selectedHarness.deleteAgent(
        { ...binding, namespace: await this.resolveSandboxNamespace(binding.namespace) },
        owner === undefined ? timeout : AbortSignal.any([owner, timeout]),
      );
    }
    await this.withRuntimeCredentialErrors(async () => {
      if (this.options.runtime === undefined) {
        const context = await this.agentResourceContext(binding);
        if (context !== undefined) {
          await this.deleteHarnessWorkspaceClaim(context.ownership, context.namespace);
        }
        return;
      }
      const namespaceId = required(binding.namespace?.id, "Runtime credential Namespace ID");
      const agentId = required(binding.agent?.id, "Runtime credential Agent ID");
      if (binding.agent.namespaceId !== namespaceId) {
        throw new ResourceConflictError("The Agent runtime credential binding is invalid.");
      }
      // A draft mode edit does not describe historical runtime placement. Final
      // Agent deletion checks selected targets, with ownership and UID fences.
      const target = await this.controlNamespace(namespaceId);
      const observed = await this.getNamespace(target);
      if (observed !== undefined) {
        if (this.options.executionCluster === undefined) {
          this.verifyNamespaceOwnership(
            observed,
            { namespaceId },
            observed.metadata.annotations?.["openclaw.dev/namespace-lifecycle"] === "external",
          );
        } else {
          this.verifyGatewayNamespace(observed, { namespaceId });
        }
        await this.deleteGatewayPrivateStateClaim({ namespaceId, agentId }, target);
        await this.deleteOwnedNamespacedResource(
          "ConfigMap",
          this.workspaceNodeBindingName(agentId),
          { namespaceId, agentId },
          target,
        );
        for (const name of [
          `${this.options.runtime.transportSecretPrefix}-${sha256Hex(agentId, 12)}`,
          `gateway-password-${sha256Hex(agentId, 12)}`,
        ]) {
          await this.deleteOwnedNamespacedResource(
            "Secret",
            name,
            { namespaceId, agentId },
            target,
          );
        }
      }
      const context = await this.agentResourceContext(binding);
      if (context === undefined) {
        return;
      }
      const transportName = `${this.options.runtime.transportSecretPrefix}-${context.suffix}`;
      validateKubernetesResourceName(transportName, "Agent runtime credential Secret name");
      // Only Agent deletion owns durable state. Revision retirement also runs after
      // stop, when no gateway remains to distinguish it from final teardown.
      await this.deleteGatewayPrivateStateClaim(context.ownership, context.namespace);
      await this.deleteHarnessWorkspaceClaim(context.ownership, context.namespace);
      await this.deleteWorkspaceNodes(agentId, context.ownership, context.namespace);
      const setupName = this.workspaceSetupSecretName(binding.agent.id);
      const setup = await this.getOwned("Secret", setupName, context.namespace, context.ownership);
      if (setup !== undefined) {
        const clients = await this.clients(context.namespace.plane);
        await this.request(
          () =>
            clients.core.deleteNamespacedSecret({
              name: setupName,
              namespace: context.namespace.name,
              body: {
                preconditions: { uid: required(setup.metadata.uid, "Workspace setup Secret UID") },
              },
            }),
          { mutating: true },
        );
      }
      await this.deleteOwnedNamespacedResource(
        "Secret",
        transportName,
        context.ownership,
        context.namespace,
      );
    });
  }

  async ensureNamespace(namespace: Namespace): Promise<NamespaceEnsureResult> {
    this.lifecycleStarted = true;
    const result = { namespaceId: namespace.id, namespaceReady: false };
    let tenantAccessRequired = false;
    try {
      const ownership = { namespaceId: namespace.id };
      const selection = namespace.existingNamespace;
      const placement = await this.resolveNamespace(namespace.id, selection);
      const { name, external: externallyManaged } = placement;
      if (externallyManaged && selection === undefined) {
        throw new OwnershipFailure(
          `Existing Kubernetes namespace ${name.name} was not explicitly selected.`,
        );
      }
      if (this.stockNamespace?.isBound(namespace.id)) {
        // The operator owns all six PSA labels on the pinned object. Never apply the
        // Namespace while bound: reconcile its contents, then re-verify before reporting ready.
        tenantAccessRequired = true;
        await withTenantAccessHint(() => this.prepareNamespaceInfrastructure(ownership, name));
        if (!(await this.ensureGatewayNamespace(ownership))) {
          return result;
        }
        await this.resolveNamespace(namespace.id);
        return { ...result, namespaceReady: true };
      }
      if (!externallyManaged && !this.preprovisionedNamespace) {
        const desired = this.manifest("v1", "Namespace", name.name, ownership);
        desired.metadata.labels = {
          ...desired.metadata.labels,
          ...this.executionNamespaceGatewayLabels(ownership.namespaceId),
          "pod-security.kubernetes.io/enforce": "restricted",
          "pod-security.kubernetes.io/audit": "restricted",
          "pod-security.kubernetes.io/warn": "restricted",
        };
        await this.reconcile(desired, ownership, name);
      }
      const observed = await this.getNamespace(name);
      if (observed === undefined) {
        if (externallyManaged) {
          throw new OwnershipFailure(`Existing Kubernetes namespace ${name.name} does not exist.`);
        }
        return result;
      }
      if (externallyManaged) {
        this.verifyAdoptableNamespace(observed, ownership);
        await this.verifyUniqueExistingNamespace(name, ownership);
      } else {
        this.verifyNamespaceOwnership(observed, ownership, false);
      }
      if (
        observed.status?.phase !== "Active" ||
        (externallyManaged && observed.metadata.deletionTimestamp !== undefined)
      ) {
        if (externallyManaged) {
          throw new OwnershipFailure(`Existing Kubernetes namespace ${name.name} must be active.`);
        }
        return result;
      }
      tenantAccessRequired = true;
      if (externallyManaged) {
        await this.verifyExistingNetworkPolicies(name, ownership);
        await this.claimExistingNamespace(observed, ownership);
      } else if (this.preprovisionedNamespace) {
        await this.verifyExistingNetworkPolicies(name, ownership);
      }
      // Only this call reconciles the tenant resources. The Gateway uses the same helper.
      await withTenantAccessHint(() => this.prepareNamespaceInfrastructure(ownership, name));
      if (!(await this.ensureGatewayNamespace(ownership))) {
        return result;
      }
      return { ...result, namespaceReady: true };
    } catch (error) {
      if (tenantAccessRequired && numericErrorStatus(error) === 403) {
        return result;
      }
      return { ...result, failure: failure(error), reason: namespaceFailureReason(error) };
    }
  }

  private gatewayNamespace(
    revision: Pick<AgentRevision, "namespaceId"> & {
      harness: Pick<AgentRevision["harness"], "mode">;
    },
    harnessNamespace: KubernetesNamespaceAddress,
  ): KubernetesNamespaceAddress {
    return revision.harness.mode === "embedded" || this.options.executionCluster === undefined
      ? harnessNamespace
      : { name: kubernetesGatewayNamespaceName(revision.namespaceId), plane: "control" };
  }

  private executionNamespaceGatewayLabels(namespaceId: string): Record<string, string> {
    return {
      ...this.gatewayMembershipLabels(this.options.executionCluster?.harnessRouting),
      ...(this.options.executionCluster === undefined
        ? { "openclaw.dev/gateway-namespace": namespaceId }
        : {}),
    };
  }

  private gatewayNamespaceManifest(ownership: Ownership): ManagedKubernetesObject<"Namespace"> {
    const desired = this.manifest(
      "v1",
      "Namespace",
      this.options.executionCluster === undefined
        ? kubernetesNamespaceName(ownership.namespaceId)
        : kubernetesGatewayNamespaceName(ownership.namespaceId),
      ownership,
    );
    // Two-cluster tenant discovery must resolve only the execution target.
    if (this.options.executionCluster !== undefined) {
      delete desired.metadata.labels!["openclaw.dev/namespace"];
    }
    desired.metadata.labels = {
      ...desired.metadata.labels,
      "openclaw.dev/gateway-namespace": ownership.namespaceId,
      ...this.gatewayMembershipLabels(),
      "pod-security.kubernetes.io/enforce": "restricted",
      "pod-security.kubernetes.io/audit": "restricted",
      "pod-security.kubernetes.io/warn": "restricted",
    };
    return desired;
  }

  private verifyGatewayNamespace(
    namespace: ManagedKubernetesObject<"Namespace">,
    ownership: Ownership,
  ): void {
    if (this.options.executionCluster === undefined) {
      const external =
        namespace.metadata.annotations?.["openclaw.dev/namespace-lifecycle"] === "external";
      this.verifyNamespaceOwnership(namespace, ownership, external);
      if (namespace.metadata.labels?.["openclaw.dev/gateway-namespace"] !== ownership.namespaceId) {
        throw new OwnershipFailure("Refusing an unowned canonical storage namespace.");
      }
      return;
    }
    const desired = this.gatewayNamespaceManifest(ownership);
    if (
      namespace.metadata.name !== desired.metadata.name ||
      namespace.metadata.labels?.["openclaw.dev/namespace"] !== undefined ||
      namespace.metadata.annotations?.["openclaw.dev/namespace-id"] !== ownership.namespaceId ||
      Object.entries(desired.metadata.labels!).some(
        ([key, value]) => namespace.metadata.labels?.[key] !== value,
      )
    ) {
      throw new OwnershipFailure("Refusing an unowned control-plane Gateway namespace.");
    }
  }

  private async deleteGatewayNamespace(ownership: Ownership): Promise<boolean> {
    if (this.options.executionCluster === undefined) {
      return true;
    }
    const name = await this.controlNamespace(ownership.namespaceId);
    const existing = await this.getNamespace(name);
    if (existing === undefined) {
      return true;
    }
    this.verifyGatewayNamespace(existing, ownership);
    if (existing.metadata.deletionTimestamp !== undefined) {
      return false;
    }
    const clients = await this.clients(name.plane);
    this.appliedManifests.deleteNamespace(name.plane, name.name);
    await this.request(
      () =>
        clients.core.deleteNamespace({
          name: name.name,
          body: {
            preconditions: { uid: required(existing.metadata.uid, "Gateway namespace UID") },
          },
        }),
      { mutating: true },
    );
    return (await this.getNamespace(name)) === undefined;
  }

  private async ensureGatewayNamespace(ownership: Ownership): Promise<boolean> {
    if (this.options.executionCluster === undefined) {
      return true;
    }
    const desired = this.gatewayNamespaceManifest(ownership);
    const name = await this.controlNamespace(ownership.namespaceId);
    const existing = await this.getNamespace(name);
    if (existing !== undefined) {
      this.verifyGatewayNamespace(existing, ownership);
    }
    // Namespace resources have a separate discovery label, so use their own exact metadata owner.
    if (existing === undefined) {
      const clients = await this.clients(name.plane);
      await this.request(() => clients.core.createNamespace({ body: desired }), { mutating: true });
    }
    const observed = await this.getNamespace(name);
    if (observed === undefined) {
      return false;
    }
    this.verifyGatewayNamespace(observed, ownership);
    if (observed.status?.phase !== "Active" || observed.metadata.deletionTimestamp !== undefined) {
      return false;
    }
    await this.prepareNamespaceInfrastructure(ownership, name);
    return true;
  }

  private async requireGatewayNamespace(
    revision: AgentRevision,
    harnessNamespace: KubernetesNamespaceAddress,
  ): Promise<KubernetesNamespaceAddress> {
    const namespace = this.gatewayNamespace(revision, harnessNamespace);
    if (revision.harness.mode === "embedded" || this.options.executionCluster === undefined) {
      return namespace;
    }
    if (
      this.options.runtime !== undefined &&
      Object.keys(this.options.runtime.gatewayNodeSelector ?? {}).length === 0
    ) {
      throw new ConfigurationFailure(DEDICATED_GATEWAY_NODE_SELECTOR_REQUIRED);
    }
    if (
      (await this.gatewayNamespaceReadiness(namespace, revision.namespaceId, false)) !== "ready"
    ) {
      throw new DependencyUnavailableError("The control-plane Gateway namespace is unavailable.");
    }
    return namespace;
  }

  private async gatewayNamespaceReadiness(
    namespace: KubernetesNamespaceAddress,
    namespaceId: string,
    external: boolean,
  ): Promise<"absent" | "inactive" | "ready"> {
    const observed = await this.getNamespace(namespace);
    if (observed === undefined) {
      return "absent";
    }
    if (this.options.executionCluster === undefined) {
      this.verifyNamespaceOwnership(observed, { namespaceId }, external);
    } else {
      this.verifyGatewayNamespace(observed, { namespaceId });
    }
    return observed.status?.phase === "Active" && observed.metadata.deletionTimestamp === undefined
      ? "ready"
      : "inactive";
  }

  private async prepareNamespaceInfrastructure(
    ownership: Ownership,
    name: KubernetesNamespaceAddress,
  ): Promise<void> {
    await this.reconcile(
      {
        ...this.manifest("v1", "ResourceQuota", "openclaw-quota", ownership, name),
        spec: { hard: { ...this.options.resources.namespace.quota } },
      },
      ownership,
      name,
    );
    await this.reconcile(
      {
        ...this.manifest("v1", "LimitRange", "openclaw-limits", ownership, name),
        spec: {
          limits: [
            {
              type: "Container",
              default: { ...this.options.resources.namespace.containerDefaults.limits },
              defaultRequest: { ...this.options.resources.namespace.containerDefaults.requests },
            },
          ],
        },
      },
      ownership,
      name,
    );
    for (const policy of this.networkPolicies(ownership, name)) {
      await this.reconcile(policy, ownership, name);
    }
  }

  private assertNamespaceDeletionAllowed(namespace: Readonly<Namespace>): void {
    this.stockNamespace?.assertDeletionAllowed(namespace);
    if (this.preprovisionedNamespace) {
      throw new OwnershipFailure(
        "The operator retains the preprovisioned Namespace and owns its teardown.",
      );
    }
  }

  async checkNamespaceDeletion(namespace: Readonly<Namespace>, signal: AbortSignal) {
    signal.throwIfAborted();
    const result = { namespaceId: namespace.id, deletionAllowed: false };
    try {
      this.assertNamespaceDeletionAllowed(namespace);
      const { name, external } = await this.resolveNamespace(
        namespace.id,
        namespace.existingNamespace,
      );
      const ownership = { namespaceId: namespace.id };
      const existing = await this.getNamespace(name);
      const unclaimedExternal =
        existing !== undefined &&
        external &&
        existing.metadata.labels?.["openclaw.dev/namespace"] === undefined &&
        existing.metadata.annotations?.["openclaw.dev/namespace-id"] === undefined;
      if (existing !== undefined && !unclaimedExternal) {
        this.verifyNamespaceOwnership(existing, ownership, external);
        if (
          existing.metadata.deletionTimestamp !== undefined ||
          existing.status?.phase === "Terminating"
        ) {
          return result;
        }
      }
      if (this.options.executionCluster !== undefined) {
        const gateway = await this.getNamespace(await this.controlNamespace(namespace.id));
        if (gateway !== undefined) {
          this.verifyGatewayNamespace(gateway, ownership);
        }
      }
      signal.throwIfAborted();
      // Failed adoption can leave an operator namespace unclaimed. Only Compute's owned
      // gateway teardown is eligible; providers must never inspect or remove its resources.
      return {
        ...result,
        deletionAllowed: true,
        ...(unclaimedExternal ? { skipParticipantCleanup: true as const } : {}),
      };
    } catch (error) {
      signal.throwIfAborted();
      return { ...result, failure: failure(error) };
    }
  }

  async deleteNamespace(namespace: Namespace): Promise<NamespaceDeleteResult> {
    this.lifecycleStarted = true;
    const result = { namespaceId: namespace.id, namespaceDeleted: false };
    try {
      const clients = await this.clients("execution");
      this.assertNamespaceDeletionAllowed(namespace);
      const { name, external } = await this.resolveNamespace(
        namespace.id,
        namespace.existingNamespace,
      );
      const ownership = { namespaceId: namespace.id };
      const existing = await this.getNamespace(name);
      if (
        existing === undefined ||
        (external &&
          existing.metadata.labels?.["openclaw.dev/namespace"] === undefined &&
          existing.metadata.annotations?.["openclaw.dev/namespace-id"] === undefined)
      ) {
        if (this.options.executionCluster !== undefined) {
          const gateway = await this.getNamespace(await this.controlNamespace(namespace.id));
          if (gateway !== undefined) {
            this.verifyGatewayNamespace(gateway, ownership);
          }
        }
        return { ...result, namespaceDeleted: await this.deleteGatewayNamespace(ownership) };
      }
      this.verifyNamespaceOwnership(existing, ownership, external);
      if (
        existing.metadata.deletionTimestamp !== undefined ||
        existing.status?.phase === "Terminating"
      ) {
        return result;
      }
      if (this.options.executionCluster !== undefined) {
        const gateway = await this.getNamespace(await this.controlNamespace(namespace.id));
        if (gateway !== undefined) {
          this.verifyGatewayNamespace(gateway, ownership);
        }
      }
      // Only tenant-resource cleanup is hinted; control-plane Gateway and broker policy denials are not tenant grants.
      await this.reconcileRepositoryIngress({ namespace: name.name, namespaceId: namespace.id });
      if (!(await this.deleteGatewayNamespace(ownership))) {
        return result;
      }
      if (external) {
        if (this.options.network.repositoryCredentials !== undefined) {
          const cleaned = await withTenantAccessHint(async () => {
            const references = await this.repositoryMaterialReferences(ownership, name);
            return (await this.repositoryMaterialStore(name)).cleanup(ownership, references);
          });
          if (!cleaned) {
            return result;
          }
        }
        this.appliedManifests.deleteNamespace(name.plane, name.name);
        const deleted = await withTenantAccessHint(() =>
          this.deleteOwnedNamespaceResources(name, ownership),
        );
        if (!deleted) {
          return result;
        }
        const remaining = await this.getNamespace(name);
        if (remaining !== undefined) {
          this.verifyNamespaceOwnership(remaining, ownership, true);
        }
        return { ...result, namespaceDeleted: true };
      }
      this.appliedManifests.deleteNamespace(name.plane, name.name);
      await this.request(
        () =>
          clients.core.deleteNamespace({
            name: name.name,
            ...(existing.metadata.uid === undefined
              ? {}
              : { body: { preconditions: { uid: existing.metadata.uid } } }),
          }),
        { mutating: true },
      );
      const remaining = await this.getNamespace(name);
      if (remaining === undefined) {
        return { ...result, namespaceDeleted: true };
      }
      this.verifyNamespaceOwnership(remaining, ownership, false);
      return result;
    } catch (error) {
      return { ...result, failure: failure(error) };
    }
  }

  async getRuntimeImages(revision: AgentRevision): Promise<readonly RuntimeImage[]> {
    if (
      revision.compute.id !== this.id ||
      revision.compute.implementation !== this.implementation
    ) {
      throw new OwnershipFailure("The revision belongs to another Compute Driver.");
    }
    const { name: namespace } = await this.resolveNamespace(revision.namespaceId);
    const images: RuntimeImage[] = [];
    for (const role of ["gateway", "agent"] as const) {
      const targetNamespace =
        role === "gateway" ? this.gatewayNamespace(revision, namespace) : namespace;
      const pods = await this.revisionPods(revision, targetNamespace, role);
      // Old or external images can lack the metadata endpoint. Image identity
      // still comes from Kubernetes; never infer a commit from a configured tag.
      // Optional provenance must leave room within the console's request deadline.
      const ownerSignal = currentComputeAbortSignal();
      const metadataDeadline = AbortSignal.timeout(2_000);
      const metadataSignal = ownerSignal
        ? AbortSignal.any([ownerSignal, metadataDeadline])
        : metadataDeadline;
      const provenance =
        pods.length === 0
          ? undefined
          : await withComputeAbortSignal(metadataSignal, () =>
              this.privateStatusReadback(revision, namespace, role, RUNTIME_IMAGE_PATH),
            ).catch(() => undefined);
      for (const pod of pods) {
        const metadata = asRecord(pod.metadata)!;
        if (metadata.deletionTimestamp !== undefined) {
          continue;
        }
        const spec = asRecord(pod.spec);
        const status = asRecord(pod.status);
        const buildMetadata = asRecord(provenance?.status);
        const roleStatus = findContainerStatus(status?.containerStatuses, role);
        const roleContainerId = roleStatus?.containerID;
        const sameContainer =
          provenance?.podUid === metadata.uid &&
          isNonEmptyString(roleContainerId) &&
          provenance?.containerId === roleContainerId;
        const runtimeImageId = roleStatus?.imageID;
        for (const [containers, states] of [
          [spec?.containers, status?.containerStatuses],
          [spec?.initContainers, status?.initContainerStatuses],
          [spec?.ephemeralContainers, status?.ephemeralContainerStatuses],
        ]) {
          if (!Array.isArray(containers)) {
            continue;
          }
          for (const value of containers) {
            const container = asRecord(value);
            if (!isNonEmptyString(container?.name) || !isNonEmptyString(container?.image)) {
              throw new DependencyUnavailableError(
                "Kubernetes returned incomplete image identity.",
              );
            }
            const observed = findContainerStatus(states, container.name);
            const imageId = isNonEmptyString(observed?.imageID) ? observed.imageID : null;
            const sameImage = sameContainer && imageId !== null && imageId === runtimeImageId;
            images.push({
              workload: `${targetNamespace.name}/${metadata.name}`,
              container: container.name,
              image: container.image,
              imageId,
              commit: sameImage ? runtimeImageCommit(buildMetadata?.commit) : null,
              openclawCommit: sameImage ? runtimeImageCommit(buildMetadata?.openclawCommit) : null,
            });
          }
        }
      }
    }
    return images;
  }

  private async prepareRevisionStage<T>(
    stage: KubernetesPreparationStage,
    operation: () => Promise<T> | T,
  ): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof KubernetesPreparationFailure) {
        throw error;
      }
      if ((typeof error === "object" && error !== null) || typeof error === "function") {
        if (!kubernetesPreparationStages.has(error)) {
          kubernetesPreparationStages.set(error, stage);
        }
        throw error;
      }
      throw new KubernetesPreparationFailure(stage, error);
    }
  }

  validateExecutionAdmission(
    revision: ExecutionAdmissionRevision | Readonly<AgentRevision>,
    source?: SelectedDriverRegistration | "stored",
  ): void {
    assertExecutionAdmission(revision);
    // Draft admission has no frozen Compute snapshot. Recheck the cluster
    // exclusions before any stored handoff, including live application.
    if (source === "stored" && "compute" in revision) {
      this.validateSandboxNetworkAdmission(revision);
    }
    if (revision.credentialDeployment !== undefined) {
      stagedModelLogin(revision);
      const proxy = this.credentialDeploymentProxyDriver;
      if (
        (source !== "stored" && source !== this.credentialDeliveryRegistration) ||
        !isDeepStrictEqual(
          revision.credentialDeployment.driver,
          this.credentialDeliveryRegistration?.ref,
        ) ||
        this.options.runtime === undefined ||
        proxy?.capability !== "credential_proxy" ||
        revision.credentialDeployment.proxyDriverId !== proxy.id ||
        proxy.deployProxy === undefined ||
        proxy.configureDeployment === undefined ||
        proxy.getDeploymentStatus === undefined ||
        proxy.removeDeployment === undefined ||
        this.sandboxDriver?.provisionHarness === undefined ||
        this.sandboxDriver?.provisionStagedHarness === undefined ||
        this.sandboxDriver.prepareStagedHarness === undefined ||
        this.sandboxDriver.activateStagedHarness === undefined ||
        this.sandboxDriver.observeNetworkPolicy === undefined ||
        this.sandboxDriver.harnessStatus === undefined
      ) {
        throw new DependencyUnavailableError(
          "The admitted staged credential composition is unavailable.",
        );
      }
      if (
        this.sandboxDriver.implementation === "openshell" &&
        revision.harnessAuth.method !== "credential_source"
      ) {
        throw new DependencyUnavailableError(
          "OpenShell cannot deliver the selected Harness authentication with staged credentials.",
        );
      }
    }
  }

  private validateRevisionExecution(
    revision: AgentRevision,
    context?: ComputeRevisionContext,
  ): void {
    this.validateExecutionAdmission(revision, "stored");
    const provider = this.providerAdmission(revision);
    const saved = this.replacementRuntime(revision);
    if (
      saved &&
      this.options.images.requireImmutableDigest &&
      (!IMMUTABLE_IMAGE_DIGEST.test(saved.gateway) || !IMMUTABLE_IMAGE_DIGEST.test(saved.agent))
    ) {
      throw new ConfigurationFailure(
        "Saved runtime images must use immutable SHA-256 digests; deploy a new Agent revision.",
      );
    }
    const admission = this.scratchAdmission(revision).runtime;
    if (admission?.startsWith("model-provider:v1:")) {
      if (provider === undefined || !admission.startsWith(`model-provider:v1:${provider}:`)) {
        throw new ConfigurationFailure(
          "The saved model provider does not match the Agent revision admission.",
        );
      }
    } else if (provider !== undefined) {
      throw new ConfigurationFailure(
        "The Agent revision has no model provider admission; deploy a new Agent revision.",
      );
    }
    if (revision.credentialDeployment !== undefined) {
      if (
        revision.harness.mode !== "dedicated" ||
        revision.sandboxDriverId !== this.sandboxDriver?.id ||
        (revision.repositoryCredentials !== undefined &&
          !isNativeStagedRepositoryRevision(revision)) ||
        (context?.existingHarnessOnly && this.sandboxDriver?.implementation !== "strands-box") ||
        context?.configureCredentialDeployment === undefined ||
        revision.sandboxPolicy === undefined
      ) {
        throw new DependencyUnavailableError("The staged credential revision cannot be activated.");
      }
    }
  }

  private validateExecutionOrWithdrawPublicGithubRead(
    revision: AgentRevision,
    context: ComputeRevisionContext | undefined,
  ): "validated" | "withdraw-public-reader" {
    assertExecutionAdmission(revision);
    // A configuration change can withdraw the reader's own grant.
    if (
      revision.credentialDeployment === undefined &&
      this.hasPublicGithubReadAdmission(revision) &&
      this.publicGithubReadForRevision(revision) === undefined
    ) {
      return "withdraw-public-reader";
    }
    this.validateRevisionExecution(revision, context);
    return "validated";
  }

  async repositoryWorkerRestartDisposition(
    revision: Readonly<AgentRevision>,
    signal: AbortSignal,
  ): Promise<RepositoryWorkerRestartDisposition> {
    if (
      signal.aborted ||
      revision.compute.id !== this.id ||
      revision.compute.implementation !== this.implementation
    ) {
      return "unknown";
    }
    try {
      return await withComputeAbortSignal(signal, async () => {
        assertExecutionAdmission(revision);
        if (revision.repositoryCredentials !== undefined) {
          if (!isNativeStagedRepositoryRevision(revision)) {
            return "unknown";
          }
          // OpenShell delivers Source-backed Git like the model credential: custody, the
          // Gateway Provider and policy, and withdrawal state outlive the worker. Box differs.
          this.validateExecutionAdmission(revision, "stored");
          if (this.sandboxDriverForRevision(revision)?.implementation !== "openshell") {
            return "unknown";
          }
        }
        const namespace = await this.ownedRepositoryNamespace(revision);
        return namespace !== undefined && !signal.aborted ? "not-applicable" : "unknown";
      });
    } catch {
      return "unknown";
    }
  }

  async observeRevision(
    revision: Readonly<AgentRevision>,
    signal: AbortSignal,
  ): Promise<SandboxHarnessObservation> {
    if (
      revision.compute.id !== this.id ||
      revision.compute.implementation !== this.implementation
    ) {
      throw new Error("Refusing to observe another Compute Driver's AgentRevision.");
    }
    const sandbox = this.sandboxDriverForRevision(revision);
    if (!sandbox?.observeHarness) {
      if (
        this.preparedRepositoryIngress &&
        this.sandboxDriver === undefined &&
        revision.sandboxDriverId === undefined &&
        revision.credentialDeployment === undefined &&
        revision.repositoryCredentials !== undefined &&
        revision.repositoryCredentials.standingApprovalId === undefined &&
        revision.harness.id === "codex" &&
        revision.harness.mode === "dedicated"
      ) {
        return withComputeAbortSignal(signal, () => this.observePreparedNativeRuntime(revision));
      }
      return { state: "unknown" };
    }
    return withComputeAbortSignal(signal, async () => {
      const { name, external } = await this.resolveNamespace(revision.namespaceId);
      const namespace = await this.getNamespace(name);
      if (!namespace) {
        return { state: "unknown" };
      }
      this.verifyNamespaceOwnership(namespace, { namespaceId: revision.namespaceId }, external);
      const context = await this.sandboxNamespaceContext(
        this.sandboxNamespaceForRevision(revision, name),
        name,
      );
      return sandbox.observeHarness!({ ...context, revision });
    });
  }

  async observeCredentialDeployment(revision: Readonly<AgentRevision>, signal: AbortSignal) {
    if (
      revision.compute.id !== this.id ||
      revision.compute.implementation !== this.implementation
    ) {
      throw new Error("Refusing to observe another Compute Driver's AgentRevision.");
    }
    return withComputeAbortSignal(signal, async () => {
      const pair = await this.requireRetainedBoxPair(revision);
      const { name, external } = await this.resolveNamespace(revision.namespaceId);
      const observed = await this.getNamespace(name);
      if (observed === undefined) {
        return undefined;
      }
      this.verifyNamespaceOwnership(observed, { namespaceId: revision.namespaceId }, external);
      if (observed.status?.phase !== "Active") {
        return undefined;
      }
      const sourceNamespace =
        this.options.executionCluster === undefined
          ? name
          : await this.controlNamespace(revision.namespaceId);
      return (await this.retainedBoxDeploymentStatus(revision, name, sourceNamespace, pair)).status;
    });
  }

  private async requireRetainedBoxPair(revision: Readonly<AgentRevision>) {
    assertExecutionAdmission(revision);
    const [{ StrandsBoxSandboxDriver }, { StrandsBoxCredentialProxyDriver }] = await Promise.all([
      import("../../sandbox/strands-box/driver.ts"),
      import("../../credential-proxy/strands-box/driver.ts"),
    ]);
    const deployment = revision.credentialDeployment;
    const sandbox = this.sandboxDriverForRevision(revision);
    const proxy = this.credentialDeploymentProxyDriver;
    if (
      !deployment ||
      deployment.bindings.length === 0 ||
      !(sandbox instanceof StrandsBoxSandboxDriver) ||
      !(proxy instanceof StrandsBoxCredentialProxyDriver) ||
      proxy.id !== deployment.proxyDriverId ||
      proxy.implementation !== deployment.driver.implementation ||
      !this.matchesStagedDriverRegistration(deployment.driver) ||
      !proxy.isPairedWith(sandbox)
    ) {
      throw new DependencyUnavailableError(
        "This staged Sandbox cannot maintain a retained execution.",
      );
    }
    return { sandbox, proxy };
  }

  /** Read-only: the retained Box target and the paired Proxy's status of its delivered material. */
  private async retainedBoxDeploymentStatus(
    revision: Readonly<AgentRevision>,
    namespace: KubernetesNamespaceAddress,
    sourceNamespace: KubernetesNamespaceAddress,
    pair?: Awaited<ReturnType<KubernetesComputeDriver["requireRetainedBoxPair"]>>,
  ) {
    const { sandbox, proxy } = pair ?? (await this.requireRetainedBoxPair(revision));
    const sandboxId = await this.credentialDeploymentTarget(revision, sourceNamespace);
    if (!sandboxId) {
      throw new DependencyUnavailableError("The retained Box target is missing.");
    }
    const expected = retainedBoxDeployment(revision, sandboxId);
    const retained = {
      ...(await this.sandboxNamespaceContext(
        this.sandboxNamespaceForRevision(revision, namespace),
        namespace,
      )),
      revision,
    };
    const status = await proxy.getDeploymentStatus(retained, expected);
    return { sandbox, expected, retained, status };
  }

  /** Verify the retained Compute-owned runtime through readbacks alone. */
  private async observePreparedNativeRuntime(
    revision: Readonly<AgentRevision>,
  ): Promise<SandboxHarnessObservation> {
    const namespace = await this.ownedRepositoryNamespace(revision);
    const enrollment = this.nodeEnrollment;
    const endpoint = this.getGatewayEndpoint(revision);
    if (namespace === undefined || enrollment === undefined || endpoint === undefined) {
      return { state: "unknown" };
    }
    const gatewayNamespace = await this.requireGatewayNamespace(revision, namespace);
    const gatewayName = `gateway-${sha256Hex(revision.agentId, 12)}`;
    const gatewayOwner = { namespaceId: revision.namespaceId, agentId: revision.agentId };
    const consumer = this.repositoryConsumer(revision);
    const [gateway, harness, node] = await Promise.all([
      this.getOwned("Deployment", gatewayName, gatewayNamespace, gatewayOwner),
      this.getOwned("Deployment", consumer.name, namespace, consumer.owner),
      this.getOwned(
        "Secret",
        this.workspaceNodeName(revision),
        namespace,
        this.workspaceNodeOwnership(revision),
      ),
    ]);
    const device = recordedWorkspaceNodeDeviceId(node?.data?.deviceId);
    if (
      !gateway ||
      !harness ||
      !device ||
      gateway.metadata.deletionTimestamp !== undefined ||
      harness.metadata.deletionTimestamp !== undefined ||
      gateway.metadata.annotations?.[AGENT_REVISION_ID_ANNOTATION] !== revision.id ||
      gateway.metadata.annotations?.[AGENT_REVISION_ANNOTATION] !== String(revision.revision) ||
      !this.deploymentReady(harness) ||
      !this.deploymentRolledOut(harness) ||
      node?.metadata.deletionTimestamp !== undefined ||
      node?.data?.[WORKSPACE_NODE_ENROLLED_REVISION_KEY] !==
        Buffer.from(revision.id).toString("base64") ||
      node?.data?.[WORKSPACE_NODE_RECEIPT_DEVICE_KEY] !== undefined
    ) {
      return { state: "unknown" };
    }
    const [endpoints, gatewayPod, harnessPod] = await Promise.all([
      this.readGatewayEndpoints(gatewayOwner, gatewayName, gatewayNamespace, undefined, gateway),
      this.privateStatusPod(revision, gatewayNamespace, "gateway", true),
      this.privateStatusPod(revision, namespace, "agent", true),
    ]);
    if (
      !endpoints ||
      !gatewayPod ||
      !harnessPod ||
      !this.preparedGatewayTargetsPod(endpoints.service, endpoints.slices, gatewayPod) ||
      !(await enrollment.isConnected(endpoint, device, this.operationSignal()))
    ) {
      return { state: "unknown" };
    }
    // The Pod identities bracket the connection and status reads. Sample each
    // status after the connection check so a newly held failure is visible.
    const [gatewayStatus, harnessStatus] = await Promise.all([
      this.readPrivatePodStatus(gatewayNamespace, "gateway", RUNTIME_STATUS_PATH, gatewayPod),
      this.readPrivatePodStatus(namespace, "agent", RUNTIME_STATUS_PATH, harnessPod),
    ]);
    const [currentGateway, currentHarness] = await Promise.all([
      this.privateStatusPod(revision, gatewayNamespace, "gateway", true),
      this.privateStatusPod(revision, namespace, "agent", true),
    ]);
    if (
      !gatewayStatus ||
      !harnessStatus ||
      !this.samePrivateStatusPod(gatewayPod, currentGateway, "gateway") ||
      !this.samePrivateStatusPod(harnessPod, currentHarness, "agent") ||
      this.cachedRuntimeFailureEvidence(
        gatewayStatus.status,
        revision,
        "gateway",
        gatewayStatus.podUid,
      ) ||
      this.cachedRuntimeFailureEvidence(
        harnessStatus.status,
        revision,
        "agent",
        harnessStatus.podUid,
      )
    ) {
      return { state: "unknown" };
    }
    const status = asRecord(gatewayStatus.status);
    return status?.workspaceNodeId === device && status.workspaceNodeFailure === undefined
      ? { state: "running" }
      : { state: "unknown" };
  }

  /** Existing placement and ownership are prerequisites even when no Git grant is present. */
  private async ownedRepositoryNamespace(revision: Readonly<AgentRevision>) {
    const { name, external } = await this.resolveNamespace(revision.namespaceId);
    const namespace = await this.getNamespace(name);
    if (!namespace) {
      return;
    }
    this.verifyNamespaceOwnership(namespace, { namespaceId: revision.namespaceId }, external);
    return name;
  }

  private platformPlan(
    revision: AgentRevision,
    contributions: ComputeRevisionContext["platform"] = (revision.platform ?? []).map(
      ({ id, manifest }) => ({ registrationId: id, manifest }),
    ),
  ) {
    const projection = this.options.servicePrincipalCredentials;
    if (!this.options.runtime || revision.harness.mode !== "dedicated") {
      throw new ConfigurationFailure("Platform Drivers require a dedicated Kubernetes Gateway.");
    }
    const plan = this.platformPolicy.plan(
      revision,
      contributions,
      projection.mode === "projectedServiceAccountToken" ? projection.audience : undefined,
    );
    const extensionIds = gatewayExtensions(revision.platform).map(({ id }) => id);
    if (extensionIds.length) {
      // A native edit could redirect the paired workspace while the extension runs.
      if (!revision.gatewayManagedMode) {
        throw new ConfigurationFailure("Platform extensions require gatewayManagedMode.");
      }
      // All extension profiles inspect the live registry using the local Gateway client.
      if (
        !usesGatewayPasswordEnvironment(
          asRecord(asRecord(revision.configuration.gateway)?.auth) ?? {},
          asRecord(revision.configuration.secrets),
          preparationSettingError,
        )
      ) {
        throw new ConfigurationFailure(
          "Platform extensions require the generated gateway.auth.password reference.",
        );
      }
      if (
        gatewayExtensionConflict(
          revision.configuration,
          extensionIds,
          false,
          reservedGatewayPluginIds(extensionIds),
        )
      ) {
        throw new ConfigurationFailure(
          "Platform extension conflicts with the Gateway plugin configuration.",
        );
      }
    }
    const bindings = normalizeSecretBindings(revision.secretBindings ?? {});
    if (
      plan.env.some(
        (e) => RESERVED_ENVIRONMENT_NAME.test(e.name) || Object.hasOwn(bindings, e.name),
      )
    ) {
      throw new ConfigurationFailure("Platform variable conflicts with the Gateway.");
    }
    for (const mount of plan.volumeMounts) {
      for (const mountPath of [
        CONFIGURATION_DIRECTORY,
        MANAGED_CONFIGURATION_DIRECTORY,
        BROWSER_DELEGATION_DIRECTORY,
        WORKSPACE_NODE_BINDING_DIRECTORY,
        WORKSPACE_SETUP_DIRECTORY,
        HARNESS_TRUST_DIRECTORY,
        PLUGIN_RUNTIME_DIRECTORY,
        RUNTIME_AUDIT_DIRECTORY,
        RUNTIME_AUDIT_CA_DIRECTORY,
      ]) {
        checkConsumer({ volumeMounts: [mount, { name: "compute", mountPath }] });
      }
    }
    if (plan.egress.length && enabledChannelEntries(revision.configuration).length) {
      if (!this.channelEgress) {
        throw new ConfigurationFailure("Channel egress is unavailable.");
      }
      for (const route of plan.egress) {
        this.channelEgress.validatePlatformRoute(
          route.to[0]!.ipBlock.cidr,
          route.ports.map((p) => p.port),
        );
      }
    }
    return plan;
  }

  private async platformConfig(name: string, namespace: KubernetesNamespaceAddress) {
    const cm = await this.get("ConfigMap", name, namespace);
    if (!cm?.immutable || !cm.metadata.uid || cm.metadata.deletionTimestamp) {
      throw new ConfigurationFailure("Platform ConfigMap must exist and be immutable.");
    }
    const contents = { data: cm.data ?? {}, binaryData: cm.binaryData ?? {} };
    return { pin: { name, uid: cm.metadata.uid, digest: platformDigest(contents) }, contents };
  }

  validatePlatform(revision: AgentRevision) {
    this.platformPlan(revision);
  }

  private gatewaySnapshotFiles(
    revision: AgentRevision,
    snapshot?: ManagedKubernetesObject<"ConfigMap">,
  ) {
    const files = this.gatewayTraceSnapshot(revision, snapshot);
    if (revision.systemPrompt?.addition) {
      files[SYSTEM_PROMPT_FILE] = revision.systemPrompt.addition;
    }
    if (!gatewayExtensions(revision.platform).length) {
      return files;
    }
    if (
      snapshot &&
      (!snapshot.immutable ||
        snapshot.metadata.deletionTimestamp ||
        !snapshot.data ||
        Object.keys(snapshot.binaryData ?? {}).length)
    ) {
      throw new ConfigurationFailure("Invalid Gateway extension snapshot.");
    }
    return {
      ...files,
      ...gatewayExtensionData(revision.platform, this.lookupGatewayExtension, snapshot?.data),
    };
  }

  private platformOwnership(revision: AgentRevision): Ownership {
    return {
      namespaceId: revision.namespaceId,
      agentId: revision.agentId,
      revisionId: revision.id,
    };
  }

  private async hasPlatformCopy(
    revision: AgentRevision,
    id: string,
    pin: PlatformSnapshot["configMaps"][number],
    namespace: KubernetesNamespaceAddress,
  ) {
    const copy = await this.getOwned(
      "ConfigMap",
      platformResource(revision.id, id, pin.name),
      namespace,
      this.platformOwnership(revision),
    );
    if (!copy) {
      return false;
    }
    if (
      copy.metadata.deletionTimestamp ||
      !copy.immutable ||
      platformDigest({ data: copy.data ?? {}, binaryData: copy.binaryData ?? {} }) !== pin.digest
    ) {
      throw new ConfigurationFailure("Platform ConfigMap copy changed.");
    }
    return true;
  }

  async admitPlatform(
    namespaceId: string,
    inputs: readonly Omit<PlatformSnapshot, "digest" | "configMaps">[],
    existing?: AgentRevision,
  ) {
    if (existing) {
      if (existing.namespaceId !== namespaceId) {
        throw new ConfigurationFailure("Platform Namespace changed.");
      }
      this.validatePlatform(existing);
    }
    const { name: harness, external } = await this.resolveNamespace(namespaceId);
    const name = this.gatewayNamespace({ namespaceId, harness: { mode: "dedicated" } }, harness);
    const tenant = await this.getNamespace(name);
    if (!tenant) {
      throw new ConfigurationFailure("Platform Namespace is unavailable.");
    }
    if (this.options.executionCluster) {
      this.verifyGatewayNamespace(tenant, { namespaceId });
    } else {
      this.verifyNamespaceOwnership(tenant, { namespaceId }, external);
    }
    // The Worker checks the pinned copy (or matching local source for a
    // first launch) before it may take the serving predecessor down.
    if (!existing) {
      gatewayExtensionData(inputs, this.lookupGatewayExtension);
    } else if (gatewayExtensions(existing.platform).length) {
      const snapshot = await this.readManagedGatewaySnapshot(existing, name, {
        namespaceId,
        agentId: existing.agentId,
      });
      if (snapshot) {
        // A prior rendering can fit even when a new one would not. Keep its
        // trace settings and approved modules together through repair.
        const files = this.gatewaySnapshotFiles(existing, snapshot);
        gatewayTraceDocument(existing.configuration, this.traceSettings(files));
      } else {
        // The Worker's Installation can differ from the API's after admission.
        this.validateNewGatewaySnapshot(existing, name);
      }
    }
    const snapshots: PlatformSnapshot[] = [];
    for (const input of inputs) {
      const configMaps = [];
      for (const volume of input.manifest.volumes ?? []) {
        if ("configMap" in volume) {
          const source = volume.configMap.name;
          if (!this.platformPolicy.policy.configMaps?.includes(source)) {
            throw new ConfigurationFailure("Platform ConfigMap is unapproved.");
          }
          const pin = existing?.platform
            ?.find((d) => d.id === input.id)
            ?.configMaps.find((c) => c.name === source);
          configMaps.push(
            existing && pin && (await this.hasPlatformCopy(existing, input.id, pin, name))
              ? pin
              : (await this.platformConfig(source, name)).pin,
          );
        }
      }
      snapshots.push({ ...input, digest: platformDigest(input.manifest), configMaps });
    }
    return snapshots;
  }

  private async preparePlatform(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
    deployment: ManagedKubernetesObject,
    context: ComputeRevisionContext | undefined,
  ) {
    const snapshots = revision.platform ?? [];
    if (!snapshots.length) {
      return;
    }
    const contributions = context?.platform;
    if (
      !context?.authorizePlatform ||
      !contributions ||
      contributions.length !== snapshots.length
    ) {
      throw new ConfigurationFailure("Platform authority or contributions are missing.");
    }
    const owner = this.platformOwnership(revision);
    const name = platformResource(revision.id);
    for (const [index, frozen] of snapshots.entries()) {
      const contribution = contributions[index]!;
      if (
        contribution.registrationId !== frozen.id ||
        platformDigest(contribution.manifest) !== frozen.digest
      ) {
        throw new ConfigurationFailure("Platform contribution changed.");
      }
    }
    const plan = this.platformPlan(revision, contributions);
    this.platformPolicy.apply(plan, deployment.spec?.template);
    const { egress } = plan;
    await context.authorizePlatform();
    for (const frozen of snapshots) {
      for (const expected of frozen.configMaps) {
        if (await this.hasPlatformCopy(revision, frozen.id, expected, namespace)) {
          continue;
        }
        const { pin, contents } = await this.platformConfig(expected.name, namespace);
        if (!isDeepStrictEqual(pin, expected)) {
          throw new ConfigurationFailure("Platform ConfigMap changed.");
        }
        await this.reconcile(
          {
            ...this.manifest(
              "v1",
              "ConfigMap",
              platformResource(revision.id, frozen.id, pin.name),
              owner,
              namespace,
            ),
            immutable: true,
            ...contents,
          },
          owner,
          namespace,
        );
      }
    }
    if (egress.length) {
      await this.reconcile(
        {
          ...this.manifest("networking.k8s.io/v1", "NetworkPolicy", name, owner, namespace),
          spec: {
            podSelector: ordinaryNetworkPolicySelector({
              ...this.gatewayServiceSelector(revision, deployment.metadata.name),
              "openclaw.dev/revision": revision.id,
            }),
            policyTypes: ["Egress"],
            egress,
          },
        },
        owner,
        namespace,
      );
    }
    // Permission to launch is independent of kubelet probes and restarts.
    await context.authorizePlatform();
  }

  async prepareRevision(
    revision: AgentRevision,
    context?: ComputeRevisionContext,
  ): Promise<ComputeReadiness> {
    try {
      return await this.prepareRevisionWorkloads(revision, context);
    } catch (error) {
      throw mapPrimaryFailure(error, transientKubernetesFailure);
    }
  }

  private async prepareRevisionWorkloads(
    revision: AgentRevision,
    context?: ComputeRevisionContext,
    credentialActivationRequested = false,
  ): Promise<ComputeReadiness> {
    this.validateHarnessStorage(revision);
    const execution = this.validateExecutionOrWithdrawPublicGithubRead(revision, context);
    this.lifecycleStarted = true;
    const result = {
      namespaceId: revision.namespaceId,
      agentId: revision.agentId,
      revisionId: revision.id,
      ready: false,
    };
    if (
      revision.compute.id !== this.id ||
      revision.compute.implementation !== this.implementation ||
      typeof revision.servicePrincipalId !== "string" ||
      revision.servicePrincipalId.trim().length === 0
    ) {
      return result;
    }
    required(revision.agentId, "Agent ID");
    required(revision.id, "AgentRevision ID");
    required(revision.configurationId, "Agent Configuration ID");
    if (
      revision.configurationKind !== "agent" ||
      !Number.isSafeInteger(revision.revision) ||
      revision.revision < 1 ||
      !Number.isSafeInteger(revision.configurationGeneration) ||
      revision.configurationGeneration < 1
    ) {
      throw new ConfigurationFailure("AgentRevision Configuration ownership is invalid.");
    }
    this.validateGatewayManagedMode(revision);
    await this.prepareChannelCallbacks(revision);
    if (execution === "withdraw-public-reader") {
      const { name: namespace, external } = await this.resolveNamespace(revision.namespaceId);
      const observed = await this.getNamespace(namespace);
      if (observed === undefined) {
        return result;
      }
      this.verifyNamespaceOwnership(observed, { namespaceId: revision.namespaceId }, external);
      if (observed.status?.phase !== "Active") {
        return result;
      }
      await this.revokeUnavailablePublicGithubRead(revision, namespace);
      // If the peer was restored while withdrawal was pending, revalidate before release.
      this.validateRevisionExecution(revision, context);
    }
    const materialInput = this.repositoryMaterialInput(revision, context);
    const repositoryConsumer =
      materialInput === undefined ? undefined : this.repositoryConsumer(revision);
    const { nativeConfiguration, admittedRevision } = this.projectGatewayRevision(
      revision,
      repositoryConsumer?.role,
    );
    // Before the prepared sender omitted the gh api skill, Compute rendered it into every
    // Dedicated Codex revision. Project it ahead of repository material and ingress work so
    // an already-admitted revision with a malformed skills shape fails before touching cluster objects.
    const withRestSkill = this.preparedRepositoryIngress
      ? this.projectGatewayRevision(revision, repositoryConsumer?.role, true).admittedRevision
      : undefined;
    const kind = revisionProgram(revision);
    const embedded = kind === "gateway";
    const native = kind === "native-worker";
    const codex = kind === "codex-app-server";
    const sandboxDriver = this.sandboxDriverForRevision(revision);
    const providerOwnsHarnessEndpoint = sandboxDriver?.harnessEndpoint !== undefined;
    const stagedPluginIds = new Set(
      revision.credentialDeployment?.bindings.flatMap(({ consumer }) =>
        consumer.kind === "plugin" ? [consumer.pluginId] : [],
      ),
    );
    requireManagedCredentialRuntime(revision.plugins?.plugins, stagedPluginIds);
    requireNativeWorkerSandbox(kind, sandboxDriver);
    if (sandboxDriver !== undefined && embedded) {
      throw new ConfigurationFailure("SandboxDriver support is limited to dedicated Harnesses.");
    }
    const workspaceSetup = this.workspaceSetupForRevision(admittedRevision, context);
    await this.prepareRevisionStage("harness_auth", async () =>
      this.validateAdmittedHarnessAuth(
        "preparation",
        revision.harness,
        revision.harnessAuth,
        admittedRevision.configuration,
        revision.secretBindings,
        revision,
      ),
    );
    const channels = this.enabledChannels(admittedRevision);
    await this.prepareRevisionStage("gateway_routing", () =>
      this.verifyGatewayRoutingConfiguration(admittedRevision),
    );
    const { name: namespace, external } = await this.resolveNamespace(revision.namespaceId);
    await this.prepareRevisionStage("harness_workspace_claim", () =>
      this.verifyScratchVolume(revision, namespace),
    );
    const sourceNamespace =
      this.options.executionCluster === undefined
        ? namespace
        : await this.controlNamespace(revision.namespaceId);
    this.validateGatewayBindings(revision, context);
    const harnessAuth = this.harnessAuthForRevision(admittedRevision, context);
    const gatewayNamespace = await this.requireGatewayNamespace(revision, namespace);
    const tenantOwnership = { namespaceId: revision.namespaceId };
    const observed = await this.getNamespace(namespace);
    if (observed === undefined) {
      return result;
    }
    this.verifyNamespaceOwnership(observed, tenantOwnership, external);
    if (observed.status?.phase !== "Active") {
      return result;
    }
    if (revision.credentialDeployment && context?.existingHarnessOnly) {
      // The published Box must already be serving. Do not run ordinary
      // reconciliation, which can recreate inputs, pin a Pod or issue a release.
      const { sandbox, expected, retained, status } = await this.retainedBoxDeploymentStatus(
        revision,
        namespace,
        sourceNamespace,
      );
      if (status.state === "failed") {
        throw new CredentialDeploymentFailedError(status.code);
      }
      if (status.state !== "ready" || !(await sandbox.maintainStagedHarness(retained, expected))) {
        return result;
      }
      const owner = { namespaceId: revision.namespaceId, agentId: revision.agentId };
      const gatewayName = `gateway-${sha256Hex(revision.agentId, 12)}`;
      const gateway = await this.getOwned("Deployment", gatewayName, gatewayNamespace, owner);
      return {
        ...result,
        ready:
          gateway?.metadata.annotations?.[AGENT_REVISION_ID_ANNOTATION] === revision.id &&
          !gateway.metadata.deletionTimestamp &&
          (await this.gatewayReady(owner, gatewayName, gatewayNamespace, revision.id, gateway)) &&
          (await this.workspaceNodeEnrolled(revision, namespace)) &&
          (await this.workspaceNodeReady(revision, namespace)),
      };
    }
    await this.revokeUnavailablePublicGithubRead(revision, namespace);
    const policyNamespaces =
      gatewayNamespace === namespace ? [namespace] : [namespace, gatewayNamespace];
    for (const policyNamespace of policyNamespaces) {
      const policies = this.networkPolicies(tenantOwnership, policyNamespace).filter(
        (policy) => policyNamespace === namespace || policy.metadata.name === "allow-dns",
      );
      for (const policy of policies) {
        const existing = await this.getOwned(
          "NetworkPolicy",
          policy.metadata.name,
          policyNamespace,
          tenantOwnership,
        );
        if (existing === undefined) {
          return result;
        }
        if (policy.metadata.name === "allow-dns") {
          await this.reconcileDnsPorts(existing, policy, policyNamespace);
        }
      }
    }
    const agentName = `agent-${sha256Hex(revision.agentId, 12)}`;
    const gatewayName = `gateway-${sha256Hex(revision.agentId, 12)}`;
    const gatewayOwnership = { ...tenantOwnership, agentId: revision.agentId };
    const agentOwnership = {
      ...tenantOwnership,
      agentId: revision.agentId,
      servicePrincipalId: revision.servicePrincipalId,
    };
    const revisionName = `${agentName}-rev-${sha256Hex(revision.id, 12)}`;
    const revisionOwnership = { ...agentOwnership, revisionId: revision.id };
    const pluginOwnership = this.pluginRuntimeOwnership(revision);
    // A known pending reason is reported with the observation; otherwise a full
    // Namespace Pod quota (finding 1617), a Pod the scheduler cannot place (D224) or a
    // container image the kubelet cannot pull (finding 1762) explains the wait.
    // A Harness that a SandboxDriver provisions has no Harness Deployment.
    const workloadDeployments = this.runtimeStatusContainers(revision)
      .filter((role) => role === "gateway" || sandboxDriver?.provisionHarness === undefined)
      .map((role) =>
        role === "gateway"
          ? { name: gatewayName, namespace: gatewayNamespace, ownership: gatewayOwnership }
          : { name: revisionName, namespace, ownership: revisionOwnership },
      );
    const observedPendingReason = async (): Promise<ComputePendingReason | undefined> => {
      if (await this.safePodQuotaObservation(workloadDeployments)) {
        return "NAMESPACE_POD_QUOTA_EXCEEDED";
      }
      return await this.safePodPendingObservation(revision, namespace);
    };
    const incomplete = async (pendingReason?: ComputePendingReason): Promise<ComputeReadiness> => {
      const runtimeFailure = await this.safeRuntimeFailureObservation(
        revision,
        namespace,
        workspaceSetup !== undefined,
      );
      // A setup the kubelet is retrying names that wait; a held failure needs none.
      const reason =
        pendingReason ??
        (runtimeFailure === undefined
          ? await observedPendingReason()
          : runtimeFailure.code === "WORKSPACE_SETUP_FAILED"
            ? "WORKSPACE_SETUP_RETRYING"
            : undefined);
      return {
        ...result,
        ...(runtimeFailure === undefined ? {} : { runtimeFailure }),
        ...(reason === undefined ? {} : { pendingReason: reason }),
      };
    };
    const ready = async (
      expectedWarnings?: readonly PluginDeploymentWarning[],
      statusContainer: "agent" | "gateway" | undefined = pluginStatusContainer,
    ): Promise<ComputeReadiness> => {
      if (statusContainer === undefined) {
        await this.deliverWorkspaceSetup(revision, workspaceSetup, namespace, true);
        if (material?.kind === "ready" && !repositoryMaterialCurrent(material.spec)) {
          return incomplete();
        }
        return {
          ...result,
          ready: true,
          ...(expectedWarnings === undefined || expectedWarnings.length === 0
            ? {}
            : { warnings: expectedWarnings }),
        };
      }
      const status = await this.pluginRuntimeStatus(
        revision,
        namespace,
        statusContainer,
        expectedWarnings,
      );
      if (
        status !== undefined &&
        material?.kind === "ready" &&
        !(await this.repositoryMaterialReady(revision, namespace, material.spec))
      ) {
        return incomplete();
      }
      if (status !== undefined) {
        await this.deliverWorkspaceSetup(revision, workspaceSetup, namespace, true);
        if (material?.kind === "ready" && !repositoryMaterialCurrent(material.spec)) {
          return incomplete();
        }
      }
      return status === undefined
        ? result
        : {
            ...result,
            ready: true,
            ...(status.failures.length === 0 ? {} : { warnings: status.failures }),
          };
    };
    await this.prepareRevisionStage("workspace_setup", () =>
      this.deliverWorkspaceSetup(revision, workspaceSetup, namespace),
    );
    if (this.getGatewayBrowserEndpoint(admittedRevision) !== undefined) {
      await this.prepareRevisionStage("gateway_secret_environment", () =>
        this.browserDelegationCredential(admittedRevision, gatewayNamespace, true),
      );
    }
    const configuration = await this.prepareRevisionStage("gateway_configuration", async () =>
      this.gatewayConfiguration(
        admittedRevision,
        await this.workspaceNodeDeviceId(admittedRevision, namespace),
        namespace,
      ),
    );
    let existingGatewayRevisionId: string | undefined;
    const existingGateway = await this.prepareRevisionStage("gateway_configuration", () =>
      this.getOwned("Deployment", gatewayName, gatewayNamespace, gatewayOwnership),
    );
    if (existingGateway !== undefined) {
      const observed = observeGatewayPreparation(existingGateway, {
        requested: revision,
        configuration,
        allowScaledDownPredecessor: embedded && this.options.runtime !== undefined,
      });
      if (observed.kind === "pending") {
        return incomplete();
      }
      existingGatewayRevisionId = observed.revisionId;
      if (observed.kind === "current") {
        const delivered = await this.deliveredWorkspaceNodeBinding(
          configuration,
          gatewayNamespace,
          gatewayOwnership,
        );
        if (
          delivered?.revisionId === revision.id &&
          delivered.deviceId !== configuration.workspaceNodeId
        ) {
          throw new ConfigurationFailure(
            "The active revision's workspace node binding cannot change.",
          );
        }
      }
    }
    const material = await this.prepareRevisionStage("repository_material", async () =>
      materialInput === undefined
        ? undefined
        : (await this.repositoryMaterialStore(namespace)).prepare(revision, materialInput),
    );
    if (material?.kind === "missing") {
      return { ...result, repositoryCredentialMaterialMissing: material.missing };
    }
    const repositoryMaterial = material?.spec;
    const pluginRuntime = await withImportedPluginMaterial(
      this.pluginRuntimeSnapshot(
        admittedRevision,
        this.codexRepositoryBrokerNetworkPolicy(
          admittedRevision,
          repositoryConsumer,
          repositoryMaterial,
        ),
      ),
      context,
    );
    if (repositoryMaterial !== undefined) {
      await this.prepareRevisionStage("repository_material", () =>
        this.reconcileRepositoryIngress(
          { namespace: namespace.name, namespaceId: revision.namespaceId, revision },
          repositoryMaterial,
        ),
      );
    }
    const hasEnabledPluginSelections =
      pluginRuntime !== undefined &&
      Object.values(pluginRuntime.runtime.selections).some((selection) => selection.enabled);
    // Repair must take both the tracing settings and the approved modules
    // from the same immutable snapshot, even if the Installation has changed.
    const files = await this.prepareRevisionStage("gateway_config_map", async () => {
      const saved = await this.readManagedGatewaySnapshot(
        revision,
        gatewayNamespace,
        gatewayOwnership,
      );
      return this.gatewaySnapshotFiles(admittedRevision, saved);
    });
    const { baseDocument, nativeDocument, runtimeAuditEnabled, data } = this.gatewaySnapshot(
      admittedRevision,
      kind,
      pluginRuntime?.runtime,
      files,
      gatewayNamespace,
    );
    const document = data[CONFIGURATION_DOCUMENT];
    const earlierDocuments: string[] = [];
    // Re-preparing an immutable revision cannot grant new conversation access.
    // Reconstruct the exact prior plugin entry, including any submitted hooks.
    const previousDocument = (base: OpenClawConfigurationDocument) =>
      runtimeAuditEnabled ? gatewayAuditPluginDocument(base, "beforeConversationCapture") : base;
    if (runtimeAuditEnabled) {
      earlierDocuments.push(JSON.stringify(previousDocument(baseDocument)));
    }
    if (withRestSkill !== undefined) {
      const rendering = previousDocument(
        gatewayTraceDocument(
          gatewayConfigurationDocument(withRestSkill, kind, pluginRuntime?.runtime),
          this.traceSettings(files),
        ),
      );
      if (!isDeepStrictEqual(rendering, nativeDocument)) {
        earlierDocuments.push(JSON.stringify(rendering));
      }
    }
    const lanBindDocument = gatewayDocumentBeforeLanBind(nativeConfiguration, nativeDocument);
    if (lanBindDocument !== undefined) {
      earlierDocuments.push(lanBindDocument);
    }
    // Before the Dedicated Codex projection opted its catalog into nativeCodexRouting
    // (openclaw/openclaw#216474), Compute rendered custom-endpoint Codex revisions
    // without it. A revision retained across that upgrade keeps its immutable document,
    // in combination with each rendering difference registered above.
    if (
      pluginRuntime?.runtime.kind === "codex" &&
      pluginRuntime.runtime.modelEndpoint !== undefined
    ) {
      const beforeNativeCodexRouting = (rendered: string): string | undefined => {
        const parsed: unknown = JSON.parse(rendered);
        const codexProvider = asRecord(
          asRecord(asRecord(asRecord(parsed)?.models)?.providers)?.codex,
        );
        if (codexProvider?.nativeCodexRouting !== true) {
          return undefined;
        }
        delete codexProvider.nativeCodexRouting;
        return JSON.stringify(parsed);
      };
      for (const rendered of [document, ...earlierDocuments]) {
        const earlier = beforeNativeCodexRouting(rendered);
        if (earlier !== undefined) {
          earlierDocuments.push(earlier);
        }
      }
    }
    const pluginStatusContainer =
      sandboxDriver?.provisionHarness === undefined &&
      pluginRuntime !== undefined &&
      hasEnabledPluginSelections
        ? embedded
          ? "gateway"
          : "agent"
        : undefined;
    const snapshot = this.manifest(
      "v1",
      "ConfigMap",
      configuration.name,
      gatewayOwnership,
      gatewayNamespace,
    );
    await this.prepareRevisionStage("gateway_config_map", () =>
      this.reconcile(
        {
          ...snapshot,
          metadata: {
            ...snapshot.metadata,
            annotations: { ...snapshot.metadata.annotations, ...configuration.annotations },
          },
          immutable: true,
          data,
        },
        gatewayOwnership,
        gatewayNamespace,
        { validateConfigMapData: validateGatewaySnapshotSize },
        // No historical rendering predates prompt support on a revision with this field.
        revision.systemPrompt === undefined
          ? earlierDocuments.map((earlier) => this.gatewaySnapshotData(earlier, files))
          : [],
      ),
    );
    if (pluginRuntime !== undefined) {
      await this.prepareRevisionStage("plugin_runtime", async () => {
        await this.reconcilePluginRuntimeConfigMap(
          pluginRuntime,
          pluginOwnership,
          namespace,
          sandboxDriver?.provisionHarness ? "sandbox" : "agent",
        );
      });
    }
    const gatewayAccountName = embedded ? agentName : gatewayName;
    const gatewayAccountOwnership = embedded ? agentOwnership : gatewayOwnership;
    await this.prepareRevisionStage("gateway_service_account", () =>
      this.reconcile(
        {
          ...this.manifest(
            "v1",
            "ServiceAccount",
            gatewayAccountName,
            gatewayAccountOwnership,
            gatewayNamespace,
          ),
          automountServiceAccountToken: false,
        },
        gatewayAccountOwnership,
        gatewayNamespace,
      ),
    );
    // Preparation observes the serving Gateway of another revision and never
    // re-renders it; activation replaces it and re-applies these policies
    // strictly. Until then a Gateway from a pre-profile template keeps its
    // Gateway-side grants (model and repository egress when embedded; Harness
    // transport and plugin status when dedicated).
    // The Agent-scoped policies are shared by name across revisions, so while
    // another revision serves they select every revision of this Agent.
    const predecessorServes =
      existingGateway !== undefined && existingGatewayRevisionId !== revision.id;
    const preparation: AgentPolicyPreparation = {
      anyRevision: predecessorServes,
      ...(predecessorServes && existingGatewayRevisionId !== undefined
        ? { predecessorRevisionId: existingGatewayRevisionId }
        : {}),
      unprofiledGateway:
        predecessorServes &&
        asRecord(asRecord(asRecord(existingGateway.spec?.template)?.metadata)?.labels)?.[
          NETWORK_PROFILE_LABEL
        ] !== ORDINARY_NETWORK_PROFILE,
    };
    await this.prepareRevisionStage("gateway_network_policy", async () => {
      if (embedded) {
        for (const { resource: policy, namespace: target } of this.agentNetworkPolicies(
          revision,
          namespace,
          preparation,
        )) {
          await this.reconcile(policy, gatewayOwnership, target);
        }
      } else if (this.options.runtime !== undefined) {
        for (const { resource: policy, namespace: target } of this.pluginStatusNetworkPolicies(
          revision,
          namespace,
          preparation,
        )) {
          await this.reconcile(policy, gatewayOwnership, target);
        }
      }
    });
    const runtimeAuditCredentialId = await this.prepareRevisionStage("gateway_runtime_audit", () =>
      this.ensureGatewayRuntimeAudit(revision, gatewayNamespace),
    );
    if (
      embedded &&
      this.options.runtime !== undefined &&
      existingGateway !== undefined &&
      existingGateway.metadata.annotations?.[AGENT_REVISION_ID_ANNOTATION] !== revision.id &&
      (workspaceSetup === undefined || workspaceSetup.completed)
    ) {
      // The shared Recreate gateway validates auth in the replacement's startup.
      // An unready predecessor must not prevent repair through a new deployment.
      if (repositoryMaterial !== undefined && !repositoryMaterialCurrent(repositoryMaterial)) {
        return incomplete();
      }
      return { ...result, ready: true };
    }
    if (!embedded) {
      await this.prepareRevisionStage("harness_workspace_claim", () =>
        this.harnessForRevision(revision).workspace.ensure({ revision, namespace }),
      );
    }
    if (this.options.runtime !== undefined) {
      await this.prepareRevisionStage("gateway_private_state_claim", () =>
        this.reconcile(
          this.gatewayPrivateStateClaim(revision.agentId, gatewayOwnership, gatewayNamespace),
          gatewayOwnership,
          gatewayNamespace,
        ),
      );
    }
    const deliveredHarnessAuth = await this.prepareRevisionStage("harness_auth", () =>
      this.deliverHarnessAuth(
        admittedRevision,
        context,
        harnessAuth,
        namespace,
        // A provider-owned Harness gets the transport token's verifier only: Codex
        // authenticates its app-server with it, and both Codex and the dedicated
        // OpenClaw worker serve a held startup failure to the token holder.
        computeTransportVerifier(revision, sandboxDriver?.implementation) ? "verifier" : "secret",
      ),
    );
    const gatewaySecretEnvironment = await this.prepareRevisionStage(
      "gateway_secret_environment",
      () =>
        this.deliverGatewaySecrets(
          admittedRevision,
          gatewayNamespace,
          context?.gatewayStartupCredentials,
        ),
    );
    if (!embedded && pluginRuntime !== undefined) {
      await this.prepareRevisionStage("plugin_runtime", async () => {
        await this.reconcilePluginRuntimeConfigMap(
          pluginRuntime,
          pluginOwnership,
          gatewayNamespace,
          "gateway",
        );
      });
    }
    let launchPrepared = false;
    try {
      const gatewayEnvironment = embedded
        ? (await this.lifecycle.beforeWorkloadStart(revision)).environment
        : {};
      if (embedded) {
        launchPrepared = true;
      }
      // A first dedicated deploy of a Deployment-backed Codex Harness creates its
      // Gateway alongside the Harness. The Gateway reads Harness plugin status
      // through the agent Service, which selects this revision from the first
      // pass; its endpoints list only ready pods, so the Gateway waits (without
      // a deadline) until the Harness reports. A redeploy keeps the Service on
      // the serving revision until activation.
      const initialDedicatedCodexGateway =
        codex &&
        this.options.runtime !== undefined &&
        existingGateway === undefined &&
        sandboxDriver?.provisionHarness === undefined;
      const deferInitialDedicatedGatewayForPluginStatus =
        !embedded &&
        this.options.runtime !== undefined &&
        pluginStatusContainer === "agent" &&
        existingGateway === undefined &&
        workspaceSetup === undefined &&
        !initialDedicatedCodexGateway;
      const reconcileGatewayDeployment = async (
        environment: Record<string, string>,
        providerEndpoint?: SandboxHarnessEndpoint,
      ) => {
        await this.prepareRevisionStage("gateway_config_map", () =>
          this.reconcileHarnessTrust(revision, providerEndpoint, gatewayNamespace, namespace.name),
        );
        await this.prepareRevisionStage("gateway_channel_network_policy", () =>
          this.reconcileChannelNetworkPolicy(revision, channels, gatewayNamespace, context),
        );
        await this.prepareRevisionStage("gateway_workspace_node_binding", () =>
          this.deliverWorkspaceNodeBinding(
            revision,
            configuration,
            gatewayNamespace,
            gatewayOwnership,
          ),
        );
        await this.prepareRevisionStage("gateway_deployment", () =>
          this.writeGatewayDeployment(revision, context, {
            name: gatewayName,
            ownership: gatewayOwnership,
            namespace: gatewayNamespace,
            serviceAccountName: gatewayAccountName,
            environment,
            configuration,
            embedded,
            workloadServicePrincipalId: embedded ? revision.servicePrincipalId : undefined,
            harnessAuth: embedded ? deliveredHarnessAuth : undefined,
            enabledChannels: channels,
            secretEnvironment: gatewaySecretEnvironment,
            pluginRuntime,
            workspaceSetup,
            repositoryMaterial:
              repositoryConsumer?.role === "gateway" ? repositoryMaterial : undefined,
            providerEndpoint,
            runtimeAuditCredentialId,
          }),
        );
      };
      if (
        (existingGateway === undefined &&
          !deferInitialDedicatedGatewayForPluginStatus &&
          !initialDedicatedCodexGateway) ||
        this.options.runtime === undefined ||
        (existingGateway?.metadata.annotations?.[AGENT_REVISION_ID_ANNOTATION] === revision.id &&
          (!providerOwnsHarnessEndpoint || !codex))
      ) {
        await reconcileGatewayDeployment(gatewayEnvironment);
      }
      const existingGatewayService = await this.prepareRevisionStage("gateway_service", () =>
        this.getOwned("Service", gatewayName, gatewayNamespace, gatewayOwnership),
      );
      const inactiveEmbeddedGateway =
        embedded &&
        this.options.runtime !== undefined &&
        (existingGatewayService === undefined ||
          asRecord(existingGatewayService.spec?.selector)?.["app.kubernetes.io/name"] ===
            `${gatewayName}-inactive`);
      // A candidate may need the serving node route to prepare. Leave the
      // predecessor's Service, including its preview port, in place until cutover.
      const predecessor =
        existingGateway !== undefined &&
        existingGatewayRevisionId !== revision.id &&
        this.options.runtime !== undefined
          ? gatewayRevision(existingGateway)
          : undefined;
      if (predecessor === undefined || existingGatewayService === undefined) {
        await this.prepareRevisionStage("gateway_service", () =>
          this.reconcile(
            this.gatewayService(
              revision,
              gatewayOwnership,
              gatewayNamespace,
              inactiveEmbeddedGateway
                ? { "app.kubernetes.io/name": `${gatewayName}-inactive` }
                : this.gatewayServiceSelector(revision, gatewayName),
              predecessor,
            ),
            gatewayOwnership,
            gatewayNamespace,
            { gatewayService: existingGatewayService ?? null },
          ),
        );
      }
      // Only Dedicated preparation needs enrollment through a predecessor.
      // Keep the Embedded candidate off the serving revision's private route.
      if (!embedded || predecessor === undefined) {
        await this.prepareRevisionStage("gateway_route", () =>
          this.reconcileGatewayRoute(
            revision,
            gatewayOwnership,
            gatewayNamespace,
            revision.credentialDeployment === undefined,
          ),
        );
      }
      if (inactiveEmbeddedGateway) {
        const gateway = await this.getOwned(
          "Deployment",
          gatewayName,
          gatewayNamespace,
          gatewayOwnership,
        );
        const current =
          gateway?.metadata.annotations?.[AGENT_REVISION_ID_ANNOTATION] === revision.id;
        if (gateway !== undefined && !current && !this.deploymentReady(gateway, false)) {
          // The predecessor never served (for example, it failed model auth) and is
          // unready: repair it with this revision's template, as the dedicated path does.
          await reconcileGatewayDeployment(gatewayEnvironment);
          await this.deleteReplacedPredecessorArtifacts(revision, gateway, namespace);
          return incomplete();
        }
        if (gateway === undefined || !this.deploymentReady(gateway, current)) {
          return incomplete();
        }
      } else if (
        embedded &&
        !(await this.gatewayReady(gatewayOwnership, gatewayName, gatewayNamespace, revision.id))
      ) {
        return incomplete();
      }
      if (kind === "gateway") {
        if (repositoryMaterial !== undefined) {
          if (!(await this.repositoryMaterialReady(revision, namespace, repositoryMaterial))) {
            return incomplete();
          }
          await this.cleanupRepositoryMaterial(revision, namespace, repositoryMaterial);
        }
        return ready();
      }
      await this.reconcile(
        {
          ...this.manifest("v1", "ServiceAccount", agentName, agentOwnership, namespace),
          automountServiceAccountToken: false,
        },
        agentOwnership,
        namespace,
      );
      const existingService = await this.getOwned("Service", agentName, namespace, agentOwnership);
      if (initialDedicatedCodexGateway) {
        // No Gateway serves another revision yet, so the Service can select this
        // revision's Harness before it is ready.
        await this.reconcile(
          this.service(
            agentName,
            agentOwnership,
            namespace,
            this.agentServiceSelector(revision, revisionName),
          ),
          agentOwnership,
          namespace,
        );
      } else if (existingService === undefined) {
        await this.reconcile(
          this.service(agentName, agentOwnership, namespace, {
            "app.kubernetes.io/name": `${agentName}-inactive`,
          }),
          agentOwnership,
          namespace,
        );
      }
      if (this.options.runtime !== undefined) {
        for (const policy of await this.agentNetworkPoliciesWithPeers(
          revision,
          namespace,
          preparation,
        )) {
          await this.reconcile(policy.resource, gatewayOwnership, policy.namespace);
        }
        if (this.harnessNetworkProfile(revision) === ORDINARY_NETWORK_PROFILE) {
          await this.reconcile(
            this.agentAuthenticationNetworkPolicy(revision, namespace),
            agentOwnership,
            namespace,
          );
        }
        await this.reconcilePublicGithubReadNetworkPolicy(revision, namespace, pluginRuntime);
      }
      if (codex && !providerOwnsHarnessEndpoint) {
        await this.reconcileHarnessRoute(revision, namespace);
      }
      if (initialDedicatedCodexGateway) {
        // The Service, the Harness route and the Agent policies the Gateway's
        // peer read needs exist before the Gateway does.
        await reconcileGatewayDeployment(gatewayEnvironment);
      }
      const launch = await this.lifecycle.beforeWorkloadStart(revision);
      launchPrepared = true;
      const harnessRuntime = this.harnessForRevision(revision);
      const node = await this.prepareHarnessNode(revision, namespace, kind, harnessRuntime.kind);
      const program = this.dedicatedProgram(kind, admittedRevision, sandboxDriver);
      if (
        harnessRuntime.kind === "sandbox" &&
        this.nodeEnrollment !== undefined &&
        this.options.runtime !== undefined &&
        this.getGatewayEndpoint(revision) !== undefined &&
        node === undefined
      ) {
        // Provider-owned Harnesses receive node setup through their provisioning
        // request. Wait for initial setup or renewal before calling the provider.
        return incomplete();
      }
      if (node?.setupFile) {
        await this.prepareWorkspaceNode(revision, namespace, true);
      }
      if (harnessRuntime.kind === "sandbox") {
        const sandboxDriver = harnessRuntime.sandbox;
        const staged = revision.credentialDeployment;
        const proxy = staged === undefined ? undefined : this.credentialDeploymentProxyDriver!;
        const sandboxContext = await this.sandboxNamespaceContext(
          this.sandboxNamespaceForRevision(revision, namespace),
          namespace,
        );
        const description = this.harnessLaunch({
          name: revisionName,
          ownership: revisionOwnership,
          serviceAccountName: agentName,
          image: this.workloadImages(revision, "agent").runtime,
          environment: launch.environment,
          loggingLevel: configuration.loggingLevel,
          auth: deliveredHarnessAuth,
          pluginRuntime,
          workspaceSetup,
          repositoryMaterial: repositoryConsumer?.role === "agent" ? repositoryMaterial : undefined,
          program,
          owner: harnessRuntime.kind,
          node,
        });
        const requirements = this.sandboxRequirements(
          description,
          revision.agentId,
          this.scratchAdmission(revision).binding,
        );
        // Whether the node has ever enrolled, read before provisioning: a dedicated OpenClaw
        // worker's exposure serves only Compute's status read before its first enrollment,
        // and the provider withdraws it from a Sandbox adopted after that (finding 1657).
        const nodeEnrolled = await this.workspaceNodeEnrolled(revision, namespace);
        const harnessContext = {
          ...sandboxContext,
          revision,
          requirements,
          ...(context?.existingHarnessOnly ? { existingHarnessOnly: true as const } : {}),
          workspaceNodeEnrolled: nodeEnrolled,
        };
        const transientProviderFailure = (error: unknown, message: string): unknown =>
          error instanceof DependencyUnavailableError
            ? new TransientDependencyError("sandbox_gateway", "unavailable", message, {
                cause: error,
              })
            : error;
        // The node has enrolled: the worker is past its checks, and from now on agent-run
        // code may bind the worker's transport port, so the exposure Compute's read used
        // must go before the revision is ready (finding 1657). A withdrawal that fails
        // keeps the revision unready; the provider completes it on the next adoption.
        const withdrawProviderExposure = async (): Promise<void> => {
          if (codex || sandboxDriver.withdrawHarnessExposure === undefined) {
            return;
          }
          await this.prepareRevisionStage("sandbox_provision", async () => {
            try {
              await sandboxDriver.withdrawHarnessExposure!({
                ...harnessContext,
                workspaceNodeEnrolled: true,
              });
            } catch (error) {
              throw transientProviderFailure(
                error,
                "The Sandbox provider did not answer the Harness exposure withdrawal.",
              );
            }
          });
        };
        const deployment = {
          namespaceId: revision.namespaceId,
          agentId: revision.agentId,
          revisionId: revision.id,
        };
        const proxyContext: CredentialDeploymentContext = {
          namespace: sandboxContext.namespace,
          revision,
          signal: sandboxContext.signal,
        };
        let expected: CredentialDeploymentConfiguration | undefined;
        let mayHaveUnboundProxy = false;
        try {
          if (staged === undefined) {
            await context?.harnessStartupCredential?.authorize(this.operationSignal());
            await this.prepareRevisionStage("sandbox_provision", () =>
              harnessRuntime.prepare(harnessContext),
            );
          } else {
            const targetNamespace = await this.controlNamespace(revision.namespaceId);
            let sandboxId = await this.credentialDeploymentTarget(revision, targetNamespace);
            if (sandboxId === undefined) {
              if (context?.existingHarnessOnly || credentialActivationRequested) {
                throw new DependencyUnavailableError(
                  "A staged execution cannot be recreated during activation or maintenance.",
                );
              }
              mayHaveUnboundProxy = true;
              const stagedProxy = await this.prepareRevisionStage("sandbox_provision", () =>
                proxy!.deployProxy(proxyContext),
              );
              if (stagedProxy.proxyRouting !== undefined) {
                throw new DependencyUnavailableError(
                  "Staged proxy routing requires qualified mandatory-route enforcement.",
                );
              }
              const targetRef = await this.prepareRevisionStage("sandbox_provision", () =>
                sandboxDriver.provisionStagedHarness!(harnessContext),
              );
              mayHaveUnboundProxy = false;
              if (
                targetRef.namespaceId !== deployment.namespaceId ||
                targetRef.agentId !== deployment.agentId ||
                targetRef.revisionId !== deployment.revisionId ||
                !isNonEmptyString(targetRef.sandboxId)
              ) {
                throw new OwnershipFailure(
                  "The staged Sandbox returned another deployment target.",
                );
              }
              sandboxId = targetRef.sandboxId;
              await this.credentialDeploymentTarget(revision, targetNamespace, sandboxId);
            } else if (sandboxDriver.enrollStagedHarnessAudit !== undefined) {
              // Provisioning binds a new Sandbox for audit; a retained one is bound here, after
              // this pass registered the Gateway grant (audit on again, a replaced grant).
              const retained = sandboxId;
              await this.prepareRevisionStage("sandbox_provision", () =>
                sandboxDriver.enrollStagedHarnessAudit!(harnessContext, retained),
              );
            }
            expected = {
              targetRef: { ...deployment, sandboxId },
              configurationId: revision.configurationId,
            };
            if (nodeEnrolled) {
              await withdrawProviderExposure();
            }
          }
        } catch (error) {
          if (mayHaveUnboundProxy && expected === undefined) {
            await proxy!.removeDeployment(proxyContext, { unboundDeployment: deployment });
          }
          if (error instanceof SandboxPodQuotaExceededError) {
            // A full Pod quota refused the provider's temporary workspace preparation Pod. Wait
            // with the reason Compute gives its own refused Pods; the next pass prepares again.
            return incomplete("NAMESPACE_POD_QUOTA_EXCEEDED");
          }
          if (!(error instanceof SandboxWorkspaceSetupRefusedError)) {
            throw error;
          }
          // The provider's private setup refused the workspace, which every retry repeats:
          // the held failure the init container reports, so the deployment fails at once
          // (finding 1708).
          const runtimeFailure: RuntimeFailureEvidence = {
            component: "agent",
            check: "workspace-setup",
            code: "WORKSPACE_SETUP_REFUSED",
            checkedAt: new Date().toISOString(),
          };
          return { ...result, runtimeFailure };
        }
        if (staged !== undefined) {
          const configuration = expected!;
          const signal = sandboxContext.signal;
          let serving = nodeEnrolled && native && this.nodeEnrollment !== undefined;
          if (!serving && sandboxDriver.harnessStatus !== undefined) {
            try {
              const status = await sandboxDriver.harnessStatus({
                ...harnessContext,
                transportToken: await this.sandboxTransportTokenText(revision),
              });
              if (status.state === "failed") {
                const runtimeFailure = this.runtimeFailureEvidence(status.runtimeFailure);
                if (runtimeFailure === undefined) {
                  throw new DependencyUnavailableError(
                    "Runtime failure status returned invalid data.",
                  );
                }
                return { ...result, runtimeFailure };
              }
              serving = status.state === "serving";
            } catch (error) {
              if (!(error instanceof TransientDependencyError)) {
                throw error;
              }
            }
          }
          const configured = await context!.configureCredentialDeployment!(
            configuration,
            signal,
          ).catch((error: unknown) => {
            if (
              error instanceof ActivationPendingError &&
              error.code === "CREDENTIAL_ACTIVATION_PENDING"
            ) {
              return undefined;
            }
            throw error;
          });
          if (configured === undefined) {
            return incomplete("CREDENTIAL_ACTIVATION_PENDING");
          }
          const { credentialProjections } = configured;
          const projected = new Set(credentialProjections.map(({ bindingRef }) => bindingRef));
          if (
            projected.size !== credentialProjections.length ||
            staged.bindings.some(
              ({ bindingRef, consumer }) => consumer.kind === "model" && !projected.has(bindingRef),
            ) ||
            credentialProjections.some((projection) => {
              const binding = staged.bindings.find(
                ({ bindingRef }) => bindingRef === projection.bindingRef,
              );
              return (
                binding === undefined ||
                binding.projection.environment !== projection.environment ||
                (projection.placeholder.kind !== "runtime" &&
                  (projection.placeholder.kind !== "proxy" ||
                    !isNonEmptyString(projection.placeholder.value)))
              );
            })
          ) {
            throw new OwnershipFailure("The staged proxy returned invalid credential projections.");
          }
          const snapshot = revision.sandboxPolicy!;
          let network = await sandboxDriver.observeNetworkPolicy!(proxyContext, snapshot);
          if (
            !serving &&
            !network.matches &&
            network.state !== "failed" &&
            !isNativeStagedRepositoryRevision(revision)
          ) {
            if (sandboxDriver.applyNetworkPolicy === undefined) {
              throw new DependencyUnavailableError(
                "The staged Sandbox cannot apply its network policy.",
              );
            }
            await sandboxDriver.applyNetworkPolicy(proxyContext, {
              snapshot,
              expectedProviderVersion: network.resourceVersion,
              operationId: revision.id,
            });
            network = await sandboxDriver.observeNetworkPolicy!(proxyContext, snapshot);
          }
          const injection = await proxy!.getDeploymentStatus(proxyContext, configuration);
          if (injection.state === "failed") {
            throw new CredentialDeploymentFailedError(injection.code);
          }
          if (network.state === "failed") {
            throw new DependencyUnavailableError("The staged credential deployment failed.");
          }
          if (network.state !== "applied" || !network.matches || injection.state !== "ready") {
            return incomplete();
          }
          if (!serving && !credentialActivationRequested) {
            try {
              await sandboxDriver.prepareStagedHarness!(harnessContext, credentialProjections);
            } catch (error) {
              if (
                error instanceof ActivationPendingError &&
                error.code === "CREDENTIAL_ACTIVATION_PENDING"
              ) {
                return incomplete(error.code);
              }
              if (error instanceof SandboxWorkspaceSetupRefusedError) {
                return {
                  ...result,
                  runtimeFailure: {
                    component: "agent",
                    check: "workspace-setup",
                    code: "WORKSPACE_SETUP_REFUSED",
                    checkedAt: new Date().toISOString(),
                  },
                };
              }
              throw error;
            }
            return {
              ...result,
              preparedForCredentialActivation: true,
              pendingReason: "CREDENTIAL_ACTIVATION_PENDING",
            };
          }
        }
        if (this.options.runtime !== undefined) {
          // The Sandbox, and with it the supervisor's exact peer labels, exists only
          // now: admit that supervisor before waiting for its workspace node.
          await this.reconcileWorkspaceNodePolicy(
            revision,
            namespace,
            { ...preparation, requireHarnessPeer: true },
            gatewayOwnership,
          );
        }
        const providerEndpoint =
          native || sandboxDriver.harnessEndpoint === undefined
            ? undefined
            : await this.prepareRevisionStage("sandbox_provision", () =>
                sandboxDriver.harnessEndpoint!(harnessContext),
              );
        if (
          providerEndpoint !== undefined &&
          (existingGateway === undefined || existingGatewayRevisionId === revision.id)
        ) {
          await reconcileGatewayDeployment({}, providerEndpoint);
          if (
            !(await this.gatewayReady(gatewayOwnership, gatewayName, gatewayNamespace, revision.id))
          ) {
            // The setup observer uses this Gateway. Do not turn its expected
            // provider-endpoint rollout into a failed enrollment attempt.
            return incomplete();
          }
        }
        // The provider-owned Harness's own view of its startup, read through the
        // provider with the Agent transport token. `failed` carries a held startup
        // failure (a failed model probe), validated like a Compute-owned status port.
        // A provider that does not answer is no evidence about the Harness, and no reason
        // to spend the attempt budget: like a Kubernetes API that is converging, it is
        // rechecked until the deployment deadline (finding 1658). A Driver's own transient
        // class is not a DependencyUnavailableError and passes through; refusals and invalid
        // data keep their classes.
        const observeProviderHarness = async (): Promise<SandboxHarnessStatus> =>
          this.prepareRevisionStage("sandbox_provision", async () => {
            const transportToken = await this.prepareRevisionStage("harness_auth", () =>
              this.sandboxTransportTokenText(revision),
            );
            try {
              return await sandboxDriver.harnessStatus!({ ...harnessContext, transportToken });
            } catch (error) {
              throw transientProviderFailure(
                error,
                "The Sandbox provider did not answer the Harness status read.",
              );
            }
          });
        const heldProviderHarnessFailure = (
          harness: SandboxHarnessStatus,
        ): ComputeReadiness | undefined => {
          if (harness.state !== "failed") {
            return undefined;
          }
          const runtimeFailure = this.runtimeFailureEvidence(harness.runtimeFailure);
          // `failed` without evidence is as invalid as malformed evidence.
          if (runtimeFailure === undefined) {
            throw new DependencyUnavailableError("Runtime failure status returned invalid data.");
          }
          return { ...result, runtimeFailure };
        };
        if (!(await this.providerHarnessReady(revision, namespace, requirements.labels))) {
          if (sandboxDriver.implementation === "strands-box" && sandboxDriver.harnessStatus) {
            const failure = heldProviderHarnessFailure(await observeProviderHarness());
            if (failure) {
              return failure;
            }
          }
          return incomplete();
        }
        if (!(await this.workspaceNodeReady(revision, namespace))) {
          if (native && !nodeEnrolled) {
            // Only a connection attributes the Agent's device to this revision.
            // A disconnected setup receipt must keep startup diagnostics available.
            if (await this.workspaceNodeEnrolled(revision, namespace)) {
              await withdrawProviderExposure();
            } else if (sandboxDriver.harnessStatus !== undefined) {
              // A dedicated OpenClaw worker holding a failed model check never connects
              // its node, and nothing else reports the hold: read it through the
              // provider and fail the revision with its code instead of waiting for
              // the deadline (finding 1642). A worker that is still starting, or one
              // that has started its node, serves nothing there; once the node has
              // enrolled, the exposure the read used is withdrawn.
              const held = heldProviderHarnessFailure(await observeProviderHarness());
              if (held !== undefined) {
                return held;
              }
            }
          } else if (providerEndpoint !== undefined && sandboxDriver.harnessStatus !== undefined) {
            // A Codex Harness supervisor holding a failure found before Codex and its node
            // start (state migration, workspace setup) never connects its node either:
            // read the hold here too (finding 2686).
            const held = heldProviderHarnessFailure(await observeProviderHarness());
            if (held !== undefined) {
              return held;
            }
          }
          // The provider's Harness Pod and the Gateway are ready, so only the node's
          // connection is outstanding: say so, as the Compute-owned Harness path does
          // (D222). A Gateway still rolling out keeps the unnamed wait.
          return (await this.gatewayReady(
            gatewayOwnership,
            gatewayName,
            gatewayNamespace,
            revision.id,
          ))
            ? incomplete("WORKSPACE_NODE_PENDING")
            : incomplete();
        }
        if (!nodeEnrolled) {
          // The node enrolled this pass.
          await withdrawProviderExposure();
        }
        if (providerEndpoint !== undefined && sandboxDriver.harnessStatus !== undefined) {
          // A Ready provider Pod proves only its supervisor. Like the Kubernetes
          // readiness probe, require the Harness transport to answer, and fail on
          // the Harness's held startup failure (a failed model probe) instead of
          // activating a revision whose Codex never started.
          const harness = await observeProviderHarness();
          const held = heldProviderHarnessFailure(harness);
          if (held !== undefined) {
            return held;
          }
          if (harness.state !== "serving") {
            return incomplete();
          }
        }
        // Enrollment may have completed after this pass rendered the Gateway. Native workers
        // need its exact device binding and completed rollout before the revision can serve.
        if (
          native &&
          (configuration.nativeWorkerNodeId === undefined ||
            !(await this.gatewayReady(
              gatewayOwnership,
              gatewayName,
              gatewayNamespace,
              revision.id,
            )))
        ) {
          return incomplete();
        }
        return ready();
      }
      const agentDeployment = this.deployment({
        name: revisionName,
        ownership: revisionOwnership,
        namespace,
        images: this.workloadImages(revision, "agent"),
        serviceAccountName: agentName,
        environment: launch.environment,
        loggingLevel: configuration.loggingLevel,
        harnessAuth: deliveredHarnessAuth,
        pluginRuntime,
        workspaceSetup,
        repositoryMaterial: repositoryConsumer?.role === "agent" ? repositoryMaterial : undefined,
        program,
        node,
        scratch: this.scratchAdmission(revision).binding,
      });
      await context?.harnessStartupCredential?.authorize(this.operationSignal());
      const workloadState = await harnessRuntime.prepare({ revision, namespace }, agentDeployment);
      if (workloadState === "missing") {
        await this.lifecycle.beforeWorkloadStop(revision, { cleanup: true });
        return incomplete();
      }
      if (workloadState !== "ready") {
        return incomplete();
      }
      if (repositoryMaterial !== undefined) {
        if (!(await this.repositoryMaterialReady(revision, namespace, repositoryMaterial))) {
          return incomplete();
        }
        await this.cleanupRepositoryMaterial(revision, namespace, repositoryMaterial);
      }
      for (const { resource: policy, namespace: target } of this.pluginStatusNetworkPolicies(
        revision,
        namespace,
        preparation,
      )) {
        await this.reconcile(policy, gatewayOwnership, target);
      }
      const agentReadiness = await ready(
        undefined,
        pluginStatusContainer === "agent" ? "agent" : undefined,
      );
      if (!agentReadiness.ready) {
        return agentReadiness;
      }
      if (this.options.runtime === undefined) {
        return (await this.gatewayReady(gatewayOwnership, gatewayName, gatewayNamespace)) &&
          (repositoryMaterial === undefined || repositoryMaterialCurrent(repositoryMaterial))
          ? agentReadiness
          : incomplete();
      }
      if (existingGatewayRevisionId !== undefined && existingGatewayRevisionId !== revision.id) {
        // The serving predecessor is observed like the embedded one: only a
        // genuinely unready Gateway is repaired with the successor's template.
        if (
          !(await this.gatewayReady(gatewayOwnership, gatewayName, gatewayNamespace, revision.id))
        ) {
          await reconcileGatewayDeployment({});
          return incomplete();
        }
        if (!(await this.workspaceNodeReady(revision, namespace))) {
          return incomplete("WORKSPACE_NODE_PENDING");
        }
        return repositoryMaterial !== undefined &&
          !(await this.repositoryMaterialReady(revision, namespace, repositoryMaterial))
          ? incomplete()
          : agentReadiness;
      }
      const pluginWarnings = agentReadiness.warnings ?? [];
      await this.reconcile(
        this.service(
          agentName,
          agentOwnership,
          namespace,
          this.agentServiceSelector(
            revision,
            sandboxDriver?.provisionHarness === undefined
              ? revisionName
              : providerOwnsHarnessEndpoint || native
                ? `${agentName}-inactive`
                : undefined,
          ),
        ),
        agentOwnership,
        namespace,
      );
      if (deferInitialDedicatedGatewayForPluginStatus) {
        await reconcileGatewayDeployment({});
      }
      if (!(await this.gatewayReady(gatewayOwnership, gatewayName, gatewayNamespace))) {
        return incomplete();
      }
      // Enrolling the workspace node replaces the Harness and restarts its
      // Gateway. Wait for that Gateway before making enrollment RPCs.
      const workspaceNodeIsReady = await this.workspaceNodeReady(
        revision,
        namespace,
        this.workspaceNodePairingWaitMs,
      );
      if (
        workspaceNodeIsReady &&
        configuration.workspaceNodeBinding !== undefined &&
        configuration.workspaceNodeId === undefined
      ) {
        // The node paired during this pass. The Gateway here is this revision's
        // own, so hand it the node now, as the next pass would: its kubelet
        // refresh and hot-apply then overlap the rest of this pass and the
        // start of activation, which still waits for the Gateway's ack.
        const deviceId = await this.workspaceNodeDeviceId(admittedRevision, namespace);
        if (deviceId !== undefined) {
          await this.deliverWorkspaceNodeBinding(
            revision,
            this.gatewayConfiguration(admittedRevision, deviceId, namespace),
            gatewayNamespace,
            gatewayOwnership,
          );
        }
      }
      if (pluginStatusContainer === "gateway") {
        return ready(pluginWarnings, "gateway");
      }
      if (pluginRuntime?.runtime.kind === "codex" && hasEnabledPluginSelections) {
        const gatewayStatus = await this.pluginRuntimeStatus(
          revision,
          namespace,
          "gateway",
          pluginWarnings,
        );
        if (gatewayStatus === undefined) {
          return incomplete();
        }
      }
      if (!workspaceNodeIsReady) {
        // Both workloads are ready: only the node's connection is outstanding (D222).
        return incomplete("WORKSPACE_NODE_PENDING");
      }
      // Gateway plugin and node observations may outlive the material readiness observation.
      if (
        repositoryMaterial !== undefined &&
        !(await this.repositoryMaterialReady(revision, namespace, repositoryMaterial))
      ) {
        return incomplete();
      }
      if (native && configuration.nativeWorkerNodeId === undefined) {
        return incomplete();
      }
      return agentReadiness;
    } catch (error) {
      throw await failureAfterCleanup(
        error,
        "Agent workload preparation and cleanup failed.",
        launchPrepared
          ? [() => this.lifecycle.beforeWorkloadStop(revision, { cleanup: true })]
          : [],
      );
    }
  }

  describePrepareRevisionFailure(error: unknown): ComputePrepareRevisionFailureDiagnostic {
    return preparationFailureDiagnostic(error);
  }

  async activateRevision(revision: AgentRevision, context?: ComputeRevisionContext): Promise<void> {
    try {
      await this.activateRevisionWorkloads(revision, context);
    } catch (error) {
      throw mapPrimaryFailure(error, transientKubernetesFailure);
    }
  }

  private async activateCredentialDeployment(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
    dispatchStagedWrite: ComputeRevisionContext["dispatchStagedWrite"],
  ): Promise<void> {
    const target = await this.credentialDeploymentTarget(
      revision,
      await this.controlNamespace(revision.namespaceId),
    );
    if (target === undefined) {
      throw new DependencyUnavailableError(
        "The staged credential activation has no deployment target.",
      );
    }
    const sandboxContext = await this.sandboxNamespaceContext(
      this.sandboxNamespaceForRevision(revision, namespace),
      namespace,
    );
    const sandbox = this.sandboxDriverForRevision(revision)!;
    if (sandbox.implementation === "strands-box") {
      const status = await this.credentialDeploymentProxyDriver!.getDeploymentStatus(
        { namespace: sandboxContext.namespace, revision, signal: sandboxContext.signal },
        retainedBoxDeployment(revision, target),
      );
      if (status.state === "failed") {
        throw new CredentialDeploymentFailedError(status.code);
      }
      if (status.state !== "ready") {
        throw new ActivationPendingError(
          "CREDENTIAL_ACTIVATION_PENDING",
          "Awaiting the retained Box execution.",
        );
      }
    }
    await sandbox.activateStagedHarness!({
      ...sandboxContext,
      revision,
      dispatchStagedWrite,
    });
  }

  private async activateRevisionWorkloads(
    revision: AgentRevision,
    context?: ComputeRevisionContext,
  ): Promise<void> {
    this.validateHarnessStorage(revision);
    const execution = this.validateExecutionOrWithdrawPublicGithubRead(revision, context);
    if (
      revision.compute.id !== this.id ||
      revision.compute.implementation !== this.implementation ||
      typeof revision.servicePrincipalId !== "string" ||
      revision.servicePrincipalId.trim().length === 0
    ) {
      throw new ConfigurationFailure("AgentRevision Compute ownership is invalid.");
    }
    this.validateGatewayManagedMode(revision);
    const callbacks = await this.prepareChannelCallbacks(revision);
    if (revision.credentialDeployment && context?.existingHarnessOnly) {
      // Worker reauthorized the published revision. Never activate it again
      // from a maintenance pass, even if a release receipt has gone missing.
      if (!(await this.prepareRevisionWorkloads(revision, context)).ready) {
        throw new DependencyUnavailableError("The retained Box execution is unavailable.");
      }
      return;
    }
    if (execution === "withdraw-public-reader") {
      const { name: namespace, external } = await this.resolveNamespace(revision.namespaceId);
      const observed = await this.getNamespace(namespace);
      if (observed === undefined || observed.status?.phase !== "Active") {
        throw new DependencyUnavailableError("The AgentRevision Namespace is unavailable.");
      }
      this.verifyNamespaceOwnership(observed, { namespaceId: revision.namespaceId }, external);
      await this.revokeUnavailablePublicGithubRead(revision, namespace);
      // If the peer was restored while withdrawal was pending, revalidate before release.
      this.validateRevisionExecution(revision, context);
    }
    const materialInput = this.repositoryMaterialInput(revision, context);
    const repositoryConsumer =
      materialInput === undefined ? undefined : this.repositoryConsumer(revision);
    const { admittedRevision } = this.projectGatewayRevision(revision, repositoryConsumer?.role);
    if (this.preparedRepositoryIngress) {
      this.gatewayToolAndSkillConfiguration(revision, repositoryConsumer?.role, true);
    }
    if (this.options.runtime === undefined) {
      return;
    }
    this.verifyGatewayRoutingConfiguration(admittedRevision);
    const workspaceSetup = this.workspaceSetupForRevision(admittedRevision, context);
    const kind = this.validateAdmittedHarnessAuth(
      "preparation",
      revision.harness,
      revision.harnessAuth,
      admittedRevision.configuration,
      revision.secretBindings,
      revision,
    );
    const channels = this.enabledChannels(admittedRevision);
    const { name: namespace } = await this.resolveNamespace(revision.namespaceId);
    await this.verifyScratchVolume(revision, namespace);
    await this.revokeUnavailablePublicGithubRead(revision, namespace);
    await this.deliverWorkspaceSetup(revision, workspaceSetup, namespace);
    this.validateGatewayBindings(revision, context);
    const harnessAuth = this.harnessAuthForRevision(admittedRevision, context);
    const gatewayNamespace = await this.requireGatewayNamespace(revision, namespace);
    const agentName = `agent-${sha256Hex(revision.agentId, 12)}`;
    const gatewayName = `gateway-${sha256Hex(revision.agentId, 12)}`;
    const gatewayOwnership = { namespaceId: revision.namespaceId, agentId: revision.agentId };
    const ownership = {
      namespaceId: revision.namespaceId,
      agentId: revision.agentId,
      servicePrincipalId: revision.servicePrincipalId,
    };
    const sandboxDriver = this.sandboxDriverForRevision(revision);
    const providerOwnsHarnessEndpoint = sandboxDriver?.harnessEndpoint !== undefined;
    if (revision.credentialDeployment !== undefined) {
      await this.activateCredentialDeployment(revision, namespace, context?.dispatchStagedWrite);
      // Enrollment and the Gateway's node binding depend on the launched Harness. Reconcile
      // them after activation while keeping public Agent routes unpublished.
      const observation = await this.prepareRevisionWorkloads(revision, context, true);
      if (!observation.ready) {
        throw new ActivationPendingError(
          observation.pendingReason === "WORKSPACE_NODE_PENDING"
            ? "WORKSPACE_NODE_PENDING"
            : "CREDENTIAL_ACTIVATION_PENDING",
          "The staged credential revision is not ready after activation.",
        );
      }
    }
    if (kind === "gateway") {
      if (sandboxDriver !== undefined) {
        throw new ConfigurationFailure("SandboxDriver support is limited to dedicated Harnesses.");
      }
      const gateway = await this.getOwned("Deployment", gatewayName, namespace, gatewayOwnership);
      if (gateway === undefined) {
        throw new Error("The Agent gateway workload is unavailable.");
      }
      const annotations = gateway.metadata.annotations ?? {};
      const current = gatewayRevision(gateway);
      if (!mayReplaceGatewayRevision(current, revision)) {
        throw new ConfigurationFailure("Refusing stale AgentRevision gateway activation.");
      }
      const repositoryMaterial = await this.prepareRepositoryMaterialForActivation(
        revision,
        namespace,
        materialInput,
      );
      const snapshot = this.pluginRuntimeSnapshot(
        admittedRevision,
        this.codexRepositoryBrokerNetworkPolicy(
          admittedRevision,
          repositoryConsumer,
          repositoryMaterial,
        ),
      );
      const runtimeAuditCredentialId = await this.ensureGatewayRuntimeAudit(revision, namespace);
      const templateAnnotations = asRecord(asRecord(gateway.spec?.template)?.metadata)?.annotations;
      const currentAuditCredentialId =
        asRecord(templateAnnotations)?.[RUNTIME_AUDIT_CREDENTIAL_ANNOTATION];
      if (
        current.id !== revision.id ||
        annotations[REPOSITORY_MATERIAL_GENERATION] !== repositoryMaterial?.generation ||
        (runtimeAuditCredentialId !== undefined &&
          currentAuditCredentialId !== runtimeAuditCredentialId)
      ) {
        const pluginRuntime = await withImportedPluginMaterial(snapshot, context);
        const configuration = this.gatewayConfiguration(admittedRevision);
        const deliveredHarnessAuth = await this.deliverHarnessAuth(
          admittedRevision,
          context,
          harnessAuth,
          namespace,
        );
        const gatewaySecretEnvironment = await this.deliverGatewaySecrets(
          admittedRevision,
          gatewayNamespace,
          context?.gatewayStartupCredentials,
        );
        await this.reconcileHarnessRoute(revision, namespace);
        const launch = await this.lifecycle.beforeWorkloadStart(revision);
        try {
          await this.reconcile(
            this.gatewayPrivateStateClaim(revision.agentId, gatewayOwnership, namespace),
            gatewayOwnership,
            namespace,
          );
          await this.reconcileChannelNetworkPolicy(revision, channels, namespace, context);
          await this.writeGatewayDeployment(revision, context, {
            name: gatewayName,
            ownership: gatewayOwnership,
            namespace,
            serviceAccountName: agentName,
            environment: launch.environment,
            configuration,
            embedded: true,
            workloadServicePrincipalId: revision.servicePrincipalId,
            harnessAuth: deliveredHarnessAuth,
            enabledChannels: channels,
            secretEnvironment: gatewaySecretEnvironment,
            pluginRuntime,
            workspaceSetup,
            repositoryMaterial,
            runtimeAuditCredentialId,
          });
        } catch (error) {
          throw await failureAfterCleanup(
            error,
            "Agent workload activation and lifecycle cleanup failed.",
            [() => this.lifecycle.beforeWorkloadStop(revision, { cleanup: true })],
          );
        }
        // The Recreate Gateway no longer runs the older revision it served, and the
        // active pointer already names this one. Its copies go now: if this
        // activation never becomes ready, retirement would not run before stop.
        await this.deleteReplacedPredecessorArtifacts(revision, gateway, namespace);
      }
      const policies = await this.agentNetworkPoliciesWithPeers(revision, namespace);
      for (const { resource: policy, namespace: target } of policies) {
        await this.reconcile(policy, gatewayOwnership, target);
      }
      await this.deleteUnwrittenAgentPolicies(revision, namespace, policies);
      await this.reconcile(
        this.gatewayService(revision, gatewayOwnership, namespace, {
          "app.kubernetes.io/name": gatewayName,
        }),
        gatewayOwnership,
        namespace,
      );
      await this.reconcileGatewayRoute(revision, gatewayOwnership, namespace);
      if (!(await this.gatewayReady(gatewayOwnership, gatewayName, namespace))) {
        throw new Error("The exact AgentRevision gateway is not ready.");
      }
      if (repositoryMaterial !== undefined) {
        if (!(await this.repositoryMaterialReady(revision, namespace, repositoryMaterial))) {
          throw new DependencyUnavailableError(
            "The exact repository credential runtime generation is not ready.",
          );
        }
        await this.cleanupRepositoryMaterial(revision, namespace, repositoryMaterial);
        if (!repositoryMaterialCurrent(repositoryMaterial)) {
          throw new DependencyUnavailableError(
            "The exact repository credential runtime generation is not ready.",
          );
        }
      }
      return;
    }
    const repositoryMaterial = await this.prepareRepositoryMaterialForActivation(
      revision,
      namespace,
      materialInput,
    );
    const pluginRuntime = await withImportedPluginMaterial(
      this.pluginRuntimeSnapshot(
        admittedRevision,
        this.codexRepositoryBrokerNetworkPolicy(
          admittedRevision,
          repositoryConsumer,
          repositoryMaterial,
        ),
      ),
      context,
    );
    if (repositoryMaterial !== undefined) {
      await this.reconcileRepositoryIngress(
        { namespace: namespace.name, namespaceId: revision.namespaceId, revision },
        repositoryMaterial,
      );
    }
    const revisionName = `${agentName}-rev-${sha256Hex(revision.id, 12)}`;
    const configuration = this.gatewayConfiguration(
      admittedRevision,
      await this.workspaceNodeDeviceId(admittedRevision, namespace),
      namespace,
    );
    if (
      this.nodeEnrollment !== undefined &&
      this.getGatewayEndpoint(revision) !== undefined &&
      configuration.workspaceNodeId === undefined
    ) {
      throw new Error("The exact AgentRevision workspace node is not enrolled.");
    }
    const activatedHarnessAuth = computeTransportVerifier(revision, sandboxDriver?.implementation)
      ? {
          ...harnessAuth,
          environment: [
            ...harnessAuth.environment,
            await this.sandboxTransportVerifier(admittedRevision),
          ],
        }
      : harnessAuth;
    const program = this.dedicatedProgram(kind, admittedRevision, sandboxDriver);
    let providerEndpoint: SandboxHarnessEndpoint | undefined;
    const harnessRuntime = this.harnessForRevision(revision);
    if (harnessRuntime.kind === "kubernetes") {
      await context?.harnessStartupCredential?.authorize(this.operationSignal());
      await harnessRuntime.activate({ revision, namespace }, async (deployment) => {
        if (
          repositoryMaterial === undefined ||
          deployment.metadata.annotations?.[REPOSITORY_MATERIAL_GENERATION] ===
            repositoryMaterial.generation
        ) {
          return false;
        }
        const launch = await this.lifecycle.beforeWorkloadStart(revision);
        try {
          const node = await this.prepareHarnessNode(
            revision,
            namespace,
            program.kind,
            harnessRuntime.kind,
          );
          const replacement = this.deployment({
            name: revisionName,
            ownership: { ...ownership, revisionId: revision.id },
            namespace,
            images: this.workloadImages(revision, "agent"),
            serviceAccountName: agentName,
            environment: launch.environment,
            loggingLevel: configuration.loggingLevel,
            harnessAuth: activatedHarnessAuth,
            pluginRuntime,
            workspaceSetup,
            repositoryMaterial: sandboxDriver === undefined ? repositoryMaterial : undefined,
            program,
            node,
            scratch: this.scratchAdmission(revision).binding,
          });
          if (node?.setupFile) {
            await this.prepareWorkspaceNode(revision, namespace, true);
          }
          await context?.harnessStartupCredential?.authorize(this.operationSignal());
          await this.reconcile(replacement, { ...ownership, revisionId: revision.id }, namespace);
        } catch (error) {
          throw await failureAfterCleanup(
            error,
            "Agent workload activation and lifecycle cleanup failed.",
            [() => this.lifecycle.beforeWorkloadStop(revision, { cleanup: true })],
          );
        }
        return true;
      });
      if (repositoryMaterial !== undefined) {
        if (!(await this.repositoryMaterialReady(revision, namespace, repositoryMaterial))) {
          throw new DependencyUnavailableError(
            "The exact repository credential runtime generation is not ready.",
          );
        }
        await this.cleanupRepositoryMaterial(revision, namespace, repositoryMaterial);
      }
    } else {
      const sandboxDriver = harnessRuntime.sandbox;
      const requirements = this.sandboxRequirements(
        this.harnessLaunch({
          name: revisionName,
          ownership: { ...ownership, revisionId: revision.id },
          serviceAccountName: agentName,
          image: this.workloadImages(revision, "agent").runtime,
          environment: {},
          loggingLevel: configuration.loggingLevel,
          auth: activatedHarnessAuth,
          pluginRuntime,
          workspaceSetup,
          repositoryMaterial,
          program,
          owner: harnessRuntime.kind,
        }),
        revision.agentId,
        this.scratchAdmission(revision).binding,
      );
      if (!(await this.providerHarnessReady(revision, namespace, requirements.labels))) {
        throw new Error("The exact AgentRevision workload is not ready.");
      }
      if (kind === "codex-app-server" && sandboxDriver.harnessEndpoint !== undefined) {
        const sandboxContext = await this.sandboxNamespaceContext(
          this.sandboxNamespaceForRevision(revision, namespace),
          namespace,
        );
        providerEndpoint = await sandboxDriver.harnessEndpoint({
          ...sandboxContext,
          revision,
          requirements,
        });
        // Preparation saw the Harness serving; activate only while it still is.
        if (
          sandboxDriver.harnessStatus !== undefined &&
          (
            await sandboxDriver.harnessStatus({
              ...sandboxContext,
              revision,
              requirements,
              transportToken: await this.sandboxTransportTokenText(revision),
            })
          ).state !== "serving"
        ) {
          throw new Error("The exact AgentRevision workload is not ready.");
        }
      }
    }
    const policies = await this.agentNetworkPoliciesWithPeers(revision, namespace, {
      requireHarnessPeer: true,
    });
    const gatewaySecretEnvironment = await this.deliverGatewaySecrets(
      admittedRevision,
      gatewayNamespace,
      context?.gatewayStartupCredentials,
    );
    await this.reconcileChannelNetworkPolicy(revision, channels, gatewayNamespace, context);
    await this.harnessForRevision(revision).workspace.ensure({ revision, namespace });
    await this.reconcile(
      this.gatewayPrivateStateClaim(revision.agentId, gatewayOwnership, gatewayNamespace),
      gatewayOwnership,
      gatewayNamespace,
    );
    // Written before the Deployment so a replacement Gateway starts with its node,
    // and a running one of this revision applies it without a restart.
    await this.deliverWorkspaceNodeBinding(
      revision,
      configuration,
      gatewayNamespace,
      gatewayOwnership,
    );
    await this.reconcileHarnessTrust(revision, providerEndpoint, gatewayNamespace, namespace.name);
    const runtimeAuditCredentialId = await this.ensureGatewayRuntimeAudit(
      revision,
      gatewayNamespace,
    );
    await this.writeGatewayDeployment(revision, context, {
      name: gatewayName,
      ownership: gatewayOwnership,
      namespace: gatewayNamespace,
      serviceAccountName: gatewayName,
      environment: {},
      configuration,
      enabledChannels: channels,
      secretEnvironment: gatewaySecretEnvironment,
      pluginRuntime,
      workspaceSetup,
      providerEndpoint,
      runtimeAuditCredentialId,
    });
    await this.reconcile(
      this.gatewayService(
        revision,
        gatewayOwnership,
        gatewayNamespace,
        this.gatewayServiceSelector(revision, gatewayName),
      ),
      gatewayOwnership,
      gatewayNamespace,
    );
    if (revision.credentialDeployment === undefined) {
      await this.reconcileGatewayRoute(revision, gatewayOwnership, gatewayNamespace);
    }
    await this.reconcile(
      this.service(
        agentName,
        ownership,
        namespace,
        this.agentServiceSelector(
          revision,
          sandboxDriver?.provisionHarness === undefined
            ? revisionName
            : providerOwnsHarnessEndpoint || kind === "native-worker"
              ? `${agentName}-inactive`
              : undefined,
        ),
      ),
      ownership,
      namespace,
    );
    if (kind === "codex-app-server" && !providerOwnsHarnessEndpoint) {
      await this.reconcileHarnessRoute(revision, namespace);
    }
    for (const { resource: policy, namespace: target } of policies) {
      await this.reconcile(policy, gatewayOwnership, target);
    }
    await this.reconcilePublicGithubReadNetworkPolicy(revision, namespace, pluginRuntime);
    await this.deleteUnwrittenAgentPolicies(revision, namespace, policies);
    if (!(await this.gatewayReady(gatewayOwnership, gatewayName, gatewayNamespace))) {
      throw new Error("The exact AgentRevision gateway is not ready.");
    }
    if (!(await this.workspaceNodeBindingApplied(revision, namespace, configuration))) {
      throw new ActivationPendingError(
        "WORKSPACE_NODE_BINDING_PENDING",
        "The exact AgentRevision gateway has not applied its workspace node.",
      );
    }
    if (!(await this.workspaceNodeReady(revision, namespace))) {
      throw new ActivationPendingError(
        "WORKSPACE_NODE_PENDING",
        "The exact AgentRevision Harness node is not ready.",
      );
    }
    if (repositoryMaterial !== undefined && !repositoryMaterialCurrent(repositoryMaterial)) {
      throw new DependencyUnavailableError(
        "The exact repository credential runtime generation is not ready.",
      );
    }
    if (revision.credentialDeployment !== undefined) {
      await this.reconcileGatewayRoute(revision, gatewayOwnership, gatewayNamespace);
    }
    if (channels?.binding && this.channelEgress) {
      await this.channelEgress.retire(revision, channels.binding.id);
    }
    // Publish public traffic only after activation verifies the serving workload and node.
    await this.publishPublicGatewayRoutes(revision, gatewayOwnership, gatewayNamespace, callbacks);
  }

  async deactivateRevision(revision: AgentRevision): Promise<void> {
    try {
      await this.deactivateRevisionWorkloads(revision);
    } catch (error) {
      throw transientKubernetesFailure(error);
    }
  }

  private async deactivateRevisionWorkloads(revision: AgentRevision): Promise<void> {
    if (this.options.runtime === undefined) {
      return;
    }
    const { name: namespace } = await this.resolveNamespace(revision.namespaceId);
    if (revision.harness.mode === "embedded") {
      if (
        this.sandboxDriverForRevision(revision, { allowConfigurationDrift: true }) !== undefined
      ) {
        throw new ConfigurationFailure("SandboxDriver support is limited to dedicated Harnesses.");
      }
      const gatewayName = `gateway-${sha256Hex(revision.agentId, 12)}`;
      const ownership = { namespaceId: revision.namespaceId, agentId: revision.agentId };
      const service = await this.getOwned("Service", gatewayName, namespace, ownership);
      if (service === undefined) {
        return;
      }
      const gateway = await this.getOwned("Deployment", gatewayName, namespace, ownership);
      if (gateway === undefined) {
        return;
      }
      if (gateway.metadata.annotations?.[AGENT_REVISION_ID_ANNOTATION] !== revision.id) {
        return;
      }
      if (asRecord(service.spec?.selector)?.["app.kubernetes.io/name"] !== gatewayName) {
        return;
      }
      await this.reconcile(
        this.gatewayService(revision, ownership, namespace, {
          "app.kubernetes.io/name": `${gatewayName}-inactive`,
        }),
        ownership,
        namespace,
        { gatewayService: service },
      );
      return;
    }
    const agentName = `agent-${sha256Hex(revision.agentId, 12)}`;
    const ownership = {
      namespaceId: revision.namespaceId,
      agentId: revision.agentId,
      servicePrincipalId: revision.servicePrincipalId,
    };
    await this.reconcile(
      this.service(agentName, ownership, namespace, {
        "app.kubernetes.io/name": `${agentName}-inactive`,
      }),
      ownership,
      namespace,
      {
        serviceSelector: {
          "openclaw.dev/agent": revision.agentId,
          "openclaw.dev/revision": revision.id,
          "openclaw.dev/workload-role": "agent",
        },
      },
    );
  }

  private async deleteRevisionAgentDeployment(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
    {
      waitForRemoval = false,
      owner = "current-sandbox",
    }: {
      readonly waitForRemoval?: boolean;
      readonly owner?: "current-sandbox" | "admitted-public-reader";
    } = {},
  ): Promise<void> {
    if (owner === "current-sandbox") {
      const sandboxDriver = this.sandboxDriverForRevision(revision, {
        allowConfigurationDrift: true,
      });
      if (sandboxDriver?.provisionHarness !== undefined) {
        return;
      }
    }
    const name = `agent-${sha256Hex(revision.agentId, 12)}-rev-${sha256Hex(revision.id, 12)}`;
    const deployment = await this.getOwned("Deployment", name, namespace, {
      namespaceId: revision.namespaceId,
      agentId: revision.agentId,
      servicePrincipalId: revision.servicePrincipalId,
      revisionId: revision.id,
    });
    if (deployment === undefined) {
      return;
    }
    if (owner === "admitted-public-reader") {
      const labels = asRecord(asRecord(asRecord(deployment.spec?.template)?.metadata)?.labels);
      const expected = {
        [NETWORK_PROFILE_LABEL]: ORDINARY_NETWORK_PROFILE,
        "openclaw.dev/namespace": revision.namespaceId,
        "openclaw.dev/agent": revision.agentId,
        "openclaw.dev/revision": revision.id,
        "openclaw.dev/workload-role": "agent",
      };
      if (
        !this.hasPublicGithubReadAdmission(revision) ||
        revision.harness.id !== "codex" ||
        revision.harness.mode !== "dedicated" ||
        Object.entries(expected).some(([key, value]) => labels?.[key] !== value)
      ) {
        throw new OwnershipFailure("Refusing an ambiguous reader workload profile.");
      }
    }
    const uid = deployment.metadata.uid;
    if (!isNonEmptyString(uid)) {
      throw new OwnershipFailure("Refusing to delete an AgentRevision workload without a UID.");
    }
    const clients = await this.clients(namespace.plane);
    this.appliedManifests.delete({
      plane: namespace.plane,
      kind: "Deployment",
      namespace: namespace.name,
      name,
    });
    await this.request(
      () =>
        clients.apps.deleteNamespacedDeployment({
          name,
          namespace: namespace.name,
          body: {
            preconditions: { uid },
            ...(waitForRemoval || owner === "admitted-public-reader"
              ? { propagationPolicy: "Foreground" as const }
              : {}),
          },
        }),
      { mutating: true },
    );
    if (waitForRemoval) {
      const signal = this.operationSignal();
      const deadline = Date.now() + WORKLOAD_TERMINATION_TIMEOUT_MS;
      for (;;) {
        signal.throwIfAborted();
        const remaining = await this.getOwned("Deployment", name, namespace, {
          namespaceId: revision.namespaceId,
          agentId: revision.agentId,
          servicePrincipalId: revision.servicePrincipalId,
          revisionId: revision.id,
        });
        if (remaining === undefined) {
          break;
        }
        if (remaining.metadata.uid !== uid) {
          throw new OwnershipFailure("The AgentRevision workload changed during withdrawal.");
        }
        if (Date.now() >= deadline) {
          throw new DependencyUnavailableError(
            "The AgentRevision workload did not terminate before the deadline.",
          );
        }
        await new Promise<void>((resolve) => setTimeout(resolve, WORKLOAD_TERMINATION_POLL_MS));
      }
    }
  }

  /**
   * Withdraws the exact revision's admitted bindings for one Source through the paired Proxy.
   * The Proxy confirms removal against the Sandbox that Compute originally prepared.
   */
  async withdrawCredentialSource(
    revision: Readonly<AgentRevision>,
    source: Readonly<CredentialSource>,
    signal: AbortSignal,
  ): Promise<CredentialAttachmentStatus> {
    try {
      return await this.withdrawSandboxCredentialSource(revision, source, signal);
    } catch (error) {
      if (error instanceof ConfigurationFailure || error instanceof ConfigurationHarnessError) {
        throw new CredentialWithdrawalRefusedError(
          "CREDENTIAL_WITHDRAWAL_MISCONFIGURED",
          error.message,
        );
      }
      if (error instanceof OwnershipFailure) {
        throw new CredentialWithdrawalRefusedError(
          "CREDENTIAL_WITHDRAWAL_OWNERSHIP_CONFLICT",
          error.message,
        );
      }
      throw error;
    }
  }

  private async withdrawSandboxCredentialSource(
    revision: Readonly<AgentRevision>,
    source: Readonly<CredentialSource>,
    signal: AbortSignal,
  ): Promise<CredentialAttachmentStatus> {
    if (
      revision.compute.id !== this.id ||
      revision.compute.implementation !== this.implementation
    ) {
      throw new Error(
        "Refusing to withdraw from an AgentRevision pinned to another Compute Driver.",
      );
    }
    const snapshot = revisionCredentialSourceSnapshot(revision, source.id);
    if (!credentialSourceMatchesSnapshot(source, snapshot)) {
      throw new OwnershipFailure("The staged Source does not match its admitted owner.");
    }
    return this.withdrawStagedCredentialSource(revision, source, signal);
  }

  private async withdrawStagedCredentialSource(
    revision: Readonly<AgentRevision>,
    source: Readonly<CredentialSource>,
    signal: AbortSignal,
  ): Promise<CredentialAttachmentStatus> {
    const deployment = revision.credentialDeployment;
    const bindingRefs = deployment?.bindings
      .filter(
        ({ sourceRef }) =>
          sourceRef.kind === "credential_source" &&
          sourceRef.namespaceId === source.namespaceId &&
          sourceRef.id === source.id,
      )
      .map(({ bindingRef }) => bindingRef);
    const proxy = this.credentialDeploymentProxyDriver;
    if (
      !deployment ||
      !bindingRefs?.length ||
      source.namespaceId !== revision.namespaceId ||
      proxy?.id !== deployment.proxyDriverId ||
      proxy.implementation !== deployment.driver.implementation ||
      !this.matchesStagedDriverRegistration(deployment.driver, { allowConfigurationDrift: true })
    ) {
      throw new OwnershipFailure("The staged credential binding or Proxy is unavailable.");
    }
    const { name: namespace, external } = await this.resolveNamespace(revision.namespaceId);
    const existing = await this.getNamespace(namespace);
    if (existing !== undefined) {
      this.verifyNamespaceOwnership(existing, { namespaceId: revision.namespaceId }, external);
    }
    const targetNamespace = await this.controlNamespace(revision.namespaceId);
    const sandboxId = await this.credentialDeploymentTarget(revision, targetNamespace);
    if (sandboxId === undefined) {
      if (proxy.implementation === "strands-box") {
        throw new CredentialWithdrawalRefusedError(
          "CREDENTIAL_WITHDRAWAL_REQUIRES_RUNTIME_RETIREMENT",
          "A missing Box target cannot prove withdrawal from its execution.",
        );
      }
      throw new DependencyUnavailableError(
        "The staged Sandbox target is unavailable for withdrawal.",
      );
    }
    await proxy.removeDeployment(
      {
        namespace: this.sandboxNamespaceForRevision(revision, namespace),
        revision,
        signal,
      },
      {
        targetRef: {
          namespaceId: revision.namespaceId,
          agentId: revision.agentId,
          revisionId: revision.id,
          sandboxId,
        },
        bindingRefs,
      },
    );
    return { sourceId: source.id, state: "revoked" };
  }

  /**
   * Withdraws a dedicated OpenClaw worker's provider exposure outside a preparation pass. An
   * active revision gets no pass without a maintenance interval, which this Driver declares
   * none of, so one deployed by a controller that kept the exposure for the Sandbox's lifetime
   * would keep it until redeploy (finding 1669); a revision that failed for good keeps its
   * Sandbox for diagnosis and, until now, the exposure with it (finding 1672). Nothing of
   * Compute's reads through it in either state. Effect-free for revisions without one.
   */
  async withdrawHarnessExposure(
    revision: Readonly<AgentRevision>,
    signal: AbortSignal,
  ): Promise<void> {
    if (
      revision.compute.id !== this.id ||
      revision.compute.implementation !== this.implementation
    ) {
      throw new Error(
        "Refusing to withdraw a Harness exposure from an AgentRevision pinned to another Compute Driver.",
      );
    }
    if (revision.harness.mode !== "dedicated" || revision.harness.id !== "openclaw") {
      return;
    }
    const sandboxDriver = this.sandboxDriverForRevision(revision, {
      allowConfigurationDrift: true,
    });
    if (sandboxDriver?.withdrawHarnessExposure === undefined) {
      return;
    }
    const { name: namespace, external } = await this.resolveNamespace(revision.namespaceId);
    const existingNamespace = await this.getNamespace(namespace);
    // The Namespace's teardown releases the provider's Workspace with every Sandbox in it, but
    // a Namespace missing before that proves nothing about the exposure (finding 1693): only
    // its ownership check needs the object; the provider withdraws and confirms either way, in
    // the derived default placement (an adopted Namespace of another name then fails closed).
    if (existingNamespace !== undefined) {
      this.verifyNamespaceOwnership(
        existingNamespace,
        { namespaceId: revision.namespaceId },
        external,
      );
    }
    const context = await this.sandboxNamespaceContext(
      this.sandboxNamespaceForRevision(revision, namespace),
      namespace,
    );
    await sandboxDriver.withdrawHarnessExposure({
      ...context,
      signal: AbortSignal.any([context.signal, signal]),
      revision,
      workspaceNodeEnrolled: true,
    });
  }

  async stopRevision(revision: AgentRevision): Promise<void> {
    this.validateHarnessStorage(revision);
    this.lifecycleStarted = true;
    if (
      revision.compute.id !== this.id ||
      revision.compute.implementation !== this.implementation
    ) {
      throw new Error("Refusing to stop an AgentRevision pinned to another Compute Driver.");
    }
    required(revision.agentId, "Agent ID");
    required(revision.id, "AgentRevision ID");
    required(revision.servicePrincipalId, "Agent ServicePrincipal ID");
    if (enabledChannelEntries(revision.configuration).length > 0) {
      if (!this.channelEgress) {
        throw new ConfigurationFailure(
          "Restore the managed channel egress configuration before retiring channel bindings.",
        );
      }
    }
    const { name: namespace, external } = await this.resolveNamespace(revision.namespaceId);
    const gatewayNamespace = this.gatewayNamespace(revision, namespace);
    if (gatewayNamespace !== namespace) {
      const gatewayTarget = await this.getNamespace(gatewayNamespace);
      if (gatewayTarget !== undefined) {
        this.verifyGatewayNamespace(gatewayTarget, { namespaceId: revision.namespaceId });
      }
    }
    const existingNamespace = await this.getNamespace(namespace);
    if (existingNamespace === undefined) {
      if (revision.credentialDeployment?.driver.implementation === "strands-box") {
        throw new DependencyUnavailableError(
          "Cannot verify retirement of the staged Box execution.",
        );
      }
      await this.lifecycle.beforeWorkloadStop(revision);
      await this.removeStoppedGateway(revision, namespace);
      await this.releaseGatewayRuntimeAudit(revision, gatewayNamespace, "stop");
      if (this.hasMixedGatewayExecutionSource(revision)) {
        await this.shutdownRevisionRuntime(revision, namespace);
      }
      if (gatewayNamespace !== namespace) {
        await this.deleteStagedSecret(revision, gatewayNamespace, "Gateway");
      }
      if (enabledChannelEntries(revision.configuration).length > 0) {
        await this.channelEgress?.retire(revision);
      }
      return;
    }
    this.verifyNamespaceOwnership(
      existingNamespace,
      { namespaceId: revision.namespaceId },
      external,
    );
    if (
      revision.harness.mode !== "dedicated" &&
      this.sandboxDriverForRevision(revision, { allowConfigurationDrift: true }) !== undefined
    ) {
      throw new ConfigurationFailure("SandboxDriver support is limited to dedicated Harnesses.");
    }
    await this.lifecycle.beforeWorkloadStop(revision);
    // Stop removes the serving path first so no new traffic reaches a runtime while
    // its exact Harness is being shut down.
    if (isYieldingComputeStop()) {
      // OCC refused this candidate, so it must stop serving now: requests it may already serve
      // are cut rather than drained into the Harness. The Harness is deleted before the Gateway's
      // Pods are awaited, so a stop that yields during that wait no longer leaves it running,
      // holding its credentials, until the retry (finding 1025).
      await this.removeStoppedGateway(revision, namespace, { waitForPods: false });
      await this.shutdownRevisionRuntime(revision, namespace);
      await this.waitForRevisionPodsToTerminate(revision, gatewayNamespace, "gateway");
    } else {
      // The Gateway drains into the running Harness. An Agent stop's drain wait may yield
      // (withYieldingGatewayDrain): the Harness then keeps running until a retry sees the
      // Gateway's Pods gone (finding 1088).
      await this.removeStoppedGateway(revision, namespace);
      await this.shutdownRevisionRuntime(revision, namespace, {
        timeHarnessStop: revision.harness.mode === "dedicated",
      });
    }
    if (enabledChannelEntries(revision.configuration).length > 0) {
      await this.channelEgress?.retire(revision);
    }
    // Its Pods are gone, so drop the revision's credential copies and snapshots.
    // Preparing the revision again re-projects them from the canonical sources.
    await this.releaseGatewayRuntimeAudit(revision, gatewayNamespace, "stop");
    await this.deleteRetiredRevisionArtifacts(revision, namespace);
    if (this.projectsRepositoryMaterial(revision)) {
      await this.removeRepositoryMaterial(revision, namespace);
    }
  }

  async retireRevision(revision: AgentRevision): Promise<void> {
    this.validateHarnessStorage(revision);
    this.lifecycleStarted = true;
    if (
      revision.compute.id !== this.id ||
      revision.compute.implementation !== this.implementation
    ) {
      throw new Error("Refusing to retire an AgentRevision pinned to another Compute Driver.");
    }
    required(revision.agentId, "Agent ID");
    required(revision.id, "AgentRevision ID");
    required(revision.servicePrincipalId, "Agent ServicePrincipal ID");
    if (enabledChannelEntries(revision.configuration).length > 0) {
      if (!this.channelEgress) {
        throw new ConfigurationFailure(
          "Restore the managed channel egress configuration before retiring channel bindings.",
        );
      }
    }
    const { name: namespace, external } = await this.resolveNamespace(revision.namespaceId);
    const gatewayNamespace = this.gatewayNamespace(revision, namespace);
    if (gatewayNamespace !== namespace) {
      const gatewayTarget = await this.getNamespace(gatewayNamespace);
      if (gatewayTarget !== undefined) {
        this.verifyGatewayNamespace(gatewayTarget, { namespaceId: revision.namespaceId });
      }
    }
    const existingNamespace = await this.getNamespace(namespace);
    if (existingNamespace === undefined) {
      if (revision.credentialDeployment?.driver.implementation === "strands-box") {
        throw new DependencyUnavailableError(
          "Cannot verify retirement of the staged Box execution.",
        );
      }
      await this.lifecycle.beforeWorkloadStop(revision);
      await this.removeRetiredGateway(revision, namespace);
      await this.releaseGatewayRuntimeAudit(revision, gatewayNamespace, "retire");
      if (this.hasMixedGatewayExecutionSource(revision)) {
        await this.shutdownRevisionRuntime(revision, namespace);
      }
      if (gatewayNamespace !== namespace) {
        await this.deleteStagedSecret(revision, gatewayNamespace, "Gateway");
      }
      if (enabledChannelEntries(revision.configuration).length > 0) {
        await this.channelEgress?.retire(revision);
      }
      return;
    }
    this.verifyNamespaceOwnership(
      existingNamespace,
      { namespaceId: revision.namespaceId },
      external,
    );
    if (
      revision.harness.mode !== "dedicated" &&
      this.sandboxDriverForRevision(revision, { allowConfigurationDrift: true }) !== undefined
    ) {
      throw new ConfigurationFailure("SandboxDriver support is limited to dedicated Harnesses.");
    }
    await this.lifecycle.beforeWorkloadStop(revision);
    await this.shutdownRevisionRuntime(revision, namespace);
    await this.retireLegacyWorkspaceNode(revision, namespace);
    await this.removeRetiredGateway(revision, namespace);
    await this.releaseGatewayRuntimeAudit(revision, gatewayNamespace, "retire");
    if (enabledChannelEntries(revision.configuration).length > 0) {
      await this.channelEgress?.retire(revision);
    }
    if (this.projectsRepositoryMaterial(revision)) {
      await this.waitForRevisionPodsToTerminate(
        revision,
        namespace,
        this.repositoryConsumer(revision).role,
      );
      await this.removeRepositoryMaterial(revision, namespace);
    }
  }

  private hasMixedGatewayExecutionSource(revision: AgentRevision): boolean {
    const gatewaySources = new Set(
      Object.values(revision.secretBindings ?? {}).map(({ source }) => source.id),
    );
    return (
      (revision.harnessAuth.method === "credential_source" &&
        gatewaySources.has(revision.harnessAuth.sourceId)) ||
      (revision.credentialSources ?? []).some(({ sourceId }) => gatewaySources.has(sourceId)) ||
      (revision.credentialDeployment?.bindings ?? []).some(({ sourceRef }) =>
        gatewaySources.has(sourceRef.id),
      )
    );
  }

  private async shutdownRevisionRuntime(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
    { timeHarnessStop = false }: { readonly timeHarnessStop?: boolean } = {},
  ): Promise<void> {
    if (revision.harness.mode === "embedded") {
      return;
    }
    const admittedReader = this.hasPublicGithubReadAdmission(revision);
    if (admittedReader) {
      const owner = "admitted-public-reader" as const;
      await this.deleteRevisionAgentDeployment(revision, namespace, {
        owner,
        waitForRemoval: true,
      });
      await this.waitForRevisionPodsToTerminate(revision, namespace, "agent");
      await this.deleteOwnedNamespacedResource(
        "NetworkPolicy",
        this.publicGithubReadNetworkPolicyName(revision),
        this.pluginRuntimeOwnership(revision),
        namespace,
      );
    }
    // Ancillary Sandbox cleanup still requires its selected driver identity,
    // while tolerating Sandbox Driver configuration updates so older revisions
    // can be stopped and replaced after driver reconfiguration. If the driver
    // identity is unavailable, report that failure after the admitted reader
    // workload is fenced.
    const sandboxDriver = this.sandboxDriverForRevision(revision, {
      allowConfigurationDrift: true,
    });
    if (admittedReader && sandboxDriver?.provisionHarness !== undefined) {
      throw new ConfigurationFailure(
        "Cannot clean up an admitted reader with a Sandbox-owned Harness driver.",
      );
    }
    const harness = this.harnessForRevision(revision, { allowConfigurationDrift: true });
    if (admittedReader) {
      if (harness.kind === "kubernetes") {
        await harness.cleanupSandbox({ revision, namespace });
      }
      return;
    }
    const finish = timeHarnessStop
      ? startChannelTimer(revision.id, "predecessorHarnessStopMs")
      : undefined;
    await harness.stop({ revision, namespace });
    finish?.();
    await this.removeStagedCredentialDeployment(revision, namespace);
  }

  private async removeStagedCredentialDeployment(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
  ): Promise<void> {
    if (revision.credentialDeployment === undefined) {
      return;
    }
    const targetNamespace = await this.controlNamespace(revision.namespaceId);
    const sandboxId = await this.credentialDeploymentTarget(revision, targetNamespace);
    if (sandboxId === undefined) {
      return;
    }
    const proxy = this.credentialDeploymentProxyDriver;
    if (
      proxy?.id !== revision.credentialDeployment.proxyDriverId ||
      proxy.implementation !== revision.credentialDeployment.driver.implementation ||
      !this.matchesStagedDriverRegistration(revision.credentialDeployment.driver, {
        allowConfigurationDrift: true,
      })
    ) {
      throw new ConfigurationFailure("The staged Credential Proxy is unavailable for cleanup.");
    }
    const deployment = {
      namespaceId: revision.namespaceId,
      agentId: revision.agentId,
      revisionId: revision.id,
    };
    await proxy.removeDeployment(
      {
        namespace: this.sandboxNamespaceForRevision(revision, namespace),
        revision,
        signal: this.operationSignal(),
      },
      {
        targetRef: { ...deployment, sandboxId },
      },
    );
    await this.deleteOwnedNamespacedResource(
      "ConfigMap",
      this.credentialDeploymentTargetName(revision),
      this.pluginRuntimeOwnership(revision),
      targetNamespace,
    );
  }

  /** Deletes the revision's Gateway and, unless `waitForPods` is false, waits for its Pods. */
  private async removeStoppedGateway(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
    { waitForPods = true }: { readonly waitForPods?: boolean } = {},
  ): Promise<void> {
    namespace = this.gatewayNamespace(revision, namespace);
    const name = `gateway-${sha256Hex(revision.agentId, 12)}`;
    const ownership = { namespaceId: revision.namespaceId, agentId: revision.agentId };
    const withdrawn = await this.withdrawGatewayRoutes(name, ownership, namespace, revision.id);
    await this.deleteNamedRuntimeResources(name, ownership, namespace, {
      revision,
      stop: true,
      preserveShared: !withdrawn,
    });
    if (waitForPods) {
      await this.waitForRevisionPodsToTerminate(revision, namespace, "gateway");
    }
  }

  private async waitForRevisionPodsToTerminate(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
    role: "agent" | "gateway",
    workloadName?: string,
  ): Promise<void> {
    const clients = await this.clients(namespace.plane);
    const signal = this.operationSignal();
    const labels = {
      "openclaw.dev/namespace": revision.namespaceId,
      "openclaw.dev/agent": revision.agentId,
      "openclaw.dev/revision": revision.id,
      "openclaw.dev/workload-role": role,
      ...(workloadName === undefined ? {} : { "app.kubernetes.io/name": workloadName }),
    };
    const timeoutMs =
      role === "gateway"
        ? GATEWAY_STOP_TIMEOUT_MS + REQUEST_TIMEOUT_MS
        : WORKLOAD_TERMINATION_TIMEOUT_MS;
    const deadline = Date.now() + timeoutMs;
    let yieldCheckedAt: number | undefined;
    for (;;) {
      signal.throwIfAborted();
      const observed = asRecord(
        await this.request(() =>
          clients.core.listNamespacedPod({
            namespace: namespace.name,
            labelSelector: labelsToSelector(labels),
            timeoutSeconds: Math.ceil(REQUEST_TIMEOUT_MS / 1000),
          }),
        ),
      );
      signal.throwIfAborted();
      const metadata = asRecord(observed?.metadata);
      if (
        !Array.isArray(observed?.items) ||
        (observed.apiVersion !== undefined && observed.apiVersion !== "v1") ||
        (observed.kind !== undefined && observed.kind !== "PodList") ||
        (observed.metadata !== undefined && metadata === undefined) ||
        (metadata?.continue !== undefined && metadata.continue !== "") ||
        (metadata?._continue !== undefined && metadata._continue !== "") ||
        (metadata?.remainingItemCount !== undefined && metadata.remainingItemCount !== 0)
      ) {
        throw new DependencyUnavailableError(
          "The Kubernetes client returned an invalid workload Pod list.",
        );
      }
      for (const item of observed.items) {
        if (observedPodMatchingSelector(item, namespace.name, labels) === undefined) {
          throw new OwnershipFailure("Refusing an ambiguous AgentRevision workload Pod.");
        }
      }
      if (observed.items.length === 0) {
        return;
      }
      if (Date.now() >= deadline) {
        throw new DependencyUnavailableError(
          "The AgentRevision workload Pods did not terminate before the deadline.",
        );
      }
      // A refused candidate's stop does not hold the serial worker while its Pods terminate, nor
      // does an ordinary stop while its Gateway drains: other Work runs, and the next pass repeats
      // the whole stop (findings 1022 and 1088).
      if (
        yieldCheckedAt === undefined ||
        Date.now() - yieldCheckedAt >= WORKLOAD_TERMINATION_YIELD_CHECK_MS
      ) {
        yieldCheckedAt = Date.now();
        if (await computeStopShouldYield(role)) {
          throw new ComputeStopYieldedError(
            "The AgentRevision workload Pods are still terminating; other work is waiting.",
          );
        }
      }
      await new Promise<void>((resolve) => setTimeout(resolve, WORKLOAD_TERMINATION_POLL_MS));
    }
  }

  private async removeRetiredGateway(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
  ): Promise<void> {
    const harnessNamespace = namespace;
    namespace = this.gatewayNamespace(revision, harnessNamespace);
    const name = `gateway-${sha256Hex(revision.agentId, 12)}`;
    const ownership = { namespaceId: revision.namespaceId, agentId: revision.agentId };
    const gateway = await this.getOwned("Deployment", name, namespace, ownership);
    const withdrawn = await this.withdrawGatewayRoutes(name, ownership, namespace, revision.id);
    if (gateway === undefined) {
      // A missing Deployment can mean stop or external loss. The Harness
      // Service can also identify a later serving revision.
      if (revision.harness.mode === "dedicated") {
        const agentService = await this.getOwned(
          "Service",
          `agent-${sha256Hex(revision.agentId, 12)}`,
          harnessNamespace,
          ownership,
        );
        const selectedRevision = asRecord(agentService?.spec?.selector)?.["openclaw.dev/revision"];
        if (isNonEmptyString(selectedRevision) && selectedRevision !== revision.id) {
          await this.waitForRevisionPodsToTerminate(revision, namespace, "gateway");
          await this.deleteRetiredRevisionArtifacts(revision, harnessNamespace);
          return;
        }
      }
      await this.deleteRetiredAgentResources(revision, ownership, harnessNamespace, !withdrawn);
      return;
    }
    const annotations = gateway.metadata.annotations ?? {};
    if (annotations[AGENT_REVISION_ID_ANNOTATION] === revision.id) {
      await this.deleteRetiredAgentResources(revision, ownership, harnessNamespace, !withdrawn);
      return;
    }
    await this.waitForRevisionPodsToTerminate(revision, namespace, "gateway");
    await this.deleteRetiredRevisionArtifacts(revision, harnessNamespace);
  }

  private async deleteRetiredAgentResources(
    revision: AgentRevision,
    ownership: Ownership,
    namespace: KubernetesNamespaceAddress,
    preserveShared: boolean,
  ): Promise<void> {
    const gatewayNamespace = this.gatewayNamespace(revision, namespace);
    const gatewayName = `gateway-${sha256Hex(revision.agentId, 12)}`;
    const removed = await this.deleteNamedRuntimeResources(
      gatewayName,
      ownership,
      gatewayNamespace,
      { revision, stop: false, preserveShared },
    );
    await this.waitForRevisionPodsToTerminate(revision, gatewayNamespace, "gateway");
    if (!removed) {
      await this.deleteRetiredRevisionArtifacts(revision, namespace);
      return;
    }
    // Another mode can have a live Gateway in the other physical namespace.
    // Those revisions still share the data-plane Agent Service, identity and policies.
    const preserveHarness = await this.hasOtherGatewayRevision(revision, namespace);
    if (!preserveHarness) {
      await this.deleteNamedRuntimeResources(
        `agent-${sha256Hex(revision.agentId, 12)}`,
        { ...ownership, servicePrincipalId: revision.servicePrincipalId },
        namespace,
      );
    }
    await this.deleteRetiredRevisionArtifacts(revision, namespace);
    await this.deleteRetiredAgentPolicies(revision, namespace, preserveHarness);
  }

  private async hasOtherGatewayRevision(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
  ): Promise<boolean> {
    const ownership = { namespaceId: revision.namespaceId, agentId: revision.agentId };
    const otherTarget =
      revision.harness.mode === "dedicated"
        ? namespace
        : await this.controlNamespace(revision.namespaceId);
    const name = `gateway-${sha256Hex(revision.agentId, 12)}`;
    for (const kind of this.options.gatewayRouting === undefined
      ? (["Deployment"] as const)
      : (["Deployment", "HTTPRoute"] as const)) {
      const resource = await this.getOwned(kind, name, otherTarget, ownership);
      if (
        resource !== undefined &&
        resource.metadata.annotations?.[AGENT_REVISION_ID_ANNOTATION] !== revision.id
      ) {
        return true;
      }
    }
    return false;
  }

  // An embedded repair or activation replaces the predecessor's Gateway with the
  // successor's template. Once no dedicated Harness remains, its
  // credential and configuration copies go now; without a ready successor
  // activation, nothing else would retire them before stop or delete. A newer
  // revision's copies are left alone: its own pass may still be converging.
  private async deleteReplacedPredecessorArtifacts(
    revision: AgentRevision,
    predecessorGateway: ManagedKubernetesObject<"Deployment">,
    namespace: KubernetesNamespaceAddress,
  ): Promise<void> {
    const annotations = predecessorGateway.metadata.annotations ?? {};
    const predecessorId = annotations[AGENT_REVISION_ID_ANNOTATION];
    const predecessorNumber = Number(annotations[AGENT_REVISION_ANNOTATION]);
    if (
      !isNonEmptyString(predecessorId) ||
      predecessorId === revision.id ||
      !Number.isSafeInteger(predecessorNumber) ||
      predecessorNumber >= revision.revision
    ) {
      return;
    }
    const predecessor = { ...revision, id: predecessorId, revision: predecessorNumber };
    // In a shared namespace the replaced Gateway may belong to a dedicated
    // predecessor. Retirement owns its copies until its Harness is gone.
    const predecessorHarness = await this.getOwned(
      "Deployment",
      `agent-${sha256Hex(revision.agentId, 12)}-rev-${sha256Hex(predecessorId, 12)}`,
      namespace,
      this.pluginRuntimeOwnership(predecessor),
    );
    if (
      predecessorHarness !== undefined ||
      (await this.revisionPods(predecessor, namespace, "agent")).length > 0
    ) {
      return;
    }
    await this.waitForRevisionPodsToTerminate(predecessor, namespace, "gateway");
    await this.releaseGatewayRuntimeAudit(predecessor, namespace, "retire");
    await this.deleteRetiredRevisionArtifacts(predecessor, namespace, true);
  }

  private async deleteRetiredRevisionArtifacts(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
    unknownPredecessor = false,
  ): Promise<void> {
    const gatewayNamespace = this.gatewayNamespace(revision, namespace);
    if (revision.platform?.length && !unknownPredecessor) {
      const owner = this.platformOwnership(revision);
      const remove = async (kind: "ConfigMap" | "NetworkPolicy", name: string) => {
        if (
          (await this.deleteOwnedNamespacedResource(kind, name, owner, gatewayNamespace)) &&
          (await this.getOwned(kind, name, gatewayNamespace, owner))
        ) {
          throw new DependencyUnavailableError("Platform resource deletion is pending.");
        }
      };
      await remove("NetworkPolicy", platformResource(revision.id));
      for (const frozen of revision.platform) {
        for (const cm of frozen.configMaps) {
          await remove("ConfigMap", platformResource(revision.id, frozen.id, cm.name));
        }
      }
    }
    const chatName = this.revisionGatewayServiceName(revision);
    const chatOwnership = {
      namespaceId: revision.namespaceId,
      agentId: revision.agentId,
      revisionId: revision.id,
    };
    if (this.options.gatewayRouting !== undefined) {
      await this.deleteGatewayRoute(chatName, chatOwnership, gatewayNamespace, revision.id);
      await this.deleteOwnedNamespacedResource(
        "Service",
        chatName,
        chatOwnership,
        gatewayNamespace,
      );
    }
    if (unknownPredecessor || this.hasPublicGithubReadAdmission(revision)) {
      await this.deleteOwnedNamespacedResource(
        "NetworkPolicy",
        this.publicGithubReadNetworkPolicyName(revision),
        this.pluginRuntimeOwnership(revision),
        namespace,
      );
    }
    await this.deleteOwnedNamespacedResource(
      "ConfigMap",
      this.harnessTrustName(revision.agentId, revision.id),
      this.pluginRuntimeOwnership(revision),
      gatewayNamespace,
    );
    await this.deleteOwnedNamespacedResource(
      "ConfigMap",
      this.gatewaySnapshotName(revision),
      { namespaceId: revision.namespaceId, agentId: revision.agentId },
      gatewayNamespace,
    );
    await this.deleteOwnedNamespacedResource(
      "ConfigMap",
      `plugin-runtime-${sha256Hex(revision.agentId, 12)}-rev-${sha256Hex(revision.id, 12)}`,
      this.pluginRuntimeOwnership(revision),
      namespace,
    );
    if (gatewayNamespace !== namespace) {
      await this.deleteOwnedNamespacedResource(
        "ConfigMap",
        `plugin-runtime-${sha256Hex(revision.agentId, 12)}-rev-${sha256Hex(revision.id, 12)}`,
        this.pluginRuntimeOwnership(revision),
        gatewayNamespace,
      );
    }
    await this.deleteOwnedNamespacedResource(
      "Secret",
      this.browserDelegationSecretName(revision),
      this.pluginRuntimeOwnership(revision),
      gatewayNamespace,
    );
    await this.deleteStagedSecret(revision, namespace, "Harness");
    await this.deleteStagedSecret(revision, gatewayNamespace, "Gateway");
  }

  /** Stop removes each revision Secret only after its Harness Pods have terminated. */
  async hasStagedHarnessSecret(
    namespaceId: string,
    targets: readonly { readonly agentId: string; readonly revisionId: string }[],
  ) {
    const { name } = await this.resolveNamespace(namespaceId);
    for (const { agentId, revisionId } of targets) {
      if (await this.get("Secret", this.harnessSecretsName(agentId, revisionId), name)) {
        return true;
      }
    }
    return false;
  }

  private async deleteStagedSecret(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
    recipient: "Gateway" | "Harness",
  ): Promise<void> {
    const name =
      recipient === "Gateway"
        ? this.gatewaySecretsName(revision.agentId, revision.id)
        : this.harnessSecretsName(revision.agentId, revision.id);
    const ownership = this.pluginRuntimeOwnership(revision);
    const requested = await this.deleteOwnedNamespacedResource(
      "Secret",
      name,
      ownership,
      namespace,
    );
    if (requested && (await this.getOwned("Secret", name, namespace, ownership)) !== undefined) {
      throw new DependencyUnavailableError(
        `The revision's ${recipient} credentials are still staged.`,
      );
    }
  }

  // Agent-scoped policies have one name per Agent and every revision applies its
  // own set additively, so a name the active revision no longer writes kept
  // selecting its Gateway: after a switch away from OpenShell the workspace-node
  // pair still admitted every supervisor Pod on the Gateway port (finding 861).
  // Activation therefore drops the names this revision does not write in its
  // Gateway namespace, the only one where a policy can select that Gateway (the
  // pair exists only on a single cluster, where both namespaces are one). It runs
  // after the revision's own set is applied, so the new Gateway never lacks a
  // grant it needs. Preparation never calls it: there, the serving predecessor
  // still needs its own names. A later revision, repair or rollback included,
  // applies and trims its own set the same way. A maintenance re-activation of the
  // serving revision also drops names a prepared successor wrote; that successor's
  // next preparation pass writes them again before its readiness probe.
  private async deleteUnwrittenAgentPolicies(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
    written: readonly TargetedKubernetesResource[],
  ): Promise<void> {
    const gatewayNamespace = this.gatewayNamespace(revision, namespace);
    const suffix = sha256Hex(revision.agentId, 12);
    const ownership = { namespaceId: revision.namespaceId, agentId: revision.agentId };
    const kept = new Set(
      written
        .filter(
          ({ namespace: target }) =>
            target.name === gatewayNamespace.name && target.plane === gatewayNamespace.plane,
        )
        .map(({ resource }) => resource.metadata.name),
    );
    for (const name of AGENT_NETWORK_POLICY_NAMES) {
      if (!kept.has(`${name}-${suffix}`)) {
        await this.deleteOwnedNamespacedResource(
          "NetworkPolicy",
          `${name}-${suffix}`,
          ownership,
          gatewayNamespace,
        );
      }
    }
  }

  private async deleteRetiredAgentPolicies(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
    preserveHarness: boolean,
  ): Promise<void> {
    const suffix = sha256Hex(revision.agentId, 12);
    const ownership = { namespaceId: revision.namespaceId, agentId: revision.agentId };
    const gatewayNamespace = this.gatewayNamespace(revision, namespace);
    // Keep these lists in step with AGENT_NETWORK_POLICY_NAMES and the channel
    // and authentication policies (finding 860).
    for (const name of [
      "allow-gateway-agent",
      "allow-gateway-channels",
      "allow-gateway-workspace-node",
      "allow-plugin-status-gateway",
    ]) {
      await this.deleteOwnedNamespacedResource(
        "NetworkPolicy",
        `${name}-${suffix}`,
        ownership,
        gatewayNamespace,
      );
    }
    if (gatewayNamespace !== namespace) {
      await this.deleteOwnedNamespacedResource(
        "NetworkPolicy",
        `allow-plugin-status-proxy-${suffix}`,
        ownership,
        gatewayNamespace,
      );
    }
    if (preserveHarness) {
      return;
    }
    for (const name of [
      "allow-agent-runtime",
      "allow-plugin-status-proxy",
      "allow-plugin-status-agent",
      "allow-workspace-node-gateway",
    ]) {
      await this.deleteOwnedNamespacedResource(
        "NetworkPolicy",
        `${name}-${suffix}`,
        ownership,
        namespace,
      );
    }
    await this.deleteOwnedNamespacedResource(
      "NetworkPolicy",
      `allow-agent-auth-${suffix}`,
      { ...ownership, servicePrincipalId: revision.servicePrincipalId },
      namespace,
    );
  }

  private async deleteGatewayRoute(
    name: string,
    ownership: Ownership,
    namespace: KubernetesNamespaceAddress,
    revisionId: string,
  ): Promise<boolean> {
    return this.deleteGatewayRoutingResource(
      "HTTPRoute",
      name,
      ownership,
      namespace,
      (resource) => resource.metadata.annotations?.[AGENT_REVISION_ID_ANNOTATION] === revisionId,
    );
  }

  private async withdrawGatewayRoutes(
    gatewayName: string,
    ownership: Ownership,
    namespace: KubernetesNamespaceAddress,
    revisionId: string,
  ): Promise<boolean> {
    // A surviving route protects a shared Service even when the Deployment
    // disappeared and the Service predates revision annotations.
    let withdrawn = true;
    for (const suffix of ["node", "sandbox", "channels"] as const) {
      const removed = await this.withdrawGatewayException(
        gatewayName,
        suffix,
        ownership,
        namespace,
        (resource) => resource.metadata.annotations?.[AGENT_REVISION_ID_ANNOTATION] === revisionId,
      );
      withdrawn &&= removed;
    }
    const removed = await this.deleteGatewayRoute(gatewayName, ownership, namespace, revisionId);
    return withdrawn && removed;
  }

  // Installation changes can make the stored revision inadmissible before
  // Compute writes a Deployment. Revoke this revision's stale exception first.
  // A failed candidate must leave the serving predecessor alone.
  private async prepareChannelCallbacks(revision: AgentRevision) {
    const providers = enabledChannelEntries(revision.configuration);
    if (
      !this.options.gatewayRouting ||
      !providers.length ||
      (!this.channelHostname() && !this.hasCallbackDriver(providers))
    ) {
      return this.revisionCallbacks(revision);
    }
    const { name: tenant } = await this.resolveNamespace(revision.namespaceId);
    const namespace = this.gatewayNamespace(revision, tenant);
    const ownership = { namespaceId: revision.namespaceId, agentId: revision.agentId };
    const name = this.gatewayRouteName(revision.agentId);
    let callbacks: readonly ChannelCallback[] = [];
    try {
      callbacks = this.revisionCallbacks(revision);
      return callbacks;
    } finally {
      await this.withdrawGatewayException(
        name,
        "channels",
        ownership,
        namespace,
        async (current) => {
          if (gatewayRevision(current).id !== revision.id) {
            return false;
          }
          if (current.kind !== "HTTPRoute" || !callbacks.length) {
            return true;
          }
          const desired = await this.callbackRoute(revision, ownership, namespace, callbacks);
          return !desired || !matchesExceptionRoute(current, desired);
        },
      );
    }
  }

  private async withdrawObsoleteGatewayRoutes(
    revision: AgentRevision,
    ownership: Ownership,
    namespace: KubernetesNamespaceAddress,
  ): Promise<void> {
    if (this.options.gatewayRouting === undefined) {
      return;
    }
    const name = this.gatewayRouteName(revision.agentId);
    const superseded = (resource: ManagedKubernetesObject) => {
      const current = gatewayRevision(resource);
      if (!mayReplaceGatewayRevision(current, revision)) {
        throw new OwnershipFailure("Refusing to replace a newer or conflicting Gateway route.");
      }
      return current.id !== revision.id;
    };
    // Neither a predecessor's private routes nor its authentication exceptions
    // may follow the shared Service to a replacement Gateway. An interrupted
    // withdrawal can leave only a policy or ingress grant for the retry.
    await this.withdrawGatewayException(name, "channels", ownership, namespace, superseded);
    for (const access of ["node", "sandbox"] as const) {
      await this.withdrawGatewayException(name, access, ownership, namespace, async (existing) => {
        if (
          superseded(existing) ||
          existing.kind !== "HTTPRoute" ||
          existing.metadata.deletionTimestamp
        ) {
          return true;
        }
        if (
          access === "node" &&
          (this.options.runtime === undefined || revision.harness.mode !== "dedicated")
        ) {
          return true;
        }
        const service = await this.getOwned("Service", name, namespace, ownership);
        if (!service?.metadata.uid || service.metadata.deletionTimestamp) {
          return true;
        }
        const desired = this.gatewayRoute(revision, ownership, namespace, service, access);
        return desired === undefined || !matchesExceptionRoute(existing, desired);
      });
    }
    await this.deleteGatewayRoutingResource("HTTPRoute", name, ownership, namespace, superseded);
  }

  private async withdrawGatewayException(
    gatewayName: string,
    suffix: "node" | "sandbox" | "channels",
    ownership: Ownership,
    namespace: KubernetesNamespaceAddress,
    shouldWithdraw: GatewayWithdrawal,
  ): Promise<boolean> {
    if (this.options.gatewayRouting === undefined) {
      return true;
    }
    const name = `${gatewayName}-${suffix}`;
    const target = await this.readExceptionTarget(name, ownership, namespace, shouldWithdraw);
    if (
      target !== undefined &&
      !(await this.deleteObservedRoutingResource(target, ownership, namespace, shouldWithdraw))
    ) {
      return false;
    }
    const kinds =
      suffix === "sandbox"
        ? (["SecurityPolicy", "NetworkPolicy"] as const)
        : (["SecurityPolicy"] as const);
    for (const kind of kinds) {
      if (
        !(await this.deleteGatewayRoutingResource(kind, name, ownership, namespace, shouldWithdraw))
      ) {
        // Never remove an exception underneath a surviving route.
        return false;
      }
    }
    return true;
  }

  private async deleteGatewayRoutingResource(
    kind: "HTTPRoute" | "SecurityPolicy" | "NetworkPolicy",
    name: string,
    ownership: Ownership,
    namespace: KubernetesNamespaceAddress,
    shouldWithdraw: GatewayWithdrawal,
  ): Promise<boolean> {
    if (this.options.gatewayRouting === undefined) {
      return true;
    }
    const existing = await this.getOwned(kind, name, namespace, ownership);
    if (existing === undefined) {
      return true;
    }
    return this.deleteObservedRoutingResource(existing, ownership, namespace, shouldWithdraw);
  }

  private async deleteObservedRoutingResource(
    existing: ManagedKubernetesObject<"HTTPRoute" | "SecurityPolicy" | "NetworkPolicy">,
    ownership: Ownership,
    namespace: KubernetesNamespaceAddress,
    shouldWithdraw: GatewayWithdrawal,
  ): Promise<boolean> {
    const {
      kind,
      metadata: { name },
    } = existing;
    if (!(await shouldWithdraw(existing))) {
      return false;
    }
    if (
      !isNonEmptyString(existing.metadata.uid) ||
      !isNonEmptyString(existing.metadata.resourceVersion)
    ) {
      throw new OwnershipFailure(
        `${kind} ${name} UID and resourceVersion must be explicitly observed before delete.`,
      );
    }
    const clients = await this.clients(namespace.plane);
    this.appliedManifests.delete({
      plane: namespace.plane,
      kind,
      namespace: namespace.name,
      name,
    });
    try {
      await this.request(
        () =>
          clients.objects.delete(
            {
              apiVersion: {
                HTTPRoute: GATEWAY_API_VERSION,
                SecurityPolicy: GATEWAY_SECURITY_POLICY_API_VERSION,
                NetworkPolicy: "networking.k8s.io/v1",
              }[kind],
              kind,
              metadata: { name, namespace: namespace.name },
            },
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            {
              preconditions: {
                uid: existing.metadata.uid,
                resourceVersion: existing.metadata.resourceVersion,
              },
            } as V1DeleteOptions,
          ),
        { mutating: true },
      );
    } catch (error) {
      // Garbage collection can remove a policy with its route between
      // observation and DELETE. Confirm absence below even after a 404.
      if (numericErrorStatus(error) !== 404) {
        throw error;
      }
    }
    // Kubernetes can acknowledge deletion while finalizers retain the object.
    // Wait for absence before deleting a dependent policy or reusing the name.
    if ((await this.getOwned(kind, name, namespace, ownership)) !== undefined) {
      throw new DependencyUnavailableError(`${kind} ${name} is still being withdrawn.`);
    }
    return true;
  }

  private async deleteNamedRuntimeResources(
    name: string,
    ownership: Ownership,
    namespace: KubernetesNamespaceAddress,
    gateway?: {
      readonly revision: GatewayRevision;
      readonly stop: boolean;
      readonly preserveShared: boolean;
    },
  ): Promise<boolean> {
    const clients = await this.clients(namespace.plane);
    // Stop fences the Deployment first. Retirement keeps it as evidence of
    // ownership until Service cleanup succeeds. Snapshot all three before
    // deleting any, since a cutover can reuse a Service or Deployment UID.
    const kinds = gateway?.stop
      ? (["Deployment", "Service", "ServiceAccount"] as const)
      : (["Service", "ServiceAccount", "Deployment"] as const);
    const owned = [];
    let preserveShared = gateway?.preserveShared ?? false;
    for (const kind of kinds) {
      const existing = await this.getOwned(kind, name, namespace, ownership);
      if (existing === undefined) {
        continue;
      }
      const owner = existing.metadata.annotations?.[AGENT_REVISION_ID_ANNOTATION];
      if (
        gateway &&
        (kind === "Deployment" || owner !== undefined) &&
        owner !== gateway.revision.id
      ) {
        if (kind === "Deployment") {
          return false;
        }
        // A cutover can stop after replacing the Deployment but before
        // updating its Service. Clean up that older Service only if no route
        // or other Deployment survives. A newer or conflicting owner wins.
        if (
          kind !== "Service" ||
          !mayReplaceGatewayRevision(gatewayRevision(existing), gateway.revision)
        ) {
          preserveShared = true;
          continue;
        }
      }
      const uid = required(existing.metadata.uid, `${kind} UID`);
      const { resourceVersion } = existing.metadata;
      if (
        gateway &&
        (kind === "Deployment" || owner !== undefined) &&
        !isNonEmptyString(resourceVersion)
      ) {
        throw new OwnershipFailure(
          `${kind} ${name} resourceVersion must be explicitly observed before delete.`,
        );
      }
      owned.push({ kind, uid, resourceVersion });
    }
    for (const { kind, uid, resourceVersion } of owned) {
      if (preserveShared && kind !== "Deployment") {
        continue;
      }
      const request = {
        name,
        namespace: namespace.name,
        body: { preconditions: { uid, ...(resourceVersion ? { resourceVersion } : {}) } },
      };
      await this.request(
        async () => {
          if (kind === "Deployment") {
            await clients.apps.deleteNamespacedDeployment(request);
          } else if (kind === "Service") {
            await clients.core.deleteNamespacedService(request);
          } else {
            await clients.core.deleteNamespacedServiceAccount(request);
          }
        },
        { mutating: true },
      );
      this.appliedManifests.delete({
        plane: namespace.plane,
        kind,
        namespace: namespace.name,
        name,
      });
    }
    return !preserveShared;
  }

  /** Return whether Kubernetes accepted a delete. An absent object needs no further check. */
  private async deleteOwnedNamespacedResource(
    kind: "ConfigMap" | "ServiceAccount" | "NetworkPolicy" | "Secret" | "Service",
    name: string,
    ownership: Ownership,
    namespace: KubernetesNamespaceAddress,
  ): Promise<boolean> {
    const existing = await this.getOwned(kind, name, namespace, ownership);
    if (existing === undefined) {
      return false;
    }
    const request = {
      name,
      namespace: namespace.name,
      body: { preconditions: { uid: required(existing.metadata.uid, `${kind} UID`) } },
    };
    const clients = await this.clients(namespace.plane);
    this.appliedManifests.delete({
      plane: namespace.plane,
      kind,
      namespace: namespace.name,
      name,
    });
    await this.request(
      async () => {
        if (kind === "ConfigMap") {
          await clients.core.deleteNamespacedConfigMap(request);
        } else if (kind === "Secret") {
          await clients.core.deleteNamespacedSecret(request);
        } else if (kind === "ServiceAccount") {
          await clients.core.deleteNamespacedServiceAccount(request);
        } else if (kind === "Service") {
          await clients.core.deleteNamespacedService(request);
        } else {
          await clients.networking.deleteNamespacedNetworkPolicy(request);
        }
      },
      { mutating: true },
    );
    return true;
  }

  /**
   * Whether this Compute may hold Kubernetes repository material Secrets for the revision. Only
   * a configured repository credential endpoint projects them. Without one (for example an
   * Installation whose repository-access Sandbox receives material from the worker) no Secret
   * exists and the chart grants the worker no Secret list, so cleanup there would never finish
   * (finding 2201). Namespace deletion applies the same condition.
   */
  private projectsRepositoryMaterial(revision: AgentRevision): boolean {
    return (
      revision.repositoryCredentials !== undefined &&
      !isNativeStagedRepositoryRevision(revision) &&
      this.options.network.repositoryCredentials !== undefined
    );
  }

  private repositoryMaterialInput(
    revision: AgentRevision,
    context?: ComputeRevisionContext,
  ): RepositoryMaterialSpec | undefined {
    if (isNativeStagedRepositoryRevision(revision)) {
      this.validateRepositoryCredentials(revision.harness, revision.sandboxDriverId);
      if (context?.repositoryCredentials !== undefined) {
        throw new ConfigurationFailure("Staged Repository delivery cannot use broker material.");
      }
      return undefined;
    }
    const spec = repositoryMaterialSpec(revision, context?.repositoryCredentials);
    if (spec !== undefined) {
      this.validateRepositoryCredentials(revision.harness, revision.sandboxDriverId);
    }
    return spec;
  }

  private repositoryConsumer(revision: AgentRevision) {
    const owner = { namespaceId: revision.namespaceId, agentId: revision.agentId };
    const suffix = sha256Hex(revision.agentId, 12);
    if (revision.harness.mode === "embedded") {
      return { role: "gateway" as const, name: `gateway-${suffix}`, owner };
    }
    return {
      role: "agent" as const,
      name: `agent-${suffix}-rev-${sha256Hex(revision.id, 12)}`,
      owner: { ...owner, servicePrincipalId: revision.servicePrincipalId, revisionId: revision.id },
    };
  }

  private async reconcileRepositoryIngress(
    owner: PreparedRepositoryIngressOwner,
    material?: ResolvedRepositoryMaterialSpec,
  ): Promise<void> {
    if (!this.preparedRepositoryIngress) {
      return;
    }
    const clients = await this.clients("execution");
    const broker = this.options.network.repositoryCredentials!;
    const origin = material && repositoryCredentialBrokerOriginFromMaterial(material);
    // Reads and the optimistic write use the normal deadline, with no automatic mutation retries.
    await this.request(
      () =>
        reconcilePreparedRepositoryIngress({
          clients,
          broker,
          owner,
          ...(origin && { brokerHostname: origin.hostname }),
        }),
      { mutating: true },
    );
  }

  private async repositoryMaterialStore(
    namespace: KubernetesNamespaceAddress,
  ): Promise<RepositoryMaterialStore> {
    const clients = await this.clients(namespace.plane);
    return new RepositoryMaterialStore(namespace.name, clients.core, (operation, options) =>
      this.request(operation, options),
    );
  }

  private async prepareRepositoryMaterialForActivation(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
    input: RepositoryMaterialSpec | undefined,
  ): Promise<ResolvedRepositoryMaterialSpec | undefined> {
    if (input === undefined) {
      return undefined;
    }
    const material = await (await this.repositoryMaterialStore(namespace)).prepare(revision, input);
    if (material.kind === "missing") {
      throw new DependencyUnavailableError(
        "Repository credential material is unavailable for activation.",
      );
    }
    return material.spec;
  }

  private async repositoryMaterialReferences(
    owner: RepositoryMaterialOwner,
    namespace: KubernetesNamespaceAddress,
  ): Promise<Set<string>> {
    const clients = await this.clients(namespace.plane);
    const labels = this.ownershipMetadata(owner).labels;
    const labelSelector = labelsToSelector(labels);
    const pods = completeKubernetesList(
      await this.request(() =>
        clients.core.listNamespacedPod({ namespace: namespace.name, labelSelector }),
      ),
    );
    // Read current templates too: a replacement can reference material before its Pod exists.
    const deployments = completeKubernetesList(
      await this.request(() =>
        clients.apps.listNamespacedDeployment({ namespace: namespace.name, labelSelector }),
      ),
    );
    const names = new Set<string>();
    const collect = (spec: unknown) => {
      const pod = asRecord(spec);
      if (pod === undefined || (pod.volumes !== undefined && !Array.isArray(pod.volumes))) {
        throw new OwnershipFailure("The Kubernetes material workload specification is invalid.");
      }
      for (const value of (pod.volumes ?? []) as unknown[]) {
        const volume = asRecord(value);
        if (volume === undefined) {
          throw new OwnershipFailure("The Kubernetes material workload volume is invalid.");
        }
        const secret = asRecord(volume.secret);
        if (typeof secret?.secretName === "string") {
          names.add(secret.secretName);
        }
        const projected = asRecord(volume.projected);
        if (projected !== undefined) {
          if (!Array.isArray(projected.sources)) {
            throw new OwnershipFailure("The Kubernetes material projection is invalid.");
          }
          for (const source of projected.sources) {
            const secret = asRecord(asRecord(source)?.secret);
            if (typeof secret?.name === "string") {
              names.add(secret.name);
            }
          }
        }
      }
    };
    for (const pod of pods) {
      if (
        pod.metadata?.namespace !== namespace.name ||
        !isNonEmptyString(pod.metadata.name) ||
        Object.entries(labels).some(([key, value]) => pod.metadata?.labels?.[key] !== value)
      ) {
        throw new OwnershipFailure("Refusing an ambiguous repository-material Pod.");
      }
      collect(pod.spec);
    }
    for (const deployment of deployments) {
      if (
        deployment.metadata?.namespace !== namespace.name ||
        !isNonEmptyString(deployment.metadata.name) ||
        Object.entries(labels).some(([key, value]) => deployment.metadata?.labels?.[key] !== value)
      ) {
        throw new OwnershipFailure("Refusing an ambiguous repository-material Deployment.");
      }
      collect(deployment.spec?.template.spec);
    }
    return names;
  }

  private async repositoryMaterialReady(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
    material: ResolvedRepositoryMaterialSpec,
  ): Promise<boolean> {
    const consumer = this.repositoryConsumer(revision);
    const deployment = await this.getOwned("Deployment", consumer.name, namespace, consumer.owner);
    const template = asRecord(deployment?.spec?.template);
    const templateMetadata = asRecord(template?.metadata);
    if (
      deployment === undefined ||
      !this.deploymentReady(deployment) ||
      asRecord(templateMetadata?.labels)?.["openclaw.dev/revision"] !== revision.id ||
      asRecord(templateMetadata?.labels)?.["openclaw.dev/workload-role"] !== consumer.role ||
      deployment.metadata.annotations?.[REPOSITORY_MATERIAL_GENERATION] !== material.generation ||
      asRecord(templateMetadata?.annotations)?.[REPOSITORY_MATERIAL_GENERATION] !==
        material.generation
    ) {
      return false;
    }
    const labels = {
      ...this.ownershipMetadata({ ...consumer.owner, revisionId: revision.id }).labels,
      "openclaw.dev/workload-role": consumer.role,
    };
    const clients = await this.clients(namespace.plane);
    const pods = completeKubernetesList(
      await this.request(() =>
        clients.core.listNamespacedPod({
          namespace: namespace.name,
          labelSelector: labelsToSelector(labels),
        }),
      ),
    );
    let ready = 0;
    for (const pod of pods) {
      if (
        pod.metadata?.namespace !== namespace.name ||
        !isNonEmptyString(pod.metadata.name) ||
        Object.entries(labels).some(([key, value]) => pod.metadata?.labels?.[key] !== value)
      ) {
        throw new OwnershipFailure("Refusing an ambiguous repository-material readiness Pod.");
      }
      if (
        pod.metadata.deletionTimestamp === undefined &&
        pod.metadata.annotations?.[REPOSITORY_MATERIAL_GENERATION] === material.generation &&
        pod.status?.conditions?.some(
          (condition) => condition.type === "Ready" && condition.status === "True",
        )
      ) {
        ready += 1;
      }
    }
    return repositoryMaterialCurrent(material) && ready >= Number(deployment.spec?.replicas);
  }

  private async cleanupRepositoryMaterial(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
    material: ResolvedRepositoryMaterialSpec,
  ): Promise<void> {
    const owner = {
      namespaceId: revision.namespaceId,
      agentId: revision.agentId,
      revisionId: revision.id,
    };
    const keep = await this.repositoryMaterialReferences(
      { namespaceId: revision.namespaceId, agentId: revision.agentId },
      namespace,
    );
    for (const binding of material.bindings) {
      keep.add(binding.secretName);
    }
    await (await this.repositoryMaterialStore(namespace)).cleanup(owner, keep);
  }

  private async removeRepositoryMaterial(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
  ): Promise<void> {
    await this.reconcileRepositoryIngress({
      namespace: namespace.name,
      namespaceId: revision.namespaceId,
      revision,
    });
    const owner = {
      namespaceId: revision.namespaceId,
      agentId: revision.agentId,
      revisionId: revision.id,
    };
    const references = await this.repositoryMaterialReferences(
      { namespaceId: revision.namespaceId, agentId: revision.agentId },
      namespace,
    );
    if (!(await (await this.repositoryMaterialStore(namespace)).cleanup(owner, references))) {
      throw new DependencyUnavailableError(
        "The repository credential material is still in use or awaiting deletion.",
      );
    }
  }

  private async resolveNamespace(
    namespaceId: string,
    selection?: string,
    requireActiveManagedNamespace = false,
    observedVersion?: ReturnType<typeof kubernetesVersion>,
  ): Promise<{ readonly name: KubernetesNamespaceAddress; readonly external: boolean }> {
    const binding = this.preprovisionedNamespace;
    if (selection !== undefined) {
      this.stockNamespace?.assertNotExternal(namespaceId, selection);
      if (binding) {
        throw new OwnershipFailure(
          "Tenant-selected placement is disabled for a preprovisioned Namespace.",
        );
      }
      return { name: { name: selection, plane: "execution" }, external: true };
    }
    const clients = await this.clients("execution");
    const resolved = binding
      ? { ...(await this.request(() => binding.read(clients.core, namespaceId))), external: false }
      : await this.request(() =>
          resolveKubernetesNamespace(clients.core, namespaceId, requireActiveManagedNamespace),
        );
    const name = { name: resolved.name, plane: "execution" } as const;
    if (this.stockNamespace?.matches(namespaceId, resolved.name)) {
      this.stockNamespace.assertPlacement(namespaceId, resolved.name, resolved.external);
      this.stockNamespace.assertClusterVersion(
        observedVersion ??
          kubernetesVersion((await this.request(() => clients.version.getCode())).gitVersion),
      );
      // Normal discovery falls back to an uncreated canonical name. A stock
      // binding is only valid for the live object commissioned by the operator.
      const observed = await this.getNamespace(name);
      if (!observed) {
        throw new OwnershipFailure("The pinned stock tenant Namespace is missing.");
      }
      this.verifyNamespaceOwnership(observed, { namespaceId }, false);
    }
    return { ...resolved, name };
  }

  private validRuntimeCredentialInput(
    input: AgentRuntimeCredentialsInput,
  ): AgentRuntimeCredentialsInput {
    const value = asRecord(input) ?? {};
    if (Object.keys(value).length !== 0) {
      throw new DependencyUnavailableError(
        "Runtime credentials support only a server-generated transport bundle.",
      );
    }
    return {};
  }

  private async runtimeCredentialContext(
    binding: ComputeAgentBinding,
  ): Promise<RuntimeCredentialContext> {
    const runtime = this.options.runtime;
    if (runtime === undefined) {
      throw new DependencyUnavailableError("The Agent runtime credentials are not configured.");
    }
    const context = await this.agentResourceContext(binding);
    if (context === undefined) {
      throw new DependencyUnavailableError(
        "The Agent runtime credential Kubernetes namespace is unavailable.",
      );
    }
    const transportName = `${runtime.transportSecretPrefix}-${context.suffix}`;
    validateKubernetesResourceName(transportName, "Agent runtime credential Secret name");
    const dedicated = binding.agent.executionMode === "dedicated";
    const namespace =
      dedicated && this.options.executionCluster !== undefined
        ? {
            name: (
              await resolveKubernetesControlNamespace(
                (await this.clients("control")).core,
                context.namespaceId,
              )
            ).name,
            plane: "control" as const,
          }
        : context.namespace;
    return {
      ...context,
      namespace,
      transport: {
        name: transportName,
        keys: [AGENT_TRANSPORT_TOKEN_KEY],
      },
      gatewayPassword: {
        name: `gateway-password-${context.suffix}`,
        keys: [GATEWAY_PASSWORD_KEY],
      },
    };
  }

  private async agentResourceContext(
    binding: ComputeAgentBinding,
  ): Promise<Omit<RuntimeCredentialContext, "transport" | "gatewayPassword"> | undefined> {
    const namespaceId = required(binding.namespace?.id, "Runtime credential Namespace ID");
    const agentId = required(binding.agent?.id, "Runtime credential Agent ID");
    if (binding.agent.namespaceId !== namespaceId) {
      throw new ResourceConflictError("The Agent runtime credential binding is invalid.");
    }
    const { name: namespace, external } = await this.resolveNamespace(namespaceId);
    const observed = await this.getNamespace(namespace);
    if (observed === undefined) {
      return undefined;
    }
    if (observed.status?.phase !== "Active") {
      throw new DependencyUnavailableError(
        "The Agent runtime credential Kubernetes namespace is unavailable.",
      );
    }
    this.verifyNamespaceOwnership(observed, { namespaceId }, external);
    const suffix = sha256Hex(agentId, 12);
    const ownership = { namespaceId, agentId };
    return {
      namespaceId,
      namespace,
      agentId,
      suffix,
      ownership,
    };
  }

  private async readRuntimeCredentialSecret(context: RuntimeCredentialContext): Promise<{
    transport: ManagedKubernetesObject<"Secret"> | undefined;
    gatewayPassword: ManagedKubernetesObject<"Secret"> | undefined;
  }> {
    const read = async (spec: RuntimeCredentialSecretSpec | undefined) => {
      if (spec === undefined) {
        return undefined;
      }
      const secret = await this.runtimeCredentialClusterAccess(
        "get",
        "secrets",
        context.namespace,
        () => this.getOwned("Secret", spec.name, context.namespace, context.ownership),
      );
      if (secret !== undefined) {
        this.requireCompleteRuntimeCredentialSecret(
          secret,
          spec === context.transport ? this.runtimeTransportSecretSpec(spec.name, secret) : spec,
        );
      }
      return secret;
    };
    const transport = await read(context.transport);
    const password = await read(context.gatewayPassword);
    const legacyPassword = transport?.data?.[GATEWAY_PASSWORD_KEY];
    if (
      password !== undefined &&
      legacyPassword !== undefined &&
      password.data?.[GATEWAY_PASSWORD_KEY] !== legacyPassword
    ) {
      throw new ResourceConflictError("The Agent runtime credential sources conflict.");
    }
    return {
      transport,
      gatewayPassword: password ?? (legacyPassword === undefined ? undefined : transport),
    };
  }

  private runtimeTransportSecretSpec(
    name: string,
    secret: ManagedKubernetesObject<"Secret">,
  ): RuntimeCredentialSecretSpec {
    return {
      name,
      keys: Object.hasOwn(asRecord(secret.data) ?? {}, GATEWAY_PASSWORD_KEY)
        ? [AGENT_TRANSPORT_TOKEN_KEY, GATEWAY_PASSWORD_KEY]
        : [AGENT_TRANSPORT_TOKEN_KEY],
    };
  }

  private async ensureLegacyGatewayPassword(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
  ): Promise<void> {
    if (this.options.runtime === undefined) {
      return;
    }
    const ownership = { namespaceId: revision.namespaceId, agentId: revision.agentId };
    const suffix = sha256Hex(revision.agentId, 12);
    const transportName = `${this.options.runtime.transportSecretPrefix}-${suffix}`;
    const transport = await this.getOwned("Secret", transportName, namespace, ownership);
    if (
      transport === undefined ||
      !Object.hasOwn(asRecord(transport.data) ?? {}, GATEWAY_PASSWORD_KEY)
    ) {
      return;
    }
    this.requireCompleteRuntimeCredentialSecret(
      transport,
      this.runtimeTransportSecretSpec(transportName, transport),
    );
    const name = `gateway-password-${suffix}`;
    const existing = await this.getOwned("Secret", name, namespace, ownership);
    if (existing !== undefined) {
      this.requireCompleteRuntimeCredentialSecret(existing, { name, keys: [GATEWAY_PASSWORD_KEY] });
      if (existing.data?.[GATEWAY_PASSWORD_KEY] !== transport.data?.[GATEWAY_PASSWORD_KEY]) {
        throw new ResourceConflictError("The Agent runtime credential sources conflict.");
      }
      return;
    }
    // Preserve the legacy source for an older Gateway that still references it.
    // New templates use the separate password source in either execution mode.
    const clients = await this.clients(namespace.plane);
    try {
      await this.request(
        () =>
          clients.core.createNamespacedSecret({
            namespace: namespace.name,
            body: {
              ...this.manifest("v1", "Secret", name, ownership, namespace),
              type: "Opaque",
              data: { [GATEWAY_PASSWORD_KEY]: transport.data![GATEWAY_PASSWORD_KEY]! },
            },
          }),
        { mutating: true },
      );
    } catch (error) {
      if (numericErrorStatus(error) !== 409) {
        throw error;
      }
      // Another delivery may have created the same source after our read.
      // Accept only the exact-owned password with the same legacy bytes.
      const concurrent = await this.getOwned("Secret", name, namespace, ownership);
      if (concurrent === undefined) {
        throw error;
      }
      this.requireCompleteRuntimeCredentialSecret(concurrent, {
        name,
        keys: [GATEWAY_PASSWORD_KEY],
      });
      if (concurrent.data?.[GATEWAY_PASSWORD_KEY] !== transport.data?.[GATEWAY_PASSWORD_KEY]) {
        throw new ResourceConflictError("The Agent runtime credential sources conflict.");
      }
    }
  }

  private requireCompleteRuntimeCredentialSecret(
    secret: ManagedKubernetesObject<"Secret">,
    spec: RuntimeCredentialSecretSpec,
  ): void {
    if (secret.type !== "Opaque" || secret.immutable === true) {
      throw new ResourceConflictError("The Agent runtime credential Secret is invalid.");
    }
    const data = asRecord(secret.data);
    if (data === undefined) {
      throw new ResourceConflictError("The Agent runtime credential Secret is incomplete.");
    }
    const expected = [...spec.keys].sort();
    const actual = Object.keys(data).sort();
    if (!isDeepStrictEqual(expected, actual)) {
      throw new ResourceConflictError("The Agent runtime credential Secret is incomplete.");
    }
    for (const key of expected) {
      const encoded = data[key];
      if (typeof encoded !== "string") {
        throw new ResourceConflictError("The Agent runtime credential Secret is incomplete.");
      }
      this.decodedRuntimeCredentialBytes(encoded);
    }
  }

  private decodedRuntimeCredentialBytes(encoded: string): Buffer {
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) {
      throw new ResourceConflictError("The Agent runtime credential Secret is invalid.");
    }
    const decoded = Buffer.from(encoded, "base64");
    if (
      decoded.length === 0 ||
      decoded.length > MAX_RUNTIME_CREDENTIAL_BYTES ||
      decoded.toString("base64") !== encoded
    ) {
      throw new ResourceConflictError("The Agent runtime credential Secret is invalid.");
    }
    return decoded;
  }

  private async assertNoAgentRuntimeDeployments(
    context: RuntimeCredentialContext,
    dedicated: boolean,
  ): Promise<void> {
    const targets = dedicated
      ? [(await this.resolveNamespace(context.namespaceId)).name, context.namespace]
      : [context.namespace];
    for (const namespace of targets) {
      const clients = await this.clients(namespace.plane);
      const observed = await this.runtimeCredentialClusterAccess(
        "list",
        "deployments",
        namespace,
        () =>
          this.request(() =>
            clients.apps.listNamespacedDeployment({
              namespace: namespace.name,
              labelSelector: labelsToSelector({
                "openclaw.dev/namespace": context.namespaceId,
                "openclaw.dev/agent": context.agentId,
              }),
              timeoutSeconds: Math.ceil(REQUEST_TIMEOUT_MS / 1000),
            }),
          ),
      );
      if (!Array.isArray(observed?.items)) {
        throw new DependencyUnavailableError("The Agent runtime workload preflight failed.");
      }
      for (const item of observed.items) {
        const deployment = this.listedRuntimeCredentialDeployment(item, namespace);
        this.verifyOwnership(deployment, context.ownership);
      }
      if (observed.items.length > 0) {
        throw new ResourceConflictError("The Agent runtime has already been deployed.");
      }
    }
  }

  private listedRuntimeCredentialDeployment(
    item: unknown,
    namespace: KubernetesNamespaceAddress,
  ): ManagedKubernetesObject<"Deployment"> {
    const record = asRecord(item);
    const metadata = asRecord(record?.metadata);
    const name = metadata?.name;
    if (
      record === undefined ||
      metadata === undefined ||
      record.apiVersion !== "apps/v1" ||
      record.kind !== "Deployment" ||
      typeof name !== "string" ||
      name.length === 0 ||
      metadata.namespace !== namespace.name
    ) {
      throw new ResourceConflictError("The Agent runtime workload preflight conflicted.");
    }
    const spec = asRecord(record.spec);
    const status = asRecord(record.status);
    const labels = this.runtimeCredentialStringMetadata(metadata.labels);
    const annotations = this.runtimeCredentialStringMetadata(metadata.annotations);
    return {
      apiVersion: "apps/v1",
      kind: "Deployment",
      metadata: {
        name,
        namespace: namespace.name,
        ...(typeof metadata.uid === "string" ? { uid: metadata.uid } : {}),
        ...(labels === undefined ? {} : { labels }),
        ...(annotations === undefined ? {} : { annotations }),
      },
      ...(spec === undefined ? {} : { spec }),
      ...(status === undefined ? {} : { status }),
    };
  }

  private runtimeCredentialStringMetadata(value: unknown): Record<string, string> | undefined {
    const record = asRecord(value);
    if (record === undefined) {
      return undefined;
    }
    const result: Record<string, string> = {};
    for (const [key, item] of Object.entries(record)) {
      if (typeof item !== "string") {
        throw new ResourceConflictError("The Agent runtime workload preflight conflicted.");
      }
      result[key] = item;
    }
    return result;
  }

  private async createRuntimeCredentialSecret(
    context: RuntimeCredentialContext,
    spec: RuntimeCredentialSecretSpec,
    values: Readonly<Record<string, string>>,
  ): Promise<void> {
    const clients = await this.clients(context.namespace.plane);
    await this.runtimeCredentialClusterAccess("create", "secrets", context.namespace, () =>
      this.request(
        () =>
          clients.core.createNamespacedSecret({
            namespace: context.namespace.name,
            body: {
              ...this.manifest("v1", "Secret", spec.name, context.ownership, context.namespace),
              type: "Opaque",
              stringData: values,
            },
          }),
        { mutating: true },
      ),
    );
  }

  /**
   * One runtime credential Kubernetes call whose denial an operator fixes with the tenant-api
   * RoleBinding. The typed error names only the fixed operation and the namespace; the
   * cluster's response text never travels with it.
   */
  private async runtimeCredentialClusterAccess<T>(
    verb: RuntimeCredentialsForbiddenByClusterError["verb"],
    resource: RuntimeCredentialsForbiddenByClusterError["resource"],
    namespace: KubernetesNamespaceAddress,
    operation: () => Promise<T>,
  ): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      // A 401 is a rejected API credential, which no RoleBinding fixes; it stays generic.
      if (numericErrorStatus(error) === 403) {
        throw new RuntimeCredentialsForbiddenByClusterError({
          verb,
          resource,
          kubernetesNamespace: namespace.name,
          plane: namespace.plane,
          status: 403,
        });
      }
      throw error;
    }
  }

  private generateRuntimeCredentialToken(): string {
    return randomBytes(32).toString("base64url");
  }

  private runtimeAuditTargetInNamespace(namespace: KubernetesNamespaceAddress) {
    // The chart publishes the listener only on the control cluster.
    return this.options.executionCluster !== undefined && namespace.plane !== "control"
      ? undefined
      : this.gatewayRuntimeAuditTarget;
  }

  private gatewayRuntimeAuditContext(revision: AgentRevision): {
    readonly names: ReturnType<typeof gatewayRuntimeAuditNames>;
    readonly ownership: Ownership;
    readonly scope: GatewayRuntimeAuditGrant;
  } {
    const { id: runtimeSource } = revision.harness;
    if (runtimeSource !== "openclaw" && runtimeSource !== "codex") {
      throw new ConfigurationFailure("The revision uses an unsupported Gateway runtime.");
    }
    return {
      names: gatewayRuntimeAuditNames(revision.agentId, revision.id),
      ownership: {
        namespaceId: revision.namespaceId,
        agentId: revision.agentId,
        revisionId: revision.id,
        servicePrincipalId: revision.servicePrincipalId,
      },
      scope: {
        namespaceId: revision.namespaceId,
        agentId: revision.agentId,
        agentRevisionId: revision.id,
        runtimeSource,
      },
    };
  }

  private async reconcileGatewayRuntimeAuditTransport(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
    managed: GatewayRuntimeAuditTarget,
  ): Promise<void> {
    const { names, ownership, scope } = this.gatewayRuntimeAuditContext(revision);
    await this.reconcile(
      {
        ...this.manifest("v1", "ConfigMap", names.config, ownership, namespace),
        immutable: true,
        data: {
          [RUNTIME_AUDIT_CA_FILE]: managed.caBundle,
          "destination.json": JSON.stringify({
            url: managed.endpoint,
            source: scope.runtimeSource,
            revisionId: revision.id,
          }),
        },
      },
      ownership,
      namespace,
    );
    await this.reconcile(
      {
        ...this.manifest(
          "networking.k8s.io/v1",
          "NetworkPolicy",
          names.policy,
          ownership,
          namespace,
        ),
        spec: {
          podSelector: ordinaryNetworkPolicySelector({
            "openclaw.dev/workload-role": "gateway",
            "openclaw.dev/namespace": revision.namespaceId,
            "openclaw.dev/agent": revision.agentId,
            "openclaw.dev/revision": revision.id,
          }),
          policyTypes: ["Egress"],
          egress: [
            {
              to: [this.peer(managed.peer)],
              ports: [{ protocol: "TCP", port: managed.peer.port }],
            },
          ],
        },
      },
      ownership,
      namespace,
    );
  }

  private async removeGatewayRuntimeAuditTransport(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
  ): Promise<void> {
    const { names, ownership } = this.gatewayRuntimeAuditContext(revision);
    await this.deleteOwnedNamespacedResource("NetworkPolicy", names.policy, ownership, namespace);
    await this.deleteOwnedNamespacedResource("ConfigMap", names.config, ownership, namespace);
  }

  private readGatewayRuntimeAuditCredential(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
    secret: ManagedKubernetesObject<"Secret">,
  ): {
    readonly grant: GatewayRuntimeAuditCredential;
    readonly uid: string;
    readonly replayVerifier: string;
  } {
    const { names, scope } = this.gatewayRuntimeAuditContext(revision);
    const { name, uid, deletionTimestamp } = secret.metadata;
    const encoded = secret.data?.[RUNTIME_AUDIT_TOKEN_KEY];
    const bytes = typeof encoded === "string" ? Buffer.from(encoded, "base64") : undefined;
    const token = bytes?.toString("utf8");
    if (
      secret.apiVersion !== "v1" ||
      secret.type !== "Opaque" ||
      secret.immutable !== true ||
      name !== names.secret ||
      secret.metadata.namespace !== namespace.name ||
      !isNonEmptyString(uid) ||
      deletionTimestamp !== undefined ||
      Object.keys(secret.data ?? {}).length !== 1 ||
      bytes?.toString("base64") !== encoded ||
      token === undefined ||
      !/^[A-Za-z0-9_-]{43}$/u.test(token) ||
      Buffer.from(token, "base64url").toString("base64url") !== token
    ) {
      throw new ResourceConflictError("The Gateway runtime audit Secret is invalid.");
    }
    return {
      grant: {
        ...scope,
        tokenDigest: sha256Hex(token, 64),
      },
      uid,
      replayVerifier: runtimeAuditReplayVerifier(token),
    };
  }

  private async ensureGatewayRuntimeAudit(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
  ): Promise<string | undefined> {
    const target = this.runtimeAuditTargetInNamespace(namespace);
    if (target === undefined || this.options.runtime === undefined) {
      return undefined;
    }
    const enrollment = this.gatewayRuntimeAudit;
    if (enrollment === undefined) {
      throw new ConfigurationFailure("Gateway runtime audit grant enrollment is unavailable.");
    }
    const { names, ownership } = this.gatewayRuntimeAuditContext(revision);
    const read = () => this.getOwned("Secret", names.secret, namespace, ownership);
    let secret = await read();
    if (secret === undefined) {
      const clients = await this.clients(namespace.plane);
      try {
        await this.request(
          () =>
            clients.core.createNamespacedSecret({
              namespace: namespace.name,
              body: {
                ...this.manifest("v1", "Secret", names.secret, ownership, namespace),
                type: "Opaque",
                immutable: true,
                stringData: { [RUNTIME_AUDIT_TOKEN_KEY]: this.generateRuntimeCredentialToken() },
              },
            }),
          { mutating: true },
        );
      } catch (error) {
        this.operationSignal().throwIfAborted();
        const status = numericErrorStatus(error);
        const ambiguous = status === undefined || status === 409 || status === 429 || status >= 500;
        if (!ambiguous || (secret = await read()) === undefined) {
          throw privateWriteFailure("Gateway runtime audit Secret creation is unavailable.", error);
        }
      }
      // The persisted object supplies the winning bytes after a concurrent or uncertain create.
      secret ??= await read();
    }
    if (secret === undefined) {
      throw new DependencyUnavailableError(
        "Kubernetes did not confirm the Gateway runtime audit Secret.",
      );
    }
    this.operationSignal().throwIfAborted();
    const { grant, uid, replayVerifier } = this.readGatewayRuntimeAuditCredential(
      revision,
      namespace,
      secret,
    );
    await this.reconcileGatewayRuntimeAuditTransport(revision, namespace, target);
    this.operationSignal().throwIfAborted();
    await enrollment.register(grant, { endpoint: new URL(target.endpoint).href, replayVerifier });
    return uid;
  }

  private async releaseGatewayRuntimeAudit(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
    lifecycle: "stop" | "retire",
  ): Promise<void> {
    const enrollment = this.gatewayRuntimeAudit;
    if (
      enrollment === undefined ||
      this.options.runtime === undefined ||
      (revision.harness.id !== "openclaw" && revision.harness.id !== "codex")
    ) {
      return;
    }
    const { names, ownership, scope } = this.gatewayRuntimeAuditContext(revision);
    this.operationSignal().throwIfAborted();
    // Always revoke the DB grant first, even if the Secret is missing, terminating, or corrupted.
    await enrollment.remove(scope);
    if (await enrollment.exists(scope)) {
      throw new ResourceConflictError("The Gateway runtime audit grant was registered again.");
    }
    await this.removeGatewayRuntimeAuditTransport(revision, namespace);
    // Stop keeps the credential Secret for restart.
    if (lifecycle === "stop") {
      return;
    }
    const secret = await this.getOwned("Secret", names.secret, namespace, ownership);
    const uid = secret?.metadata.uid;
    if (
      secret === undefined ||
      secret.metadata.deletionTimestamp !== undefined ||
      !isNonEmptyString(uid)
    ) {
      return;
    }
    const clients = await this.clients(namespace.plane);
    try {
      await this.request(
        () =>
          clients.core.deleteNamespacedSecret({
            name: names.secret,
            namespace: namespace.name,
            body: { preconditions: { uid } },
          }),
        { mutating: true },
      );
    } catch (error) {
      if (numericErrorStatus(error) !== 404) {
        throw error;
      }
    }
  }

  private async withRuntimeCredentialErrors<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof ResourceConflictError || error instanceof DependencyUnavailableError) {
        throw error;
      }
      const status = numericErrorStatus(error);
      if (status === 409 || error instanceof OwnershipFailure) {
        throw new ResourceConflictError(
          "The Agent runtime credentials conflict with existing Kubernetes resources.",
        );
      }
      if (status === 401 || status === 403) {
        throw new DependencyUnavailableError(
          "The Kubernetes runtime credential backend is not authorized.",
        );
      }
      throw new DependencyUnavailableError(
        "The Kubernetes runtime credential backend operation failed or its outcome is unknown.",
      );
    }
  }

  private verifyAdoptableNamespace(
    namespace: ManagedKubernetesObject<"Namespace">,
    ownership: Ownership,
  ): boolean {
    const labels = namespace.metadata.labels ?? {};
    const annotations = namespace.metadata.annotations ?? {};
    if (annotations["openclaw.dev/namespace-lifecycle"] !== "external") {
      throw new OwnershipFailure(
        `Existing Kubernetes namespace ${namespace.metadata.name} requires external ownership.`,
      );
    }
    for (const mode of ["enforce", "audit", "warn"]) {
      if (labels[`pod-security.kubernetes.io/${mode}`] !== "restricted") {
        throw new OwnershipFailure(
          `Existing Kubernetes namespace ${namespace.metadata.name} requires restricted Pod Security.`,
        );
      }
    }
    const existingLabel = labels["openclaw.dev/namespace"];
    const existingId = annotations["openclaw.dev/namespace-id"];
    const storageOwner = labels["openclaw.dev/gateway-namespace"];
    // Name the marker that blocks adoption, never its value: that is another tenant's ID.
    const foreignMarker = (
      [
        ["label", "openclaw.dev/namespace", existingLabel],
        ["annotation", "openclaw.dev/namespace-id", existingId],
        ["label", "openclaw.dev/gateway-namespace", storageOwner],
      ] as const
    ).find(([, , value]) => value !== undefined && value !== ownership.namespaceId);
    if (foreignMarker !== undefined) {
      throw new OwnershipFailure(
        `Existing Kubernetes namespace ${namespace.metadata.name} belongs to another tenant: its ${foreignMarker[1]} ${foreignMarker[0]} names a different Namespace.`,
      );
    }
    const hasGatewayMembership = Object.entries(
      this.executionNamespaceGatewayLabels(ownership.namespaceId),
    ).every(([key, value]) => labels[key] === value);
    return (
      existingLabel === ownership.namespaceId &&
      existingId === ownership.namespaceId &&
      hasGatewayMembership
    );
  }

  private async verifyUniqueExistingNamespace(
    name: KubernetesNamespaceAddress,
    ownership: Ownership,
  ): Promise<void> {
    const clients = await this.clients(name.plane);
    const observed = await this.request(() =>
      clients.core.listNamespace({
        labelSelector: `openclaw.dev/namespace=${ownership.namespaceId}`,
        timeoutSeconds: Math.ceil(REQUEST_TIMEOUT_MS / 1000),
      }),
    );
    if (
      !Array.isArray(observed?.items) ||
      observed.items.length > 1 ||
      (observed.items.length === 1 && observed.items[0]?.metadata?.name !== name.name)
    ) {
      throw new OwnershipFailure(
        `Another Kubernetes namespace already claims tenant ${ownership.namespaceId}.`,
      );
    }
  }

  private async claimExistingNamespace(
    namespace: ManagedKubernetesObject<"Namespace">,
    ownership: Ownership,
  ): Promise<void> {
    if (this.verifyAdoptableNamespace(namespace, ownership)) {
      return;
    }
    const resourceVersion = namespace.metadata.resourceVersion;
    if (typeof resourceVersion !== "string" || resourceVersion.length === 0) {
      throw new OwnershipFailure(
        `Existing Kubernetes namespace ${namespace.metadata.name} requires a resource version.`,
      );
    }
    const clients = await this.clients("execution");
    try {
      await this.request(
        () =>
          clients.core.patchNamespace(
            {
              name: namespace.metadata.name,
              body: {
                apiVersion: "v1",
                kind: "Namespace",
                metadata: {
                  name: namespace.metadata.name,
                  resourceVersion,
                  labels: {
                    "openclaw.dev/namespace": ownership.namespaceId,
                    ...this.executionNamespaceGatewayLabels(ownership.namespaceId),
                  },
                  annotations: { "openclaw.dev/namespace-id": ownership.namespaceId },
                },
              },
              fieldManager: FIELD_MANAGER,
              force: false,
            },
            this.patchOptions,
          ),
        { mutating: true },
      );
    } catch (error) {
      if (numericErrorStatus(error) !== 409) {
        throw error;
      }
      const current = await this.getNamespace({
        name: namespace.metadata.name,
        plane: "execution",
      });
      if (current === undefined) {
        throw new OwnershipFailure(
          `Existing Kubernetes namespace ${namespace.metadata.name} does not exist.`,
        );
      }
      if (!this.verifyAdoptableNamespace(current, ownership)) {
        throw error;
      }
    }
    const current = await this.getNamespace({ name: namespace.metadata.name, plane: "execution" });
    if (current === undefined) {
      throw new OwnershipFailure(
        `Existing Kubernetes namespace ${namespace.metadata.name} does not exist.`,
      );
    }
    this.verifyNamespaceOwnership(current, ownership, true);
  }

  private async verifyExistingNetworkPolicies(
    namespace: KubernetesNamespaceAddress,
    ownership: Ownership,
  ): Promise<void> {
    const clients = await this.clients(namespace.plane);
    const observed = asRecord(
      await this.request(() =>
        clients.networking.listNamespacedNetworkPolicy({
          namespace: namespace.name,
          timeoutSeconds: Math.ceil(REQUEST_TIMEOUT_MS / 1000),
        }),
      ),
    );
    if (!Array.isArray(observed?.items)) {
      throw new OwnershipFailure(
        `The existing Kubernetes namespace ${namespace.name} returned invalid NetworkPolicies.`,
      );
    }
    // This is the sealed Namespace initialization gate. If later reconciliation sees
    // Agent-specific policies, stop rather than infer their authority from labels.
    const approved = new Map<string, unknown>();
    if (this.preprovisionedNamespace) {
      for (const policy of this.networkPolicies(ownership, namespace)) {
        approved.set(policy.metadata.name, policy.spec);
      }
      for (const policy of this.preprovisionedNamespace.operatorPolicies) {
        if (approved.has(policy.name)) {
          throw new OwnershipFailure("Operator NetworkPolicy name duplicates an admitted policy.");
        }
        approved.set(policy.name, policy.spec);
      }
    }
    for (const item of observed.items) {
      const policy = asRecord(item);
      const metadata = asRecord(policy?.metadata);
      if (
        policy === undefined ||
        metadata === undefined ||
        typeof metadata.name !== "string" ||
        metadata.name.length === 0 ||
        metadata.namespace !== namespace.name ||
        (policy.kind !== undefined && policy.kind !== "NetworkPolicy")
      ) {
        throw new OwnershipFailure(
          `The existing Kubernetes namespace ${namespace.name} returned an invalid NetworkPolicy.`,
        );
      }
      if (
        this.preprovisionedNamespace &&
        (!approved.has(metadata.name) ||
          !isDeepStrictEqual(
            networkPolicySpecToJson(policy.spec as V1NetworkPolicySpec | undefined),
            networkPolicySpecToJson(approved.get(metadata.name) as V1NetworkPolicySpec | undefined),
          ))
      ) {
        throw new OwnershipFailure(
          "The sealed Namespace contains an undeclared or changed NetworkPolicy.",
        );
      }
      try {
        this.verifyOwnership(
          {
            ...policy,
            apiVersion: typeof policy.apiVersion === "string" ? policy.apiVersion : "v1",
            kind: "NetworkPolicy",
            metadata: { ...metadata, name: metadata.name },
          } as ManagedKubernetesObject<"NetworkPolicy">,
          ownership,
        );
      } catch (error) {
        // A policy left by another tenant is named after that tenant's Agents: omit its name.
        if (error instanceof OwnershipFailure) {
          throw new OwnershipFailure(
            `The existing Kubernetes namespace ${namespace.name} has a NetworkPolicy that this Namespace does not own.`,
          );
        }
        throw error;
      }
    }
  }

  private async deleteOwnedNamespaceResources(
    namespace: KubernetesNamespaceAddress,
    ownership: Ownership,
  ): Promise<boolean> {
    if (!(await this.deleteOrphanedNamespaceObjects(namespace, ownership))) {
      return false;
    }
    const clients = await this.clients(namespace.plane);
    const infrastructure = [
      ["ResourceQuota", "openclaw-quota"],
      ["LimitRange", "openclaw-limits"],
      ["NetworkPolicy", "allow-dns"],
      ["NetworkPolicy", "allow-gateway-ingress"],
      ["NetworkPolicy", "allow-node-gateway"],
      ["NetworkPolicy", "default-deny"],
    ] as const;
    const resources: ManagedKubernetesObject<"ResourceQuota" | "LimitRange" | "NetworkPolicy">[] =
      [];
    for (const [kind, name] of infrastructure) {
      const existing = await this.getOwned(kind, name, namespace, ownership);
      if (existing !== undefined) {
        resources.push(existing);
      }
    }

    for (const resource of resources) {
      const request = {
        name: resource.metadata.name,
        namespace: namespace.name,
        ...(resource.metadata.uid === undefined
          ? {}
          : { body: { preconditions: { uid: resource.metadata.uid } } }),
      };
      try {
        await this.request(
          async () => {
            if (resource.kind === "ResourceQuota") {
              await clients.core.deleteNamespacedResourceQuota(request);
            } else if (resource.kind === "LimitRange") {
              await clients.core.deleteNamespacedLimitRange(request);
            } else {
              await clients.networking.deleteNamespacedNetworkPolicy(request);
            }
          },
          { mutating: true },
        );
      } catch (error) {
        if (numericErrorStatus(error) !== 404) {
          throw error;
        }
      }
      const remaining = await this.getOwned(
        resource.kind,
        resource.metadata.name,
        namespace,
        ownership,
      );
      if (remaining !== undefined) {
        return false;
      }
    }
    return true;
  }

  /**
   * A Secret, Configuration or ServiceAccount credential whose create applied but whose OCC
   * transaction then failed for real (a crash, or an unknown COMMIT outcome that was a failure)
   * leaves an object no record names, and nothing revisits it (finding 1400). A managed namespace
   * takes such orphans with it; an existing one outlives the OCC Namespace. OCC deletes the
   * Namespace only after its Secrets, Configurations, service accounts and Agents are gone, and
   * nothing creates them once it is `deleting`, so every object here that carries this
   * Namespace's full ownership metadata is an orphan. Objects without that exact metadata (the
   * operator's own, another tenant's) are kept. A list or delete error throws, so the teardown
   * never reads as clean; an object that is still present afterwards (a finalizer) makes the
   * caller retry. Secrets are swept only where the worker may list them: the tenant worker role
   * grants Secret `list` only with repository credentials (finding 2201).
   */
  private async deleteOrphanedNamespaceObjects(
    namespace: KubernetesNamespaceAddress,
    ownership: Ownership,
  ): Promise<boolean> {
    const clients = await this.clients(namespace.plane);
    const labelSelector = labelsToSelector({
      "app.kubernetes.io/managed-by": MANAGER,
      "openclaw.dev/namespace": ownership.namespaceId,
    });
    const kinds: readonly ("ConfigMap" | "ServiceAccount" | "Secret")[] =
      this.options.network.repositoryCredentials === undefined
        ? ["ConfigMap", "ServiceAccount"]
        : ["ConfigMap", "ServiceAccount", "Secret"];
    const owned = async (kind: (typeof kinds)[number]) => {
      const request = { namespace: namespace.name, labelSelector };
      const listed = await this.request(() =>
        kind === "ConfigMap"
          ? clients.core.listNamespacedConfigMap(request)
          : kind === "Secret"
            ? clients.core.listNamespacedSecret(request)
            : clients.core.listNamespacedServiceAccount(request),
      );
      const items = completeKubernetesList(listed as { items?: readonly unknown[] });
      const objects: { readonly name: string; readonly uid: string }[] = [];
      // Check every object before deleting one: the selector is advisory to this code.
      for (const item of items) {
        const metadata = asRecord(asRecord(item)?.metadata);
        const labels = asRecord(metadata?.labels);
        const annotations = asRecord(metadata?.annotations);
        if (
          !isNonEmptyString(metadata?.name) ||
          !isNonEmptyString(metadata.uid) ||
          (metadata.namespace !== undefined && metadata.namespace !== namespace.name) ||
          labels?.["app.kubernetes.io/managed-by"] !== MANAGER ||
          labels["openclaw.dev/namespace"] !== ownership.namespaceId
        ) {
          throw new OwnershipFailure(`The Kubernetes ${kind} list is invalid.`);
        }
        // OCE writes the Namespace-ID annotation with the labels; labels alone are not ownership.
        if (annotations?.["openclaw.dev/namespace-id"] === ownership.namespaceId) {
          objects.push({ name: metadata.name, uid: metadata.uid });
        }
      }
      return objects;
    };
    for (const kind of kinds) {
      for (const { name, uid } of await owned(kind)) {
        const request = {
          name,
          namespace: namespace.name,
          body: { preconditions: { uid } },
        };
        try {
          await this.request(
            async () => {
              if (kind === "ConfigMap") {
                await clients.core.deleteNamespacedConfigMap(request);
              } else if (kind === "Secret") {
                await clients.core.deleteNamespacedSecret(request);
              } else {
                await clients.core.deleteNamespacedServiceAccount(request);
              }
            },
            { mutating: true },
          );
        } catch (error) {
          if (numericErrorStatus(error) !== 404) {
            throw error;
          }
        }
      }
      if ((await owned(kind)).length > 0) {
        return false;
      }
    }
    return true;
  }

  private async controlNamespace(namespaceId: string): Promise<KubernetesNamespaceAddress> {
    return this.options.executionCluster === undefined
      ? (await this.resolveNamespace(namespaceId)).name
      : { name: kubernetesGatewayNamespaceName(namespaceId), plane: "control" };
  }

  gatewayVersionImageDigest(namespace?: Readonly<Namespace>): string | undefined {
    const image = this.options.images.gateway;
    if (
      namespace?.existingNamespace !== undefined ||
      this.options.executionCluster !== undefined ||
      this.options.runtime === undefined ||
      !IMMUTABLE_IMAGE_DIGEST.test(image)
    ) {
      return undefined;
    }
    return image.slice(image.lastIndexOf("@") + 1);
  }

  private async gatewayVersionContext(input: {
    readonly namespaceId: string;
    readonly checkId: string;
    readonly signal: AbortSignal;
    readonly placementReceipt?: string;
    readonly creationReceipt?: string;
    readonly recordCreation: (receipt: string | null) => Promise<void>;
    readonly observeOnce?: true;
    readonly released?: ReleasedGatewayInspection;
    readonly beginCreation?: (placementReceipt: string) => Promise<void>;
  }) {
    const { name, external } = await this.resolveNamespace(input.namespaceId);
    if (external || this.options.executionCluster !== undefined) {
      throw new ConfigurationFailure(
        "Gateway version inspection requires managed single-cluster placement.",
      );
    }
    const namespace = await this.getNamespace(name);
    if (!namespace) {
      return undefined;
    }
    this.verifyNamespaceOwnership(namespace, { namespaceId: input.namespaceId }, false);
    const clients = await this.clients(name.plane);
    const placement = async () => {
      const cluster = await this.request(() => clients.core.readNamespace({ name: "kube-system" }));
      const observed = await this.getNamespace(name);
      if (!observed || observed.metadata.uid !== namespace.metadata.uid) {
        throw new OwnershipFailure("Gateway inspection placement changed.");
      }
      this.verifyNamespaceOwnership(observed, { namespaceId: input.namespaceId }, false);
      return createHash("sha256")
        .update(
          JSON.stringify([
            "gateway-version-v1",
            required(cluster.metadata?.uid, "Cluster UID"),
            name.name,
            required(observed.metadata.uid, "Namespace UID"),
          ]),
        )
        .digest("hex");
    };
    const requirePlacement = async (receipt: string | undefined) => {
      if (!receipt || (await placement()) !== receipt) {
        throw new OwnershipFailure("Cannot verify the original Gateway inspection placement.");
      }
    };
    let dispatchPlacement: string | undefined;
    return {
      ...input,
      ...clients,
      requirePlacement,
      recordCreation: async (uid: string | null) => {
        // Recheck after observing the Job: a namesake Namespace could have replaced
        // the one checked at cleanup entry. DELETE is fenced by this observed Job UID.
        if (uid !== null) {
          await requirePlacement(dispatchPlacement ?? input.placementReceipt);
        }
        await input.recordCreation(uid);
      },
      ...(this.options.images.gatewayManifestBase64 === undefined
        ? {}
        : { gatewayManifestBase64: this.options.images.gatewayManifestBase64 }),
      beginCreation: async () => {
        requireGatewayVersionCommissioning();
        if (!input.beginCreation) {
          throw new ConfigurationFailure("Cleanup cannot create inspection Jobs.");
        }
        const receipt = await placement();
        await input.beginCreation(receipt);
        dispatchPlacement = receipt;
      },
      namespace: name.name,
      releaseGate: async (pod: import("@kubernetes/client-node").V1Pod) => {
        requireGatewayVersionCommissioning();
        await requirePlacement(dispatchPlacement);
        await this.request(
          () =>
            clients.core.patchNamespacedPod(
              {
                name: required(pod.metadata?.name, "Inspection Pod name"),
                namespace: name.name,
                body: {
                  metadata: {
                    uid: required(pod.metadata?.uid, "Inspection Pod UID"),
                    resourceVersion: required(
                      pod.metadata?.resourceVersion,
                      "Inspection Pod version",
                    ),
                  },
                  spec: { schedulingGates: [] },
                },
              },
              this.mergePatchOptions,
            ),
          { mutating: true },
        );
      },
      request: <T>(operation: () => Promise<T>, options?: { readonly mutating?: boolean }) =>
        this.request(operation, options),
    };
  }

  async cleanupGatewayVersion(input: {
    readonly namespaceId: string;
    readonly checkId: string;
    readonly signal: AbortSignal;
    readonly placementReceipt?: string;
    readonly creationReceipt?: string;
    readonly observeOnce?: true;
    readonly released?: ReleasedGatewayInspection;
    readonly recordCreation: (receipt: string | null) => Promise<void>;
  }): Promise<void | "pending"> {
    return withComputeAbortSignal(input.signal, async () => {
      const context = await this.gatewayVersionContext(input);
      if (!context) {
        throw new OwnershipFailure("Cannot verify the original Gateway inspection placement.");
      }
      await context.requirePlacement(input.placementReceipt);
      const observation = await cleanupGatewayVersion(context);
      // A pending observation cannot discharge custody either.
      await context.requirePlacement(input.placementReceipt);
      return observation;
    });
  }

  async observeReleasedGatewayVersion(input: {
    readonly namespaceId: string;
    readonly checkId: string;
    readonly signal: AbortSignal;
    readonly placementReceipt: string;
    readonly released: ReleasedGatewayInspection;
  }): Promise<string | "pending"> {
    return withComputeAbortSignal(input.signal, async () => {
      requireGatewayVersionCommissioning();
      if (this.gatewayVersionImageDigest() !== input.released.imageDigest) {
        throw new OwnershipFailure("The inspection image changed.");
      }
      const context = await this.gatewayVersionContext({
        ...input,
        recordCreation: () =>
          Promise.reject(new OwnershipFailure("Observation cannot record a CREATE.")),
      });
      if (!context) {
        throw new OwnershipFailure("Cannot verify the original Gateway inspection placement.");
      }
      await context.requirePlacement(input.placementReceipt);
      const observed = await observeReleasedGatewayVersion(
        context,
        this.options.images.gateway,
        input.released,
      );
      await context.requirePlacement(input.placementReceipt);
      return observed;
    });
  }

  async measureGatewayVersion(input: {
    readonly namespaceId: string;
    readonly checkId: string;
    readonly imageDigest: string;
    readonly prepareReleaseForDeferral?: (released: ReleasedGatewayInspection) => Promise<void>;
    readonly signal: AbortSignal;
    readonly recordCreation: (receipt: string | null) => Promise<void>;
    readonly beginCreation: (placementReceipt: string) => Promise<void>;
  }): Promise<string | ReleasedGatewayInspection> {
    return withComputeAbortSignal(input.signal, async () => {
      // Refuse without touching workload state or invoking any callback. Only
      // the worker can prove non-creation for its specific never-started claim.
      requireGatewayVersionCommissioning();
      let handedOff = false;
      try {
        if (this.gatewayVersionImageDigest() !== input.imageDigest) {
          throw new ConfigurationFailure("The immutable Gateway image changed or is unavailable.");
        }
        const context = await this.gatewayVersionContext(input);
        if (!context) {
          throw new ConfigurationFailure("The Gateway namespace is unavailable.");
        }
        handedOff = true;
        const version = await measureGatewayVersion(
          context,
          this.options.images.gateway,
          input.imageDigest,
          this.options.runtime?.gatewayNodeSelector ?? {},
          input.prepareReleaseForDeferral,
        );
        if (this.gatewayVersionImageDigest() !== input.imageDigest) {
          throw new ConfigurationFailure("The Gateway image changed during inspection.");
        }
        return version;
      } catch (error) {
        if (!handedOff) {
          await input.recordCreation(null);
        }
        throw error;
      }
    });
  }

  private async clients(plane: KubernetesNamespaceAddress["plane"]): Promise<KubernetesApiClients> {
    if (plane === "execution" && this.options.executionCluster !== undefined) {
      this.executionApiClients ??= this.createClients(this.options.executionCluster.authentication);
      return this.executionApiClients;
    }
    this.apiClients ??= this.createClients(this.options.authentication);
    return this.apiClients;
  }

  private async createClients(
    authentication: KubernetesComputeDriverOptions["authentication"],
  ): Promise<KubernetesApiClients> {
    const { sdk, clientConfiguration, server } = await createKubernetesClientConfiguration(
      authentication,
      (message) => new ConfigurationFailure(message),
    );
    this.patchOptions = sdk.setHeaderOptions("Content-Type", APPLY_CONTENT_TYPE);
    this.mergePatchOptions = sdk.setHeaderOptions("Content-Type", MERGE_PATCH_CONTENT_TYPE);
    return {
      version: new sdk.VersionApi(clientConfiguration),
      core: new sdk.CoreV1Api(clientConfiguration),
      apps: new sdk.AppsV1Api(clientConfiguration),
      batch: new sdk.BatchV1Api(clientConfiguration),
      authorization: new sdk.AuthorizationV1Api(clientConfiguration),
      discovery: new sdk.DiscoveryV1Api(clientConfiguration),
      networking: new sdk.NetworkingV1Api(clientConfiguration),
      objects: createKubernetesObjectClient(sdk, clientConfiguration),
      server,
    };
  }

  private async request<T>(
    operation: () => Promise<T>,
    options: { readonly mutating?: boolean } = {},
  ): Promise<T> {
    const ownerSignal = currentComputeAbortSignal();
    let waited = 0;
    for (let attempt = 1; ; attempt += 1) {
      ownerSignal?.throwIfAborted();
      const deadline = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
      const signal =
        ownerSignal === undefined ? deadline : AbortSignal.any([ownerSignal, deadline]);
      try {
        return await withComputeAbortSignal(signal, operation);
      } catch (error) {
        if (ownerSignal?.aborted) {
          throw ownerSignal.reason;
        }
        if (deadline.aborted) {
          throw new KubernetesRequestTimeout("Kubernetes API request timed out.", {
            cause: error,
          });
        }
        const status = numericErrorStatus(error);
        const retryable =
          status === 429 ||
          (status !== undefined && status >= 500) ||
          (status === undefined &&
            !(error instanceof ConfigurationFailure) &&
            !(error instanceof OwnershipFailure));
        if (
          !retryable ||
          options.mutating === true ||
          attempt >= REQUEST_RETRY_ATTEMPTS ||
          waited >= REQUEST_RETRY_BUDGET_MS
        ) {
          throw error;
        }
        const wait = Math.min(
          requestRetryDelay(attempt, status, error),
          REQUEST_RETRY_BUDGET_MS - waited,
        );
        waited += wait;
        await this.waitBeforeRetry(wait, ownerSignal);
      }
    }
  }

  /** Waits before a retry; an owner cancellation ends the wait with its reason. */
  private async waitBeforeRetry(delayMs: number, signal: AbortSignal | undefined): Promise<void> {
    try {
      await delay(delayMs, undefined, { signal });
    } catch (error) {
      throw signal?.aborted === true ? signal.reason : error;
    }
  }

  private operationSignal(): AbortSignal {
    return currentComputeAbortSignal() ?? new AbortController().signal;
  }

  async resolveSandboxNamespace(namespace: Readonly<Namespace>): Promise<Readonly<Namespace>> {
    const placement = await this.resolveNamespace(namespace.id, namespace.existingNamespace);
    if (placement.external && namespace.existingNamespace === undefined) {
      throw new OwnershipFailure(
        `Existing Kubernetes namespace ${placement.name.name} was not explicitly selected.`,
      );
    }
    return Object.freeze({ ...namespace, name: placement.name.name });
  }

  async resolveSandboxNamespaceContext(
    namespace: Readonly<Namespace>,
    signal: AbortSignal,
  ): Promise<SandboxNamespaceContext> {
    signal.throwIfAborted();
    const placement = await this.resolveNamespace(namespace.id, namespace.existingNamespace);
    if (placement.external && namespace.existingNamespace === undefined) {
      throw new OwnershipFailure("An external Kubernetes namespace must be explicitly selected.");
    }
    const { objects: kubernetes } = await this.clients(placement.name.plane);
    signal.throwIfAborted();
    return {
      namespace: Object.freeze({ ...namespace, name: placement.name.name }),
      kubernetes,
      signal,
    };
  }

  private sandboxNamespaceContext(
    namespace: Readonly<Namespace>,
    namespaceName: KubernetesNamespaceAddress,
  ): Promise<SandboxNamespaceContext> {
    return this.clients(namespaceName.plane).then(({ objects: kubernetes }) => ({
      namespace: { ...namespace, name: namespaceName.name },
      kubernetes,
      signal: this.operationSignal(),
    }));
  }

  private sandboxNamespaceForRevision(
    revision: AgentRevision,
    namespaceName: KubernetesNamespaceAddress,
  ): Namespace {
    return {
      id: revision.namespaceId,
      name: namespaceName.name,
      status: "ready",
      createdAt: revision.createdAt,
    };
  }

  /** The profile of the revision's Harness Pod. A SandboxDriver that provisions
   * the Harness fences its egress, so Compute grants that Pod ingress only. */
  private harnessNetworkProfile(revision: AgentRevision): NetworkProfile {
    return revision.harness.mode === "dedicated" &&
      this.sandboxDriverForRevision(revision)?.provisionHarness !== undefined
      ? PROVIDER_FENCED_NETWORK_PROFILE
      : ORDINARY_NETWORK_PROFILE;
  }

  private matchesStagedDriverRegistration(
    revisionDriver: DriverRegistrationRef | undefined,
    { allowConfigurationDrift = false }: { readonly allowConfigurationDrift?: boolean } = {},
  ): boolean {
    const current = this.credentialDeliveryRegistration?.ref;
    if (revisionDriver === undefined || current === undefined) {
      return false;
    }
    if (!allowConfigurationDrift) {
      return isDeepStrictEqual(revisionDriver, current);
    }
    return (
      sameStagedDriverAcrossConfiguration(revisionDriver, current) &&
      this.sandboxDriver?.implementation === revisionDriver.implementation
    );
  }

  private sandboxDriverForRevision(
    revision: AgentRevision,
    options: { readonly allowConfigurationDrift?: boolean } = {},
  ): SandboxDriver | undefined {
    if (revision.sandboxDriverId === undefined) {
      return undefined;
    }
    this.validateHarnessStorage(revision);
    const driver = this.sandboxDriver;
    if (driver === undefined) {
      throw new ConfigurationFailure("AgentRevision requires an unavailable SandboxDriver.");
    }
    if (revision.sandboxDriverId !== driver.id) {
      throw new ConfigurationFailure("AgentRevision is pinned to another SandboxDriver.");
    }
    if (
      revision.credentialDeployment !== undefined &&
      !this.matchesStagedDriverRegistration(revision.credentialDeployment.driver, options)
    ) {
      throw new ConfigurationFailure(
        "AgentRevision is pinned to another staged Driver registration.",
      );
    }
    return driver;
  }

  private harnessForRevision(
    revision: AgentRevision,
    options: { readonly allowConfigurationDrift?: boolean } = {},
  ): HarnessRuntime<ManagedKubernetesObject> {
    return this.sandboxDriverForRevision(revision, options) === undefined
      ? this.nativeHarness
      : this.selectedHarness;
  }

  private harnessWorkloadName(revision: AgentRevision): string {
    return `agent-${sha256Hex(revision.agentId, 12)}-rev-${sha256Hex(revision.id, 12)}`;
  }

  private harnessOwnership(revision: AgentRevision): Ownership {
    return {
      namespaceId: revision.namespaceId,
      agentId: revision.agentId,
      servicePrincipalId: revision.servicePrincipalId,
      revisionId: revision.id,
    };
  }

  private async providerHarnessReady(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
    labels: Readonly<Record<string, string>>,
  ): Promise<boolean> {
    const harness = this.harnessForRevision(revision);
    if (harness.kind !== "sandbox") {
      throw new ConfigurationFailure("Provider Harness readiness requires a provisioning Sandbox.");
    }
    return harness.ready({ revision, namespace }, labels);
  }

  private async providerHarnessPodsReady(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
    labels: Readonly<Record<string, string>>,
  ): Promise<boolean> {
    const clients = await this.clients(namespace.plane);
    const pods = asRecord(
      await this.request(() =>
        clients.core.listNamespacedPod({
          namespace: namespace.name,
          // Observe every Pod the active Agent Service could route to, even if an
          // additional provider requirement label is missing or contradictory.
          labelSelector: labelsToSelector({
            "openclaw.dev/agent": revision.agentId,
            "openclaw.dev/revision": revision.id,
            "openclaw.dev/workload-role": "agent",
          }),
          timeoutSeconds: Math.ceil(REQUEST_TIMEOUT_MS / 1000),
        }),
      ),
    );
    currentComputeAbortSignal()?.throwIfAborted();
    const invalidObservation = () =>
      new Error(
        "The Kubernetes client returned an invalid or incomplete provider Harness Pod list.",
      );
    const listMetadata = asRecord(pods?.metadata);
    if (
      !Array.isArray(pods?.items) ||
      (pods.apiVersion !== undefined && pods.apiVersion !== "v1") ||
      (pods.kind !== undefined && pods.kind !== "PodList") ||
      (pods.metadata !== undefined && listMetadata === undefined) ||
      (listMetadata?.continue !== undefined && listMetadata.continue !== "") ||
      (listMetadata?._continue !== undefined && listMetadata._continue !== "") ||
      (listMetadata?.remainingItemCount !== undefined && listMetadata.remainingItemCount !== 0)
    ) {
      throw invalidObservation();
    }
    let candidates = 0;
    let candidateReady = false;
    // Validate the whole observation before trusting uniqueness, including entries after a Ready Pod.
    for (const item of pods.items) {
      const pod = asRecord(item);
      const metadata = asRecord(pod?.metadata);
      const podLabels = asRecord(metadata?.labels);
      const status = asRecord(pod?.status);
      if (
        pod === undefined ||
        (pod.apiVersion !== undefined && pod.apiVersion !== "v1") ||
        (pod.kind !== undefined && pod.kind !== "Pod") ||
        metadata === undefined ||
        !isNonEmptyString(metadata.name) ||
        !isNonEmptyString(metadata.namespace) ||
        (metadata.labels !== undefined && podLabels === undefined) ||
        Object.values(podLabels ?? {}).some((value) => typeof value !== "string") ||
        (pod.status !== undefined && status === undefined) ||
        (status?.conditions !== undefined && !Array.isArray(status.conditions))
      ) {
        throw invalidObservation();
      }
      const deletedAt = metadata.deletionTimestamp;
      if (deletedAt !== undefined && validKubernetesTime(deletedAt) === undefined) {
        throw invalidObservation();
      }
      const conditionTypes = new Set<string>();
      let ready = false;
      for (const condition of (status?.conditions ?? []) as unknown[]) {
        const observed = asRecord(condition);
        if (
          observed === undefined ||
          !isNonEmptyString(observed.type) ||
          typeof observed.status !== "string" ||
          !["True", "False", "Unknown"].includes(observed.status) ||
          conditionTypes.has(observed.type)
        ) {
          throw invalidObservation();
        }
        conditionTypes.add(observed.type);
        if (observed.type === "Ready") {
          ready = observed.status === "True";
        }
      }
      if (
        metadata.namespace !== namespace.name ||
        deletedAt !== undefined ||
        podLabels?.["openclaw.dev/agent"] !== revision.agentId ||
        podLabels?.["openclaw.dev/revision"] !== revision.id ||
        podLabels?.["openclaw.dev/workload-role"] !== "agent"
      ) {
        continue;
      }
      if (Object.entries(labels).some(([key, value]) => podLabels?.[key] !== value)) {
        throw invalidObservation();
      }
      candidates += 1;
      candidateReady = ready;
    }
    return candidates === 1 && candidateReady;
  }

  private async revisionPods(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
    role: "agent" | "gateway",
  ): Promise<readonly KubernetesRecord[]> {
    const clients = await this.clients(namespace.plane);
    const labels = {
      "openclaw.dev/agent": revision.agentId,
      "openclaw.dev/revision": revision.id,
      "openclaw.dev/workload-role": role,
    };
    const pods = asRecord(
      await this.request(() =>
        clients.core.listNamespacedPod({
          namespace: namespace.name,
          labelSelector: labelsToSelector(labels),
          timeoutSeconds: Math.ceil(REQUEST_TIMEOUT_MS / 1000),
        }),
      ),
    );
    const metadata = asRecord(pods?.metadata);
    if (
      !Array.isArray(pods?.items) ||
      (pods.apiVersion !== undefined && pods.apiVersion !== "v1") ||
      (pods.kind !== undefined && pods.kind !== "PodList") ||
      (pods.metadata !== undefined && metadata === undefined) ||
      (metadata?.continue !== undefined && metadata.continue !== "") ||
      (metadata?._continue !== undefined && metadata._continue !== "") ||
      (metadata?.remainingItemCount !== undefined && metadata.remainingItemCount !== 0)
    ) {
      throw new DependencyUnavailableError("The Kubernetes client returned an invalid Pod list.");
    }
    return Object.freeze(
      pods.items.map((item) => {
        const pod = observedPodMatchingSelector(item, namespace.name, labels);
        if (pod === undefined) {
          throw new DependencyUnavailableError("The Kubernetes client returned an invalid Pod.");
        }
        return pod;
      }),
    );
  }

  private normalizePluginWarnings(
    revision: AgentRevision,
    warnings: readonly unknown[],
  ): readonly PluginDeploymentWarning[] {
    const admitted = statusPluginSelections(revision);
    const byPlugin = new Map<string, PluginDeploymentWarning>();
    for (const warning of warnings) {
      const diagnostic = asRecord(warning);
      if (
        diagnostic === undefined ||
        (diagnostic.code !== "PLUGIN_INSTALL_FAILED" &&
          diagnostic.code !== "PLUGIN_AUTH_REQUIRED") ||
        !isNonEmptyString(diagnostic.pluginId) ||
        !Object.hasOwn(admitted, diagnostic.pluginId)
      ) {
        throw new DependencyUnavailableError("Plugin runtime status returned invalid warnings.");
      }
      if (byPlugin.has(diagnostic.pluginId)) {
        throw new DependencyUnavailableError("Plugin runtime status returned invalid warnings.");
      }
      byPlugin.set(diagnostic.pluginId, {
        code: diagnostic.code,
        pluginId: diagnostic.pluginId,
      });
    }
    return Object.freeze(
      [...byPlugin.values()].sort((a, b) => a.pluginId.localeCompare(b.pluginId)),
    );
  }

  private podContainerId(pod: unknown, container: "agent" | "gateway"): string | undefined {
    const status = asRecord(asRecord(pod)?.status);
    const containerStatus = findContainerStatus(status?.containerStatuses, container);
    return isNonEmptyString(containerStatus?.containerID) ? containerStatus.containerID : undefined;
  }

  private runtimeStatusContainers(revision: AgentRevision): readonly ("agent" | "gateway")[] {
    return revision.harness.mode === "embedded" ? ["gateway"] : ["agent", "gateway"];
  }

  private async runtimeDiagnosticChecks(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
    container: "agent" | "gateway",
  ): Promise<readonly RuntimeDiagnosticCheck[] | undefined> {
    const readback = await this.privateStatusReadback(
      revision,
      namespace,
      container,
      RUNTIME_DIAGNOSTICS_PATH,
    );
    if (readback === undefined) {
      return undefined;
    }
    return this.validRuntimeDiagnosticChecks(readback.status, revision, container, readback.podUid);
  }

  // The status endpoint carries startup failure evidence while the runtime holds startup.
  private async heldRuntimeFailureCheck(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
    container: "agent" | "gateway",
  ): Promise<RuntimeDiagnosticCheck | undefined> {
    const readback = await this.privateStatusReadback(
      revision,
      namespace,
      container,
      RUNTIME_STATUS_PATH,
    );
    if (readback === undefined) {
      return undefined;
    }
    const failure = this.cachedRuntimeFailureEvidence(
      readback.status,
      revision,
      container,
      readback.podUid,
    );
    if (failure === undefined) {
      return undefined;
    }
    // OCC accepts only millisecond UTC timestamps; anything else adds nothing.
    const checkedAt = new Date(failure.checkedAt).toISOString();
    if (!RUNTIME_DIAGNOSTIC_TIMESTAMP.test(checkedAt)) {
      return undefined;
    }
    return {
      component: failure.component,
      check: failure.check,
      state: "failed",
      checkedAt,
      code: failure.code,
    };
  }

  private async privateStatusPod(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
    container: "agent" | "gateway",
    requireReady = false,
  ): Promise<KubernetesRecord | undefined> {
    const pods = (await this.revisionPods(revision, namespace, container)).filter(
      (pod) => asRecord(pod.metadata)?.deletionTimestamp === undefined,
    );
    if (pods.length !== 1) {
      return undefined;
    }
    const pod = pods[0]!;
    if (!requireReady) {
      return pod;
    }
    const status = asRecord(pod.status);
    return status?.phase === "Running" &&
      isNonEmptyString(status.podIP) &&
      this.podContainerId(pod, container) !== undefined &&
      findContainerStatus(status.containerStatuses, container)?.ready === true &&
      Array.isArray(status.conditions) &&
      status.conditions.some((condition: unknown) => {
        const value = asRecord(condition);
        return value?.type === "Ready" && value.status === "True";
      })
      ? pod
      : undefined;
  }

  private samePrivateStatusPod(
    before: KubernetesRecord,
    after: KubernetesRecord | undefined,
    container: "agent" | "gateway",
  ): boolean {
    const original = asRecord(before.metadata);
    const current = asRecord(after?.metadata);
    return (
      current !== undefined &&
      isNonEmptyString(original?.name) &&
      isNonEmptyString(original.uid) &&
      current.name === original.name &&
      current.uid === original.uid &&
      this.podContainerId(after, container) === this.podContainerId(before, container)
    );
  }

  private async privateStatusReadback(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
    container: "agent" | "gateway",
    path: PrivateStatusPath,
  ): Promise<PrivateStatusReadback | undefined> {
    // A provider-fenced Harness admits only its Gateway's transport (the status proxy
    // policy selects ordinary Pods, and the provider's own fence denies the API server),
    // so a Pod proxy read could never answer: report no status without the round-trip.
    // Checked without harnessNetworkProfile, which throws for a revision pinned to an
    // unavailable SandboxDriver: such a revision keeps the read it had.
    if (
      container === "agent" &&
      revision.harness.mode === "dedicated" &&
      revision.sandboxDriverId !== undefined &&
      this.sandboxDriver?.id === revision.sandboxDriverId &&
      this.sandboxDriver.provisionHarness !== undefined
    ) {
      return undefined;
    }
    namespace = container === "gateway" ? this.gatewayNamespace(revision, namespace) : namespace;
    const pod = await this.privateStatusPod(revision, namespace, container);
    if (pod === undefined) {
      return undefined;
    }
    const status = await this.readPrivatePodStatus(namespace, container, path, pod);
    if (status === undefined) {
      return undefined;
    }
    const current = await this.privateStatusPod(revision, namespace, container);
    return this.samePrivateStatusPod(pod, current, container) ? status : undefined;
  }

  private async readPrivatePodStatus(
    namespace: KubernetesNamespaceAddress,
    container: "agent" | "gateway",
    path: PrivateStatusPath,
    pod: KubernetesRecord,
  ): Promise<PrivateStatusReadback | undefined> {
    const metadata = asRecord(pod.metadata);
    const podName = metadata?.name;
    const podUid = metadata?.uid;
    if (!isNonEmptyString(podName) || !isNonEmptyString(podUid)) {
      return undefined;
    }
    // A replacement Pod can still be Pending with no IP while the Deployment
    // reports the old one ready; the apiserver refuses to proxy to it (400).
    const podStatus = asRecord(pod.status);
    if (podStatus?.phase !== "Running" || !isNonEmptyString(podStatus.podIP)) {
      return undefined;
    }
    const containerId = this.podContainerId(pod, container);
    const clients = await this.clients(namespace.plane);
    const response = await readPrivateStatusProxy(
      clients.core,
      (operation) => this.request(operation),
      { namespace: namespace.name, podName, container, path },
    );
    if (response === undefined) {
      return undefined;
    }
    return { status: response.body, podUid, containerId };
  }

  private validRuntimeDiagnosticChecks(
    value: unknown,
    revision: AgentRevision,
    container: "agent" | "gateway",
    podUid: string,
  ): readonly RuntimeDiagnosticCheck[] {
    const status = asRecord(value);
    if (
      status === undefined ||
      status.revisionId !== revision.id ||
      status.container !== container ||
      status.podUid !== podUid ||
      !this.validIsoTimestamp(status.observedAt) ||
      !Array.isArray(status.checks) ||
      status.checks.length > 32
    ) {
      throw new DependencyUnavailableError("Runtime status returned invalid data.");
    }
    return Object.freeze(status.checks.map((check) => this.validRuntimeDiagnosticCheck(check)));
  }

  private validRuntimeDiagnosticCheck(value: unknown): RuntimeDiagnosticCheck {
    const check = asRecord(value);
    const state = check?.state;
    const checkedAt = check?.checkedAt;
    if (
      check === undefined ||
      !this.validRuntimeStatusIdentifier(check.component) ||
      !this.validRuntimeStatusIdentifier(check.check) ||
      !this.validRuntimeDiagnosticState(state) ||
      (checkedAt !== null &&
        (typeof checkedAt !== "string" || !this.validIsoTimestamp(checkedAt))) ||
      (check.code !== undefined && !this.validRuntimeStatusIdentifier(check.code))
    ) {
      throw new DependencyUnavailableError("Runtime status returned invalid diagnostic data.");
    }
    return {
      component: check.component,
      check: check.check,
      state,
      checkedAt,
      ...(check.code === undefined ? {} : { code: check.code }),
    };
  }

  private validRuntimeDiagnosticState(value: unknown): value is RuntimeDiagnosticState {
    return value === "succeeded" || value === "failed" || value === "unknown";
  }

  private runtimeFailureEvidence(value: unknown): RuntimeFailureEvidence | undefined {
    if (value === undefined) {
      return undefined;
    }
    const failed = asRecord(value);
    if (
      failed === undefined ||
      !this.validRuntimeStatusIdentifier(failed.component) ||
      !this.validRuntimeStatusIdentifier(failed.check) ||
      !this.validRuntimeStatusIdentifier(failed.code) ||
      !this.validIsoTimestamp(failed.checkedAt)
    ) {
      throw new DependencyUnavailableError("Runtime failure status returned invalid data.");
    }
    // The runtime classifies a failed model probe from a closed vocabulary. A
    // cause outside it is dropped rather than trusted; the failure code stays.
    const cause =
      failed.code === "MODEL_PROBE_FAILED" ? runtimeFailureCause(failed.cause) : undefined;
    return Object.freeze({
      component: failed.component,
      check: failed.check,
      checkedAt: failed.checkedAt,
      code: failed.code,
      ...(cause === undefined ? {} : { cause }),
    });
  }

  private validRuntimeStatusIdentifier(value: unknown): value is string {
    return typeof value === "string" && RUNTIME_STATUS_IDENTIFIER.test(value);
  }

  // When a terminated container instance finished, else now: the kubelet's time as served, or
  // as the SDK decodes it into a Date.
  private terminatedAt(terminated: Record<string, unknown>): string {
    return typeof terminated.finishedAt === "string" &&
      this.validIsoTimestamp(terminated.finishedAt)
      ? terminated.finishedAt
      : (validKubernetesTime(terminated.finishedAt) ?? new Date().toISOString());
  }

  private validIsoTimestamp(value: unknown): value is string {
    if (typeof value !== "string") {
      return false;
    }
    const canonical = RUNTIME_DIAGNOSTIC_TIMESTAMP.test(value)
      ? value
      : value.replace(/Z$/u, ".000Z");
    if (!RUNTIME_DIAGNOSTIC_TIMESTAMP.test(canonical)) {
      return false;
    }
    const parsed = new Date(value);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString() === canonical;
  }

  private cachedRuntimeFailureEvidence(
    value: unknown,
    revision: AgentRevision,
    container: "agent" | "gateway",
    podUid: string,
  ): RuntimeFailureEvidence | undefined {
    const status = asRecord(value);
    if (
      status === undefined ||
      status.revisionId !== revision.id ||
      status.container !== container ||
      status.podUid !== podUid
    ) {
      throw new DependencyUnavailableError("Runtime failure status returned invalid data.");
    }
    return this.runtimeFailureEvidence(status.runtimeFailure);
  }

  private async safeRuntimeFailureObservation(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
    workspaceSetup = false,
  ): Promise<RuntimeFailureEvidence | undefined> {
    if (this.options.runtime === undefined) {
      return undefined;
    }
    const ownerSignal = currentComputeAbortSignal();
    try {
      if (workspaceSetup) {
        const component = revision.harness.mode === "embedded" ? "gateway" : "agent";
        const pods = await this.revisionPods(revision, namespace, component);
        for (const pod of pods) {
          if (asRecord(pod.metadata)?.deletionTimestamp !== undefined) {
            continue;
          }
          const status = asRecord(pod.status);
          const initialized = findContainerStatus(
            status?.initContainerStatuses,
            "initialize-workspace",
          );
          const state = asRecord(initialized?.state);
          const terminated =
            asRecord(state?.terminated) ??
            (state?.waiting === undefined
              ? undefined
              : asRecord(asRecord(initialized?.lastState)?.terminated));
          if (typeof terminated?.exitCode === "number" && terminated.exitCode !== 0) {
            const checkedAt = this.terminatedAt(terminated);
            // The kubelet restarts a failed init container (these Pods restart Always), which
            // can pass after an I/O or native setup failure. A refusal fails every restart the
            // same way (finding 1677).
            return terminated.exitCode === WORKSPACE_SETUP_REFUSED_EXIT_STATUS
              ? { component, check: "workspace-setup", code: "WORKSPACE_SETUP_REFUSED", checkedAt }
              : { component, check: "workspace-setup", code: "WORKSPACE_SETUP_FAILED", checkedAt };
          }
        }
      }
      for (const container of this.runtimeStatusContainers(revision)) {
        const readback = await this.privateStatusReadback(
          revision,
          namespace,
          container,
          RUNTIME_STATUS_PATH,
        );
        if (readback === undefined) {
          continue;
        }
        const failure = this.cachedRuntimeFailureEvidence(
          readback.status,
          revision,
          container,
          readback.podUid,
        );
        if (failure !== undefined) {
          return failure;
        }
      }
    } catch {
      if (ownerSignal?.aborted) {
        throw ownerSignal.reason;
      }
    }
    // A crash-looping container serves no status, so a failed status read cannot hide it.
    return await this.safeCrashLoopObservation(revision, namespace);
  }

  // Evidence for a runtime container the kubelet keeps restarting after unexplained exits
  // (finding 3041): on a live Pod of this revision, the role's own container (the Gateway, or
  // a Harness that runs in a Deployment) waits in CrashLoopBackOff after CRASH_LOOP_EXITS
  // consecutive unexplained exits. Init containers and sidecars never count. The Gateway
  // wrapper exits DELIBERATE_RESTART_EXIT_STATUS when it stops its container on purpose,
  // which keeps the wait and clears its count, and states the count in its termination
  // message. Without one (a Pod from before the count), the restart count plus one stands
  // in. No Harness wrapper restarts on purpose, so each of its restarts follows an
  // unexplained exit. Like failure evidence, an unavailable observation reports nothing.
  private async safeCrashLoopObservation(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
  ): Promise<RuntimeFailureEvidence | undefined> {
    const ownerSignal = currentComputeAbortSignal();
    try {
      const roles = this.runtimeStatusContainers(revision).filter(
        (role) =>
          role === "gateway" ||
          this.sandboxDriverForRevision(revision)?.provisionHarness === undefined,
      );
      for (const role of roles) {
        const target = role === "gateway" ? this.gatewayNamespace(revision, namespace) : namespace;
        for (const pod of await this.revisionPods(revision, target, role)) {
          if (asRecord(pod.metadata)?.deletionTimestamp !== undefined) {
            continue;
          }
          const statuses = asRecord(pod.status)?.containerStatuses;
          const status = findContainerStatus(statuses, role);
          const terminated = asRecord(asRecord(status?.lastState)?.terminated);
          const exits =
            (role === "gateway" ? unexplainedExitCount(terminated?.message) : undefined) ??
            (typeof status?.restartCount === "number" ? status.restartCount + 1 : undefined);
          if (
            asRecord(asRecord(status?.state)?.waiting)?.reason === "CrashLoopBackOff" &&
            typeof exits === "number" &&
            exits >= CRASH_LOOP_EXITS &&
            typeof terminated?.exitCode === "number" &&
            !(role === "gateway" && terminated.exitCode === DELIBERATE_RESTART_EXIT_STATUS)
          ) {
            const checkedAt = this.terminatedAt(terminated);
            return { component: role, check: "crash-loop", code: "UNAVAILABLE", checkedAt };
          }
        }
      }
      return undefined;
    } catch {
      if (ownerSignal?.aborted) {
        throw ownerSignal.reason;
      }
      return undefined;
    }
  }

  // WORKLOAD_UNSCHEDULABLE when a live Pod of this revision is unschedulable
  // (PodScheduled False, reason Unschedulable), for example for want of node memory;
  // otherwise WORKLOAD_IMAGE_PULL_FAILED when a live Pod's container or init container
  // waits on ErrImagePull or ImagePullBackOff. Like failure evidence, an unavailable
  // observation reports nothing.
  private async safePodPendingObservation(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
  ): Promise<"WORKLOAD_UNSCHEDULABLE" | "WORKLOAD_IMAGE_PULL_FAILED" | undefined> {
    const ownerSignal = currentComputeAbortSignal();
    let imagePullFailed = false;
    try {
      for (const role of this.runtimeStatusContainers(revision)) {
        const target = role === "gateway" ? this.gatewayNamespace(revision, namespace) : namespace;
        for (const pod of await this.revisionPods(revision, target, role)) {
          if (asRecord(pod.metadata)?.deletionTimestamp !== undefined) {
            continue;
          }
          const conditions = asRecord(pod.status)?.conditions;
          if (
            Array.isArray(conditions) &&
            conditions.some((item) => {
              const condition = asRecord(item);
              return (
                condition?.type === "PodScheduled" &&
                condition.status === "False" &&
                condition.reason === "Unschedulable"
              );
            })
          ) {
            return "WORKLOAD_UNSCHEDULABLE";
          }
          imagePullFailed ||= podWaitsOnImagePull(pod);
        }
      }
      return imagePullFailed ? "WORKLOAD_IMAGE_PULL_FAILED" : undefined;
    } catch {
      if (ownerSignal?.aborted) {
        throw ownerSignal.reason;
      }
      return undefined;
    }
  }

  // True when one of this revision's Deployments cannot create a Pod because a
  // ResourceQuota on its Namespace has no Pods left. The Deployment controller copies
  // the ReplicaSet's ReplicaFailure condition (reason FailedCreate, the quota refusal as
  // its message) onto the Deployment, so this reads Deployments, never ReplicaSets.
  // The message is the first refusal since the last successful create, and the next
  // create can wait up to 1000 s of backoff, so it can outlive the full quota or hide a
  // later refusal for CPU or memory (finding 1623). The named quota's status must still
  // show every Pod used. Like failure evidence, an unavailable observation reports nothing.
  private async safePodQuotaObservation(
    deployments: readonly {
      readonly name: string;
      readonly namespace: KubernetesNamespaceAddress;
      readonly ownership: Ownership;
    }[],
  ): Promise<boolean> {
    const ownerSignal = currentComputeAbortSignal();
    // Both Deployments usually name the same quota; read each quota once.
    const checkedQuotas = new Set<string>();
    for (const { name, namespace, ownership } of deployments) {
      let conditions: unknown;
      try {
        conditions = (await this.getOwned("Deployment", name, namespace, ownership))?.status
          ?.conditions;
      } catch {
        if (ownerSignal?.aborted) {
          throw ownerSignal.reason;
        }
        // One unreadable Deployment does not hide the other's refusal.
        continue;
      }
      const quotaNames = new Set<string>();
      for (const item of Array.isArray(conditions) ? conditions : []) {
        const condition = asRecord(item);
        const quotaName =
          condition?.type === "ReplicaFailure" &&
          condition.status === "True" &&
          condition.reason === "FailedCreate"
            ? podQuotaRefusal(condition.message)
            : undefined;
        if (quotaName !== undefined) {
          quotaNames.add(quotaName);
        }
      }
      for (const quotaName of quotaNames) {
        const quotaKey = JSON.stringify([namespace.plane, namespace.name, quotaName]);
        if (checkedQuotas.has(quotaKey)) {
          continue;
        }
        checkedQuotas.add(quotaKey);
        try {
          // The quota may be an administrator's, so its ownership is not checked.
          if (podQuotaFull(await this.get("ResourceQuota", quotaName, namespace))) {
            return true;
          }
        } catch {
          if (ownerSignal?.aborted) {
            throw ownerSignal.reason;
          }
        }
      }
    }
    return false;
  }

  private async pluginRuntimeStatus(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
    container: "agent" | "gateway",
    expectedWarnings?: readonly PluginDeploymentWarning[],
  ): Promise<PluginRuntimeStatus | undefined> {
    const readback = await this.privateStatusReadback(
      revision,
      namespace,
      container,
      PLUGIN_RUNTIME_STATUS_PATH,
    );
    if (readback === undefined) {
      return undefined;
    }
    const status = asRecord(readback.status);
    const podUid = readback.podUid;
    if (
      status === undefined ||
      status.revisionId !== revision.id ||
      status.container !== container ||
      status.podUid !== podUid ||
      !isNonEmptyString(status.startupId) ||
      (status.phase !== "starting" && status.phase !== "ready") ||
      !Array.isArray(status.successfulPluginIds) ||
      status.successfulPluginIds.some((pluginId) => !isNonEmptyString(pluginId)) ||
      !Array.isArray(status.failures)
    ) {
      throw new DependencyUnavailableError("Plugin runtime status returned invalid data.");
    }
    if (status.phase !== "ready") {
      return undefined;
    }
    const failures = this.normalizePluginWarnings(revision, status.failures);
    const failurePluginIds = new Set(failures.map((failure) => failure.pluginId));
    const admitted = statusPluginSelections(revision);
    const reportedSuccessfulPluginIds = status.successfulPluginIds as readonly string[];
    const successfulPluginIds = [...new Set(reportedSuccessfulPluginIds)];
    const enabledPluginIds = new Set(
      Object.entries(admitted)
        .filter(([, selection]) => selection.enabled)
        .map(([pluginId]) => pluginId),
    );
    if (
      successfulPluginIds.length !== reportedSuccessfulPluginIds.length ||
      successfulPluginIds.some(
        (pluginId) => !Object.hasOwn(admitted, pluginId) || failurePluginIds.has(pluginId),
      ) ||
      failures.some((failure) => !enabledPluginIds.has(failure.pluginId)) ||
      successfulPluginIds.some((pluginId) => !enabledPluginIds.has(pluginId)) ||
      successfulPluginIds.length + failures.length !== enabledPluginIds.size
    ) {
      throw new DependencyUnavailableError("Plugin runtime status returned invalid data.");
    }
    if (expectedWarnings !== undefined) {
      const expected = this.normalizePluginWarnings(revision, expectedWarnings);
      if (!isDeepStrictEqual(failures, expected)) {
        return undefined;
      }
    }
    return {
      revisionId: revision.id,
      container,
      startupId: status.startupId as string,
      podUid,
      phase: "ready",
      successfulPluginIds,
      failures,
    };
  }

  private harnessLaunch(input: {
    readonly name: string;
    readonly ownership: Ownership;
    readonly image: string;
    readonly serviceAccountName: string;
    readonly environment: Readonly<Record<string, string>>;
    readonly loggingLevel: LoggingLevel;
    readonly auth: PreparedHarnessAuth;
    readonly pluginRuntime?: PluginRuntimeSnapshot | undefined;
    readonly pluginWarnings?: readonly PluginDeploymentWarning[] | undefined;
    readonly workspaceSetup?: WorkspaceSetup | undefined;
    readonly repositoryMaterial?: ResolvedRepositoryMaterialSpec | undefined;
    readonly program: HarnessProgram;
    readonly owner: HarnessOwner;
    readonly node?: HarnessNode | undefined;
  }): HarnessLaunchDescription {
    const { ownership, auth, program, node, workspaceSetup, repositoryMaterial } = input;
    const providerOwned = input.owner === "sandbox";
    const codex = program.kind === "codex-app-server";
    const agentId = required(ownership.agentId, "Harness Agent ID");
    const environment: SandboxEnvironmentVariable[] = [];
    let inlineMcp = false;
    if (input.pluginRuntime?.deployment) {
      const packages = managedRuntimePackages(input.pluginRuntime.deployment, "harness");
      inlineMcp = packages.some((entry) => "kind" in entry && entry.kind === "imported-mcp");
      if (packages.length > 0) {
        environment.push({ name: MANAGED_PLUGIN_ENVIRONMENT, value: JSON.stringify(packages) });
      }
    }
    if (input.pluginRuntime?.runtime.kind === "codex" && this.options.runtime !== undefined) {
      environment.push(
        {
          name: PLUGIN_RUNTIME_MANIFEST_ENVIRONMENT,
          value: `${PLUGIN_RUNTIME_DIRECTORY}/${PLUGIN_RUNTIME_MANIFEST}`,
        },
        {
          name: PLUGIN_RUNTIME_CODEX_CONFIG_ENVIRONMENT,
          value: `${PLUGIN_RUNTIME_DIRECTORY}/${PLUGIN_RUNTIME_CODEX_CONFIG}`,
        },
        { name: PLUGIN_RUNTIME_READY_MARKER_ENVIRONMENT, value: PLUGIN_RUNTIME_READY_MARKER },
      );
    }
    if (
      input.pluginRuntime?.runtime.kind === "codex" &&
      this.options.runtime !== undefined &&
      this.sandboxDriver?.implementation !== "strands-box" &&
      !auth.environment.some(({ name }) => name === APP_TOKEN_SHA) &&
      Object.values(input.pluginRuntime.runtime.selections).some((selection) => selection.enabled)
    ) {
      environment.push(
        { name: "OPENCLAW_PLUGIN_STATUS_CONTAINER", value: "agent" },
        { name: "OPENCLAW_PLUGIN_STATUS_PORT", value: String(PLUGIN_RUNTIME_STATUS_PORT) },
      );
      if (input.pluginWarnings !== undefined && input.pluginWarnings.length > 0) {
        environment.push({
          name: "OPENCLAW_PLUGIN_FAILURES_JSON",
          value: JSON.stringify(input.pluginWarnings),
        });
      }
    }
    environment.push(
      ...Object.entries(input.environment).map(([name, value]) => ({ name, value })),
      { name: "LOG_FORMAT", value: "json" },
      ...(codex ? [{ name: "RUST_LOG", value: `${input.loggingLevel},codex_otel=off` }] : []),
    );
    if (this.options.runtime !== undefined) {
      if (codex && !auth.environment.some(({ name }) => name === APP_TOKEN_SHA)) {
        environment.push({
          name: "APP_SERVER_TOKEN",
          valueFrom: {
            secretKeyRef: {
              name: this.harnessSecretsName(
                agentId,
                required(ownership.revisionId, "Harness revision ID"),
              ),
              key: AGENT_TRANSPORT_TOKEN_KEY,
            },
          },
        });
      }
      environment.push(
        { name: "HOME", value: HARNESS_HOME },
        { name: "OPENCLAW_WORKSPACE_DIR", value: "/home/node/workspace" },
        {
          name: "PATH",
          value: `${repositoryMaterial === undefined ? "" : `${REPOSITORY_CLIENT_BIN}:`}/app/node_modules/.bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
        },
      );
      if (codex) {
        environment.push(
          { name: "APP_SERVER_PORT", value: String(AGENT_TRANSPORT_PORT) },
          { name: "CODEX_HOME", value: "/home/node/.codex" },
        );
      } else {
        environment.push({
          name: "OPENCLAW_NATIVE_INFERENCE_CONFIG",
          value: program.configuration,
        });
        if (providerOwned) {
          environment.push({ name: "APP_SERVER_PORT", value: String(AGENT_TRANSPORT_PORT) });
        }
      }
    }
    environment.push(...this.sandboxEnvironmentVariables(auth.environment));
    environment.push(...repositoryBrokerCaVariables(environment, repositoryMaterial));
    if (this.options.executionCluster !== undefined) {
      environment.push({ name: "OPENCLAW_REMOTE_PLUGIN_STATUS", value: "true" });
    }
    if (providerOwned && node !== undefined) {
      environment.push(...node.environment);
    }
    this.requireDistinctEnvironment(environment);
    const projected = this.options.servicePrincipalCredentials;
    return {
      image: input.image,
      loginMode: auth.loginMode,
      command: this.options.runtime === undefined ? [] : harnessCommand(input, inlineMcp),
      retainedDirectories:
        providerOwned && node !== undefined
          ? [...HARNESS_RETAINED_DIRECTORIES, node.directory]
          : HARNESS_RETAINED_DIRECTORIES,
      ...(projected.mode !== "projectedServiceAccountToken"
        ? {}
        : {
            workloadIdentity: {
              serviceAccountName: input.serviceAccountName,
              token: {
                audience: projected.audience,
                expirationSeconds: projected.expirationSeconds,
                mountPath: TOKEN_PATH,
                path: "token",
                readOnly: true as const,
              },
            },
          }),
      ...(workspaceSetup === undefined
        ? {}
        : {
            workspaceSetup: {
              id: workspaceSetup.id,
              ...(workspaceSetup.defaultsId === undefined
                ? {}
                : { defaultsId: workspaceSetup.defaultsId }),
              secretKeyRef: {
                name: this.workspaceSetupSecretName(workspaceSetup.agentId),
                key: "setup.json",
              },
            },
          }),
      environment,
      files: providerOwned ? this.sandboxWorkloadFiles(input.pluginRuntime) : [],
      credentialAttachments: [],
      labels: {
        ...this.ownershipMetadata(ownership).labels,
        "app.kubernetes.io/name": input.name,
        "openclaw.dev/workload-role": "agent",
        [NETWORK_PROFILE_LABEL]: providerOwned
          ? PROVIDER_FENCED_NETWORK_PROFILE
          : ORDINARY_NETWORK_PROFILE,
      },
    };
  }

  private requireDistinctEnvironment(environment: readonly { readonly name: string }[]): void {
    const names = new Set<string>();
    for (const variable of environment) {
      if (names.has(variable.name)) {
        throw new ConfigurationFailure(
          `Workload environment variable ${variable.name} is duplicated.`,
        );
      }
      names.add(variable.name);
    }
  }

  private sandboxRequirements(
    launch: HarnessLaunchDescription,
    agentId: string,
    scratch?: KubernetesScratchVolume,
  ): HarnessWorkloadRequirements {
    if (launch.command.length === 0) {
      throw new ConfigurationFailure("Dedicated Harness command must be explicit.");
    }
    const fileEnvironment = new Set(launch.files.map((file) => file.environmentVariable));
    return {
      ...launch,
      environment: launch.environment.filter(({ name }) => !fileEnvironment.has(name)),
      credentialAttachments: [],
      workspaceMounts: [
        ...this.selectedHarness.workspace.mounts(launch, agentId),
        ...(scratch === undefined
          ? []
          : [
              {
                claimName: scratch.claimName,
                mountPath: "/sandbox/scratch",
                subPath: "scratch",
                readOnly: false,
              },
            ]),
      ],
    };
  }

  private sandboxWorkloadFiles(
    pluginRuntime: PluginRuntimeSnapshot | undefined,
  ): readonly SandboxWorkloadFile[] {
    if (pluginRuntime === undefined) {
      return [];
    }
    const { runtime } = pluginRuntime;
    const selectedIds = Object.keys(runtime.selections);
    if (
      runtime.kind === "openclaw" &&
      selectedIds.length > 0 &&
      selectedIds.every(isManagedPluginId)
    ) {
      return []; // Managed packages use the dedicated plugin payload.
    }
    const data = pluginRuntimeFiles(pluginRuntime, "sandbox");
    const environment = new Map([
      [PLUGIN_RUNTIME_MANIFEST, PLUGIN_RUNTIME_MANIFEST_ENVIRONMENT],
      [PLUGIN_RUNTIME_CODEX_CONFIG, PLUGIN_RUNTIME_CODEX_CONFIG_ENVIRONMENT],
    ]);
    return Object.freeze(
      Object.entries(data).map(([name, content]) => {
        const environmentVariable = environment.get(name);
        if (environmentVariable === undefined) {
          throw new ConfigurationFailure(`Sandbox workload file ${name} is unsupported.`);
        }
        return Object.freeze({ name, content, environmentVariable });
      }),
    );
  }

  // Node identity belongs to the Agent and its Harness kind, not the revision.
  // OpenClaw never rewrites a session's recorded device, so a replacement must
  // reconnect as the same device. Dedicated predecessors are stopped, and their
  // Pods gone, before a successor is prepared, so one Harness holds it at a time.
  private workspaceNodeName(revision: {
    readonly agentId: string;
    readonly harness: { readonly id: string };
  }): string {
    if (!WORKSPACE_NODE_HARNESS_IDS.includes(revision.harness.id)) {
      throw new ConfigurationFailure(
        "Workspace nodes are limited to Codex and OpenClaw Harnesses.",
      );
    }
    return `workspace-node-${sha256Hex(revision.agentId, 12)}-${sha256Hex(`harness:${revision.harness.id}`, 12)}`;
  }

  // Before Agent scoping, each revision enrolled its own node Secret. Remove
  // one left by an upgraded installation when that revision retires.
  private async retireLegacyWorkspaceNode(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
  ): Promise<void> {
    // Revision-scoped Secrets existed only for routed dedicated Harnesses.
    if (
      this.nodeEnrollment === undefined ||
      this.options.runtime === undefined ||
      this.options.gatewayRouting === undefined ||
      revision.harness.mode !== "dedicated"
    ) {
      return;
    }
    await this.deleteOwnedNamespacedResource(
      "Secret",
      `workspace-node-${sha256Hex(revision.agentId, 12)}-${sha256Hex(revision.id, 12)}`,
      this.pluginRuntimeOwnership(revision),
      namespace,
    );
  }

  private workspaceNodeOwnership(revision: AgentRevision): Ownership {
    return { namespaceId: revision.namespaceId, agentId: revision.agentId };
  }

  private async deleteWorkspaceNodes(
    agentId: string,
    ownership: Ownership,
    namespace: KubernetesNamespaceAddress,
  ): Promise<void> {
    for (const id of WORKSPACE_NODE_HARNESS_IDS) {
      await this.deleteOwnedNamespacedResource(
        "Secret",
        this.workspaceNodeName({ agentId, harness: { id } }),
        ownership,
        namespace,
      );
    }
  }

  // The node wiring a Harness template carries. It depends only on the Agent
  // and the controller trust bundle, never on the setup Secret, so a
  // file-delivered Harness renders the same template before and after enrollment.
  private async workspaceNodeWiring(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
  ): Promise<{ readonly name: string; readonly ca?: string } | undefined> {
    if (
      this.nodeEnrollment === undefined ||
      this.options.runtime === undefined ||
      this.getGatewayEndpoint(revision) === undefined
    ) {
      return undefined;
    }
    // The namespace policy lets the Harness reach its Gateway once the setup lands.
    await this.reconcileWorkspaceNodeNetworkPolicy(revision, namespace);
    const ca = await this.readNodeCa?.();
    return { name: this.workspaceNodeName(revision), ...(ca === undefined ? {} : { ca }) };
  }

  private async reconcileWorkspaceNodeNetworkPolicy(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
  ): Promise<void> {
    const namespaceOwnership = { namespaceId: revision.namespaceId };
    const nodePolicy = this.workspaceNodeNetworkPolicy(namespaceOwnership, namespace);
    const existingNodePolicy = await this.getOwned(
      "NetworkPolicy",
      nodePolicy.metadata.name,
      namespace,
      namespaceOwnership,
    );
    // allow-node-gateway is namespace-wide but written while preparing one
    // Agent. Narrowing a pre-profile policy here would strip workspace-node
    // egress from every other Agent's unprofiled Pods, so it keeps its exact
    // legacy selector until the namespace is recreated.
    const legacy =
      existingNodePolicy !== undefined &&
      isDeepStrictEqual(
        existingNodePolicy.spec?.podSelector,
        LEGACY_WORKSPACE_NODE_POLICY_SELECTOR,
      );
    await this.reconcile(
      legacy
        ? {
            ...nodePolicy,
            spec: {
              ...nodePolicy.spec,
              podSelector: structuredClone(LEGACY_WORKSPACE_NODE_POLICY_SELECTOR),
            },
          }
        : nodePolicy,
      namespaceOwnership,
      namespace,
    );
  }

  // Sync the running Harness Pods now so their optional setup volume shows the
  // new code within seconds. Without this update event the kubelet refreshes
  // the volume only on its periodic resync (measured 58-84 s on k3d, #612).
  private async refreshWorkspaceNodeSetup(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
    setupId: string,
  ): Promise<void> {
    const clients = await this.clients(namespace.plane);
    for (const pod of await this.revisionPods(revision, namespace, "agent")) {
      const name = required(asRecord(pod.metadata)?.name, "Harness Pod name");
      try {
        await this.request(
          () =>
            clients.core.patchNamespacedPod(
              {
                name,
                namespace: namespace.name,
                // The value only has to change per setup; it names no secret.
                body: {
                  metadata: { annotations: { [NODE_SETUP_ANNOTATION]: sha256Hex(setupId, 12) } },
                },
              },
              this.mergePatchOptions,
            ),
          { mutating: true },
        );
      } catch (error) {
        // A Pod that is already gone mounts the current Secret when it is replaced.
        if (numericErrorStatus(error) !== 404) {
          throw error;
        }
      }
    }
  }

  // A dedicated Gateway on an Installation with runtime storage, gateway routing and node
  // enrollment hosts the Agent's workspace node (workspaceNodeDeviceId), so its entrypoint
  // refuses to start without the file-transfer plugin.
  private hostsWorkspaceNode(harness: Pick<RevisionHarnessDescriptor, "mode">): boolean {
    return (
      harness.mode === "dedicated" &&
      this.nodeEnrollment !== undefined &&
      this.options.runtime !== undefined &&
      this.options.gatewayRouting !== undefined
    );
  }

  // Activation must read OpenClaw's ack from the Gateway's private status. An
  // install whose controller cannot read it keeps the node in the pod spec,
  // which OpenClaw applies before the Gateway ever becomes ready.
  private usesWorkspaceNodeBinding(revision: AgentRevision): boolean {
    return (
      revision.harness.mode === "dedicated" &&
      revision.harness.id !== "openclaw" &&
      this.appliesWorkspaceNodeAtRuntime() &&
      this.getGatewayEndpoint(revision) !== undefined
    );
  }

  // The Installation settings with which a dedicated Gateway other than OpenClaw gets its
  // workspace node through the binding ConfigMap and confirms it through its own Gateway client
  // (usesWorkspaceNodeBinding), which signs in with the gateway password
  // (requireWorkspaceNodeGatewayPassword). Without private status, the node is in the pod spec.
  private appliesWorkspaceNodeAtRuntime(): boolean {
    return (
      this.nodeEnrollment !== undefined &&
      this.options.runtime !== undefined &&
      this.options.gatewayRouting !== undefined &&
      this.gatewayPrivateStatusReachable()
    );
  }

  private workspaceNodeBindingName(agentId: string): string {
    return `gateway-${sha256Hex(agentId, 12)}-workspace-node`;
  }

  private async deliveredWorkspaceNodeBinding(
    configuration: GatewayConfigurationSnapshot,
    namespace: KubernetesNamespaceAddress,
    ownership: Ownership,
  ): Promise<{ readonly revisionId?: unknown; readonly deviceId?: unknown } | undefined> {
    if (configuration.workspaceNodeBinding === undefined) {
      return undefined;
    }
    const existing = await this.getOwned(
      "ConfigMap",
      configuration.workspaceNodeBinding,
      namespace,
      ownership,
    );
    const document = existing?.data?.[WORKSPACE_NODE_BINDING_FILE];
    if (document === undefined) {
      return undefined;
    }
    try {
      return asRecord(JSON.parse(document)) ?? {};
    } catch {
      return {};
    }
  }

  // The binding holds identifiers only: the revision it belongs to and the
  // enrolled device. Only the controller writes it, under Agent ownership.
  private async deliverWorkspaceNodeBinding(
    revision: AgentRevision,
    configuration: GatewayConfigurationSnapshot,
    namespace: KubernetesNamespaceAddress,
    ownership: Ownership,
  ): Promise<void> {
    const name = configuration.workspaceNodeBinding;
    const deviceId = configuration.workspaceNodeId;
    if (name === undefined || deviceId === undefined) {
      return;
    }
    if (!isWorkspaceNodeDeviceId(deviceId)) {
      throw new DependencyUnavailableError("The workspace node device ID is invalid.");
    }
    const document = JSON.stringify({ revisionId: revision.id, deviceId });
    const existing = await this.getOwned("ConfigMap", name, namespace, ownership);
    if (existing?.data?.[WORKSPACE_NODE_BINDING_FILE] === document) {
      return;
    }
    if (existing !== undefined && existing.immutable === true) {
      throw new OwnershipFailure(`Refusing immutable workspace node binding ${name}.`);
    }
    const clients = await this.clients(namespace.plane);
    await this.request(
      () =>
        clients.core.patchNamespacedConfigMap(
          {
            name,
            namespace: required(namespace.name, "ConfigMap namespace"),
            body: {
              ...this.manifest("v1", "ConfigMap", name, ownership, namespace),
              data: { [WORKSPACE_NODE_BINDING_FILE]: document },
            },
            fieldManager: FIELD_MANAGER,
            force: false,
          },
          this.patchOptions,
        ),
      { mutating: true },
    );
    await this.refreshWorkspaceNodeBinding(revision, namespace, document);
  }

  // Like the Harness setup nudge: a Pod update event makes the kubelet refresh
  // the optional ConfigMap volume now instead of on its periodic resync.
  private async refreshWorkspaceNodeBinding(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
    document: string,
  ): Promise<void> {
    const clients = await this.clients(namespace.plane);
    for (const pod of await this.revisionPods(revision, namespace, "gateway")) {
      const name = required(asRecord(pod.metadata)?.name, "Gateway Pod name");
      try {
        await this.request(
          () =>
            clients.core.patchNamespacedPod(
              {
                name,
                namespace: namespace.name,
                body: {
                  metadata: {
                    annotations: { [WORKSPACE_NODE_BINDING_ANNOTATION]: sha256Hex(document, 12) },
                  },
                },
              },
              this.mergePatchOptions,
            ),
          { mutating: true },
        );
      } catch (error) {
        // A Pod that is already gone mounts the current binding when it is replaced.
        if (numericErrorStatus(error) !== 404) {
          throw error;
        }
      }
    }
  }

  // The Gateway's private status reports the node OpenClaw applied. It is
  // readable only through the control plane's API server proxy, which needs the
  // control source CIDRs: a dedicated Gateway always runs in the control
  // namespace. (An execution cluster's own status CIDRs are required nonempty.)
  private gatewayPrivateStatusReachable(): boolean {
    return (this.options.network.pluginStatusProxySourceCidrs ?? []).length > 0;
  }

  private async workspaceNodeBindingApplied(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
    configuration: GatewayConfigurationSnapshot,
  ): Promise<boolean> {
    if (
      configuration.workspaceNodeBinding === undefined ||
      configuration.workspaceNodeId === undefined
    ) {
      return true;
    }
    const signal = this.operationSignal();
    const budgetKey = `${revision.id}:${configuration.workspaceNodeId}`;
    const spentMs = this.workspaceNodeBindingAckSpentMs.get(budgetKey) ?? 0;
    const started = this.now();
    const deadline = started + Math.max(0, this.workspaceNodeBindingAckWaitMs - spentMs);
    let applied = false;
    try {
      applied = await this.pollWorkspaceNodeBindingAck(
        revision,
        namespace,
        configuration,
        deadline,
        signal,
      );
    } finally {
      if (applied) {
        this.workspaceNodeBindingAckSpentMs.delete(budgetKey);
      } else {
        this.recordBudgetSpent(
          this.workspaceNodeBindingAckSpentMs,
          budgetKey,
          spentMs + Math.max(0, this.now() - started),
        );
      }
    }
    return applied;
  }

  // Reads the Gateway's applied node until it matches or the deadline passes;
  // a spent budget still gets one read, so a late ack is seen on the next attempt.
  private async pollWorkspaceNodeBindingAck(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
    configuration: GatewayConfigurationSnapshot,
    deadline: number,
    signal: AbortSignal,
  ): Promise<boolean> {
    for (;;) {
      signal.throwIfAborted();
      const readback = await this.privateStatusReadback(
        revision,
        namespace,
        "gateway",
        RUNTIME_STATUS_PATH,
      );
      if (readback !== undefined) {
        const status = asRecord(readback.status);
        if (
          status === undefined ||
          status.revisionId !== revision.id ||
          status.container !== "gateway" ||
          status.podUid !== readback.podUid ||
          (status.workspaceNodeId !== undefined && typeof status.workspaceNodeId !== "string")
        ) {
          throw new DependencyUnavailableError("Runtime status returned invalid data.");
        }
        if (status.workspaceNodeId === configuration.workspaceNodeId) {
          return true;
        }
        if (status.workspaceNodeFailure !== undefined) {
          const failure = asRecord(status.workspaceNodeFailure);
          if (failure === undefined || !this.validRuntimeStatusIdentifier(failure.code)) {
            throw new DependencyUnavailableError("Runtime status returned invalid data.");
          }
          // The Gateway refuses its own CLI as unauthorized (no gateway.auth.password):
          // it can never confirm the node for this revision, so fail activation now.
          if (failure.code === "GATEWAY_UNAUTHORIZED") {
            throw new ActivationFailedError(
              "AGENT_GATEWAY_UNAUTHORIZED",
              "The exact AgentRevision gateway refused its own CLI as unauthorized.",
            );
          }
          // OpenClaw did not load the node: say why instead of timing out.
          throw new DependencyUnavailableError(
            `The exact AgentRevision gateway could not apply its workspace node (${failure.code}).`,
          );
        }
      }
      // Other Work waiting for the serial worker ends the wait early, like the
      // pairing wait: activation fails, is retried, and reads again (D221).
      if (this.now() >= deadline || (await computeWorkWaiting())) {
        return false;
      }
      await this.delay(WORKSPACE_NODE_BINDING_ACK_POLL_MS);
    }
  }

  private async confirmWorkspaceNodeSetup(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
    secret: ManagedKubernetesObject<"Secret">,
    receiptDeviceId: string,
  ): Promise<{ readonly secret: ManagedKubernetesObject<"Secret">; readonly connected: boolean }> {
    const recorded = recordedWorkspaceNodeDeviceId(
      secret.data?.[WORKSPACE_NODE_RECEIPT_DEVICE_KEY],
    );
    if (recorded !== undefined && recorded !== receiptDeviceId) {
      throw new DependencyUnavailableError(
        "The workspace node setup receipt changed its recorded device identity.",
      );
    }
    if (recorded === undefined) {
      // A Gateway receipt proves setup consumption, not credential possession.
      // Persist its device before token authentication fails or status retention expires.
      required(secret.metadata.resourceVersion, "Workspace node Secret resource version");
      const clients = await this.clients(namespace.plane);
      await this.request(
        () =>
          clients.core.replaceNamespacedSecret({
            name: secret.metadata.name,
            namespace: namespace.name,
            body: {
              apiVersion: "v1",
              kind: "Secret",
              metadata: secret.metadata,
              type: "Opaque",
              data: {
                ...secret.data,
                [WORKSPACE_NODE_RECEIPT_DEVICE_KEY]: Buffer.from(receiptDeviceId, "utf8").toString(
                  "base64",
                ),
              },
            },
          }),
        { mutating: true },
      );
      const retained = await this.getOwned(
        "Secret",
        secret.metadata.name,
        namespace,
        this.workspaceNodeOwnership(revision),
      );
      if (
        retained === undefined ||
        recordedWorkspaceNodeDeviceId(retained.data?.[WORKSPACE_NODE_RECEIPT_DEVICE_KEY]) !==
          receiptDeviceId
      ) {
        throw new DependencyUnavailableError("The workspace node setup receipt was not retained.");
      }
      secret = retained;
    }
    const connected = await this.nodeEnrollment!.isConnected(
      this.getGatewayEndpoint(revision)!,
      receiptDeviceId,
      this.operationSignal(),
    );
    const expiresAtMs = Number(
      Buffer.from(secret.data?.expiresAtMs ?? "", "base64").toString("utf8"),
    );
    if (!connected && expiresAtMs <= Date.now()) {
      throw new DependencyUnavailableError(
        "Node credential unconfirmed. Stop Agent; wait for shutdown. " +
          `Delete only node Secret ${namespace.name}/${secret.metadata.name}, then redeploy. ` +
          "Preserve node identity and workspace storage.",
      );
    }
    return { secret, connected };
  }

  private async prepareWorkspaceNode(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
    setupFile = false,
  ): Promise<{ readonly name: string; readonly ca?: string } | undefined> {
    const enrollment = this.nodeEnrollment;
    const url = this.getGatewayEndpoint(revision);
    if (enrollment === undefined || this.options.runtime === undefined || url === undefined) {
      return undefined;
    }
    const name = this.workspaceNodeName(revision);
    const ownership = this.workspaceNodeOwnership(revision);
    if (!setupFile) {
      await this.reconcileWorkspaceNodeNetworkPolicy(revision, namespace);
    }
    let existing = await this.getOwned("Secret", name, namespace, ownership);
    const decode = (value: string | undefined) =>
      Buffer.from(value ?? "", "base64").toString("utf8");
    const expired =
      existing !== undefined && Number(decode(existing.data?.expiresAtMs)) <= Date.now();
    // Both delivery modes reconnect with the saved device token after pairing.
    // Setup expiry must not re-enroll a recorded device or restart its workload.
    const paired = recordedWorkspaceNodeDeviceId(existing?.data?.deviceId) !== undefined;
    const receiptDeviceId = recordedWorkspaceNodeDeviceId(
      existing?.data?.[WORKSPACE_NODE_RECEIPT_DEVICE_KEY],
    );
    if (existing === undefined || receiptDeviceId !== undefined || (expired && !paired)) {
      const gatewayOwnership = { namespaceId: revision.namespaceId, agentId: revision.agentId };
      const gatewayName = `gateway-${sha256Hex(revision.agentId, 12)}`;
      // Plugin initialization can precede the first Gateway. Start the Harness
      // without a node, then enroll once its Gateway is available.
      if (
        !(await this.gatewayReady(
          gatewayOwnership,
          gatewayName,
          this.gatewayNamespace(revision, namespace),
          revision.id,
        ))
      ) {
        return undefined;
      }
      // An expired setup may already have been redeemed before readiness
      // recorded its device. Re-minting would drop that completion, so record
      // the device from the old setup first.
      const observed =
        receiptDeviceId !== undefined
          ? { deviceId: receiptDeviceId }
          : existing !== undefined && !paired
            ? await enrollment.observeSetup(
                url,
                required(decode(existing.data?.setupId), "Workspace node setup ID"),
                this.operationSignal(),
              )
            : undefined;
      if (existing !== undefined && observed !== undefined) {
        const confirmation = await this.confirmWorkspaceNodeSetup(
          revision,
          namespace,
          existing,
          observed.deviceId,
        );
        existing = confirmation.secret;
        if (!confirmation.connected) {
          const ca = await this.readNodeCa?.();
          return { name, ...(ca === undefined ? {} : { ca }) };
        }
      }
      const setup =
        observed === undefined
          ? await enrollment.createSetup(
              url,
              // Worker HTTP transfers share the node's base URL. They require the
              // scoped route's path rewriting and trusted client attribution.
              `${url}/node`,
              this.operationSignal(),
            )
          : undefined;
      // A predecessor may have redeemed this setup. Record its exact device;
      // readiness alone credits the revision whose node subsequently connects.
      const setupData =
        setup === undefined
          ? { deviceId: observed!.deviceId }
          : {
              setupId: setup.setupId,
              setupCode: setup.setupCode,
              expiresAtMs: String(setup.expiresAtMs),
            };
      const clients = await this.clients(namespace.plane);
      if (existing === undefined) {
        // Persist before launching. An uncertain create is not replayed here; the
        // next reconciliation reads the exact Agent-owned Secret first.
        await this.request(
          () =>
            clients.core.createNamespacedSecret({
              namespace: namespace.name,
              body: {
                ...this.manifest("v1", "Secret", name, ownership, namespace),
                type: "Opaque",
                stringData: setupData,
              },
            }),
          { mutating: true },
        );
      } else {
        // Preserve the Agent-owned Secret and its identity. An unredeemed setup
        // is replaced; a redeemed setup only gains the server-observed device.
        const currentSecret = existing;
        required(currentSecret.metadata.resourceVersion, "Workspace node Secret resource version");
        await this.request(
          () =>
            clients.core.replaceNamespacedSecret({
              name,
              namespace: namespace.name,
              body: {
                apiVersion: "v1",
                kind: "Secret",
                metadata: currentSecret.metadata,
                type: "Opaque",
                data: {
                  ...Object.fromEntries(
                    Object.entries(currentSecret.data ?? {}).filter(
                      ([key]) => key !== WORKSPACE_NODE_RECEIPT_DEVICE_KEY,
                    ),
                  ),
                  ...Object.fromEntries(
                    Object.entries(setupData).map(([key, value]) => [
                      key,
                      Buffer.from(value, "utf8").toString("base64"),
                    ]),
                  ),
                },
              },
            }),
          { mutating: true },
        );
      }
      if (setup !== undefined && setupFile) {
        await this.refreshWorkspaceNodeSetup(revision, namespace, setup.setupId);
      }
    }
    const ca = await this.readNodeCa?.();
    return { name, ...(ca === undefined ? {} : { ca }) };
  }

  // A Deployment-backed Codex Harness renders its node wiring from its first
  // start and receives the setup code through a file, so enrollment does not
  // replace the Harness or restart its Gateway. Native workers and
  // SandboxDriver Harnesses still add the node once the setup exists.
  private async prepareHarnessNode(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
    program: HarnessProgram["kind"],
    owner: HarnessOwner,
  ): Promise<HarnessNode | undefined> {
    const wiring = workspaceNodeSetupFile(program, owner)
      ? await this.workspaceNodeWiring(revision, namespace)
      : await this.prepareWorkspaceNode(revision, namespace);
    return this.harnessNode(revision, program, owner, wiring);
  }

  private harnessNode(
    revision: AgentRevision,
    program: HarnessProgram["kind"],
    owner: HarnessOwner,
    node: { readonly name: string; readonly ca?: string } | undefined,
  ): HarnessNode | undefined {
    if (node === undefined) {
      return undefined;
    }
    const native = program === "native-worker";
    const setupFile = workspaceNodeSetupFile(program, owner);
    const defaults = asRecord(asRecord(revision.configuration.agents)?.defaults);
    const inspectedWorkspaceUrl =
      owner === "sandbox" &&
      this.sandboxDriver?.implementation !== "strands-box" &&
      revision.sandboxPolicy?.repositoryNetworkPolicy !== undefined &&
      (!native ||
        admitsRepositoryWorkspace(
          revision,
          required(this.getGatewayEndpoint(revision), "Workspace Gateway route") + "/node",
        ))
        ? required(this.getGatewayEndpoint(revision), "Workspace Gateway route") + "/node"
        : undefined;
    const environment: SandboxEnvironmentVariable[] = [
      setupFile
        ? { name: "OPENCLAW_NODE_SETUP_PATH", value: `${NODE_SETUP_DIRECTORY}/${NODE_SETUP_FILE}` }
        : {
            name: "OPENCLAW_NODE_SETUP_CODE",
            valueFrom: { secretKeyRef: { name: node.name, key: "setupCode" } },
          },
      { name: "OPENCLAW_NODE_STATE_DIR", value: NODE_STATE_PATH },
      ...(node.ca === undefined ? [] : [{ name: "OPENCLAW_NODE_CA_PEM", value: node.ca }]),
      ...(inspectedWorkspaceUrl === undefined
        ? []
        : [{ name: "OCE_INSPECTED_WORKSPACE_NODE_URL", value: inspectedWorkspaceUrl }]),
    ];
    if (native) {
      environment.push(
        { name: "TMPDIR", value: "/tmp/openclaw-native-worker" },
        { name: "NODE_COMPILE_CACHE", value: NATIVE_WORKER_COMPILE_CACHE },
        // TODO(native-worker-idle-retirement): use upstream idle retirement when supported.
        {
          name: "OPENCLAW_NATIVE_WORKER_CAPACITY",
          value: String(
            this.options.runtime?.nativeOpenClawSessionCapacity ??
              DEFAULT_NATIVE_OPENCLAW_SESSION_CAPACITY,
          ),
        },
      );
    } else {
      environment.push(
        {
          name: "OPENCLAW_WORKSPACE_BOOTSTRAP",
          value: JSON.stringify({
            skipBootstrap: defaults?.skipBootstrap,
            skipOptionalBootstrapFiles: defaults?.skipOptionalBootstrapFiles,
          }),
        },
        {
          name: "OPENCLAW_NODE_DISPLAY_NAME",
          value: `agent-${sha256Hex(required(revision.agentId, "Workspace node Agent ID"), 12)}-workspace`,
        },
      );
    }
    return {
      setupFile,
      environment,
      directory: {
        purpose: "node-state",
        name: node.name,
        path: NODE_STATE_PATH,
        environment: "OPENCLAW_NODE_STATE_DIR",
      },
    };
  }

  private addHarnessNode(
    deployment: ManagedKubernetesObject,
    { directory, setupFile, environment }: HarnessNode,
  ): void {
    const pod = asRecord(asRecord(deployment.spec?.template)?.spec)!;
    const container = (pod.containers as KubernetesRecord[])[0]!;
    const variables = container.env as V1EnvVar[];
    if (setupFile) {
      // The Secret may not exist yet: optional lets the Harness start without it,
      // and the kubelet adds or removes the file as the key comes and goes.
      // Only setupCode is projected; the setup and device ids stay in the API.
      // Secret files are root-owned and the kubelet grants the Pod fsGroup read
      // access, so 0400 would still behave as 0440; say 0440 plainly. Codex runs
      // as the same uid and gid and can read the code. It is one-shot, expires,
      // and readiness removes it from the Secret once the device is recorded.
      (pod.volumes as V1Volume[]).push({
        name: NODE_SETUP_VOLUME,
        secret: {
          secretName: directory.name,
          optional: true,
          defaultMode: 0o440,
          items: [{ key: "setupCode", path: NODE_SETUP_FILE }],
        },
      });
      (container.volumeMounts as V1VolumeMount[]).push({
        name: NODE_SETUP_VOLUME,
        mountPath: NODE_SETUP_DIRECTORY,
        readOnly: true,
      });
    }
    // Create the private subdirectory as the runtime user before kubelet mounts it.
    // A kubelet-created subPath is root-owned; native setup cannot tighten its mode.
    const initialization = (pod.initContainers as KubernetesRecord[])[0]!;
    const nodeStatePath = `/harness-workspace-state/${directory.name}`;
    (initialization.args as string[])[0] +=
      `\npreparePrivateDirectory(${JSON.stringify(nodeStatePath)});`;
    // Reuse the existing Harness volume outside the project directory, without
    // declaring the same claim twice. The Agent-scoped subpath preserves node
    // identity across Pod and AgentRevision replacement.
    (container.volumeMounts as V1VolumeMount[]).push({
      name: HARNESS_WORKSPACE_VOLUME,
      mountPath: directory.path,
      subPath: directory.name,
      readOnly: false,
    });
    variables.push(...environment);
  }

  private async workspaceNodeDeviceId(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
  ): Promise<string | undefined> {
    if (
      revision.harness.mode === "embedded" ||
      this.nodeEnrollment === undefined ||
      this.options.runtime === undefined ||
      this.getGatewayEndpoint(revision) === undefined
    ) {
      return undefined;
    }
    const secret = await this.getOwned(
      "Secret",
      this.workspaceNodeName(revision),
      namespace,
      this.workspaceNodeOwnership(revision),
    );
    return recordedWorkspaceNodeDeviceId(secret?.data?.deviceId);
  }

  private recordBudgetSpent(budgets: Map<string, number>, key: string, spentMs: number): void {
    // Re-insert so the map stays in least-recently-waited order.
    budgets.delete(key);
    budgets.set(key, spentMs);
    if (budgets.size > MAX_WORKSPACE_NODE_PAIRING_BUDGETS) {
      const oldest = budgets.keys().next().value;
      if (oldest !== undefined) {
        budgets.delete(oldest);
      }
    }
  }

  /**
   * Whether this revision's workspace node has connected: the node Secret records the device,
   * and names this revision as the one whose node readiness saw connected. The
   * device is the Agent's and outlives revisions, so without the second part every redeploy
   * would count as enrolled from its first pass, skip the provider's held-failure read and
   * create its exposure only to delete it at once (finding 1671). A disconnected setup receipt
   * records only the Agent's device; it cannot attribute a connection to this revision.
   * Without node enrollment there is no enrollment window
   * to observe a provider-owned Harness in, as `workspaceNodeReady` holds, so a native exposure
   * is withdrawn on the first pass.
   */
  private async workspaceNodeEnrolled(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
  ): Promise<boolean> {
    if (
      this.nodeEnrollment === undefined ||
      this.options.runtime === undefined ||
      this.getGatewayEndpoint(revision) === undefined
    ) {
      return true;
    }
    const secret = await this.getOwned(
      "Secret",
      this.workspaceNodeName(revision),
      namespace,
      this.workspaceNodeOwnership(revision),
    );
    const read = (key: string) => Buffer.from(secret?.data?.[key] ?? "", "base64").toString("utf8");
    const enrolledRevisionId = read(WORKSPACE_NODE_ENROLLED_REVISION_KEY);
    return (
      recordedWorkspaceNodeDeviceId(secret?.data?.deviceId) !== undefined &&
      recordedWorkspaceNodeDeviceId(secret?.data?.[WORKSPACE_NODE_RECEIPT_DEVICE_KEY]) ===
        undefined &&
      enrolledRevisionId === revision.id
    );
  }

  private workspaceNodeReady(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
    pairingWaitMs = 0,
  ): Promise<boolean> {
    return observeWorkspaceNodeRead(revision.id, () =>
      this.readWorkspaceNodeReady(revision, namespace, pairingWaitMs),
    );
  }

  private async readWorkspaceNodeReady(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
    pairingWaitMs = 0,
  ): Promise<boolean> {
    const enrollment = this.nodeEnrollment;
    const url = this.getGatewayEndpoint(revision);
    if (enrollment === undefined || this.options.runtime === undefined || url === undefined) {
      return true;
    }
    const name = this.workspaceNodeName(revision);
    const initialSecret = await this.getOwned(
      "Secret",
      name,
      namespace,
      this.workspaceNodeOwnership(revision),
    );
    if (initialSecret === undefined) {
      recordWorkspaceNodeObservation("no confirmed device");
      return false;
    }
    let secret: ManagedKubernetesObject<"Secret"> = initialSecret;
    const read = (key: string) => Buffer.from(secret.data?.[key] ?? "", "base64").toString("utf8");
    const deviceId = recordedWorkspaceNodeDeviceId(secret.data?.deviceId);
    const receiptDeviceId = recordedWorkspaceNodeDeviceId(
      secret.data?.[WORKSPACE_NODE_RECEIPT_DEVICE_KEY],
    );
    // A file-delivered setup code is readable by every process in the Harness,
    // Codex included. Once the device is recorded the node reconnects with its
    // saved device token, so drop the code; the kubelet then removes the file.
    const dropSetupCode = workspaceNodeSetupFile(
      openClawProgram(revision.harness),
      this.harnessForRevision(revision).kind,
    );
    const withoutSetupCode = (data: Record<string, string>) =>
      dropSetupCode
        ? Object.fromEntries(Object.entries(data).filter(([key]) => key !== "setupCode"))
        : data;
    const clients = await this.clients(namespace.plane);
    const replaceSecret = (data: Record<string, string>) => {
      required(secret.metadata.resourceVersion, "Workspace node Secret resource version");
      return this.request(
        () =>
          clients.core.replaceNamespacedSecret({
            name,
            namespace: namespace.name,
            body: {
              apiVersion: "v1",
              kind: "Secret",
              metadata: secret.metadata,
              type: "Opaque",
              data,
            },
          }),
        { mutating: true },
      );
    };
    // Nudge the running Harness Pods as on setup, so the kubelet removes the
    // file now rather than on its ~1 min resync (#612).
    const setupCodeRemoved = async () => {
      if (dropSetupCode && secret.data?.setupCode !== undefined) {
        await this.refreshWorkspaceNodeSetup(revision, namespace, `${read("setupId")}:removed`);
      }
    };
    if (deviceId && receiptDeviceId === undefined) {
      const dropping = dropSetupCode && secret.data?.setupCode !== undefined;
      let connected: boolean;
      try {
        connected = await enrollment.isConnected(url, deviceId, this.operationSignal());
      } catch (error) {
        // The code goes even when the Gateway does not answer; that answer is the error kept.
        if (dropping) {
          try {
            await replaceSecret(withoutSetupCode(secret.data ?? {}));
            await setupCodeRemoved();
          } catch {
            // The next pass drops it.
          }
        }
        throw error;
      }
      // A replacement reconnects as the Agent's device. Record that this revision's node is
      // the one connected, so this revision counts as enrolled from here on (finding 1671).
      // The marker names the revision, not its Sandbox: the same revision given a new Sandbox
      // (a stop and start, a removed stale Sandbox) counts as enrolled from its first pass and
      // takes the pre-marker path, which fails closed. One write with the dropped code: a
      // second replace with the same resourceVersion would conflict.
      const marking = connected && read(WORKSPACE_NODE_ENROLLED_REVISION_KEY) !== revision.id;
      if (dropping || marking) {
        await replaceSecret({
          ...withoutSetupCode(secret.data ?? {}),
          ...(marking
            ? {
                [WORKSPACE_NODE_ENROLLED_REVISION_KEY]: Buffer.from(revision.id, "utf8").toString(
                  "base64",
                ),
              }
            : {}),
        });
        await setupCodeRemoved();
      }
      return connected;
    }
    const setupId = required(read("setupId"), "Workspace node setup ID");
    const spentMs = this.workspaceNodePairingSpentMs.get(setupId) ?? 0;
    const waitMs = Math.max(0, Math.min(pairingWaitMs, this.workspaceNodePairingWaitMs - spentMs));
    const started = this.now();
    let observation: Pick<NodeSetupObservation, "deviceId"> | undefined;
    try {
      observation =
        receiptDeviceId !== undefined
          ? { deviceId: receiptDeviceId }
          : await enrollment.observeSetup(
              url,
              setupId,
              this.operationSignal(),
              // Another Agent's Work waiting for the serial worker ends the wait:
              // the pass ends pending and the next one reads the setup again (D221).
              waitMs > 0 ? { waitMs, stopWaiting: computeWorkWaiting } : undefined,
            );
    } finally {
      if (waitMs > 0) {
        this.recordBudgetSpent(
          this.workspaceNodePairingSpentMs,
          setupId,
          spentMs + Math.max(0, this.now() - started),
        );
      }
    }
    if (observation === undefined) {
      // No completion is visible: the setup was never redeemed, or its
      // completion aged out of native status retention. Preparation renews an
      // expired setup; readiness does not.
      // TODO(workspace-node-enrollment): reconcile a completion missed beyond
      // native status retention before enabling this path in published images.
      if (Number(read("expiresAtMs")) <= Date.now()) {
        throw new Error("Workspace node setup expired without an observed enrollment.");
      }
      recordWorkspaceNodeObservation("no confirmed device");
      return false;
    }
    const confirmation = await this.confirmWorkspaceNodeSetup(
      revision,
      namespace,
      secret,
      observation.deviceId,
    );
    secret = confirmation.secret;
    if (!confirmation.connected) {
      return false;
    }
    await replaceSecret(
      withoutSetupCode({
        ...Object.fromEntries(
          Object.entries(secret.data ?? {}).filter(
            ([key]) => key !== WORKSPACE_NODE_RECEIPT_DEVICE_KEY,
          ),
        ),
        deviceId: Buffer.from(observation.deviceId, "utf8").toString("base64"),
        [WORKSPACE_NODE_ENROLLED_REVISION_KEY]: Buffer.from(revision.id, "utf8").toString("base64"),
      }),
    );
    // With the device recorded, later passes check its presence, not the setup.
    this.workspaceNodePairingSpentMs.delete(setupId);
    await setupCodeRemoved();
    return true;
  }

  private sandboxEnvironmentVariables(value: unknown): readonly SandboxEnvironmentVariable[] {
    const variables = Array.isArray(value) ? value : [];
    return variables.flatMap((item): readonly SandboxEnvironmentVariable[] => {
      const variable = asRecord(item);
      const name = required(variable?.name, "Harness environment variable name");
      if (COMPUTE_PRIVATE_STATUS_ENVIRONMENT.has(name)) {
        return [];
      }
      if (typeof variable?.value === "string") {
        return [{ name, value: variable.value }];
      }
      const secretKeyRef = asRecord(asRecord(variable?.valueFrom)?.secretKeyRef);
      if (
        typeof secretKeyRef?.name === "string" &&
        secretKeyRef.name.trim().length > 0 &&
        typeof secretKeyRef.key === "string" &&
        secretKeyRef.key.trim().length > 0
      ) {
        return [
          {
            name,
            valueFrom: { secretKeyRef: { name: secretKeyRef.name, key: secretKeyRef.key } },
          },
        ];
      }
      throw new ConfigurationFailure(
        `Harness environment variable ${name} must be a literal or SecretKeyRef.`,
      );
    });
  }

  /**
   * With `preparingRevisionId`, a Gateway Deployment annotated for another
   * revision is the serving predecessor: preparation (embedded or dedicated)
   * observes it but does not re-render it, and activation replaces it. It may predate the
   * explicit network profile, so it is judged without the profile requirement.
   * Every template rendered for the revision itself still needs the profile.
   */
  private async readGatewayEndpoints(
    ownership: Ownership,
    gatewayName: string,
    namespace: KubernetesNamespaceAddress,
    preparingRevisionId?: string,
    observedDeployment?: ManagedKubernetesObject,
  ) {
    const clients = await this.clients(namespace.plane);
    const deployment =
      observedDeployment ?? (await this.getOwned("Deployment", gatewayName, namespace, ownership));
    if (deployment === undefined) {
      return undefined;
    }
    if (deployment.spec?.replicas !== 1) {
      return undefined;
    }
    const predecessor =
      preparingRevisionId !== undefined &&
      deployment.metadata.annotations?.[AGENT_REVISION_ID_ANNOTATION] !== preparingRevisionId;
    if (!this.deploymentReady(deployment, !predecessor)) {
      return undefined;
    }
    if (!this.deploymentRolledOut(deployment)) {
      return undefined;
    }
    const service = await this.getOwned("Service", gatewayName, namespace, ownership);
    if (service === undefined) {
      return undefined;
    }
    const slices = await this.request(() =>
      clients.discovery.listNamespacedEndpointSlice({
        namespace: namespace.name,
        labelSelector: `kubernetes.io/service-name=${gatewayName}`,
        timeoutSeconds: Math.ceil(REQUEST_TIMEOUT_MS / 1000),
      }),
    );
    return { service, slices };
  }

  // A ready endpoint alone cannot establish that the Service routes to the Pod
  // whose status we use to retain the Agent after native Git withdrawal.
  private preparedGatewayTargetsPod(
    service: ManagedKubernetesObject<"Service">,
    listed: V1EndpointSliceList,
    pod: KubernetesRecord,
  ): boolean {
    const metadata = asRecord(pod.metadata);
    const status = asRecord(pod.status);
    const { name, namespace, uid } = service.metadata;
    if (
      !isNonEmptyString(uid) ||
      service.metadata.deletionTimestamp !== undefined ||
      !isNonEmptyString(namespace) ||
      metadata?.namespace !== namespace ||
      !isNonEmptyString(metadata.name) ||
      !isNonEmptyString(metadata.uid)
    ) {
      return false;
    }
    const port = this.options.network.gatewayPort;
    // HTTPRoute selects by number. A second protocol on the same number
    // can make the route and this check select different Service ports.
    const servicePorts = Array.isArray(service.spec?.ports)
      ? service.spec.ports.map(asRecord).filter((entry) => entry?.port === port)
      : [];
    const portName = servicePorts[0]?.name;
    if (
      servicePorts.length !== 1 ||
      (servicePorts[0]?.protocol ?? "TCP") !== "TCP" ||
      !isNonEmptyString(portName)
    ) {
      return false;
    }
    const addresses = new Set<string>();
    if (isNonEmptyString(status?.podIP)) {
      addresses.add(status.podIP);
    }
    if (Array.isArray(status?.podIPs)) {
      for (const entry of status.podIPs) {
        const address = asRecord(entry)?.ip;
        if (isNonEmptyString(address)) {
          addresses.add(address);
        }
      }
    }
    let slices;
    try {
      slices = completeKubernetesList(listed);
    } catch {
      return false;
    }
    let ready = false;
    for (const slice of slices) {
      if (
        slice.metadata?.namespace !== namespace ||
        slice.metadata.labels?.["kubernetes.io/service-name"] !== name ||
        !slice.metadata.ownerReferences?.some(
          (owner) => owner.kind === "Service" && owner.name === name && owner.uid === uid,
        ) ||
        !Array.isArray(slice.endpoints)
      ) {
        return false;
      }
      const ports = slice.ports?.filter((entry) => entry.name === portName);
      const family = slice.addressType === "IPv4" ? 4 : slice.addressType === "IPv6" ? 6 : 0;
      for (const endpoint of slice.endpoints) {
        const conditions = endpoint.conditions;
        // Proxies may fall back to a serving, terminating endpoint. Absent
        // ready/serving conditions default to true in the Kubernetes API.
        if (
          conditions?.ready === false &&
          conditions.serving !== true &&
          (conditions.terminating !== true || conditions.serving === false)
        ) {
          continue;
        }
        const target = endpoint.targetRef;
        if (
          conditions?.ready !== true ||
          conditions.terminating === true ||
          conditions.serving === false ||
          target?.kind !== "Pod" ||
          target.namespace !== namespace ||
          target.name !== metadata.name ||
          target.uid !== metadata.uid ||
          !Array.isArray(endpoint.addresses) ||
          endpoint.addresses.length === 0 ||
          family === 0 ||
          !endpoint.addresses.every(
            (address) => addresses.has(address) && isIP(address) === family,
          ) ||
          ports?.length !== 1 ||
          ports[0]?.port !== port ||
          (ports[0].protocol ?? "TCP") !== "TCP"
        ) {
          return false;
        }
        ready = true;
      }
    }
    return ready;
  }

  private async gatewayReady(
    ownership: Ownership,
    gatewayName: string,
    namespace: KubernetesNamespaceAddress,
    preparingRevisionId?: string,
    observedDeployment?: ManagedKubernetesObject,
  ): Promise<boolean> {
    const endpoints = await this.readGatewayEndpoints(
      ownership,
      gatewayName,
      namespace,
      preparingRevisionId,
      observedDeployment,
    );
    if (!endpoints) {
      return false;
    }
    const { service } = endpoints;
    const slices = asRecord(endpoints.slices);
    const items = Array.isArray(slices?.items) ? slices.items : [];
    return items.some((item) => {
      const slice = asRecord(item);
      const metadata = asRecord(slice?.metadata);
      if (asRecord(metadata?.labels)?.["kubernetes.io/service-name"] !== gatewayName) {
        return false;
      }
      if (service.metadata.uid !== undefined) {
        const references = Array.isArray(metadata?.ownerReferences) ? metadata.ownerReferences : [];
        if (
          !references.some((reference) => {
            const owner = asRecord(reference);
            return (
              owner?.kind === "Service" &&
              owner.name === gatewayName &&
              owner.uid === service.metadata.uid
            );
          })
        ) {
          return false;
        }
      }
      return (
        Array.isArray(slice?.endpoints) &&
        slice.endpoints.some(
          (endpoint: unknown) => asRecord(asRecord(endpoint)?.conditions)?.ready === true,
        )
      );
    });
  }

  private deploymentReady(deployment: ManagedKubernetesObject, requireProfile = true): boolean {
    const template = asRecord(deployment.spec?.template);
    const labels = asRecord(asRecord(template?.metadata)?.labels);
    const replicas = deployment.spec?.replicas;
    const generation = deployment.metadata.generation;
    const observed = deployment.status?.observedGeneration;
    const ready = deployment.status?.readyReplicas;
    return (
      (!requireProfile || labels?.[NETWORK_PROFILE_LABEL] === ORDINARY_NETWORK_PROFILE) &&
      typeof replicas === "number" &&
      replicas > 0 &&
      typeof generation === "number" &&
      typeof observed === "number" &&
      observed >= generation &&
      typeof ready === "number" &&
      ready >= replicas
    );
  }

  private deploymentRolledOut(deployment: ManagedKubernetesObject): boolean {
    const replicas = deployment.spec?.replicas;
    return (
      typeof replicas === "number" &&
      replicas > 0 &&
      deployment.status?.replicas === replicas &&
      deployment.status.updatedReplicas === replicas &&
      deployment.status.readyReplicas === replicas
    );
  }

  private ownershipMetadata(ownership: Ownership): {
    labels: Record<string, string>;
    annotations: Record<string, string>;
  } {
    const labels: Record<string, string> = {
      "app.kubernetes.io/managed-by": MANAGER,
      "openclaw.dev/namespace": ownership.namespaceId,
    };
    const annotations: Record<string, string> = {
      "openclaw.dev/namespace-id": ownership.namespaceId,
    };
    if (ownership.agentId !== undefined) {
      labels["openclaw.dev/agent"] = ownership.agentId;
      annotations["openclaw.dev/agent-id"] = ownership.agentId;
    }
    if (ownership.serviceAccountId !== undefined) {
      labels["openclaw.dev/service-account"] = ownership.serviceAccountId;
      annotations["openclaw.dev/service-account-id"] = ownership.serviceAccountId;
    }
    if (ownership.servicePrincipalId !== undefined) {
      labels["openclaw.dev/service-principal"] = ownership.servicePrincipalId;
      annotations["openclaw.dev/service-principal-id"] = ownership.servicePrincipalId;
    }
    if (ownership.revisionId !== undefined) {
      labels["openclaw.dev/revision"] = ownership.revisionId;
      annotations["openclaw.dev/revision-id"] = ownership.revisionId;
    }
    return { labels, annotations };
  }

  private verifyOwnership(
    object: ManagedKubernetesObject<ReadableResourceKind>,
    ownership: Ownership,
  ): void {
    const expected = this.ownershipMetadata(ownership);
    for (const [key, value] of Object.entries(expected.labels)) {
      if (object.metadata.labels?.[key] !== value) {
        throw new OwnershipFailure(
          `Refusing unowned Kubernetes ${object.kind} ${object.metadata.name}.`,
        );
      }
    }
    for (const [key, value] of Object.entries(expected.annotations)) {
      if (object.metadata.annotations?.[key] !== value) {
        throw new OwnershipFailure(
          `Refusing unowned Kubernetes ${object.kind} ${object.metadata.name}.`,
        );
      }
    }
  }

  private verifyNamespaceOwnership(
    namespace: ManagedKubernetesObject<"Namespace">,
    ownership: Ownership,
    external: boolean,
  ): void {
    if (this.preprovisionedNamespace) {
      if (external || ownership.namespaceId !== this.preprovisionedNamespace.namespaceId) {
        throw new OwnershipFailure("The preprovisioned Namespace is not bound to this tenant.");
      }
      this.preprovisionedNamespace.verify(namespace);
      return;
    }
    const observed = this.stockNamespace?.matches(ownership.namespaceId, namespace.metadata.name)
      ? this.stockNamespace.verify(ownership.namespaceId, namespace, external)
      : verifiedKubernetesNamespace(namespace.metadata, ownership.namespaceId);
    if (observed.external !== external) {
      throw new OwnershipFailure(
        `Refusing changed Kubernetes Namespace ownership for ${namespace.metadata.name}.`,
      );
    }
    if (!external) {
      this.verifyOwnership(namespace, ownership);
    }
  }

  private manifest<Kind extends ReadableResourceKind>(
    apiVersion: string,
    kind: Kind,
    name: string,
    ownership: Ownership,
    namespace?: KubernetesNamespaceAddress,
  ): ManagedKubernetesObject<Kind> {
    return {
      apiVersion,
      kind,
      metadata: {
        name,
        ...(namespace === undefined ? {} : { namespace: namespace.name }),
        ...this.ownershipMetadata(ownership),
      },
    };
  }

  private peer(peer: KubernetesWorkloadPeer): V1NetworkPolicyPeer {
    return {
      namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": peer.namespace } },
      podSelector: { matchLabels: { ...peer.podLabels } },
    };
  }

  private networkPolicies(
    ownership: Ownership,
    namespace: KubernetesNamespaceAddress,
  ): ManagedKubernetesObject<"NetworkPolicy">[] {
    const network = this.options.network;
    const routing = this.options.gatewayRouting;
    const gatewayIngressPeers =
      routing === undefined
        ? (network.gatewayClients ?? [])
        : [
            {
              namespace: routing.envoyNamespace,
              podLabels: {
                "gateway.envoyproxy.io/owning-gateway-namespace": routing.gatewayNamespace,
                "gateway.envoyproxy.io/owning-gateway-name": routing.gatewayName,
              },
            },
          ];
    const policy = (
      name: string,
      spec: KubernetesRecord,
    ): ManagedKubernetesObject<"NetworkPolicy"> => ({
      ...this.manifest("networking.k8s.io/v1", "NetworkPolicy", name, ownership, namespace),
      spec,
    });
    return [
      policy("default-deny", { podSelector: {}, policyTypes: ["Ingress", "Egress"] }),
      policy("allow-dns", {
        podSelector: ordinaryNetworkPolicySelector(),
        policyTypes: ["Egress"],
        egress: [
          resolverEgress(
            namespace.plane === "execution"
              ? (this.options.executionCluster?.network.dns ?? network.dns)
              : network.dns,
          ),
        ],
      }),
      policy("allow-gateway-ingress", {
        podSelector: ordinaryNetworkPolicySelector({ "openclaw.dev/workload-role": "gateway" }),
        policyTypes: ["Ingress"],
        ingress: [
          {
            from: gatewayIngressPeers.map((peer) => this.peer(peer)),
            ports: [{ protocol: "TCP", port: network.gatewayPort }],
          },
        ],
      }),
    ];
  }

  private async reconcileDnsPorts(
    existing: ManagedKubernetesObject<"NetworkPolicy">,
    desired: ManagedKubernetesObject<"NetworkPolicy">,
    namespace: KubernetesNamespaceAddress,
  ): Promise<void> {
    const desiredRule = asRecord((desired.spec?.egress as readonly KubernetesRecord[])[0])!;
    // The SDK returns model instances; compare the policy's serialized values.
    const spec = asRecord(JSON.parse(JSON.stringify(existing.spec ?? {})))!;
    const egress: unknown[] = Array.isArray(spec.egress) ? spec.egress : [];
    const index = egress.findIndex((rule) => isDeepStrictEqual(asRecord(rule)?.to, desiredRule.to));
    const rule = asRecord(egress[index]);
    if (rule === undefined || !Array.isArray(rule.ports)) {
      throw new OwnershipFailure(
        "Refusing an allow-dns policy without the configured DNS peer and explicit ports.",
      );
    }
    const ports: unknown[] = rule.ports;
    const desiredPorts: unknown[] = desiredRule.ports as unknown[];
    const additions = desiredPorts.filter(
      (port) => !ports.some((current) => isDeepStrictEqual(current, port)),
    );
    if (additions.length === 0) {
      return;
    }
    const updatedEgress = egress.map((current, position) =>
      position === index ? { ...rule, ports: [...ports, ...additions] } : current,
    );
    const clients = await this.clients(namespace.plane);
    this.appliedManifests.delete({
      plane: namespace.plane,
      kind: "NetworkPolicy",
      namespace: namespace.name,
      name: existing.metadata.name,
    });
    // Only extend the installed DNS rule. Narrowing its selector would remove
    // DNS access from other Agents whose running Pods predate network profiles.
    await this.request(
      () =>
        clients.networking.patchNamespacedNetworkPolicy(
          {
            name: existing.metadata.name,
            namespace: namespace.name,
            body: {
              apiVersion: existing.apiVersion,
              kind: "NetworkPolicy",
              metadata: {
                ...existing.metadata,
                uid: required(existing.metadata.uid, "DNS policy UID"),
                resourceVersion: required(
                  existing.metadata.resourceVersion,
                  "DNS policy resource version",
                ),
              },
              spec: { ...spec, egress: updatedEgress },
            },
          },
          this.mergePatchOptions,
        ),
      { mutating: true },
    );
  }

  private workspaceNodeNetworkPolicy(
    ownership: Ownership,
    namespace: KubernetesNamespaceAddress,
  ): ManagedKubernetesObject<"NetworkPolicy"> {
    const routing = this.options.gatewayRouting!;
    return {
      ...this.manifest(
        "networking.k8s.io/v1",
        "NetworkPolicy",
        "allow-node-gateway",
        ownership,
        namespace,
      ),
      spec: {
        // Workspace-node enrollment is common to ordinary and provider-owned
        // Harnesses. This one exact Gateway route is the provider-fenced
        // profile's only Compute-owned egress grant; model and general network
        // access remain under the Sandbox provider's policy.
        podSelector: {
          matchLabels: { "openclaw.dev/workload-role": "agent" },
          matchExpressions: [
            {
              key: NETWORK_PROFILE_LABEL,
              operator: "In",
              values: [ORDINARY_NETWORK_PROFILE, PROVIDER_FENCED_NETWORK_PROFILE],
            },
          ],
        },
        policyTypes: ["Egress"],
        egress: [
          {
            to:
              this.options.executionCluster !== undefined
                ? this.options.executionCluster.network.gatewayEndpointCidrs.map((cidr) => ({
                    ipBlock: { cidr },
                  }))
                : [
                    this.peer({
                      namespace: routing.envoyNamespace,
                      podLabels: {
                        "app.kubernetes.io/component": "proxy",
                        "app.kubernetes.io/managed-by": "envoy-gateway",
                        "app.kubernetes.io/name": "envoy",
                        "gateway.envoyproxy.io/owning-gateway-namespace": routing.gatewayNamespace,
                        "gateway.envoyproxy.io/owning-gateway-name": routing.gatewayName,
                      },
                    }),
                  ],
            ports: [
              {
                protocol: "TCP",
                port:
                  this.options.executionCluster === undefined
                    ? (routing.envoyHttpsTargetPort ?? 10443)
                    : 443,
              },
            ],
          },
        ],
      },
    };
  }

  private workspaceSetupForRevision(
    revision: AgentRevision,
    context?: ComputeRevisionContext,
  ): WorkspaceSetup | undefined {
    const setup = context?.workspaceSetup;
    if (setup === undefined) {
      return undefined;
    }
    if (setup.namespaceId !== revision.namespaceId || setup.agentId !== revision.agentId) {
      throw new ConfigurationFailure("Workspace setup identity does not match the Agent.");
    }
    if (this.options.runtime === undefined) {
      throw new ConfigurationFailure("Workspace setup requires durable native runtime storage.");
    }
    if (revision.sandboxDriverId !== undefined) {
      this.validateWorkspaceSetup(
        revision.harness,
        revision.configuration,
        revision.sandboxDriverId,
      );
    } else {
      requireWorkspaceSetupConfiguration(
        revision.configuration,
        kubernetesSetupWorkspaces(revision.harness.mode),
        preparationSettingError,
      );
    }
    return setup;
  }

  private workspaceSetupSecretName(agentId: string): string {
    return `workspace-setup-${sha256Hex(agentId, 12)}`;
  }

  private async deliverWorkspaceSetup(
    revision: AgentRevision,
    setup: WorkspaceSetup | undefined,
    namespace: KubernetesNamespaceAddress,
    completed = false,
  ): Promise<void> {
    if (setup === undefined) {
      return;
    }
    const ownership = { namespaceId: revision.namespaceId, agentId: revision.agentId };
    const name = this.workspaceSetupSecretName(revision.agentId);
    // API failure objects can echo request bodies; never let private content escape this boundary.
    try {
      const existing = await this.getOwned("Secret", name, namespace, ownership);
      const identity = {
        id: setup.id,
        namespaceId: setup.namespaceId,
        agentId: setup.agentId,
        ...(setup.defaultsId === undefined ? {} : { defaultsId: setup.defaultsId }),
      };
      if (existing !== undefined) {
        const data = asRecord(existing.data);
        const raw = required(data?.["setup.json"], "Workspace setup payload");
        const prior = asRecord(JSON.parse(Buffer.from(raw, "base64").toString("utf8")));
        if (
          prior === undefined ||
          Object.entries(identity).some(([key, value]) => prior[key] !== value) ||
          prior.defaultsId !== setup.defaultsId ||
          typeof prior.completed !== "boolean"
        ) {
          throw new OwnershipFailure("Workspace setup delivery identity conflicted.");
        }
        // A lost ready acknowledgement must never restore document bytes after cleanup.
        if (prior.completed === true || (!completed && !setup.completed)) {
          return;
        }
      }
      const payload = {
        ...identity,
        completed: completed || setup.completed,
        ...(completed || setup.completed ? {} : { files: setup.files }),
      };
      const manifest = this.manifest("v1", "Secret", name, ownership, namespace);
      const body = {
        ...manifest,
        metadata: {
          ...manifest.metadata,
          ...(existing === undefined
            ? {}
            : {
                resourceVersion: required(
                  existing.metadata.resourceVersion,
                  "Workspace setup Secret version",
                ),
                uid: required(existing.metadata.uid, "Workspace setup Secret UID"),
              }),
        },
        type: "Opaque",
        data: { "setup.json": Buffer.from(JSON.stringify(payload)).toString("base64") },
      };
      const clients = await this.clients(namespace.plane);
      await this.request(
        () =>
          existing === undefined
            ? clients.core.createNamespacedSecret({ namespace: namespace.name, body })
            : clients.core.replaceNamespacedSecret({ name, namespace: namespace.name, body }),
        { mutating: true },
      );
    } catch (error) {
      this.operationSignal()?.throwIfAborted();
      throw privateWriteFailure("Workspace setup private delivery is unavailable.", error);
    }
  }

  private validateNewGatewaySnapshot(
    revision: AgentRevision,
    workerNamespace?: KubernetesNamespaceAddress,
  ): void {
    const role =
      revision.repositoryCredentials !== undefined && !isNativeStagedRepositoryRevision(revision)
        ? this.repositoryConsumer(revision).role
        : undefined;
    if (this.preparedRepositoryIngress) {
      // Preparation compares the legacy REST-skill rendering too. Validate
      // its settings before replacement but size only the current snapshot.
      this.gatewayToolAndSkillConfiguration(revision, role, true);
    }
    const files = this.gatewaySnapshotFiles(revision);
    let data: Readonly<Record<string, string>>;
    try {
      if (files[GATEWAY_TRACE_SETTINGS_FILE] && gatewayExtensions(revision.platform).length) {
        checkNewTracePluginPolicy(revision.configuration);
      }
      const { admittedRevision } = this.projectGatewayRevision(revision, role);
      data = this.gatewaySnapshot(
        admittedRevision,
        revisionProgram(admittedRevision),
        this.pluginRuntimeSnapshot(admittedRevision)?.runtime,
        files,
        workerNamespace,
      ).data;
    } catch (error) {
      if (
        workerNamespace !== undefined ||
        !(error instanceof ConfigurationFailure || error instanceof GatewayProjectionError)
      ) {
        throw error;
      }
      // Revisions with managed plugin requirements must fail before handoff.
      if (!gatewayExtensions(revision.platform).length && !revision.systemPrompt?.addition) {
        return;
      }
      throw new ConfigurationHarnessError(
        error instanceof GatewayTracePluginConflict
          ? error.message
          : revision.systemPrompt?.addition
            ? "Cannot render the Gateway configuration for oce-system-prompt."
            : "Cannot render the Gateway extension configuration.",
      );
    }
    validateGatewaySnapshotSize(
      data,
      workerNamespace === undefined ? ConfigurationHarnessError : ConfigurationFailure,
    );
  }

  private gatewaySnapshot(
    revision: AgentRevision,
    program: OpenClawProgram,
    runtime: PluginRuntimeSpec | undefined,
    files: Readonly<Record<string, string>>,
    namespace?: KubernetesNamespaceAddress,
  ) {
    // Only the Worker has the audit enrollment target. API admission uses
    // the chart setting for Gateways that will run on the control cluster.
    const runtimeAuditEnabled =
      this.options.runtime !== undefined &&
      (namespace === undefined
        ? this.gatewayRuntimeAuditEnabled &&
          (this.options.executionCluster === undefined || revision.harness.mode === "dedicated")
        : this.runtimeAuditTargetInNamespace(namespace) !== undefined);
    const baseDocument = gatewayTraceDocument(
      gatewaySystemPromptDocument(
        gatewayConfigurationDocument(revision, program, runtime),
        revision.systemPrompt?.addition,
      ),
      this.traceSettings(files),
    );
    const nativeDocument = runtimeAuditEnabled
      ? gatewayAuditPluginDocument(baseDocument, "current")
      : baseDocument;
    return {
      runtimeAuditEnabled,
      baseDocument,
      nativeDocument,
      data: this.gatewaySnapshotData(JSON.stringify(nativeDocument), files),
    };
  }

  private gatewaySnapshotData(document: string, files: Readonly<Record<string, string>>) {
    const ca = this.options.executionCluster?.caBundle;
    return {
      [CONFIGURATION_DOCUMENT]: document,
      ...(ca === undefined ? {} : { "execution-ca.pem": ca }),
      ...files,
    };
  }

  private gatewaySnapshotName(revision: AgentRevision): string {
    return `${this.gatewayRouteName(revision.agentId)}-rev-${sha256Hex(revision.id, 12)}`;
  }

  private validateTraceReceiver(receiver: GatewayTraceSettings["receiver"]): void {
    if (
      !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(receiver.namespace) ||
      !/^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(receiver.service) ||
      Object.keys(receiver.podLabels).length === 0
    ) {
      throw new ConfigurationFailure(
        "Trace receiver requires Kubernetes Service and Namespace names and a Pod selector.",
      );
    }
    validatePort(receiver.port, "Trace receiver port");
    validateKubernetesLabels(receiver.podLabels, "Trace receiver Pod");
  }

  private gatewayTracePolicyName(revision: AgentRevision): string {
    return `${this.gatewaySnapshotName(revision)}-trace`;
  }

  private traceSettings(data?: Readonly<Record<string, string>>): GatewayTraceSettings | undefined {
    const raw = data?.[GATEWAY_TRACE_SETTINGS_FILE];
    if (raw === undefined) {
      return undefined;
    }
    const settings = JSON.parse(raw) as GatewayTraceSettings;
    this.validateTraceReceiver(settings.receiver);
    return settings;
  }

  private gatewayTraceSnapshot(
    revision: AgentRevision,
    snapshot: ManagedKubernetesObject<"ConfigMap"> | undefined,
  ): Record<string, string> {
    if (snapshot !== undefined) {
      const prior = snapshot.data?.[GATEWAY_TRACE_SETTINGS_FILE];
      const ca = snapshot.data?.[GATEWAY_TRACE_CA_FILE];
      return prior === undefined
        ? {}
        : {
            [GATEWAY_TRACE_SETTINGS_FILE]: prior,
            ...(ca === undefined ? {} : { [GATEWAY_TRACE_CA_FILE]: ca }),
          };
    }
    return this.gatewayTraceData(revision);
  }

  private async readManagedGatewaySnapshot(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
    ownership: Ownership,
  ): Promise<ManagedKubernetesObject<"ConfigMap"> | undefined> {
    if (!this.supportsManagedGatewaySnapshot(revision)) {
      return undefined;
    }
    return this.getOwned("ConfigMap", this.gatewaySnapshotName(revision), namespace, ownership);
  }

  private supportsManagedGatewaySnapshot(revision: AgentRevision): boolean {
    return revision.gatewayManagedMode === true && this.options.runtime !== undefined;
  }

  private gatewayTraceData(revision: AgentRevision): Record<string, string> {
    if (this.gatewayTracing === undefined || !this.supportsManagedGatewaySnapshot(revision)) {
      return {};
    }
    const { ca, ...settings } = this.gatewayTracing;
    return {
      [GATEWAY_TRACE_SETTINGS_FILE]: JSON.stringify(settings),
      ...(ca === undefined ? {} : { [GATEWAY_TRACE_CA_FILE]: ca }),
    };
  }

  private async reconcileGatewayTracePolicy(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
    receiver: GatewayTraceSettings["receiver"],
    snapshot: ManagedKubernetesObject<"ConfigMap">,
  ): Promise<void> {
    const uid = required(snapshot.metadata.uid, "Gateway trace snapshot UID");
    const ownership = this.pluginRuntimeOwnership(revision);
    const policy = this.manifest(
      "networking.k8s.io/v1",
      "NetworkPolicy",
      this.gatewayTracePolicyName(revision),
      ownership,
      namespace,
    );
    await this.reconcile(
      {
        ...policy,
        metadata: {
          ...policy.metadata,
          ownerReferences: [
            { apiVersion: "v1", kind: "ConfigMap", name: snapshot.metadata.name, uid },
          ],
        },
        spec: {
          podSelector: ordinaryNetworkPolicySelector({
            "openclaw.dev/workload-role": "gateway",
            "openclaw.dev/namespace": revision.namespaceId,
            "openclaw.dev/agent": revision.agentId,
            "openclaw.dev/revision": revision.id,
          }),
          policyTypes: ["Egress"],
          egress: [
            { to: [this.peer(receiver)], ports: [{ protocol: "TCP", port: receiver.port }] },
          ],
        },
      },
      ownership,
      namespace,
    );
  }

  private gatewayConfiguration(
    revision: AgentRevision,
    workspaceNodeId?: string,
    harnessNamespace?: KubernetesNamespaceAddress,
  ): GatewayConfigurationSnapshot {
    const nativeConfiguration = this.kubernetesGatewayConfigurationDocument(
      revision.configuration,
      revision.compute.admission?.startsWith(HTTP_CHAT_ADMISSION) === true,
    );
    const usesGatewayPasswordEnv = usesGatewayPasswordEnvironment(
      asRecord(asRecord(nativeConfiguration.gateway)?.auth) ?? {},
      asRecord(nativeConfiguration.secrets),
      (setting, requirement) => new GatewaySettingFailure(setting, requirement),
    );
    return {
      name: this.gatewaySnapshotName(revision),
      extensions: gatewayExtensions(revision.platform),
      hasSystemPrompt: Boolean(revision.systemPrompt?.addition),
      revision: revision.revision,
      revisionId: revision.id,
      hasConfiguredSecretBindings: Object.keys(revision.secretBindings ?? {}).length > 0,
      gatewayManagedMode: revision.gatewayManagedMode,
      ...(revision.sandboxPolicy?.repositoryNetworkPolicy !== undefined &&
        this.sandboxDriver?.implementation !== "strands-box" && {
          inspectedWorkspace: true,
        }),
      ...(harnessNamespace === undefined ? {} : { harnessNamespace }),
      usesGatewayPasswordEnv,
      ...(revision.credentialDeployment?.driver.implementation === "strands-box" &&
      isNativeStagedRepositoryRevision(revision) &&
      usesBoxRepositoryRestSkill(revision.configuration)
        ? { boxSkills: true as const }
        : {}),
      usesWritableNativeAdminConfig: this.usesWritableNativeAdminConfig(nativeConfiguration),
      annotations: {
        "openclaw.dev/configuration-id": revision.configurationId,
        "openclaw.dev/configuration-kind": revision.configurationKind,
        "openclaw.dev/configuration-generation": String(revision.configurationGeneration),
      },
      loggingLevel: admittedLoggingLevel(nativeConfiguration),
      ...(workspaceNodeId === undefined ? {} : { workspaceNodeId }),
      ...(this.usesWorkspaceNodeBinding(revision)
        ? { workspaceNodeBinding: this.workspaceNodeBindingName(revision.agentId) }
        : {}),
      ...(revision.harness.id === "openclaw" && revision.harness.mode === "dedicated"
        ? { nativeWorkerProfile: NATIVE_WORKER_PROFILE }
        : {}),
      ...(revision.harness.id === "openclaw" &&
      revision.harness.mode === "dedicated" &&
      workspaceNodeId !== undefined
        ? { nativeWorkerNodeId: workspaceNodeId }
        : {}),
      // Initial workspace setup's directory: the main entry in any letter case, as OpenClaw
      // and the setup rule read it (finding 1144).
      workspace:
        workspaceSetupMainEntry(nativeConfiguration)?.agent?.workspace ??
        asRecord(asRecord(nativeConfiguration.agents)?.defaults)?.workspace ??
        "/home/node/.openclaw/workspace",
    };
  }

  private gatewaySandboxOrigin(revision: AgentRevision): string | undefined {
    if (revision.harness.mode !== "dedicated") {
      return undefined;
    }
    return this.sandboxRouteOrigin(sha256Hex(`${revision.namespaceId}/${revision.agentId}`, 32));
  }

  private sandboxRouteOrigin(agentHash: string): string | undefined {
    const hostname = sandboxHostname(this.options.gatewayRouting);
    if (hostname === undefined) {
      return undefined;
    }
    const port = this.options.gatewayRouting?.public?.externalPort ?? 443;
    const suffix = hostname.slice("*.".length);
    return `https://agent-${agentHash}.${suffix}${port === 443 ? "" : `:${port}`}`;
  }

  // Compute renders mcp.apps.sandboxOrigin and sandboxPort for a dedicated Agent's sandbox route
  // (gatewaySandboxConfiguration); the caller may leave them unset or repeat them. Preparation
  // accepts only the Agent's origin. Admission has no Agent identity, so it accepts any origin
  // of the route's form and preparation still checks the Agent's (finding 2317).
  private requireComputeSandboxRoute(
    configuration: Readonly<OpenClawConfigurationDocument>,
    acceptsOrigin: (origin: unknown) => boolean,
    createError: (setting: string, requirement: string) => Error,
  ): void {
    const mcp = asRecord(configuration.mcp);
    if (configuration.mcp !== undefined && mcp === undefined) {
      throw createError("mcp", "must be an object");
    }
    const apps = asRecord(mcp?.apps);
    if (mcp?.apps !== undefined && apps === undefined) {
      throw createError("mcp.apps", "must be an object");
    }
    if (apps?.sandboxOrigin !== undefined && !acceptsOrigin(apps.sandboxOrigin)) {
      throw createError(
        "mcp.apps.sandboxOrigin",
        "must be unset or match the Compute-owned sandbox route",
      );
    }
    const port = this.options.network.gatewayPort + 1;
    if (apps?.sandboxPort !== undefined && apps.sandboxPort !== port) {
      throw createError(
        "mcp.apps.sandboxPort",
        `must be unset or ${port} to match the Compute-owned sandbox route`,
      );
    }
  }

  // Deployment admission of the settings preparation renders for a dedicated Agent, with the
  // same rules and the caller's messages.
  private requireComputeRenderedSettings(
    harness: RevisionHarnessDescriptor,
    configuration: Readonly<OpenClawConfigurationDocument>,
  ): void {
    if (this.rendersNativeHookRelay(harness)) {
      requireComputeNativeHookRelay(configuration, callerSettingError);
    }
    if (
      harness.mode === "dedicated" &&
      sandboxHostname(this.options.gatewayRouting) !== undefined
    ) {
      this.requireComputeSandboxRoute(
        configuration,
        (origin) => {
          const agentHash =
            typeof origin === "string"
              ? /^https:\/\/agent-([0-9a-f]{32})\./.exec(origin)?.[1]
              : undefined;
          return agentHash !== undefined && origin === this.sandboxRouteOrigin(agentHash);
        },
        callerSettingError,
      );
    }
  }

  // Compute relays native hooks for Dedicated Codex when it runs the Gateway behind routing.
  private rendersNativeHookRelay(harness: RevisionHarnessDescriptor): boolean {
    return (
      harness.mode === "dedicated" &&
      harness.id === "codex" &&
      this.options.runtime !== undefined &&
      this.options.gatewayRouting !== undefined
    );
  }

  private hasCallbackDriver(providers: readonly string[]): boolean {
    return this.channelDrivers.some(
      ({ provider, driver }) =>
        driver.publicCallbackPath !== undefined && providers.includes(provider),
    );
  }

  private channelHostname(): string | undefined {
    return this.options.gatewayRouting?.public?.domains.find(
      ({ purpose }) => purpose === "channels",
    )?.hostname;
  }

  private requireChannelCallbacks(configuration: OpenClawConfigurationDocument) {
    const result = resolveChannelCallbacks(configuration, this.channelDrivers);
    if (result.length && !this.channelHostname()) {
      throw callerSettingError(
        "channels",
        "requires a public Gateway domain with purpose channels",
      );
    }
    return result;
  }

  private revisionCallbacks(revision: Readonly<AgentRevision>) {
    const result = this.requireChannelCallbacks(revision.configuration);
    if (
      result.length &&
      (!revision.gatewayManagedMode ||
        revision.harness.mode !== "dedicated" ||
        !this.options.runtime)
    ) {
      throw new ConfigurationHarnessError(
        "Public channel callbacks require a Dedicated Gateway runtime with gatewayManagedMode enabled.",
      );
    }
    return result;
  }

  private gatewayToolAndSkillConfiguration(
    revision: AgentRevision,
    repositoryRole: "gateway" | "agent" | undefined,
    includeRestSkill = !this.preparedRepositoryIngress,
  ): OpenClawConfigurationDocument {
    let nativeConfiguration =
      repositoryRole !== "gateway"
        ? revision.configuration
        : repositoryNativeConfiguration(revision.configuration);
    // Box's Shell cannot open image paths, so a Box Harness reads the Pod's copy.
    const skillsDirectory =
      revision.credentialDeployment?.driver.implementation === "strands-box"
        ? BOX_SKILLS_DIRECTORY
        : undefined;
    if (skillsDirectory !== undefined) {
      nativeConfiguration = withoutBundledSkills(nativeConfiguration);
    }
    if (isNativeStagedRepositoryRevision(revision)) {
      const injection = revision.credentialDeployment?.bindings.find(
        ({ bindingRef }) => bindingRef === "repository",
      )?.injectionPolicy;
      const grants = revision.sandboxPolicy?.repositoryNetworkPolicy?.grants ?? [];
      const publicationAllowed = grants.some(({ repository }) => {
        const publication = githubPullRequestCreationRequest(repository);
        return injection?.allowedRequests.some((rule) =>
          isDeepStrictEqual(currentRepositoryRequest(injectionRequestMatch(rule)), publication),
        );
      });
      nativeConfiguration = repositoryRestSkillConfiguration(
        nativeConfiguration,
        publicationAllowed ||
          injection?.allowedRequests.some(
            (rule) =>
              isGitHubIssueCreationRequest(injectionRequestMatch(rule)) ||
              isGitHubApiReadRequest(injectionRequestMatch(rule)),
          ) === true,
        skillsDirectory,
      );
    } else if (
      revision.harness.id === "codex" &&
      revision.harness.mode === "dedicated" &&
      includeRestSkill &&
      revision.repositoryCredentials !== undefined &&
      revision.repositoryCredentials.authorization === undefined
    ) {
      nativeConfiguration = includeRepositoryRestSkill(nativeConfiguration, skillsDirectory);
    }
    // Dedicated OpenClaw tools on OpenShell reach direct credentials only through the packaged reader.
    const deployment = revision.credentialDeployment;
    if (
      revision.harness.id === "openclaw" &&
      revision.harness.mode === "dedicated" &&
      deployment?.driver.implementation === "openshell" &&
      deployment.bindings.some(({ consumer }) => consumer.kind === "credential_source")
    ) {
      nativeConfiguration = includeDirectCredentialSkill(nativeConfiguration);
    }
    return nativeConfiguration;
  }

  private projectGatewayRevision(
    revision: AgentRevision,
    repositoryRole: "gateway" | "agent" | undefined,
    includeRestSkill?: boolean,
  ): { nativeConfiguration: OpenClawConfigurationDocument; admittedRevision: AgentRevision } {
    const nativeConfiguration = this.gatewayToolAndSkillConfiguration(
      revision,
      repositoryRole,
      includeRestSkill,
    );
    const admittedNativeConfiguration = this.gatewayNativeHookRelayConfiguration(
      revision,
      this.gatewaySandboxConfiguration(
        revision,
        this.kubernetesGatewayConfigurationDocument(
          modelProviderConfiguration(
            nativeConfiguration,
            revision.harness,
            savedModelProvider(revision.harness.configuration),
          ),
          revision.compute.admission?.startsWith(HTTP_CHAT_ADMISSION) === true,
        ),
      ),
    );
    return {
      nativeConfiguration,
      admittedRevision: { ...revision, configuration: admittedNativeConfiguration },
    };
  }

  private gatewayNativeHookRelayConfiguration(
    revision: AgentRevision,
    configuration: OpenClawConfigurationDocument,
  ): OpenClawConfigurationDocument {
    if (!this.rendersNativeHookRelay(revision.harness)) {
      return configuration;
    }
    // Defined whenever gatewayRouting is; the check narrows the type.
    const endpoint = this.getGatewayEndpoint(revision);
    if (endpoint === undefined) {
      return configuration;
    }
    requireComputeNativeHookRelay(configuration, preparationSettingError);
    const document = structuredClone(configuration) as Record<string, OpenClawConfigurationValue>;
    let appServer = document;
    for (const key of NATIVE_HOOK_RELAY_PATH) {
      appServer[key] ??= {};
      appServer = appServer[key] as Record<string, OpenClawConfigurationValue>;
    }
    // The Gateway writes each credential into the Harness filesystem through Codex, and
    // the Harness entrypoint creates this directory under its own HOME.
    const harnessHome = this.sandboxDriverForRevision(revision)?.harnessHome ?? HARNESS_HOME;
    // Driver registration (packages/occ driver-contract) refuses a non-normalized HOME.
    if (!posix.isAbsolute(harnessHome)) {
      throw new ConfigurationFailure("SandboxDriver Harness HOME must be an absolute path.");
    }
    appServer.nativeHookRelay = {
      url: `${endpoint.replace(/^wss:/, "https:")}/node/__openclaw__/native-hook`,
      credentialDirectory: posix.join(harnessHome, NATIVE_HOOK_CREDENTIAL_DIRECTORY),
    };
    return document;
  }

  private gatewaySandboxConfiguration(
    revision: AgentRevision,
    configuration: OpenClawConfigurationDocument,
  ): OpenClawConfigurationDocument {
    const origin = this.gatewaySandboxOrigin(revision);
    if (origin === undefined) {
      return configuration;
    }
    this.requireComputeSandboxRoute(
      configuration,
      (candidate) => candidate === origin,
      preparationSettingError,
    );
    const mcp = asRecord(configuration.mcp);
    const apps = asRecord(mcp?.apps);
    const port = this.options.network.gatewayPort + 1;
    return {
      ...configuration,
      mcp: {
        ...(mcp as Record<string, OpenClawConfigurationValue> | undefined),
        apps: {
          ...(apps as Record<string, OpenClawConfigurationValue> | undefined),
          sandboxOrigin: origin,
          sandboxPort: port,
        },
      },
    };
  }

  private kubernetesGatewayConfigurationDocument(
    configuration: OpenClawConfigurationDocument,
    defaultHttpChat = true,
  ): OpenClawConfigurationDocument {
    validatePlaintextNativeGateway(
      configuration,
      (setting, requirement) => new GatewaySettingFailure(setting, requirement),
    );
    validateCodexApprovalPolicySetting(
      configuration,
      (setting, requirement) => new GatewaySettingFailure(setting, requirement),
    );
    const gatewayRecord = asRecord(configuration.gateway);
    if (configuration.gateway !== undefined && gatewayRecord === undefined) {
      throw new GatewaySettingFailure("gateway", "must be an object");
    }
    const gateway = (gatewayRecord ?? {}) as Record<string, OpenClawConfigurationValue>;
    validateRoutableNativeListener(
      configuration,
      (setting, requirement) => new GatewaySettingFailure(setting, requirement),
    );
    const http = asRecord(gateway.http);
    const endpoints = asRecord(http?.endpoints);
    const chat = asRecord(endpoints?.chatCompletions);
    for (const [setting, value, record] of [
      ["gateway.http", gateway.http, http],
      ["gateway.http.endpoints", http?.endpoints, endpoints],
      ["gateway.http.endpoints.chatCompletions", endpoints?.chatCompletions, chat],
    ] as const) {
      if (value !== undefined && record === undefined) {
        throw new GatewaySettingFailure(setting, "must be an object");
      }
    }
    if (chat?.enabled !== undefined && typeof chat.enabled !== "boolean") {
      throw new GatewaySettingFailure(
        "gateway.http.endpoints.chatCompletions.enabled",
        "must be a boolean",
      );
    }
    const chatEnabled = chat?.enabled === true || (defaultHttpChat && chat?.enabled !== false);
    const authRecord = asRecord(gateway.auth);
    if (gateway.auth !== undefined && authRecord === undefined) {
      throw new GatewaySettingFailure("gateway.auth", "must be an object");
    }
    const auth = (authRecord ?? {}) as Record<string, OpenClawConfigurationValue>;
    const trustedProxyRecord = asRecord(auth.trustedProxy);
    if (auth.trustedProxy !== undefined && trustedProxyRecord === undefined) {
      throw new GatewaySettingFailure("gateway.auth.trustedProxy", "must be an object");
    }
    const trustedProxy = (trustedProxyRecord ?? {}) as Record<string, OpenClawConfigurationValue>;
    if (
      trustedProxy.delegation !== undefined &&
      !isDeepStrictEqual(trustedProxy.delegation, {
        credentialFile: `${BROWSER_DELEGATION_DIRECTORY}/${BROWSER_DELEGATION_KEY}`,
      })
    ) {
      throw new GatewaySettingFailure(
        "gateway.auth.trustedProxy.delegation",
        "must match the Kubernetes Compute browser delegation policy",
      );
    }
    const identityScopesRecord = asRecord(auth.identityScopes);
    if (auth.identityScopes !== undefined && identityScopesRecord === undefined) {
      throw new GatewaySettingFailure("gateway.auth.identityScopes", "must be an object");
    }
    const identityScopes = identityScopesRecord as
      Record<string, OpenClawConfigurationValue> | undefined;
    const unsupported = unsupportedNativeGatewayAuthFields(auth);
    if (unsupported.length > 0) {
      throw new GatewaySettingFailure(
        `gateway.auth.${unsupported[0]}`,
        "is not a supported native gateway authentication field",
      );
    }
    if (auth.mode !== undefined && auth.mode !== "trusted-proxy") {
      throw new GatewaySettingFailure(
        "gateway.auth.mode",
        "must be trusted-proxy: Kubernetes Compute supports only native trusted-proxy gateway authentication",
      );
    }
    usesGatewayPasswordEnvironment(
      auth,
      asRecord(configuration.secrets),
      (setting, requirement) => new GatewaySettingFailure(setting, requirement),
    );
    if (gateway.trustedProxies !== undefined) {
      const installation = trustedProxyCidrSet(
        this.options.network.gatewayTrustedProxyCidrs,
        "Trusted proxy CIDR",
      );
      let submitted: ReadonlySet<string> | undefined;
      try {
        submitted = trustedProxyCidrSet(gateway.trustedProxies, "Kubernetes native trustedProxies");
      } catch (error) {
        if (!(error instanceof ConfigurationFailure)) {
          throw error;
        }
      }
      if (submitted === undefined || !cidrSetsEqual(submitted, installation)) {
        throw new GatewaySettingFailure(
          "gateway.trustedProxies",
          "must be omitted or match the Installation's network.gatewayTrustedProxyCidrs",
        );
      }
    }
    if (gateway.allowRealIpFallback !== undefined && gateway.allowRealIpFallback !== true) {
      throw new GatewaySettingFailure(
        "gateway.allowRealIpFallback",
        "must be true when set: native trusted-proxy authentication requires it",
      );
    }
    if (trustedProxy.userHeader !== undefined && trustedProxy.userHeader !== TRUSTED_PROXY_HEADER) {
      throw new GatewaySettingFailure(
        "gateway.auth.trustedProxy.userHeader",
        `must be ${TRUSTED_PROXY_HEADER} when set`,
      );
    }
    refuseInvalidTrustedProxyIdentities(
      trustedProxy,
      (setting, requirement) => new GatewaySettingFailure(setting, requirement),
    );
    const allowUsers = trustedProxy.allowUsers;
    if (trustedProxy.allowLoopback !== undefined && trustedProxy.allowLoopback !== false) {
      throw new GatewaySettingFailure(
        "gateway.auth.trustedProxy.allowLoopback",
        "must be false when set",
      );
    }
    if (
      identityScopes !== undefined &&
      !isDeepStrictEqual(identityScopes[TRUSTED_PROXY_IDENTITY], ["operator.admin"])
    ) {
      throw new GatewaySettingFailure(
        "gateway.auth.identityScopes",
        `must grant ${TRUSTED_PROXY_IDENTITY} exactly operator.admin when set`,
      );
    }
    const admittedIdentities = new Set(
      Array.isArray(allowUsers) ? allowUsers : [TRUSTED_PROXY_IDENTITY],
    );
    if (
      identityScopes !== undefined &&
      Object.entries(identityScopes).some(
        ([identity, scopes]) =>
          identity === "" ||
          identity.trim() !== identity ||
          !admittedIdentities.has(identity) ||
          !Array.isArray(scopes) ||
          scopes.some((scope) => typeof scope !== "string" || !NATIVE_OPERATOR_SCOPES.has(scope)),
      )
    ) {
      throw new GatewaySettingFailure(
        "gateway.auth.identityScopes",
        "must map nonblank, trimmed identities in trustedProxy.allowUsers to arrays of supported operator scopes",
      );
    }
    const deviceAutoApprove = asRecord(trustedProxy.deviceAutoApprove);
    if (
      Array.isArray(allowUsers) &&
      allowUsers.some((user) => user !== TRUSTED_PROXY_IDENTITY) &&
      Array.isArray(deviceAutoApprove?.scopes) &&
      deviceAutoApprove.scopes.some(
        (scope) => typeof scope === "string" && scope.trim() === "operator.admin",
      )
    ) {
      // Upstream unions device and identity grants; an admin device grant would
      // silently elevate every admitted human, regardless of identityScopes.
      throw new GatewaySettingFailure(
        "gateway.auth.trustedProxy.deviceAutoApprove.scopes",
        "must exclude operator.admin when allowUsers includes human identities; grant administrators through identityScopes instead",
      );
    }
    const requiredHeaders = trustedProxy.requiredHeaders;
    if (
      requiredHeaders !== undefined &&
      (!Array.isArray(requiredHeaders) ||
        requiredHeaders.some(
          (header) => typeof header !== "string" || header === "" || header.trim() !== header,
        ))
    ) {
      throw new GatewaySettingFailure(
        "gateway.auth.trustedProxy.requiredHeaders",
        "must be an array of nonblank, trimmed header names when set",
      );
    }
    if (
      this.options.gatewayRouting !== undefined &&
      Array.isArray(requiredHeaders) &&
      requiredHeaders.some((header) =>
        ROUTE_REMOVED_REQUEST_HEADERS.has((header as string).toLowerCase()),
      )
    ) {
      // The operator HTTPRoute strips these, so requiring one would refuse OCC's own access.
      throw new GatewaySettingFailure(
        "gateway.auth.trustedProxy.requiredHeaders",
        `must not require a header the Gateway route removes (${[...ROUTE_REMOVED_REQUEST_HEADERS].join(", ")})`,
      );
    }
    // Native HTTP APIs such as /tools/invoke and /sessions/<key>/kill ignore identityScopes:
    // a trusted-proxy request without x-openclaw-scopes receives OpenClaw's default operator
    // scopes, operator.admin included. Routed access must therefore require the scope
    // header even for the shared machine identity: chat and admin routes set distinct
    // ceilings. Explicit human ingress needs the same fail-closed requirement.
    const admitsHumans =
      Array.isArray(allowUsers) && allowUsers.some((user) => user !== TRUSTED_PROXY_IDENTITY);
    const requiredHeadersWithScopes = (requiredHeaders as readonly string[] | undefined)?.some(
      (header) => header.toLowerCase() === TRUSTED_PROXY_SCOPES_HEADER,
    )
      ? requiredHeaders
      : [
          ...((requiredHeaders as readonly string[] | undefined) ?? []),
          TRUSTED_PROXY_SCOPES_HEADER,
        ];
    // OpenClaw binds its MCP Apps sandbox listener on mcp.apps.sandboxPort, else
    // gatewayPort + 1: at startup when MCP Apps are enabled, lazily otherwise. The private
    // status listener binds first, so the Gateway would fail with EADDRINUSE on 18791.
    const apps = asRecord(asRecord(configuration.mcp)?.apps);
    if (apps?.sandboxPort === PLUGIN_RUNTIME_STATUS_PORT) {
      throw new GatewaySettingFailure(
        "mcp.apps.sandboxPort",
        `cannot use the reserved runtime status port ${PLUGIN_RUNTIME_STATUS_PORT}`,
      );
    }
    if (
      apps?.sandboxPort === undefined &&
      apps?.enabled === true &&
      this.options.network.gatewayPort + 1 === PLUGIN_RUNTIME_STATUS_PORT
    ) {
      throw new GatewaySettingFailure(
        "mcp.apps.sandboxPort",
        `must be set when MCP Apps are enabled: its default, the Gateway port + 1, is the reserved runtime status port ${PLUGIN_RUNTIME_STATUS_PORT}`,
      );
    }
    return {
      ...configuration,
      gateway: {
        ...gateway,
        ...(defaultHttpChat
          ? {
              http: {
                ...http,
                endpoints: { ...endpoints, chatCompletions: { ...chat, enabled: chatEnabled } },
              },
            }
          : {}),
        // Omitted and auto resolve to loopback unless OpenClaw detects a container,
        // and containerd on cgroup v2 leaves no marker it recognizes (finding 996).
        bind: gateway.bind === "custom" ? "custom" : "lan",
        trustedProxies: [...this.options.network.gatewayTrustedProxyCidrs],
        allowRealIpFallback: true,
        auth: {
          ...auth,
          mode: "trusted-proxy",
          trustedProxy: {
            ...trustedProxy,
            ...((defaultHttpChat && chatEnabled) ||
            admitsHumans ||
            this.options.gatewayRouting !== undefined
              ? { requiredHeaders: requiredHeadersWithScopes }
              : {}),
            userHeader: TRUSTED_PROXY_HEADER,
            allowUsers: allowUsers ?? [TRUSTED_PROXY_IDENTITY],
            ...(this.options.runtime !== undefined &&
            this.options.gatewayRouting !== undefined &&
            this.usesWritableNativeAdminConfig(configuration)
              ? {
                  delegation: {
                    credentialFile: `${BROWSER_DELEGATION_DIRECTORY}/${BROWSER_DELEGATION_KEY}`,
                  },
                }
              : {}),
          },
          identityScopes: identityScopes ?? { [TRUSTED_PROXY_IDENTITY]: ["operator.admin"] },
        },
      },
    };
  }

  private usesWritableNativeAdminConfig(configuration: OpenClawConfigurationDocument): boolean {
    const gateway = asRecord(configuration.gateway);
    const auth = asRecord(gateway?.auth);
    const trustedProxy = asRecord(auth?.trustedProxy);
    const identityScopes = asRecord(auth?.identityScopes)?.["occ-workspace-files"];
    const controlUi = asRecord(gateway?.controlUi);
    return (
      auth?.mode === "trusted-proxy" &&
      trustedProxy?.userHeader === "x-occ-identity" &&
      Array.isArray(trustedProxy.allowUsers) &&
      trustedProxy.allowUsers.includes("occ-workspace-files") &&
      Array.isArray(identityScopes) &&
      identityScopes.includes("operator.admin") &&
      controlUi?.enabled === true &&
      Array.isArray(controlUi.allowedOrigins) &&
      controlUi.allowedOrigins.some(
        (origin) => typeof origin === "string" && origin.trim().length > 0,
      ) &&
      controlUi.dangerouslyDisableDeviceAuth !== true &&
      controlUi.dangerouslyAllowHostHeaderOriginFallback !== true
    );
  }

  private gatewayMembershipLabels(routing = this.options.gatewayRouting): Record<string, string> {
    if (routing === undefined) {
      return {};
    }
    return {
      [GATEWAY_MEMBERSHIP_LABEL]: gatewayMembership(routing),
    };
  }

  private harnessRoutePath(ownership: Ownership): string {
    return `/namespaces/${ownership.namespaceId}/agents/${required(ownership.agentId, "Harness Agent ID")}`;
  }

  private executionProxyPeer(): KubernetesWorkloadPeer {
    const routing = this.options.executionCluster!.harnessRouting;
    return {
      namespace: routing.envoyNamespace,
      podLabels: {
        "app.kubernetes.io/component": "proxy",
        "app.kubernetes.io/managed-by": "envoy-gateway",
        "app.kubernetes.io/name": "envoy",
        "gateway.envoyproxy.io/owning-gateway-namespace": routing.gatewayNamespace,
        "gateway.envoyproxy.io/owning-gateway-name": routing.gatewayName,
      },
    };
  }

  private async reconcileHarnessRoute(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
  ): Promise<void> {
    const execution = this.options.executionCluster;
    if (execution === undefined) {
      return;
    }
    const ownership = {
      namespaceId: revision.namespaceId,
      agentId: revision.agentId,
      servicePrincipalId: revision.servicePrincipalId,
    };
    const name = `agent-${sha256Hex(revision.agentId, 12)}`;
    const service = await this.getOwned("Service", name, namespace, ownership);
    if (service === undefined) {
      throw new DependencyUnavailableError("Harness Service is unavailable.");
    }
    const route = this.manifest(GATEWAY_API_VERSION, "HTTPRoute", name, ownership, namespace);
    await this.reconcile(
      {
        ...route,
        metadata: {
          ...route.metadata,
          ownerReferences: [
            {
              apiVersion: "v1",
              kind: "Service",
              name,
              uid: required(service.metadata.uid, "Harness Service UID"),
              controller: false,
              blockOwnerDeletion: false,
            },
          ],
        },
        spec: {
          hostnames: [execution.harnessRouting.hostname],
          parentRefs: [
            {
              group: "gateway.networking.k8s.io",
              kind: "Gateway",
              namespace: execution.harnessRouting.gatewayNamespace,
              name: execution.harnessRouting.gatewayName,
              sectionName: GATEWAY_LISTENER_SECTION,
            },
          ],
          rules: [
            { path: this.harnessRoutePath(ownership), upstream: "/", port: AGENT_TRANSPORT_PORT },
            {
              path: `${this.harnessRoutePath(ownership)}/plugin-status`,
              upstream: "/openclaw/plugin-runtime/remote-status",
              port: PLUGIN_RUNTIME_STATUS_PORT,
            },
          ].map(({ path, upstream, port }) => ({
            matches: [{ path: { type: "Exact", value: path } }],
            filters: [
              {
                type: "URLRewrite",
                urlRewrite: { path: { type: "ReplaceFullPath", replaceFullPath: upstream } },
              },
            ],
            backendRefs: [{ group: "", kind: "Service", name, port }],
          })),
        },
      },
      ownership,
      namespace,
    );
  }

  private gatewayRouteName(agentId: string): string {
    return `gateway-${sha256Hex(agentId, 12)}`;
  }

  // Private chat and public callbacks both need a backend that cannot follow
  // the Agent Service to a different revision while Envoy applies a withdrawal.
  private revisionGatewayServiceName(revision: AgentRevision): string {
    return `chat-${sha256Hex(revision.agentId, 12)}-rev-${sha256Hex(revision.id, 12)}`;
  }

  private revisionGatewaySelector(revision: AgentRevision) {
    return {
      ...this.gatewayServiceSelector(revision, this.gatewayRouteName(revision.agentId)),
      "openclaw.dev/revision": revision.id,
    };
  }

  private async callbackRoute(
    revision: AgentRevision,
    ownership: Ownership,
    namespace: KubernetesNamespaceAddress,
    callbacks: readonly ChannelCallback[],
  ) {
    const service = await this.getOwned(
      "Service",
      this.revisionGatewayServiceName(revision),
      namespace,
      { ...ownership, revisionId: revision.id },
    );
    if (
      !service?.metadata.uid ||
      service.metadata.deletionTimestamp ||
      service.spec?.type !== "ClusterIP" ||
      !isDeepStrictEqual(service.spec.selector, this.revisionGatewaySelector(revision)) ||
      !this.gatewayServicePortsMatch(service)
    ) {
      return undefined;
    }
    // A recovered snapshot must still dispatch to the same authenticated handlers.
    const snapshot = await this.getOwned(
      "ConfigMap",
      this.gatewaySnapshotName(revision),
      namespace,
      ownership,
    );
    const document = snapshot?.data?.[CONFIGURATION_DOCUMENT];
    if (!snapshot?.immutable || snapshot.metadata.deletionTimestamp || !document) {
      return undefined;
    }
    try {
      const rendered = JSON.parse(document) as OpenClawConfigurationDocument;
      if (!isDeepStrictEqual(resolveChannelCallbacks(rendered, this.channelDrivers), callbacks)) {
        return undefined;
      }
    } catch {
      // Do not expose values from the rendered Configuration in diagnostics.
      return undefined;
    }
    const rules = callbacks.map(({ provider, path }) =>
      this.gatewayRewriteRouteRule(service.metadata.name, {
        access: "channels",
        method: "POST",
        path: `${this.gatewayRoutePath(revision)}/channels/${provider}`,
        target: path,
      }),
    );
    return this.gatewayRoute(revision, ownership, namespace, service, { channels: rules });
  }

  private gatewayRoutePath(revision: Pick<AgentRevision, "namespaceId" | "agentId">): string {
    return `/namespaces/${required(revision.namespaceId, "AgentRevision Namespace ID")}/agents/${required(
      revision.agentId,
      "Agent ID",
    )}`;
  }

  private gatewayRouteHeaderFilter(
    access:
      | "operator"
      | "chat"
      | "browser"
      | "audit-message"
      | "node"
      | "node-transfer"
      | "sandbox"
      | "channels",
  ): KubernetesRecord {
    return {
      type: "RequestHeaderModifier",
      requestHeaderModifier: {
        set: [
          ...(access === "operator" || access === "chat" || access === "audit-message"
            ? [
                { name: TRUSTED_PROXY_HEADER, value: TRUSTED_PROXY_IDENTITY },
                // Replace client authority before either HTTP or WebSocket reaches native auth.
                {
                  name: TRUSTED_PROXY_SCOPES_HEADER,
                  value: {
                    chat: "operator.sessions.write",
                    "audit-message": AUDIT_MESSAGE_SCOPE,
                    operator: "operator.admin",
                  }[access],
                },
              ]
            : []),
          {
            name: "x-real-ip",
            value: "%DOWNSTREAM_DIRECT_REMOTE_ADDRESS_WITHOUT_PORT%",
          },
        ],
        remove: [
          ...(access === "node-transfer" || access === "channels" ? [] : ["authorization"]),
          "cookie",
          "forwarded",
          "x-forwarded-for",
          ...(access === "browser" ? [] : [BROWSER_DELEGATION_HEADER]),
          ...(access === "channels" ? ["upgrade"] : []),
          ...(access === "sandbox" || access === "channels"
            ? [
                "x-forwarded-host",
                "x-forwarded-port",
                "x-forwarded-proto",
                "x-forwarded-client-cert",
              ]
            : []),
          ...(access === "node" ||
          access === "node-transfer" ||
          access === "sandbox" ||
          access === "channels"
            ? [
                TRUSTED_PROXY_SCOPES_HEADER,
                TRUSTED_PROXY_HEADER,
                "x-api-key",
                "tailscale-user-login",
                "tailscale-user-name",
                "tailscale-user-profile-pic",
                "tailscale-funnel-request",
              ]
            : []),
        ],
      },
    };
  }

  private gatewayRouteBackendRef(
    serviceName: string,
    port = this.options.network.gatewayPort,
  ): KubernetesRecord {
    return {
      group: "",
      kind: "Service",
      name: serviceName,
      port,
    };
  }

  private gatewayRewriteRouteRule(
    serviceName: string,
    {
      access,
      path,
      target = "/",
      match = "Exact",
      method,
    }: {
      readonly access:
        "operator" | "browser" | "audit-message" | "node" | "node-transfer" | "chat" | "channels";
      readonly path: string;
      readonly target?: string;
      readonly match?: "Exact" | "PathPrefix";
      readonly method?: "POST";
    },
  ): KubernetesRecord {
    return {
      matches: [
        {
          ...(method === undefined ? {} : { method }),
          path: { type: match, value: path },
          // Only delegated subjects enter the browser path. Otherwise a caller
          // with the service key can select a machine identity here and skip
          // the native Gateway's revision credential check for delegated users.
          ...(access === "browser" && {
            headers: [
              {
                type: "RegularExpression",
                name: TRUSTED_PROXY_HEADER,
                value: `^${BROWSER_SUBJECT_PREFIX}[0-9a-f]{64}$`,
              },
            ],
          }),
        },
      ],
      filters: [
        {
          type: "URLRewrite",
          urlRewrite: {
            path:
              match === "Exact"
                ? { type: "ReplaceFullPath", replaceFullPath: target }
                : { type: "ReplacePrefixMatch", replacePrefixMatch: target },
          },
        },
        this.gatewayRouteHeaderFilter(access),
      ],
      ...(access === "chat" && { timeouts: { request: "660s", backendRequest: "600s" } }),
      backendRefs: [this.gatewayRouteBackendRef(serviceName)],
    };
  }

  private gatewayRouteRules(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
    serviceName: string,
    access: "operator" | "node" | "sandbox",
    publishUserRoutes: boolean,
  ): KubernetesRecord[] {
    if (access === "sandbox") {
      return [
        {
          // Upstream's public shell and renderer only use the separate sandbox listener.
          matches: ["GET", "HEAD"].map((method) => ({
            method,
            path: { type: "PathPrefix", value: "/" },
          })),
          filters: [this.gatewayRouteHeaderFilter("sandbox")],
          backendRefs: [
            this.gatewayRouteBackendRef(serviceName, this.options.network.gatewayPort + 1),
          ],
        },
      ];
    }

    const path = this.gatewayRoutePath(revision);
    if (access === "operator") {
      const rules = [this.gatewayRewriteRouteRule(serviceName, { access, path })];
      if (publishUserRoutes && this.runtimeAuditTargetInNamespace(namespace)) {
        rules.push(
          this.gatewayRewriteRouteRule(serviceName, {
            access: "audit-message",
            path: auditMessageRoute(revision),
          }),
        );
      }
      if (publishUserRoutes && this.getGatewayBrowserEndpoint(revision) !== undefined) {
        const browserPath = `/native-browser${path}`;
        rules.push(
          this.gatewayRewriteRouteRule(serviceName, { access: "browser", path: browserPath }),
          this.gatewayRewriteRouteRule(serviceName, {
            access: "browser",
            path: `${browserPath}/`,
            match: "PathPrefix",
          }),
        );
      }
      rules.push(
        this.gatewayRewriteRouteRule(serviceName, {
          access,
          path: `${path}/`,
          match: "PathPrefix",
        }),
      );
      return rules;
    }

    return this.gatewayNodeRules(path, serviceName, revision.harness.id === "codex");
  }

  private gatewayNodeRules(
    path: string,
    serviceName: string,
    nativeHook: boolean,
  ): KubernetesRecord[] {
    const nodePath = `${path}/node`;
    const rules = [
      this.gatewayRewriteRouteRule(serviceName, { access: "node", path: nodePath }),
      this.gatewayRewriteRouteRule(serviceName, {
        access: "node",
        path: `${nodePath}/__openclaw__/worker`,
        target: "/__openclaw__/worker",
      }),
    ];
    if (nativeHook) {
      rules.push(
        this.gatewayRewriteRouteRule(serviceName, {
          access: "node-transfer",
          path: `${nodePath}/__openclaw__/native-hook/`,
          target: "/__openclaw__/native-hook/",
          match: "PathPrefix",
          method: "POST",
        }),
      );
    }
    for (const transfer of ["worker-bundle/v1", "worker-transfer/v1"]) {
      const target = `/__openclaw__/${transfer}/`;
      rules.push(
        this.gatewayRewriteRouteRule(serviceName, {
          access: "node-transfer",
          path: `${nodePath}${target}`,
          target,
          match: "PathPrefix",
        }),
      );
    }
    return rules;
  }

  private verifyGatewayRoutingConfiguration(revision: {
    readonly configuration: OpenClawConfigurationDocument;
    readonly harness: Pick<RevisionHarnessDescriptor, "mode">;
  }): void {
    if (this.options.executionCluster !== undefined && revision.harness.mode !== "dedicated") {
      throw new ConfigurationFailure("Two-cluster execution supports only dedicated Harnesses.");
    }
    if (
      this.options.runtime !== undefined &&
      revision.harness.mode === "dedicated" &&
      (this.options.gatewayRouting === undefined || this.nodeEnrollment === undefined)
    ) {
      throw new ConfigurationFailure(DEDICATED_STORAGE_ROUTING_REQUIRED);
    }
    if (this.options.gatewayRouting === undefined) {
      return;
    }
    const gateway = asRecord(revision.configuration.gateway);
    const auth = asRecord(gateway?.auth);
    const trustedProxy = asRecord(auth?.trustedProxy);
    const trustedProxies = gateway?.trustedProxies;
    if (auth?.mode !== "trusted-proxy") {
      throw new ConfigurationFailure(
        "Gateway routing requires native trusted-proxy authentication.",
      );
    }
    const unsupported = unsupportedNativeGatewayAuthFields(auth);
    if (unsupported.length > 0) {
      throw new ConfigurationFailure(
        `Gateway routing native configuration contains unsupported auth field ${unsupported[0]}.`,
      );
    }
    if (trustedProxy?.userHeader !== "x-occ-identity") {
      throw new ConfigurationFailure(
        "Gateway routing requires native trustedProxy.userHeader x-occ-identity.",
      );
    }
    if (
      !Array.isArray(trustedProxy.allowUsers) ||
      !trustedProxy.allowUsers.includes("occ-workspace-files")
    ) {
      throw new ConfigurationFailure(
        "Gateway routing requires native trustedProxy.allowUsers to include occ-workspace-files.",
      );
    }
    const identityScopes = asRecord(auth?.identityScopes);
    const workspaceFileScopes = identityScopes?.["occ-workspace-files"];
    if (!Array.isArray(workspaceFileScopes) || !workspaceFileScopes.includes("operator.admin")) {
      throw new ConfigurationFailure(
        "Gateway routing requires native identityScopes to grant operator.admin.",
      );
    }
    if (gateway?.allowRealIpFallback !== true) {
      throw new ConfigurationFailure(
        "Gateway routing requires native allowRealIpFallback to be enabled.",
      );
    }
    if (
      !Array.isArray(trustedProxies) ||
      !trustedProxies.some((proxy) => typeof proxy === "string" && proxy.trim().length > 0)
    ) {
      throw new ConfigurationFailure(
        "Gateway routing requires explicitly configured native trustedProxies.",
      );
    }
  }

  private gatewayRoute(
    revision: AgentRevision,
    ownership: Ownership,
    namespace: KubernetesNamespaceAddress,
    service: ManagedKubernetesObject<"Service">,
    target: "operator" | "node" | "sandbox" | { channels: KubernetesRecord[] } = "operator",
    publishUserRoutes = true,
  ): ManagedKubernetesObject<"HTTPRoute"> | undefined {
    const routing = this.options.gatewayRouting;
    if (!routing) {
      return undefined;
    }
    const access = typeof target === "string" ? target : "channels";
    let hostname: string | undefined = gatewayRoutingHostname(routing);
    if (access === "sandbox") {
      const origin = this.gatewaySandboxOrigin(revision);
      hostname = origin && new URL(origin).hostname;
    } else if (access === "channels") {
      hostname = this.channelHostname();
    }
    if (!hostname) {
      return undefined;
    }
    const name = `${this.gatewayRouteName(revision.agentId)}${access === "operator" ? "" : `-${access}`}`;
    const route = this.manifest(GATEWAY_API_VERSION, "HTTPRoute", name, ownership, namespace);
    return {
      ...route,
      metadata: {
        ...route.metadata,
        annotations: {
          ...route.metadata.annotations,
          ...gatewayRevisionAnnotations(revision),
        },
        ...(service.metadata.uid === undefined
          ? {}
          : {
              ownerReferences: [
                {
                  apiVersion: "v1",
                  kind: "Service",
                  name: service.metadata.name,
                  uid: service.metadata.uid,
                  controller: false,
                  blockOwnerDeletion: false,
                },
              ],
            }),
      },
      spec: {
        hostnames: [hostname],
        parentRefs: [
          {
            group: "gateway.networking.k8s.io",
            kind: "Gateway",
            namespace: routing.gatewayNamespace,
            name: routing.gatewayName,
            sectionName:
              access === "sandbox" || access === "channels" ? "public" : GATEWAY_LISTENER_SECTION,
          },
        ],
        rules:
          typeof target === "string"
            ? this.gatewayRouteRules(
                revision,
                namespace,
                service.metadata.name,
                target,
                publishUserRoutes,
              )
            : target.channels,
      },
    };
  }

  private async reconcileGatewayRoute(
    revision: AgentRevision,
    ownership: Ownership,
    namespace: KubernetesNamespaceAddress,
    publishUserRoutes = true,
  ): Promise<void> {
    if (this.options.gatewayRouting === undefined) {
      return;
    }
    const name = this.gatewayRouteName(revision.agentId);
    const service = await this.getOwned("Service", name, namespace, ownership);
    if (service === undefined) {
      return;
    }
    if (service.metadata.annotations?.[AGENT_REVISION_ID_ANNOTATION] === revision.id) {
      this.requireGatewayServicePorts(service, revision);
    }
    const chatEndpoint = this.getChatCompletionsEndpoint(revision);
    const chatName = this.revisionGatewayServiceName(revision);
    const chatOwnership = { ...ownership, revisionId: revision.id };
    if (
      publishUserRoutes &&
      (chatEndpoint.status === "available" ||
        this.hasCallbackDriver(enabledChannelEntries(revision.configuration)))
    ) {
      const backend = this.service(
        chatName,
        chatOwnership,
        namespace,
        this.revisionGatewaySelector(revision),
      );
      await this.reconcile(backend, chatOwnership, namespace);
    }
    if (publishUserRoutes && chatEndpoint.status === "available") {
      const routing = this.options.gatewayRouting;
      const chatRoute = this.manifest(
        GATEWAY_API_VERSION,
        "HTTPRoute",
        chatName,
        chatOwnership,
        namespace,
      );
      await this.reconcile(
        {
          ...chatRoute,
          metadata: {
            ...chatRoute.metadata,
            annotations: {
              ...chatRoute.metadata.annotations,
              ...gatewayRevisionAnnotations(revision),
            },
          },
          spec: {
            hostnames: [gatewayRoutingHostname(routing)],
            parentRefs: [
              {
                group: "gateway.networking.k8s.io",
                kind: "Gateway",
                namespace: routing.gatewayNamespace,
                name: routing.gatewayName,
                sectionName: GATEWAY_LISTENER_SECTION,
              },
            ],
            rules: [
              this.gatewayRewriteRouteRule(chatName, {
                access: "chat",
                method: "POST",
                path: new URL(chatEndpoint.url).pathname,
                target: "/v1/chat/completions",
              }),
            ],
          },
        },
        chatOwnership,
        namespace,
      );
    }
    const dedicated = this.options.runtime !== undefined && revision.harness.mode === "dedicated";
    const gateway = dedicated
      ? await this.getOwned("Deployment", name, namespace, ownership)
      : undefined;
    if (gateway !== undefined) {
      const serving = gatewayRevision(gateway);
      // Nodes can need this private endpoint before activation. Attribute it
      // to the serving revision so a failed candidate cannot withdraw it.
      const node = this.gatewayRoute(revision, ownership, namespace, service, "node")!;
      node.metadata.annotations = {
        ...node.metadata.annotations,
        ...gatewayRevisionAnnotations(serving),
      };
      if (serving.id !== revision.id) {
        return this.recoverGatewayEnrollment(revision, ownership, namespace, service, node);
      }
      await this.reconcileGatewayException(node, ownership, namespace);
    }
    const currentRoute = publishUserRoutes
      ? undefined
      : await this.getOwned("HTTPRoute", name, namespace, ownership);
    const route = this.gatewayRoute(
      revision,
      ownership,
      namespace,
      service,
      "operator",
      publishUserRoutes || this.browserRulesPublished(currentRoute, revision),
    );
    if (route !== undefined) {
      await this.reconcile(route, ownership, namespace);
    }
  }

  // Compute publishes the delegated browser rules for one exact revision.
  // API-server defaults can change the observed spec, so identify those rules
  // by their canonical matches instead of comparing the complete observed manifest.
  private browserRulesPublished(
    route: ManagedKubernetesObject<"HTTPRoute"> | undefined,
    revision: AgentRevision,
  ): boolean {
    const browserPath = `/native-browser${this.gatewayRoutePath(revision)}`;
    const hasBrowserRule = (type: "Exact" | "PathPrefix", value: string): boolean => {
      const rules = route?.spec?.rules;
      return (
        Array.isArray(rules) &&
        rules.some((rule) => {
          const matches = asRecord(rule)?.matches;
          return (
            Array.isArray(matches) &&
            matches.some((entry) => {
              const path = asRecord(asRecord(entry)?.path);
              return path?.type === type && path.value === value;
            })
          );
        })
      );
    };
    return (
      route?.metadata.annotations?.[AGENT_REVISION_ID_ANNOTATION] === revision.id &&
      this.getGatewayBrowserEndpoint(revision) !== undefined &&
      hasBrowserRule("Exact", browserPath) &&
      hasBrowserRule("PathPrefix", `${browserPath}/`)
    );
  }

  private async recoverGatewayEnrollment(
    revision: AgentRevision,
    ownership: Ownership,
    namespace: KubernetesNamespaceAddress,
    service: ManagedKubernetesObject<"Service">,
    node: ManagedKubernetesObject<"HTTPRoute">,
  ): Promise<void> {
    // The candidate cannot tell us which Harness the predecessor runs. Restore
    // only common enrollment paths. Keep a native hook only on an exact match.
    const name = service.metadata.name;
    const servingNode = (nativeHook: boolean) => ({
      ...node,
      spec: {
        ...node.spec,
        rules: this.gatewayNodeRules(this.gatewayRoutePath(revision), name, nativeHook),
      },
    });
    await this.reconcileGatewayException(
      servingNode(false),
      ownership,
      namespace,
      servingNode(true),
    );
    if (!(await this.getOwned("HTTPRoute", name, namespace, ownership))) {
      // Both enrollment routes belong to the serving revision. Never publish
      // the candidate's browser or audit rules during predecessor recovery.
      const machine = this.gatewayRoute(
        revision,
        ownership,
        namespace,
        service,
        "operator",
        false,
      )!;
      machine.metadata.annotations = { ...node.metadata.annotations };
      await this.reconcile(machine, ownership, namespace);
    }
  }

  private async publishPublicGatewayRoutes(
    revision: AgentRevision,
    ownership: Ownership,
    namespace: KubernetesNamespaceAddress,
    callbacks: readonly ChannelCallback[],
  ): Promise<void> {
    const routing = this.options.gatewayRouting;
    const preview = this.gatewaySandboxOrigin(revision) !== undefined;
    if (routing === undefined || (!preview && !callbacks.length)) {
      return;
    }
    const name = this.gatewayRouteName(revision.agentId);
    const gateway = await this.getOwned("Deployment", name, namespace, ownership);
    const service = await this.getOwned("Service", name, namespace, ownership);
    if (
      gateway === undefined ||
      !isLiveGatewayRevision(gateway, revision.id) ||
      !this.deploymentReady(gateway) ||
      !this.deploymentRolledOut(gateway) ||
      service === undefined ||
      !isNonEmptyString(service.metadata.uid) ||
      !isLiveGatewayRevision(service, revision.id)
    ) {
      throw new DependencyUnavailableError(
        "The serving Gateway changed before public route publication.",
      );
    }
    this.requireGatewayServicePorts(service, revision);
    if (preview) {
      const route = this.gatewayRoute(revision, ownership, namespace, service, "sandbox")!;
      await this.reconcileGatewayException(route, ownership, namespace);
      await this.reconcile(
        this.gatewaySandboxNetworkPolicy(revision, route.metadata, routing),
        ownership,
        namespace,
      );
    }
    if (callbacks.length) {
      const route = await this.callbackRoute(revision, ownership, namespace, callbacks);
      if (!route) {
        throw new OwnershipFailure(
          "The callback Service or Gateway configuration does not match the serving revision.",
        );
      }
      await this.reconcileGatewayException(route, ownership, namespace);
    }
  }

  private async readExceptionTarget(
    name: string,
    ownership: Ownership,
    namespace: KubernetesNamespaceAddress,
    mayRevoke: GatewayWithdrawal,
  ): Promise<ManagedKubernetesObject<"HTTPRoute"> | undefined> {
    const route = await this.get("HTTPRoute", name, namespace);
    if (route !== undefined) {
      try {
        this.verifyOwnership(route, ownership);
      } catch (error) {
        // Envoy targets a name. A foreign replacement must not inherit our
        // exception while we refuse to touch its route.
        await this.deleteGatewayRoutingResource(
          "SecurityPolicy",
          name,
          ownership,
          namespace,
          mayRevoke,
        );
        throw error;
      }
    }
    return route;
  }

  private async reconcileGatewayException(
    requested: ManagedKubernetesObject<"HTTPRoute">,
    ownership: Ownership,
    namespace: KubernetesNamespaceAddress,
    servingNodeWithHook?: ManagedKubernetesObject<"HTTPRoute">,
  ): Promise<void> {
    const { name } = requested.metadata;
    const desired = gatewayRevision(requested);
    const mayReplace = (resource: ManagedKubernetesObject) =>
      mayReplaceGatewayRevision(gatewayRevision(resource), desired);
    const spec = {
      targetRefs: [{ group: "gateway.networking.k8s.io", kind: "HTTPRoute", name }],
    };
    const bound = (policy: ManagedKubernetesObject, target: ManagedKubernetesObject) =>
      isLiveGatewayRevision(policy, desired.id) &&
      hasSoleOwner(policy, "HTTPRoute", target.metadata) &&
      isDeepStrictEqual(policy.spec, spec);

    const current = await this.readExceptionTarget(name, ownership, namespace, mayReplace);
    const previous = await this.getOwned("SecurityPolicy", name, namespace, ownership);
    const retained =
      current &&
      [requested, servingNodeWithHook].find(
        (candidate) => candidate && matchesExceptionRoute(current, candidate),
      );
    if (previous && current && retained && bound(previous, current)) {
      return;
    }
    if (servingNodeWithHook && current && !retained) {
      throw new OwnershipFailure("Refusing to change the serving predecessor's node route.");
    }
    if ((current && !mayReplace(current)) || (previous && !mayReplace(previous))) {
      throw new OwnershipFailure("Refusing to replace a newer Gateway route or policy.");
    }
    // POST records Update ownership. A later apply can conflict with that
    // owner even under the same field manager. Withdraw a changed target,
    // then its policy, before creating the replacement under default auth.
    if (current && !retained) {
      await this.deleteObservedRoutingResource(current, ownership, namespace, mayReplace);
    }
    if (previous) {
      // Garbage collection can remove the old policy with its route.
      const cleared = await this.deleteGatewayRoutingResource(
        "SecurityPolicy",
        name,
        ownership,
        namespace,
        (policy) => policy.metadata.uid === previous.metadata.uid && mayReplace(policy),
      );
      if (!cleared) {
        throw new OwnershipFailure("The Gateway policy changed during withdrawal.");
      }
    }
    const clients = await this.clients(namespace.plane);
    const route = retained ?? requested;
    if (!retained) {
      await this.request(() => clients.objects.create(route, undefined, undefined, FIELD_MANAGER), {
        mutating: true,
      });
    }
    const target = await this.getOwned("HTTPRoute", name, namespace, ownership);
    if (!target || !matchesExceptionRoute(target, route)) {
      throw new OwnershipFailure("The Gateway route does not match its service-key exception.");
    }

    // Create only. Applying over a concurrently created policy could retain
    // another target. The owner UID ties garbage collection to this route.
    const policy: ManagedKubernetesObject<"SecurityPolicy"> = {
      apiVersion: GATEWAY_SECURITY_POLICY_API_VERSION,
      kind: "SecurityPolicy",
      metadata: {
        ...route.metadata,
        ownerReferences: [
          { apiVersion: GATEWAY_API_VERSION, kind: "HTTPRoute", name, uid: target.metadata.uid! },
        ],
      },
      spec,
    };
    let createError: unknown;
    try {
      await this.request(
        () => clients.objects.create(policy, undefined, undefined, FIELD_MANAGER),
        { mutating: true },
      );
    } catch (error) {
      createError = error;
    }
    // A conflict or lost reply can mean another pass already installed the
    // exact binding. Read the policy first so any later replacement fails
    // the UID and resource-version preconditions on withdrawal.
    const applied = await this.getOwned("SecurityPolicy", name, namespace, ownership);
    if (applied) {
      const attached = await this.readExceptionTarget(
        name,
        ownership,
        namespace,
        (policy) =>
          policy.metadata.uid === applied.metadata.uid &&
          policy.metadata.resourceVersion === applied.metadata.resourceVersion &&
          mayReplace(policy),
      );
      if (attached && matchesExceptionRoute(attached, route) && bound(applied, attached)) {
        return;
      }
      await this.deleteObservedRoutingResource(applied, ownership, namespace, mayReplace);
    }
    throw (
      createError ??
      new OwnershipFailure("The Gateway exception target changed during publication.")
    );
  }

  /** The shared Envoy grant can reach only this serving revision's preview port. */
  private gatewaySandboxNetworkPolicy(
    revision: AgentRevision,
    metadata: ManagedKubernetesObject["metadata"],
    routing: KubernetesGatewayRoutingOptions,
  ): ManagedKubernetesObject {
    const selector = ordinaryNetworkPolicySelector({
      "openclaw.dev/agent": revision.agentId,
      "openclaw.dev/revision": revision.id,
      "openclaw.dev/workload-role": "gateway",
    });
    return {
      apiVersion: "networking.k8s.io/v1",
      kind: "NetworkPolicy",
      metadata: { ...metadata },
      spec: {
        podSelector: selector,
        policyTypes: ["Ingress"],
        ingress: [
          {
            from: [
              this.peer({
                namespace: routing.envoyNamespace,
                podLabels: {
                  "gateway.envoyproxy.io/owning-gateway-namespace": routing.gatewayNamespace,
                  "gateway.envoyproxy.io/owning-gateway-name": routing.gatewayName,
                },
              }),
            ],
            ports: [{ protocol: "TCP", port: this.options.network.gatewayPort + 1 }],
          },
        ],
      },
    };
  }

  private codexRepositoryBrokerNetworkPolicy(
    revision: AgentRevision,
    repositoryConsumer: { readonly role: "gateway" | "agent" } | undefined,
    repositoryMaterial: ResolvedRepositoryMaterialSpec | undefined,
  ): CodexRepositoryBrokerNetworkPolicy | undefined {
    // OCC applies the same rule at Agent save, provisioning and deployment, without the broker
    // host, which only the prepared material names. This check stays as the backstop for a deny
    // of that host and for revisions admitted before OCC checked.
    if (repositoryConsumer === undefined || !codexProxiesRepositoryBroker(revision.harness)) {
      return undefined;
    }
    if (this.options.network.repositoryCredentials === undefined) {
      throw new ConfigurationFailure(
        "Repository credentials require a configured credential endpoint.",
      );
    }
    if (repositoryMaterial === undefined) {
      throw new ConfigurationFailure(
        "Dedicated Codex repository credentials require resolved repository material.",
      );
    }
    const origin = repositoryCredentialBrokerOriginFromMaterial(repositoryMaterial);
    const host = normalizedNetworkHost(origin.hostname, "Repository credential broker host");
    const proxy = codexRepositoryBrokerNetworkProxy(revision.configuration, host);
    if ("refusal" in proxy) {
      throw new ConfigurationFailure(proxy.refusal);
    }
    return { host, domains: proxy.domains };
  }

  private publicGithubReadCandidate(revision: AgentRevision) {
    const reader = this.options.network.publicGithubRead;
    if (
      reader === undefined ||
      revision.credentialDeployment !== undefined ||
      this.options.runtime === undefined ||
      revision.harness.id !== "codex" ||
      revision.harness.mode !== "dedicated" ||
      this.harnessNetworkProfile(revision) !== ORDINARY_NETWORK_PROFILE
    ) {
      return undefined;
    }
    const config = asRecord(
      asRecord(asRecord(revision.configuration.plugins)?.entries)?.codex,
    )?.config;
    const proxy = asRecord(asRecord(asRecord(config)?.appServer)?.networkProxy);
    return codexPublicGithubRead(reader.address, proxy);
  }

  private publicGithubReadAdmission(): string | undefined {
    const reader = this.options.network.publicGithubRead;
    if (reader === undefined) {
      return undefined;
    }
    const labels = Object.entries(reader.podLabels).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    return `public-github-read:v1:${sha256Hex(JSON.stringify([reader.address, reader.namespace, labels]))}`;
  }

  private usesModelProvider(
    harness: RevisionHarnessDescriptor,
    auth: HarnessAuthSnapshot,
    configuration: OpenClawConfigurationDocument,
  ): boolean {
    return (
      auth.method === "credential_source" &&
      auth.startup?.loginMode !== "codex_pat" &&
      (harness.id === "codex" ||
        (harness.id === "openclaw" &&
          nativeOpenAiModelSelections(configuration)?.[0]?.provider === "openai"))
    );
  }

  normalizeHarnessOverrides(overrides: Readonly<Record<string, unknown>>) {
    return normalizeHarnessSettings(overrides);
  }

  readonly renderModelProvider = renderKubernetesModelProvider;

  resolveHarnessConfiguration(
    harness: RevisionHarnessDescriptor,
    auth: HarnessAuthSnapshot,
    configuration: OpenClawConfigurationDocument,
    modelPreset?: SourceProviderPresetId | "builtin_codex",
  ): Readonly<Record<string, unknown>> {
    const overrides = normalizeHarnessSettings(harness.overrides ?? {});
    const fixedLogin = modelPreset === "codex-pat" || modelPreset === "builtin_codex";
    const applicable = !fixedLogin && this.usesModelProvider(harness, auth, configuration);
    if (
      overrides.modelProvider !== undefined &&
      (!applicable || !allowsModelProviderOverride(harness, auth))
    ) {
      throw new ConfigurationHarnessError(
        "An explicit modelProvider override requires a Dedicated Harness with a managed OpenAI API-key Source. Direct model delivery uses the Installation provider.",
      );
    }
    if (!applicable) {
      return {};
    }
    if (
      auth.method === "credential_source" &&
      harness.id !== "codex" &&
      harness.mode === "dedicated"
    ) {
      const selected = harnessModelAuthentication(configuration);
      const configured = asRecord(
        asRecord(asRecord(configuration.models)?.providers)?.[selected.providerId],
      );
      const provider =
        overrides.modelProvider ??
        normalizeHarnessSettings({
          modelProvider: { protocol: configured?.api, baseUrl: configured?.baseUrl },
        }).modelProvider!;
      modelProviderConfiguration(configuration, harness, provider);
      return { modelProvider: provider };
    }
    // Codex's Configuration provider row belongs to the Gateway and uses unreachable loopback.
    // Its Harness reaches the resolved Installation provider instead.
    const native = asRecord(asRecord(asRecord(configuration.models)?.providers)?.openai);
    const protocol =
      harness.id === "codex"
        ? "openai-responses"
        : (native?.api ??
          nativeOpenAiModelSelections(configuration)?.[0]?.matches[0]?.entry.api ??
          "openai-responses");
    const provider =
      overrides.modelProvider ??
      normalizeHarnessSettings({
        modelProvider: this.options.runtime?.modelProvider ?? {
          protocol,
          baseUrl: DEFAULT_MODEL_BASE_URL,
          supportsStandaloneWebSearch: false,
        },
      }).modelProvider!;
    modelProviderConfiguration(configuration, harness, provider);
    return { modelProvider: provider };
  }

  private providerAdmission(revision: Readonly<AgentRevision>): string | undefined {
    let provider: ModelProviderConfiguration | undefined;
    try {
      provider = savedModelProvider(revision.harness.configuration);
      const requested = normalizeHarnessSettings(revision.harness.overrides);
      if (
        !isDeepStrictEqual(requested, revision.harness.overrides) ||
        (revision.harness.id === "codex" &&
          (this.usesModelProvider(revision.harness, revision.harnessAuth, revision.configuration) &&
            !stagedCodexLogin(revision)) !==
            (provider !== undefined)) ||
        (revision.harness.id === "codex" &&
          provider !== undefined &&
          provider.protocol !== "openai-responses") ||
        (requested.modelProvider !== undefined &&
          (!allowsModelProviderOverride(revision.harness, revision.harnessAuth) ||
            stagedCodexLogin(revision) !== undefined ||
            !isDeepStrictEqual(requested.modelProvider, provider)))
      ) {
        throw new Error("Inconsistent saved Harness settings");
      }
    } catch {
      throw new ConfigurationFailure(
        "Saved Harness settings are missing, malformed, or unsupported.",
      );
    }
    return provider === undefined
      ? undefined
      : sha256Hex(
          JSON.stringify([
            provider.protocol,
            modelProviderBaseUrl(provider),
            provider.supportsStandaloneWebSearch === true,
          ]),
        );
  }

  // Credential renewal can retain a running revision across unrelated Driver
  // changes, but its Pod still enforces the cluster ranges frozen at admission.
  validateSandboxNetworkAdmission(revision: Readonly<AgentRevision>): void {
    if (this.scratchAdmission(revision).sandboxNetwork !== this.sandboxNetworkAdmission(revision)) {
      throw new ConfigurationFailure(
        "The protected cluster ranges changed after admission. Deploy a new Agent revision.",
      );
    }
  }

  // The Sandbox cannot rely on an existing Pod's adoption hash before its first launch.
  // Bind the Compute-owned exclusions even when there is no Credential Proxy registration.
  private sandboxNetworkAdmission(revision: Readonly<AgentRevision>): string | undefined {
    const implementation = revision.sandboxPolicy?.implementation;
    if (implementation !== "openshell" && implementation !== "strands-box") {
      return undefined;
    }
    const exclusions =
      this.options.network.excludedCidrs ?? this.options.runtime?.channelEgress?.excludedCidrs;
    return exclusions && sha256Hex(JSON.stringify([...exclusions].sort()));
  }

  private scratchAdmission(revision: Readonly<AgentRevision>): {
    readonly sandboxNetwork: string | undefined;
    readonly binding?: KubernetesScratchVolume;
    readonly runtime: string | undefined;
  } {
    const saved = revision.compute.admission;
    if (saved?.startsWith("http-chat:") && !saved.startsWith(HTTP_CHAT_ADMISSION)) {
      throw new ConfigurationFailure("AgentRevision HTTP chat admission is unsupported.");
    }
    const input = saved?.startsWith(HTTP_CHAT_ADMISSION)
      ? saved.slice(HTTP_CHAT_ADMISSION.length) || undefined
      : saved;
    // Stop and cleanup still need to decode the original workload after a configuration change.
    const network = /^sandbox-network:v1:([a-f0-9]{64}):/.exec(input ?? "");
    if (input?.startsWith("sandbox-network:") && !network) {
      throw new ConfigurationFailure("AgentRevision Sandbox network admission is invalid.");
    }
    const sandboxNetwork = network?.[1];
    const admission = network ? input?.slice(network[0].length) || undefined : input;
    // An admission without a scratch selection never inherits later operator configuration.
    if (!admission?.startsWith("scratch:")) {
      return { sandboxNetwork, runtime: admission };
    }
    try {
      if (!admission.startsWith("scratch:v1:")) {
        throw new Error("Unsupported scratch admission");
      }
      const record = asRecord(JSON.parse(admission.slice("scratch:v1:".length)));
      if (
        record === undefined ||
        Object.keys(record).length !== 2 ||
        !(record.runtime === null || typeof record.runtime === "string") ||
        (typeof record.runtime === "string" &&
          (record.runtime.length === 0 ||
            !/^(?:model-provider:v1:[a-f0-9]{64}:)?(?:openshell-codex-launch:v[12]:)?(?:protected-codex-no-connection-retry:v1|public-github-read:v1:[a-f0-9]{64})?$/.test(
              record.runtime,
            )))
      ) {
        throw new Error("Invalid scratch admission");
      }
      const binding = scratchVolume(record.binding);
      if (binding.namespaceId !== revision.namespaceId || binding.agentId !== revision.agentId) {
        throw new Error("Wrong scratch scope");
      }
      return { sandboxNetwork, binding, runtime: record.runtime ?? undefined };
    } catch {
      throw new ConfigurationFailure("AgentRevision scratch volume admission is invalid.");
    }
  }

  private requireScratchHarness(revision: Readonly<AgentRevision>): void {
    const driver = this.sandboxDriverForRevision(revision);
    if (
      this.options.runtime === undefined ||
      revision.harness.mode !== "dedicated" ||
      !["codex", "openclaw"].includes(revision.harness.id) ||
      driver?.implementation !== "openshell" ||
      driver.provisionHarness === undefined ||
      driver.workspaceStorage === "provider"
    ) {
      throw new ConfigurationFailure(
        "Scratch volumes require a dedicated OpenShell Harness with Kubernetes runtime configuration.",
      );
    }
  }

  private async verifyScratchVolume(
    revision: Readonly<AgentRevision>,
    namespace: KubernetesNamespaceAddress,
  ): Promise<void> {
    const binding = this.scratchAdmission(revision).binding;
    if (binding === undefined) {
      return;
    }
    this.requireScratchHarness(revision);
    if (binding.namespace !== namespace.name) {
      throw new ConfigurationFailure("Scratch PVC does not belong to the execution Namespace.");
    }
    const claim = await this.get("PersistentVolumeClaim", binding.claimName, namespace);
    if (claim === undefined) {
      throw new ConfigurationFailure("Scratch PVC is missing from the execution Namespace.");
    }
    if (
      claim.metadata.name !== binding.claimName ||
      claim.metadata.namespace !== binding.namespace ||
      claim.metadata.uid !== binding.claimUid
    ) {
      throw new ConfigurationFailure("Scratch PVC identity does not match its admitted binding.");
    }
    const modes = claim.spec?.accessModes;
    if (
      claim.metadata.deletionTimestamp !== undefined ||
      (claim.spec?.volumeMode !== undefined && claim.spec.volumeMode !== "Filesystem") ||
      !Array.isArray(modes) ||
      !modes.some((mode) =>
        ["ReadWriteOnce", "ReadWriteOncePod", "ReadWriteMany"].includes(mode),
      ) ||
      claim.status?.phase === "Lost"
    ) {
      throw new ConfigurationFailure(
        "Scratch PVC is terminating, lost, or incompatible with writable filesystem access.",
      );
    }
  }

  private storageAdmission(revision: Readonly<AgentRevision>): string | undefined {
    const admission = this.scratchAdmission(revision).runtime;
    if (!admission?.startsWith("model-provider:v1:")) {
      return admission;
    }
    // Cleanup and public-reader withdrawal must still read the saved launch facts after
    // an Installation change. Execution compares the provider before any delivery.
    const saved = /^model-provider:v1:[a-f0-9]{64}:(.*)$/.exec(admission);
    if (saved === null) {
      throw new ConfigurationFailure("AgentRevision Compute admission is invalid.");
    }
    return saved[1] || undefined;
  }

  private savedRuntimeAdmission(revision: Readonly<AgentRevision>): string | undefined {
    const admission = this.storageAdmission(revision);
    return admission?.startsWith(MANAGED_OPENSHELL_ADMISSION_PREFIX)
      ? admission.slice(MANAGED_OPENSHELL_ADMISSION_PREFIX.length) || undefined
      : admission;
  }

  private runtimeAdmission(revision: Readonly<AgentRevision>): string | undefined {
    this.validateHarnessStorage(revision);
    const saved = this.savedRuntimeAdmission(revision);
    const prefix = CODEX_LAUNCH_PREFIXES.find((marker) => saved?.startsWith(marker));
    return prefix === undefined ? saved : saved?.slice(prefix.length) || undefined;
  }

  private providerCodexLaunchPrefix(
    program: OpenClawProgram | undefined,
    sandbox: SandboxDriver | undefined,
  ): string | undefined {
    if (
      this.options.runtime === undefined ||
      sandbox?.provisionHarness === undefined ||
      program !== "codex-app-server"
    ) {
      return undefined;
    }
    return sandbox.implementation === "openshell" ? OPENSHELL_CODEX_LAUNCH : PROXY_CODEX_LAUNCH;
  }

  private dedicatedProgram(
    kind: HarnessProgram["kind"],
    revision: AgentRevision,
    sandbox: SandboxDriver | undefined,
  ): HarnessProgram {
    const saved = this.savedRuntimeAdmission(revision);
    const prefix = CODEX_LAUNCH_PREFIXES.find((marker) => saved?.startsWith(marker));
    // Existing OpenShell Sandboxes compare the complete launch command on retry.
    // Both versions require the same provider. Only new admissions may seed the workspace.
    const providerPrefix =
      prefix === LEGACY_OPENSHELL_CODEX_LAUNCH ? OPENSHELL_CODEX_LAUNCH : prefix;
    if (
      providerPrefix !== undefined &&
      providerPrefix !== this.providerCodexLaunchPrefix(kind, sandbox)
    ) {
      throw new ConfigurationFailure("AgentRevision Compute admission is invalid.");
    }
    if (kind === "native-worker") {
      const configuration = nativeRuntimeConfiguration(
        revision.configuration,
        preparationSettingError,
        revision.harnessAuth.method,
      );
      return { kind, configuration: JSON.stringify(configuration) };
    }
    const login = stagedCodexLogin(revision);
    let openShellProgram: CodexSettings["openShellProgram"] = "ordinary";
    if (login === "chatgptAuthTokens") {
      openShellProgram = "account";
    } else if (login === "codex_pat") {
      openShellProgram = "pat";
    }
    const hasDirectBindings =
      sandbox?.implementation === "openshell" &&
      revision.credentialDeployment?.bindings.some(
        ({ consumer }) => consumer.kind === "credential_source",
      ) === true;
    return {
      kind,
      ...(needsNativePluginFiles(revision) && { nativePlugins: true }),
      ...(prefix === PROXY_CODEX_LAUNCH && { explicitProxy: true }),
      ...(sandbox?.implementation === "strands-box" && { strandsBox: true }),
      ...(providerPrefix === OPENSHELL_CODEX_LAUNCH && {
        openShellProgram,
        seedWorkspace: prefix === OPENSHELL_CODEX_LAUNCH,
      }),
      ...(hasDirectBindings && { directCredentialShellEnv: true }),
    };
  }

  async admitGatewayChannelProxy(
    selection: Readonly<AgentNetworkProxy>,
    context: { readonly executionMode: HarnessExecutionMode; readonly channelsEnabled: boolean },
  ): Promise<string> {
    if (!this.channelEgress || !this.options.runtime || this.options.executionCluster) {
      throw new ConfigurationHarnessError(
        "The selected Compute topology does not support Gateway channel proxy routing. Select a supported topology.",
      );
    }
    return this.channelEgress.admitProxy(selection, context);
  }

  admitRevision(revision: Readonly<AgentRevision>): string | undefined {
    const admission = this.revisionAdmission(revision);
    // Dedicated replacement stops the predecessor before preparation. Size the
    // new snapshot now, including the endpoints enabled by this admission.
    const { admission: _prior, ...compute } = revision.compute;
    const candidate: AgentRevision = {
      ...revision,
      compute: admission === undefined ? compute : { ...compute, admission },
    };
    this.validateNewGatewaySnapshot(candidate);
    return admission;
  }

  private revisionAdmission(revision: Readonly<AgentRevision>): string | undefined {
    this.validateGatewayManagedMode(revision);
    this.revisionCallbacks(revision);
    let runtime =
      this.publicGithubReadCandidate(revision) === undefined
        ? undefined
        : this.publicGithubReadAdmission();
    // Existing provider Sandboxes compare immutable commands on every retry.
    // Select the updated renderer only when admitting a new revision.
    if (
      revision.sandboxDriverId !== undefined &&
      revision.sandboxDriverId === this.sandboxDriver?.id
    ) {
      const prefix = this.providerCodexLaunchPrefix(
        openClawProgram(revision.harness),
        this.sandboxDriver,
      );
      if (prefix !== undefined) {
        if (needsNativePluginFiles(revision) && !this.sandboxDriver.supportsInlinePluginFiles) {
          throw new ConfigurationHarnessError("This Sandbox cannot deliver inline plugin files.");
        }
        runtime = prefix + (runtime ?? "");
      }
    }
    if (this.selectedHarness instanceof ManagedOpenShellHarnessRuntime) {
      runtime = MANAGED_OPENSHELL_ADMISSION_PREFIX + (runtime ?? "");
    }
    const provider = this.providerAdmission(revision);
    const admission =
      provider === undefined ? runtime : `model-provider:v1:${provider}:${runtime ?? ""}`;
    const binding = this.options.runtime?.scratchVolumes?.find(
      (entry) => entry.namespaceId === revision.namespaceId && entry.agentId === revision.agentId,
    );
    const chat =
      this.options.runtime !== undefined && this.options.executionCluster === undefined
        ? HTTP_CHAT_ADMISSION
        : "";
    const network = this.sandboxNetworkAdmission(revision);
    const prefix = network ? `${chat}sandbox-network:v1:${network}:` : chat;
    if (binding === undefined) {
      return prefix + (admission ?? "") || undefined;
    }
    this.requireScratchHarness(revision);
    const selected = `${prefix}scratch:v1:${JSON.stringify({ binding: scratchVolume(binding), runtime: admission ?? null })}`;
    if (selected.length > 1024) {
      throw new ConfigurationFailure(
        "Scratch volume selection exceeds the Compute admission size limit.",
      );
    }
    return selected;
  }

  snapshotRuntimeInputs(revision: Readonly<AgentRevision>): string | undefined {
    if (revision.sandboxPolicy?.repositoryNetworkPolicy !== undefined) {
      return encodeReplacementRuntime(this.repositoryRuntimeInputs(revision));
    }
    // Optional completion metadata must not introduce a new admission failure
    // when this Compute cannot identify the selected Sandbox execution contract.
    const sandbox = revision.sandboxDriverId === undefined ? undefined : this.sandboxDriver;
    if (revision.sandboxDriverId !== undefined && sandbox?.id !== revision.sandboxDriverId) {
      return undefined;
    }
    if (
      this.options.runtime === undefined ||
      revision.harness.id !== "codex" ||
      revision.harness.mode !== "dedicated" ||
      sandbox?.provisionHarness !== undefined
    ) {
      return undefined;
    }
    return encodeReplacementRuntime({
      gateway: this.options.images.gateway,
      agent: this.options.images.agent,
      compatibility: this.runtimeCompatibility(revision, revision.compute.admission),
    });
  }

  private repositoryRuntimeInputs(revision: Readonly<AgentRevision>): ReplacementRuntime {
    const stagedRepository =
      isNativeStagedRepositoryRevision(revision) &&
      this.stagedRepositoryComposition(revision.sandboxDriverId) &&
      revision.sandboxPolicy?.implementation === this.sandboxDriver?.implementation &&
      revision.credentialDeployment?.proxyDriverId === this.credentialDeploymentProxyDriver?.id;
    if (
      revision.compute.id !== this.id ||
      revision.compute.implementation !== this.implementation ||
      !stagedRepository ||
      !revision.sandboxPolicy?.repositoryNetworkPolicy?.grants.length ||
      revision.compute.admission === undefined ||
      revision.compute.admission !== this.revisionAdmission(revision)
    ) {
      throw new ConfigurationFailure(
        "Repository network policy requires an admitted staged Repository runtime.",
      );
    }
    this.validateExecutionAdmission(revision, "stored");
    const { gateway, agent } = this.options.images;
    if (!immutableRuntimeImages({ gateway, agent })) {
      throw new ConfigurationFailure(
        "Repository network policy requires immutable Gateway and Harness SHA-256 image references.",
      );
    }
    const url = this.getGatewayEndpoint(revision) + "/node";
    const strandsBoxStaged = this.sandboxDriver?.implementation === "strands-box";
    const inspectedWorkspace =
      this.selectedHarness instanceof ManagedOpenShellHarnessRuntime &&
      admitsRepositoryWorkspace(revision, url);
    if (!strandsBoxStaged && !inspectedWorkspace) {
      throw new ConfigurationFailure(
        "Staged repository credentials require a valid managed Workspace route.",
      );
    }
    return {
      gateway,
      agent,
      compatibility: this.runtimeCompatibility(revision, revision.compute.admission),
      scope: "repository-policy",
      ...(inspectedWorkspace && {
        workspace: { url, mode: "service" },
      }),
    };
  }

  private replacementRuntime(revision: Readonly<AgentRevision>) {
    const saved = decodeReplacementRuntime(revision.compute.runtimeInputs);
    const scoped = revision.sandboxPolicy?.repositoryNetworkPolicy !== undefined;
    if (saved === null || scoped !== (saved?.scope === "repository-policy")) {
      throw new ConfigurationFailure("AgentRevision runtime admission is invalid.");
    }
    if (scoped && !isDeepStrictEqual(saved, this.repositoryRuntimeInputs(revision))) {
      throw new ConfigurationFailure(
        "The admitted repository runtime images or policy no longer match; deploy a new Agent revision.",
      );
    }
    return saved;
  }

  private runtimeCompatibility(
    revision: Readonly<AgentRevision>,
    policyAdmission: string | undefined,
  ) {
    const { images, ...settings } = this.options;
    // Existing repository-scoped records freeze these original comparison inputs.
    const entrypoints =
      revision.sandboxPolicy?.repositoryNetworkPolicy === undefined
        ? {
            harnessEntrypoint: COMPUTE_AGENT_RUNTIME_ENTRYPOINT,
            harnessWithNodeEntrypoint: COMPUTE_AGENT_WITH_NODE_ENTRYPOINT,
            workspaceSetup: WORKSPACE_SETUP_RUNTIME,
          }
        : {
            ...LEGACY_COMPUTE_CODEX_ENTRYPOINTS,
            workspaceSetup: ADMITTED_WORKSPACE_SETUP_RUNTIME,
          };
    return replacementCompatibility(
      revision,
      {
        settings,
        requireImmutableDigest: images.requireImmutableDigest,
        gatewayEntrypoint: gatewayLaunch(
          revision.gatewayManagedMode === true,
          revision.sandboxPolicy?.repositoryNetworkPolicy !== undefined &&
            revision.gatewayManagedMode &&
            this.sandboxDriver?.implementation !== "strands-box"
            ? revision.id
            : undefined,
          revision.harness.id === "openclaw",
          gatewayExtensions(revision.platform).map(({ id }) => id),
          Boolean(revision.systemPrompt?.addition),
        ),
        ...entrypoints,
        runtimeWrapper: RUNTIME_WRAPPER_COMMAND,
        setupWrapper: SETUP_WRAPPER_COMMAND,
      },
      policyAdmission,
    );
  }

  private workloadImages(revision: Readonly<AgentRevision>, role: "gateway" | "agent") {
    const images = this.replacementRuntime(revision) ?? this.options.images;
    return {
      runtime:
        role === "gateway" || revision.harness.id === "openclaw" ? images.gateway : images.agent,
      workspaceSetup: images.gateway,
    };
  }

  private publicGithubReadForRevision(revision: AgentRevision) {
    if (
      this.runtimeAdmission(revision) !== undefined &&
      !this.hasPublicGithubReadAdmission(revision)
    ) {
      throw new ConfigurationFailure("AgentRevision Compute admission is invalid.");
    }
    const admission = this.publicGithubReadAdmission();
    return admission !== undefined && this.runtimeAdmission(revision) === admission
      ? this.publicGithubReadCandidate(revision)
      : undefined;
  }

  private hasPublicGithubReadAdmission(revision: AgentRevision): boolean {
    return /^public-github-read:v1:[a-f0-9]{64}$/.test(this.runtimeAdmission(revision) ?? "");
  }

  private validateHarnessStorage(revision: Readonly<AgentRevision>): void {
    const managed =
      this.storageAdmission(revision)?.startsWith(MANAGED_OPENSHELL_ADMISSION_PREFIX) === true;
    if (managed !== this.selectedHarness instanceof ManagedOpenShellHarnessRuntime) {
      throw new ConfigurationFailure(
        "AgentRevision Harness storage mode differs from the Installation. Switching between Kubernetes-owned and OpenShell-managed storage is unsupported; restore the original Installation settings.",
      );
    }
  }

  private async revokeUnavailablePublicGithubRead(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
  ): Promise<void> {
    if (
      this.hasPublicGithubReadAdmission(revision) &&
      this.publicGithubReadForRevision(revision) === undefined
    ) {
      await this.withdrawAdmittedPublicGithubRead(revision, namespace);
      throw new ConfigurationFailure(
        "Public GitHub reader peer was withdrawn; deploy a new AgentRevision.",
      );
    }
  }

  private async withdrawAdmittedPublicGithubRead(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
  ): Promise<void> {
    // Removing the grant first prevents new connections, but a CNI may retain existing ones.
    await this.deleteOwnedNamespacedResource(
      "NetworkPolicy",
      this.publicGithubReadNetworkPolicyName(revision),
      this.pluginRuntimeOwnership(revision),
      namespace,
    );
    // Admission is issued only to a Compute-owned Harness; current Sandbox
    // configuration may have changed since that immutable decision.
    await this.deleteRevisionAgentDeployment(revision, namespace, {
      waitForRemoval: true,
      owner: "admitted-public-reader",
    });
    await this.waitForRevisionPodsToTerminate(revision, namespace, "agent");
    if (
      (await this.getOwned(
        "Deployment",
        `agent-${sha256Hex(revision.agentId, 12)}-rev-${sha256Hex(revision.id, 12)}`,
        namespace,
        this.pluginRuntimeOwnership(revision),
      )) !== undefined
    ) {
      throw new DependencyUnavailableError("The withdrawn AgentRevision workload reappeared.");
    }
    if (
      (await this.getOwned(
        "NetworkPolicy",
        this.publicGithubReadNetworkPolicyName(revision),
        namespace,
        this.pluginRuntimeOwnership(revision),
      )) !== undefined
    ) {
      throw new DependencyUnavailableError("The withdrawn reader policy reappeared.");
    }
  }

  private publicGithubReadNetworkPolicyName(revision: AgentRevision): string {
    return `allow-public-github-read-${sha256Hex(revision.agentId, 12)}-rev-${sha256Hex(revision.id, 12)}`;
  }

  private async reconcilePublicGithubReadNetworkPolicy(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
    pluginRuntime: PluginRuntimeSnapshot | undefined,
  ): Promise<void> {
    const reader = this.options.network.publicGithubRead;
    const runtime = pluginRuntime?.runtime;
    if (
      reader === undefined ||
      runtime?.kind !== "codex" ||
      runtime.publicGithubRead === undefined
    ) {
      return;
    }
    // The serving and preparing revisions can make opposite choices. Give the
    // revision that mounted the skill its own grant, removed only with its artifacts.
    const ownership = this.pluginRuntimeOwnership(revision);
    await this.reconcile(
      {
        ...this.manifest(
          "networking.k8s.io/v1",
          "NetworkPolicy",
          this.publicGithubReadNetworkPolicyName(revision),
          ownership,
          namespace,
        ),
        spec: {
          podSelector: { matchLabels: this.agentServiceSelector(revision) },
          policyTypes: ["Egress"],
          egress: [
            {
              to: [this.peer(reader)],
              ports: [{ protocol: "TCP", port: PUBLIC_GITHUB_READ_PORT }],
            },
          ],
        },
      },
      ownership,
      namespace,
    );
  }

  private pluginRuntimeSnapshot(
    revision: AgentRevision,
    repositoryBrokerNetworkPolicy?: CodexRepositoryBrokerNetworkPolicy,
  ): PluginRuntimeSnapshot | undefined {
    // Codex account logins use their own backend, never the static API endpoint.
    const provider =
      stagedCodexLogin(revision) === undefined
        ? savedModelProvider(revision.harness.configuration)
        : undefined;
    let openaiBaseUrl = provider && modelProviderBaseUrl(provider);
    const standaloneWebSearch =
      revision.harness.id === "codex" &&
      revision.harness.mode === "dedicated" &&
      provider?.supportsStandaloneWebSearch === true;
    if (openaiBaseUrl !== undefined) {
      const normalized = normalizeOpenAiBaseUrl(openaiBaseUrl);
      const rewritten =
        openAiBaseUrlSpellingProblem(openaiBaseUrl) === undefined &&
        baseUrlRewritesIpv4(openaiBaseUrl);
      if (normalized === undefined || rewritten) {
        throw new ConfigurationFailure(
          openAiBaseUrlSpellingMessage("Model provider endpoint", openaiBaseUrl) ??
            (rewritten
              ? "Codex model endpoint IPv4 host must be four decimal octets from 0 to 255 with no leading zeros; other spellings parse as a different address."
              : "Codex model endpoint requires a valid HTTPS base URL with a nonzero port and no hostname wildcards."),
        );
      }
      openaiBaseUrl = normalized;
    }
    let runtime: PluginRuntimeSpec | undefined;
    try {
      runtime = pluginRuntimeSpecForRevision(
        revision,
        repositoryBrokerNetworkPolicy,
        openaiBaseUrl,
        this.publicGithubReadForRevision(revision),
      );
      if (standaloneWebSearch && runtime?.kind === "codex" && runtime.modelEndpoint !== undefined) {
        runtime = {
          ...runtime,
          modelEndpoint: { ...runtime.modelEndpoint, supportsStandaloneWebSearch: true },
        };
      }
    } catch (error) {
      throw new ConfigurationFailure(
        error instanceof Error
          ? error.message
          : "AgentRevision plugin runtime artifacts are invalid.",
      );
    }
    if (runtime === undefined) {
      return undefined;
    }
    const name = `plugin-runtime-${sha256Hex(revision.agentId, 12)}-rev-${sha256Hex(revision.id, 12)}`;
    if (
      Object.keys(runtime.importedReleases ?? {}).length &&
      revision.harness.mode !== "dedicated"
    ) {
      throw new ConfigurationFailure(
        "Imported plugins require a dedicated OpenClaw or Codex Harness.",
      );
    }
    if (runtime.kind === "codex" && runtime.nativePlugins?.length) {
      const sandbox = this.sandboxDriverForRevision(revision);
      if (sandbox?.provisionHarness && !sandbox.supportsInlinePluginFiles) {
        throw new ConfigurationFailure("This Sandbox cannot deliver inline plugin files.");
      }
      for (const { id, selected } of runtime.nativePlugins) {
        for (const { policy: server, slotId, sourceId } of selected) {
          if (server.credentialEnvironment === undefined) {
            continue;
          }
          const binding = revision.credentialDeployment?.bindings.find(
            ({ consumer, projection, sourceRef }) =>
              consumer.kind === "plugin" &&
              consumer.pluginId === id &&
              consumer.requirement === slotId &&
              consumer.connection === "default" &&
              sourceRef.id === sourceId &&
              sourceRef.namespaceId === revision.namespaceId &&
              projection.environment === server.credentialEnvironment,
          );
          if (
            !binding ||
            !sandbox?.managedMcpBinaries?.[revision.harness.id]?.length ||
            !bindingUsesHeader(binding, "authorization")
          ) {
            throw new ConfigurationFailure(
              "Managed Codex MCP requires a staged credential binding and a compatible provider.",
            );
          }
        }
      }
    }
    return {
      name,
      runtime,
      ...(runtime.kind === "openclaw" && { deployment: deploymentForRevision(revision.plugins) }),
    };
  }

  private pluginRuntimeOwnership(revision: AgentRevision): Ownership {
    return {
      namespaceId: revision.namespaceId,
      agentId: revision.agentId,
      servicePrincipalId: revision.servicePrincipalId,
      revisionId: revision.id,
    };
  }

  private pluginRuntimeConfigMap(
    snapshot: PluginRuntimeSnapshot,
    ownership: Ownership,
    namespace: KubernetesNamespaceAddress,
  ): ManagedKubernetesObject<"ConfigMap"> {
    return {
      ...this.manifest("v1", "ConfigMap", snapshot.name, ownership, namespace),
      immutable: true,
      data: pluginRuntimeFiles(snapshot, "pod"),
    };
  }

  // A revision prepared before a controller upgrade keeps the plugin-runtime files its
  // Pods mounted; a new deployment of the Agent renders the current ones. Any other
  // difference, including an old rendering of another runtime, is still refused.
  private async reconcilePluginRuntimeConfigMap(
    snapshot: PluginRuntimeSnapshot,
    ownership: Ownership,
    namespace: KubernetesNamespaceAddress,
    recipient: "gateway" | "agent" | "sandbox",
  ): Promise<void> {
    await this.reconcile(
      this.pluginRuntimeConfigMap(snapshot, ownership, namespace),
      ownership,
      namespace,
      undefined,
      pluginRuntimeEarlierConfigMapData(snapshot.runtime),
    );
    const delivery = recipient === "sandbox" ? undefined : snapshot.delivery?.[recipient];
    if (!delivery || delivery.configMaps.length === 0) {
      return;
    }
    // Deleting the revision snapshot after cutover or rollback also collects its inputs.
    const parent = await this.getOwned("ConfigMap", snapshot.name, namespace, ownership);
    const uid = parent?.metadata?.uid;
    if (typeof uid !== "string" || !uid) {
      throw new DependencyUnavailableError(
        "The imported plugin snapshot has no Kubernetes owner UID.",
      );
    }
    for (const { name, data } of delivery.configMaps) {
      const object = this.manifest("v1", "ConfigMap", name, ownership, namespace);
      await this.reconcile(
        {
          ...object,
          metadata: {
            ...object.metadata,
            ownerReferences: [{ apiVersion: "v1", kind: "ConfigMap", name: snapshot.name, uid }],
          },
          immutable: true,
          data,
        },
        ownership,
        namespace,
      );
    }
  }

  private harnessWorkspaceClaimName(agentId: string): string {
    return `workspace-${sha256Hex(agentId, 12)}`;
  }

  private gatewayPrivateStateClaimName(agentId: string): string {
    return `gateway-state-${sha256Hex(agentId, 12)}`;
  }

  private harnessWorkspaceClaim(
    agentId: string,
    ownership: Ownership,
    namespace: KubernetesNamespaceAddress,
  ): ManagedKubernetesObject<"PersistentVolumeClaim"> {
    return {
      ...this.manifest(
        "v1",
        "PersistentVolumeClaim",
        this.harnessWorkspaceClaimName(agentId),
        ownership,
        namespace,
      ),
      spec: {
        accessModes: ["ReadWriteOnce"],
        resources: { requests: { storage: HARNESS_WORKSPACE_SIZE } },
      },
    };
  }

  private gatewayPrivateStateClaim(
    agentId: string,
    ownership: Ownership,
    namespace: KubernetesNamespaceAddress,
  ): ManagedKubernetesObject<"PersistentVolumeClaim"> {
    return {
      ...this.manifest(
        "v1",
        "PersistentVolumeClaim",
        this.gatewayPrivateStateClaimName(agentId),
        ownership,
        namespace,
      ),
      spec: {
        accessModes: ["ReadWriteOnce"],
        volumeMode: "Filesystem",
        storageClassName: required(
          this.options.runtime?.gatewayStorageClassName,
          "SQLite-compatible gateway storage class",
        ),
        resources: {
          requests: {
            storage: `${this.options.runtime?.gatewayStorageSizeGiB ?? DEFAULT_GATEWAY_STORAGE_SIZE_GIB}Gi`,
          },
        },
      },
    };
  }

  private verifyPersistentVolumeClaim(
    claim: ManagedKubernetesObject,
    desired: ManagedKubernetesObject,
  ): void {
    const accessModes = Array.isArray(claim.spec?.accessModes) ? claim.spec.accessModes : [];
    const expectedModes = Array.isArray(desired.spec?.accessModes) ? desired.spec.accessModes : [];
    const requests = asRecord(asRecord(claim.spec?.resources)?.requests);
    const expectedRequests = asRecord(asRecord(desired.spec?.resources)?.requests);
    if (
      claim.metadata.deletionTimestamp !== undefined ||
      accessModes.length !== expectedModes.length ||
      accessModes.some((mode, index) => mode !== expectedModes[index]) ||
      typeof requests?.storage !== "string" ||
      typeof expectedRequests?.storage !== "string" ||
      compareResourceQuantities(requests.storage, expectedRequests.storage) !== 0 ||
      (claim.spec?.volumeMode ?? "Filesystem") !== (desired.spec?.volumeMode ?? "Filesystem") ||
      (desired.spec?.storageClassName !== undefined &&
        claim.spec?.storageClassName !== desired.spec.storageClassName)
    ) {
      throw new OwnershipFailure(`Refusing invalid PersistentVolumeClaim ${claim.metadata.name}.`);
    }
  }

  private harnessWorkspaceVolumeMounts(
    directories: readonly HarnessRetainedDirectory[],
  ): V1VolumeMount[] {
    return directories.map(({ name, path }) => ({
      name: HARNESS_WORKSPACE_VOLUME,
      mountPath: path,
      subPath: name,
      readOnly: false,
    }));
  }

  private gatewayPrivateStateVolumeMounts(embedded: boolean): V1VolumeMount[] {
    const mounts: V1VolumeMount[] = GATEWAY_PRIVATE_STATE_CATEGORIES.map(
      ([subPath, mountPath]) => ({
        name: GATEWAY_PRIVATE_STATE_VOLUME,
        mountPath,
        subPath,
        readOnly: false,
      }),
    );
    if (!embedded) {
      mounts.push({
        name: GATEWAY_PRIVATE_STATE_VOLUME,
        mountPath: GATEWAY_SESSION_DIRECTORY,
        subPath: "sessions",
        readOnly: false,
      });
    }
    if (embedded) {
      // Retain the workspace attested by gateway SQLite so continued turns do not fail as vanished.
      mounts.push({
        name: GATEWAY_PRIVATE_STATE_VOLUME,
        mountPath: "/home/node/.openclaw/workspace",
        subPath: "workspace",
        readOnly: false,
      });
    }
    return mounts;
  }

  private privateStateDirectories(role: WorkspaceRole, projectedSkillPath?: string): string[] {
    const paths =
      role === "gateway"
        ? [
            ...GATEWAY_PRIVATE_STATE_CATEGORIES.map(([, mountPath]) => mountPath),
            GATEWAY_SESSION_DIRECTORY,
          ]
        : HARNESS_RETAINED_DIRECTORIES.map(({ path }) => path);
    // Both runtimes need writable parents before the read-only skill file mount.
    if (projectedSkillPath !== undefined) {
      paths.push(projectedSkillPath);
    }
    return [
      "/runtime-state/home",
      "/runtime-temporary/tmp",
      ...[...new Set(paths.map((mountPath) => mountPath.slice(0, mountPath.lastIndexOf("/"))))]
        .filter((directory) => directory !== "/home/node")
        .map((directory) => directory.replace(/^\/home\/node/u, "/runtime-state/home")),
    ];
  }

  private privateStateInitContainer(
    role: WorkspaceRole,
    image: string,
    embedded: boolean,
    writableConfiguration = false,
    projectedSkillPath?: string,
    boxSkills = false,
    extensions: readonly GatewayExtensionDescriptor[] = [],
  ): KubernetesRecord {
    const directories = this.privateStateDirectories(role, projectedSkillPath);
    const volumeMounts: V1VolumeMount[] = [
      { name: "runtime-state", mountPath: "/runtime-state" },
      { name: "runtime-temporary", mountPath: "/runtime-temporary" },
    ];
    if (extensions.length) {
      volumeMounts.push({
        name: EXTENSION_INPUT,
        mountPath: "/runtime-extensions",
        readOnly: true,
      });
    }
    if (writableConfiguration) {
      volumeMounts.push({
        name: CONFIGURATION_VOLUME,
        mountPath: MANAGED_CONFIGURATION_DIRECTORY,
        readOnly: true,
      });
    }
    if (role === "gateway" && this.options.runtime !== undefined) {
      // Initialize whole directories as the runtime UID before mounting SQLite and its WAL files.
      volumeMounts.push({ name: GATEWAY_PRIVATE_STATE_VOLUME, mountPath: "/gateway-state" });
      directories.push(
        ...GATEWAY_PRIVATE_STATE_CATEGORIES.map(([subPath]) => `/gateway-state/${subPath}`),
        "/runtime-state/home/gateway-codex-home",
      );
      directories.push(embedded ? "/gateway-state/workspace" : "/gateway-state/sessions");
    }
    // Init mounts the volume root; the gateway later mounts its home subdirectory.
    const writableConfigurationInitPath = WRITABLE_CONFIGURATION_PATH.replace(
      /^\/home\/node/u,
      "/runtime-state/home",
    );
    const admissionIdentity = this.options.podIdentity === "admission";
    const fileOperations = [
      "chmodSync",
      "mkdirSync",
      ...(writableConfiguration ? ["copyFileSync"] : []),
      ...(admissionIdentity ? ["lstatSync"] : []),
    ];
    const script = [
      `const { ${fileOperations.join(", ")} } = require("node:fs");`,
      "function preparePrivateDirectory(path) {",
      "  mkdirSync(path, { recursive: true, mode: 0o700 });",
      ...(admissionIdentity
        ? [
            "  const stat = lstatSync(path);",
            "  if (!stat.isDirectory() || stat.uid !== process.getuid()) {",
            "    throw new Error(`${path}: private state must be a directory owned by admitted UID ${process.getuid()} (found UID ${stat.uid})`);",
            "  }",
          ]
        : []),
      "  chmodSync(path, 0o700);",
      "}",
      `for (const path of ${JSON.stringify(directories)}) preparePrivateDirectory(path);`,
      // The emptyDir root is group-writable under fsGroup, without /tmp's sticky
      // bit. Mount a private child so native safe-temp admission needs no privilege.
      'mkdirSync("/runtime-temporary/tmp", { recursive: true, mode: 0o700 });',
      ...(writableConfiguration
        ? [
            `copyFileSync(${JSON.stringify(
              `${MANAGED_CONFIGURATION_DIRECTORY}/${CONFIGURATION_DOCUMENT}`,
            )}, ${JSON.stringify(writableConfigurationInitPath)});`,
            `chmodSync(${JSON.stringify(writableConfigurationInitPath)}, 0o600);`,
          ]
        : []),
      ...(extensions.length ? [prepareGatewayExtensions(extensions)] : []),
      // The Gateway builds the catalog before Box reads the same path in its own home.
      ...(role === "gateway" && boxSkills
        ? [
            copyImageSkills(
              BOX_SKILLS_DIRECTORY.replace(/^\/home\/node(?=\/)/u, "/runtime-state/home"),
            ),
          ]
        : []),
    ].join("\n");
    return {
      name: "prepare-private-state",
      image,
      imagePullPolicy: "IfNotPresent",
      // Plain images (no runtime) keep their Node entry, as their main container does.
      command: this.options.runtime === undefined ? ["node", "-e"] : [...SETUP_WRAPPER_COMMAND],
      // Extension descriptors from several registrations can exceed one Linux exec argument.
      args: extensions.length ? nodeProgramArguments(script) : [script],
      volumeMounts,
      securityContext: {
        allowPrivilegeEscalation: false,
        readOnlyRootFilesystem: true,
        capabilities: { drop: ["ALL"] },
      },
    };
  }

  private async deleteHarnessWorkspaceClaim(
    ownership: Ownership,
    namespace: KubernetesNamespaceAddress,
  ): Promise<void> {
    const agentId = required(ownership.agentId, "Harness workspace Agent ID");
    await this.selectedHarness.workspace.delete(
      { namespaceId: ownership.namespaceId, agentId },
      namespace,
    );
  }

  private async deleteGatewayPrivateStateClaim(
    ownership: Ownership,
    namespace: KubernetesNamespaceAddress,
  ): Promise<void> {
    const agentId = required(ownership.agentId, "Gateway private state Agent ID");
    await this.deletePersistentVolumeClaim(
      this.gatewayPrivateStateClaim(agentId, ownership, namespace),
      ownership,
      namespace,
    );
  }

  private async deletePersistentVolumeClaim(
    desired: ManagedKubernetesObject<"PersistentVolumeClaim">,
    ownership: Ownership,
    namespace: KubernetesNamespaceAddress,
  ): Promise<void> {
    const name = desired.metadata.name;
    const existing = await this.getOwned("PersistentVolumeClaim", name, namespace, ownership);
    if (existing === undefined || existing.metadata.deletionTimestamp !== undefined) {
      return;
    }
    this.verifyPersistentVolumeClaim(existing, desired);
    const uid = required(existing.metadata.uid, "PersistentVolumeClaim UID");
    const clients = await this.clients(namespace.plane);
    await this.request(
      () =>
        clients.core.deleteNamespacedPersistentVolumeClaim({
          name,
          namespace: namespace.name,
          body: { preconditions: { uid } },
        }),
      { mutating: true },
    );
    this.appliedManifests.delete({
      plane: namespace.plane,
      kind: "PersistentVolumeClaim",
      namespace: namespace.name,
      name,
    });
  }

  private agentAuthenticationNetworkPolicy(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
  ): ManagedKubernetesObject {
    const runtime = this.agentNetworkPolicies(revision, namespace).find(
      ({ resource }) =>
        resource.metadata.name === `allow-agent-runtime-${sha256Hex(revision.agentId, 12)}`,
    );
    const egress = runtime?.resource.spec?.egress;
    if (!Array.isArray(egress) || egress.length === 0) {
      throw new ConfigurationFailure(
        "Agent authentication requires an approved model egress policy.",
      );
    }
    const ownership = {
      namespaceId: revision.namespaceId,
      agentId: revision.agentId,
      servicePrincipalId: revision.servicePrincipalId,
    };
    return {
      ...this.manifest(
        "networking.k8s.io/v1",
        "NetworkPolicy",
        `allow-agent-auth-${sha256Hex(revision.agentId, 12)}`,
        ownership,
        namespace,
      ),
      spec: {
        podSelector: ordinaryNetworkPolicySelector({
          "openclaw.dev/workload-role": "agent",
          "openclaw.dev/agent": revision.agentId,
          "openclaw.dev/revision": revision.id,
        }),
        policyTypes: ["Egress"],
        egress,
      },
    };
  }

  private agentServiceSelector(
    revision: AgentRevision,
    workloadName?: string,
  ): Record<string, string> {
    return {
      [NETWORK_PROFILE_LABEL]: this.harnessNetworkProfile(revision),
      "openclaw.dev/namespace": revision.namespaceId,
      "openclaw.dev/agent": revision.agentId,
      "openclaw.dev/revision": revision.id,
      "openclaw.dev/workload-role": "agent",
      ...(workloadName === undefined ? {} : { "app.kubernetes.io/name": workloadName }),
    };
  }

  private gatewayService(
    revision: AgentRevision,
    ownership: Ownership,
    namespace: KubernetesNamespaceAddress,
    selector: Record<string, string>,
    predecessor?: GatewayRevision,
  ): ManagedKubernetesObject {
    const service = this.service(
      this.gatewayRouteName(revision.agentId),
      ownership,
      namespace,
      selector,
      predecessor === undefined ? revision : undefined,
    );
    // A Service can survive Deployment deletion. A retried stop must still
    // recognize when a later activation has reused this Service and its UID.
    service.metadata.annotations = {
      ...service.metadata.annotations,
      ...gatewayRevisionAnnotations(predecessor ?? revision),
    };
    return service;
  }

  private gatewayServiceSelector(
    revision: AgentRevision,
    workloadName: string,
  ): Record<string, string> {
    return {
      "openclaw.dev/namespace": revision.namespaceId,
      "openclaw.dev/agent": revision.agentId,
      "openclaw.dev/workload-role": "gateway",
      "app.kubernetes.io/name": workloadName,
    };
  }

  private enabledChannels(
    revision: Pick<AgentRevision, "configuration"> & {
      harness: Pick<AgentRevision["harness"], "mode">;
    },
  ): PreparedChannelRouting | undefined {
    const providers = enabledChannelProviders(
      revision.configuration,
      this.channelDrivers.map(({ provider }) => provider),
      preparationSettingError,
    );
    requireChannelTopology(
      providers,
      {
        embedded: revision.harness.mode === "embedded",
        channelRuntime: this.channelEgress !== undefined,
      },
      preparationSettingError,
    );
    if (providers.length === 0) {
      return undefined;
    }
    const requirements = resolveChannelRouting(providers, this.channelDrivers);
    requireSupportedChannelDestinations(requirements.destinations);
    return { ...requirements };
  }

  // A Gateway's environment sets a name a Secret binding could set only from a binding or from
  // what the Installation's Drivers add at launch (beforeWorkloadStart), whose names are unknown
  // before then; null bindings (Agent save) check only what the Agent's mode decides.
  private requirePluginSecretInputs(
    configuration: Readonly<OpenClawConfigurationDocument>,
    topology: KubernetesHarnessTopology,
    secretBindings: SecretBindings | null | undefined,
  ): void {
    let bindings: ReturnType<typeof normalizeSecretBindings> | undefined;
    requirePluginSecretInputs(
      configuration,
      topology,
      secretBindings === null
        ? undefined
        : (name) => {
            if (this.lifecycle.contributesLaunchEnvironment) {
              return true;
            }
            if (bindings === undefined) {
              try {
                bindings = normalizeSecretBindings(secretBindings);
              } catch {
                throw new ConfigurationFailure("AgentRevision Secret bindings are invalid.");
              }
            }
            return Object.hasOwn(bindings, name);
          },
      callerSettingError,
    );
  }

  // Deployment admission: requireChannelSecretBindings, the rule OCC's Configuration save runs,
  // against the Configuration's bindings, read only once a channel holds a reference.
  private validateChannelSecretBindings(
    configuration: Readonly<OpenClawConfigurationDocument>,
    secretBindings: SecretBindings | undefined,
  ): void {
    let bindings: ReturnType<typeof normalizeSecretBindings> | undefined;
    requireChannelSecretBindings(
      configuration,
      enabledChannelProviders(
        configuration,
        this.channelDrivers.map(({ provider }) => provider),
        callerSettingError,
      ),
      (name) => {
        if (bindings === undefined) {
          try {
            bindings = normalizeSecretBindings(secretBindings);
          } catch {
            throw new ConfigurationFailure("AgentRevision Secret bindings are invalid.");
          }
        }
        return Object.hasOwn(bindings, name);
      },
      callerSettingError,
    );
  }

  private async reconcileChannelNetworkPolicy(
    revision: AgentRevision,
    routing: PreparedChannelRouting | undefined,
    namespace: KubernetesNamespaceAddress,
    context?: ComputeRevisionContext,
  ): Promise<void> {
    if (routing === undefined) {
      return;
    }
    if (!this.channelEgress) {
      throw new ConfigurationFailure("Managed channel egress is unavailable.");
    }
    await this.channelEgress.prepare(
      revision,
      namespace.name,
      routing,
      context,
      this.operationSignal(),
    );
  }

  /** Only preparation passes `preparation`, while a Gateway of another revision
   * serves. `unprofiledGateway` widens every Gateway-side selector to the
   * Agent's Gateway Pods with or without the profile (a pre-profile Gateway).
   * `anyRevision` drops the revision from every Agent-scoped selector: these
   * policies have one name per Agent, so pinning them to the candidate would
   * cut the serving predecessor off until activation pins them again. */
  private pluginStatusNetworkPolicies(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
    preparation: AgentPolicyPreparation = {},
  ): TargetedKubernetesResource[] {
    const { unprofiledGateway = false } = preparation;
    const gatewayNamespace = this.gatewayNamespace(revision, namespace);
    const suffix = sha256Hex(revision.agentId, 12);
    const ownership = { namespaceId: revision.namespaceId, agentId: revision.agentId };
    const revisionScope =
      preparation.anyRevision === true ? {} : { "openclaw.dev/revision": revision.id };
    const agent = profileNetworkPolicySelector(this.harnessNetworkProfile(revision), {
      "openclaw.dev/namespace": revision.namespaceId,
      "openclaw.dev/workload-role": "agent",
      "openclaw.dev/agent": revision.agentId,
      ...revisionScope,
    });
    const profiledGateway = ordinaryNetworkPolicySelector({
      "openclaw.dev/namespace": revision.namespaceId,
      "openclaw.dev/workload-role": "gateway",
      "openclaw.dev/agent": revision.agentId,
    });
    const gateway = unprofiledGateway ? withoutNetworkProfile(profiledGateway) : profiledGateway;
    const policy = (name: string, spec: KubernetesRecord): TargetedKubernetesResource => {
      const target =
        name === "allow-gateway-agent" || name === "allow-plugin-status-gateway"
          ? gatewayNamespace
          : namespace;
      return {
        namespace: target,
        resource: {
          ...this.manifest(
            "networking.k8s.io/v1",
            "NetworkPolicy",
            `${name}-${suffix}`,
            ownership,
            target,
          ),
          spec,
        },
      };
    };
    const statusProxySourceCidrs =
      this.options.executionCluster?.network.pluginStatusProxySourceCidrs ??
      this.options.network.pluginStatusProxySourceCidrs ??
      [];
    const policies =
      statusProxySourceCidrs.length > 0
        ? [
            policy("allow-plugin-status-proxy", {
              podSelector: ordinaryNetworkPolicySelector({
                "openclaw.dev/agent": revision.agentId,
                ...revisionScope,
              }),
              policyTypes: ["Ingress"],
              ingress: [
                {
                  from: statusProxySourceCidrs.map((cidr) => ({ ipBlock: { cidr } })),
                  ports: [{ protocol: "TCP", port: PLUGIN_RUNTIME_STATUS_PORT }],
                },
              ],
            }),
          ]
        : [];
    const controlProxyCidrs = this.options.network.pluginStatusProxySourceCidrs ?? [];
    const gatewayProxyPolicies =
      gatewayNamespace === namespace || controlProxyCidrs.length === 0
        ? []
        : policies.map((item) => ({
            namespace: gatewayNamespace,
            resource: {
              ...item.resource,
              metadata: { ...item.resource.metadata, namespace: gatewayNamespace.name },
              spec: {
                ...item.resource.spec,
                ingress: [
                  {
                    from: controlProxyCidrs.map((cidr) => ({ ipBlock: { cidr } })),
                    ports: [{ protocol: "TCP", port: PLUGIN_RUNTIME_STATUS_PORT }],
                  },
                ],
              },
            },
          }));
    if (revision.harness.id === "openclaw") {
      return [...policies, ...gatewayProxyPolicies];
    }
    // The private runtime diagnostics endpoint uses the same proxy even when
    // no plugins are enabled; its ingress must follow workload placement.
    if (
      !Object.values(statusPluginSelections(revision)).some((selection) => selection.enabled) ||
      revision.harness.mode === "embedded" ||
      this.options.runtime === undefined
    ) {
      return [...policies, ...gatewayProxyPolicies];
    }
    return [
      ...policies,
      ...gatewayProxyPolicies,
      policy("allow-plugin-status-gateway", {
        podSelector: gateway,
        policyTypes: ["Egress"],
        egress: [
          {
            to:
              this.options.executionCluster === undefined
                ? [this.peer({ namespace: namespace.name, podLabels: agent.matchLabels })]
                : this.options.executionCluster.network.harnessEndpointCidrs.map((cidr) => ({
                    ipBlock: { cidr },
                  })),
            ports: [
              {
                protocol: "TCP",
                port:
                  this.options.executionCluster === undefined ? PLUGIN_RUNTIME_STATUS_PORT : 443,
              },
            ],
          },
        ],
      }),
      policy("allow-plugin-status-agent", {
        podSelector: agent,
        policyTypes: ["Ingress"],
        ingress: [
          {
            from: [
              this.peer(
                this.options.executionCluster === undefined
                  ? { namespace: gatewayNamespace.name, podLabels: gateway.matchLabels }
                  : this.executionProxyPeer(),
              ),
            ],
            ports: [{ protocol: "TCP", port: PLUGIN_RUNTIME_STATUS_PORT }],
          },
        ],
      }),
    ];
  }

  /** Whether the revision's SandboxDriver Pods open its workspace-node connection
   * to the Agent Gateway, which then admits exactly those Pods. */
  private workspaceNodeRelay(revision: AgentRevision): SandboxDriver | undefined {
    // Managed OpenShell nodes connect through Envoy. Compute admits the OCE proxy,
    // without selecting or inspecting the provider's namespace or workload Pods.
    if (this.selectedHarness instanceof ManagedOpenShellHarnessRuntime) {
      return undefined;
    }
    const sandboxDriver =
      revision.harness.mode === "dedicated" ? this.sandboxDriverForRevision(revision) : undefined;
    const opensWorkspaceNode =
      sandboxDriver?.harnessEndpoint !== undefined ||
      (revision.harness.id === "openclaw" && sandboxDriver?.provisionHarness !== undefined);
    if (
      opensWorkspaceNode &&
      sandboxDriver?.implementation === "openshell" &&
      sandboxDriver.workspaceNodePeerLabels === undefined
    ) {
      // Its supervisor opens the node connection; without exact peer labels the
      // Gateway would admit none, and preparation would wait without a cause.
      throw new ConfigurationFailure(
        "An OpenShell SandboxDriver must implement workspaceNodePeerLabels.",
      );
    }
    return opensWorkspaceNode &&
      sandboxDriver?.workspaceNodePeerLabels !== undefined &&
      this.options.executionCluster === undefined
      ? sandboxDriver
      : undefined;
  }

  /**
   * The exact provider Pod labels of the revision's workspace-node relay and, while
   * preparation runs, of the serving predecessor's, so its node stays connected
   * until activation pins the policy to this revision. Any activation pins it to
   * the activated revision: a maintenance re-activation of the serving revision
   * drops a prepared successor's relay until that successor's next preparation
   * pass, as deleteUnwrittenAgentPolicies does for policy names. A revision
   * without a Sandbox contributes none.
   */
  private async workspaceNodePeers(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
    preparation: AgentPolicyPreparation = {},
    purpose: "workspaceNodePeerLabels" | "harnessPeerLabels" = "workspaceNodePeerLabels",
  ): Promise<readonly Readonly<Record<string, string>>[]> {
    const sandboxDriver =
      purpose === "workspaceNodePeerLabels"
        ? this.workspaceNodeRelay(revision)
        : this.sandboxDriverForRevision(revision);
    if (sandboxDriver === undefined) {
      return [];
    }
    const context = await this.sandboxNamespaceContext(
      this.sandboxNamespaceForRevision(revision, namespace),
      namespace,
    );
    const revisions = [
      revision,
      ...(preparation.predecessorRevisionId === undefined ||
      preparation.predecessorRevisionId === revision.id
        ? []
        : [{ ...revision, id: preparation.predecessorRevisionId }]),
    ];
    const peers: Readonly<Record<string, string>>[] = [];
    for (const candidate of revisions) {
      const method = sandboxDriver[purpose];
      if (!method) {
        throw new ConfigurationFailure(
          "Namespace provider routing requires exact Harness peer labels.",
        );
      }
      const labels = await method.call(sandboxDriver, {
        ...context,
        revision: candidate,
      });
      if (labels === undefined) {
        if (
          purpose === "harnessPeerLabels" &&
          preparation.requireHarnessPeer &&
          candidate.id === revision.id
        ) {
          throw new DependencyUnavailableError(
            "The candidate Harness network peer is unavailable.",
          );
        }
        continue;
      }
      validatePeer(
        { namespace: namespace.name, podLabels: labels },
        purpose === "workspaceNodePeerLabels" ? "Workspace-node peer" : "Harness peer",
      );
      if (
        purpose === "harnessPeerLabels" &&
        (labels["openclaw.dev/namespace"] !== candidate.namespaceId ||
          labels["openclaw.dev/agent"] !== candidate.agentId ||
          labels["openclaw.dev/revision"] !== candidate.id ||
          labels["openclaw.dev/workload-role"] !== "agent")
      ) {
        throw new ConfigurationFailure(
          "Harness peer labels must select the exact revision's Agent workload.",
        );
      }
      peers.push(Object.freeze({ ...labels }));
    }
    return peers;
  }

  private async agentNetworkPoliciesWithPeers(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
    preparation: AgentPolicyPreparation = {},
  ): Promise<TargetedKubernetesResource[]> {
    return this.agentNetworkPolicies(
      revision,
      namespace,
      preparation,
      await this.workspaceNodePeers(revision, namespace, preparation),
      this.options.network.providerHarness?.mode === "namespace" &&
        revision.harness.mode === "dedicated" &&
        revision.harness.id !== "openclaw" &&
        this.sandboxDriverForRevision(revision)?.harnessEndpoint !== undefined
        ? await this.workspaceNodePeers(revision, namespace, preparation, "harnessPeerLabels")
        : [],
    );
  }

  private async reconcileWorkspaceNodePolicy(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
    preparation: AgentPolicyPreparation,
    ownership: Ownership,
  ): Promise<void> {
    const names = new Set([`allow-gateway-workspace-node-${sha256Hex(revision.agentId, 12)}`]);
    if (this.options.network.providerHarness?.mode === "namespace") {
      names.add(`allow-gateway-agent-${sha256Hex(revision.agentId, 12)}`);
    }
    for (const policy of await this.agentNetworkPoliciesWithPeers(
      revision,
      namespace,
      preparation,
    )) {
      if (names.has(policy.resource.metadata.name!)) {
        await this.reconcile(policy.resource, ownership, policy.namespace);
      }
    }
  }

  /** `workspaceNodePeers` holds the relay Pod labels that `workspaceNodePeers()`
   * resolves; without them the Gateway admits no workspace-node relay. */
  private agentNetworkPolicies(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
    preparation: AgentPolicyPreparation = {},
    workspaceNodePeers: readonly Readonly<Record<string, string>>[] = [],
    harnessPeers: readonly Readonly<Record<string, string>>[] = [],
  ): TargetedKubernetesResource[] {
    const { unprofiledGateway = false } = preparation;
    const gatewayNamespace = this.gatewayNamespace(revision, namespace);
    const suffix = sha256Hex(revision.agentId, 12);
    const ownership = { namespaceId: revision.namespaceId, agentId: revision.agentId };
    const harnessProfile = this.harnessNetworkProfile(revision);
    const agent = profileNetworkPolicySelector(harnessProfile, {
      "openclaw.dev/namespace": revision.namespaceId,
      "openclaw.dev/workload-role": "agent",
      "openclaw.dev/agent": revision.agentId,
      ...(preparation.anyRevision === true ? {} : { "openclaw.dev/revision": revision.id }),
    });
    const profiledGateway = ordinaryNetworkPolicySelector({
      "openclaw.dev/namespace": revision.namespaceId,
      "openclaw.dev/workload-role": "gateway",
      "openclaw.dev/agent": revision.agentId,
    });
    const gateway = unprofiledGateway ? withoutNetworkProfile(profiledGateway) : profiledGateway;
    const policy = (name: string, spec: KubernetesRecord): TargetedKubernetesResource => {
      const target =
        name === "allow-gateway-agent" ||
        name === "allow-gateway-workspace-node" ||
        name === "allow-plugin-status-gateway"
          ? gatewayNamespace
          : namespace;
      return {
        namespace: target,
        resource: {
          ...this.manifest(
            "networking.k8s.io/v1",
            "NetworkPolicy",
            `${name}-${suffix}`,
            ownership,
            target,
          ),
          spec,
        },
      };
    };
    const statusPolicies = this.pluginStatusNetworkPolicies(revision, namespace, preparation);
    const runtime = this.options.runtime;
    if (runtime === undefined) {
      return statusPolicies;
    }
    // TODO(model-egress-proxy): Replace public TCP/443 with the approved per-Agent model proxy.
    const modelEgress = [
      {
        to: [
          {
            ipBlock: { cidr: "0.0.0.0/0", except: [...MODEL_EGRESS_EXCLUDED_IPV4_CIDRS] },
          },
        ],
        ports: [{ protocol: "TCP", port: MODEL_EGRESS_PORT }],
      },
    ];
    const repositoryEgress = !this.projectsRepositoryMaterial(revision)
      ? []
      : [
          {
            to: [this.peer(this.options.network.repositoryCredentials!)],
            ports: [{ protocol: "TCP", port: this.options.network.repositoryCredentials!.port }],
          },
        ];
    const nativeWorker =
      revision.harness.id === "openclaw" && revision.harness.mode === "dedicated";
    const providerOwnsHarnessEndpoint =
      revision.harness.mode === "dedicated" &&
      this.sandboxDriverForRevision(revision)?.harnessEndpoint !== undefined;
    if (nativeWorker || providerOwnsHarnessEndpoint) {
      // Only this revision's relay Pods (and, during preparation, the serving
      // predecessor's) reach the Gateway, never another Agent's Sandbox in the
      // namespace (finding 1127). No peer yet means no rule: an empty `from` would
      // admit every source. The relay's egress is the provider's: OpenShell gives
      // its supervisors egress to every destination.
      const workspaceNodePolicies =
        this.workspaceNodeRelay(revision) === undefined
          ? []
          : [
              policy("allow-gateway-workspace-node", {
                podSelector: gateway,
                policyTypes: ["Ingress"],
                ingress:
                  workspaceNodePeers.length === 0
                    ? []
                    : [
                        {
                          from: workspaceNodePeers.map((podLabels) =>
                            this.peer({ namespace: namespace.name, podLabels }),
                          ),
                          ports: [{ protocol: "TCP", port: this.options.network.gatewayPort }],
                        },
                      ],
              }),
            ];
      // Native OpenClaw connects outward; it has no inbound Harness transport.
      // Retain the same exact revision/predecessor relay grants as Codex.
      if (nativeWorker) {
        return [...workspaceNodePolicies, ...statusPolicies];
      }
      const provider = this.options.network.providerHarness;
      if (provider === undefined) {
        throw new ConfigurationFailure(
          "SandboxDriver Harness endpoint requires an exact provider network route.",
        );
      }
      return [
        policy("allow-gateway-agent", {
          podSelector: gateway,
          policyTypes: ["Egress"],
          egress:
            provider.mode === "namespace"
              ? harnessPeers.map((podLabels) => ({
                  to: [this.peer({ namespace: namespace.name, podLabels })],
                  ports: [{ protocol: "TCP", port: provider.port }],
                }))
              : [{ to: [this.peer(provider)], ports: [{ protocol: "TCP", port: provider.port }] }],
        }),
        ...workspaceNodePolicies,
        ...statusPolicies,
      ];
    }
    if (revision.harness.mode === "embedded") {
      return [
        policy("allow-agent-runtime", {
          podSelector: gateway,
          policyTypes: ["Egress"],
          egress: [...modelEgress, ...repositoryEgress],
        }),
        ...statusPolicies,
      ];
    }
    const transport = [
      { protocol: "TCP", port: AGENT_TRANSPORT_PORT },
      { protocol: "TCP", port: PLUGIN_RUNTIME_STATUS_PORT },
    ];
    return [
      policy("allow-gateway-agent", {
        podSelector: gateway,
        policyTypes: ["Egress"],
        egress: [
          {
            to:
              this.options.executionCluster === undefined
                ? [this.peer({ namespace: namespace.name, podLabels: agent.matchLabels })]
                : this.options.executionCluster.network.harnessEndpointCidrs.map((cidr) => ({
                    ipBlock: { cidr },
                  })),
            ports:
              this.options.executionCluster === undefined
                ? transport
                : [{ protocol: "TCP", port: 443 }],
          },
        ],
      }),
      policy("allow-agent-runtime", {
        podSelector: agent,
        // A provider-fenced Harness keeps only the Gateway transport ingress; its
        // provider's egress fence must not be unioned with model egress.
        policyTypes:
          harnessProfile === ORDINARY_NETWORK_PROFILE ? ["Ingress", "Egress"] : ["Ingress"],
        ingress: [
          {
            from: [
              this.peer(
                this.options.executionCluster === undefined
                  ? { namespace: gatewayNamespace.name, podLabels: gateway.matchLabels }
                  : this.executionProxyPeer(),
              ),
            ],
            ports: transport,
          },
        ],
        ...(harnessProfile === ORDINARY_NETWORK_PROFILE
          ? { egress: [...modelEgress, ...repositoryEgress] }
          : {}),
      }),
      ...statusPolicies,
    ];
  }

  private harnessAuthForRevision(
    revision: AgentRevision,
    context: ComputeRevisionContext | undefined,
  ): PreparedHarnessAuth {
    const auth = context?.harnessAuth;
    if (auth === undefined || auth.method !== revision.harnessAuth.method) {
      throw new ConfigurationFailure(
        "Harness authentication delivery context is missing or invalid.",
      );
    }
    if (auth.method === "credential_source") {
      if (!isDeepStrictEqual(auth, revision.harnessAuth)) {
        throw new OwnershipFailure("Harness authentication does not match the admitted source.");
      }
    } else if (
      !isServiceAccountHarnessAuth(auth) ||
      !isDeepStrictEqual(auth, revision.harnessAuth) ||
      auth.source.namespaceId !== revision.namespaceId
    ) {
      throw new OwnershipFailure(
        "Harness authentication credential does not match the admitted account.",
      );
    }
    const embedded = revision.harness.id === "openclaw" && revision.harness.mode === "embedded";
    const native = harnessModelAuthentication(revision.configuration, embedded);
    const prepared = prepareHarnessAuth(
      revision,
      auth,
      this.harnessSecretsName(revision.agentId, revision.id),
    );
    if (
      (prepared.startupEnvironment !== undefined) !==
      (context?.harnessStartupCredential !== undefined)
    ) {
      throw new ConfigurationFailure(
        "Harness authentication context does not match the admitted startup binding.",
      );
    }
    return {
      ...prepared,
      environment: [
        ...prepared.environment,
        { name: "OPENCLAW_HARNESS_MODEL", value: harnessPrimaryModel(revision.configuration) },
        ...(revision.harness.id === "openclaw"
          ? [
              { name: "OPENCLAW_HARNESS_PROVIDER", value: native.providerId },
              { name: "OPENCLAW_HARNESS_CREDENTIAL_ENV", value: native.environmentName },
              {
                name: "OPENCLAW_HARNESS_PROBE_CONFIG",
                value: JSON.stringify(
                  harnessProbeConfiguration(
                    revision.configuration,
                    embedded,
                    preparationSettingError,
                    revision.harness.mode === "dedicated" ? revision.harnessAuth.method : undefined,
                  ),
                ),
              },
            ]
          : []),
      ],
    };
  }

  private validateGatewayBindings(
    revision: AgentRevision,
    context: ComputeRevisionContext | undefined,
  ): void {
    let bindings: ReturnType<typeof normalizeSecretBindings>;
    try {
      bindings = normalizeSecretBindings(revision.secretBindings);
    } catch {
      throw new ConfigurationFailure("AgentRevision Secret bindings are invalid.");
    }
    const entries = Object.values(bindings);
    if (entries.some(({ source }) => source.namespaceId !== revision.namespaceId)) {
      throw new ConfigurationFailure("AgentRevision credential binding ownership is invalid.");
    }
    const hasEmbeddedModel =
      embeddedModelSourceAuth(revision.harness, revision.harnessAuth) !== undefined;
    if (
      (entries.length > 0 || hasEmbeddedModel) !==
      (context?.gatewayStartupCredentials !== undefined)
    ) {
      throw new ConfigurationFailure(
        "Gateway startup credential context does not match AgentRevision bindings.",
      );
    }
  }

  private gatewaySecretsName(agentId: string, revisionId: string): string {
    return `gateway-secrets-${sha256Hex(agentId, 12)}-${sha256Hex(revisionId, 12)}`;
  }

  private harnessSecretsName(agentId: string, revisionId: string): string {
    return `harness-secrets-${sha256Hex(agentId, 12)}-${sha256Hex(revisionId, 12)}`;
  }

  private async deliverHarnessAuth(
    revision: AgentRevision,
    context: ComputeRevisionContext | undefined,
    prepared: PreparedHarnessAuth,
    namespace: KubernetesNamespaceAddress,
    transportDelivery: "secret" | "verifier" = "secret",
  ): Promise<PreparedHarnessAuth> {
    const sourceNamespace = await this.controlNamespace(revision.namespaceId);
    const sources: SecretEnvironmentProjection[] = [];
    const auth = context?.harnessAuth;
    if (auth === undefined) {
      throw new ConfigurationFailure("Resolved Harness authentication is required.");
    }
    const model = context?.harnessStartupCredential;
    await this.ensureLegacyGatewayPassword(revision, sourceNamespace);
    for (const environment of prepared.environment) {
      if (environment.name === prepared.startupEnvironment) {
        continue;
      }
      const ref = environment.valueFrom?.secretKeyRef;
      if (ref === undefined) {
        continue;
      }
      const name = required(ref.name, "Harness credential Secret name");
      const source = await this.get("Secret", name, sourceNamespace);
      if (source === undefined || source.metadata.deletionTimestamp !== undefined) {
        throw new DependencyUnavailableError("Harness credential source is unavailable.");
      }
      if (isServiceAccountHarnessAuth(auth)) {
        this.verifyOwnership(source, {
          namespaceId: revision.namespaceId,
          serviceAccountId: auth.source.id,
        });
      }
      sources.push({
        name: environment.name,
        namespaceId: revision.namespaceId,
        agentId: revision.agentId,
        backendRef: {
          namespaceName: sourceNamespace.name,
          name,
          key: ref.key,
          uid: required(source.metadata.uid, "Harness credential UID"),
        },
      });
    }
    if (revision.harness.mode === "dedicated" && this.options.runtime !== undefined) {
      const name = `${this.options.runtime.transportSecretPrefix}-${sha256Hex(revision.agentId, 12)}`;
      const source = await this.getOwned("Secret", name, sourceNamespace, {
        namespaceId: revision.namespaceId,
        agentId: revision.agentId,
      });
      if (source === undefined) {
        throw new DependencyUnavailableError("Harness transport credential is unavailable.");
      }
      this.requireCompleteRuntimeCredentialSecret(
        source,
        this.runtimeTransportSecretSpec(name, source),
      );
      if (transportDelivery === "verifier") {
        const encoded = required(
          source.data?.[AGENT_TRANSPORT_TOKEN_KEY],
          "Transport credential value",
        );
        const token = Buffer.from(encoded, "base64");
        if (token.length === 0 || token.length > MAX_RUNTIME_CREDENTIAL_BYTES) {
          throw new OwnershipFailure("Harness transport credential is invalid.");
        }
        prepared = {
          ...prepared,
          environment: [
            ...prepared.environment,
            { name: APP_TOKEN_SHA, value: createHash("sha256").update(token).digest("hex") },
          ],
        };
      } else {
        sources.push({
          name: AGENT_TRANSPORT_TOKEN_KEY,
          namespaceId: revision.namespaceId,
          agentId: revision.agentId,
          backendRef: {
            namespaceName: sourceNamespace.name,
            name,
            key: AGENT_TRANSPORT_TOKEN_KEY,
            uid: required(source.metadata.uid, "Transport credential UID"),
          },
        });
      }
    }
    const delivered = await this.projectRuntimeSecrets(
      revision,
      namespace,
      this.harnessSecretsName(revision.agentId, revision.id),
      sources,
      model && prepared.startupEnvironment
        ? { credential: model, key: prepared.startupEnvironment }
        : undefined,
    );
    return {
      ...prepared,
      environment: prepared.environment.map((environment) => {
        const projection = delivered.find((source) => source.name === environment.name);
        return projection === undefined
          ? environment
          : {
              name: environment.name,
              valueFrom: {
                secretKeyRef: { name: projection.backendRef.name, key: projection.backendRef.key },
              },
            };
      }),
    };
  }

  /** Retain only the nonsecret target identity required for retry and Proxy cleanup. */
  private async credentialDeploymentTarget(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
    sandboxId?: string,
  ): Promise<string | undefined> {
    const name = this.credentialDeploymentTargetName(revision);
    const ownership = this.pluginRuntimeOwnership(revision);
    if (sandboxId !== undefined) {
      await this.reconcile(
        {
          ...this.manifest("v1", "ConfigMap", name, ownership, namespace),
          immutable: true,
          data: { sandboxId },
        },
        ownership,
        namespace,
      );
    }
    const target = await this.getOwned("ConfigMap", name, namespace, ownership);
    if (target === undefined) {
      return undefined;
    }
    if (
      target.immutable !== true ||
      Object.keys(target.data ?? {}).length !== 1 ||
      !isNonEmptyString(target.data?.sandboxId) ||
      (sandboxId !== undefined && target.data.sandboxId !== sandboxId)
    ) {
      throw new OwnershipFailure("The retained staged Sandbox target is invalid.");
    }
    return target.data.sandboxId;
  }

  private credentialDeploymentTargetName(revision: AgentRevision): string {
    return `credential-target-${sha256Hex(revision.agentId, 12)}-rev-${sha256Hex(revision.id, 12)}`;
  }

  private async sandboxTransportVerifier(
    revision: AgentRevision,
  ): Promise<SandboxEnvironmentVariable> {
    const token = await this.sandboxTransportToken(revision);
    return { name: APP_TOKEN_SHA, value: createHash("sha256").update(token).digest("hex") };
  }

  /** The Agent transport token the Agent Gateway presents to its provider-owned Harness. */
  private async sandboxTransportTokenText(revision: AgentRevision): Promise<string> {
    return (await this.sandboxTransportToken(revision)).toString("utf8");
  }

  private async sandboxTransportToken(revision: AgentRevision): Promise<Buffer> {
    const runtime = this.options.runtime;
    if (runtime === undefined) {
      throw new DependencyUnavailableError("The Agent runtime credentials are not configured.");
    }
    const name = `${runtime.transportSecretPrefix}-${sha256Hex(revision.agentId, 12)}`;
    const sourceNamespace = await this.controlNamespace(revision.namespaceId);
    const source = await this.getOwned("Secret", name, sourceNamespace, {
      namespaceId: revision.namespaceId,
      agentId: revision.agentId,
    });
    if (source === undefined) {
      throw new DependencyUnavailableError("Harness transport credential is unavailable.");
    }
    this.requireCompleteRuntimeCredentialSecret(
      source,
      this.runtimeTransportSecretSpec(name, source),
    );
    const encoded = required(
      source.data?.[AGENT_TRANSPORT_TOKEN_KEY],
      "Transport credential value",
    );
    const token = Buffer.from(encoded, "base64");
    if (token.length === 0 || token.length > MAX_RUNTIME_CREDENTIAL_BYTES) {
      throw new OwnershipFailure("Harness transport credential is invalid.");
    }
    return token;
  }

  private async deliverGatewaySecrets(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
    delivery: ComputeRevisionContext["gatewayStartupCredentials"],
  ): Promise<readonly GatewaySecretEnvironmentProjection[]> {
    if (delivery === undefined) {
      return [];
    }
    const modelEnvironment = embeddedModelSourceAuth(revision.harness, revision.harnessAuth)
      ? harnessModelAuthentication(revision.configuration, true).environmentName
      : undefined;
    const destinations = Object.keys(revision.secretBindings ?? {});
    if (modelEnvironment !== undefined) {
      destinations.push(modelEnvironment);
    }
    const ownership = this.pluginRuntimeOwnership(revision);
    const name = this.gatewaySecretsName(revision.agentId, revision.id);
    const existing = await this.getOwned("Secret", name, namespace, ownership);
    const gateway = await this.getOwned(
      "Deployment",
      `gateway-${sha256Hex(revision.agentId, 12)}`,
      namespace,
      { namespaceId: revision.namespaceId, agentId: revision.agentId },
    );
    // An uncertain apply may have reached Kubernetes. Observe the exact workload before
    // deciding whether an unlaunched candidate can replace its staged values.
    const launched =
      gateway?.metadata.annotations?.[AGENT_REVISION_ID_ANNOTATION] === revision.id ||
      (await this.revisionPods(revision, namespace, "gateway")).length > 0;
    if (launched) {
      if (existing === undefined || !this.validStagedGatewayCredentials(existing, destinations)) {
        throw new DependencyUnavailableError(
          "The launched Gateway's staged credentials are unavailable.",
        );
      }
    } else {
      const resolved = await delivery.resolve(this.operationSignal(), modelEnvironment);
      let aggregateBytes = 0;
      if (
        Object.keys(resolved).length !== destinations.length ||
        destinations.some((destination) => {
          const item = resolved[destination];
          const bytes = typeof item?.value === "string" ? Buffer.byteLength(item.value) : 0;
          aggregateBytes += bytes;
          return (
            item === undefined ||
            typeof item.value !== "string" ||
            bytes === 0 ||
            bytes > MAX_RUNTIME_CREDENTIAL_BYTES ||
            !isNonEmptyString(item.sourceVersion)
          );
        })
      ) {
        throw new ConfigurationFailure(
          "Resolved Gateway credentials do not match the admitted bindings.",
        );
      }
      if (aggregateBytes > MAX_KUBERNETES_DATA_BYTES) {
        throw new CredentialSourceRevisionError(
          "GATEWAY_CREDENTIAL_DELIVERY_REFUSED",
          GATEWAY_SECRET_LIMIT_MESSAGE,
        );
      }
      const data = Object.fromEntries(
        destinations.map((destination) => [
          destination,
          Buffer.from(resolved[destination]!.value).toString("base64"),
        ]),
      );
      const versions = Object.fromEntries(
        destinations.map((destination) => [destination, resolved[destination]!.sourceVersion!]),
      );
      const serializedVersions = JSON.stringify(versions);
      if (
        existing === undefined ||
        !isDeepStrictEqual(existing.data, data) ||
        existing.metadata.annotations?.[GATEWAY_SOURCE_VERSION_ANNOTATION] !== serializedVersions
      ) {
        const manifest = this.manifest("v1", "Secret", name, ownership, namespace);
        const body = {
          ...manifest,
          metadata: {
            ...manifest.metadata,
            annotations: {
              ...manifest.metadata.annotations,
              [GATEWAY_SOURCE_VERSION_ANNOTATION]: serializedVersions,
            },
            ...(existing === undefined
              ? {}
              : {
                  uid: required(existing.metadata.uid, "Gateway Secret UID"),
                  resourceVersion: required(
                    existing.metadata.resourceVersion,
                    "Gateway Secret version",
                  ),
                }),
          },
          type: "Opaque",
          data,
        };
        const clients = await this.clients(namespace.plane);
        try {
          await this.request(
            () =>
              existing === undefined
                ? clients.core.createNamespacedSecret({ namespace: namespace.name, body })
                : clients.core.replaceNamespacedSecret({ namespace: namespace.name, name, body }),
            { mutating: true },
          );
        } catch (error) {
          this.operationSignal().throwIfAborted();
          throw privateWriteFailure("Gateway credential delivery is unavailable.", error);
        }
      }
    }
    return destinations.map((destination) => ({
      name: destination,
      backendRef: { name, key: destination },
    }));
  }

  private validStagedGatewayCredentials(
    secret: ManagedKubernetesObject<"Secret">,
    destinations: readonly string[],
  ): boolean {
    if (secret.metadata.deletionTimestamp !== undefined || secret.type !== "Opaque") {
      return false;
    }
    let versions: unknown;
    try {
      versions = JSON.parse(secret.metadata.annotations?.[GATEWAY_SOURCE_VERSION_ANNOTATION] ?? "");
    } catch {
      return false;
    }
    const versionMap = asRecord(versions);
    return (
      versionMap !== undefined &&
      Object.keys(versionMap).length === destinations.length &&
      destinations.every((destination) => isNonEmptyString(versionMap[destination])) &&
      Object.keys(secret.data ?? {}).length === destinations.length &&
      destinations.every((destination) => isNonEmptyString(secret.data?.[destination]))
    );
  }

  private async readRuntimeSecretData(
    revision: AgentRevision,
    projections: readonly SecretEnvironmentProjection[],
  ): Promise<Readonly<Record<string, string>>> {
    if (projections.length === 0) {
      return {};
    }
    const sourceNamespace = await this.controlNamespace(revision.namespaceId);
    const data: Record<string, string> = {};
    for (const projection of projections) {
      const ref = projection.backendRef;
      if (
        ref.namespaceName !== sourceNamespace.name ||
        projection.namespaceId !== revision.namespaceId ||
        projection.agentId !== revision.agentId
      ) {
        throw new OwnershipFailure("Runtime credential source is outside the admitted scope.");
      }
      const source = await this.get("Secret", ref.name, sourceNamespace);
      if (
        source === undefined ||
        source.metadata.uid !== ref.uid ||
        source.metadata.namespace !== sourceNamespace.name ||
        source.metadata.deletionTimestamp !== undefined
      ) {
        throw new OwnershipFailure("The admitted Secret is unavailable.");
      }
      data[projection.name] = required(source.data?.[ref.key], "Admitted Secret value");
    }
    return data;
  }

  private async projectRuntimeSecrets(
    revision: AgentRevision,
    namespace: KubernetesNamespaceAddress,
    name: string,
    projections: readonly SecretEnvironmentProjection[],
    model?: {
      credential: NonNullable<ComputeRevisionContext["harnessStartupCredential"]>;
      key: string;
    },
  ): Promise<readonly SecretEnvironmentProjection[]> {
    if (projections.length === 0 && !model) {
      return [];
    }
    const ownership = this.pluginRuntimeOwnership(revision);
    const data = { ...(await this.readRuntimeSecretData(revision, projections)) };
    const existing = await this.getOwned("Secret", name, namespace, ownership);
    let version: string | undefined;
    if (model) {
      // Transport can change independently. Keep the model value pinned across
      // preparation retries and Pod replacement until this revision retires.
      if (existing) {
        const saved = existing.data?.[model.key];
        if (existing.metadata.deletionTimestamp || !saved) {
          throw new DependencyUnavailableError(
            "The revision's staged Harness credential is unavailable.",
          );
        }
        version = required(
          existing.metadata.annotations?.[HARNESS_SOURCE_VERSION_ANNOTATION],
          "Harness Source version",
        );
        data[model.key] = saved;
      } else {
        if ((await this.revisionPods(revision, namespace, "agent")).length > 0) {
          throw new DependencyUnavailableError("The running Harness lost its staged credential.");
        }
        const resolved = await model.credential.resolve(this.operationSignal());
        if (
          !isNonEmptyString(resolved.version) ||
          !resolved.value ||
          Buffer.byteLength(resolved.value) > MAX_RUNTIME_CREDENTIAL_BYTES
        ) {
          throw new DependencyUnavailableError("The Harness startup credential is unavailable.");
        }
        version = resolved.version;
        data[model.key] = Buffer.from(resolved.value).toString("base64");
      }
    }
    try {
      if (existing?.metadata.deletionTimestamp) {
        throw new Error("Runtime Secret readback unavailable.");
      }
      const manifest = this.manifest("v1", "Secret", name, ownership, namespace);
      const body = {
        ...manifest,
        metadata: {
          ...manifest.metadata,
          ...(version && {
            annotations: {
              ...manifest.metadata.annotations,
              [HARNESS_SOURCE_VERSION_ANNOTATION]: version,
            },
          }),
          ...(existing === undefined
            ? {}
            : {
                uid: required(existing.metadata.uid, "Runtime Secret UID"),
                resourceVersion: required(
                  existing.metadata.resourceVersion,
                  "Runtime Secret version",
                ),
              }),
        },
        type: "Opaque",
        data,
      };
      const clients = await this.clients(namespace.plane);
      const secretMatches =
        existing !== undefined &&
        isDeepStrictEqual(existing.data, data) &&
        (!model || existing.metadata.annotations?.[HARNESS_SOURCE_VERSION_ANNOTATION] === version);
      if (!secretMatches) {
        await this.request(
          () =>
            existing === undefined
              ? clients.core.createNamespacedSecret({ namespace: namespace.name, body })
              : clients.core.replaceNamespacedSecret({ namespace: namespace.name, name, body }),
          { mutating: true },
        );
      }
      const observed = secretMatches
        ? existing
        : await this.getOwned("Secret", name, namespace, ownership);
      if (
        observed === undefined ||
        observed.metadata.deletionTimestamp ||
        (model &&
          (!isDeepStrictEqual(observed.data, data) ||
            observed.metadata.annotations?.[HARNESS_SOURCE_VERSION_ANNOTATION] !== version))
      ) {
        throw new Error("Runtime Secret readback unavailable.");
      }
      return projections.map((projection) => ({
        ...projection,
        backendRef: {
          namespaceName: namespace.name,
          name,
          key: projection.name,
          uid: required(observed.metadata.uid, "Runtime Secret UID"),
        },
      }));
    } catch (error) {
      this.operationSignal()?.throwIfAborted();
      // API failures can echo private request bodies; never expose them through status or logs.
      throw privateWriteFailure("Runtime credential delivery is unavailable.", error);
    }
  }

  private harnessTrustName(agentId: string, revisionId: string): string {
    return `harness-trust-${sha256Hex(agentId, 12)}-rev-${sha256Hex(revisionId, 12)}`;
  }

  private async reconcileHarnessTrust(
    revision: AgentRevision,
    endpoint: SandboxHarnessEndpoint | undefined,
    namespace: KubernetesNamespaceAddress,
    harnessNamespaceName: string,
  ): Promise<void> {
    if (endpoint?.tls === undefined) {
      return;
    }
    const network = this.options.network.providerHarness;
    if (network === undefined) {
      throw new ConfigurationFailure(
        "SandboxDriver Harness endpoint requires an exact provider network route.",
      );
    }
    providerHarnessUrl(
      endpoint,
      network,
      this.sandboxDriver?.harnessHome ?? HARNESS_HOME,
      harnessNamespaceName,
    );
    // The endpoint arrives after the configuration snapshot. Keep its public
    // trust separately revision-owned and immutable; drift requires a new revision.
    const ownership = this.pluginRuntimeOwnership(revision);
    await this.reconcile(
      {
        ...this.manifest(
          "v1",
          "ConfigMap",
          this.harnessTrustName(revision.agentId, revision.id),
          ownership,
          namespace,
        ),
        immutable: true,
        data: {
          [HARNESS_TRUST_FILE]: [
            publicCaBundle(endpoint.tls.caBundle),
            this.options.executionCluster?.caBundle,
          ]
            .filter((bundle) => bundle !== undefined)
            .join("\n"),
        },
      },
      ownership,
      namespace,
    );
  }

  private async writeGatewayDeployment(
    revision: AgentRevision,
    context: ComputeRevisionContext | undefined,
    input: Omit<DeploymentInput, "program" | "images" | "loggingLevel"> & {
      configuration: GatewayConfigurationSnapshot;
    },
  ): Promise<void> {
    const { ownership, namespace } = input;
    const snapshot = await this.readManagedGatewaySnapshot(revision, namespace, ownership);
    const traceData = snapshot?.data;
    const traces = this.traceSettings(traceData);
    if (snapshot !== undefined && traces !== undefined) {
      await this.reconcileGatewayTracePolicy(revision, namespace, traces.receiver, snapshot);
    }
    const deployment = this.deployment({
      ...input,
      program: { kind: "gateway" },
      images: this.workloadImages(revision, "gateway"),
      loggingLevel: input.configuration.loggingLevel,
      ...(traces === undefined
        ? {}
        : {
            gatewayTracing: {
              authority: gatewayTraceAuthority(traces.receiver),
              hasPrivateCa: traceData?.[GATEWAY_TRACE_CA_FILE] !== undefined,
            },
          }),
    });
    await this.preparePlatform(revision, namespace, deployment, context);
    await this.withdrawObsoleteGatewayRoutes(revision, ownership, namespace);
    await this.reconcile(deployment, ownership, namespace, {
      authorizePlatform: context?.authorizePlatform,
      gatewayStartupCredentials: context?.gatewayStartupCredentials,
      networkProxyCredential: input.enabledChannels && context?.networkProxyCredential,
    });
  }

  private deployment({
    name,
    ownership,
    namespace,
    images,
    serviceAccountName,
    program,
    node,
    environment,
    loggingLevel,
    configuration,
    embedded = false,
    workloadServicePrincipalId,
    harnessAuth,
    enabledChannels,
    secretEnvironment = [],
    pluginRuntime,
    pluginWarnings = [],
    workspaceSetup,
    repositoryMaterial,
    providerEndpoint,
    runtimeAuditCredentialId,
    gatewayTracing,
    scratch,
  }: DeploymentInput): ManagedKubernetesObject {
    const image = images.runtime;
    const role = program.kind === "gateway" ? "gateway" : "agent";
    if (program.kind === "native-worker" && embedded) {
      throw new ConfigurationFailure(
        "Dedicated OpenClaw runtime requires a dedicated Harness workload.",
      );
    }
    if (providerEndpoint !== undefined && (embedded || role !== "gateway")) {
      throw new ConfigurationFailure(
        "Provider-owned Harness transport requires a dedicated Agent Gateway.",
      );
    }
    if (role !== "gateway" && secretEnvironment.length > 0) {
      throw new ConfigurationFailure("Secret bindings can only be delivered to Agent gateways.");
    }
    if (role === "agent" && harnessAuth === undefined) {
      throw new ConfigurationFailure("Harness authentication preparation is missing.");
    }
    const harness =
      program.kind !== "gateway"
        ? this.harnessLaunch({
            name,
            ownership,
            image,
            serviceAccountName,
            environment,
            loggingLevel,
            auth: harnessAuth!,
            pluginRuntime,
            pluginWarnings,
            workspaceSetup,
            repositoryMaterial,
            program,
            owner: "kubernetes",
            node,
          })
        : undefined;
    const metadata = this.ownershipMetadata(ownership);
    const workloadMetadata =
      workloadServicePrincipalId === undefined
        ? metadata
        : this.ownershipMetadata({ ...ownership, servicePrincipalId: workloadServicePrincipalId });
    const configurationAnnotations =
      role === "gateway" && configuration !== undefined
        ? {
            ...configuration.annotations,
            ...gatewayRevisionAnnotations({
              id: configuration.revisionId,
              revision: configuration.revision,
            }),
          }
        : {};
    const revisionLabels =
      role === "gateway" && configuration !== undefined
        ? {
            "openclaw.dev/revision": configuration.revisionId,
            ...(gatewayTracing === undefined ? {} : { "openclaw.dev/trace-export": "enabled" }),
          }
        : {};
    const deployment = this.manifest("apps/v1", "Deployment", name, ownership, namespace);
    const selector = { "app.kubernetes.io/name": name };
    const projected =
      (role === "agent" || embedded) &&
      this.options.servicePrincipalCredentials.mode === "projectedServiceAccountToken"
        ? this.options.servicePrincipalCredentials
        : undefined;
    const runtime = this.options.runtime;
    const auditRevisionId = configuration?.revisionId;
    const auditTarget =
      runtime !== undefined && role === "gateway" && auditRevisionId !== undefined
        ? this.runtimeAuditTargetInNamespace(namespace)
        : undefined;
    if (auditTarget !== undefined && runtimeAuditCredentialId === undefined) {
      throw new ConfigurationFailure("Gateway runtime audit credential identity is missing.");
    }
    const dedicated = !embedded;
    // The first process to see the signing key must be the packaged launcher.
    // Custom bindings and repository tooling can alter how it is loaded. Compute
    // fixes the model variable itself, even when it shares the staged Secret.
    const recordEmbeddedGatewayOwner =
      embedded &&
      role === "gateway" &&
      runtime !== undefined &&
      configuration !== undefined &&
      Object.keys(environment).length === 0 &&
      !configuration.hasConfiguredSecretBindings &&
      repositoryMaterial === undefined;
    // Browser delegation has its own Secret mount. The inspected launcher must
    // start from the read-only revision snapshot even when Browser chat is enabled.
    const writableConfiguration =
      role === "gateway" &&
      configuration !== undefined &&
      configuration.inspectedWorkspace !== true &&
      // Start callbacks from the immutable revision even with browser delegation.
      // Managed mode also denies native edits after the wrapper applies node updates.
      !this.hasCallbackDriver(enabledChannels?.providers ?? []) &&
      (configuration.gatewayManagedMode === false ||
        (runtime !== undefined &&
          this.options.gatewayRouting !== undefined &&
          configuration.usesWritableNativeAdminConfig));
    const privateHome = runtime !== undefined || dedicated || writableConfiguration;
    const volumes: V1Volume[] = [];
    const volumeMounts: V1VolumeMount[] = [];
    if (
      role === "gateway" &&
      runtime !== undefined &&
      this.options.gatewayRouting !== undefined &&
      configuration?.usesWritableNativeAdminConfig
    ) {
      volumes.push({
        name: "browser-delegation",
        secret: {
          secretName: this.browserDelegationSecretName({
            agentId: required(ownership.agentId, "Gateway Agent ID"),
            id: configuration.revisionId,
          }),
          optional: false,
          items: [{ key: BROWSER_DELEGATION_KEY, path: BROWSER_DELEGATION_KEY }],
        },
      });
      volumeMounts.push({
        name: "browser-delegation",
        mountPath: BROWSER_DELEGATION_DIRECTORY,
        readOnly: true,
      });
    }

    const variables: V1EnvVar[] = [];
    const providerNetwork =
      providerEndpoint === undefined ? undefined : this.options.network.providerHarness;
    if (providerEndpoint !== undefined && providerNetwork === undefined) {
      throw new ConfigurationFailure(
        "SandboxDriver Harness endpoint requires an exact provider network route.",
      );
    }
    const providerUrl =
      providerEndpoint === undefined
        ? undefined
        : providerHarnessUrl(
            providerEndpoint,
            providerNetwork!,
            this.sandboxDriver?.harnessHome ?? HARNESS_HOME,
            configuration?.harnessNamespace?.name,
          );
    const publicGithubRead =
      pluginRuntime?.runtime.kind === "codex" && !embedded
        ? pluginRuntime.runtime.publicGithubRead
        : undefined;
    if (
      role === "gateway" &&
      dedicated &&
      (providerEndpoint?.tlsPeerCertificate !== undefined ||
        this.sandboxDriver?.implementation === "strands-box")
    ) {
      // The bootstrap Gateway can enroll its file node before an execution is
      // admitted. Its mandatory certificate setting refuses every native dial.
      variables.push({
        name: "OPENCLAW_HARNESS_TLS_PEER_CERTIFICATE",
        value: providerEndpoint?.tlsPeerCertificate ?? "pending-execution-admission",
      });
    }
    if (providerEndpoint?.tls !== undefined) {
      if (role !== "gateway" || !dedicated || configuration === undefined) {
        throw new ConfigurationFailure(
          "SandboxDriver TLS trust belongs only to its dedicated Agent Gateway.",
        );
      }
      volumes.push({
        name: HARNESS_TRUST_VOLUME,
        configMap: {
          name: this.harnessTrustName(
            required(ownership.agentId, "Harness trust Agent ID"),
            configuration.revisionId,
          ),
          items: [{ key: HARNESS_TRUST_FILE, path: HARNESS_TRUST_FILE }],
          optional: false,
        },
      });
      volumeMounts.push({
        name: HARNESS_TRUST_VOLUME,
        mountPath: HARNESS_TRUST_DIRECTORY,
        readOnly: true,
      });
      variables.push({
        name: "NODE_EXTRA_CA_CERTS",
        value: `${HARNESS_TRUST_DIRECTORY}/${HARNESS_TRUST_FILE}`,
      });
    }
    const initContainers = privateHome
      ? [
          this.privateStateInitContainer(
            role,
            image,
            embedded,
            writableConfiguration,
            publicGithubRead?.skillPath,
            configuration?.boxSkills,
            configuration?.extensions,
          ),
        ]
      : [];
    if (configuration !== undefined) {
      if (configuration.extensions.length) {
        const keys = new Set(configuration.extensions.map(({ sha256 }) => "extension-" + sha256));
        volumes.push({
          name: EXTENSION_INPUT,
          configMap: {
            name: configuration.name,
            items: Array.from(keys, (key) => ({ key, path: key })),
            optional: false,
          },
        });
        volumeMounts.push({
          name: "runtime-state",
          mountPath: EXTENSION_ROOT,
          subPath: "extensions",
          readOnly: true,
        });
      }
      volumes.push({
        name: CONFIGURATION_VOLUME,
        configMap: {
          name: configuration.name,
          items: [
            { key: CONFIGURATION_DOCUMENT, path: CONFIGURATION_DOCUMENT },
            ...(configuration.hasSystemPrompt
              ? [{ key: SYSTEM_PROMPT_FILE, path: SYSTEM_PROMPT_FILE }]
              : []),
            ...(gatewayTracing?.hasPrivateCa
              ? [{ key: GATEWAY_TRACE_CA_FILE, path: GATEWAY_TRACE_CA_FILE }]
              : []),
            ...(this.options.executionCluster?.caBundle === undefined
              ? []
              : [{ key: "execution-ca.pem", path: "execution-ca.pem" }]),
          ],
          optional: false,
        },
      });
      volumeMounts.push({
        name: CONFIGURATION_VOLUME,
        mountPath: writableConfiguration
          ? MANAGED_CONFIGURATION_DIRECTORY
          : CONFIGURATION_DIRECTORY,
        readOnly: true,
      });
      variables.push({
        name: "OPENCLAW_CONFIG_PATH",
        value: writableConfiguration
          ? WRITABLE_CONFIGURATION_PATH
          : `${CONFIGURATION_DIRECTORY}/${CONFIGURATION_DOCUMENT}`,
      });
      if (gatewayTracing?.hasPrivateCa) {
        const directory = writableConfiguration
          ? MANAGED_CONFIGURATION_DIRECTORY
          : CONFIGURATION_DIRECTORY;
        variables.push({
          name: "OTEL_EXPORTER_OTLP_TRACES_CERTIFICATE",
          value: `${directory}/${GATEWAY_TRACE_CA_FILE}`,
        });
      }
      // A native worker profile is a placement control that must hold before the
      // Gateway serves, so it stays in the pod spec, as does the node of a Gateway
      // whose runtime status the controller cannot read. Otherwise a Codex Gateway
      // reads its node from the optional binding volume and applies it while running.
      if (
        configuration.workspaceNodeId !== undefined &&
        configuration.workspaceNodeBinding === undefined
      ) {
        variables.push({
          name: "OPENCLAW_WORKSPACE_NODE_ID",
          value: configuration.workspaceNodeId,
        });
      }
      if (configuration.workspaceNodeBinding !== undefined) {
        volumes.push({
          name: WORKSPACE_NODE_BINDING_VOLUME,
          configMap: {
            name: configuration.workspaceNodeBinding,
            items: [{ key: WORKSPACE_NODE_BINDING_FILE, path: WORKSPACE_NODE_BINDING_FILE }],
            optional: true,
          },
        });
        volumeMounts.push({
          name: WORKSPACE_NODE_BINDING_VOLUME,
          mountPath: WORKSPACE_NODE_BINDING_DIRECTORY,
          readOnly: true,
        });
        variables.push({
          name: "OPENCLAW_WORKSPACE_NODE_PATH",
          value: WORKSPACE_NODE_BINDING_PATH,
        });
      }
      if (configuration.nativeWorkerProfile !== undefined) {
        variables.push({
          name: "OPENCLAW_NATIVE_WORKER_PROFILE",
          value: configuration.nativeWorkerProfile,
        });
      }
    }
    if (role === "gateway" && dedicated && pluginRuntime?.deployment) {
      const packages = managedRuntimePackages(pluginRuntime.deployment, "gateway");
      if (packages.length > 0) {
        variables.push({ name: MANAGED_PLUGIN_ENVIRONMENT, value: JSON.stringify(packages) });
      }
    }
    const needsPluginRuntime =
      pluginRuntime !== undefined &&
      ((pluginRuntime.runtime.kind === "openclaw" && role === "gateway") ||
        (pluginRuntime.runtime.kind === "codex" &&
          role === "gateway" &&
          embedded &&
          (Object.keys(pluginRuntime.runtime.selections).length > 0 ||
            pluginRuntime.runtime.repositoryBrokerNetworkPolicy !== undefined)) ||
        (pluginRuntime.runtime.kind === "codex" && role === "agent" && runtime !== undefined) ||
        (pluginRuntime.runtime.kind === "codex" && role === "gateway" && !embedded));
    const hasEnabledPlugins =
      pluginRuntime !== undefined &&
      Object.values(pluginRuntime.runtime.selections).some((selection) => selection.enabled);
    const providerPreparesCodexPlugins =
      dedicated &&
      pluginRuntime?.runtime.kind === "codex" &&
      // Strands projects the transport verifier into its contained Codex launcher.
      // Both verifier-based providers install the selected plugins over stdio
      // before serving. Their initial Gateway can issue the node setup immediately.
      (this.sandboxDriver?.implementation === "strands-box" ||
        (role === "agent"
          ? harnessAuth?.environment.some(({ name }) => name === APP_TOKEN_SHA) === true
          : this.sandboxDriver?.implementation === "openshell"));
    if (providerPreparesCodexPlugins && role === "gateway") {
      variables.push({ name: "OPENCLAW_CODEX_PLUGINS_PREPARED", value: "true" });
    }
    const needsPluginStatus =
      needsPluginRuntime && hasEnabledPlugins && !providerPreparesCodexPlugins;
    const statusRevisionId = configuration?.revisionId ?? ownership.revisionId;
    const needsRuntimeStatus =
      runtime !== undefined &&
      (role === "agent" || role === "gateway") &&
      statusRevisionId !== undefined;
    const needsPrivateStatus = needsPluginStatus || needsRuntimeStatus;
    if (needsPluginRuntime) {
      volumes.push({
        name: PLUGIN_RUNTIME_VOLUME,
        configMap: {
          name: pluginRuntime.name,
          items: [
            { key: PLUGIN_RUNTIME_MANIFEST, path: PLUGIN_RUNTIME_MANIFEST },
            ...(publicGithubRead === undefined
              ? []
              : [{ key: PUBLIC_GITHUB_READ_SKILL, path: PUBLIC_GITHUB_READ_SKILL }]),
            ...(pluginRuntime.runtime.kind === "codex" && role === "agent"
              ? [{ key: PLUGIN_RUNTIME_CODEX_CONFIG, path: PLUGIN_RUNTIME_CODEX_CONFIG }]
              : []),
          ],
          optional: false,
        },
      });
      volumeMounts.push({
        name: PLUGIN_RUNTIME_VOLUME,
        mountPath: PLUGIN_RUNTIME_DIRECTORY,
        readOnly: true,
      });
      if (publicGithubRead !== undefined) {
        // The Gateway discovers its managed skill; the Harness needs the same
        // read-only file for native Codex. Neither uses the durable workspace.
        volumeMounts.push({
          name: PLUGIN_RUNTIME_VOLUME,
          mountPath: publicGithubRead.skillPath,
          subPath: PUBLIC_GITHUB_READ_SKILL,
          readOnly: true,
        });
      }
      if (role !== "agent") {
        variables.push({
          name: PLUGIN_RUNTIME_MANIFEST_ENVIRONMENT,
          value: `${PLUGIN_RUNTIME_DIRECTORY}/${PLUGIN_RUNTIME_MANIFEST}`,
        });
      }
    }
    if (needsPrivateStatus) {
      variables.push(
        {
          name: "OPENCLAW_AGENT_REVISION_ID",
          value: required(statusRevisionId, "Runtime status revision ID"),
        },
        {
          name: "OPENCLAW_RUNTIME_STATUS_CONTAINER",
          value: role,
        },
        {
          name: "OPENCLAW_RUNTIME_STATUS_PORT",
          value: String(PLUGIN_RUNTIME_STATUS_PORT),
        },
        {
          name: "OPENCLAW_POD_UID",
          valueFrom: { fieldRef: { fieldPath: "metadata.uid" } },
        },
      );
    }
    if (needsPluginStatus && role !== "agent") {
      variables.push(
        {
          name: "OPENCLAW_PLUGIN_STATUS_CONTAINER",
          value: role,
        },
        {
          name: "OPENCLAW_PLUGIN_STATUS_PORT",
          value: String(PLUGIN_RUNTIME_STATUS_PORT),
        },
      );
      if (pluginWarnings.length > 0) {
        variables.push({
          name: "OPENCLAW_PLUGIN_FAILURES_JSON",
          value: JSON.stringify(pluginWarnings),
        });
      }
    }
    const delivery = pluginRuntime?.delivery?.[role]?.pod(image);
    if (delivery) {
      volumes.push(...delivery.volumes);
      volumeMounts.push(...delivery.volumeMounts);
      for (const container of delivery.initContainers) {
        initContainers.push({ ...container });
      }
    }
    if (repositoryMaterial !== undefined) {
      if ((role === "gateway" && !embedded) || runtime === undefined) {
        throw new ConfigurationFailure(
          "Repository credential material requires the Agent's Harness workload.",
        );
      }
      const delivery = repositoryMaterialDeployment(repositoryMaterial, image);
      volumes.push(...delivery.volumes);
      volumeMounts.push(...delivery.volumeMounts);
      initContainers.push(...delivery.initContainers);
      if (embedded) {
        variables.push({
          name: "PATH",
          value: `${REPOSITORY_CLIENT_BIN}:/app/node_modules/.bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
        });
      }
    }
    if (projected !== undefined) {
      volumes.push({
        name: "openclaw-service-principal",
        projected: {
          sources: [
            {
              serviceAccountToken: {
                audience: projected.audience,
                expirationSeconds: projected.expirationSeconds,
                path: "token",
              },
            },
          ],
        },
      });
      volumeMounts.push({
        name: "openclaw-service-principal",
        mountPath: TOKEN_PATH,
        readOnly: true,
      });
    }
    if (embedded) {
      variables.push(...Object.entries(environment).map(([name, value]) => ({ name, value })));
    }
    if (secretEnvironment.length > 0) {
      variables.push(
        ...secretEnvironment.map(({ name, backendRef }) => ({
          name,
          valueFrom: {
            secretKeyRef: { name: backendRef.name, key: backendRef.key, optional: false },
          },
        })),
      );
    }
    if (privateHome) {
      volumes.push(
        { name: "runtime-state", emptyDir: { sizeLimit: RUNTIME_STATE_VOLUME_SIZE } },
        { name: "runtime-temporary", emptyDir: { sizeLimit: "64Mi" } },
      );
      volumeMounts.push(
        { name: "runtime-state", mountPath: "/home/node", subPath: "home" },
        { name: "runtime-temporary", mountPath: "/tmp", subPath: "tmp" },
      );
    }
    if (dedicated && role === "agent") {
      const agentId = required(ownership.agentId, "Harness workspace Agent ID");
      volumes.push({
        name: HARNESS_WORKSPACE_VOLUME,
        persistentVolumeClaim: { claimName: this.harnessWorkspaceClaimName(agentId) },
      });
      volumeMounts.push(...this.harnessWorkspaceVolumeMounts(harness!.retainedDirectories));
      if (scratch !== undefined) {
        volumes.push({
          name: "openclaw-scratch",
          persistentVolumeClaim: { claimName: scratch.claimName },
        });
        volumeMounts.push({
          name: "openclaw-scratch",
          mountPath: "/sandbox/scratch",
          subPath: "scratch",
          readOnly: false,
        });
      }
      const initialization = initContainers[0]!;
      (initialization.volumeMounts as V1VolumeMount[]).push({
        name: HARNESS_WORKSPACE_VOLUME,
        mountPath: "/harness-workspace-state",
      });
      const retainedPaths = harness!.retainedDirectories.map(
        ({ name }) => `/harness-workspace-state/${name}`,
      );
      // Do not move or recreate retained directories that belong to another UID in admission mode.
      const preparation =
        this.options.podIdentity === "admission"
          ? `for (const path of ${JSON.stringify(retainedPaths)}) preparePrivateDirectory(path);`
          : harnessWorkspacePreparationScript(retainedPaths);
      (initialization.args as string[])[0] += `\n${preparation}`;
    }
    if (dedicated && role === "gateway") {
      // This is the logical workspace key; file access goes through the paired node.
      variables.push({ name: "OPENCLAW_WORKSPACE_DIR", value: "/home/node/workspace" });
    }
    if (role === "gateway" && runtime !== undefined) {
      const agentId = required(ownership.agentId, "Gateway private state Agent ID");
      volumes.push({
        name: GATEWAY_PRIVATE_STATE_VOLUME,
        persistentVolumeClaim: { claimName: this.gatewayPrivateStateClaimName(agentId) },
      });
      volumeMounts.push(...this.gatewayPrivateStateVolumeMounts(embedded), {
        name: "runtime-state",
        mountPath: "/home/node/.openclaw/agents/main/agent/codex-home",
        subPath: "home/gateway-codex-home",
      });
    }
    if (runtime !== undefined) {
      const agentId = required(ownership.agentId, "Runtime Agent ID");
      const suffix = sha256Hex(agentId, 12);
      const secret = (variable: string, prefix: string, key: string): V1EnvVar => ({
        name: variable,
        valueFrom: {
          secretKeyRef: {
            name:
              role === "agent"
                ? this.harnessSecretsName(
                    agentId,
                    required(ownership.revisionId, "Harness revision ID"),
                  )
                : key === GATEWAY_PASSWORD_KEY
                  ? `gateway-password-${suffix}`
                  : `${prefix}-${suffix}`,
            key,
          },
        },
      });
      if (
        role === "gateway" &&
        !embedded &&
        configuration?.nativeWorkerProfile === undefined &&
        !harnessAuth?.environment.some(({ name }) => name === APP_TOKEN_SHA)
      ) {
        variables.push(
          secret("APP_SERVER_TOKEN", runtime.transportSecretPrefix, AGENT_TRANSPORT_TOKEN_KEY),
        );
      }
      if (auditTarget !== undefined && auditRevisionId !== undefined) {
        const auditNames = gatewayRuntimeAuditNames(agentId, auditRevisionId);
        volumes.push({
          name: RUNTIME_AUDIT_VOLUME,
          secret: {
            secretName: auditNames.secret,
            optional: false,
            defaultMode: 0o440,
            items: [{ key: RUNTIME_AUDIT_TOKEN_KEY, path: RUNTIME_AUDIT_TOKEN_KEY }],
          },
        });
        volumeMounts.push({
          name: RUNTIME_AUDIT_VOLUME,
          mountPath: RUNTIME_AUDIT_DIRECTORY,
          readOnly: true,
        });
        volumes.push({
          name: RUNTIME_AUDIT_CA_VOLUME,
          configMap: {
            name: auditNames.config,
            items: [
              { key: RUNTIME_AUDIT_CA_FILE, path: RUNTIME_AUDIT_CA_FILE },
              { key: "destination.json", path: "destination.json" },
            ],
            optional: false,
          },
        });
        volumeMounts.push({
          name: RUNTIME_AUDIT_CA_VOLUME,
          mountPath: RUNTIME_AUDIT_CA_DIRECTORY,
          readOnly: true,
        });
      }
      if (role === "gateway") {
        // An admission-assigned UID may have no passwd entry. Use the mounted home.
        if (embedded || this.options.podIdentity === "admission") {
          variables.push({ name: "HOME", value: "/home/node" });
        }
        if (!embedded && configuration?.nativeWorkerProfile === undefined) {
          // TODO(workload-transport-mtls): Replace per-Agent capability-token ws:// with mTLS.
          variables.push({
            name: "APP_SERVER_URL",
            value:
              providerUrl !== undefined
                ? providerUrl.toString()
                : this.options.executionCluster === undefined
                  ? `ws://agent-${suffix}.${required(configuration?.harnessNamespace?.name, "Harness namespace")}.svc:${AGENT_TRANSPORT_PORT}`
                  : `wss://${this.options.executionCluster.harnessRouting.hostname}${this.harnessRoutePath(ownership)}`,
          });
          if (providerEndpoint?.codexPermissionProfile !== undefined) {
            variables.push({
              name: "OPENCLAW_CODEX_PROVIDER_PERMISSION_PROFILE",
              value: providerEndpoint.codexPermissionProfile,
            });
          }
          if (providerEndpoint?.workspaceRoot !== undefined) {
            variables.push({
              name: "OPENCLAW_REMOTE_WORKSPACE_ROOT",
              value: providerEndpoint.workspaceRoot,
            });
          }
        }
        if (dedicated) {
          // The worker bytecode cache can outgrow the Gateway's 64 MiB temporary volume.
          variables.push({ name: "NODE_DISABLE_COMPILE_CACHE", value: "1" });
        }
        if (configuration?.usesGatewayPasswordEnv === true) {
          variables.push(
            secret(OPENCLAW_GATEWAY_PASSWORD, runtime.transportSecretPrefix, GATEWAY_PASSWORD_KEY),
          );
        }
        variables.push(
          { name: "OPENCLAW_STATE_DIR", value: "/home/node/.openclaw" },
          { name: "OPENCLAW_GATEWAY_REQUIRE_NAMESPACE_PROOF", value: "1" },
          { name: "OPENCLAW_GATEWAY_PORT", value: String(this.options.network.gatewayPort) },
        );
        if (enabledChannels !== undefined) {
          if (!enabledChannels.proxyUrl || !enabledChannels.binding) {
            throw new ConfigurationFailure(
              "The exact Gateway channel egress binding is not installed.",
            );
          }
          variables.push({ name: "HTTPS_PROXY", value: enabledChannels.proxyUrl });
        }
      }
    }
    if (embedded) {
      if (harnessAuth === undefined) {
        throw new ConfigurationFailure("Harness authentication preparation is missing.");
      }
      variables.push(...harnessAuth.environment);
    }
    if (embedded) {
      variables.push(...repositoryBrokerCaVariables(variables, repositoryMaterial));
    }
    if (workspaceSetup !== undefined && (embedded || role === "agent")) {
      const workspace = embedded
        ? required(configuration?.workspace, "Initial workspace directory")
        : "/home/node/workspace";
      volumes.push({
        name: "workspace-setup",
        secret: {
          secretName: this.workspaceSetupSecretName(workspaceSetup.agentId),
          defaultMode: 0o440,
        },
      });
      initContainers.push({
        name: "initialize-workspace",
        image: images.workspaceSetup,
        imagePullPolicy: "IfNotPresent",
        // Native setup loads the Gateway CLI and needs its configured resource budget.
        resources: this.options.resources.gateway,
        command: [...SETUP_WRAPPER_COMMAND],
        args: [WORKSPACE_SETUP_RUNTIME],
        env: [
          { name: "HOME", value: "/home/node" },
          { name: "OPENCLAW_STATE_DIR", value: "/home/node/.openclaw" },
          { name: "OPENCLAW_GATEWAY_REQUIRE_NAMESPACE_PROOF", value: "1" },
          {
            name: "OPENCLAW_WORKSPACE_SETUP_PATH",
            value: WORKSPACE_SETUP_DIRECTORY + "/setup.json",
          },
          { name: "OPENCLAW_WORKSPACE_DIR", value: workspace },
          { name: "OPENCLAW_EXECUTABLE", value: "/app/openclaw.mjs" },
          ...variables.filter(({ name }) => name === "OPENCLAW_CONFIG_PATH"),
        ],
        volumeMounts: [
          ...volumeMounts.filter(({ name }) =>
            [
              "runtime-state",
              "runtime-temporary",
              GATEWAY_PRIVATE_STATE_VOLUME,
              HARNESS_WORKSPACE_VOLUME,
              CONFIGURATION_VOLUME,
            ].includes(name),
          ),
          { name: "workspace-setup", mountPath: WORKSPACE_SETUP_DIRECTORY, readOnly: true },
        ],
        securityContext: {
          allowPrivilegeEscalation: false,
          readOnlyRootFilesystem: true,
          capabilities: { drop: ["ALL"] },
        },
      });
    }
    if (recordEmbeddedGatewayOwner) {
      const publicKey = { name: "gateway-owner-key", mountPath: "/run/oce-gateway-owner-key" };
      const startup = { name: "gateway-owner-start", mountPath: "/run/oce-gateway-owner-start" };
      for (const { name } of [publicKey, startup]) {
        volumes.push({ name, emptyDir: { medium: "Memory", sizeLimit: "64Ki" } });
      }
      // Only this init can change the public key. It has no mount of Agent-controlled state.
      initContainers.push({
        name: "prepare-embedded-gateway-owner",
        image,
        imagePullPolicy: "IfNotPresent",
        command: [...SETUP_WRAPPER_COMMAND],
        args: [INITIALIZE_EMBEDDED_GATEWAY_OWNER],
        volumeMounts: [publicKey, startup],
        securityContext: {
          allowPrivilegeEscalation: false,
          readOnlyRootFilesystem: true,
          capabilities: { drop: ["ALL"] },
        },
      });
      volumeMounts.push({ ...publicKey, readOnly: true }, startup);
      variables.push({ name: "OPENCLAW_EMBEDDED_GATEWAY_OWNER", value: "1" });
    }
    if (dedicated && this.options.executionCluster !== undefined) {
      if (role === "gateway") {
        variables.push({
          name: "OPENCLAW_PEER_PLUGIN_STATUS_URL",
          value: `https://${this.options.executionCluster.harnessRouting.hostname}${this.harnessRoutePath(ownership)}/plugin-status`,
        });
        if (
          this.options.executionCluster.caBundle !== undefined &&
          providerEndpoint?.tls === undefined
        ) {
          variables.push({
            name: "NODE_EXTRA_CA_CERTS",
            value: `${writableConfiguration ? MANAGED_CONFIGURATION_DIRECTORY : CONFIGURATION_DIRECTORY}/execution-ca.pem`,
          });
        }
      }
    }
    if (role === "gateway" && enabledChannels !== undefined) {
      // A provider client that ignores HTTPS_PROXY, such as the Teams SDK, honors only Node's
      // process-wide proxy, and OPENCLAW_PROXY_ACTIVE sends OpenClaw's guarded fetch the same
      // way. Envoy then admits only declared CONNECT targets, including redirects, and checks
      // their final address unless the Agent selects an upstream proxy, which owns that check.
      // The Compute-assigned Harness and peer status routes bypass it: NO_PROXY only selects a
      // direct connection, and default-deny NetworkPolicy still admits just those routes.
      // HTTP_PROXY must stay unset: with it, OpenClaw installs its managed proxy and resets
      // NO_PROXY to loopback, which cuts the Gateway off from its Harness.
      const peers = variables.flatMap(({ name, value }) =>
        (name === "APP_SERVER_URL" || name === "OPENCLAW_PEER_PLUGIN_STATUS_URL") &&
        value !== undefined
          ? [new URL(value).hostname]
          : [],
      );
      if (gatewayTracing !== undefined) {
        // The Collector identifies the Gateway Pod from the direct OTLP connection.
        peers.push(gatewayTracing.authority);
      }
      const bypass = [...new Set(["localhost", "127.0.0.1", "::1", ...peers])].join(",");
      variables.push(
        { name: "NODE_USE_ENV_PROXY", value: "1" },
        { name: "NO_PROXY", value: bypass },
        { name: "OPENCLAW_PROXY_ACTIVE", value: "1" },
      );
      if (gatewayTracing !== undefined) {
        variables.push({ name: "no_proxy", value: bypass });
      }
    }
    if (harness !== undefined) {
      variables.push(...harness.environment);
    }
    this.requireDistinctEnvironment(variables);
    const port =
      role === "agent" && runtime !== undefined
        ? AGENT_TRANSPORT_PORT
        : this.options.network.gatewayPort;
    const selectedNodes =
      dedicated && role === "gateway" ? runtime?.gatewayNodeSelector : runtime?.nodeSelector;
    if (
      dedicated &&
      role === "gateway" &&
      runtime !== undefined &&
      (selectedNodes === undefined || Object.keys(selectedNodes).length === 0)
    ) {
      throw new ConfigurationFailure(DEDICATED_GATEWAY_NODE_SELECTOR_REQUIRED);
    }
    const runtimeNodeSelector = selectedNodes === undefined ? {} : { nodeSelector: selectedNodes };
    const codexSeccompProfile =
      program.kind === "codex-app-server" && runtime?.codexSeccompProfile !== undefined
        ? {
            seccompProfile: {
              type: "Localhost",
              localhostProfile: runtime.codexSeccompProfile,
            },
          }
        : {};
    let processCommand = {};
    if (runtime !== undefined) {
      let command = harness?.command;
      if (command === undefined) {
        if (typeof configuration?.gatewayManagedMode !== "boolean") {
          throw new ConfigurationFailure(
            "Gateway runtime requires the Agent revision's managed mode.",
          );
        }
        command = [
          ...RUNTIME_WRAPPER_COMMAND,
          ...nodeProgramArguments(
            (recordEmbeddedGatewayOwner ? EMBEDDED_GATEWAY_OWNER_STARTUP : "") +
              (workspaceSetup === undefined || !embedded
                ? ""
                : workspaceSetupVerifier(
                    workspaceSetup,
                    required(configuration.workspace, "Initial workspace directory"),
                  )) +
              (embedded
                ? gatewayRuntimeEntrypoint(
                    configuration.gatewayManagedMode,
                    "embedded",
                    [],
                    configuration.hasSystemPrompt,
                  )
                : gatewayLaunch(
                    configuration.gatewayManagedMode,
                    configuration.inspectedWorkspace ? configuration.revisionId : undefined,
                    configuration.nativeWorkerProfile !== undefined,
                    configuration.extensions.map(({ id }) => id),
                    configuration.hasSystemPrompt,
                  )),
          ),
        ];
      }
      processCommand = {
        command: [...RUNTIME_WRAPPER_COMMAND],
        args: command.slice(RUNTIME_WRAPPER_COMMAND.length),
      };
    }
    const workload: ManagedKubernetesObject = {
      ...deployment,
      metadata: {
        ...deployment.metadata,
        annotations: {
          ...metadata.annotations,
          ...configurationAnnotations,
          ...(repositoryMaterial === undefined
            ? {}
            : { [REPOSITORY_MATERIAL_GENERATION]: repositoryMaterial.generation }),
        },
      },
      spec: {
        replicas: 1,
        // Node enrollment updates the initial Harness after its Gateway starts.
        // Keep one strategy: Kubernetes rejects Recreate while default RollingUpdate fields remain.
        ...(role === "gateway" || (runtime !== undefined && this.nodeEnrollment !== undefined)
          ? { strategy: { type: "Recreate" } }
          : {}),
        selector: { matchLabels: selector },
        template: {
          metadata: {
            ...workloadMetadata,
            annotations: {
              ...workloadMetadata.annotations,
              ...configurationAnnotations,
              ...(auditTarget !== undefined && runtimeAuditCredentialId !== undefined
                ? { [RUNTIME_AUDIT_CREDENTIAL_ANNOTATION]: runtimeAuditCredentialId }
                : {}),
              ...(repositoryMaterial === undefined
                ? {}
                : { [REPOSITORY_MATERIAL_GENERATION]: repositoryMaterial.generation }),
            },
            labels: {
              ...workloadMetadata.labels,
              ...revisionLabels,
              ...selector,
              "openclaw.dev/workload-role": role,
              ...(role === "gateway" && enabledChannels?.binding
                ? { [CHANNEL_EGRESS_BINDING_LABEL]: enabledChannels.binding.id }
                : {}),
              [NETWORK_PROFILE_LABEL]: ORDINARY_NETWORK_PROFILE,
            },
          },
          spec: {
            serviceAccountName,
            automountServiceAccountToken: false,
            ...(role === "gateway"
              ? { terminationGracePeriodSeconds: GATEWAY_STOP_TIMEOUT_MS / 1000 }
              : {}),
            ...runtimeNodeSelector,
            ...(providerUrl === undefined || providerNetwork?.mode === "namespace"
              ? {}
              : {
                  hostAliases: [
                    {
                      ip: providerNetwork!.address,
                      hostnames: [providerUrl.hostname],
                    },
                  ],
                }),
            ...(volumes.length === 0 ? {} : { volumes }),
            ...(initContainers.length === 0 ? {} : { initContainers }),
            securityContext: {
              runAsNonRoot: true,
              ...(this.options.podIdentity === "admission"
                ? {}
                : { runAsUser: 1000, runAsGroup: 1000 }),
              // OnRootMismatch skips the recursive ownership walk of 10-40Gi claims on
              // every start once the volume root already carries fsGroup ownership.
              ...(privateHome
                ? {
                    fsGroupChangePolicy: "OnRootMismatch",
                    ...(this.options.podIdentity === "admission" ? {} : { fsGroup: 1000 }),
                  }
                : {}),
              seccompProfile: { type: "RuntimeDefault" },
            },
            containers: [
              {
                name: role,
                image,
                imagePullPolicy: "IfNotPresent",
                ...(variables.length === 0 ? {} : { env: variables }),
                ports: [
                  { containerPort: port, name: role === "agent" && runtime ? "websocket" : "http" },
                  ...(role === "gateway" &&
                  dedicated &&
                  sandboxHostname(this.options.gatewayRouting) !== undefined
                    ? [{ containerPort: this.options.network.gatewayPort + 1, name: "sandbox" }]
                    : []),
                  ...(needsPrivateStatus
                    ? [{ containerPort: PLUGIN_RUNTIME_STATUS_PORT, name: "plugin-status" }]
                    : []),
                ],
                readinessProbe: {
                  ...(runtime !== undefined
                    ? {
                        httpGet: { path: RUNTIME_READINESS_PATH, port: "plugin-status" },
                      }
                    : { httpGet: { path: "/readyz", port } }),
                  periodSeconds: 2,
                  ...(configuration?.extensions.length || configuration?.hasSystemPrompt
                    ? { timeoutSeconds: 5 }
                    : program.kind === "native-worker"
                      ? { timeoutSeconds: 3 }
                      : {}),
                },
                resources:
                  role === "gateway"
                    ? this.options.resources.gateway
                    : this.options.resources.agent,
                securityContext: {
                  allowPrivilegeEscalation: false,
                  readOnlyRootFilesystem: true,
                  capabilities: { drop: ["ALL"] },
                  ...codexSeccompProfile,
                },
                ...(volumeMounts.length === 0 ? {} : { volumeMounts }),
                ...processCommand,
              },
            ],
          },
        },
      },
    };
    if (node !== undefined && program.kind !== "gateway") {
      this.addHarnessNode(workload, node);
    }
    return workload;
  }

  private gatewayServicePorts(previewRevision?: AgentRevision) {
    const port = this.options.network.gatewayPort;
    const ports = [{ name: "http", port, targetPort: port }];
    if (
      previewRevision?.harness.mode === "dedicated" &&
      sandboxHostname(this.options.gatewayRouting) !== undefined
    ) {
      ports.push({ name: "sandbox", port: port + 1, targetPort: port + 1 });
    }
    return ports;
  }

  private requireGatewayServicePorts(
    service: ManagedKubernetesObject<"Service">,
    revision: AgentRevision,
  ): void {
    if (!this.gatewayServicePortsMatch(service, revision)) {
      throw new OwnershipFailure("Gateway Service ports do not match the selected routing.");
    }
  }

  private gatewayServicePortsMatch(
    service: ManagedKubernetesObject<"Service">,
    revision?: AgentRevision,
  ): boolean {
    // Server-side apply retains list entries owned by another manager. Check the
    // actual forwarding targets before publishing or acknowledging withdrawal.
    const expected = this.gatewayServicePorts(revision);
    const observed = Array.isArray(service.spec?.ports) ? service.spec.ports.map(asRecord) : [];
    return (
      observed.length === expected.length &&
      expected.every(({ name, port, targetPort }) =>
        observed.some(
          (entry) =>
            entry?.name === name &&
            entry.port === port &&
            entry.targetPort === targetPort &&
            (entry.protocol ?? "TCP") === "TCP",
        ),
      )
    );
  }

  private service(
    name: string,
    ownership: Ownership,
    namespace: KubernetesNamespaceAddress,
    selector: Record<string, string>,
    previewRevision?: AgentRevision,
  ): ManagedKubernetesObject {
    const runtimeAgentService =
      ownership.servicePrincipalId !== undefined && this.options.runtime !== undefined;
    return {
      ...this.manifest("v1", "Service", name, ownership, namespace),
      spec: {
        type: "ClusterIP",
        selector,
        ports: runtimeAgentService
          ? [
              { name: "websocket", port: AGENT_TRANSPORT_PORT, targetPort: AGENT_TRANSPORT_PORT },
              {
                name: "plugin-status",
                port: PLUGIN_RUNTIME_STATUS_PORT,
                targetPort: PLUGIN_RUNTIME_STATUS_PORT,
              },
            ]
          : this.gatewayServicePorts(previewRevision),
      },
    };
  }

  private async reconcile(
    desired: ManagedKubernetesObject,
    ownership: Ownership,
    namespace: KubernetesNamespaceAddress,
    precondition?: ReconcilePrecondition,
    // An existing immutable ConfigMap may instead hold exactly one of these complete
    // data sets: what an earlier controller rendered for the same object.
    earlierConfigMapData: readonly Readonly<Record<string, string>>[] = [],
  ): Promise<void> {
    const clients = await this.clients(namespace.plane);
    const existing =
      precondition?.gatewayService === undefined
        ? await this.getOwned(desired.kind, desired.metadata.name, namespace, ownership)
        : (precondition.gatewayService ?? undefined);
    const gateway =
      (desired.kind === "Deployment" || desired.kind === "Service") &&
      ownership.agentId !== undefined &&
      desired.metadata.name === this.gatewayRouteName(ownership.agentId);
    if (gateway && existing) {
      // Older Gateway Services have only Agent ownership. A partial revision
      // annotation or an equal revision number with a different ID is invalid.
      const annotations = existing.metadata.annotations;
      const legacyService =
        desired.kind === "Service" &&
        annotations?.[AGENT_REVISION_ANNOTATION] === undefined &&
        annotations?.[AGENT_REVISION_ID_ANNOTATION] === undefined;
      if (
        existing.metadata.deletionTimestamp ||
        (!legacyService &&
          !mayReplaceGatewayRevision(gatewayRevision(existing), gatewayRevision(desired)))
      ) {
        throw new OwnershipFailure(
          `Refusing to replace a newer or conflicting Gateway ${desired.kind}.`,
        );
      }
    }
    if (
      (precondition?.gatewayService !== undefined && (!gateway || desired.kind !== "Service")) ||
      (precondition?.validateConfigMapData !== undefined && desired.kind !== "ConfigMap") ||
      (precondition?.serviceSelector !== undefined && desired.kind !== "Service") ||
      ((precondition?.gatewayStartupCredentials !== undefined ||
        precondition?.networkProxyCredential !== undefined) &&
        desired.kind !== "Deployment")
    ) {
      throw new ConfigurationFailure(
        `Unsupported Kubernetes reconcile precondition for ${desired.kind}.`,
      );
    }
    if (existing === undefined && precondition?.serviceSelector !== undefined) {
      return;
    }
    if (existing !== undefined) {
      if (precondition?.serviceSelector !== undefined) {
        const selector = asRecord(existing.spec?.selector);
        if (
          Object.entries(precondition.serviceSelector).some(
            ([name, value]) => selector?.[name] !== value,
          )
        ) {
          return;
        }
      }
      if (desired.kind === "ConfigMap") {
        const annotations = desired.metadata.annotations ?? {};
        const existingData = existing.data ?? {};
        if (
          existing.immutable !== true ||
          (desired.metadata.ownerReferences !== undefined &&
            !isDeepStrictEqual(
              existing.metadata.ownerReferences,
              desired.metadata.ownerReferences,
              // The Kubernetes client deserializes wire references into V1OwnerReference instances.
              { skipPrototype: true },
            )) ||
          Object.entries(annotations).some(
            ([name, value]) => existing.metadata.annotations?.[name] !== value,
          ) ||
          !isDeepStrictEqual(existing.binaryData ?? {}, desired.binaryData ?? {})
        ) {
          throw new OwnershipFailure(
            `Refusing invalid immutable Kubernetes ConfigMap ${desired.metadata.name}.`,
          );
        }
        if (
          ![desired.data ?? {}, ...earlierConfigMapData].some(
            (data) =>
              Object.keys(existingData).length === Object.keys(data).length &&
              Object.entries(data).every(([name, value]) => existingData[name] === value),
          )
        ) {
          // Every immutable ConfigMap is named for one revision. Its data renders from that
          // revision and from inputs outside it (Installation settings, provider endpoints).
          throw new RevisionSnapshotConflict(
            `Refusing invalid immutable Kubernetes ConfigMap ${desired.metadata.name}: its data differs from this revision's current rendering.`,
          );
        }
        return;
      }
      if (desired.kind === "PersistentVolumeClaim") {
        this.verifyPersistentVolumeClaim(existing, desired);
        return;
      }
    }
    // A valid earlier immutable rendering can fit even if today's rendering does not.
    precondition?.validateConfigMapData?.(desired.data ?? {});
    const request = {
      name: desired.metadata.name,
      body: desired,
      fieldManager: FIELD_MANAGER,
      force: false,
    };
    await this.request(
      async () => {
        if (desired.kind === "Deployment") {
          await this.authorizeDeploymentWrite(precondition);
        }
        this.operationSignal().throwIfAborted();
        await this.appliedManifests.apply(namespace.plane, desired, existing, async () => {
          if (gateway) {
            return this.writeSharedGateway(
              clients,
              desired,
              existing,
              namespace.name,
              precondition,
            );
          }
          switch (desired.kind) {
            case "Namespace":
              return clients.core.patchNamespace(request, this.patchOptions);
            case "ConfigMap":
              return clients.core.patchNamespacedConfigMap(
                { ...request, namespace: required(namespace.name, "ConfigMap namespace") },
                this.patchOptions,
              );
            case "ServiceAccount":
              return clients.core.patchNamespacedServiceAccount(
                { ...request, namespace: required(namespace.name, "ServiceAccount namespace") },
                this.patchOptions,
              );
            case "Service":
              return clients.core.patchNamespacedService(
                { ...request, namespace: required(namespace.name, "Service namespace") },
                this.patchOptions,
              );
            case "ResourceQuota":
              return clients.core.patchNamespacedResourceQuota(
                { ...request, namespace: required(namespace.name, "ResourceQuota namespace") },
                this.patchOptions,
              );
            case "LimitRange":
              return clients.core.patchNamespacedLimitRange(
                { ...request, namespace: required(namespace.name, "LimitRange namespace") },
                this.patchOptions,
              );
            case "PersistentVolumeClaim":
              return clients.core.patchNamespacedPersistentVolumeClaim(
                {
                  ...request,
                  namespace: required(namespace.name, "PersistentVolumeClaim namespace"),
                },
                this.patchOptions,
              );
            case "Deployment":
              return clients.apps.patchNamespacedDeployment(
                { ...request, namespace: required(namespace.name, "Deployment namespace") },
                this.patchOptions,
              );
            case "NetworkPolicy":
              return clients.networking.patchNamespacedNetworkPolicy(
                { ...request, namespace: required(namespace.name, "NetworkPolicy namespace") },
                this.patchOptions,
              );
            case "HTTPRoute":
            case "SecurityPolicy":
              return clients.objects.patch(
                desired,
                undefined,
                undefined,
                FIELD_MANAGER,
                false,
                APPLY_CONTENT_TYPE,
              );
            default: {
              const unsupported: never = desired.kind;
              throw new ConfigurationFailure(
                `Unsupported managed Kubernetes resource ${unsupported}.`,
              );
            }
          }
        });
      },
      { mutating: true },
    );
  }

  private async authorizeDeploymentWrite(precondition?: ReconcilePrecondition) {
    await precondition?.gatewayStartupCredentials?.authorize(this.operationSignal());
    await precondition?.networkProxyCredential?.authorize(this.operationSignal());
    await precondition?.authorizePlatform?.();
  }

  private async writeSharedGateway(
    clients: KubernetesApiClients,
    desired: ManagedKubernetesObject,
    existing: ManagedKubernetesObject | undefined,
    namespace: string,
    precondition?: ReconcilePrecondition,
  ) {
    const name = desired.metadata.name;
    const deployment = desired.kind === "Deployment";
    const version = (metadata: V1ObjectMeta | undefined) => ({
      uid: required(metadata?.uid, `Gateway ${desired.kind} UID`),
      resourceVersion: required(
        metadata?.resourceVersion,
        `Gateway ${desired.kind} resource version`,
      ),
    });
    if (!existing) {
      // Apply can overwrite a successor created since the 404. POST cannot.
      const body: KubernetesObject = desired;
      const create = { namespace, body, fieldManager: GATEWAY_CREATE_MANAGER };
      if (deployment) {
        await clients.apps.createNamespacedDeployment(create);
      } else {
        await clients.core.createNamespacedService(create);
      }
      // A status update can race the POST response. Leave no Apply receipt.
      // The next pass transfers ownership from a fresh read, even after a lost reply.
      return;
    }
    // POST records Update ownership. Transfer only this creator's fields to
    // Apply so a later replacement can change or omit them without forcing
    // ownership from other managers. A retry can finish an interrupted create.
    let observed: KubernetesObject = existing;
    const fields = existing.metadata.managedFields;
    const creator = fields?.find(
      (entry) =>
        entry.manager === GATEWAY_CREATE_MANAGER &&
        entry.operation === "Update" &&
        !entry.subresource,
    );
    if (fields && creator) {
      const applied = fields.find(
        (entry) =>
          entry.manager === FIELD_MANAGER && entry.operation === "Apply" && !entry.subresource,
      );
      if (applied && applied.apiVersion !== creator.apiVersion) {
        throw new OwnershipFailure("Gateway managed fields use different API versions.");
      }
      const managedFields = fields
        .filter((entry) => entry !== applied)
        .map((entry) =>
          entry === creator
            ? {
                ...entry,
                operation: "Apply",
                manager: FIELD_MANAGER,
                fieldsV1: applied
                  ? unionGatewayFields(entry.fieldsV1, applied.fieldsV1)
                  : entry.fieldsV1,
              }
            : entry,
        );
      const update = {
        name,
        namespace,
        body: { metadata: { name, namespace, ...version(observed.metadata), managedFields } },
      };
      this.operationSignal().throwIfAborted();
      observed = deployment
        ? await clients.apps.patchNamespacedDeployment(update, this.mergePatchOptions)
        : await clients.core.patchNamespacedService(update, this.mergePatchOptions);
      if (deployment) {
        await this.authorizeDeploymentWrite(precondition);
      }
    }
    // Keep the receipt digest independent of the read's preconditions. A
    // conflicting write fails this pass and the next pass checks ownership anew.
    const request = {
      name,
      namespace,
      body: { ...desired, metadata: { ...desired.metadata, ...version(observed.metadata) } },
      fieldManager: FIELD_MANAGER,
      force: false,
    };
    this.operationSignal().throwIfAborted();
    return deployment
      ? clients.apps.patchNamespacedDeployment(request, this.patchOptions)
      : clients.core.patchNamespacedService(request, this.patchOptions);
  }

  private getNamespace(namespace: KubernetesNamespaceAddress) {
    return this.get("Namespace", namespace.name, namespace);
  }

  private async getOwned<Kind extends ReadableResourceKind>(
    kind: Kind,
    name: string,
    namespace: KubernetesNamespaceAddress,
    ownership: Ownership,
  ): Promise<ManagedKubernetesObject<Kind> | undefined> {
    const object = await this.get(kind, name, namespace);
    if (object !== undefined) {
      this.verifyOwnership(object, ownership);
    }
    return object;
  }

  private async get<Kind extends ReadableResourceKind>(
    kind: Kind,
    name: string,
    namespace: KubernetesNamespaceAddress,
  ): Promise<ManagedKubernetesObject<Kind> | undefined> {
    const clients = await this.clients(namespace.plane);
    try {
      const value = asRecord(
        await this.request(async () => {
          switch (kind) {
            case "Namespace":
              return clients.core.readNamespace({ name });
            case "Pod":
              return clients.core.readNamespacedPod({
                name,
                namespace: required(namespace.name, "Pod namespace"),
              });
            case "ConfigMap":
              return clients.core.readNamespacedConfigMap({
                name,
                namespace: required(namespace.name, "ConfigMap namespace"),
              });
            case "Secret":
              return clients.core.readNamespacedSecret({
                name,
                namespace: required(namespace.name, "Secret namespace"),
              });
            case "ServiceAccount":
              return clients.core.readNamespacedServiceAccount({
                name,
                namespace: required(namespace.name, "ServiceAccount namespace"),
              });
            case "Service":
              return clients.core.readNamespacedService({
                name,
                namespace: required(namespace.name, "Service namespace"),
              });
            case "ResourceQuota":
              return clients.core.readNamespacedResourceQuota({
                name,
                namespace: required(namespace.name, "ResourceQuota namespace"),
              });
            case "LimitRange":
              return clients.core.readNamespacedLimitRange({
                name,
                namespace: required(namespace.name, "LimitRange namespace"),
              });
            case "PersistentVolumeClaim":
              return clients.core.readNamespacedPersistentVolumeClaim({
                name,
                namespace: required(namespace.name, "PersistentVolumeClaim namespace"),
              });
            case "Deployment":
              return clients.apps.readNamespacedDeployment({
                name,
                namespace: required(namespace.name, "Deployment namespace"),
              });
            case "Job":
              return clients.batch.readNamespacedJob({
                name,
                namespace: required(namespace.name, "Job namespace"),
              });
            case "NetworkPolicy":
              return clients.networking.readNamespacedNetworkPolicy({
                name,
                namespace: required(namespace.name, "NetworkPolicy namespace"),
              });
            case "HTTPRoute":
            case "SecurityPolicy":
              return clients.objects.read({
                apiVersion:
                  kind === "HTTPRoute" ? GATEWAY_API_VERSION : GATEWAY_SECURITY_POLICY_API_VERSION,
                kind,
                metadata: { name, namespace: required(namespace.name, `${kind} namespace`) },
              });
            default: {
              const unsupported: never = kind;
              throw new ConfigurationFailure(
                `Unsupported managed Kubernetes resource ${unsupported}.`,
              );
            }
          }
        }),
      );
      const metadata = asRecord(value?.metadata);
      if (
        value === undefined ||
        typeof value.apiVersion !== "string" ||
        value.kind !== kind ||
        metadata === undefined ||
        metadata.name !== name ||
        (kind !== "Namespace" && metadata.namespace !== namespace.name)
      ) {
        throw new Error(`The Kubernetes client returned an invalid or ambiguous ${kind} ${name}.`);
      }
      return value as unknown as ManagedKubernetesObject<Kind>;
    } catch (error) {
      if (numericErrorStatus(error) === 404) {
        return undefined;
      }
      throw error;
    }
  }
}

export function createKubernetesComputeDriver(
  options: KubernetesComputeDriverOptions,
): KubernetesComputeDriver {
  return new KubernetesComputeDriver(options);
}

/**
 * Kubernetes clients return `Date` objects or RFC 3339 UTC strings for timestamps.
 * A string must pass the runtime-log frontier rule (UTC, 0-9 fraction digits, a real
 * calendar time), so an impossible date is refused rather than rolled over by `Date`.
 */
function validKubernetesTime(value: unknown): string | undefined {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? undefined : value.toISOString();
  }
  return validRuntimeLogFrontierTime(value) ? new Date(value).toISOString() : undefined;
}

/** An absent time is `null`; a present, refused one makes the observation unavailable. */
function kubernetesTime(value: unknown): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  const time = validKubernetesTime(value);
  if (time === undefined) {
    throw new DependencyUnavailableError("The Kubernetes client returned an invalid timestamp.");
  }
  return time;
}
