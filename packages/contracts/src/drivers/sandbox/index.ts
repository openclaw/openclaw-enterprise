import type { SandboxDeploymentNetworkGrant } from "../../sandbox-deployment-network.ts";
import type { RepositoryNetworkPolicy } from "../../repository-network-policy.ts";
import type {
  CredentialDeploymentTarget,
  CredentialProjection,
} from "../../credential-deployment.ts";
import type { CredentialDeploymentContext } from "../credential-proxy/index.ts";
import type { RepositoryWorkerRestartDisposition } from "../compute/index.ts";
import type { Driver } from "../index.ts";
import type {
  AgentRevision,
  CredentialSourceLoginMode,
  HarnessAuthBinding,
  HarnessExecutionMode,
  Namespace,
  OpenClawConfigurationDocument,
  RevisionHarnessDescriptor,
  SandboxFacet,
} from "../../index.ts";
import type { RepositoryExecutionIdentity } from "../repo/index.ts";
import type { SandboxLogChunk, SandboxLogContext, SandboxLogRequest } from "../../runtime-logs.ts";
import type {
  PublicOnlyAddition,
  SandboxNetworkGrant,
  SandboxPolicyObservation,
  SandboxPolicyRecommendations,
  SandboxPolicySnapshot,
} from "../../sandbox-policy.ts";

export type KubernetesNamespacedResource = Readonly<Record<string, unknown>>;

/** Codex account context and a placeholder for the Sandbox to resolve. */
export interface ExternalChatgptAuth {
  /** Placeholder only: copy unchanged for the paired Sandbox to resolve; never a real token. */
  readonly accessTokenPlaceholder: string;
  readonly accountId: string;
  readonly planType: string;
  readonly userId?: string;
  /** Membership identity from the access token, distinct from the global user ID. */
  readonly accountUserId?: string;
  readonly email?: string;
  readonly isFedramp?: boolean;
}

/** Credential attachment whose opaque grant reference the Sandbox consumes. */
export interface CredentialSourceAttachment {
  readonly sourceId: string;
  readonly ref: string;
  /** Non-secret limits of the attached OAuth provider for a Sandbox request guard. */
  readonly requestScope?: {
    readonly host: string;
    readonly port: number;
    readonly path: string;
    readonly scopes: readonly string[];
  };
  /** External Codex authentication carries no refresh token into the workload. */
  readonly externalChatgptAuth?: ExternalChatgptAuth;
}

export interface SandboxWorkspaceMount {
  readonly claimName: string;
  readonly subPath: string;
  readonly mountPath: string;
  readonly readOnly: boolean;
}

export type SandboxEnvironmentVariable =
  | { readonly name: string; readonly value: string }
  | {
      readonly name: string;
      readonly valueFrom: {
        readonly secretKeyRef: { readonly name: string; readonly key: string };
      };
    };

export interface SandboxWorkloadFile {
  /** Safe logical name; the Sandbox implementation selects the absolute workload path. */
  readonly name: string;
  /** Immutable, non-secret UTF-8 content admitted with the revision. */
  readonly content: string;
  /** Environment variable through which the workload opens the implementation-selected path. */
  readonly environmentVariable: string;
}

export interface SandboxWorkloadIdentity {
  readonly serviceAccountName: string;
  readonly token: {
    readonly audience: string;
    readonly expirationSeconds: number;
    readonly mountPath: string;
    readonly path: string;
    readonly readOnly: true;
  };
}

/** Durable data intent, before a Compute or Sandbox implementation selects storage. */
export interface HarnessRetainedDirectory {
  readonly purpose: "workspace" | "generated-images" | "sessions" | "node-state";
  readonly name: string;
  readonly path: string;
  /** The workload reads this directory through this variable, when present. */
  readonly environment?: string;
}

export interface HarnessLaunchDescription {
  readonly loginMode: HarnessAuthBinding["method"] | CredentialSourceLoginMode;
  readonly image: string;
  readonly command: readonly string[];
  /** Optional identity that a Sandbox must preserve in full or reject before provisioning. */
  readonly workloadIdentity?: SandboxWorkloadIdentity;
  readonly retainedDirectories: readonly HarnessRetainedDirectory[];
  /** Initialize the mounted workspace privately before starting the Harness; never copy file contents here. */
  readonly workspaceSetup?: {
    readonly id: string;
    readonly defaultsId?: string;
    /** Agent-owned, same-Namespace setup delivery; the Sandbox consumes only this exact key. */
    readonly secretKeyRef: { readonly name: string; readonly key: string };
  };
  readonly environment: readonly SandboxEnvironmentVariable[];
  readonly files: readonly SandboxWorkloadFile[];
  /** Credential Source attachments the paired Sandbox must consume in full. */
  readonly credentialAttachments: readonly CredentialSourceAttachment[];
  readonly labels: Readonly<Record<string, string>>;
}

export interface HarnessWorkloadRequirements extends HarnessLaunchDescription {
  /** Compute-owned storage only. Empty when the provider owns retained storage. */
  readonly workspaceMounts: readonly SandboxWorkspaceMount[];
}

export interface SandboxResourceRef {
  readonly namespaceName: string;
  readonly resourceName: string;
  readonly agentId: string;
  readonly revisionId: string;
}

/** Provider-owned endpoint through which the Agent Gateway reaches its dedicated Harness. */
export interface SandboxHarnessEndpoint {
  readonly url: string;
  /** Public PEM CA certificates for this WSS endpoint; absent means system trust. */
  readonly tls?: {
    /** Certificate bytes only, never a source path, private key or client credential. */
    readonly caBundle: string;
  };
  /** Exact PEM leaf for the admitted execution. The Gateway must pin it on its WSS connection. */
  readonly tlsPeerCertificate?: string;
  /** Provider-local workspace root served by the Harness workspace node. */
  readonly workspaceRoot?: string;
  /** Request this native Codex profile when the provider supplies the sandbox boundary. */
  readonly codexPermissionProfile?: ":danger-full-access";
}

export interface SandboxNamespaceContext {
  readonly namespace: Readonly<Namespace>;
  readonly kubernetes: unknown;
  readonly signal: AbortSignal;
}

export interface SandboxHarnessContext extends SandboxNamespaceContext {
  readonly revision: Readonly<AgentRevision>;
  readonly requirements: HarnessWorkloadRequirements;
  /** Refuse a missing workload before creating resources or reading enrollment credentials. */
  readonly existingHarnessOnly?: true;
  /**
   * True once the revision's workspace node has enrolled with its Agent Gateway. A dedicated
   * OpenClaw worker's Harness exposure serves Compute's status read only before that: a Driver
   * withdraws it on `provisionHarness` and `withdrawHarnessExposure`, and refuses `harnessStatus`.
   */
  readonly workspaceNodeEnrolled?: boolean;
}

/**
 * What `withdrawHarnessExposure` needs: the revision names the exact Sandbox, and the Workspace
 * comes with the Namespace. Compute calls it outside a preparation pass too (for a revision that
 * is already active, or one that failed for good), where no Harness requirements are rendered.
 */
export type SandboxHarnessWithdrawalContext = Omit<SandboxHarnessContext, "requirements">;

export interface SandboxHarnessStatusContext extends SandboxHarnessContext {
  /** The Agent transport token the Agent Gateway presents to the Harness. */
  readonly transportToken: string;
}

/**
 * What the provider-owned Harness answers at its endpoint. `failed` carries the Harness's own
 * held startup failure, unvalidated; Compute validates it like a Compute-owned status port.
 */
export type SandboxHarnessStatus =
  | { readonly state: "starting" }
  | { readonly state: "serving" }
  | { readonly state: "failed"; readonly runtimeFailure: unknown };

/** Why a provisioned Harness Sandbox can no longer serve its revision. */
export type SandboxHarnessLostCode =
  "SANDBOX_MISSING" | "SANDBOX_DELETING" | "SANDBOX_STOPPED" | "SANDBOX_FAILED" | "HARNESS_EXITED";

/**
 * The provider restarts an exited Harness process itself: `exitCode` is the last exit and
 * `restarts` its restart number in the current crash loop (1 for a first restart).
 */
export interface SandboxHarnessRestart {
  readonly state: "starting";
  readonly code: "HARNESS_RESTARTING";
  readonly exitCode: number;
  readonly restarts: number;
}

/** The provider's own lifecycle record of a revision's Harness Sandbox. */
export type SandboxHarnessObservation =
  | { readonly state: "running" }
  | { readonly state: "starting" }
  | SandboxHarnessRestart
  | { readonly state: "unknown" }
  | { readonly state: "lost"; readonly code: SandboxHarnessLostCode };

/** The selected Sandbox owns the repository recipient, including proof after a worker restart. */
export interface SandboxRepositoryAccess {
  /** Read-only prospective assessment, including when called from a separate API process. */
  repositoryWorkerRestartDisposition?(
    context: SandboxNamespaceContext & { readonly revision: Readonly<AgentRevision> },
  ): Promise<RepositoryWorkerRestartDisposition>;

  /** Throws OCC's RepositoryExecutionRequiresRedeployError only when durable evidence
   * proves repository access cannot resume on this execution. Missing evidence remains undefined. */
  verifyExecution(
    context: SandboxNamespaceContext & { readonly revision: Readonly<AgentRevision> },
  ): Promise<RepositoryExecutionIdentity | undefined>;
  /** Remove only repository access when the same independently authorized execution can survive. */
  retireExpired(
    context: SandboxNamespaceContext & { readonly revision: Readonly<AgentRevision> },
  ): Promise<"withdrawn" | "pending" | "retire-runtime">;
  routeReadiness(revisionId: string): "ready" | "pending" | "blocked";
  /** Stable observation time after which Compute may verify the node survived credential installation. */
  materialSettledAt(revisionId: string): number | undefined;
  isRouteBlockedError(error: unknown): boolean;
}

/** OpenClaw mode support and an optional refusal caused by Installation settings. */
export type HarnessExecutionModeSupport =
  | { readonly supported: true; readonly reason?: never }
  | { readonly supported: false; readonly reason?: string };

export interface SandboxNetworkPolicyScope {
  /** Preserve and enforce these limits on exact DNS additions or refuse the policy. */
  readonly publicOnlyAdditions?: readonly PublicOnlyAddition[];
  /** Verified integration grants; never ordinary Agent additions. Unsupported Drivers must refuse. */
  readonly deploymentGrants?: readonly SandboxDeploymentNetworkGrant[];
  readonly repositoryCredentials?: boolean;
  /**
   * Staged plugin downloads use this executable. `ANY_EXECUTABLE` (`"/**"`) qualifies and keeps
   * every declared executable in the artifact rules; `null` removes them; absent leaves defaults
   * unchanged.
   */
  readonly pluginArtifactConsumer?: string | null;
}

export interface SandboxDriver extends Driver {
  /**
   * OpenClaw mode support, set in the constructor from Driver identity and Installation settings.
   * Refusal reasons contain only the setting name and a corrective action.
   */
  readonly supportsHarnessExecutionMode: {
    readonly openclaw: Readonly<Record<HarnessExecutionMode, HarnessExecutionModeSupport>>;
  };
  readonly repositoryAccess?: SandboxRepositoryAccess;
  /** A provider-owned Harness can receive plugin content inline in its workload files. */
  readonly supportsInlinePluginFiles?: true;
  /** Executables qualified for managed MCP credential injection, keyed by Harness ID. */
  readonly managedMcpBinaries?: Readonly<Record<string, readonly string[]>>;
  /** Provider owns durable Harness storage and reports lifecycle through observeHarness. */
  readonly workspaceStorage?: "provider";

  /** Explicit support; a networking facet alone never grants editable policy. */
  readonly networkPolicy?: {
    readonly distinguishesExecutable: boolean;
    readonly wildcards: boolean;
    readonly portRanges: boolean;
    readonly live: boolean;
  };
  /**
   * `scope.repositoryCredentials` marks a policy for an Agent or revision with repository
   * bindings, which a Driver may route only through its own repository path; it refuses an
   * overlapping policy with a `SandboxNetworkPolicyConflictError` naming the rule.
   */
  admitNetworkPolicy?(
    additions: readonly SandboxNetworkGrant[],
    version: number,
    defaults?: SandboxPolicySnapshot["defaults"],
    scope?: SandboxNetworkPolicyScope,
  ): SandboxPolicySnapshot;
  /**
   * Side-effect-free admission of the exact ACL against the base network snapshot.
   * Return the opaque effective policy document with inspected HTTPS, additive ENFORCE and
   * default deny. Refuse conflicts with these requirements or protected execution.
   * Omission refuses even an empty ACL.
   */
  admitRepositoryNetworkPolicy?(
    policy: RepositoryNetworkPolicy,
    network: SandboxPolicySnapshot,
    scope?: SandboxNetworkPolicyScope,
  ): SandboxPolicySnapshot["defaults"];
  observeNetworkPolicy?(
    context: SandboxLogContext,
    snapshot: SandboxPolicySnapshot,
  ): Promise<SandboxPolicyObservation>;
  applyNetworkPolicy?(
    context: SandboxLogContext,
    input: {
      readonly snapshot: SandboxPolicySnapshot;
      readonly expectedProviderVersion: string;
      readonly operationId: string;
    },
  ): Promise<void>;
  readPolicyRecommendations?(
    context: SandboxLogContext,
    limit: number,
  ): Promise<SandboxPolicyRecommendations>;

  readonly capability: "sandbox";
  /** Request periodic maintenance of active revisions bound to this Sandbox. */
  readonly maintenanceIntervalMs?: number;
  /** One or more distinct containment facets implemented by this driver. */
  readonly facets: readonly SandboxFacet[];
  /**
   * Absolute HOME of the Harness user inside this provider's Sandbox. Compute places
   * Harness-local paths it renders into the Agent Gateway configuration, such as the native
   * hook credential directory, under it. Defaults to the Compute-owned Harness Pod's HOME.
   */
  readonly harnessHome?: string;
  /**
   * Side-effect-free validation for initial workspace files this provider-owned Harness can
   * initialize. Compute delegates only when this Driver also provisions the Harness; omission
   * refuses workspace setup. Configuration errors name the setting, never its value.
   */
  validateWorkspaceSetup?(
    harness: Readonly<RevisionHarnessDescriptor>,
    configuration: Readonly<OpenClawConfigurationDocument>,
  ): void;
  /**
   * Transform Agent Configuration values for the resolved Harness.
   * OCC validates the result and stores it in the Agent revision.
   */
  configureAgent?(
    configuration: Readonly<OpenClawConfigurationDocument>,
    harness: Readonly<RevisionHarnessDescriptor>,
  ): OpenClawConfigurationDocument;
  ensureNamespace?(context: SandboxNamespaceContext): Promise<void>;
  /** Provision the revision's Sandbox without starting its credential-using Harness. */
  provisionStagedHarness?(context: SandboxHarnessContext): Promise<CredentialDeploymentTarget>;
  /**
   * Bind the retained staged Sandbox, which maintenance never provisions again, to runtime audit
   * again (for example after audit is turned on again). Resolves without effect when audit is off.
   */
  enrollStagedHarnessAudit?(context: SandboxHarnessContext, sandboxId: string): Promise<void>;
  /** Prepare a fresh launch after the revision's network and credential route are ready. */
  prepareStagedHarness?(
    context: SandboxHarnessContext,
    projections: readonly CredentialProjection[],
  ): Promise<void>;
  /** Start the prepared Harness during authorized revision activation. */
  activateStagedHarness?(
    context: SandboxNamespaceContext &
      Pick<CredentialDeploymentContext, "revision" | "dispatchStagedWrite">,
  ): Promise<void>;
  provisionHarness?(context: SandboxHarnessContext): Promise<SandboxResourceRef>;
  /**
   * Checks, without effects, that the Sandbox this Agent retains accepts the revision's
   * settings that `provisionHarness` cannot change on it. Resolves when the Driver confirms that
   * the Agent has no Sandbox, or when the Sandbox already belongs to this revision. Rejects when
   * it cannot confirm that absence. Throws the permanent refusal that `provisionHarness` would throw for the same
   * difference. Compute calls it while an earlier revision can still run in that Sandbox.
   */
  verifyRetainedHarness?(
    context: SandboxNamespaceContext & Pick<SandboxHarnessContext, "revision">,
  ): Promise<void>;
  /**
   * Returns the provider-owned transport for the exact provisioned Harness. When present,
   * Compute must route the Agent Gateway through this endpoint instead of its native Harness
   * Service. Implementations must fail closed until the endpoint is observable and exact.
   */
  harnessEndpoint?(context: SandboxHarnessContext): Promise<SandboxHarnessEndpoint>;
  /**
   * Observes the provider-owned Harness through its exposed port, with the Agent transport
   * token. Compute fails the revision with a valid held `runtimeFailure`. For a Codex Harness it
   * treats only `serving` as ready, which requires an authenticated transport handshake; for a
   * dedicated OpenClaw worker it reads this only while the worker's node has not connected.
   */
  harnessStatus?(context: SandboxHarnessStatusContext): Promise<SandboxHarnessStatus>;
  /**
   * Removes the exposure `provisionHarness` created for Compute's status read of a dedicated
   * OpenClaw worker, once its workspace node has enrolled: nothing of Compute's listens there
   * afterwards, and the exposure would route unauthenticated traffic to whatever does. Resolves
   * only once the provider confirms the exposure gone, with a read it can trust (a provider
   * that hides unauthorized Sandboxes behind "not found" confirms nothing by that alone);
   * Compute does not report the revision ready before that. Idempotent: called again for a
   * revision without the exposure, it resolves without a mutation. A Codex Harness keeps its
   * exposure as the Gateway's transport.
   */
  withdrawHarnessExposure?(context: SandboxHarnessWithdrawalContext): Promise<void>;
  /**
   * The exact Sandbox `provisionHarness` creates for this revision, derived without effects.
   * Required to revoke credentials from a running revision.
   */
  harnessResource?(
    context: Pick<SandboxHarnessContext, "namespace" | "revision">,
  ): SandboxResourceRef;
  /**
   * Exact Pod labels of the provider Pods that open this revision's workspace-node connection to
   * its Agent Gateway, in the Sandbox namespace, or `undefined` while the revision has no Sandbox.
   * Compute admits only Pods with these labels to that Gateway's port, so they must select this
   * revision's Sandbox alone, never another Sandbox in the namespace.
   */
  workspaceNodePeerLabels?(
    context: SandboxNamespaceContext & { readonly revision: Readonly<AgentRevision> },
  ): Promise<Readonly<Record<string, string>> | undefined>;
  /** Exact labels of this prepared revision's Harness, used for Gateway egress. */
  harnessPeerLabels?(
    context: SandboxNamespaceContext & { readonly revision: Readonly<AgentRevision> },
  ): Promise<Readonly<Record<string, string>> | undefined>;
  /** Required for revision stop, retirement, and Namespace cleanup, independent of Harness ownership. */
  cleanup(
    context: SandboxNamespaceContext & { readonly revision?: Readonly<AgentRevision> },
  ): Promise<void>;
  /**
   * Bounded raw log lines of the revision's Sandbox. Read-only: an implementation must
   * reach its runtime through a read-only interface. The Sandbox name is the Driver's own
   * derivation from the revision; callers never name it.
   */
  readSandboxLogs?(
    context: SandboxLogContext,
    request: SandboxLogRequest,
  ): Promise<SandboxLogChunk>;
  /**
   * The provider's lifecycle record of the dedicated revision's Harness Sandbox, read-only.
   * `lost` means the Sandbox is not serving the revision and OCC will not restart it
   * (deleted, stopped, failed, or its Harness process exited); a new deployment replaces it.
   * `starting` with `HARNESS_RESTARTING` is a Harness process the provider is restarting
   * after it exited, as opposed to a first start.
   */
  observeHarness?(context: SandboxLogContext): Promise<SandboxHarnessObservation>;
}
