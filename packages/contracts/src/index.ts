export { isLabelGlob, hostPatternsMayOverlap } from "./host-pattern.ts";
import Type, { type Static } from "typebox";

import type { RuntimeAuditSource } from "./runtime-audit.ts";
import type { AuditContentDescriptor } from "./audit-content.ts";
import type { AgentNetworkProxy } from "./agent-network-proxy.ts";
import type { HarnessAuthBindingSchema } from "./api/common.ts";
import type { ConnectionEndpoint } from "./connection-templates.ts";
import type { CredentialClient } from "./credential-clients.ts";
import type { DeploymentPolicy } from "./deployment-policy.ts";
import {
  PluginReleaseSchema,
  type PluginRelease,
  type PluginReleaseMap,
  publishedPluginId,
} from "./drivers/plugin/import-package.ts";
import type {
  ComputeAgentProvisioningCapabilities,
  RepositoryWorkerRestartDisposition,
} from "./drivers/compute/index.ts";
import type { DriverCapability, DriverRegistrationRef } from "./drivers/index.ts";
import type {
  ExecutionAdmission,
  ProtectedEgressSource,
  ProxyPlan,
} from "./drivers/credential-proxy/index.ts";
import type { CredentialRefreshStatus } from "./drivers/token-service/index.ts";

export type { NetworkDestinationRule } from "./network-destination.ts";
export type { AgentNetworkProxy } from "./agent-network-proxy.ts";
export {
  normalizeAgentNetworkProxy,
  validNetworkProxyAuthorization,
} from "./agent-network-proxy.ts";
export {
  NetworkDestinationRuleSchema,
  normalizeNetworkDestinationRules,
} from "./network-destination.ts";

export type {
  CredentialPolicyReduction,
  CredentialPolicyObservation,
  CredentialPolicyReducer,
  EgressRef,
  EgressSourceKey,
  ExecutionAdmission,
  StaticEgressSource,
  CredentialReadLifetime,
  EgressExecution,
  InferenceGrant,
  EgressBinding,
  EgressRoute,
  ProxyPlan,
  RepositoryGitDeliveryProfile,
  RepositoryGitRecipient,
  EgressInstallation,
  EgressRequest,
  InferenceOperation,
  StaticMaterialEvidence,
  ProtectedEgressSource,
  EgressOperation,
  EgressMaterialEvidence,
  EgressSelectionEvidence,
  EgressRefusal,
  EgressResponse,
  ProxyRevisionContext,
  CredentialProviderDefinition,
  CredentialSourceControl,
  CredentialUpdateNotification,
  CredentialUpdateRecipient,
  CredentialProxyDriver,
  CredentialDeploymentContext,
} from "./drivers/credential-proxy/index.ts";
export type {
  CredentialProxyBinding,
  CredentialProxyExchange,
  EgressPeer,
  CapturedEgressUse,
  EgressExchangeOwner,
  AcceptedEgressAssociation,
  AuthorizedSend,
  EgressResolution,
  EgressSendDecision,
  EgressStreamProgress,
  EgressStreamLease,
} from "./credential-proxy-exchange.ts";
export { egressAssociationInstallation } from "./credential-proxy-exchange.ts";
export type {
  PreparedTokenGrant,
  PreparedTokenSource,
  PreparedTokenSelection,
  ResolvedToken,
  PreparedTokenEvidence,
  PreparedTokenCurrentProof,
  PreparedTokenIssuer,
  OAuthConnectionAccessToken,
  OAuthConnectionGrant,
  OAuthConnectionClient,
  OAuthRefreshAttempt,
  OAuthConnectionRegistration,
  OAuthConnectionStatus,
  OAuthAccountRef,
  PreparedTokenKind,
  PreparedTokenRef,
  TokenResolveOptions,
  TokenService,
} from "./prepared-token.ts";
export type {
  GitHubMetadataGrant,
  PreparedGitHubEgressSource,
  PreparedGitHubUseRequest,
  PreparedGitHubInstallationUseRequest,
  PreparedGitHubRepositoryUseRequest,
  PreparedGitHubUseResponse,
  PreparedGitHubPullScope,
  PreparedGitHubPullProjection,
  PreparedGitHubPullResult,
} from "./prepared-github-egress.ts";
export {
  credentialFreeMetadataType,
  credentialFreeProviderRef,
  credentialFreeMetadataGrant,
} from "./credential-free-metadata.ts";
export type {
  CredentialFreeMetadataGrant,
  CredentialFreeEgressSource,
  NoMaterialSelection,
} from "./credential-free-metadata.ts";
export {
  assertExecutionAdmission,
  assertExecutionReleaseAllowed,
  repositoryGitRecipientFields,
  validRepositoryGitRecipient,
  protectedRepositoryGitAdmission,
} from "./drivers/credential-proxy/index.ts";

export type {
  ConfigurationDefinition,
  ConfigurationResult,
  ConfigurationContribution,
  DriverConfigurationDescriptor,
  ConfigurationContext,
} from "./configuration-definition.ts";
export {
  ConfigurationValidationError,
  assertConfigurationSchema,
  validateConfiguration,
  requireConfiguration,
  serializeStartupConfiguration,
} from "./configuration-definition.ts";
export type { SandboxPolicyDecision } from "./sandbox-policy.ts";
export type { SandboxPolicyViewWire } from "./api/sandbox-policy.ts";
export { SandboxPolicyDecisionSchema, validSandboxPolicyDecision } from "./sandbox-policy.ts";
import type { SandboxPolicySnapshot } from "./sandbox-policy.ts";

export type {
  SandboxNetworkGrant,
  SandboxNetworkPolicyDefault,
  SandboxPolicy,
  SandboxPolicySnapshot,
  SandboxPolicyApplication,
  SandboxPolicyObservation,
  SandboxPolicyRecommendation,
  SandboxPolicyRecommendations,
} from "./sandbox-policy.ts";
export {
  SandboxNetworkGrantSchema,
  SandboxNetworkGrantsSchema,
  SandboxNetworkPolicyConfiguration,
  parseSandboxNetworkPolicyDefaults,
  requireNoSandboxNetworkPolicyDefaults,
  validateSandboxNetworkGrants,
  createSandboxNetworkGrantChecker,
} from "./sandbox-policy.ts";
export {
  maxRepositoryNetworkGrants,
  parseRepositoryApiLimits,
  type RepositoryApiLevel,
  type RepositoryApiLimits,
  type RepositoryApiMaximum,
  isCanonicalRepositoryNetworkPolicy,
  repositoryNetworkGrantPattern,
  parseRepositoryNetworkPolicyCeiling,
  RepositoryNetworkPolicyAdmissionError,
  type RepositoryNetworkPolicyCeiling,
  isCanonicalRepositoryGrantList,
  type RepositoryNetworkGrant,
  type RepositoryNetworkPolicy,
} from "./repository-network-policy.ts";

export { maxGitHubPolicyRepositories } from "./credential-clients.ts";
export { inferenceIssuers, type InferenceIssuerSettings } from "./inference-issuers.ts";
export type {
  OAuthClient,
  InferenceClient,
  GitHubAppClient,
  GitHubAppRegistration,
  GitHubAppInstallation,
  GitHubAppDiscovery,
  GitHubDiscoveredRepository,
  GitHubRepositoryDiscovery,
  GitHubNamespaceAccess,
  GitHubRepositoryLimit,
  GitHubRepositoryPolicy,
  GitHubRepositoryChange,
  GitHubInstallationLimitChange,
  CredentialClient,
  OAuthClientAuthMethod,
} from "./credential-clients.ts";
export type { ConnectionSession } from "./connections.ts";
export { isOAuthScopeToken } from "./connections.ts";
export type {
  McpAuthorizationMetadata,
  StandardHttpMethod,
  ConnectionEndpoint,
  StaticKeyDestination,
  ConnectionTemplate,
  ConnectionTemplateValues,
  ConnectionTemplateSettings,
  ConnectionTemplateVersion,
  StaticKeyTemplateValues,
  OAuthConnectionTemplateVersion,
} from "./connection-templates.ts";
export {
  ConnectionTemplateValidationError,
  STANDARD_HTTP_METHODS,
  connectionValuesChanged,
  isDirectCredentialSourceRequest,
  isDirectTemplateDnsHost,
  isFlowOwnedOAuthParameter,
  isStandardHttpMethod,
  normalizeConnectionDestinations,
  normalizeStaticKeyDestinations,
  validateConnectionTemplateAuthorization,
  validateOAuthUrl,
  validateConnectionTemplateDestinations,
} from "./connection-templates.ts";
export type { ComputePreparationFailureEvidence } from "./compute-preparation.ts";
export { isComputePreparationFailureEvidence } from "./compute-preparation.ts";

import { asRecord, immutableCopy, isNonEmptyString } from "@openclaw-enterprise/utils";
import {
  PluginDesiredSelectionSchema,
  PluginDesiredStateSchema,
  PluginDriverIdentitySchema,
  PluginToolPolicySchema,
  PluginToolDefaultsSchema,
} from "./api/resources.ts";
import { Check } from "typebox/value";
import { PluginApproversSchema } from "./api/common.ts";
import type {
  RepositoryAccess,
  RepositoryRevisionState,
  SourceBackedRepositoryRevisionState,
} from "./drivers/repo/index.ts";

export type {
  RuntimeLogContentClass,
  RuntimeLogContainerSourceId,
  RuntimeLogSourceId,
  RuntimeLogLevel,
  RuntimeLogKind,
  RuntimeLogGapReason,
  RuntimeLogWithheldReason,
  RuntimeLogStream,
  RuntimeLogRecord,
  AgentRuntimeContainerStatus,
  AgentRuntimeEvent,
  AgentRuntimePodStatus,
  AgentRuntimeLogSource,
  AgentRuntimeHarnessStatus,
  AgentHarnessStatusRead,
  AgentRuntimeDescription,
  AgentRuntimeDescribeOptions,
  AgentRuntimeLogRequest,
  AgentRuntimeLogChunk,
  SandboxLogContext,
  SandboxLogRequest,
  SandboxLogLine,
  SandboxLogChunk,
} from "./runtime-logs.ts";

export {
  LOGGING_LEVELS,
  admitLoggingConfiguration,
  admittedLoggingLevel,
  normalizeLoggingLevel,
  type LoggingLevel,
} from "./logging.ts";

export type {
  RepositoryExecutionIdentity,
  RepositoryAccess,
  AdmittedRepositoryBinding,
  NativeRepositorySender,
  OpenRepositorySessionInput,
  OpenRepositorySessionResult,
  RepositoryBindingRequest,
  RepositoryBindingSelection,
  RepositoryOption,
  RepositoryOptions,
  RepositoryPolicyDriver,
  RepositoryApprovalScope,
  RepositoryApprovalValue,
  RepositoryCredentialGrantIdentity,
  RepositoryCredentialMaterialRef,
  RepositoryCredentialResolution,
  RepositoryCredentialRuntimeBinding,
  RepositoryCredentialSessionFiles,
  RepositoryCredentialSessionStatus,
  RepositoryRevisionState,
  SourceBackedRepositoryRevisionState,
} from "./drivers/repo/index.ts";
export {
  githubInstallationProfile,
  isInstallationRepositoryProfile,
  repositoryGitDeliveryProfile,
  repositoryAccessSelections,
} from "./drivers/repo/index.ts";

/** Experimental Installation backend composition; separate from native model providers. */
export type BackendType = BackendDefinition["type"];

export type BackendRef = string | null;

export interface BackendConfiguration {
  readonly workspaceId: string;
  readonly apiKeyPath: string;
  readonly credentialTtlSeconds?: number;
}

export interface ChatGPTBackendDefinition {
  readonly id: string;
  readonly type: "chatgpt";
  readonly configuration: BackendConfiguration;
  readonly drivers: Readonly<Record<"service_account", string>>;
}

export interface GitHubRepositoryCredentialBackendDefinition {
  readonly id: string;
  readonly type: "github";
  readonly configuration: { readonly registryPath?: string };
  readonly drivers: { readonly repo: string };
}

export type OpenShellUnauthenticated = { readonly mode: "unauthenticated" };
export type OpenShellBearerTokenFile = { readonly mode: "bearerTokenFile"; readonly path: string };
export type OpenShellTlsFiles = {
  readonly certificatePath: string;
  readonly privateKeyPath: string;
};

type OpenShellMutualTls = OpenShellTlsFiles & { readonly mode: "mtls" };
type OpenShellOidcClientCredentials = {
  readonly mode: "oidcClientCredentials";
  /** Absolute https token URL; http only to a numeric loopback address. */
  readonly tokenUrl: string;
  readonly clientId: string;
  /** Absolute path to the client secret, mirroring bearerTokenFile. */
  readonly clientSecretPath: string;
  readonly tokenAuth?: "client_secret_post" | "client_secret_basic";
  /** The gateway's expected audience, not the client ID. */
  readonly audience?: string;
  readonly scope?: string;
};

type OpenShellBackendAuth =
  | OpenShellUnauthenticated
  | OpenShellBearerTokenFile
  | OpenShellMutualTls
  | OpenShellOidcClientCredentials;

/** Connection settings for one OpenShell gateway deployment; no workspace policy. */
export interface OpenShellBackendConfiguration {
  readonly endpoint?: string;
  readonly scheme?: "http" | "https";
  /** A dotted name is used as-is; a bare name resolves in each Sandbox namespace. */
  readonly serviceName?: string;
  readonly port?: number;
  readonly auth?: OpenShellBackendAuth;
  /** Direct operator mTLS for credential retrieval only; ordinary RPCs keep auth above. */
  readonly operatorTls?: OpenShellTlsFiles;
  /** At most 30 s; it bounds how late a timed-out credential registration can land. */
  readonly requestTimeoutMs?: number;
  readonly rootCertificatePath?: string;
  /**
   * Declares that NetworkPolicy isolates a gateway reached without TLS or bearer authentication.
   * Required for such transport because credential registration sends resolved values.
   */
  readonly insecureTransport?: "network-policy";
}

export interface OpenShellBackendDefinition {
  readonly id: string;
  readonly type: "openshell";
  readonly configuration: OpenShellBackendConfiguration;
  /** At least one member must use this Gateway. */
  readonly drivers: {
    readonly sandbox?: string;
    readonly token_service?: string;
  };
}

export type BackendDefinition =
  | ChatGPTBackendDefinition
  | GitHubRepositoryCredentialBackendDefinition
  | OpenShellBackendDefinition;

export interface BackendSummary {
  readonly id: string;
  readonly type: BackendType;
}

export interface InstallationCapabilities {
  /** The API can configure Agent browser access during creation or provisioning. */
  readonly nativeAdmin?: true;
  readonly agentProvisioning?: ComputeAgentProvisioningCapabilities;
  /** The selected TokenService supports Codex device authorization. */
  readonly deviceAuthorization?: true;
  /** Placement selected by the Installation. Admission checks each Agent and Source. */
  readonly dedicatedModelDelivery?: "direct" | "interceptor" | "proxy";
  /** Model presets that enroll credentials through the selected TokenService and native delivery. */
  readonly modelCredentialSourcePresets?: readonly import("./model-providers.ts").SourceProviderPresetId[];
  /** Plugin catalogs by Harness. */
  readonly pluginCatalogs?: readonly {
    readonly harnessId: "openclaw" | "codex";
    readonly pluginPolicies: PluginPolicyCapabilities & { readonly driver: PluginDriverIdentity };
    readonly pluginDiscovery?: {
      readonly credential: "required" | "none";
      readonly catalog: import("./drivers/plugin/index.ts").PluginCatalogKind;
    };
  }[];
  /** Present only when dedicated native OpenClaw can be admitted. */
  readonly nativeWorkers?: { readonly support: "pinned-runtime" | "custom-image" };
  /**
   * The OpenClaw execution modes an Agent can deploy in; empty when none. sandboxDriverUnavailable
   * marks an empty list caused by a selected Sandbox Driver outage, not the Installation's shape.
   * settingRefusals holds admission's refusal for a mode the Sandbox Driver could provision but
   * its settings refuse, naming the setting.
   */
  readonly openclaw?: {
    readonly executionModes: readonly HarnessExecutionMode[];
    readonly embeddedModelSources?: true;
    readonly settingRefusals?: { readonly dedicated?: string };
    readonly sandboxDriverUnavailable?: true;
  };
}

/** Experimental authenticated client shared by related Installation Drivers. */
export interface Backend<Client = unknown> {
  readonly id: string;
  readonly client: Client;
  readonly drivers: Readonly<Partial<Record<DriverCapability, string>>>;
}

export const CONFIGURATION_KINDS = Object.freeze(["agent"] as const);

export type ConfigurationKind = (typeof CONFIGURATION_KINDS)[number];

export const HARNESS_EXECUTION_MODES = Object.freeze(["embedded", "dedicated"] as const);

export type HarnessExecutionMode = (typeof HARNESS_EXECUTION_MODES)[number];

export const SANDBOX_FACETS = Object.freeze(["networking", "filesystem", "process"] as const);

export type SandboxFacet = (typeof SANDBOX_FACETS)[number];

export const RESOURCE_KINDS = Object.freeze([
  "installation",
  "namespace",
  "configuration",
  "preset",
  "service_account",
  "agent",
  "agent_revision",
  "credential_source",
  "sandbox_policy",
] as const);

export type ResourceKind = (typeof RESOURCE_KINDS)[number];

export function isResourceKind(value: unknown): value is ResourceKind {
  return typeof value === "string" && RESOURCE_KINDS.some((kind) => kind === value);
}

export function isSandboxFacet(value: unknown): value is SandboxFacet {
  return typeof value === "string" && SANDBOX_FACETS.some((facet) => facet === value);
}

export interface Scope {
  readonly namespaceId?: string;
}

export interface ResourceRef extends Scope {
  readonly kind: ResourceKind;
  readonly id: string;
}

export type {
  ModelProvider,
  ModelProviderSettings,
  ModelProviderView,
  ModelProviderModel,
  InferenceProtocol,
  SourceProviderPresetId,
} from "./model-providers.ts";
export {
  inferenceKeyDestination,
  isSourceProviderPresetId,
  modelProviderRequestApproved,
  normalizeInferenceBaseUrl,
  SOURCE_PROVIDER_PRESET_CONFIG_KEY,
} from "./model-providers.ts";
export interface Installation {
  readonly id: string;
  readonly name: string;
  readonly createdAt: string;
  readonly capabilities?: InstallationCapabilities;
}

export type NamespaceStatus = "provisioning" | "ready" | "failed" | "deleting";

export interface Namespace {
  readonly id: string;
  readonly name: string;
  readonly existingNamespace?: string;
  readonly status: NamespaceStatus;
  readonly createdAt: string;
}

export type OpenClawConfigurationValue =
  | null
  | boolean
  | number
  | string
  | readonly OpenClawConfigurationValue[]
  | { readonly [key: string]: OpenClawConfigurationValue };

export interface OpenClawConfigurationDocument {
  readonly [key: string]: OpenClawConfigurationValue;
}

/** Retained audit and older revision records can name a retired Namespace Secret. */
export interface HistoricalSecretReference {
  readonly id: string;
  readonly kind: "secret";
  readonly namespaceId: string;
}

export interface ServiceAccountReference extends ResourceRef {
  readonly kind: "service_account";
  readonly namespaceId: string;
}

export interface SecretBinding {
  readonly source: CredentialSourceReference;
  readonly delivery?: { readonly type: "env" };
}

export type SecretBindings = Readonly<Record<string, SecretBinding>>;

export interface CredentialSourceReference extends ResourceRef {
  readonly kind: "credential_source";
  readonly namespaceId: string;
}

/** Login modes a Harness can use when its model credential arrives from a source. */
export type CredentialSourceLoginMode = "api_key" | "codex_pat" | "chatgptAuthTokens";

export interface CredentialSourceFieldSpec {
  readonly name: string;
  readonly required: boolean;
  readonly description?: string;
  /**
   * The issuer may replace this value each time the gateway uses it (a rotating OAuth2 refresh
   * token), so the gateway's copy can be newer than the Secret that supplied it. An update must
   * reference a different Secret for the field; re-sending the recorded one would be stale.
   */
  readonly issuerRotated?: boolean;
}

/** One entry in a Credential Gateway implementation's catalog. */
export interface CredentialSourceType {
  /** Device login defers the first mint to the selected Credential Refresh Driver. */
  readonly deviceAuthorization?: { readonly harnessId: string };
  readonly type: string;
  readonly config: readonly CredentialSourceFieldSpec[];
  readonly secrets: readonly CredentialSourceFieldSpec[];
  /** `refresh` types need the Backend's Credential Refresh Driver to mint their tokens. */
  readonly rotation: "none" | "external" | "refresh";
  readonly harnessAuth?: {
    readonly modelProvider: string;
    readonly loginMode: CredentialSourceLoginMode;
  };
}

/** `registering` is recorded before the gateway write, so an uncertain outcome stays visible. */
export type CredentialSourceState = "registering" | "ready" | "deleting";

interface OAuthSourceConsentBase {
  readonly ownerPrincipalId: string;
  readonly requestedScopes: readonly string[];
  readonly grantedScopes: readonly string[];
  readonly revocationRequestedBy?: string;
  readonly revokedAt?: string;
}

export interface OAuthTemplateSourceConsent extends OAuthSourceConsentBase {
  readonly kind: "connection_template";
  readonly version: number;
}

export interface BuiltinCodexOAuthAccount {
  readonly accountId: string;
  readonly planType: string;
  readonly isFedramp: boolean;
  readonly userId?: string;
  readonly email?: string;
  readonly accountUserId?: string;
}

export interface OAuthBuiltinCodexSourceConsent extends OAuthSourceConsentBase {
  readonly kind: "builtin_codex";
  readonly account: BuiltinCodexOAuthAccount;
}

/** The original, nonsecret authorization attached to an OAuth Source. */
export type OAuthSourceConsent = OAuthTemplateSourceConsent | OAuthBuiltinCodexSourceConsent;

interface TokenServiceCredentialSource {
  readonly id: string;
  readonly namespaceId: string;
  readonly name: string;
  readonly ownerCapability: "token_service";
  readonly tokenServiceInstanceId: string;
  /** Private, nonsecret reference interpreted by the selected TokenService. */
  readonly backendRef?: Readonly<Record<string, string>>;
  readonly createdAt: string;
}

export interface StaticCredentialSource extends TokenServiceCredentialSource {
  readonly credentialClientId?: never;
  readonly state: "ready" | "deleting";
  readonly type: "static";
  readonly connectionTemplateId?: string;
  readonly config: Readonly<Record<string, string>>;
}

interface OAuthCredentialSourceBase extends TokenServiceCredentialSource {
  readonly state: CredentialSourceState;
  readonly type: "oauth2-refresh-token";
}

type TemplateOAuthCredentialSource = OAuthCredentialSourceBase & {
  readonly credentialClientId: CredentialClient["id"];
  readonly connectionTemplateId: string;
  readonly consent: OAuthTemplateSourceConsent;
};

type BuiltinCodexCredentialSource = OAuthCredentialSourceBase & {
  readonly credentialClientId?: never;
  readonly connectionTemplateId?: never;
  readonly consent: OAuthBuiltinCodexSourceConsent;
};

export type OAuthCredentialSource = TemplateOAuthCredentialSource | BuiltinCodexCredentialSource;

/** A configured repository may have only a name until GitHub verifies its ID during issuance. */
export interface GitHubAppRepositorySelection {
  readonly appId: string;
  readonly installationId: string;
  readonly repositories: readonly Readonly<{ repository: string; repositoryId?: string }>[];
  readonly permissions: Readonly<Record<string, string>>;
}

/** A published Source pins every repository ID. */
export interface GitHubAppInstallationScope extends GitHubAppRepositorySelection {
  readonly repositories: readonly Readonly<{ repositoryId: string; repository: string }>[];
}

export interface GitHubAppInstallationCredentialSource extends TokenServiceCredentialSource {
  readonly state: CredentialSourceState;
  readonly type: "github-app-installation";
  readonly connectionTemplateId?: never;
  readonly credentialClientId: CredentialClient["id"];
  readonly scope: GitHubAppInstallationScope;
}

/** Nonsecret receipt for one successful exchange. Never authorizes injection. */
export interface InferenceExchange {
  readonly generation: number;
  readonly startedAtMs: number;
  readonly usableUntilMs: number;
}

/** Private enrollment. A dispatch without its receipt must never be repeated. */
export interface InferenceCredentialSource extends TokenServiceCredentialSource {
  readonly type: "oauth2-client-credentials";
  readonly credentialClientId: string;
  readonly connectionTemplateId: string;
  readonly grant: import("./inference-grant.ts").InferenceGrant;
  readonly state: CredentialSourceState;
  readonly enrollment: {
    readonly actorId: string;
    readonly backendId: string;
    readonly storeIdentity: string;
    readonly workspace: string;
    readonly workspaceId: string;
    readonly profileRequestId: string;
    readonly providerRequestId: string;
    readonly profileDispatched: boolean;
    readonly profile?: { readonly profileName: string; readonly profileVersion: string };
    readonly firstMint?: InferenceExchange;
    readonly providerDispatched: boolean;
    readonly provider?: { readonly providerId: string; readonly providerVersion: string };
  };
}

/** The selected TokenService creates and owns managed Sources. */
export type CredentialSource =
  | StaticCredentialSource
  | OAuthCredentialSource
  | GitHubAppInstallationCredentialSource
  | InferenceCredentialSource;

/** Historical Gateway and Proxy shapes used by revision contracts. */
export interface LegacyCredentialSource {
  readonly ownerCapability: "credential_gateway" | "credential_proxy";
  readonly driverId: string;
  readonly egress?: ProtectedEgressSource;
  readonly id: string;
  readonly namespaceId: string;
  readonly name: string;
  readonly type: string;
  readonly config: Readonly<Record<string, string>>;
  readonly secrets: Readonly<Record<string, HistoricalSecretReference>>;
  readonly state: CredentialSourceState;
  readonly createdAt: string;
}

/** Revision readers can encounter older owner shapes. The live catalog stores CredentialSource. */
export type StoredCredentialSource = CredentialSource | LegacyCredentialSource;

export type CredentialSourceOwnerCapability = CredentialSource["ownerCapability"];

interface OAuthIssuerMetadata {
  readonly issuer: string;
  readonly tokenUrl: string;
  readonly clientId: string;
}

export interface OAuthTemplateSourceConsentMetadata
  extends OAuthTemplateSourceConsent, OAuthIssuerMetadata {
  readonly oauthClientId: string;
  readonly destinations: readonly ConnectionEndpoint[];
  readonly resource?: string;
  readonly mcpServerUrl?: string;
  readonly mcpServers?: readonly { readonly serverUrl: string; readonly resource: string }[];
}

export type OAuthBuiltinCodexSourceConsentMetadata = OAuthBuiltinCodexSourceConsent;
export type OAuthSourceConsentMetadata =
  OAuthTemplateSourceConsentMetadata | OAuthBuiltinCodexSourceConsentMetadata;

interface CredentialSourceMetadataBase<Source extends CredentialSource> {
  readonly type: Source["type"];
  readonly state: Source["state"];
  readonly id: string;
  readonly namespaceId: string;
  readonly name: string;
  readonly createdAt: string;
  readonly ref: CredentialSourceReference;
}

export interface CredentialSourceStatus {
  readonly state: "ready" | "pending" | "failed" | "absent";
  readonly reason?: string;
  readonly refresh?: CredentialRefreshStatus;
}

/** Set in list results for a template-associated Source: a direct Agent binding would pass its Template checks. */
interface DirectCapability {
  readonly directCapable?: boolean;
}

type StaticSourceMetadata = CredentialSourceMetadataBase<StaticCredentialSource> &
  DirectCapability & {
    readonly connectionTemplateId?: string;
    readonly config: Readonly<Record<string, string>>;
  };

type TemplateOAuthSourceMetadata = CredentialSourceMetadataBase<TemplateOAuthCredentialSource> &
  DirectCapability & {
    readonly connectionTemplateId: string;
    readonly consent: OAuthTemplateSourceConsentMetadata;
  };

type BuiltinCodexSourceMetadata = CredentialSourceMetadataBase<BuiltinCodexCredentialSource> & {
  readonly connectionTemplateId?: never;
  readonly consent: OAuthBuiltinCodexSourceConsentMetadata;
};

type GitHubAppSourceMetadata =
  CredentialSourceMetadataBase<GitHubAppInstallationCredentialSource> & {
    readonly clientId: string;
    readonly scope: GitHubAppInstallationScope;
  };

export type InferenceSourceMetadata = CredentialSourceMetadataBase<InferenceCredentialSource> & {
  readonly clientId: string;
  readonly connectionTemplateId: string;
  readonly templateVersion: number;
} & (
    | { readonly state: "ready" }
    | {
        readonly state: "registering";
        readonly status: {
          readonly state: "pending";
          readonly reason: "profile_pending" | "provider_pending" | "activation_pending";
        };
      }
  );

export type CredentialSourceMetadata =
  | StaticSourceMetadata
  | TemplateOAuthSourceMetadata
  | BuiltinCodexSourceMetadata
  | GitHubAppSourceMetadata
  | InferenceSourceMetadata;

/**
 * An authorized request to revoke one credential source from one Agent revision. `revoked`
 * is recorded only after Compute confirms withdrawal from the revision. The revision
 * cannot re-attach the source.
 */
export interface CredentialWithdrawal {
  readonly namespaceId: string;
  readonly agentId: string;
  readonly revisionId: string;
  readonly credentialSourceId: string;
  readonly state: "pending" | "revoked";
  readonly requestedBy: string;
  readonly requestedAt: string;
  readonly completedAt?: string;
  /** The worker's most recent outcome code, for example why the withdrawal is still pending. */
  readonly lastReason?: string;
  readonly lastAttemptAt?: string;
}

/**
 * A withdrawal as the API reports it. `withdrawalInProgress` is true while an attempt is queued
 * or running. A `pending` withdrawal without one has no attempt queued (attempts ran out or a
 * permanent failure ended them): nothing retries it until the withdraw request is sent again,
 * or revision maintenance, where Compute or repository credentials schedule it, queues one.
 * Maintenance never re-queues one whose last attempt was denied to its requester.
 * The API reports the active revision's withdrawal unless another revision that may still run
 * with the source has a `pending` one, preferring one with no attempt queued.
 */
export interface CredentialWithdrawalStatus extends CredentialWithdrawal {
  readonly withdrawalInProgress: boolean;
}

/** A credential source the Agent may use at its source's endpoints. */
export interface AgentCredentialSourceBinding {
  readonly sourceId: string;
  readonly environment?: string;
}

type CredentialSourceIdentity = {
  readonly sourceId: string;
  readonly sourceType: string;
};

type GatewaySourceSnapshot = CredentialSourceIdentity & {
  readonly credentialGatewayId: string;
  readonly credentialProxyId?: never;
  readonly tokenServiceInstanceId?: never;
  readonly connectionTemplate?: never;
};

type ProxySourceSnapshot = CredentialSourceIdentity & {
  readonly credentialProxyId: string;
  readonly credentialGatewayId?: never;
  readonly tokenServiceInstanceId?: never;
  readonly connectionTemplate?: never;
};

type TokenServiceSourceSnapshot = CredentialSourceIdentity & {
  readonly tokenServiceInstanceId: string;
  /** The Template version used to admit this Source for a Plugin. */
  readonly connectionTemplate?: { readonly id: string; readonly version: number };
  readonly credentialGatewayId?: never;
  readonly credentialProxyId?: never;
};

/** Private admission metadata for a credential Source frozen into a revision. */
export type CredentialSourceSnapshot =
  GatewaySourceSnapshot | ProxySourceSnapshot | TokenServiceSourceSnapshot;

/** Match the source owner recorded at admission, including for pre-Proxy Gateway snapshots. */
export function credentialSourceMatchesSnapshot(
  source: StoredCredentialSource,
  snapshot: CredentialSourceSnapshot | undefined,
): boolean {
  if (!snapshot || source.id !== snapshot.sourceId || source.type !== snapshot.sourceType) {
    return false;
  }
  switch (source.ownerCapability) {
    case "token_service":
      return (
        snapshot.credentialGatewayId === undefined &&
        snapshot.credentialProxyId === undefined &&
        source.tokenServiceInstanceId !== undefined &&
        snapshot.tokenServiceInstanceId === source.tokenServiceInstanceId
      );
    case "credential_gateway":
      return (
        snapshot.tokenServiceInstanceId === undefined &&
        snapshot.credentialProxyId === undefined &&
        snapshot.credentialGatewayId === source.driverId
      );
    case "credential_proxy":
      return (
        snapshot.tokenServiceInstanceId === undefined &&
        snapshot.credentialGatewayId === undefined &&
        snapshot.credentialProxyId === source.driverId
      );
    default:
      return false;
  }
}

/** Withdrawal also supports revisions whose Harness source predates the separate source list. */
export function revisionCredentialSourceSnapshot(
  revision: AgentRevision,
  sourceId: string,
): CredentialSourceSnapshot | undefined {
  const listed = revision.credentialSources?.find((snapshot) => snapshot.sourceId === sourceId);
  const auth = revision.harnessAuth;
  return (
    listed ?? (auth.method === "credential_source" && auth.sourceId === sourceId ? auth : undefined)
  );
}

export type HarnessAuthBinding = Readonly<Static<typeof HarnessAuthBindingSchema>>;

/** Compute checks the login before enrollment. Only an admitted snapshot can launch a revision. */
export interface PlannedModelAuth {
  readonly method: "planned";
  readonly loginMode?: "api_key" | "codex_pat";
}

type RuntimeAuthSnapshot = { readonly method: "runtime" };

type ServiceAccountAuthSnapshot = {
  readonly method: "codex_pat";
  readonly source: ServiceAccountReference;
  readonly credential: {
    readonly kind: "access_token";
    readonly secretRef: { readonly name: string; readonly key: string };
  };
  readonly backendBinding: {
    readonly backendId: string;
    readonly driverId: string;
    readonly workspaceId: string;
    readonly credentialIssued: boolean;
  };
};

type GatewayAuthSnapshot = CredentialSourceIdentity & {
  readonly method: "credential_source";
  readonly credentialGatewayId: string;
  readonly loginMode: CredentialSourceLoginMode;
  readonly tokenServiceInstanceId?: never;
  readonly startup?: never;
};

type TokenServiceAuthSnapshot = CredentialSourceIdentity & {
  readonly method: "credential_source";
  readonly tokenServiceInstanceId: string;
  readonly credentialGatewayId?: never;
  readonly loginMode?: never;
  /** Only Dedicated Codex startup needs a pinned recipient and native login. */
  readonly startup?: {
    readonly delivery: "direct" | "interceptor";
    readonly loginMode: "api_key" | "codex_pat";
  };
};

/** Private admission metadata. Public APIs expose only HarnessAuthBinding. */
export type HarnessAuthSnapshot =
  RuntimeAuthSnapshot | ServiceAccountAuthSnapshot | GatewayAuthSnapshot | TokenServiceAuthSnapshot;

type ResolvedGatewayAuth = GatewayAuthSnapshot & {
  readonly source: Readonly<LegacyCredentialSource>;
};

type ResolvedTokenServiceAuth = TokenServiceAuthSnapshot & { readonly source?: never };

/** Authoritative delivery references, resolved again at dispatch; never secret values. */
export type ResolvedHarnessAuth =
  ResolvedGatewayAuth | ResolvedTokenServiceAuth | RuntimeAuthSnapshot | ServiceAccountAuthSnapshot;

export type PluginReviewer = "human" | "auto";

export type PluginApprovalMode = "provider_default" | "all_actions" | "write_actions" | "none";

export interface PluginDriverIdentity {
  readonly id: string;
  readonly implementation: string;
}

export interface PluginToolPolicy {
  readonly enabled?: boolean;
  readonly approval?: PluginApprovalMode;
  readonly reviewer?: PluginReviewer;
  readonly approvers?: PluginApprovers;
}

export type PluginToolDefaults = Omit<PluginToolPolicy, "approvers">;

/** The channel Driver interprets each opaque actor identity. */
export interface PluginApprover {
  readonly channel: string;
  readonly id: string;
}

export type PluginApprovers = readonly PluginApprover[];

export interface PluginDesiredSelection {
  readonly enabled: boolean;
  readonly approvers?: PluginApprovers;
  readonly toolDefaults?: PluginToolDefaults;
  /** Validated by the selected Plugin Driver, never interpreted by the control plane. */
  readonly driverPolicy?: Readonly<Record<string, unknown>>;
  readonly tools?: Readonly<Record<string, PluginToolPolicy>>;
}

export type PluginDesiredState = Readonly<Record<string, PluginDesiredSelection>>;

export interface PluginToolCatalogEntry {
  readonly id: string;
  readonly ownerId: string;
  readonly name: string;
  readonly description?: string;
  readonly available?: boolean;
  readonly unavailableReason?: string;
  readonly destructive?: boolean;
  readonly writes?: boolean;
}

export interface PluginPolicyCapabilities {
  /** Modes the Harness can enforce for selected MCP tools, from any package. */
  readonly managedMcp?: {
    readonly approval: readonly ("all_actions" | "none")[];
  };
  /** Per-plugin policy scope; unlisted plugins use the Driver defaults. */
  readonly policyScopeByPlugin?: Readonly<
    Record<string, "enablement_only" | "tool_human_approval">
  >;
  readonly approvers?: {
    readonly agent: boolean;
    readonly plugin: boolean;
    readonly tools: boolean;
  };
  readonly toolDefaults: {
    readonly enabled: boolean;
    readonly approval: readonly PluginApprovalMode[];
    readonly reviewer: readonly PluginReviewer[];
  };
  readonly tools: {
    readonly enabled: boolean;
    readonly approval: readonly PluginApprovalMode[];
    readonly reviewer: readonly PluginReviewer[];
  };
  readonly driverPolicySchema: JSONSchema;
}

/** Ready choices for a slot in the saved Agent's plugin picker. */
export interface AgentPluginCredentialSlot {
  readonly pluginId: string;
  readonly releaseSha256: string;
  readonly id: string;
  readonly label: string;
  readonly serverUrl?: string;
  /** The slot permits anonymous selection. The endpoint may still require authentication. */
  readonly publicAccess?: true;
  readonly toolDiscovery?: true;
  readonly issuers?: readonly string[];
  readonly recipient?:
    | { readonly mode: "manual" }
    | { readonly mode: "mcp_discovery"; readonly serverUrl: string; readonly resource: string };
  readonly sources: readonly { readonly id: string; readonly name: string }[];
}

/** OCC verifies an existing Agent binding independently of caller-selectable Sources. */
export interface SavedAgentPluginCredentialSlot extends AgentPluginCredentialSlot {
  readonly boundSourceId?: string;
}

export interface PluginCatalogLink {
  readonly label: string;
  readonly url: string;
}

export interface PluginCatalogEntry {
  readonly id: string;
  readonly name: string;
  /** Display only. Never part of a plugin selection or release pin. */
  readonly sourceLabel?: string;
  readonly remoteId?: string;
  readonly description?: string;
  /** Public HTTPS presentation image; may expire and is never selection state. */
  readonly logoUrl?: string;
  readonly websiteUrl?: string;
  readonly privacyPolicyUrl?: string;
  readonly termsOfServiceUrl?: string;
  readonly available?: boolean;
  readonly unavailableReason?: string;
  readonly unavailableHelp?: PluginCatalogLink;
  readonly selectableWithoutTools?: boolean;
  readonly policyScope?: "enablement_only";
  readonly tools: readonly PluginToolCatalogEntry[] | null;
}

export interface PluginCatalogPage {
  readonly plugins: readonly PluginCatalogEntry[];
  readonly nextCursor: string | null;
  readonly setup?: { readonly message: string; readonly links: readonly PluginCatalogLink[] };
  /** OCC adds caller-visible credential choices when browsing a Namespace catalog. */
  readonly credentialSlots?: readonly AgentPluginCredentialSlot[];
}

export function isManagedPluginId(id: string) {
  // Native OpenClaw entries also accept the prefix, but have no release version.
  return id.startsWith("occ-plugin:") && id.includes("@");
}

/** The directory and Agent picker add these display fields only when reading the catalog. */
export type PluginCatalogRelease = PluginRelease & {
  readonly sourceLabel?: string;
  readonly logo?: string;
};

export function managedPluginEntry(release: PluginCatalogRelease): PluginCatalogEntry {
  const { id, name, description, skills, mcpServers } = release;
  return {
    id,
    name: release.displayName ?? name,
    ...(release.sourceLabel && { sourceLabel: release.sourceLabel }),
    ...(description !== undefined && { description }),
    ...(mcpServers.length === 0 && { policyScope: "enablement_only" as const }),
    selectableWithoutTools: skills.length > 0,
    tools: [],
  };
}

export function managedCatalogEntries(releases: readonly PluginCatalogRelease[], query?: string) {
  const q = query?.toLowerCase() ?? "";
  return releases
    .map(managedPluginEntry)
    .filter(({ id, name, description, sourceLabel }) =>
      [id, name, description, sourceLabel].some((value) => value?.toLowerCase().includes(q)),
    );
}

export interface PluginRevisionState {
  /** Compact metadata only. Full skill content stays in the immutable Namespace release. */
  readonly importedReleases?: PluginReleaseMap;
  readonly driver: PluginDriverIdentity;
  readonly plugins: PluginDesiredState;
}

export type PluginValidationFailure = (message: string) => never;

const PLUGIN_SCHEMA_REFS = {
  PluginApprovers: PluginApproversSchema,
  PluginDriverIdentity: PluginDriverIdentitySchema,
  PluginToolPolicy: PluginToolPolicySchema,
  PluginToolDefaults: PluginToolDefaultsSchema,
  PluginDesiredSelection: PluginDesiredSelectionSchema,
  PluginDesiredState: PluginDesiredStateSchema,
};

export function normalizePluginApprovers(
  approvers: unknown,
  fail: PluginValidationFailure,
): PluginApprovers | undefined {
  if (approvers === undefined) {
    return undefined;
  }
  if (!validPluginApprovers(approvers)) {
    return fail("Agent plugin approvers are invalid.");
  }
  return immutableCopy(approvers as PluginApprovers);
}

export function validPluginApprovers(approvers: unknown): approvers is PluginApprovers | undefined {
  return approvers === undefined || Check(PLUGIN_SCHEMA_REFS, PluginApproversSchema, approvers);
}

export function validPluginDriverIdentity(value: unknown): value is PluginDriverIdentity {
  if (!Check(PLUGIN_SCHEMA_REFS, PluginDriverIdentitySchema, value)) {
    return false;
  }
  const driver = value as PluginDriverIdentity;
  return isNonEmptyString(driver.id) && isNonEmptyString(driver.implementation);
}

export function normalizePluginDesiredState(
  plugins: unknown,
  fail: PluginValidationFailure,
): PluginDesiredState | undefined {
  if (plugins === undefined) {
    return undefined;
  }
  if (!Check(PLUGIN_SCHEMA_REFS, PluginDesiredStateSchema, plugins)) {
    return fail("Agent plugin selections are invalid.");
  }
  return immutableCopy(plugins as PluginDesiredState);
}

const pluginRevision = Type.Object(
  {
    driver: PluginDriverIdentitySchema,
    plugins: PluginDesiredStateSchema,
    importedReleases: Type.Optional(Type.Record(Type.String(), PluginReleaseSchema)),
  },
  { additionalProperties: false },
);

export function validPluginRevisionState(value: unknown): value is PluginRevisionState | undefined {
  if (value === undefined) {
    return true;
  }
  if (!Check(PLUGIN_SCHEMA_REFS, pluginRevision, value)) {
    return false;
  }
  const { driver, plugins, importedReleases = {} } = value as PluginRevisionState;
  if (!isNonEmptyString(driver.id) || !isNonEmptyString(driver.implementation)) {
    return false;
  }
  return Object.entries(importedReleases).every(([id, release]) => {
    if (!plugins[id]?.enabled || id !== release.id || id !== publishedPluginId(release)) {
      return false;
    }
    const names = release.mcpServers.map((server) => server.name);
    return new Set(names).size === names.length;
  });
}

/**
 * The Harness a bundled Plugin Driver's runtime artifacts run in, or undefined when the pair
 * is supported (or the Driver is not bundled). Compute refuses any other pair when it prepares
 * a revision; OCC applies the same rule at Agent save, provisioning and deployment, before a
 * dedicated deployment stops the running revision.
 */
export const OPENCLAW_PLUGIN_DRIVER_IMPLEMENTATION = "occ/openclaw-plugin";
export const CODEX_PLUGIN_DRIVER_IMPLEMENTATION = "occ/codex-plugin";

export function pluginRuntimeHarnessRequirement(
  implementation: string,
  harness: Readonly<Pick<RevisionHarnessDescriptor, "id" | "mode">>,
): string | undefined {
  if (implementation === CODEX_PLUGIN_DRIVER_IMPLEMENTATION) {
    return harness.id === "codex" && harness.mode === "dedicated"
      ? undefined
      : "a dedicated Codex Harness";
  }
  if (implementation === OPENCLAW_PLUGIN_DRIVER_IMPLEMENTATION) {
    return harness.id === "openclaw" &&
      (harness.mode === "embedded" || harness.mode === "dedicated")
      ? undefined
      : "an OpenClaw Harness";
  }
  return undefined;
}

/** Dedicated Codex reaches the repository credential broker through its Harness network proxy. */
export function codexProxiesRepositoryBroker(
  harness: Readonly<Pick<RevisionHarnessDescriptor, "id" | "mode">>,
): boolean {
  return harness.id === "codex" && harness.mode === "dedicated";
}

const CODEX_NETWORK_PROXY_SETTING = "plugins.entries.codex.config.appServer.networkProxy";

/**
 * The Codex network proxy domain decisions of a Configuration whose Harness reaches the
 * repository credential broker through that proxy, or the refusal of a setting that blocks the
 * broker. Compute applies it when it prepares a revision, with the broker host from the prepared
 * material. OCC applies it without the host at Agent save, provisioning and deployment, before a
 * dedicated deployment stops the running revision (finding 2350).
 */
export function codexRepositoryBrokerNetworkProxy(
  configuration: unknown,
  brokerHost?: string,
): { readonly domains: Readonly<Record<string, "allow" | "deny">> } | { readonly refusal: string } {
  const refuse = (setting: string, problem: string, change: string) => ({
    refusal: `Configuration setting ${CODEX_NETWORK_PROXY_SETTING}.${setting} ${problem}, so Codex cannot reach the repository credential broker. ${change}, or remove the repository bindings.`,
  });
  const appServer = asRecord(
    asRecord(asRecord(asRecord(asRecord(configuration)?.plugins)?.entries)?.codex)?.config,
  )?.appServer;
  const policy = asRecord(asRecord(appServer)?.networkProxy);
  if (policy?.enabled === false) {
    return refuse("enabled", "is false", "Set it to true or delete it");
  }
  if (policy?.mode !== undefined && policy.mode !== "limited" && policy.mode !== "full") {
    return refuse("mode", 'is not "limited" or "full"', "Set it to one of those or delete it");
  }
  if (policy?.allowLocalBinding !== undefined && typeof policy.allowLocalBinding !== "boolean") {
    return refuse(
      "allowLocalBinding",
      "is not true or false",
      "Set it to true or false or delete it",
    );
  }
  const domainsInput = policy?.domains === undefined ? undefined : asRecord(policy.domains);
  if (policy?.domains !== undefined && domainsInput === undefined) {
    return refuse("domains", "is not an object", 'Map each host to "allow" or "deny"');
  }
  const domains: Record<string, "allow" | "deny"> = {};
  for (const [entry, decision] of Object.entries(domainsInput ?? {})) {
    if (decision !== "allow" && decision !== "deny") {
      return refuse(
        "domains",
        'maps a host to neither "allow" nor "deny"',
        'Set each host to "allow" or "deny"',
      );
    }
    const host = entry.trim().toLowerCase();
    if (host.length === 0) {
      return refuse("domains", "has an empty host", "Delete that entry");
    }
    // A deny of a host wins over an allow of the same host in another spelling.
    domains[host] = domains[host] === "deny" || decision === "deny" ? "deny" : "allow";
  }
  if (brokerHost !== undefined && domains[brokerHost] === "deny") {
    // The text leaves out the host: the worker drops a preparation failure message over 256
    // characters, and a Namespace name can make the host long.
    return refuse("domains", "denies the repository credential broker's host", "Delete that deny");
  }
  return { domains };
}

export interface Configuration extends Scope {
  readonly id: string;
  readonly namespaceId: string;
  readonly kind: ConfigurationKind;
  readonly generation: number;
  readonly values: OpenClawConfigurationDocument;
  readonly secretBindings?: SecretBindings;
  readonly createdAt: string;
}

export interface ConfigurationReference extends Scope {
  readonly id: string;
  readonly namespaceId: string;
}

export interface ServiceAccount extends Scope {
  readonly id: string;
  readonly namespaceId: string;
  readonly name: string;
  readonly credentialSourceId?: string;
}

export type AgentDesiredRuntimeState = "running" | "stopped";

/**
 * `deleting` is a terminal transition: the Agent row is removed once teardown
 * succeeds, so there is no `deleted` status and no tombstone to observe.
 */
export type AgentStatus = "active" | "deleting";
export interface Agent extends Scope {
  /** Upstream proxy for Gateway channel traffic on future deployments. */
  readonly networkProxy?: AgentNetworkProxy;
  /** Installation provider selected for future deployments. */
  readonly modelProviderId?: string;
  readonly sandboxPolicyEditing?: boolean;
  readonly id: string;
  readonly namespaceId: string;
  readonly name: string;
  readonly desiredRuntimeState: AgentDesiredRuntimeState;
  readonly status: AgentStatus;
  readonly configurationId: string;
  readonly backendId: BackendRef;
  readonly harnessAuth: HarnessAuthBinding | null;
  readonly credentialSources?: readonly AgentCredentialSourceBinding[];
  readonly executionMode: HarnessExecutionMode;
  /** Desired Gateway administration mode; each deployment snapshots the selected value. */
  readonly gatewayManagedMode: boolean;
  /** Driver that admitted the nonempty plugin selection. */
  readonly pluginDriver?: PluginDriverIdentity;
  readonly plugins?: PluginDesiredState;
  readonly pluginApprovers?: PluginApprovers;
  readonly repositoryAccess?: RepositoryAccess;
  readonly servicePrincipalId: string;
  readonly activeRevisionId?: string;
  readonly createdAt: string;
}

/** Browsing failures never stand in for an empty or deployable configuration. */
export interface ConfigurationReadError {
  readonly code: "SAVED_CONFIGURATION_UNREADABLE";
  readonly field:
    | "plugins"
    | "pluginApprovers"
    | "repositoryAccess"
    | "networkProxy"
    | "harnessAuth"
    | "credentialSources"
    | "secretBindings"
    | "repositoryCredentials"
    | "configuration";
}

export type AgentMetadata = Omit<
  Agent,
  | "pluginDriver"
  | "plugins"
  | "pluginApprovers"
  | "repositoryAccess"
  | "networkProxy"
  | "harnessAuth"
  | "credentialSources"
>;

export type AgentRead =
  Agent | (AgentMetadata & { readonly configurationReadError: ConfigurationReadError });

export interface InstallationDeploymentInventoryAgent {
  readonly id: string;
  readonly status: AgentStatus;
  readonly desiredRuntimeState: AgentDesiredRuntimeState;
  readonly executionMode: HarnessExecutionMode;
  readonly activeRevisionId?: string;
  readonly deploymentInProgress: boolean;
  readonly repositoryWorkerRestart?: RepositoryWorkerRestartDisposition;
}

export interface InstallationDeploymentInventoryNamespace {
  readonly id: string;
  readonly status: NamespaceStatus;
  readonly agents: readonly InstallationDeploymentInventoryAgent[];
}

export interface InstallationDeploymentInventory {
  readonly installationId: string;
  readonly namespaces: readonly InstallationDeploymentInventoryNamespace[];
}

export interface HarnessDescriptor {
  readonly id: string;
  readonly version: string;
}

export interface RevisionHarnessDescriptor extends HarnessDescriptor {
  /** Catalog identity at admission; execution uses the saved settings below. */
  readonly modelProviderId?: string;
  readonly mode: HarnessExecutionMode;
  /** Requested settings, normalized by the selected Compute Driver. */
  readonly overrides?: Readonly<Record<string, unknown>>;
  /** Resolved once at admission; execution must not reconstruct these from defaults. */
  readonly configuration?: Readonly<Record<string, unknown>>;
}

export interface AgentRevision extends Scope {
  /** Gateway channel proxy selection saved for this deployment. */
  readonly networkProxy?: AgentNetworkProxy;
  /** Private selected owner for this revision's upstream proxy Source. */
  readonly networkProxyTokenServiceInstanceId?: string;
  readonly executionAdmission: ExecutionAdmission;
  readonly egressPlan?: ProxyPlan;
  /** Immutable staged credential and network authority for this revision's selected Proxy. */
  readonly credentialDeployment?: DeploymentPolicy & {
    readonly driver: DriverRegistrationRef;
    readonly proxyDriverId: string;
  };
  readonly id: string;
  readonly namespaceId: string;
  readonly agentId: string;
  readonly revision: number;
  readonly backendId: BackendRef;
  readonly configurationId: string;
  readonly configurationKind: ConfigurationKind;
  readonly configurationGeneration: number;
  readonly configuration: OpenClawConfigurationDocument;
  /** Explicit opt-in for this deployment, independent of the editable Agent. */
  readonly development: boolean;
  readonly gatewayManagedMode: boolean;
  readonly harness: RevisionHarnessDescriptor & {
    readonly overrides: Readonly<Record<string, unknown>>;
    readonly configuration: Readonly<Record<string, unknown>>;
  };
  readonly compute: {
    readonly id: string;
    readonly implementation: string;
    /** Private, immutable admission state owned by the selected Compute Driver. */
    readonly admission?: string;
    /** Optional private runtime inputs; separate from authority admission for older readers. */
    readonly runtimeInputs?: string;
    /** Private Compute-owned admission for this revision's Gateway channel proxy. */
    readonly networkProxyAdmission?: string;
  };
  readonly sandboxDriverId?: string;
  readonly sandboxPolicy?: SandboxPolicySnapshot;
  readonly secretBindings?: SecretBindings;
  /** Private selected owner for this revision's Gateway Source bindings. */
  readonly gatewayTokenServiceInstanceId?: string;
  readonly plugins?: PluginRevisionState;
  readonly pluginApprovers?: PluginApprovers;
  readonly repositoryCredentials?: RepositoryRevisionState | SourceBackedRepositoryRevisionState;
  readonly harnessAuth: HarnessAuthSnapshot;
  readonly credentialSources?: readonly CredentialSourceSnapshot[];
  readonly servicePrincipalId: string;
  readonly createdAt: string;
}

/** Minimal immutable admission receipt; contains no snapshot or caller intent. */
export interface FirstDeploymentReceipt {
  readonly revisionId: string;
  readonly namespaceId: string;
  readonly agentId: string;
  readonly configurationId: string;
  readonly configurationGeneration: number;
  readonly createdAt: string;
}

export type AgentRevisionMetadata = Pick<
  AgentRevision,
  "id" | "namespaceId" | "agentId" | "revision" | "backendId" | "development" | "createdAt"
>;

/**
 * Revision metadata, its Harness descriptor and any recorded Harness settings. List routes
 * return this projection without decoding the full admitted snapshot.
 */
export type AgentRevisionSummary = AgentRevisionMetadata &
  Pick<AgentRevision, "configurationId" | "configurationGeneration" | "networkProxy"> & {
    readonly harness: RevisionHarnessDescriptor;
  };

/** One page of revision summaries, newest first, and the revision number the next page starts below. */
export interface AgentRevisionSummaryPage {
  readonly revisions: readonly Readonly<AgentRevisionSummary>[];
  /** Revisions numbered below this one remain; undefined on the last page. */
  readonly nextBefore?: number;
}

export type AgentRevisionRead =
  | AgentRevision
  | (AgentRevisionMetadata & { readonly configurationReadError: ConfigurationReadError });

export function freezeAgentRevision(revision: AgentRevision): Readonly<AgentRevision> {
  return Object.freeze({
    ...revision,
    executionAdmission: immutableCopy(revision.executionAdmission),
    ...(revision.egressPlan === undefined
      ? {}
      : { egressPlan: immutableCopy(revision.egressPlan) }),
    ...(revision.credentialDeployment === undefined
      ? {}
      : { credentialDeployment: immutableCopy(revision.credentialDeployment) }),
    configuration: immutableCopy(revision.configuration),
    ...(revision.sandboxPolicy === undefined
      ? {}
      : { sandboxPolicy: immutableCopy(revision.sandboxPolicy) }),
    ...(revision.networkProxy === undefined
      ? {}
      : { networkProxy: immutableCopy(revision.networkProxy) }),
    ...(revision.secretBindings === undefined
      ? {}
      : { secretBindings: immutableCopy(revision.secretBindings) }),
    ...(revision.plugins === undefined ? {} : { plugins: immutableCopy(revision.plugins) }),
    ...(revision.pluginApprovers === undefined
      ? {}
      : { pluginApprovers: immutableCopy(revision.pluginApprovers) }),
    ...(revision.repositoryCredentials === undefined
      ? {}
      : { repositoryCredentials: immutableCopy(revision.repositoryCredentials) }),
    harness: immutableCopy(revision.harness),
    compute: Object.freeze({ ...revision.compute }),
    harnessAuth: immutableCopy(revision.harnessAuth),
    ...(revision.credentialSources === undefined
      ? {}
      : { credentialSources: immutableCopy(revision.credentialSources) }),
  });
}

export type IdentityKind = "principal" | "service_principal";

export interface Principal extends Scope {
  readonly id: string;
  readonly kind: "principal";
  readonly namespaceId?: never;
  readonly issuer: string;
  readonly subject: string;
}

export interface ServicePrincipal extends Scope {
  readonly id: string;
  readonly kind: "service_principal";
  readonly namespaceId?: string;
  readonly agentId?: string;
}

export type Identity = Principal | ServicePrincipal;

/**
 * `read_logs` delegates reading an Agent's runtime log text without `administer`.
 * No action implies another.
 */
export const PERMISSION_ACTIONS = Object.freeze([
  "create",
  "read",
  "update",
  "delete",
  "deploy",
  "operate",
  "administer",
  "read_logs",
  "manage_policy",
  "read_audit",
  "publish_plugins",
  "read_audit_content",
  "delete_audit",
] as const);

export type PermissionAction = (typeof PERMISSION_ACTIONS)[number];

/**
 * The actions some platform operation checks for each resource kind (the per-kind table in
 * docs/reference/cheatsheets/permissions.md). A Permission outside this table grants nothing,
 * so Namespace Role writes refuse it.
 */
export const SUPPORTED_PERMISSION_ACTIONS: Readonly<
  Record<ResourceKind, readonly PermissionAction[]>
> = Object.freeze({
  installation: Object.freeze(["read", "administer"] as const),
  namespace: Object.freeze(["create", "read", "delete", "publish_plugins"] as const),
  configuration: Object.freeze(["create", "read", "update", "delete"] as const),
  preset: Object.freeze(["create", "read", "update", "delete"] as const),
  service_account: Object.freeze(["create", "read", "update", "delete"] as const),
  credential_source: Object.freeze(["create", "read", "update", "delete", "operate"] as const),
  sandbox_policy: Object.freeze(["read", "update"] as const),
  agent: Object.freeze([
    "create",
    "read",
    "update",
    "delete",
    "deploy",
    "operate",
    "administer",
    "read_logs",
    "manage_policy",
    "read_audit",
    "read_audit_content",
    "delete_audit",
  ] as const),
  agent_revision: Object.freeze(["read"] as const),
});

/** Only these operations on a Namespace itself can be delegated by a Namespace Role. */
export function namespaceRoleMayGrant(permission: Readonly<Permission>): boolean {
  return (
    permission.resourceKind !== "namespace" ||
    permission.action === "read" ||
    permission.action === "publish_plugins"
  );
}

export function isSupportedPermission(permission: Readonly<Permission>): boolean {
  return SUPPORTED_PERMISSION_ACTIONS[permission.resourceKind].includes(permission.action);
}

export interface Permission {
  readonly action: PermissionAction;
  readonly resourceKind: ResourceKind;
}

export interface Role extends Scope {
  readonly id: string;
  readonly namespaceId?: string;
  readonly name?: string;
  readonly permissions: readonly Permission[];
}

/**
 * ID prefixes of the Roles, Groups, and Group bindings that OCC writes from the Installation
 * `iam` configuration (RFC-0026). OCC adds, changes, and deletes only rows with these prefixes
 * when the configuration changes.
 */
export const CONFIGURED_IAM_ID_PREFIXES = Object.freeze({
  role: "role_config_",
  group: "group_config_",
  binding: "binding_config_",
} as const);

export function isConfiguredRoleId(roleId: string): boolean {
  return roleId.startsWith(CONFIGURED_IAM_ID_PREFIXES.role);
}

export interface Group extends Scope {
  readonly id: string;
  readonly namespaceId?: string;
  readonly name: string;
}

export interface GroupMembership extends Scope {
  readonly namespaceId?: string;
  readonly groupId: string;
  readonly principalId: string;
}

export type AccessBindingSubjectKind = "identity" | "group";

export interface AccessBinding extends Scope {
  readonly id: string;
  readonly namespaceId?: string;
  readonly subjectKind: AccessBindingSubjectKind;
  readonly subjectId: string;
  readonly roleId: string;
  readonly resourceKind?: ResourceKind;
  readonly resourceId?: string;
}

export interface Restriction extends Scope {
  readonly id: string;
  readonly namespaceId?: string;
  readonly action: PermissionAction;
  readonly resourceKind: ResourceKind;
  readonly resourceId?: string;
  readonly effect: "deny";
}

/** Resource kinds that belong to one Agent, so an exact binding on that Agent applies to them. */
export const AGENT_CHILD_RESOURCE_KINDS = Object.freeze([
  "agent_revision",
  "sandbox_policy",
] as const);

export interface AuthorizationRequest {
  readonly principalId: string;
  readonly action: PermissionAction;
  readonly resource: ResourceRef;
  /**
   * The Agent that owns an `agent_revision` or `sandbox_policy` resource, supplied by OCC from
   * stored state. An exact binding on this Agent also applies its Role's permissions for the
   * requested kind. Absent for every other kind.
   */
  readonly parentAgentId?: string;
}

/** Asks whether one identity already holds every grant of another identity. */
export interface IdentityAccessCoverageRequest {
  readonly principalId: string;
  readonly targetIdentityId: string;
}

export interface AuthorizationDecision {
  readonly allowed: boolean;
  readonly reason: string;
  readonly driverId: string;
  readonly evidence: AuthorizationEvidence;
}

export interface AuthorizationEvidence {
  readonly identityId?: string;
  readonly groupIds: readonly string[];
  readonly bindingIds: readonly string[];
  readonly roleIds: readonly string[];
  readonly restrictionIds: readonly string[];
}

export type IdentityLookup = Scope &
  (
    | { readonly issuer: string; readonly subject: string; readonly servicePrincipalId?: never }
    // Supplied only after credential verification or authorized credential management.
    | { readonly servicePrincipalId: string; readonly issuer?: never; readonly subject?: never }
  );

/** `access` records an audited read, such as viewing or downloading runtime log text. */
export type AuditEventKind =
  "bootstrap" | "mutation" | "access" | "authorization_denial" | "api_request" | "runtime_activity";

export type AuditOutcome = "success" | "denied" | "failure";

export const API_REQUEST_AUDIT_ACTIONS = {
  admitted: "openclaw.api.request.admitted",
  result: "openclaw.api.request.result",
} as const;

export const CONTROLLER_WORK_AUDIT_ACTIONS = {
  queued: "openclaw.controller_work.queued",
  claimed: "openclaw.controller_work.claimed",
  deferred: "openclaw.controller_work.deferred",
  completed: "openclaw.controller_work.completed",
  provisioningCancelled: "openclaw.agents.provision.cancelled",
} as const;

export type ApiRequestAuditObservation =
  | { readonly action: typeof API_REQUEST_AUDIT_ACTIONS.admitted; readonly outcome: "success" }
  | {
      readonly action: typeof API_REQUEST_AUDIT_ACTIONS.result;
      readonly outcome: AuditOutcome;
      readonly statusCode: number;
      /** The exact resource returned by a successful, authorized read. */
      readonly readTarget?: ResourceRef;
      readonly reasonCode?: "COMMIT_OUTCOME_UNKNOWN" | "PERMISSION_CHECK_UNAVAILABLE";
    };

// Historical evidence retains the original resource kind after its API retires.
interface AuditResource extends Scope {
  readonly id: string;
  readonly kind: ResourceKind | "secret";
}

export interface AuditEvent extends Scope {
  readonly id: string;
  readonly installationId: string;
  readonly namespaceId?: string;
  readonly occurredAt: string;
  readonly kind: AuditEventKind;
  readonly actorId: string;
  readonly schemaVersion?: number;
  readonly source?: "occ" | RuntimeAuditSource;
  readonly requestId?: string;
  readonly admissionDecisionId?: string;
  readonly actor?: {
    readonly principalId?: string;
    readonly id?: string;
    readonly kind?: IdentityKind;
    readonly issuer?: string;
    readonly subject?: string;
    readonly unresolved?: true;
  };
  readonly action: string;
  readonly resource: AuditResource;
  readonly iamDriverId?: string;
  readonly authorization?: Omit<AuthorizationRequest, "resource"> & {
    readonly resource: AuditResource;
  };
  readonly decisionReason?: string;
  readonly reasonCode?: string;
  readonly outcome: AuditOutcome;
  readonly details?: Readonly<Record<string, unknown>>;
  /** Descriptors only; protected payloads are stored and authorized separately. */
  readonly content?: readonly AuditContentDescriptor[];
}

export {
  AGENT_AUDIT_ACTIONS,
  AUDIT_CONTENT_KINDS,
  MAX_AUDIT_CONTENT_RETENTION_DAYS,
  AuditContentDescriptorSchema,
  InstallationAuditCapturePolicySchema,
  NamespaceAuditCapturePolicySchema,
} from "./audit-content.ts";
export type {
  AgentAuditAction,
  AuditContentDescriptor,
  AuditContentKind,
  InstallationAuditCapturePolicy,
  NamespaceAuditCapturePolicy,
} from "./audit-content.ts";

export {
  RUNTIME_AUDIT_ACTIONS,
  RUNTIME_AUDIT_MESSAGE_LINK_VALUES,
  RuntimeAuditObservationSchema,
  GatewayRuntimeObservationSchema,
  projectRuntimeAgentAuditDetails,
} from "./runtime-audit.ts";
export type {
  RuntimeAuditObservation,
  RuntimeAuditSource,
  GatewayRuntimeObservation,
} from "./runtime-audit.ts";

export { DRIVER_CAPABILITIES, isDriverCapability } from "./drivers/index.ts";
export type {
  DriverCapability,
  Driver,
  DriverByCapability,
  DriverRegistration,
  DriverRegistrationRef,
  SelectedDriverRegistration,
  DriverImplementation,
} from "./drivers/index.ts";
export type {
  IAMDriver,
  IAMPolicyReadRepository,
  IAMPolicyRepository,
  IAMPolicyReadContext,
  IAMPolicyManagementContext,
  ManagedIAMResourceKind,
  IAMManagedRoleInput,
  IAMManagedAccessBindingInput,
  IAMManagedServicePrincipalInput,
  IAMOwnerBindingInput,
  IAMConfiguredPolicy,
  IAMConfiguredPolicyInput,
  IAMConfiguredPolicyChanges,
} from "./drivers/iam/index.ts";
export type { ServiceAccountDriver } from "./drivers/service-account/index.ts";
export type { PrivateSecretRef, SecretDriver } from "./drivers/secret/index.ts";
export type {
  CredentialSourceAttachment,
  ExternalChatgptAuth,
  HarnessExecutionModeSupport,
  SandboxDriver,
  SandboxNetworkPolicyScope,
  SandboxRepositoryAccess,
  KubernetesNamespacedResource,
  SandboxWorkspaceMount,
  SandboxEnvironmentVariable,
  SandboxWorkloadFile,
  SandboxWorkloadIdentity,
  HarnessRetainedDirectory,
  HarnessLaunchDescription,
  HarnessWorkloadRequirements,
  SandboxResourceRef,
  SandboxHarnessEndpoint,
  SandboxNamespaceContext,
  SandboxHarnessContext,
  SandboxHarnessWithdrawalContext,
  SandboxHarnessStatusContext,
  SandboxHarnessStatus,
  SandboxHarnessLostCode,
  SandboxHarnessRestart,
  SandboxHarnessObservation,
} from "./drivers/sandbox/index.ts";
export {
  canonicalPluginPackageContent,
  pluginReleaseSummary,
  publishedPluginId,
  PluginPackageInspectionError,
} from "./drivers/plugin/import-package.ts";
export type {
  ImportedPluginSkill,
  ImportedMcpServer,
  PluginRelease,
  PluginReleaseMap,
  PluginPresentation,
  ReleaseSkill,
  InspectedPluginPackage,
} from "./drivers/plugin/import-package.ts";
export type {
  PluginDriver,
  PluginDriverContext,
  PluginDiscoveryAuthentication,
  PluginCatalogKind,
} from "./drivers/plugin/index.ts";
export type {
  ChannelDriver,
  ChannelDirectoryLookupInput,
  ChannelDirectoryResult,
  ChannelCredentialReader,
  ChannelProviderDriver,
} from "./drivers/channel/index.ts";
export type {
  RepositoryWorkerRestartDisposition,
  ComputeDriver,
  CredentialAttachmentStatus,
  AgentChatCompletionsEndpoint,
  AgentChatCompletionsResolution,
  ComputeRevisionContext,
  WorkloadLaunchContext,
  ComputeLifecycleHooks,
  PluginDeploymentWarning,
  RuntimeFailureCause,
  RuntimeFailureEvidence,
  ComputePendingReason,
  ComputeReadiness,
  ComputePrepareRevisionFailureDiagnostic,
  ComputeAgentBinding,
  ComputeAgentProvisioningInput,
  ComputeAgentProvisioningCapabilities,
  AgentRuntimeCredentialsInput,
  AgentRuntimeCredentialStatus,
  RuntimeDiagnosticState,
  RuntimeDiagnosticCheck,
  AgentDeploymentDiagnostics,
  ComputeAgentRevisionBinding,
  RuntimeImage,
  ComputePreflightWarning,
  ComputePreflightResult,
} from "./drivers/compute/index.ts";
export type {
  ConfigurationDriver,
  ConfigurationValidationOptions,
} from "./drivers/configuration/index.ts";

export type JSONSchema = Readonly<Record<string, unknown>>;

export {
  DIRECT_CREDENTIAL_ENVIRONMENT_MAX_LENGTH,
  DIRECT_CREDENTIAL_ENVIRONMENT_PATTERN,
  isAllowedDirectCredentialEnvironment,
  isAllowedSecretBindingDestination,
  normalizeSecretBindings,
} from "./secret-bindings.ts";
export {
  isOpenClawBlockedEnvironmentVariable,
  normalizeOpenClawConfigEnvironmentKey,
} from "./openclaw-host-env-policy.ts";

export * from "./api/common.ts";
export {
  AGENT_AUDIT_PAGE_LIMIT,
  AGENT_AUDIT_PROJECTION_VERSION,
  AGENT_AUDIT_LATEST_PROJECTION_VERSION,
  projectGenericAgentAuditDetails,
  AgentAuditContentResponse,
  AgentAuditDeletionResponse,
  AGENT_HTTP_CHAT_AUDIT_ACTIONS,
  AGENT_LIFECYCLE_AUDIT_ACTIONS,
  projectAgentHttpChatAuditDetails,
  projectAgentLifecycleAuditDetails,
  type AgentAuditEntry,
  isAgentAuditMessageLink,
  AGENT_AUDIT_MESSAGE_BYTES,
  type AgentAuditLinkedTurn,
  type AgentAuditMessageLink,
  type AgentAuditMessage,
  type AgentAuditPage,
  type AgentAuditQuery,
} from "./api/agent-audit.ts";
export {
  ConnectionTemplateSchema,
  CreateConnectionTemplateBody,
  OAuthConnectionTemplateVersionSchema,
  StaticKeyConnectionTemplateVersionSchema,
  AdminConnectionTemplateSchema,
  InferenceTemplateVersionSchema,
} from "./api/connection-templates.ts";
export { ModelProviderSchema, ModelProviderModelSchema } from "./api/model-providers.ts";
export {
  RegisterGitHubAppTokenServiceSourceBody,
  RegisterInferenceTokenServiceSourceBody,
  RegisterTokenServiceSourceBody,
  UpdateTokenServiceSourceBody,
} from "./api/token-service-sources.ts";
export {
  PushAgentCredentialsBody,
  PushAgentCredentialsResponse,
} from "./api/agent-credential-push.ts";
export {
  AgentAutomationParams,
  CreateAgentAutomationBody,
  UpdateAgentAutomationBody,
  DeleteAgentAutomationQuery,
  AgentAutomationPageQuery,
  AgentAutomationResponse,
} from "./api/agent-automations.ts";
export * from "./api/resources.ts";
export * from "./api/routes.ts";
export {
  ScimConfigurationStatusSchema,
  ScimConfigurationMutationSchema,
  ScimConfigurationMutationResultSchema,
  ScimTokenResultSchema,
} from "./api/scim.ts";
export type {
  ScimConfigurationStatus,
  ScimConfigurationAvailability,
  ScimConfigurationMutation,
  ScimConfigurationMutationResult,
  ScimTokenResult,
} from "./api/scim.ts";

export {
  embeddedModelSourceAuth,
  normalizeHarnessAuthBinding,
  harnessAuthBindingFromSnapshot,
  startupModelSourceAuth,
  startupCodexLogin,
  isServiceAccountHarnessAuth,
} from "./harness-auth.ts";

export type {
  Preset,
  PresetSummary,
  PresetTemplate,
  PresetDraftTemplate,
  PresetDraftDefinition,
  PresetLaunchSettings,
  PresetVariable,
} from "./presets.ts";
export { normalizePresetTemplate, validateInstallationPresetTemplate } from "./presets.ts";
export {
  PRESET_JSON_MAX_BYTES,
  PresetValidationError,
  renderPresetTemplate,
  validatePresetTemplate,
  presetTemplateDefaults,
  presetTemplateDefaultsWithPlaceholders,
  presetValueHasVariables,
  requiredPresetVariables,
} from "./preset-variables.mts";

export {
  CODEX_FAILURE_OUTPUT_CLASSES,
  CRASH_LOOP_CHECK,
  PROCESS_EXIT_ERROR_CODES,
  PROCESS_EXIT_MAX_STATUS,
  PROCESS_EXIT_SIGNALS,
  RUNTIME_COMPONENTS,
  RUNTIME_DIAGNOSTIC_CHECKS,
  RUNTIME_DIAGNOSTIC_CODES,
  RUNTIME_FAILURE_CHECKS,
  UNRECOGNIZED_RUNTIME_VALUE,
  WORKSPACE_SETUP_CHECK,
  WORKSPACE_SETUP_FAILED,
  WORKSPACE_SETUP_REFUSED,
} from "./runtime-failure.ts";

export type { InitialWorkspaceFiles, WorkspaceSetup } from "./workspace-setup.ts";
export { normalizeInitialWorkspaceFiles, normalizeWorkspaceDefaultsId } from "./workspace-setup.ts";
export {
  WORKSPACE_DEFAULTS,
  WORKSPACE_DEFAULTS_ID,
  WORKSPACE_DEFAULTS_VERSION,
} from "./workspace-defaults.ts";

export type {
  ProtectedRepositoryGitAuthority,
  RepositoryGitBinding,
  ProtectedRepositoryGitMaterial,
  ProtectedGitHubRepositoryMaterial,
  ProtectedGitHubInstallationMaterial,
  GitHubInstallationSendDecision,
  GitHubInstallationSendPermit,
  RepositoryGitInstallationFence,
  RepositoryGitMaterialVersion,
  RepositoryGitSendDecision,
  RepositoryGitAuthority,
  RepositoryGitOnlineAllow,
  RepositoryGitOnlineDecision,
  RepositoryGitSendPermit,
} from "./protected-repository-git.ts";

export type {
  NamespaceLifecycleFailure,
  NamespaceEnsureResult,
  NamespaceDeleteResult,
  NamespaceDeletionEligibility,
  NamespaceLifecycleContext,
  NamespaceLifecycleHooks,
  NamespaceLifecycleParticipant,
} from "./drivers/namespace-lifecycle.ts";

export type {
  CredentialClientPurpose,
  CredentialClientScope,
  TokenServiceClientScopes,
  OAuthClientSecretInstance,
  GitHubAppClientSecretInstance,
  CredentialClientSecretInstance,
  CredentialClientSecretRegistration,
  CredentialClientRecoveryMode,
  TokenServiceSourceInstance,
  SourceLifecycleConfig,
  SourceRegistrationInput,
  StaticSourceRegistrationInput,
  OAuthSourceRegistrationInput,
  GitHubAppSourceRegistrationInput,
  SourceUpdate,
  ResolvedCredential,
  CredentialRefreshStatus,
  SourceRefreshOperation,
  CredentialSourceDeviceAuthorization,
  TokenServiceDeviceAuthorizationContext,
  TokenServiceDeviceAuthorizationResult,
  TokenServiceDriver,
} from "./drivers/token-service/index.ts";

export {
  ANY_EXECUTABLE,
  credentialHeader,
  injectionRequestMatch,
  intersectCredentialRequests,
  requestCovered,
  validateInjectionRules,
} from "./deployment-request-match.ts";

export {
  credentialProxyRoutingDetails,
  networkGrantAdmissionDetails,
  sandboxNetworkGrantsWithinCeiling,
  validateDeploymentPolicy,
} from "./deployment-policy.ts";
export type {
  CredentialBindingAuthority,
  CredentialInjectionCapabilities,
  DeploymentPolicy,
  DeploymentPolicyValidationContext,
  NetworkPolicyCapabilities,
} from "./deployment-policy.ts";
export { pathCovered } from "./deployment-request-match.ts";
export { validRequestPath } from "./request-path.ts";

export { bindingUsesHeader, isNativeStagedRepositoryRevision } from "./credential-deployment.ts";
export type {
  CredentialInjectionRule,
  CredentialPresentation,
  CredentialProjection,
  DeploymentWorkloadRequirement,
  DeploymentRequestPolicy,
  DeploymentRequestMatch,
  NetworkAccessPolicy,
  CredentialInjectionPolicy,
  CredentialProxyRouting,
  CredentialDeploymentRef,
  CredentialDeploymentTarget,
  CredentialDeploymentConfiguration,
  CredentialDeploymentReadiness,
  DeploymentCredentialBinding,
} from "./credential-deployment.ts";

export type {
  PluginDeploymentTool,
  PluginDeploymentNetworkRequirement,
  PluginCredentialConnection,
  PluginDeploymentDescription,
  PluginDeploymentContract,
} from "./drivers/plugin/deployment.ts";

export { admitRepositoryNetworkPolicy } from "./repository-network-policy.ts";
export { admitSandboxRepositoryNetworkPolicy } from "./sandbox-policy.ts";

export type { SandboxDeploymentNetworkGrant } from "./sandbox-deployment-network.ts";
export {
  MAX_SANDBOX_DEPLOYMENT_NETWORK_GRANTS,
  deploymentNetworkDisjointFromCredentials,
  sandboxDeploymentNetworkRequests,
  validateSandboxDeploymentNetworkGrants,
} from "./sandbox-deployment-network.ts";

export type {
  AdminConnectionTemplate,
  InferenceConnectionTemplate,
} from "./connection-templates.ts";
export {
  resolveInferenceGrant,
  type InferenceGrant as InferenceClientGrant,
  type InferenceGrantRequest,
  type InferenceTemplateValues,
  type InferenceTemplateVersion,
} from "./inference-grant.ts";
