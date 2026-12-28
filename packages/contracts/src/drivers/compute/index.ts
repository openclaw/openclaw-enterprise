import type {
  NamespaceEnsureResult,
  NamespaceDeleteResult,
  NamespaceDeletionEligibility,
} from "../namespace-lifecycle.ts";
import type {
  CredentialDeploymentContext,
  ExecutionAdmissionRevision,
} from "../credential-proxy/index.ts";
import type { ConfigurationValidationOptions } from "../configuration/index.ts";
import type {
  CredentialDeploymentConfiguration,
  CredentialDeploymentReadiness,
  CredentialProjection,
} from "../../credential-deployment.ts";
import type { Driver, SelectedDriverRegistration } from "../index.ts";
import type {
  Agent,
  AgentNetworkProxy,
  AgentRevision,
  CredentialSource,
  HarnessAuthSnapshot,
  PlannedModelAuth,
  InspectedPluginPackage,
  HarnessExecutionMode,
  Namespace,
  ModelProviderSettings,
  OpenClawConfigurationDocument,
  ResolvedHarnessAuth,
  RevisionHarnessDescriptor,
  Scope,
  SourceProviderPresetId,
  SecretBindings,
} from "../../index.ts";
import type {
  RepositoryCredentialMaterialRef,
  RepositoryCredentialRuntimeBinding,
  RepositoryExecutionIdentity,
} from "../repo/index.ts";
import type {
  AgentRuntimeDescribeOptions,
  AgentRuntimeDescription,
  AgentRuntimeLogChunk,
  AgentRuntimeLogRequest,
} from "../../runtime-logs.ts";
import type { SandboxNamespaceContext, SandboxHarnessObservation } from "../sandbox/index.ts";
import type { WorkspaceSetup } from "../../workspace-setup.ts";

export interface AgentChatCompletionsEndpoint {
  readonly url: string;
  readonly model: string;
}

export type AgentChatCompletionsResolution =
  | ({ readonly status: "available" } & AgentChatCompletionsEndpoint)
  | { readonly status: "disabled" }
  | { readonly status: "unavailable" }
  | { readonly status: "unsupported" };

interface StartupCredential {
  authorize(signal: AbortSignal): Promise<void>;
  resolve(signal: AbortSignal): Promise<{ readonly value: string; readonly version: string }>;
}

/** Frozen restore binding. The reference is not a path, URL, or authorization. */
export interface ComputeInitialStateReference {
  readonly namespaceId: string;
  readonly agentId: string;
  readonly restoreId: string;
  readonly archiveDigest: string;
  readonly imageDigest: string;
  readonly workspaceManifestDigest: string;
}

/** OCC supplies the same immutable destination and owner on every preview operation. */
export interface ComputeImportPreviewOwner {
  readonly installationId: string;
  readonly namespaceId: string;
  readonly actorId: string;
  readonly previewId: string;
}
export interface ComputeImportPreviewTarget extends ComputeImportPreviewOwner {
  readonly name: string;
  readonly model: string;
  readonly sourceId: string;
  /** Fingerprint of the current authorized Source binding, never a secret or a bearer grant. */
  readonly sourceBindingDigest: string;
  readonly sandbox: Readonly<Pick<Driver, "id" | "implementation">>;
}
export interface ComputeImportPreviewReservation extends ComputeImportPreviewTarget {
  /** Stable opaque ID, not a path, URL, key or credential. */
  readonly restoreId: string;
  readonly imageDigest: string;
  readonly expiresAt: string;
  readonly stagingRetainedUntil: string;
  readonly maxUploadBytes: number;
}

export type ComputeImportPreviewFailure =
  | {
      readonly status: "refused";
      readonly reason:
        | "unavailable"
        | "capacity"
        | "quota"
        | "expired"
        | "changed"
        | "unsupported_layout"
        | "invalid_archive"
        | "incomplete_history";
    }
  | {
      readonly status: "refused";
      readonly reason: "version_mismatch";
      readonly sourceVersion: string;
      readonly targetVersion: string;
    };
export interface ComputeImportPreviewEvidence {
  readonly reservation: ComputeImportPreviewReservation;
  readonly archiveDigest: string;
  /** SHA-256 of UTF-8 canonical JSON of the full ordered inventory (recursively sorted object keys). */
  readonly inventoryDigest: string;
  readonly inventory: import("../../api/common.ts").GatewayImportInventory;
  readonly sourceReview: import("../../api/common.ts").GatewayImportSourceReview;
  readonly report: import("../../api/common.ts").GatewayImportReport;
  /** Only these enumerated preference values may enter the destination Configuration. */
  readonly preferences: {
    readonly thinkingDefault?:
      | "off"
      | "minimal"
      | "low"
      | "medium"
      | "high"
      | "xhigh"
      | "adaptive"
      | "max"
      | "ultra"
      | "persistent";
    readonly verboseDefault?: "off" | "on" | "full";
  };
}
export interface ComputeImportPreview {
  /**
   * Verify current protected custody, capacity for simultaneous copies, exact image, placement
   * and selected Sandbox handoff before any body read. Before any external effect durably
   * register cleanup under this owner. Reconcile it independently after crashes and until
   * writers, temporary copies and keys are verifiably gone. Never rely on the HTTP caller
   * or a later OCC transaction to record cleanup. Reject if this cannot be guaranteed.
   */
  reserve(
    target: ComputeImportPreviewTarget,
    signal: AbortSignal,
  ): Promise<
    { status: "ready"; reservation: ComputeImportPreviewReservation } | ComputeImportPreviewFailure
  >;
  /** Consume once with backpressure. Reauthorize before protected processing. Enforce retained
   * byte, expansion, entry and scratch limits in staging. Only return verified, pinned evidence. */
  stage(
    reservation: ComputeImportPreviewReservation,
    archive: AsyncIterable<Uint8Array>,
    authorize: () => Promise<void>,
    signal: AbortSignal,
  ): Promise<
    { status: "ready"; evidence: ComputeImportPreviewEvidence } | ComputeImportPreviewFailure
  >;
  /** Recheck pins, owner, Source binding, image, Sandbox and expiry without renewing custody. */
  read(
    target: ComputeImportPreviewTarget,
    pins: Readonly<
      Pick<
        ComputeImportPreviewReservation,
        "restoreId" | "imageDigest" | "expiresAt" | "stagingRetainedUntil"
      > & { archiveDigest: string; inventoryDigest: string }
    >,
    signal: AbortSignal,
  ): Promise<
    { status: "ready"; evidence: ComputeImportPreviewEvidence } | ComputeImportPreviewFailure
  >;
  /** Interrupt writers and request verified destruction even if reserve or stage lost its reply.
   * Idempotent; failure remains tracked for independent, audited retry by Compute. */
  discard(owner: ComputeImportPreviewOwner, signal: AbortSignal): Promise<void>;
}

export interface ComputeRevisionContext {
  /**
   * Refuse an unsupported import instead of starting an empty Gateway. On repair after
   * release, verifyOnly forbids using staging or initializing missing or replaced stores.
   */
  readonly initialState?: ComputeInitialStateReference & { readonly verifyOnly?: true };
  readonly authorizePlatform?: () => Promise<void>;
  readonly platform?: readonly import("../platform/index.ts").GatewayContribution[];
  /** One authorized static model value for the Dedicated Harness reader only. */
  readonly harnessStartupCredential?: StartupCredential;
  readonly dispatchStagedWrite?: CredentialDeploymentContext["dispatchStagedWrite"];
  readonly loadImportedPluginReleases?: () => Promise<
    Readonly<Record<string, InspectedPluginPackage>> | undefined
  >;
  /** Worker-owned authorization and resolution for exported Gateway startup credentials. */
  readonly gatewayStartupCredentials?: {
    authorize(signal: AbortSignal): Promise<void>;
    /** Compute names the provider variable only for an embedded model. Other names come from Configuration. */
    resolve(
      signal: AbortSignal,
      embeddedModelEnvironment?: string,
    ): Promise<
      Readonly<Record<string, { readonly value: string; readonly sourceVersion?: string }>>
    >;
  };
  /** Worker configures the exact staged target without exposing source resolution to Compute. */
  readonly configureCredentialDeployment?: (
    expected: CredentialDeploymentConfiguration,
    signal: AbortSignal,
  ) => Promise<{ readonly credentialProjections: readonly CredentialProjection[] }>;
  /** An active provider's maintenance pass may update its existing Harness only. */
  readonly existingHarnessOnly?: true;
  /** Verify the live Worker-owned grant and exact broker session immediately before releasing it. */
  readonly verifyRepositorySessionRelease?: (
    binding: RepositoryCredentialMaterialRef & { readonly deadlineWallMs: number },
  ) => Promise<void>;
  readonly workspaceSetup?: Readonly<WorkspaceSetup>;
  readonly harnessAuth: ResolvedHarnessAuth;
  /** Worker-owned Source access for the upstream proxy slot; never project it to Gateway. */
  readonly networkProxyCredential?: StartupCredential;
  readonly repositoryCredentials?: readonly RepositoryCredentialRuntimeBinding[];
}

export interface WorkloadLaunchContext {
  environment: Record<string, string>;
}

export interface ComputeLifecycleHooks {
  beforeWorkloadStart?(
    revision: Readonly<AgentRevision>,
    launch: WorkloadLaunchContext,
    signal: AbortSignal,
  ): Promise<void>;
  beforeWorkloadStop?(revision: Readonly<AgentRevision>, signal: AbortSignal): Promise<void>;
}

export interface PluginDeploymentWarning {
  readonly code: "PLUGIN_INSTALL_FAILED" | "PLUGIN_AUTH_REQUIRED";
  readonly pluginId: string;
}

/**
 * Why a runtime startup model check failed, classified by the runtime from a
 * closed vocabulary. It never carries native output, provider responses or
 * credentials: `detail` is a short token such as `exit-1` or `rate_limit`.
 */
export interface RuntimeFailureCause {
  readonly kind: "PROCESS_EXIT" | "PROBE_STATUS" | "INVALID_OUTPUT" | "WRAPPER_ERROR";
  readonly detail?: string;
}

export interface RuntimeFailureEvidence {
  readonly component: string;
  readonly check: string;
  readonly checkedAt: string;
  readonly code: string;
  /** Present only with code MODEL_PROBE_FAILED. */
  readonly cause?: RuntimeFailureCause;
}

/**
 * Why an unready revision is still pending, when Compute knows: its Pods cannot be
 * scheduled, a container image cannot be pulled, the Namespace's Pod quota refuses to
 * create them, its workspace setup failed and is being retried, or its workloads are ready
 * but the workspace node has not connected.
 */
export type ComputePendingReason =
  | "WORKLOAD_UNSCHEDULABLE"
  | "WORKLOAD_IMAGE_PULL_FAILED"
  | "NAMESPACE_POD_QUOTA_EXCEEDED"
  | "WORKSPACE_NODE_PENDING"
  | "WORKSPACE_SETUP_RETRYING"
  | "HARNESS_CREDENTIAL_BOOTSTRAP_PENDING"
  /** Staged credential activation is prepared, pending, or awaiting a confirmed startup outcome. */
  | "CREDENTIAL_ACTIVATION_PENDING"
  /** The worker has not yet verified the Sandbox's prepared Git route (OpenShell). */
  | "REPOSITORY_GIT_ROUTE_PENDING";

export interface ComputeReadiness extends Scope {
  readonly namespaceId: string;
  readonly agentId: string;
  readonly revisionId: string;
  readonly ready: boolean;
  /** The Sandbox has staged credentials and verified launch inputs and effective network policy. */
  readonly preparedForCredentialActivation?: true;
  /** The launcher and user work wait for Git material to be installed. */
  readonly heldForRepositoryGitMaterial?: true;
  readonly warnings?: readonly PluginDeploymentWarning[];
  readonly runtimeFailure?: RuntimeFailureEvidence;
  /** Only on an unready observation; the worker ignores unknown values. */
  readonly pendingReason?: ComputePendingReason;
  readonly repositoryCredentialMaterialMissing?: readonly RepositoryCredentialMaterialRef[];
}

/** Safe operational context for one failed Compute preparation attempt. */
export interface ComputePrepareRevisionFailureDiagnostic {
  /** Stable Driver-owned reason code; never a provider response or credential value. */
  readonly code: string;
  /** Stable preparation stage that identifies the failed reconciliation boundary. */
  readonly stage: string;
  /** Reviewed error classification, not an arbitrary constructor or provider value. */
  readonly errorClass?: string;
  /** Optional bounded, non-secret operator explanation. */
  readonly message?: string;
  /** Optional dependency status code when it is safe and meaningful. */
  readonly status?: number;
}

/** Authorized, server-admitted resource identities for an Agent-owned runtime. */
export interface ComputeAgentBinding {
  readonly namespace: Readonly<Namespace>;
  readonly agent: Readonly<Agent>;
}

export interface ComputeAgentProvisioningInput {
  readonly executionMode: HarnessExecutionMode;
  readonly configuration: Readonly<OpenClawConfigurationDocument>;
}

export interface ComputeAgentProvisioningCapabilities {
  readonly executionModes: readonly HarnessExecutionMode[];
}

export type AgentRuntimeCredentialsInput = Readonly<Record<never, never>>;

export interface AgentRuntimeCredentialStatus {
  readonly transportConfigured: boolean;
}

export type RuntimeDiagnosticState = "succeeded" | "failed" | "unknown";

export interface RuntimeDiagnosticCheck {
  readonly component: string;
  readonly check: string;
  readonly state: RuntimeDiagnosticState;
  readonly checkedAt: string | null;
  readonly code?: string;
}

export interface AgentDeploymentDiagnostics {
  readonly revisionId: string;
  readonly observedAt: string;
  readonly checks: readonly RuntimeDiagnosticCheck[];
}

export interface ComputeAgentRevisionBinding extends ComputeAgentBinding {
  readonly revision: Readonly<AgentRevision>;
}

/** Observed workload image identity; missing provenance must never be inferred from a tag. */
export interface RuntimeImage {
  readonly workload: string;
  readonly container: string;
  readonly image: string;
  readonly imageId: string | null;
  readonly commit: string | null;
  readonly openclawCommit: string | null;
}

export interface ComputePreflightWarning {
  readonly code: string;
  readonly message: string;
}

export interface ComputePreflightResult {
  readonly warnings: readonly ComputePreflightWarning[];
}

/** Prospective repository-only assessment; never authority to retain or release an execution. */
export type RepositoryWorkerRestartDisposition =
  "original-worker-required" | "reverification-supported" | "not-applicable" | "unknown";

export interface CredentialAttachmentStatus {
  readonly sourceId: string;
  readonly state: "ready" | "pending" | "withheld" | "failed" | "revoked" | "absent";
  readonly reason?: string;
}

/** OCC supplies the endpoint and only the catalog entries this Agent selected. */
export type ResolvedModelProvider = Pick<ModelProviderSettings, "baseUrl" | "protocol" | "models">;

export interface ComputeDriver extends Driver {
  /** Validate against the completed revision under admission locks. No external I/O. */
  validatePlatform?(revision: AgentRevision): void;
  /** Resolve operator assets before row locks, or check retained copies before repair. */
  admitPlatform?(
    namespaceId: string,
    inputs: readonly Omit<
      import("../platform/index.ts").PlatformSnapshot,
      "digest" | "configMaps"
    >[],
    existing?: AgentRevision,
  ): Promise<readonly import("../platform/index.ts").PlatformSnapshot[]>;

  /** Read existing owner evidence without adopting, refreshing, or verifying a live execution. */
  repositoryWorkerRestartDisposition?(
    revision: Readonly<AgentRevision>,
    signal: AbortSignal,
  ): Promise<RepositoryWorkerRestartDisposition>;

  /**
   * Read only the selected revision's existing Harness. Never prepare, adopt, attach,
   * repair, release or authorize an execution. Missing support provides no assurance.
   * Lifecycle observations do not establish repository execution identity or authority.
   */
  observeRevision?(
    revision: Readonly<AgentRevision>,
    signal: AbortSignal,
  ): Promise<SandboxHarnessObservation>;
  /**
   * Read only the paired Credential Proxy's status of a retained staged deployment. Never
   * configure, refresh, release, or authorize it. Returns `undefined` when its Namespace is absent.
   */
  observeCredentialDeployment?(
    revision: Readonly<AgentRevision>,
    signal: AbortSignal,
  ): Promise<CredentialDeploymentReadiness | undefined>;
  /** Admission capability check, not release authority. Missing support fails closed. */
  validateExecutionAdmission?(
    revision: ExecutionAdmissionRevision,
    /** Only the release of a revision already in durable custody can use its historical contract. */
    source?: SelectedDriverRegistration | "stored",
  ): void;
  readonly importPreview?: ComputeImportPreview;
  /**
   * Validate the complete choice list against the immutable inventory in private staging.
   * Refuse missing, duplicate, extra, expired or changed choices and bindings. Do not consume
   * the preview or write to live storage: concurrent calls must be safe. Return the digest
   * of the selected destination manifest, never file contents or a grant.
   */
  selectInitialStateWorkspace?(
    preview: Readonly<
      Pick<
        ComputeInitialStateReference,
        "namespaceId" | "restoreId" | "archiveDigest" | "imageDigest"
      > & {
        installationId: string;
        actorId: string;
        previewId: string;
        inventoryDigest: string;
      }
    >,
    optionIds: readonly string[],
  ): Promise<{ readonly workspaceManifestDigest: string }>;
  /**
   * Read back both completed storage receipts for this exact first revision, including
   * the current Gateway claim and reserved Sandbox identities. Never create, repair or
   * replace either receipt in this check. A missing method does not support restore.
   * prepareRevision must establish these same facts before creating a Gateway workload;
   * verification at activation cannot authorize an earlier start.
   */
  verifyInitialStateReceipts?(
    revision: Readonly<AgentRevision>,
    reference: Readonly<ComputeInitialStateReference>,
    signal: AbortSignal,
  ): Promise<void>;
  readonly supportsWorkspaceSetup?: true;
  /** Delivers pinned plugin packages to the Gateway or dedicated Harness at deployment. */
  readonly supportsPluginFiles?: true;
  /** Enforces Gateway administration restrictions for managed Agent revisions. */
  readonly supportsGatewayManagedMode?: true;
  /** Delivers the revision's system prompt addition and verifies the Gateway plugin at startup. */
  readonly supportsSystemPrompt?: true;
  /** Admit a Gateway-channel-only upstream selection and return private immutable routing intent. */
  admitGatewayChannelProxy?(
    selection: Readonly<AgentNetworkProxy>,
    context: { readonly executionMode: HarnessExecutionMode; readonly channelsEnabled: boolean },
  ): Promise<string>;
  readonly capability: "compute";
  /** Deployment must observe and provision Agent-owned runtime credentials before saving a revision. */
  readonly requiresAgentRuntimeCredentials?: true;
  /** Default: platform admission policy. Driver ownership preserves native logging settings. */
  readonly runtimeLogging?: "platform" | "driver";
  readonly agentProvisioning?: ComputeAgentProvisioningCapabilities;
  readonly activationOrder?: "beforeCommit" | "afterCommit";
  readonly maintenanceIntervalMs?: number;
  /** Side-effect-free, bounded Driver-owned facts frozen into a new revision. */
  admitRevision?(revision: Readonly<AgentRevision>): string | undefined;
  /** Optional immutable launch inputs, separate from execution authority. No side effects. */
  snapshotRuntimeInputs?(revision: Readonly<AgentRevision>): string | undefined;
  /**
   * Opt into exclusive replacement: the worker stops all earlier revisions before
   * preparation and supersedes their reconciliation once a newer exclusive
   * revision is admitted. Recovery uses a new revision, never an older snapshot.
   * Stop must wait for resource release; repeated calls must preserve durable data.
   */
  requiresStoppedPredecessors?(revision: AgentRevision): boolean;
  getRuntimeImages?(revision: AgentRevision): Promise<readonly RuntimeImage[]>;
  validateAgentProvisioning?(input: ComputeAgentProvisioningInput): void;
  /**
   * Side-effect-free deployment admission check of the caller's native gateway settings.
   * Throws ComputeGatewaySettingError, naming the setting but never its value, for a setting
   * every preparation attempt would refuse; other refusals stay with preparation.
   */
  validateGatewaySettings?(configuration: Readonly<OpenClawConfigurationDocument>): void;
  /**
   * Side-effect-free check of Configuration values against rules the Driver applies on every
   * topology, at Configuration create and update, Agent provisioning and Preset save (on the
   * values rendered with defaults). Throws ConfigurationHarnessError, naming the setting but
   * never its value. validateHarnessAuth applies the same rules at deployment. Preset saves pass
   * `options.unresolved`, which names their unfilled variables.
   */
  validateConfiguration?(
    configuration: Readonly<OpenClawConfigurationDocument>,
    options?: ConfigurationValidationOptions,
  ): void;
  /**
   * Side-effect-free check that the first deployment of an Agent with initial workspace files
   * can deliver them on this Harness topology, at Agent create and update while the setup is
   * pending, at deployment and at provisioning. `sandboxDriverId` names the Sandbox Driver the
   * revision would be pinned to, if any. Throws ConfigurationHarnessError, naming the setting,
   * for Configuration content preparation would refuse; any other error is an Installation
   * refusal.
   */
  validateWorkspaceSetup?(
    harness: RevisionHarnessDescriptor,
    configuration: Readonly<OpenClawConfigurationDocument>,
    sandboxDriverId?: string,
  ): void;
  validateHarnessAuth?(
    harness: RevisionHarnessDescriptor,
    auth: HarnessAuthSnapshot | PlannedModelAuth,
    configuration: OpenClawConfigurationDocument,
    /**
     * The Configuration's Secret bindings. Agent save passes `null` and expects only the rules
     * that depend on the Agent: a Configuration may stage its bindings after its values, and
     * Installation-wide facts about the Configuration wait for deployment.
     */
    secretBindings?: SecretBindings | null,
  ): void;
  /** Validate and normalize the Driver-owned deployment request without side effects. */
  normalizeHarnessOverrides?(
    overrides: Readonly<Record<string, unknown>>,
  ): Readonly<Record<string, unknown>>;
  /** Check Harness compatibility and render the resolved provider into native configuration. */
  renderModelProvider?(
    provider: ResolvedModelProvider,
    harness: RevisionHarnessDescriptor,
    configuration: OpenClawConfigurationDocument,
  ): {
    readonly values: OpenClawConfigurationDocument;
    readonly settings: Readonly<Record<string, unknown>>;
  };
  /** Resolve immutable Harness settings before credential and egress admission. */
  resolveHarnessConfiguration?(
    harness: RevisionHarnessDescriptor,
    auth: HarnessAuthSnapshot,
    configuration: OpenClawConfigurationDocument,
    modelPreset?: SourceProviderPresetId | "builtin_codex",
  ): Readonly<Record<string, unknown>>;
  /** Check source consent against the resolved settings before any credential delivery. */
  validateHarnessCredentialSources?(
    harness: RevisionHarnessDescriptor,
    sources: readonly Readonly<CredentialSource>[],
  ): void;
  /**
   * Withdraw expired Git access or a durably withdrawn standing or finite grant.
   * Finite withdrawal requires committed removal from the original admitted set, not merely
   * changed configuration or unavailable Git evidence.
   * Observe that withdrawal again after a restart. Never grant
   * access, replace the runtime, or repeat an uncertain detach. Return `withdrawn` only after
   * verifying Git is revoked and the same independently authorized inference runtime is ready.
   * `pending` means Git is fenced but confirmation is outstanding; it asserts no model health.
   * Return `retire-runtime` if the fence, identity or independent authority cannot be preserved.
   */
  retireExpiredRepositoryAccess?(
    revision: Readonly<AgentRevision>,
    signal: AbortSignal,
  ): Promise<"withdrawn" | "pending" | "retire-runtime">;
  /** Discovery availability; deployment must still validate its exact Harness. */
  validateRepositoryCredentialSupport?(sandboxDriverId?: string): void;
  validateRepositoryCredentials?(
    harness: RevisionHarnessDescriptor,
    sandboxDriverId?: string,
  ): void;
  preflight?(): Promise<void | ComputePreflightResult>;
  setLifecycleDrivers?(drivers: readonly Driver[]): void;
  bindAgent?(binding: ComputeAgentBinding): void | Promise<void>;
  getAgentRuntimeCredentialStatus?(
    binding: ComputeAgentBinding,
  ): Promise<AgentRuntimeCredentialStatus>;
  provisionAgentRuntimeCredentials?(
    binding: ComputeAgentBinding,
    input: AgentRuntimeCredentialsInput,
  ): Promise<AgentRuntimeCredentialStatus>;
  diagnoseAgentDeployment?(
    binding: ComputeAgentRevisionBinding,
  ): Promise<AgentDeploymentDiagnostics>;
  /** Read-only runtime status and log sources for one exact revision. */
  describeAgentRuntime?(
    binding: ComputeAgentRevisionBinding,
    signal: AbortSignal,
    options?: AgentRuntimeDescribeOptions,
  ): Promise<AgentRuntimeDescription>;
  /** Bounded raw container output; `request.pod` was listed by `describeAgentRuntime`. */
  readAgentRuntimeLogs?(
    binding: ComputeAgentRevisionBinding,
    request: AgentRuntimeLogRequest,
  ): Promise<AgentRuntimeLogChunk>;
  deleteAgentRuntimeCredentials?(binding: ComputeAgentBinding): Promise<void>;
  getGatewayEndpoint?(revision: AgentRevision): string | undefined;
  /**
   * Resolve a private browser transport for an already-authorized, exact AgentRevision.
   * Installation and Principal IDs are server-owned. Returned headers are credentials:
   * never serialize them to a browser or fall back to a shared machine endpoint.
   * Subject is the non-secret native identity for connection attribution; never derive it from headers.
   * Reads existing revision credentials only; absence is a dependency failure.
   */
  getGatewayBrowserRequest?(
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
  >;
  /** Resolve only the private HTTP completion route for this exact revision. */
  getChatCompletionsEndpoint?(revision: AgentRevision): AgentChatCompletionsResolution;
  ensureNamespace(namespace: Namespace): Promise<NamespaceEnsureResult>;
  deleteNamespace(namespace: Namespace): Promise<NamespaceDeleteResult>;
  checkNamespaceDeletion?(
    namespace: Readonly<Namespace>,
    signal: AbortSignal,
  ): Promise<NamespaceDeletionEligibility>;
  resolveSandboxNamespaceContext?(
    namespace: Readonly<Namespace>,
    signal: AbortSignal,
  ): Promise<SandboxNamespaceContext>;
  /**
   * Resolves the runtime Namespace name used by the paired Sandbox and native
   * credential delivery.
   */
  resolveSandboxNamespace?(namespace: Readonly<Namespace>): Promise<Readonly<Namespace>>;
  /**
   * Withdraws the Source's admitted bindings from the exact revision. Repeated calls target
   * the same bindings. Returns `revoked` or `absent` after confirmation. Required for withdrawal.
   * Throws OCC's CredentialWithdrawalRefusedError for unsupported configuration or an object
   * the Driver does not own.
   */
  withdrawCredentialSource?(
    revision: Readonly<AgentRevision>,
    source: Readonly<CredentialSource>,
    signal: AbortSignal,
  ): Promise<CredentialAttachmentStatus>;
  /**
   * Withdraws the Harness exposure a Sandbox Driver created for Compute's status read of a
   * dedicated OpenClaw worker, outside a preparation pass: the worker calls it for every such
   * revision that is already active when it starts (an upgrade from a controller that kept the
   * exposure) and for one that failed for good while its Sandbox stays for diagnosis. Idempotent
   * and effect-free for revisions without such an exposure (a Codex Harness, no Sandbox Driver).
   * Resolves only once the provider confirms the exposure gone; the worker retries a bounded
   * number of times and logs the failure code.
   */
  withdrawHarnessExposure?(revision: Readonly<AgentRevision>, signal: AbortSignal): Promise<void>;
  /** Verify the existing execution without creating, replacing or repairing it. */
  /** Throws OCC's RepositoryExecutionRequiresRedeployError only when durable evidence
   * proves repository access cannot resume on this execution. Missing evidence remains undefined. */
  verifyRepositoryExecution?(
    revision: Readonly<AgentRevision>,
    signal: AbortSignal,
  ): Promise<RepositoryExecutionIdentity | undefined>;
  /**
   * Throws OCC's ComputePreparationFailedError when initialization is terminal.
   * The worker durably fails deployment and schedules stopRevision for cleanup.
   */
  prepareRevision(
    revision: AgentRevision,
    context?: ComputeRevisionContext,
  ): Promise<ComputeReadiness>;
  /** Maps a rejected preparation to bounded operational fields; never return raw errors. */
  describePrepareRevisionFailure?(
    error: unknown,
  ): ComputePrepareRevisionFailureDiagnostic | undefined;
  activateRevision?(revision: AgentRevision, context?: ComputeRevisionContext): Promise<void>;
  deactivateRevision?(revision: AgentRevision): Promise<void>;
  stopRevision(revision: AgentRevision): Promise<void>;
  retireRevision(revision: AgentRevision): Promise<void>;
}
