import {
  gatewayVersionCommissioningRefusal,
  requireGatewayVersionCommissioning,
} from "./drivers/compute/gateway-version-commissioning.ts";
import { authorizeObservedGatewayGate } from "./worker/gateway-version-gate.ts";
import { OpenShellCredentialProxyDriver } from "./drivers/credential-proxy/openshell/driver.ts";
import { runtimeAuditReference } from "@openclaw-enterprise/audit";
import {
  admitGitHubRepositoryCredentials,
  publicRepositoryMetadataRequests,
  resolveGitHubRepositorySourceBinding,
  stagedRepositoryAccessApproved,
} from "./composition/github-repository-admission.ts";
import {
  isNativeStagedRepositoryRevision,
  sandboxNetworkAuthorityRetained,
  usesSharedTokenLifecycle,
} from "@openclaw-enterprise/contracts";
import {
  strandsBoxAgentModelGrant,
  supportsStrandsBoxCredentialDeployment,
} from "./composition/strands-box-credential-admission.ts";

import { OpenShellTokenServiceDriver } from "./drivers/token-service/openshell/driver.ts";
import { OCCTokenServiceDriver } from "./drivers/token-service/occ/driver.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import type { NamespaceLifecycleEvidence, PersistedNamespace } from "@openclaw-enterprise/occ";
import {
  namespaceCleanupPlan,
  RetiredRevisionError,
  participantCleanupSkippedDetail,
} from "@openclaw-enterprise/occ";
import {
  pluginRuntimeHarnessRequirement,
  credentialSourceMatchesSnapshot,
  embeddedModelSourceAuth,
  startupModelSourceAuth,
  startupCodexLogin,
  revisionCredentialSourceSnapshot,
} from "@openclaw-enterprise/contracts";
import type {
  CredentialDeploymentContext,
  CredentialProxyDriver,
} from "@openclaw-enterprise/contracts";
import { isDeepStrictEqual } from "node:util";
import { closeDriverResources } from "./composition/close-resources.ts";
import {
  credentialSourceDeliveryBinding,
  dedicatedModelDelivery,
  installationControllerOptions,
  installationDriverConfigurations,
} from "./composition/installation-config.ts";
import {
  checkedSandboxPolicySnapshot,
  pluginNetworkAuthorityRetained,
  DriverConfigurationRegistry,
  type DriverConfigurationRegistration,
} from "@openclaw-enterprise/occ";
import {
  reconcileSandboxPolicy,
  failAbandonedSandboxPolicies,
  type SandboxPolicyCompletion,
} from "./worker/sandbox-policy.ts";
import { MissingInstallationNetworkPolicyCeilingError } from "./startup-failure.ts";
import { timerDelayMs } from "./worker/timer-settings.ts";
import { isServiceAccountHarnessAuth } from "@openclaw-enterprise/contracts";
import { isPositiveSafeInteger, printableComputeFailureMessage } from "@openclaw-enterprise/utils";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { AuditOtlpCollector } from "./worker/audit-otlp-collector.ts";
import { runAuditOtlp } from "./worker/audit-otlp.ts";
import {
  installSelectedSandboxDrivers,
  requireCredentialProxySelection,
} from "./composition/sandbox-drivers.ts";
import { isSandboxFacet } from "@openclaw-enterprise/contracts";
import type {
  Agent,
  AgentRevision,
  AgentRevisionMetadata,
  CredentialSource,
  CredentialDeploymentConfiguration,
  CredentialProjection,
  CredentialSourceReference,
  ResolvedCredential,
  AuthorizationDecision,
  AuthorizationRequest,
  ComputeDriver,
  ComputePrepareRevisionFailureDiagnostic,
  CredentialWithdrawal,
  PluginDeploymentWarning,
  PluginDriver,
  ComputeReadiness,
  RepositoryPolicyDriver,
  ResourceRef,
  NativeRepositorySender,
  RepositoryCredentialMaterialRef,
  ComputeRevisionContext,
  ConfigurationDriver,
  Driver,
  IAMDriver,
  Installation,
  Namespace,
  NamespaceDeleteResult,
  NamespaceEnsureResult,
  BackendDefinition,
  SandboxDriver,
  SandboxHarnessObservation,
  SecretDriver,
  RuntimeFailureEvidence,
  TokenServiceDriver,
} from "@openclaw-enterprise/contracts";
import {
  NativeIAMDriver,
  validatePersistedNativeIAMState,
  type NativeIAMState,
} from "@openclaw-enterprise/iam";
import {
  PostgresPlatformState,
  PostgresWorkQueue,
  OpenClawController,
  ActivationFailedError,
  ComputePreparationFailedError,
  ActivationPendingError,
  developmentCredentialRefusal,
  CredentialDeploymentAuthorizationError as BaseCredentialDeploymentAuthorizationError,
  CredentialDeploymentFailedError,
  CredentialSourceRevisionError,
  CredentialWithdrawalRefusedError,
  AuditAppendUnavailableError,
  AuthorizationDeniedError,
  DependencyUnavailableError,
  PostgresCommitOutcomeUnknownError,
  KubernetesSecretWriteForbiddenError,
  PersistedStateInvalidError,
  SandboxGatewayUnauthorizedError,
  SandboxGatewayUnavailableError,
  operationRefusalHintCode,
  type OperationRefusalHintCode,
  RepositoryGitProfileUnsupportedError,
  RepositoryGitSenderUnqualifiedError,
  RepositorySessionWithdrawnError,
  ResourceStateConflictError,
  SandboxRevisionUnsupportedError,
  SandboxRepositoryRecipientUnverifiedError,
  ScopeViolationError,
  TransientDependencyError,
  WorkClaimLostError,
  CREDENTIAL_WITHDRAWAL_TARGET,
  controllerWorkDeploymentStatus,
  credentialWithdrawalCompanionRevisions,
  enabledChannelEntries,
  isCredentialWithdrawalWork,
  isRepositoryCleanupWork,
  isRepositoryExpiryCleanupWork,
  repositoryCleanupRevisionId,
  repositoryAccessAuthorizesStagedRevision,
  repositoryRemovalWorkKey,
  revisionAdmittedBeforeWork,
  isRepositoryRuntimeRetirementWork,
  provisioningEffectReceipt as provisioningEffectReceiptForRecord,
  provisioningPendingEffect,
  type ClaimedWork,
  type ControllerWork,
  type NativeWorkerSupport,
  type InstalledDriver,
  type ProvisioningEffectReceipt,
  type PlatformReadView,
  type PlatformUnitOfWork,
  type PostgresPool,
  type PostgresQueryClient,
  type PostgresWorkQueueOptions,
  recognizedRuntimeFailureValues,
  validateRuntimeFailureEvidence,
} from "@openclaw-enterprise/occ";
import {
  backendDefinitionMap,
  removeNamespacePolicy,
  removedPolicyDetails,
  validateBackendDefinitions,
} from "@openclaw-enterprise/occ";
import type { GitHubAppIssuerOptions } from "./connections/github-app-issuer.ts";
import { oauthIssuerOperations } from "./connections/oauth-issuer.ts";
import type { InstallationRuntimeDrivers } from "./composition/installation-config.ts";
import {
  installTokenServiceDriver,
  gatewayStartupSourceDelivery,
} from "./composition/token-service.ts";
import { resolveApprovedHarness } from "./composition/production-harness.ts";
import { ComputeCleanupFailedError } from "./drivers/compute/cleanup-failure.ts";
import {
  ConfigurationFailure as ComputeConfigurationFailure,
  RevisionGatewayConfigurationError,
} from "./drivers/compute/configuration-failure.ts";
import {
  GatewayVersionEvidenceFailure,
  GatewayPodAdmissionWaitEnded,
  OwnershipFailure as ComputeOwnershipFailure,
  RevisionSnapshotConflict,
} from "./drivers/compute/ownership-failure.ts";
import type {
  NativeRepositoryWithdrawalSession,
  PreparedRepositoryGitMaterialState,
} from "./drivers/repo/github/access/prepared-repository-git.ts";
import {
  ComputeStopYieldedError,
  captureNamespaceHint,
  type NamespaceHintCode,
  withComputeAbortSignal,
  withComputeWorkWaiting,
  withYieldingComputeStop,
} from "./drivers/compute/operation-context.ts";
import type { OccMetrics, WorkKind, WorkOutcome } from "./metrics/index.ts";
import {
  captureChannelDurations,
  capturePredecessorStop,
} from "./drivers/compute/channel-preparation-timing.ts";
import { DeploymentTimings } from "./worker/deployment-timing.ts";
import { HarnessExposureSweep } from "./worker/harness-exposure-sweep.ts";
import {
  createRevisionCredentialResolver,
  resolveRevisionCredentialSource,
  resolveRevisionHarnessAuth,
  revisionHarnessSourceId,
  revisionSecretBindings,
  validateExecutionAdmission,
  validateRepositoryNetworkPolicy,
} from "./worker/revision-inputs.ts";
import {
  isStopYieldedCode,
  PredecessorStopYieldedError,
  type StopYieldedCode,
  StopYields,
  SupersededStopYieldedError,
  stopWithDrainYield,
  stopYieldedCode,
  stopYieldRecheckMs,
} from "./worker/stop-yields.ts";
import {
  RepositoryCredentialAuthorityError,
  repositoryCleanupFailureCode,
  type RepositoryCleanupOutcome,
  RepositoryCredentialLifecycle,
  revisionOwner,
  StandingRepositorySessionDisposingError,
} from "./worker/repository-credentials.ts";

/**
 * Connection limits for the worker's main PostgreSQL pool. Work claims are serial, so one query
 * on a connection that went silent (a failover or partition with no RST) would otherwise stop
 * every claim forever. `query_timeout` is client-side: it abandons the query, the transaction
 * owner discards the connection, and the loop retries on a fresh one. It is not sent to the
 * server, so poolers and migrations are unaffected. Size it well above any legitimate query.
 * TCP keepalive only prunes dead idle connections eventually (kernel probe defaults apply).
 */
export function workerDatabasePoolOptions(timeoutMs: number) {
  const timeout = timerDelayMs(timeoutMs, "Worker database timeout");
  return {
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
    connectionTimeoutMillis: timeout,
    query_timeout: timeout,
  } as const;
}

export interface ControllerWorkerOptions {
  readonly githubAppIssuerOptions?: GitHubAppIssuerOptions;
  readonly metrics?: OccMetrics;
  readonly pool: PostgresPool & PostgresQueryClient;
  readonly auditPool?: PostgresPool;
  readonly auditOtlp?: AuditOtlpCollector;
  readonly mode?: "development" | "production";
  readonly controlPlaneAuditEnabled?: boolean;
  readonly drivers?: InstallationRuntimeDrivers;
  readonly computeDriver?: ComputeDriver;
  readonly sandboxDriver?: SandboxDriver;
  readonly pollIntervalMs?: number;
  readonly leaseDurationMs?: number;
  readonly maxAttempts?: number;
  readonly convergenceTimeoutMs?: number;
  readonly emit?: (event: Readonly<Record<string, unknown>>) => void;
  readonly onHealthy?: () => Promise<void>;
  /**
   * Monotonic milliseconds for the health check's startup warning window. Tests only; the
   * default is `performance.now`.
   */
  readonly healthClock?: () => number;
  /**
   * Called, at most once per health interval, when the run loop starts a pass or a claim
   * heartbeat renews. It goes quiet only while the loop is stuck, so a liveness probe can tell
   * a wedged worker from one waiting out a database outage (each pass then fails fast).
   */
  readonly onProgress?: () => Promise<void>;
  /**
   * Native prepared Git only: whether each open repository session of a revision holds a
   * committed GitHub token. The worker's own prepared owner supplies it, never a Driver.
   */
  readonly repositoryGitMaterial?: (
    revisionId: string,
  ) => Promise<PreparedRepositoryGitMaterialState>;
  /** The selected native prepared Git owner observes terminal custody for the exact sessions. */
  readonly observeNativeRepositoryWithdrawal?: (
    revision: Readonly<AgentRevision>,
    sessions: readonly NativeRepositoryWithdrawalSession[],
  ) => Promise<"disposed" | "pending" | "unsafe">;
}

type Observation = NamespaceEnsureResult | NamespaceDeleteResult;
type Outcome = "success" | "pending" | "retry" | "permanent";

// A revision whose runtime is not ready yet is progress, not a failure. Recheck
// it on a short cadence so earlier transient failures on the same Work do not
// stretch readiness waits through the queue's exponential retry backoff. The
// worker is serial and each recheck is a full preparation pass (0.2-1.7 s live),
// so the cadence grows with the deployment's age, from 500 ms to 5 s at 200 s:
// a runtime that stays unready for minutes cannot take half the worker (D223).
const REVISION_READINESS_RECHECK_MS = 500;
const REVISION_READINESS_RECHECK_MAX_MS = 5_000;
const REVISION_READINESS_RECHECK_AGE_DIVISOR = 40;

// Pending reason codes for an unready revision. Compute may say why it waits.
const REVISION_PENDING_CODES: Readonly<Record<string, string>> = Object.freeze({
  WORKLOAD_UNSCHEDULABLE: "REVISION_UNSCHEDULABLE",
  WORKLOAD_IMAGE_PULL_FAILED: "REVISION_IMAGE_PULL_FAILED",
  NAMESPACE_POD_QUOTA_EXCEEDED: "NAMESPACE_POD_QUOTA_EXCEEDED",
  WORKSPACE_NODE_PENDING: "WORKSPACE_NODE_PENDING",
  WORKSPACE_SETUP_RETRYING: "WORKSPACE_SETUP_RETRYING",
  HARNESS_CREDENTIAL_BOOTSTRAP_PENDING: "HARNESS_CREDENTIAL_BOOTSTRAP_PENDING",
  CREDENTIAL_ACTIVATION_PENDING: "CREDENTIAL_ACTIVATION_PENDING",
});
const REVISION_READINESS_CODES: ReadonlySet<string> = new Set([
  "REVISION_INCOMPLETE",
  "WORKSPACE_NODE_BINDING_PENDING",
  "REPOSITORY_GIT_MATERIAL_PENDING",
  "WORKSPACE_NODE_RECONNECT_PENDING",
  ...Object.values(REVISION_PENDING_CODES),
]);

// A failed deployment whose version continueRevisionWithoutGit kept running (owner decision
// 2026-10-28): its maintenance chain continues. Every other failed deployment ends it.
const REVISION_KEPT_WITHOUT_GIT_CODES: ReadonlySet<string> = new Set([
  "REPOSITORY_GIT_TOKEN_QUARANTINED",
  "REPOSITORY_GIT_TOKEN_PENDING",
]);

function requireClaimRenewal(renewed: ClaimedWork | undefined): void {
  if (renewed === undefined) {
    throw new WorkClaimLostError();
  }
}

// A candidate revision's own deployment work: the only work that observes its OAuth bootstrap.
// An active revision's source is already consumed.
function isCandidateDeployment(claim: ClaimedWork): boolean {
  return claim.idempotencyKey === `agent_revision:${claim.revisionId}:reconcile`;
}

function isScopedDeployment(claim: ClaimedWork, revision: Readonly<AgentRevision>): boolean {
  return (
    isCandidateDeployment(claim) && revision.sandboxPolicy?.repositoryNetworkPolicy !== undefined
  );
}

function approvedRepositoryMetadata(revision: Readonly<AgentRevision>) {
  const policy = revision.sandboxPolicy?.repositoryNetworkPolicy;
  const binding = revision.credentialDeployment?.bindings.find(
    ({ consumer }) => consumer.kind === "repository",
  );
  return policy &&
    binding &&
    isNativeStagedRepositoryRevision(revision) &&
    revisionCredentialSourceSnapshot(revision, binding.sourceRef.id)?.sourceType ===
      "github-app-installation"
    ? publicRepositoryMetadataRequests(policy.grants)
    : [];
}

function needsNetworkAuthority(revision: Readonly<AgentRevision>): boolean {
  if (revision.sandboxPolicy?.additions.length) {
    return true;
  }
  if (!revision.credentialDeployment) {
    return false;
  }
  // A missing Plugin section cannot exempt an orphan request. Bypass the
  // ceiling lock only if independent authorities cover every request.
  return (
    !!revision.plugins ||
    !pluginNetworkAuthorityRetained(revision, [], approvedRepositoryMetadata(revision))
  );
}

// Hold the same ceiling lock as admission through each handoff. A DNS wildcard
// cannot replace the exact authority that allowed a private answer at deployment.
async function holdNetworkAuthority(unit: PlatformUnitOfWork, revision: Readonly<AgentRevision>) {
  const policy = revision.sandboxPolicy;
  if (!needsNetworkAuthority(revision)) {
    return true;
  }
  await unit.installations.holdSandboxNetworkPolicyCeiling("shared");
  const ceiling = await unit.installations.getSandboxNetworkPolicyCeiling();
  return (
    ceiling !== undefined &&
    (!policy || sandboxNetworkAuthorityRetained(policy, ceiling.rules)) &&
    pluginNetworkAuthorityRetained(revision, ceiling.rules, approvedRepositoryMetadata(revision))
  );
}

// A newly selected Driver must preserve the public-only restrictions of an earlier admission.
function supportsFrozenNetworkLimits(
  sandbox: SandboxDriver | undefined,
  revision: Readonly<AgentRevision>,
): boolean {
  const snapshot = revision.sandboxPolicy;
  if (!snapshot?.publicOnlyAdditions) {
    return true;
  }
  if (
    !sandbox?.admitNetworkPolicy ||
    sandbox.id !== snapshot.driverId ||
    sandbox.implementation !== snapshot.implementation
  ) {
    return false;
  }
  try {
    checkedSandboxPolicySnapshot(sandbox, snapshot.additions, snapshot.version, snapshot.defaults, {
      publicOnlyAdditions: snapshot.publicOnlyAdditions,
      ...(snapshot.deploymentGrants && { deploymentGrants: snapshot.deploymentGrants }),
      repositoryCredentials: revision.repositoryCredentials !== undefined,
    });
    return true;
  } catch {
    return false;
  }
}

function matchesRevisionDeployment(
  work: ControllerWork | undefined,
  revision: Readonly<AgentRevisionMetadata>,
): work is ControllerWork {
  return (
    work?.kind === "lifecycle" &&
    work.idempotencyKey === `agent_revision:${revision.id}:reconcile` &&
    work.namespaceId === revision.namespaceId &&
    work.agentId === revision.agentId &&
    work.revisionId === revision.id &&
    work.namespaceTarget === undefined &&
    work.agentTarget === undefined
  );
}

// A refused candidate whose stop keeps failing waits on that stop, which can block the serial
// worker for minutes (Kubernetes waits for gateway and Agent Pods to terminate). Each failed stop
// doubles its recheck from the readiness cadence up to 5 minutes, and waits at least four times
// as long as that stop took, so a blocked stop holds at most a fifth of the worker and other
// Agents' work runs between attempts (finding 1002).
const REFUSED_CANDIDATE_STOP_RECHECK_MAX_MS = 300_000;
// Refusals that authorizeRevision and resolveRevisionBackend decide again on every pass, before
// a stored refusal's stop is retried; one that no longer stands lifts the stored refusal.
const REDECIDED_REFUSAL_CODES: ReadonlySet<string> = new Set([
  "ACTOR_REVOKED",
  "AUTHORIZATION_DENIED",
  "INVALID_AGENT_PRINCIPAL",
  "HARNESS_AUTH_REQUIRED",
  "INVALID_HARNESS_AUTH",
  "INVALID_SECRET_BINDINGS",
  "BACKEND_UNAVAILABLE",
  "HARNESS_AUTH_SOURCE_CHANGED",
  "SERVICE_ACCOUNT_BACKEND_MISMATCH",
]);
const REFUSED_CANDIDATE_STOP_DURATION_FACTOR = 4;

// A repository cleanup that another pass cannot settle (an invalidated attempt or a cleanup
// error, with no session still closing) still rechecks so its obligation stays visible, but
// the delay grows with the work row's age, as for long readiness rechecks: age / 40, at least
// the configured interval and at most 10 minutes.
const REPOSITORY_CLEANUP_RECHECK_MAX_MS = 600_000;
const REPOSITORY_CLEANUP_RECHECK_AGE_DIVISOR = 40;

interface RepositoryExpiryWithdrawal {
  readonly withdrawal: "withdrawn" | "pending" | "retire-runtime";
  readonly denial?: RevisionDispatchResult;
  readonly nativeRemoval?: true;
  readonly stagedRemoval?: true;
}

type RepositoryCleanupEffect = RepositoryCleanupOutcome & {
  readonly runtime?:
    | { readonly kind: "stopped"; readonly revision: Readonly<AgentRevision> }
    | ({
        readonly kind: "expiry";
        readonly revision: Readonly<AgentRevision>;
      } & RepositoryExpiryWithdrawal);
};

interface RepositoryCleanupSettlement extends RepositoryCleanupOutcome {
  readonly code: string;
}

function ownsActiveRepositoryRevision(
  agent: Readonly<Agent> | undefined,
  revision: Readonly<AgentRevision>,
): agent is Readonly<Agent> {
  return (
    agent?.status === "active" &&
    agent.activeRevisionId === revision.id &&
    agent.servicePrincipalId === revision.servicePrincipalId
  );
}

function repositoryCleanupRecheckMs(intervalMs: number, ageMs: number): number {
  return Math.max(
    intervalMs,
    Math.min(
      REPOSITORY_CLEANUP_RECHECK_MAX_MS,
      Math.round(ageMs / REPOSITORY_CLEANUP_RECHECK_AGE_DIVISOR),
    ),
  );
}

const LOGGED_ERROR_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/u;
// A Kubernetes Status reason is one bare CamelCase word, such as Forbidden.
const LOGGED_STATUS_REASON = /^[A-Za-z]{1,64}$/u;

function loggedHttpStatus(error: unknown): number | undefined {
  const status =
    error !== null && typeof error === "object"
      ? (error as { readonly code?: unknown }).code
      : undefined;
  return typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599
    ? status
    : undefined;
}

/**
 * The HTTP status and Status reason on an error's `cause`. A Driver error that
 * replaces an SDK error, to keep private request data out of logs (a Kubernetes
 * private Secret write) or to classify it as transient, keeps them there.
 */
function causeStatusLogFields(error: object): {
  readonly status?: number;
  readonly reason?: string;
} {
  const cause = (error as { readonly cause?: unknown }).cause;
  const status = loggedHttpStatus(cause);
  if (status === undefined) {
    return {};
  }
  const reason = (cause as { readonly reason?: unknown }).reason;
  return {
    status,
    ...(typeof reason === "string" && LOGGED_STATUS_REASON.test(reason) ? { reason } : {}),
  };
}

/**
 * The cleanup failures a Compute Driver reported beside each primary failure the worker took out
 * of a ComputeCleanupFailedError, so the pass's log line still shows that cleanup failed.
 */
const computeCleanupFailures = new WeakMap<object, readonly unknown[]>();

/**
 * The failure a Compute Driver operation's outcome follows. A Driver whose cleanup also failed
 * reports both; the operation's own failure decides, so a refusal still fails at once and an
 * outage still waits, and the cleanup failure is kept for the log fields (finding 2268). A
 * primary failure that is not an object cannot carry that record, so its aggregate stays whole
 * and is classified as before. A Driver can throw one error object again (a memoized client
 * failure), so a failure without a failed cleanup clears any record it kept.
 */
function primaryComputeFailure(error: unknown): unknown {
  if (!(error instanceof ComputeCleanupFailedError)) {
    if (error !== null && typeof error === "object") {
      computeCleanupFailures.delete(error);
    }
    return error;
  }
  const primary = error.primary;
  if (primary === null || typeof primary !== "object" || error.cleanupFailures.length === 0) {
    return error;
  }
  computeCleanupFailures.set(primary, error.cleanupFailures);
  return primary;
}

/** The error class a log line may name: its own name or constructor's, else `Error`. */
function loggedErrorClass(error: unknown): string {
  const record = error !== null && typeof error === "object" ? error : undefined;
  return (
    (record === undefined
      ? undefined
      : [(record as { readonly name?: unknown }).name, record.constructor?.name].find(
          (candidate): candidate is string =>
            typeof candidate === "string" &&
            candidate !== "Error" &&
            LOGGED_ERROR_NAME.test(candidate),
        )) ?? "Error"
  );
}

/**
 * Log fields that say which dependency failed and why, without provider text:
 * a transient dependency names itself and a closed reason; any other failure
 * gives its error class and any fixed Driver request diagnostic. Other errors add
 * the HTTP status of an SDK error, its own or its cause's, and the Status reason a cause keeps.
 * A failure whose Compute cleanup also failed adds `cleanupCause`, the first cleanup failure's
 * class, so a failed cleanup never reads as a clean one (finding 2268).
 */
function revisionFailureLogFields(error: unknown): {
  readonly dependency?: string;
  readonly cause?: string;
  readonly failure?: string;
  readonly status?: number;
  readonly reason?: string;
  readonly method?: string;
  readonly grpcStatus?: number;
  readonly validationCategory?: string;
  readonly cleanupCause?: string;
} {
  return { ...primaryFailureLogFields(error), ...computeCleanupLogFields(error) };
}

/** `cleanupCause` when the Compute cleanup after this failure failed too, else nothing. */
function computeCleanupLogFields(error: unknown): { readonly cleanupCause?: string } {
  if (error === null || typeof error !== "object") {
    return {};
  }
  // A Sandbox gateway outage reaches the log as the transient failure that wraps it.
  const cause = (error as { readonly cause?: unknown }).cause;
  const cleanup =
    computeCleanupFailures.get(error) ??
    (cause !== null && typeof cause === "object" ? computeCleanupFailures.get(cause) : undefined);
  return cleanup === undefined ? {} : { cleanupCause: loggedErrorClass(cleanup[0]) };
}

function primaryFailureLogFields(error: unknown): {
  readonly dependency?: string;
  readonly cause?: string;
  readonly failure?: string;
  readonly status?: number;
  readonly reason?: string;
  readonly method?: string;
  readonly grpcStatus?: number;
  readonly validationCategory?: string;
} {
  if (error instanceof TransientDependencyError) {
    return { dependency: error.dependency, cause: error.reason, ...causeStatusLogFields(error) };
  }
  const record = error !== null && typeof error === "object" ? error : undefined;
  const errorClass = loggedErrorClass(error);
  if (error instanceof ActivationFailedError && error.permissionDenials !== undefined) {
    return { cause: errorClass, failure: error.permissionDenials.join("_") };
  }
  if (
    (error instanceof DependencyUnavailableError ||
      error instanceof SandboxRevisionUnsupportedError) &&
    error.requestDiagnostic !== undefined
  ) {
    const { method, grpcStatus, validationCategory } = error.requestDiagnostic;
    return { cause: errorClass, method, grpcStatus, validationCategory };
  }
  // Kubernetes SDK errors carry the HTTP status in `code`.
  const status = loggedHttpStatus(record);
  if (status !== undefined) {
    return { cause: errorClass, status };
  }
  return record === undefined
    ? { cause: errorClass }
    : { cause: errorClass, ...causeStatusLogFields(record) };
}

/** An invalid row: reading it again fails the same way until someone repairs it. */
function unrecoverableRead(error: unknown): boolean {
  return error instanceof ScopeViolationError || error instanceof PersistedStateInvalidError;
}

/**
 * The dependency a revision pass waits for when its failure clears by itself: within the
 * convergence deadline, without spending the attempt budget (D28). A Sandbox gateway that did not
 * answer at all (down or restarting) is one (findings 1658, 2040), at every step of the pass that
 * calls it: the candidate's preparation and an exclusive predecessor's stop, which the next pass
 * repeats. Other work (an Agent stop or deletion, a credential withdrawal, a Namespace) keeps its
 * attempt budget: it has no convergence deadline to bound the wait.
 */
function revisionDependencyFailure(error: unknown): TransientDependencyError | undefined {
  if (error instanceof TransientDependencyError) {
    return error;
  }
  return error instanceof SandboxGatewayUnavailableError
    ? new TransientDependencyError(
        "sandbox_gateway",
        "unavailable",
        "The Sandbox gateway did not answer.",
        { cause: error },
      )
    : undefined;
}

/** Why a claim-owned effect lost its claim; the `CLAIM_LOST` log line names it as `cause`. */
type ClaimLossCause =
  | "CLAIM_RENEWAL_REFUSED"
  | "CLAIM_RENEWAL_LATE"
  | "CLAIM_RENEWAL_FAILED"
  | "CLAIM_LEASE_LAPSED"
  | "WORKER_STOPPING";

/**
 * A concurrent delete moved a Namespace out of provisioning after Compute completed its ensure.
 * Participants must not provision into a deleting Namespace, so the stamp is abandoned and the
 * pass settles the setup work as superseded.
 */
class NamespaceSetupSupersededError extends Error {
  constructor() {
    super("The Namespace left provisioning before participant setup ran.");
    this.name = "NamespaceSetupSupersededError";
  }
}

/** A claim lost around an external effect. Keeps the base error's name for its callers. */
class ClaimLeaseLostError extends WorkClaimLostError {
  readonly lossCause: ClaimLossCause;

  constructor(lossCause: ClaimLossCause) {
    super();
    this.lossCause = lossCause;
  }
}

/**
 * Stopping a refused candidate failed or yielded to other Work. The pass waits as
 * `REFUSED_CANDIDATE_STOP_PENDING`, whose evidence and log keep the refusal code the stop was
 * for, and its log names the stop's own failure.
 */
class RefusedCandidateStopError extends Error {
  readonly refusal: string;
  /** How long the unfinished stop held the worker. */
  readonly durationMs: number;
  /** The stop yielded to other Work rather than failing, so it does not double the backoff. */
  readonly yielded: boolean;

  constructor(refusal: string, durationMs: number, cause: unknown) {
    super("The refused AgentRevision candidate could not be stopped.", { cause });
    this.name = "RefusedCandidateStopError";
    this.refusal = refusal;
    this.durationMs = durationMs;
    this.yielded = cause instanceof ComputeStopYieldedError;
  }

  /**
   * The refusal stands, but it is not published while its candidate may still serve: the work
   * waits on the stop's own dependency and the next pass repeats the refusal and the stop.
   */
  pending(): {
    readonly result: RevisionDispatchResult;
    readonly logFields: Readonly<Record<string, string | number>>;
  } {
    return {
      result: {
        outcome: "pending",
        code: "REFUSED_CANDIDATE_STOP_PENDING",
        refusedCandidate: this.refusal,
        refusedStopMs: this.durationMs,
        ...(this.yielded ? { refusedStopYielded: true } : {}),
      },
      logFields: { ...revisionFailureLogFields(this.cause), refusal: this.refusal },
    };
  }
}

/**
 * The pending result of an activation pass that did not finish: a dependency
 * that is converging and a known activation wait keep their own codes (D330);
 * anything else stays REVISION_FINALIZATION_INCOMPLETE.
 */
function activationPendingResult(error: unknown): {
  readonly outcome: "pending";
  readonly code: string;
  readonly dependencyFailure?: TransientDependencyError;
} {
  if (error instanceof TransientDependencyError) {
    return { outcome: "pending", code: error.code, dependencyFailure: error };
  }
  if (error instanceof ActivationPendingError) {
    return { outcome: "pending", code: error.code };
  }
  return { outcome: "pending", code: "REVISION_FINALIZATION_INCOMPLETE" };
}

function revisionPendingCode(observation: unknown): string {
  const reason = (observation as { readonly pendingReason?: unknown }).pendingReason;
  return typeof reason === "string" && Object.hasOwn(REVISION_PENDING_CODES, reason)
    ? REVISION_PENDING_CODES[reason]!
    : "REVISION_INCOMPLETE";
}

function revisionReadinessRecheckMs(ageMs: number): number {
  return Math.min(
    REVISION_READINESS_RECHECK_MAX_MS,
    Math.max(
      REVISION_READINESS_RECHECK_MS,
      Math.round(ageMs / REVISION_READINESS_RECHECK_AGE_DIVISOR),
    ),
  );
}

interface WorkerAuthorizationEvidence {
  readonly decision?: AuthorizationDecision;
  readonly authorization?: AuthorizationRequest;
}

function workerAuthorizationEvidence({ authorization, decision }: WorkerAuthorizationEvidence) {
  return {
    ...(authorization === undefined ? {} : { authorization }),
    ...(decision === undefined ? {} : { decisionReason: decision.reason }),
  };
}

interface DispatchResult extends WorkerAuthorizationEvidence {
  readonly outcome: Outcome;
  readonly code: string;
}

interface NamespaceDispatchResult extends DispatchResult {
  readonly namespaceParticipants?: readonly NamespaceLifecycleEvidence[];
  readonly observation?: Observation;
  readonly hintCode?: NamespaceHintCode;
}

function deniedAuthorization(authorization: AuthorizationRequest, decision: AuthorizationDecision) {
  return { outcome: "permanent", code: "AUTHORIZATION_DENIED", authorization, decision } as const;
}

interface RevisionDispatchResult extends DispatchResult {
  readonly candidateNotStarted?: true;
  readonly candidateStopped?: true;
  /** Register terminal retirement of this exact revision in the failure transaction. */
  readonly retirement?: "preparation" | "credential";
  /** A transient dependency failure, retried until the convergence deadline. */
  readonly dependencyFailure?: TransientDependencyError;
  /**
   * A refusal whose exclusive candidate could not be stopped yet. Its pending passes outlast
   * the attempt budget and the convergence deadline: ending the work would leave the refused
   * candidate serving with nothing left to stop it.
   */
  readonly refusedCandidate?: string;
  /** How long the refused candidate's unfinished stop took; it lengthens the recheck. */
  readonly refusedStopMs?: number;
  /** That stop yielded to other Work; later rechecks do not count it as a failure. */
  readonly refusedStopYielded?: boolean;
  readonly data?: Readonly<Record<string, unknown>>;
  readonly resultData?: Readonly<Record<string, unknown>>;
  readonly revision?: Readonly<AgentRevision>;
  readonly previous?: Readonly<AgentRevision>;
  readonly supersededBy?: Readonly<AgentRevision>;
  readonly expectedActiveRevisionId?: string;
  readonly context?: ComputeRevisionContext;
  readonly preparedSourceIds?: ReadonlySet<string>;
}

function mergeSourceIds(
  existing: ReadonlySet<string> | undefined,
  current: Iterable<string>,
): ReadonlySet<string> {
  const merged = new Set(existing);
  for (const id of current) {
    merged.add(id);
  }
  return merged;
}

class PlatformAuthorityPending extends DependencyUnavailableError {
  constructor() {
    super("Platform execution authority is temporarily unavailable.");
  }
}

class CredentialDeploymentAuthorizationError extends BaseCredentialDeploymentAuthorizationError {
  readonly denial: RevisionDispatchResult;

  constructor(denial: RevisionDispatchResult) {
    super("The staged Agent revision is no longer authorized.");
    this.denial = denial;
  }
}

type RevisionTransition =
  | { readonly kind: "network-refused" }
  // `resolved` is set when the failing transaction replaced the observed result.
  | { readonly kind: "attempt-recorded"; readonly resolved?: RevisionDispatchResult }
  | {
      readonly kind: "retry";
      readonly code: "ACTIVE_REVISION_CHANGED" | "REPOSITORY_BINDING_UNAVAILABLE";
    }
  | { readonly kind: "published" | "stopped"; readonly revision: Readonly<AgentRevision> };

class ScopedDeploymentRefusal extends RepositoryCredentialAuthorityError {
  readonly result: RevisionDispatchResult;

  constructor(result: RevisionDispatchResult) {
    super(result.code);
    this.result = result;
  }
}

function repositoryFailure(error: RepositoryCredentialAuthorityError): RevisionDispatchResult {
  return error instanceof ScopedDeploymentRefusal
    ? error.result
    : { outcome: "permanent", code: error.code };
}

/** Maximum wall time Worker waits on Compute's read-only retained credential status check. */
const OBSERVE_CREDENTIAL_DEPLOYMENT_TIMEOUT_MS = 5_000;

/**
 * Race an abortable Driver observation against `signal`. Stops waiting immediately when
 * `signal` aborts (deadline or claim loss) and discards any late Driver settlement.
 */
async function raceWithAbortSignal<T>(
  signal: AbortSignal,
  operation: () => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () =>
      reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  void aborted.catch(() => {});
  try {
    const pending = operation();
    void pending.catch(() => {});
    const result = await Promise.race([pending, aborted]);
    signal.throwIfAborted();
    return result;
  } finally {
    if (onAbort !== undefined) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

type RuntimeSuccessor =
  | { readonly kind: "none" }
  | { readonly kind: "blocked" }
  | { readonly kind: "eligible" | "legacy-held"; readonly revision: Readonly<AgentRevision> };

interface AgentStopDispatchResult extends DispatchResult {
  readonly servicePrincipalId?: string | undefined;
  readonly revisionId?: string | undefined;
}

interface CredentialWithdrawalAttempt {
  readonly credentialSourceId: string;
  /** The withdrawal's own requester, whose `agent:operate` authorizes its detach. */
  readonly requestedBy: string;
  readonly code: string;
  /** True once the delivery copy is gone or the revision could not have created one. */
  readonly revoked: boolean;
  /** Present when the requester no longer holds `agent:operate`; nothing was detached. */
  readonly denial?: Pick<DispatchResult, "authorization" | "decision">;
}

interface CredentialWithdrawalDispatchResult extends DispatchResult {
  /** One entry per pending withdrawal this pass reached; absent when none was pending. */
  readonly attempts?: readonly CredentialWithdrawalAttempt[];
}

function unrevokedAttempts(
  withdrawals: readonly Readonly<CredentialWithdrawal>[],
  code: string,
): CredentialWithdrawalAttempt[] {
  return withdrawals.map(({ credentialSourceId, requestedBy }) => ({
    credentialSourceId,
    requestedBy,
    code,
    revoked: false,
  }));
}

const CREDENTIAL_WITHDRAWAL_REQUIRES_RUNTIME_RETIREMENT =
  "CREDENTIAL_WITHDRAWAL_REQUIRES_RUNTIME_RETIREMENT";

/** Retry unconfirmed reductions; fail a refused withdrawal only after attempting the others. */
function settleCredentialWithdrawal(
  attempts: readonly CredentialWithdrawalAttempt[],
): CredentialWithdrawalDispatchResult {
  if (
    attempts.some(
      ({ revoked, denial, code }) =>
        !revoked &&
        denial === undefined &&
        code !== CREDENTIAL_WITHDRAWAL_REQUIRES_RUNTIME_RETIREMENT,
    )
  ) {
    return { outcome: "retry", code: "CREDENTIAL_WITHDRAWAL_PENDING", attempts };
  }
  const failed = attempts.find(
    ({ denial, code }) =>
      denial !== undefined || code === CREDENTIAL_WITHDRAWAL_REQUIRES_RUNTIME_RETIREMENT,
  );
  return failed === undefined
    ? { outcome: "success", code: "CREDENTIALS_WITHDRAWN", attempts }
    : { outcome: "permanent", code: failed.code, attempts };
}

/**
 * A pending withdrawal whose last attempt found its requester without `agent:operate` waits
 * for a replay: only an operator who still holds it can take it over and queue an attempt
 * that can succeed, so maintenance does not queue another denied attempt. One Compute refused
 * (CredentialWithdrawalRefusedError) waits too: an operator corrects the cause, then replays.
 */
const CREDENTIAL_WITHDRAWAL_REPLAY_REASONS: ReadonlySet<string> = new Set([
  "AUTHORIZATION_DENIED",
  "ACTOR_REVOKED",
  "CREDENTIAL_WITHDRAWAL_MISCONFIGURED",
  CREDENTIAL_WITHDRAWAL_REQUIRES_RUNTIME_RETIREMENT,
  "CREDENTIAL_WITHDRAWAL_OWNERSHIP_CONFLICT",
]);

function credentialWithdrawalAwaitsReplay(withdrawal: Readonly<CredentialWithdrawal>): boolean {
  return (
    withdrawal.lastReason !== undefined &&
    CREDENTIAL_WITHDRAWAL_REPLAY_REASONS.has(withdrawal.lastReason)
  );
}

/**
 * Later attempt series a withdrawal gets after its work runs out of attempts on a retryable
 * failure: 30 s, 1, 2 and 4 min, then every 5 min, about an hour in all.
 */
const MAX_CREDENTIAL_WITHDRAWAL_RECOVERIES = 15;
const CREDENTIAL_WITHDRAWAL_RECOVERY_BASE_MS = 30_000;
const CREDENTIAL_WITHDRAWAL_RECOVERY_MAX_MS = 300_000;
const CREDENTIAL_WITHDRAWAL_RECOVERY_SUFFIX = /:recovery:([1-9][0-9]*)$/;

/**
 * The series after the claimed one. Every series of one request shares the request's work key
 * with its number appended, so a series is queued once and the chain stays bounded; a replay is
 * a new request whose chain starts again.
 */
function nextCredentialWithdrawalRecovery(idempotencyKey: string): {
  readonly idempotencyKey: string;
  readonly number: number;
} {
  const current = CREDENTIAL_WITHDRAWAL_RECOVERY_SUFFIX.exec(idempotencyKey);
  const requestKey = current === null ? idempotencyKey : idempotencyKey.slice(0, current.index);
  const number = (current === null ? 0 : Number(current[1])) + 1;
  return { idempotencyKey: `${requestKey}:recovery:${number}`, number };
}

function credentialWithdrawalRecoveryDelayMs(recovery: number): number {
  return Math.min(
    CREDENTIAL_WITHDRAWAL_RECOVERY_MAX_MS,
    CREDENTIAL_WITHDRAWAL_RECOVERY_BASE_MS * 2 ** Math.min(recovery - 1, 10),
  );
}

/**
 * The sweep step runs on passes that follow an empty claim, and after this many claimed passes
 * in a row regardless, so a queue that is never empty cannot starve it (finding 1695).
 */
const HARNESS_EXPOSURE_SWEEP_CLAIMED_PASSES = 5;

/**
 * The operator guidance a failed stop, deletion or withdrawal logs with its code, as a fixed code
 * (findings 1694, 2245): the log sanitizer keeps no free text.
 */
function refusalHintField(
  terminal: boolean,
  code: string,
): { readonly hintCode?: OperationRefusalHintCode } {
  const hintCode = terminal ? operationRefusalHintCode(code) : undefined;
  return hintCode === undefined ? {} : { hintCode };
}

/** A revision's first pending withdrawal, preferring one that does not await a replay. */
function firstPendingCredentialWithdrawal(
  withdrawals: readonly Readonly<CredentialWithdrawal>[],
): Readonly<CredentialWithdrawal> | undefined {
  const pending = withdrawals.filter(({ state }) => state === "pending");
  return pending.find((withdrawal) => !credentialWithdrawalAwaitsReplay(withdrawal)) ?? pending[0];
}

/**
 * A pending withdrawal that needs an attempt queued: it does not await a replay, and no attempt
 * for its revision is queued or running. Every path that queues withdrawal work without an
 * operator request (maintenance, a later series) checks this, so each revision keeps one chain.
 */
async function credentialWithdrawalNeedsAttempt(
  unit: PlatformUnitOfWork,
  withdrawal: Readonly<CredentialWithdrawal>,
): Promise<boolean> {
  return (
    withdrawal.state === "pending" &&
    !credentialWithdrawalAwaitsReplay(withdrawal) &&
    !(await unit.operations.hasOutstandingCredentialWithdrawalWork(
      withdrawal.namespaceId,
      withdrawal.revisionId,
    ))
  );
}

/** Each requester's withdrawn source ids, in attempt order. */
function sourceIdsByRequester(
  attempts: readonly CredentialWithdrawalAttempt[],
): Map<string, string[]> {
  const grouped = new Map<string, string[]>();
  for (const { requestedBy, credentialSourceId } of attempts) {
    const sourceIds = grouped.get(requestedBy);
    if (sourceIds === undefined) {
      grouped.set(requestedBy, [credentialSourceId]);
    } else {
      sourceIds.push(credentialSourceId);
    }
  }
  return grouped;
}

/** The revision's Sandbox sources once each: its Harness source first, then the others. */
function revisionCredentialSourceIds(revision: Readonly<AgentRevision>): readonly string[] {
  const harnessSourceId = revisionHarnessSourceId(revision);
  return [
    ...(harnessSourceId === undefined ||
    startupModelSourceAuth(revision.harness, revision.harnessAuth) !== undefined
      ? []
      : [harnessSourceId]),
    ...(revision.credentialSources ?? [])
      .map(({ sourceId }) => sourceId)
      .filter((sourceId) => sourceId !== harnessSourceId),
  ];
}

function gatewaySourceIds(revision: Readonly<AgentRevision>): Set<string> {
  const ids = new Set(Object.values(revision.secretBindings ?? {}).map(({ source }) => source.id));
  const model = embeddedModelSourceAuth(revision.harness, revision.harnessAuth);
  if (model) {
    ids.add(model.sourceId);
  }
  return ids;
}

function revisionStartupSourceIds(
  revision: Readonly<AgentRevision>,
  scope: "admitted" | "delivery" = "admitted",
): ReadonlySet<string> {
  const ids = gatewaySourceIds(revision);
  const model = startupModelSourceAuth(revision.harness, revision.harnessAuth);
  if (model) {
    ids.add(model.sourceId);
  }
  const proxy = revision.networkProxy?.credentialSourceId;
  // A dormant proxy needs authorization, but has no Envoy copy to retire.
  if (proxy && (scope === "admitted" || enabledChannelEntries(revision.configuration).length > 0)) {
    ids.add(proxy);
  }
  return ids;
}

interface AgentDeletionDispatchResult extends DispatchResult {
  readonly retiredRevisions?: readonly Readonly<AgentRevision>[];
  readonly delayMs?: number;
  readonly abandonedProvisioningEffect?: {
    readonly workId: string;
    readonly receipt: ProvisioningEffectReceipt;
  };
}

type AgentTeardownAttempt =
  | { readonly operation: "stop"; readonly result: AgentStopDispatchResult }
  | { readonly operation: "deletion"; readonly result: AgentDeletionDispatchResult };

function agentTeardownFailure(error: unknown): DispatchResult {
  if (error instanceof WorkClaimLostError) {
    throw error;
  }
  // An unauthorized gateway cannot confirm the Sandbox is gone. Retry only if
  // authentication can recover (finding 1694).
  return error instanceof SandboxGatewayUnauthorizedError
    ? { outcome: error.transient ? "retry" : "permanent", code: error.code }
    : { outcome: "retry", code: "DEPENDENCY_UNAVAILABLE" };
}

function positiveInteger(value: number, name: string): number {
  if (!isPositiveSafeInteger(value)) {
    throw new Error(`${name} must be a positive safe integer.`);
  }
  return value;
}

function workOperation(claim: ControllerWork): string {
  if (claim.kind === "gateway_version") {
    return "agent.import_version";
  }
  if (isCredentialWithdrawalWork(claim)) {
    return "agent_revision.credential_withdrawal";
  }
  if (claim.revisionId !== undefined) {
    return "agent_revision.reconcile";
  }
  if (claim.agentTarget === "stopped") {
    return "agent.stop";
  }
  if (claim.agentTarget === "deleted") {
    return "agent.delete";
  }
  if (claim.namespaceTarget === "deleted") {
    return "namespace.delete";
  }
  if (claim.namespaceTarget === "ready") {
    return "namespace.ensure";
  }
  return "work.reconcile";
}

const SAFE_COMPUTE_FAILURE_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
const SAFE_COMPUTE_FAILURE_STAGE = /^[a-z][a-z0-9_]{0,63}$/;
const SAFE_COMPUTE_FAILURE_CLASS = /^[A-Za-z][A-Za-z0-9]{0,63}$/;

function validComputeFailureDiagnostic(
  value: ComputePrepareRevisionFailureDiagnostic | undefined,
): value is ComputePrepareRevisionFailureDiagnostic {
  return (
    value !== undefined &&
    SAFE_COMPUTE_FAILURE_CODE.test(value.code) &&
    SAFE_COMPUTE_FAILURE_STAGE.test(value.stage) &&
    (value.errorClass === undefined || SAFE_COMPUTE_FAILURE_CLASS.test(value.errorClass)) &&
    (value.message === undefined || printableComputeFailureMessage(value.message)) &&
    (value.status === undefined ||
      (Number.isSafeInteger(value.status) && value.status >= 0 && value.status <= 999))
  );
}

/** A yielded stop's log lines name how often this worker saw its stop yield (finding 1094). */
function stopYieldsField(stopYields: number | undefined): { stopYields?: number } {
  return stopYields === undefined ? {} : { stopYields };
}

function workLogFields(claim: ClaimedWork): {
  readonly workId: string;
  readonly attempt: number;
  readonly operation: string;
} {
  return {
    workId: claim.idempotencyKey,
    attempt: claim.attemptCount,
    operation: workOperation(claim),
  };
}

function agentWorkLogFields(claim: ClaimedWork) {
  return {
    ...workLogFields(claim),
    namespaceId: claim.namespaceId,
    agentId: claim.agentId,
  };
}

// The worker health check's steps, in order: the work queue read, the repository credential
// broker's admission readiness, and the readiness report (the readiness file).
type HealthDependency = "work-queue" | "repository-credential-broker" | "readiness-report";

// How long after start a failed health check only warns about a dependency that has not
// passed once in this process (finding 3297). On Kubernetes the broker is the Worker Pod's
// main container, so it always starts after the worker's native sidecar.
const HEALTH_STARTUP_WARNING_MS = 30_000;

function workerPassErrorCode(error: unknown): string {
  if (error instanceof WorkClaimLostError) {
    return "CLAIM_LOST";
  }
  if (error instanceof PostgresCommitOutcomeUnknownError) {
    return "COMMIT_OUTCOME_UNKNOWN";
  }
  if (
    (error instanceof AuditAppendUnavailableError &&
      error.reasonCode === "AUDIT_CAPACITY_EXCEEDED") ||
    (error instanceof Error &&
      "code" in error &&
      error.code === "53400" &&
      "constraint" in error &&
      error.constraint === "control_plane_audit_capacity")
  ) {
    return "AUDIT_CAPACITY_EXCEEDED";
  }
  return "WORKER_UNAVAILABLE";
}

function validDriver(driver: ComputeDriver): boolean {
  return (
    typeof driver.id === "string" &&
    driver.id.trim().length > 0 &&
    driver.capability === "compute" &&
    typeof driver.implementation === "string" &&
    driver.implementation.trim().length > 0 &&
    typeof driver.ensureNamespace === "function" &&
    typeof driver.deleteNamespace === "function" &&
    typeof driver.prepareRevision === "function" &&
    typeof driver.stopRevision === "function" &&
    typeof driver.retireRevision === "function" &&
    (driver.deleteAgentRuntimeCredentials === undefined ||
      typeof driver.deleteAgentRuntimeCredentials === "function")
  );
}

function validSandboxDriver(driver: SandboxDriver): boolean {
  return (
    typeof driver.id === "string" &&
    driver.id.trim().length > 0 &&
    driver.capability === "sandbox" &&
    typeof driver.implementation === "string" &&
    driver.implementation.trim().length > 0 &&
    Array.isArray(driver.facets) &&
    driver.facets.length > 0 &&
    driver.facets.every(isSandboxFacet) &&
    (driver.ensureNamespace === undefined || typeof driver.ensureNamespace === "function") &&
    (driver.provisionHarness === undefined || typeof driver.provisionHarness === "function") &&
    typeof driver.cleanup === "function"
  );
}

function validSecretDriver(driver: SecretDriver): boolean {
  return (
    typeof driver.id === "string" &&
    driver.id.trim().length > 0 &&
    driver.capability === "secret" &&
    typeof driver.implementation === "string" &&
    driver.implementation.trim().length > 0 &&
    typeof driver.create === "function" &&
    typeof driver.update === "function" &&
    typeof driver.compareAndSwap === "function" &&
    typeof driver.delete === "function" &&
    typeof driver.withValue === "function"
  );
}

function validLifecycleHooks(driver: Driver): boolean {
  const hooks = driver.computeLifecycleHooks;
  if (hooks === undefined) {
    return true;
  }
  if (typeof hooks !== "object" || hooks === null || Array.isArray(hooks)) {
    return false;
  }
  const phases = new Set(["beforeWorkloadStart", "beforeWorkloadStop"]);
  const candidate = hooks as unknown as Record<string, unknown>;
  return (
    Object.keys(candidate).length > 0 &&
    Object.entries(candidate).every(
      ([phase, callback]) => phases.has(phase) && typeof callback === "function",
    )
  );
}

/** A Driver's optional Namespace failure reason, kept only when bounded and printable. */
function namespaceFailureReason(observation: Observation): string | undefined {
  const reason = (observation as { readonly reason?: unknown }).reason;
  return typeof reason === "string" && reason.length > 0 && printableComputeFailureMessage(reason)
    ? reason
    : undefined;
}

function validObservation(value: unknown, namespaceId: string, target: "ready" | "deleted") {
  if (typeof value !== "object" || value === null || Object.hasOwn(value, "installationId")) {
    return false;
  }
  const observation = value as Partial<NamespaceEnsureResult & NamespaceDeleteResult>;
  if (
    observation.namespaceId !== namespaceId ||
    (observation.failure !== undefined &&
      observation.failure !== "retryable" &&
      observation.failure !== "permanent")
  ) {
    return false;
  }
  return target === "ready"
    ? typeof observation.namespaceReady === "boolean"
    : typeof observation.namespaceDeleted === "boolean";
}

function credentialActivationPrepared(
  observation: Readonly<ComputeReadiness>,
  revision: Readonly<AgentRevision>,
  compute: ComputeDriver,
): boolean {
  return (
    revision.credentialDeployment !== undefined &&
    compute.activationOrder !== "beforeCommit" &&
    typeof compute.activateRevision === "function" &&
    !observation.ready &&
    observation.preparedForCredentialActivation === true &&
    observation.pendingReason === "CREDENTIAL_ACTIVATION_PENDING" &&
    observation.runtimeFailure === undefined
  );
}

function validRevisionObservation(
  value: unknown,
  revision: Readonly<AgentRevision>,
  compute: ComputeDriver,
): boolean {
  if (typeof value !== "object" || value === null || Object.hasOwn(value, "installationId")) {
    return false;
  }
  const observation = value as Record<string, unknown>;
  if (
    observation.warnings !== undefined &&
    computePluginWarnings(observation.warnings, revision) === undefined
  ) {
    return false;
  }
  if (
    observation.preparedForCredentialActivation !== undefined &&
    !credentialActivationPrepared(value as ComputeReadiness, revision, compute)
  ) {
    return false;
  }
  return (
    observation.namespaceId === revision.namespaceId &&
    observation.agentId === revision.agentId &&
    observation.revisionId === revision.id &&
    typeof observation.ready === "boolean"
  );
}

function computePluginWarnings(
  warnings: unknown,
  revision: Readonly<AgentRevision>,
): readonly PluginDeploymentWarning[] | undefined {
  if (warnings === undefined) {
    return Object.freeze([]);
  }
  if (!Array.isArray(warnings)) {
    return undefined;
  }
  const admitted = revision.plugins?.plugins;
  if (admitted === undefined) {
    return undefined;
  }
  const seen = new Set<string>();
  const normalized: PluginDeploymentWarning[] = [];
  for (const warning of warnings) {
    if (typeof warning !== "object" || warning === null || Array.isArray(warning)) {
      return undefined;
    }
    const candidate = warning as Record<string, unknown>;
    const code = candidate.code;
    const pluginId = candidate.pluginId;
    if (
      Object.keys(candidate).length !== 2 ||
      (code !== "PLUGIN_INSTALL_FAILED" && code !== "PLUGIN_AUTH_REQUIRED") ||
      typeof pluginId !== "string" ||
      !Object.hasOwn(admitted, pluginId)
    ) {
      return undefined;
    }
    if (seen.has(pluginId)) {
      return undefined;
    }
    seen.add(pluginId);
    normalized.push({ code, pluginId });
  }
  return Object.freeze(normalized);
}

function pluginWarningsResultData(
  warnings: readonly PluginDeploymentWarning[],
): Readonly<Record<string, unknown>> | undefined {
  if (warnings.length === 0) {
    return undefined;
  }
  return Object.freeze({ warnings });
}

function safeRuntimeFailureEvidence(value: unknown): RuntimeFailureEvidence | undefined {
  try {
    return validateRuntimeFailureEvidence(value);
  } catch {
    return undefined;
  }
}

function runtimeFailureFromObservation(observation: unknown): RuntimeFailureEvidence | undefined {
  if (typeof observation !== "object" || observation === null || Array.isArray(observation)) {
    return undefined;
  }
  return safeRuntimeFailureEvidence(
    (observation as { readonly runtimeFailure?: unknown }).runtimeFailure,
  );
}

// Deployment failure codes for runtime failures that Kubernetes runtime
// entrypoints hold until restart. AUTHENTICATION_FAILED is a provider 401/403 or
// invalid-key rejection; MODEL_PROBE_CPU_STARVED ran out of a CPU budget sized
// for the container's CPU limit; the others are a probe timeout or failure, a
// failed Codex login, a missing probe configuration, and an invalid plugin
// approver configuration. Kubernetes Compute reports a workspace setup refusal
// that every init container restart repeats (finding 1677), and a runtime
// container in a crash loop as UNAVAILABLE (finding 3041). Unknown codes stay
// pending until the deadline.
const HELD_RUNTIME_FAILURE_CODES: Readonly<Record<string, string>> = Object.freeze({
  AUTHENTICATION_FAILED: "RUNTIME_AUTHENTICATION_FAILED",
  MODEL_PROBE_CPU_STARVED: "RUNTIME_CPU_STARVED",
  MODEL_PROBE_TIMEOUT: "RUNTIME_MODEL_PROBE_TIMEOUT",
  MODEL_PROBE_FAILED: "RUNTIME_MODEL_PROBE_FAILED",
  LOGIN_FAILED: "RUNTIME_LOGIN_FAILED",
  UNAVAILABLE: "RUNTIME_STARTUP_FAILED",
  INCOMPATIBLE_RESPONSE: "RUNTIME_STARTUP_FAILED",
  WORKSPACE_SETUP_REFUSED: "WORKSPACE_SETUP_REFUSED",
  REPOSITORY_ROUTE_BLOCKED: "REPOSITORY_GIT_ROUTE_BLOCKED",
});

// A dedicated Gateway or a Kubernetes Harness held on a state lock whose holder it cannot verify
// stopped (check `gateway-state-lock`). The deployment record keeps only its code, and the
// recovery differs from every other startup check, so the code names it (finding 3348).
const STATE_LOCK_DEPLOYMENT_CODE = "RUNTIME_STATE_LOCK_UNVERIFIED";

// The deployment failure codes of held runtime failures. `finalizeRevision` does not stop their
// runtime, but the failure of a version with repository credentials also queues its retirement
// (`agent_revision:<id>:repository_cleanup:retire:<hash>`), which stops it: see
// `runtimeSuccessor`.
const HELD_RUNTIME_DEPLOYMENT_CODES: ReadonlySet<string> = new Set([
  ...Object.values(HELD_RUNTIME_FAILURE_CODES),
  STATE_LOCK_DEPLOYMENT_CODE,
]);

function heldRuntimeFailureCode(evidence: RuntimeFailureEvidence): string | undefined {
  if (!Object.hasOwn(HELD_RUNTIME_FAILURE_CODES, evidence.code)) {
    return undefined;
  }
  const code = HELD_RUNTIME_FAILURE_CODES[evidence.code];
  return code === "RUNTIME_STARTUP_FAILED" && evidence.check === "gateway-state-lock"
    ? STATE_LOCK_DEPLOYMENT_CODE
    : code;
}

function convergenceDeadlineResultData(
  timeoutMs: number,
  runtimeFailure: RuntimeFailureEvidence | undefined,
): Readonly<Record<string, unknown>> {
  // Deadline data never carries a cause; only RUNTIME_MODEL_PROBE_FAILED keeps one.
  const { cause: _cause, ...evidence } = runtimeFailure ?? {};
  return Object.freeze({
    timeoutMs,
    ...(runtimeFailure === undefined ? {} : { runtimeFailure: evidence }),
  });
}

function expectedNamespaceStatus(target: NonNullable<ClaimedWork["namespaceTarget"]>) {
  return target === "ready" ? "provisioning" : "deleting";
}

const MAX_STOPPED_PREDECESSOR_RECORDS = 4_096;
const MAX_AUDITED_PENDING_LIFECYCLE_RECORDS = 4_096;

export class ControllerWorker {
  private readonly metrics: OccMetrics | undefined;
  private passOutcome: WorkOutcome = "error";
  /** The revision this pass asked Compute to prepare, if any. */
  private preparedThisPass: string | undefined;
  // Set only for a fresh deployment claim, cleared before its first possible effect.
  private untouchedCandidate: ClaimedWork | undefined;
  /**
   * The refusal this deployment pass's work still waits to publish: its latest evidence is a
   * REFUSED_CANDIDATE_STOP_PENDING deferral, or a lost claim that kept its refusal.
   */
  private refusalWait: { readonly idempotencyKey: string; readonly refusal: string } | undefined;
  private readonly state: PostgresPlatformState;
  private readonly driverConfigurations: readonly DriverConfigurationRegistration[];
  private readonly configurations = new DriverConfigurationRegistry();
  private readonly queue: PostgresWorkQueue;
  private readonly compute: ComputeDriver;
  private readonly platformDrivers: readonly import("@openclaw-enterprise/contracts").PlatformBinding[];
  private readonly namespaceLifecycleBindings: InstallationRuntimeDrivers["namespaceLifecycleBindings"];
  private readonly configuration: ConfigurationDriver | undefined;
  private readonly queueOptions: PostgresWorkQueueOptions;
  private readonly iamDriverId: string;
  private readonly iam: IAMDriver;
  private readonly resolveRevisionSecretContext: ReturnType<
    typeof createRevisionCredentialResolver
  >;
  private readonly configuredServiceAccountDriverId: string | undefined;
  private readonly nativeWorkerSupport: NativeWorkerSupport | undefined;
  private readonly secretDriver: SecretDriver | undefined;
  private provisioningController: OpenClawController | undefined;
  private startupSourceOwner: TokenServiceDriver | undefined;
  private readonly sandbox: SandboxDriver | undefined;
  private readonly sandboxRegistration: InstalledDriver | undefined;
  private connectionRevocationCursor: string | undefined;
  private connectionRevocationScanAfter = 0;
  private authenticationStateCleanup: Promise<void> | undefined;
  private nextClientCleanup = 0;
  private readonly credentialDeliveryRegistration: InstalledDriver | undefined;
  private get credentialDeploymentProxy(): CredentialProxyDriver | undefined {
    return this.credentialDeliveryRegistration?.require("credential_proxy");
  }
  private readonly githubAppIssuerOptions: GitHubAppIssuerOptions | undefined;
  private readonly startupOptions: ReturnType<typeof installationControllerOptions>;
  private readonly tokenServiceDrivers: InstallationRuntimeDrivers | undefined;
  private readonly backends: readonly BackendDefinition[];
  private readonly backendMap: ReadonlyMap<string, BackendDefinition>;
  private readonly requireComputePreflight: boolean;
  private readonly pollIntervalMs: number;
  private readonly leaseDurationMs: number;
  private readonly maxAttempts: number;
  private readonly convergenceTimeoutMs: number;
  private readonly maintenanceIntervalMs: number | undefined;
  private readonly harnessExposureSweep: HarnessExposureSweep;
  private claimedLastPass = false;
  private nextRepositoryTokenCleanup = 0;
  private claimedPassesSinceSweep = 0;
  private readonly nativeRepositorySender: NativeRepositorySender | undefined;
  private readonly repositoryPolicy: RepositoryPolicyDriver | undefined;
  private readonly repositoryAdmission: InstallationRuntimeDrivers["repositoryAdmission"];
  private readonly repositoryCleanupRetryMs: number;
  private readonly pluginDrivers: readonly PluginDriver[];
  private readonly repositoryCredentials: RepositoryCredentialLifecycle;
  private readonly mode: "development" | "production";
  private readonly emit: (event: Readonly<Record<string, unknown>>) => void;
  private readonly onHealthy: (() => Promise<void>) | undefined;
  private readonly onProgress: (() => Promise<void>) | undefined;
  private readonly repositoryGitMaterial: ControllerWorkerOptions["repositoryGitMaterial"];
  private readonly observeNativeRepositoryWithdrawal: ControllerWorkerOptions["observeNativeRepositoryWithdrawal"];
  private readonly abort = new AbortController();
  private readonly auditOtlp: AuditOtlpCollector | undefined;
  private auditOtlpLoop: Promise<void> | undefined;
  private installation: Readonly<Installation> | undefined;
  private loop: Promise<void> | undefined;
  private stopping = false;
  private closing = false;
  private lastHealthAt = 0;
  private pendingHealth: Promise<void> | undefined;
  // Set once the first health check after start has ended. That check always only warns.
  private firstHealthCheckEnded = false;
  private readonly healthClock: () => number;
  // When this process started, on `healthClock`: the startup warning window's origin.
  private startedAt = 0;
  // The health dependencies that have passed at least once in this process.
  private readonly healthyDependencies = new Set<HealthDependency>();
  private lastProgressAt = 0;
  private pendingProgress = false;
  /**
   * Predecessors this process stopped for an exclusive successor, by revision ID.
   * The dispatch guard fences a predecessor's own work during exclusive replacement,
   * so only a late effect from a lost claim (or an edit outside the worker) can
   * recreate it. Compute reports such a predecessor as a
   * not-ready successor rather than an error, so each record is stopped again
   * after one lease, then after two, four and so on: a returned predecessor is
   * always stopped again, at a cost that grows only logarithmically with time.
   */
  private readonly stoppedPredecessors = new Map<
    string,
    { readonly stoppedAt: number; readonly restopAfterMs: number }
  >();
  private readonly deployTimings = new DeploymentTimings();
  /** The last stuck-cleanup cause logged per repository cleanup work item. */
  private readonly repositoryCleanupCauses = new Map<string, string>();
  /**
   * The last pending Namespace lifecycle observation this process audited, by work
   * key. A teardown waits for Kubernetes namespaces to terminate over many passes;
   * a pass that observes the same pending state again is not audited again. The
   * terminal pass and a changed pending state are always audited.
   */
  private readonly auditedPendingLifecycle = new Map<string, string>();
  /** Work whose latest pass yielded its stop during a Gateway drain (findings 1093, 1094). */
  private readonly stopYields = new StopYields();
  /** Whether this pass deferred its work as AGENT_STOP_YIELDED. */
  private stopYieldedThisPass = false;
  /** Each claim's work creation instant on this process's monotonic clock; see `workAgeMs`. */
  private readonly workOrigins = new WeakMap<ClaimedWork, number>();

  constructor(options: ControllerWorkerOptions) {
    this.metrics = options.metrics;
    this.mode = options.mode ?? "development";
    if (this.mode !== "development" && this.mode !== "production") {
      throw new Error("The controller worker mode must be development or production.");
    }
    this.pollIntervalMs = timerDelayMs(options.pollIntervalMs ?? 250, "Worker poll interval");
    this.leaseDurationMs = timerDelayMs(options.leaseDurationMs ?? 5_000, "Worker claim lease");
    this.maxAttempts = positiveInteger(options.maxAttempts ?? 5, "Maximum worker attempts");
    this.convergenceTimeoutMs = positiveInteger(
      options.convergenceTimeoutMs ?? 900_000,
      "Worker convergence timeout",
    );
    const drivers = options.drivers;
    this.driverConfigurations = installationDriverConfigurations(drivers?.installation);
    for (const definition of this.driverConfigurations) {
      this.configurations.register(definition);
    }
    this.configuredServiceAccountDriverId = drivers?.installation.drivers.service_account?.id;
    this.nativeWorkerSupport = drivers?.installation.runtime?.nativeWorkerSupport;
    if (this.mode === "production" && drivers === undefined) {
      throw new Error("Production controller workers require Installation startup configuration.");
    }
    this.credentialDeliveryRegistration = drivers?.credentialDeliveryRegistration;
    const stagedRetirementProxy = this.credentialDeploymentProxy;
    this.queueOptions = {
      leaseDurationMs: this.leaseDurationMs,
      maxAttempts: this.maxAttempts,
      controlPlaneAuditEnabled: options.controlPlaneAuditEnabled ?? this.mode === "development",
      ...(stagedRetirementProxy?.requiresRuntimeRetirementForWithdrawal === true
        ? {
            stagedRetirementDriver: {
              id: stagedRetirementProxy.id,
              implementation: stagedRetirementProxy.implementation,
            },
          }
        : {}),
    };
    this.state = new PostgresPlatformState(options.pool, {
      workQueue: this.queueOptions,
      ...(options.auditPool === undefined ? {} : { auditPool: options.auditPool }),
      auditDelivery: {
        report: (health) => this.emit({ event: "audit.delivery_health", ...health }),
      },
    });
    this.queue = new PostgresWorkQueue(options.pool, {
      ...this.queueOptions,
      observeAudit: (observation) => this.state.observeWorkAudit(observation),
    });
    this.backends = validateBackendDefinitions(drivers?.installation.backend ?? []);
    this.backendMap = backendDefinitionMap(this.backends);
    this.iamDriverId = drivers?.installation.drivers.iam.id ?? "native-iam";
    this.iam =
      drivers === undefined
        ? new NativeIAMDriver(this.state, { id: "native-iam", implementation: "native" })
        : drivers.createIAMDriver(this.state);
    if (this.iam.capability !== "iam" || this.iam.id !== this.iamDriverId) {
      throw new Error("The selected IAM Driver is unavailable.");
    }
    const computeDriver = drivers === undefined ? options.computeDriver : drivers.computeDriver;
    if (computeDriver === undefined) {
      throw new Error("The selected Compute Driver must be explicitly provided.");
    }
    if (drivers === undefined && !validDriver(computeDriver)) {
      throw new Error("The selected Compute Driver is unavailable.");
    }
    if (
      computeDriver.activationOrder === "beforeCommit" &&
      typeof computeDriver.activateRevision !== "function"
    ) {
      throw new Error("A before-commit Compute Driver must implement activateRevision.");
    }
    this.compute = computeDriver;
    this.platformDrivers = drivers?.platformDrivers ?? [];
    this.namespaceLifecycleBindings = drivers?.namespaceLifecycleBindings;
    const selectedSecretDriver = drivers?.secretDriver;
    this.secretDriver = selectedSecretDriver;
    const selectedSecretConfiguration = drivers?.installation.drivers.secret;
    if (selectedSecretConfiguration !== undefined) {
      if (selectedSecretDriver === undefined || !validSecretDriver(selectedSecretDriver)) {
        throw new Error("The selected Secret Driver is unavailable.");
      }
      if (selectedSecretDriver.id !== selectedSecretConfiguration.id) {
        throw new Error("The selected Secret Driver does not match Installation configuration.");
      }
    }
    this.maintenanceIntervalMs =
      computeDriver.maintenanceIntervalMs === undefined
        ? undefined
        : positiveInteger(computeDriver.maintenanceIntervalMs, "Compute maintenance interval");
    this.configuration = drivers?.configurationDriver;
    if (this.configuration !== undefined && !validLifecycleHooks(this.configuration)) {
      throw new Error("The selected Configuration Driver exposes invalid lifecycle hooks.");
    }
    this.sandboxRegistration = drivers?.sandboxRegistration;
    this.githubAppIssuerOptions = options.githubAppIssuerOptions;
    this.tokenServiceDrivers = drivers;
    this.startupOptions = installationControllerOptions(drivers);
    this.sandbox = drivers?.sandboxDriver ?? options.sandboxDriver;
    if (
      (drivers?.installation.drivers.sandbox === undefined) !==
      (drivers?.sandboxDriver === undefined)
    ) {
      throw new Error("The selected Sandbox Driver requires shared startup configuration.");
    }
    if (this.sandbox !== undefined) {
      if (!validSandboxDriver(this.sandbox)) {
        throw new Error("The selected Sandbox Driver is unavailable.");
      }
      if (this.sandbox.maintenanceIntervalMs !== undefined) {
        positiveInteger(this.sandbox.maintenanceIntervalMs, "Sandbox maintenance interval");
        // Only a provider can honor existingHarnessOnly. Compute applies its own Harness
        // Deployment and would recreate a missing one during the restricted pass.
        if (this.sandbox.provisionHarness === undefined) {
          throw new Error("A Sandbox maintenance interval requires provider-owned Harnesses.");
        }
      }
      if (!validLifecycleHooks(this.sandbox)) {
        throw new Error("The selected Sandbox Driver exposes invalid lifecycle hooks.");
      }
    }
    this.requireComputePreflight =
      this.mode === "production" && drivers?.installation.drivers.compute.package === undefined;
    this.emit =
      options.emit ??
      ((event) => {
        process.stdout.write(`${JSON.stringify(event)}\n`);
      });
    if (
      options.auditOtlp &&
      !NativeIAMDriver.usesStateForAuthorization(this.iam, this.iam.authorize, this.state)
    ) {
      this.emit({ event: "audit.otlp_health", code: "AUDIT_OTLP_AUTHORITY_UNSUPPORTED" });
    } else {
      this.auditOtlp = options.auditOtlp;
    }
    this.onHealthy = options.onHealthy;
    this.healthClock = options.healthClock ?? (() => performance.now());
    this.onProgress = options.onProgress;
    this.repositoryGitMaterial = options.repositoryGitMaterial;
    this.observeNativeRepositoryWithdrawal = options.observeNativeRepositoryWithdrawal;
    this.repositoryPolicy = drivers?.repositoryPolicy;
    this.repositoryAdmission = drivers?.repositoryAdmission;
    this.nativeRepositorySender = drivers?.nativeRepositorySender;
    this.repositoryCleanupRetryMs = positiveInteger(
      this.nativeRepositorySender?.maintenanceIntervalMs ?? 30_000,
      "Repository cleanup retry interval",
    );
    this.pluginDrivers = drivers?.pluginDrivers ?? [];
    if (this.repositoryPolicy !== undefined) {
      const driver = this.repositoryPolicy;
      if (driver.capability !== "repo" || typeof driver.resolve !== "function") {
        throw new Error("The selected repository credential Driver is unavailable.");
      }
    }
    if (this.nativeRepositorySender !== undefined) {
      const sender = this.nativeRepositorySender;
      if (
        typeof sender.open !== "function" ||
        typeof sender.status !== "function" ||
        typeof sender.close !== "function" ||
        (sender.durableBrokerReceipts === true && typeof sender.checkAdmissionReady !== "function")
      ) {
        throw new Error("The selected native repository sender is unavailable.");
      }
    }
    const bound = this.repositoryAdmission?.policy;
    if (
      this.repositoryAdmission !== undefined &&
      ((this.repositoryAdmission.policyMode === "built-in"
        ? this.repositoryPolicy !== undefined
        : bound !== this.repositoryPolicy) ||
        typeof bound?.resolveBindings !== "function")
    ) {
      throw new Error("The bound repository admission owner is not selected or unavailable.");
    }
    this.harnessExposureSweep = new HarnessExposureSweep({
      state: this.state,
      queue: this.queue,
      compute: this.compute,
      signal: this.abort.signal,
      emit: (event) => this.emit(event),
    });
    this.repositoryCredentials = new RepositoryCredentialLifecycle({
      state: this.state,
      queueOptions: this.queueOptions,
      repository: bound
        ? { kind: "bound", policy: bound }
        : this.repositoryPolicy && { kind: "registered", policy: this.repositoryPolicy },
      nativeSender: this.nativeRepositorySender,
      verifyExecution: (claim, revision) =>
        this.withClaimHeartbeat(
          claim,
          (signal) =>
            this.compute.verifyRepositoryExecution?.(revision, signal) ??
            Promise.resolve(undefined),
        ),
      authorize: async (claim, revision) => {
        await this.assertRepositoryAuthority(claim, revision);
        // From here the lifecycle may inspect a live execution or open a session.
        this.untouchedCandidate = undefined;
      },
      effect: (claim, operation) => this.withClaimHeartbeat(claim, operation),
    });
    this.resolveRevisionSecretContext = createRevisionCredentialResolver({
      state: this.state,
      compute: this.compute,
      ...this.revisionHarnessCredentialDependencies,
      credentialDeliveryRef: this.credentialDeliveryRegistration?.ref,
    });
  }

  async start(): Promise<void> {
    if (this.loop !== undefined) {
      throw new Error("The controller worker is already running.");
    }
    const installation = await this.state.loadInstallation();
    if (installation === undefined) {
      throw new Error("The platform Installation must be bootstrapped before starting the worker.");
    }
    const ceiling = await this.state.read((view) =>
      view.installations.getSandboxNetworkPolicyCeiling(),
    );
    if (ceiling === undefined) {
      throw new MissingInstallationNetworkPolicyCeilingError(
        "The Installation network policy ceiling must be initialized by API startup before starting the worker.",
      );
    }
    await this.state.read(({ revisions }) =>
      requireCredentialProxySelection(revisions, this.credentialDeliveryRegistration?.ref),
    );
    this.installation = installation;
    this.startedAt = this.healthClock();
    validatePersistedNativeIAMState(await this.loadIAMState());
    this.attachLifecycleDrivers(this.iam);
    const qualifyGatewayDelivery = gatewayStartupSourceDelivery(this.tokenServiceDrivers);
    const {
      iamConfiguration,
      agentModelGrant,
      modelCredentialPreset,
      supportsCredentialDeployment,
      dedicatedModelDelivery,
    } = this.startupOptions;
    const provisioningOptions = {
      ...(dedicatedModelDelivery && { dedicatedModelDelivery }),
      oauthIssuer: oauthIssuerOperations,
      namespaceLifecycleBindings: this.namespaceLifecycleBindings,
      credentialSourceDelivery: credentialSourceDeliveryBinding(this.tokenServiceDrivers),
      gatewayStartupSourceDelivery: qualifyGatewayDelivery,
      ...(iamConfiguration === undefined ? {} : { iamConfiguration }),
      ...(agentModelGrant === undefined ? {} : { agentModelGrant }),
      ...(modelCredentialPreset === undefined ? {} : { modelCredentialPreset }),
      ...(supportsCredentialDeployment === undefined ? {} : { supportsCredentialDeployment }),
      state: this.state,
      driverConfigurations: this.driverConfigurations,
      backends: this.backends,
      recordOperations: true,
      ...(this.configuredServiceAccountDriverId === undefined
        ? {}
        : { configuredServiceAccountDriverId: this.configuredServiceAccountDriverId }),
      ...(this.nativeWorkerSupport === undefined
        ? {}
        : { nativeWorkerSupport: this.nativeWorkerSupport }),
    };
    const provisioning =
      this.repositoryAdmission === undefined
        ? new OpenClawController(installation, provisioningOptions)
        : OpenClawController.forInstallation(
            installation,
            provisioningOptions,
            this.repositoryAdmission,
          );
    const selectedSandboxDrivers = {
      sandboxDriver: this.sandbox,
      sandboxRegistration: this.sandboxRegistration,
      credentialDeliveryRegistration: this.credentialDeliveryRegistration,
    };
    if (this.sandboxRegistration !== undefined) {
      installSelectedSandboxDrivers(provisioning, selectedSandboxDrivers);
    }
    if (this.configuration !== undefined) {
      provisioning.registerDriver(this.configuration);
      provisioning.selectDriver(this.configuration.capability, this.configuration.id);
    }
    if (this.sandboxRegistration === undefined) {
      installSelectedSandboxDrivers(provisioning, selectedSandboxDrivers);
    }
    for (const driver of [
      this.iam,
      this.secretDriver,
      this.repositoryPolicy,
      this.compute,
    ] as const) {
      if (driver !== undefined) {
        provisioning.registerDriver(driver);
        provisioning.selectDriver(driver.capability, driver.id);
      }
    }
    provisioning.installPlatformDrivers(this.platformDrivers);
    provisioning.installPluginDrivers(this.pluginDrivers);
    const installedExportOwner = await installTokenServiceDriver(
      provisioning,
      this.tokenServiceDrivers,
      this.state,
      {
        role: "worker",
        repositoryTokenConfirmed: (ref, version) =>
          this.emit({
            event: "worker.openshell-git-delivery-confirmed",
            ...ref,
            sourceVersion: version,
          }),
        ...(this.githubAppIssuerOptions && { githubAppIssuerOptions: this.githubAppIssuerOptions }),
      },
    );
    this.startupSourceOwner =
      installedExportOwner && qualifyGatewayDelivery(this.compute, installedExportOwner)
        ? installedExportOwner
        : undefined;
    this.provisioningController = provisioning;
    const compute = this.compute;
    if (typeof compute.preflight === "function") {
      const result = await compute.preflight();
      if (result !== undefined) {
        for (const warning of result.warnings) {
          this.emit({
            event: "compute.preflight-warning",
            computeDriverId: compute.id,
            ...warning,
          });
        }
      }
    } else if (this.requireComputePreflight) {
      throw new Error("The selected bundled production Compute Driver requires preflight.");
    }
    this.emit({
      event: "worker.started",
      computeDriverId: this.compute.id,
      ...(this.sandbox === undefined ? {} : { sandboxDriverId: this.sandbox.id }),
    });
    this.loop = this.run();
    this.authenticationStateCleanup = this.expireAuthenticationStates(provisioning);
    const collector = this.auditOtlp;
    if (collector !== undefined) {
      this.auditOtlpLoop = runAuditOtlp({
        outbox: this.state.auditOtlpOutbox(installation.id, collector.destinationId),
        collector,
        authorize: async ({ principalId, agentId, namespaceId }) => {
          const decision = await this.iamDecision(this.iam, {
            principalId,
            action: "read_audit",
            resource: { kind: "agent", id: agentId, namespaceId },
          });
          return decision.allowed;
        },
        emit: this.emit,
        signal: this.abort.signal,
      });
    }
  }

  /**
   * Stop claiming work and running health checks. Resolves once the pass and the health check
   * in flight end, so shutdown closes the worker's other parts only after the loop that uses
   * them (finding 2997). The database pool stays open until `stop()`.
   */
  async stopLoop(): Promise<void> {
    if (!this.stopping) {
      this.stopping = true;
      this.abort.abort();
    }
    await Promise.all([this.loop, this.authenticationStateCleanup, this.auditOtlpLoop]);
    // A claim's heartbeat starts health checks that the loop does not await.
    await this.pendingHealth;
  }

  async stop(): Promise<void> {
    if (this.closing) {
      return;
    }
    this.closing = true;
    await this.stopLoop();
    await closeDriverResources(this.tokenServiceDrivers, this.state);
    this.emit({ event: "worker.stopped" });
  }

  private async sweepRepositoryTokenCopies(): Promise<void> {
    const proxy = this.credentialDeploymentProxy;
    if (
      !(proxy instanceof OpenShellCredentialProxyDriver) ||
      proxy.nativeSourceOwner ||
      Date.now() < this.nextRepositoryTokenCleanup
    ) {
      return;
    }
    this.nextRepositoryTokenCleanup = Date.now() + 60_000;
    const copies = await this.state.read(({ credentialSources }) =>
      credentialSources.listInactiveRepositoryTokenCopies(4),
    );
    for (const ref of copies) {
      try {
        const namespace = await this.state.read(({ namespaces }) =>
          namespaces.findNamespace(ref.namespaceId),
        );
        const placement = namespace && (await this.compute.resolveSandboxNamespace?.(namespace));
        if (placement?.id === ref.namespaceId) {
          await proxy.retireInactiveRepositoryToken(
            placement,
            ref,
            AbortSignal.any([this.abort.signal, AbortSignal.timeout(5_000)]),
          );
          continue;
        }
      } catch {
        this.emit({ event: "worker.repository-token-retirement-pending", ...ref });
      }
      await this.state.transact(({ credentialSources }) =>
        credentialSources.deferRepositoryTokenRetirement(ref),
      );
    }
  }

  private async run(): Promise<void> {
    while (!this.stopping) {
      // Every pass starts here, including back-to-back claims that skip the idle delay.
      this.progress();
      let claimed: ClaimedWork | undefined;
      try {
        const recovery = await this.state.transactWithQueue(
          async (unit, queue) => {
            const recovered = await queue.recoverStale();
            await failAbandonedSandboxPolicies(unit, this.installation!.id, recovered.failed);
            return recovered;
          },
          this.revisionQueueOptions(
            undefined,
            this.queueOptions.stagedRetirementDriver !== undefined,
          ),
        );
        await this.scheduleRecoveredCredentialWithdrawals(recovery.failed);
        // A sweep step asks the Sandbox gateway, up to its deadline: it runs on passes that
        // follow an empty claim, so queued work is not delayed by a gateway that does not
        // answer, and once per HARNESS_EXPOSURE_SWEEP_CLAIMED_PASSES claimed passes in a row,
        // so a saturated queue still gets one step (finding 1695).
        if (
          !this.claimedLastPass ||
          this.claimedPassesSinceSweep >= HARNESS_EXPOSURE_SWEEP_CLAIMED_PASSES
        ) {
          this.claimedPassesSinceSweep = 0;
          await this.harnessExposureSweep.step();
          await this.sweepConnectionRevocation();
          await this.sweepRepositoryTokenCopies();
          if (Date.now() >= this.nextClientCleanup) {
            this.nextClientCleanup = Date.now() + 30_000;
            const warnings = await this.provisioningController?.cleanupCredentialClients();
            for (const warning of warnings ?? []) {
              this.emit({ event: "worker.credential-client-cleanup.warning", ...warning });
            }
          }
        }
        if (this.stopping) {
          break;
        }
        const claim = await this.queue.claim();
        this.claimedLastPass = claim !== undefined;
        if (claim !== undefined) {
          claimed = claim;
          if (this.stopping) {
            // Shutdown raced the claim. No work has started, so return its attempt without
            // replacing earlier reconciliation evidence. Cleanup at the cap may not have
            // spent an attempt and cannot exhaust its retries; leave that claim to recovery.
            if (!isRepositoryCleanupWork(claim) || claim.attemptCount < this.maxAttempts) {
              await this.queue.defer(
                claim,
                { code: "WORKER_STOPPING" },
                { delayMs: 1, recordEvidence: false },
              );
            }
            break;
          }
          this.claimedPassesSinceSweep += 1;
          this.workOrigins.set(claim, performance.now() - claim.ageMs);
          const started = process.hrtime.bigint();
          this.passOutcome = "error";
          this.preparedThisPass = undefined;
          this.untouchedCandidate = undefined;
          this.refusalWait = undefined;
          this.stopYieldedThisPass = false;
          try {
            await this.process(claim);
          } catch (error) {
            this.passOutcome = error instanceof WorkClaimLostError ? "claim_lost" : "error";
            throw error;
          } finally {
            if (!this.stopYieldedThisPass) {
              this.stopYields.settled(claim.idempotencyKey);
            }
            let kind: WorkKind = "namespace_ensure";
            if (claim.kind === "gateway_version") {
              kind = "gateway_version";
            } else if (claim.kind === "provisioning") {
              kind = "agent_provisioning";
            } else if (claim.agentTarget === "sandbox_policy") {
              kind = "agent_sandbox_policy";
            } else if (claim.agentTarget === "deleted") {
              kind = "agent_delete";
            } else if (claim.agentTarget === "stopped") {
              kind = "agent_stop";
            } else if (isCredentialWithdrawalWork(claim)) {
              kind = "agent_credential_withdrawal";
            } else if (isRepositoryCleanupWork(claim)) {
              kind = "agent_repository_cleanup";
            } else if (claim.revisionId !== undefined) {
              kind = "agent_revision";
            } else if (claim.namespaceTarget === "deleted") {
              kind = "namespace_delete";
            }
            this.metrics?.observeWork(
              kind,
              this.passOutcome,
              Number(process.hrtime.bigint() - started) / 1e9,
            );
          }
          await this.health(true);
          continue;
        }
        await this.health(false);
      } catch (error) {
        if (error instanceof WorkClaimLostError && this.stopping) {
          // A graceful shutdown aborted the pass in flight. That is no failure: the work keeps
          // its claim until the lease expires, then another worker resumes it (finding 1040).
          this.emit({
            event: "worker.pass-interrupted",
            ...(claimed === undefined ? {} : workLogFields(claimed)),
            cause: "WorkerStopping",
          });
        } else {
          this.emit({
            event: "worker.error",
            code: workerPassErrorCode(error),
            ...(error instanceof ClaimLeaseLostError
              ? {
                  ...(claimed === undefined ? {} : workLogFields(claimed)),
                  cause: error.lossCause,
                }
              : {}),
          });
        }
      }
      try {
        await delay(this.pollIntervalMs, undefined, { signal: this.abort.signal });
      } catch (error) {
        if (!this.stopping) {
          throw error;
        }
      }
    }
  }

  /**
   * Milliseconds since the claimed work was created, by PostgreSQL's clock. The convergence
   * deadline and age-scaled rechecks use it. `createdAt` is on the database clock, so
   * `Date.now() - createdAt` would move the deadline by the controller's skew from it
   * (finding 1187). The claim carries PostgreSQL's age when granted, and each renewal around
   * an external effect refreshes it; this process's monotonic clock advances it in between.
   * It trails the database's age by one round trip, so it never ends work early.
   */
  private workAgeMs(claim: ClaimedWork): number {
    const origin = this.workOrigins.get(claim);
    if (origin === undefined) {
      throw new Error(`The worker has no claim time for work ${claim.idempotencyKey}.`);
    }
    return Math.max(0, performance.now() - origin);
  }

  /** Report loop progress without ever delaying the loop; see `onProgress`. */
  private progress(): void {
    const now = Date.now();
    if (
      this.onProgress === undefined ||
      this.pendingProgress ||
      now - this.lastProgressAt < Math.max(1_000, this.pollIntervalMs * 20)
    ) {
      return;
    }
    const onProgress = this.onProgress;
    this.lastProgressAt = now;
    this.pendingProgress = true;
    void (async () => onProgress())()
      .catch(() => {
        this.emit({ event: "worker.error", code: "PROGRESS_UNAVAILABLE" });
      })
      .finally(() => {
        this.pendingProgress = false;
      });
  }

  private async expireAuthenticationStates(controller: OpenClawController): Promise<void> {
    while (!this.stopping) {
      try {
        await controller.expireAuthenticationStates(32);
      } catch {
        this.emit({ event: "worker.error", code: "AUTHENTICATION_STATE_CLEANUP_FAILED" });
      }
      try {
        await delay(5_000, undefined, { signal: this.abort.signal });
      } catch (error) {
        if (!this.stopping) {
          throw error;
        }
      }
    }
  }

  /** Retire one account per maintenance pass, then wait before rescanning the same IDs. */
  private async sweepConnectionRevocation(): Promise<void> {
    if (
      !this.tokenServiceDrivers?.installation.drivers.token_service ||
      !this.provisioningController ||
      this.connectionRevocationScanAfter > Date.now()
    ) {
      return;
    }
    try {
      const [account] = await this.state.read((view) =>
        view.oauthCredentials.listRevokingOAuthSources(
          this.installation!.id,
          1,
          this.connectionRevocationCursor,
        ),
      );
      if (!account) {
        this.connectionRevocationCursor = undefined;
        this.connectionRevocationScanAfter = Date.now() + 30_000;
        return;
      }
      this.connectionRevocationCursor = account.id;
      const result = await this.provisioningController.finishConnectionRevocation(
        account.namespaceId,
        account.id,
      );
      if (result?.deleted) {
        await this.state.transact((unit) =>
          unit.audit.append({
            ...this.auditIdentity(this.installation!, {
              actorId: result.requestedBy,
              namespaceId: account.namespaceId,
            }),
            kind: "mutation",
            action: "openclaw.credential_sources.delete",
            resource: {
              kind: "credential_source",
              namespaceId: account.namespaceId,
              id: account.id,
            },
            outcome: "success",
            ...(result.removedAccessBindings.length === 0
              ? {}
              : { details: { removedAccessBindings: result.removedAccessBindings } }),
          }),
        );
      }
    } catch {
      this.emit({ event: "worker.error", code: "CONNECTION_REVOCATION_PENDING" });
    }
  }

  private async health(force: boolean): Promise<void> {
    // A stopping worker starts no check, so none rewrites readiness after its removal.
    if (this.stopping) {
      return;
    }
    if (this.pendingHealth !== undefined) {
      return this.pendingHealth;
    }
    const now = Date.now();
    if (!force && now - this.lastHealthAt < Math.max(1_000, this.pollIntervalMs * 20)) {
      return;
    }
    this.lastHealthAt = now;
    this.pendingHealth = (async () => {
      let dependency: HealthDependency = "work-queue";
      try {
        const pending = await this.queue.pending();
        this.healthyDependencies.add(dependency);
        dependency = "repository-credential-broker";
        await this.nativeRepositorySender?.checkAdmissionReady?.(AbortSignal.timeout(2000));
        this.healthyDependencies.add(dependency);
        dependency = "readiness-report";
        await this.onHealthy?.();
        this.healthyDependencies.add(dependency);
        this.emit({ event: "worker.health", status: "ready", pending });
      } catch (error) {
        // Name the step that failed and the error's class, never its message, which can carry
        // hosts or connection details (finding 3259). A dependency that has not passed once
        // yet may still be starting, such as the broker sidecar's control socket: it only
        // warns on the first check and during the startup window (finding 3297). Any other
        // failure is an error, so an outage that persists or returns is reported as one.
        const starting =
          !this.healthyDependencies.has(dependency) &&
          (!this.firstHealthCheckEnded ||
            this.healthClock() - this.startedAt < HEALTH_STARTUP_WARNING_MS);
        this.emit({
          event: starting ? "worker.health-warning" : "worker.error",
          code: "HEALTH_UNAVAILABLE",
          dependency,
          cause: loggedErrorClass(error),
        });
      } finally {
        this.firstHealthCheckEnded = true;
      }
    })().finally(() => {
      this.pendingHealth = undefined;
    });
    return this.pendingHealth;
  }

  private get revisionHarnessCredentialDependencies() {
    return {
      currentTokenServiceInstanceId: () =>
        this.provisioningController?.currentTokenServiceInstanceId(),
    };
  }

  private async loadIAMState(): Promise<NativeIAMState> {
    if (this.installation === undefined) {
      throw new Error("The worker Installation is unavailable.");
    }
    return this.state.loadNativeIAMState();
  }

  private attachLifecycleDrivers(iam: IAMDriver): void {
    if (!validLifecycleHooks(iam)) {
      throw new Error("The selected IAM Driver exposes invalid lifecycle hooks.");
    }
    const lifecycleDrivers: Driver[] = [];
    if (this.configuration?.computeLifecycleHooks !== undefined) {
      lifecycleDrivers.push(this.configuration);
    }
    const owner = this.sandboxRegistration;
    const lifecycle = owner ? owner.lifecycleDriver : this.sandbox;
    if (lifecycle?.computeLifecycleHooks !== undefined) {
      lifecycleDrivers.push(lifecycle);
    }
    const proxyOwner = this.credentialDeliveryRegistration;
    if (proxyOwner !== owner && proxyOwner?.lifecycleDriver !== undefined) {
      lifecycleDrivers.push(proxyOwner.lifecycleDriver);
    }
    if (iam.computeLifecycleHooks !== undefined) {
      lifecycleDrivers.push(iam);
    }
    if (lifecycleDrivers.length === 0) {
      return;
    }
    if (typeof this.compute.setLifecycleDrivers !== "function") {
      throw new Error("The selected Compute Driver cannot accept selected lifecycle Drivers.");
    }
    this.compute.setLifecycleDrivers(Object.freeze(lifecycleDrivers));
  }

  private async iamDecision(
    driver: IAMDriver,
    request: AuthorizationRequest,
  ): Promise<AuthorizationDecision> {
    const decision = await driver.authorize(request);
    const evidence = decision?.evidence;
    if (
      decision === null ||
      typeof decision !== "object" ||
      typeof decision.allowed !== "boolean" ||
      typeof decision.reason !== "string" ||
      decision.driverId !== driver.id ||
      evidence === null ||
      typeof evidence !== "object" ||
      (evidence.identityId !== undefined &&
        (typeof evidence.identityId !== "string" || evidence.identityId.trim().length === 0)) ||
      ![evidence.groupIds, evidence.bindingIds, evidence.roleIds, evidence.restrictionIds].every(
        (values) =>
          Array.isArray(values) &&
          values.every((value) => typeof value === "string" && value.trim().length > 0),
      )
    ) {
      throw new Error("The selected IAM Driver returned an invalid authorization decision.");
    }
    return decision;
  }

  private async checkGrant(driver: IAMDriver, authorization: AuthorizationRequest) {
    const decision = await this.iamDecision(driver, authorization);
    return decision.allowed ? undefined : deniedAuthorization(authorization, decision);
  }

  private requireDeploymentAuthorization(
    claim: ClaimedWork,
    revision: Readonly<AgentRevision>,
    denied: RevisionDispatchResult | undefined,
  ): void {
    if (denied === undefined) {
      return;
    }
    if (isScopedDeployment(claim, revision)) {
      throw new ScopedDeploymentRefusal(
        this.untouchedCandidate === claim ? { ...denied, candidateNotStarted: true } : denied,
      );
    }
    if (revision.credentialDeployment !== undefined) {
      throw new CredentialDeploymentAuthorizationError(denied);
    }
    throw new RepositoryCredentialAuthorityError(denied.code);
  }

  private async fenceScopedDeployment(
    unit: PlatformUnitOfWork,
    claim: ClaimedWork,
    revision: Readonly<AgentRevision>,
  ): Promise<Readonly<Agent>> {
    await unit.installations.holdIAMConfiguration("shared");
    if (!(await holdNetworkAuthority(unit, revision))) {
      throw new ScopedDeploymentRefusal({
        outcome: "permanent",
        code: "SANDBOX_POLICY_CEILING_CHANGED",
        ...(this.untouchedCandidate === claim && { candidateNotStarted: true }),
      });
    }
    const namespace = await unit.namespaces.lockNamespace(revision.namespaceId);
    const agent = await unit.agents.lockAgent(revision.namespaceId, revision.agentId);
    if (
      namespace?.status !== "ready" ||
      agent?.status !== "active" ||
      agent.desiredRuntimeState !== "running" ||
      agent.servicePrincipalId !== revision.servicePrincipalId
    ) {
      if (revision.repositoryCredentials !== undefined || isScopedDeployment(claim, revision)) {
        throw new RepositoryCredentialAuthorityError("REPOSITORY_REVISION_STOPPED");
      }
      throw new DependencyUnavailableError("The staged Agent revision is no longer current.");
    }
    // A withdrawal can commit while the final Compute dispatch waits on this
    // same lock, including after the active revision pointer was published.
    if (
      this.repositoryAdmission?.live &&
      revision.repositoryCredentials &&
      (await unit.operations.findWork(repositoryRemovalWorkKey(revision.id)))
    ) {
      throw new RepositoryCredentialAuthorityError("REPOSITORY_BINDING_UNAVAILABLE");
    }
    this.requireDeploymentAuthorization(
      claim,
      revision,
      await this.authorizeDeploymentActor(claim, agent, revision, "reconcile", unit),
    );
    return agent;
  }

  private withRevisionDispatch<T>(
    claim: ClaimedWork,
    revision: Readonly<AgentRevision>,
    effect: (committed: Promise<void>) => Promise<T>,
  ): Promise<T> {
    if (
      !isScopedDeployment(claim, revision) &&
      !needsNetworkAuthority(revision) &&
      !(this.repositoryAdmission?.live && revision.repositoryCredentials)
    ) {
      return this.withClaimHeartbeat(claim, () => effect(Promise.resolve()));
    }
    return this.withClaimHeartbeat(claim, (signal) =>
      this.dispatchFencedRevisionWrite(claim, revision, effect, signal),
    );
  }

  private async dispatchFencedRevisionWrite<T>(
    claim: ClaimedWork,
    revision: Readonly<AgentRevision>,
    effect: (committed: Promise<void>) => Promise<T>,
    signal?: AbortSignal,
    check?: (
      unit: PlatformUnitOfWork,
      queue: Pick<PostgresWorkQueue, "repositoryExpiryState">,
      agent: Readonly<Agent>,
    ) => Promise<void>,
  ): Promise<T> {
    // Hand off under the same IAM, Namespace, Agent and claim locks as the
    // decision. Keep the Driver in its original context and await it after release.
    const dispatch = AsyncLocalStorage.bind(async (committed: Promise<void>) => effect(committed));
    let pending: Promise<T> | undefined;
    try {
      // The callback awaits the fence before dispatch. Give the Driver this transaction's
      // completion so nested writes can wait outside the locks, including on rollback.
      const committed: Promise<void> = this.state.transactWithQueue(
        async (unit, queue) => {
          const agent = await this.fenceScopedDeployment(unit, claim, revision);
          await check?.(unit, queue, agent);
          requireClaimRenewal(await queue.heartbeat(claim));
          signal?.throwIfAborted();
          this.untouchedCandidate = undefined;
          pending = dispatch(committed);
          // The Driver can reject while the transaction is finishing.
          void pending.catch(() => {});
        },
        { ...this.queueOptions, readCommitted: true },
      );
      await committed;
    } catch (error) {
      await pending?.catch(() => {});
      throw error;
    }
    return pending!;
  }

  private withStagedHandoffFence<T>(
    claim: ClaimedWork,
    revision: Readonly<AgentRevision>,
    activating: boolean,
    preparedSourceIds: ReadonlySet<string>,
    effect: (committed: Promise<void>) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    return this.dispatchFencedRevisionWrite(
      claim,
      revision,
      effect,
      signal,
      async (unit, queue, agent) => {
        const { namespaceId, agentId, id: revisionId } = revision;
        const newest = (
          await unit.revisions.listRevisionMetadata(namespaceId, agentId, { runtimeOnly: true })
        ).at(-1);
        if (
          newest?.id !== revisionId ||
          claim.revisionId !== revisionId ||
          (activating && agent.activeRevisionId !== revisionId)
        ) {
          throw new DependencyUnavailableError("The staged Agent revision is no longer current.");
        }
        const repositoryBinding = revision.credentialDeployment?.bindings.find(
          ({ consumer }) => consumer.kind === "repository",
        );
        if (repositoryBinding) {
          const snapshot = revisionCredentialSourceSnapshot(
            revision,
            repositoryBinding.sourceRef.id,
          );
          if (!snapshot) {
            throw new DependencyUnavailableError("The staged Repository authority is unavailable.");
          }
          const { source, withdrawal } = await resolveRevisionCredentialSource(
            this.state,
            revision,
            snapshot,
            unit,
          );
          const removal = await queue.repositoryExpiryState({ namespaceId, agentId, revisionId });
          const alreadyRevoked = !preparedSourceIds.has(repositoryBinding.sourceRef.id);
          // A confirmed withdrawal has already detached Git. It must not prevent
          // maintenance of the remaining non-repository routes.
          if (
            removal === "retiring" ||
            (!(alreadyRevoked && withdrawal?.state === "revoked") &&
              (removal !== undefined ||
                !repositoryAccessAuthorizesStagedRevision(
                  agent.repositoryAccess,
                  revision,
                  source,
                  (input) =>
                    resolveGitHubRepositorySourceBinding(
                      this.tokenServiceDrivers?.repositoryRegistry,
                      input,
                    ),
                )))
          ) {
            throw new DependencyUnavailableError("The staged Repository authority is unavailable.");
          }
        }
        this.requireDeploymentAuthorization(
          claim,
          revision,
          await this.authorizeRevisionResources(
            claim,
            revision,
            "reconcile",
            unit,
            preparedSourceIds,
          ),
        );
      },
    );
  }

  private async stagedRevision(
    claim: ClaimedWork,
    operation: "activateRevision" | "deactivateRevision",
    revision: Readonly<AgentRevision>,
    signal: AbortSignal,
    context?: ComputeRevisionContext,
    preparedSourceIds?: ReadonlySet<string>,
    activating = false,
  ): Promise<void> {
    const stage = this.compute[operation];
    if (typeof stage !== "function") {
      throw new Error(`The selected production Compute Driver requires ${operation}.`);
    }
    if (operation === "activateRevision") {
      if (revision.platform?.length && !context?.authorizePlatform) {
        throw new DependencyUnavailableError("Platform execution unavailable.");
      }
      await context?.authorizePlatform?.();
      if (!this.revisionPluginDriverAvailable(revision)) {
        throw new Error("PLUGIN_DRIVER_MISMATCH");
      }
      validateExecutionAdmission(this.compute, revision, this.credentialDeliveryRegistration?.ref);
      validateRepositoryNetworkPolicy(this.compute, revision);
    }
    signal.throwIfAborted();
    const applyStage = async (stageContext = context) => {
      if (operation === "activateRevision") {
        this.stoppedPredecessors.delete(revision.id);
      }
      try {
        await Reflect.apply(stage, this.compute, [revision, stageContext]);
      } catch (error) {
        throw primaryComputeFailure(error);
      }
    };
    if (
      operation === "activateRevision" &&
      revision.credentialDeployment !== undefined &&
      preparedSourceIds !== undefined
    ) {
      await this.withStagedHandoffFence(
        claim,
        revision,
        activating,
        preparedSourceIds,
        (committed) =>
          applyStage(
            context && {
              ...context,
              // Activation can re-enter preparation. Bind configuration to this handoff too.
              ...(context.configureCredentialDeployment && {
                configureCredentialDeployment: (expected, signal) =>
                  this.configureCredentialDeployment(claim, revision, expected, signal, committed),
              }),
              dispatchStagedWrite: async (send) => {
                await committed;
                return this.withStagedHandoffFence(
                  claim,
                  revision,
                  activating,
                  preparedSourceIds,
                  () => send(),
                  signal,
                );
              },
            },
          ),
        signal,
      );
    } else if (
      operation === "activateRevision" &&
      (revision.sandboxPolicy?.repositoryNetworkPolicy !== undefined ||
        needsNetworkAuthority(revision))
    ) {
      await this.withRevisionDispatch(claim, revision, () => applyStage());
    } else {
      await applyStage();
    }
  }

  private shouldActivateAfterCommit(compute: ComputeDriver): boolean {
    return (
      compute.activationOrder !== "beforeCommit" &&
      (this.mode === "production" || typeof compute.activateRevision === "function")
    );
  }

  private shouldActivatePublishedRevision(compute: ComputeDriver): boolean {
    return this.mode === "production" || typeof compute.activateRevision === "function";
  }

  private sandboxMaintenanceInterval(revision: Readonly<AgentRevision>): number | undefined {
    return this.sandbox?.id === revision.sandboxDriverId
      ? this.sandbox?.maintenanceIntervalMs
      : undefined;
  }

  private revisionMaintenanceInterval(revision: Readonly<AgentRevision>): number | undefined {
    const repositoryInterval =
      revision.repositoryCredentials === undefined
        ? undefined
        : (this.nativeRepositorySender?.maintenanceIntervalMs ?? 30_000);
    const standingInterval = revision.repositoryCredentials?.standingApprovalId
      ? Math.max(100, Math.min(10_000, (this.repositoryCredentials.validate(revision) ?? 1) * 100))
      : undefined;
    const intervals = [
      // Kubernetes has no general maintenance interval. Recheck independently
      // revocable credential grants, never the deployer's continued ability to deploy.
      revision.platform?.length &&
      (revisionCredentialSourceIds(revision).length ||
        revisionStartupSourceIds(revision).size ||
        isServiceAccountHarnessAuth(revision.harnessAuth))
        ? 60_000
        : undefined,
      this.maintenanceIntervalMs,
      repositoryInterval,
      standingInterval,
      this.sandboxMaintenanceInterval(revision),
    ].filter((interval): interval is number => interval !== undefined);
    return intervals.length === 0 ? undefined : Math.min(...intervals);
  }

  private async assertRepositoryAuthority(
    claim: ClaimedWork,
    revision: Readonly<AgentRevision>,
  ): Promise<void> {
    if (this.stopping || this.abort.signal.aborted) {
      throw new WorkClaimLostError();
    }
    const { namespace, agent, active } = await this.state.read(async (view) => {
      const namespace = await view.namespaces.findNamespace(revision.namespaceId);
      const agent = await view.agents.findAgent(revision.namespaceId, revision.agentId);
      const active =
        agent?.activeRevisionId === undefined
          ? undefined
          : await view.revisions.findRevision(
              revision.namespaceId,
              revision.agentId,
              agent.activeRevisionId,
            );
      return { namespace, agent, active };
    });
    if (
      namespace?.status !== "ready" ||
      agent?.desiredRuntimeState !== "running" ||
      agent.servicePrincipalId !== revision.servicePrincipalId
    ) {
      throw new RepositoryCredentialAuthorityError("REPOSITORY_REVISION_STOPPED");
    }
    if (
      agent.activeRevisionId !== undefined &&
      agent.activeRevisionId !== revision.id &&
      (active === undefined || active.revision >= revision.revision)
    ) {
      throw new RepositoryCredentialAuthorityError("REPOSITORY_REVISION_SUPERSEDED");
    }
    this.requireDeploymentAuthorization(
      claim,
      revision,
      await this.authorizeRevision(claim, agent, revision, "reconcile"),
    );
    const backend = await this.resolveRevisionBackend(revision);
    if (backend !== undefined) {
      throw new RepositoryCredentialAuthorityError(backend.code);
    }
    if (typeof this.compute.validateRepositoryCredentials !== "function") {
      throw new RepositoryCredentialAuthorityError("REPOSITORY_RUNTIME_UNSUPPORTED");
    }
    try {
      this.compute.validateRepositoryCredentials(revision.harness, revision.sandboxDriverId);
    } catch (error) {
      throw new RepositoryCredentialAuthorityError(
        error instanceof SandboxRepositoryRecipientUnverifiedError
          ? error.code
          : "REPOSITORY_RUNTIME_UNSUPPORTED",
      );
    }
  }

  private async assertCurrentRepositoryAuthority(
    claim: ClaimedWork,
    revision: Readonly<AgentRevision>,
    verifyMembership = false,
  ): Promise<ReadonlySet<string> | undefined> {
    if (revision.credentialDeployment === undefined) {
      await this.assertRepositoryAuthority(claim, revision);
      this.repositoryCredentials.validate(revision);
      return undefined;
    }
    if (!isNativeStagedRepositoryRevision(revision)) {
      throw new RepositoryCredentialAuthorityError("REPOSITORY_RUNTIME_UNSUPPORTED");
    }
    validateExecutionAdmission(this.compute, revision, this.credentialDeliveryRegistration?.ref);
    if (!this.repositoryAdmission?.live) {
      this.repositoryCredentials.validate(revision);
    }
    const backend = await this.resolveRevisionBackend(revision);
    if (backend !== undefined) {
      throw new RepositoryCredentialAuthorityError(backend.code);
    }
    const authorized = await this.withClaimHeartbeat(claim, (signal) =>
      this.authorizedCredentialDeployment(claim, revision, signal, verifyMembership),
    );
    return new Set(authorized.sources.keys());
  }

  private async prepareRevision(
    claim: ClaimedWork,
    revision: Readonly<AgentRevision>,
    context: ComputeRevisionContext,
  ): Promise<{
    readonly observation: ComputeReadiness;
    readonly context: ComputeRevisionContext;
    readonly preparedSourceIds?: ReadonlySet<string>;
  }> {
    if (!this.revisionPluginDriverAvailable(revision)) {
      throw new Error("PLUGIN_DRIVER_MISMATCH");
    }
    validateExecutionAdmission(this.compute, revision, this.credentialDeliveryRegistration?.ref);
    validateRepositoryNetworkPolicy(this.compute, revision);
    const timing = this.deployTimings.beginPreparation(claim.idempotencyKey);
    try {
      const prepared = await captureChannelDurations(revision.id, timing?.channel, () =>
        this.prepareRevisionPass(claim, revision, context),
      );
      timing?.observeReadiness(prepared.observation);
      return prepared;
    } catch (failure) {
      const error = primaryComputeFailure(failure);
      // The worker aborted Compute itself, on a lost claim or a graceful shutdown: the pass's
      // own claim-loss or interruption record explains it, so there is no Compute failure to
      // describe (finding 1040).
      // A predecessor's stop that yielded is no preparation failure: the candidate is untouched.
      if (error instanceof WorkClaimLostError || error instanceof ComputeStopYieldedError) {
        throw error;
      }
      let diagnostic: ComputePrepareRevisionFailureDiagnostic | undefined;
      try {
        diagnostic = this.compute.describePrepareRevisionFailure?.(error);
      } catch {
        // Diagnostics must never replace the Compute failure that owns retry behavior.
      }
      if (validComputeFailureDiagnostic(diagnostic)) {
        this.emit({
          event: "worker.compute-prepare-failed",
          ...workLogFields(claim),
          namespaceId: revision.namespaceId,
          agentId: revision.agentId,
          revisionId: revision.id,
          computeDriverId: this.compute.id,
          code: diagnostic.code,
          step: diagnostic.stage,
          // Includes renewing the claim before calling Compute. This does not say the Driver ran.
          candidatePreparationReached: this.preparedThisPass === revision.id,
          ...(diagnostic.errorClass === undefined ? {} : { errorClass: diagnostic.errorClass }),
          ...(diagnostic.message === undefined ? {} : { message: diagnostic.message }),
          ...(diagnostic.status === undefined ? {} : { status: diagnostic.status }),
        });
      }
      throw error;
    } finally {
      timing?.finish();
    }
  }

  private platformContext(
    namespace: Namespace,
    revision: AgentRevision,
    frozen: NonNullable<AgentRevision["platform"]>[number],
  ) {
    const driver = this.platformDrivers.find(
      (d) => d.id === frozen.id && d.implementation === frozen.implementation,
    );
    if (!driver) {
      throw new DependencyUnavailableError("Platform registration unavailable.");
    }
    return {
      driver,
      context: {
        installationId: this.installation!.id,
        namespace,
        agentId: revision.agentId,
        revisionId: revision.id,
        registration: frozen.registration,
        settings: frozen.manifest,
        frozen,
        signal: this.abort.signal,
      },
    };
  }

  private async withdrawPlatform(claim: ClaimedWork, revision: AgentRevision) {
    await this.state.transactWithQueue(async (unit, queue) => {
      await this.lockClaimScope(unit, claim);
      requireClaimRenewal(await queue.heartbeat(claim));
      await this.recordPlatformWithdrawal(unit, claim, revision);
    });
  }

  private async recordPlatformWithdrawal(
    unit: PlatformUnitOfWork,
    claim: ClaimedWork,
    revision: AgentRevision,
  ) {
    const saved = await unit.agents.platformState(revision.namespaceId, revision.agentId);
    if (saved.withdrawn.includes(revision.id)) {
      return;
    }
    await unit.agents.savePlatformState(revision.namespaceId, revision.agentId, {
      ...saved,
      withdrawn: [...saved.withdrawn, revision.id],
    });
    await unit.operations.append({
      action: "reconcile",
      kind: "agent_revision",
      namespaceId: revision.namespaceId,
      resourceId: revision.id,
      actorId: claim.actorId,
      target: CREDENTIAL_WITHDRAWAL_TARGET,
      operationId: "platform-" + randomUUID(),
    });
  }

  private async checkPlatformAuthorization(
    claim: ClaimedWork,
    agent: Agent,
    revision: AgentRevision,
    unit?: PlatformUnitOfWork,
  ): Promise<RevisionDispatchResult | undefined> {
    try {
      // Disabling a human account invalidates pending work even when its IAM
      // bindings remain. Completed work uses the revision's resource checks.
      const enabled = (state: PlatformUnitOfWork) =>
        state.installations.holdPrincipalAccount(claim.actorId);
      if (
        isCandidateDeployment(claim) &&
        !(await (unit ? enabled(unit) : this.state.transact(enabled)))
      ) {
        return {
          outcome: "permanent",
          code: "ACTOR_REVOKED",
          authorization: {
            principalId: claim.actorId,
            action: "deploy",
            resource: { kind: "agent", id: agent.id, namespaceId: agent.namespaceId },
          },
        };
      }
      return await this.authorizeRevision(claim, agent, revision, "reconcile", unit);
    } catch (error) {
      if (error instanceof WorkClaimLostError) {
        throw error;
      }
      throw new PlatformAuthorityPending();
    }
  }

  private async authorizePlatform(claim: ClaimedWork, revision: AgentRevision) {
    const { namespaceId, agentId } = revision;
    this.abort.signal.throwIfAborted();
    const { agent, saved, namespace, latest } = await this.state.read(async (view) => ({
      agent: await view.agents.findAgent(namespaceId, agentId),
      saved: await view.agents.platformState(namespaceId, agentId),
      namespace: await view.namespaces.findNamespace(namespaceId),
      latest: (await view.revisions.pageRevisionSummaries(namespaceId, agentId, { limit: 1 }))
        .revisions[0],
    }));
    if (
      !agent ||
      agent.status !== "active" ||
      agent.desiredRuntimeState !== "running" ||
      namespace?.status !== "ready" ||
      saved.withdrawn.includes(revision.id) ||
      (latest?.id !== revision.id && agent.activeRevisionId !== revision.id)
    ) {
      throw new DependencyUnavailableError("Platform execution unavailable.");
    }
    const denied = await this.checkPlatformAuthorization(claim, agent, revision);
    if (denied) {
      if (
        (revision.platform?.length || saved.publishedDetach === revision.id) &&
        denied.outcome === "permanent"
      ) {
        await this.withdrawPlatform(claim, revision);
      }
      this.requireDeploymentAuthorization(claim, revision, denied);
    }
    requireClaimRenewal(await this.queue.heartbeat(claim));
    return namespace;
  }

  private async preparePlatformContext(
    claim: ClaimedWork,
    revision: AgentRevision,
  ): Promise<Pick<ComputeRevisionContext, "authorizePlatform" | "platform">> {
    const authorizePlatform = async () => {
      await this.authorizePlatform(claim, revision);
    };
    const namespace = await this.authorizePlatform(claim, revision);
    const platform = revision.platform!.map((frozen) => {
      const { driver, context } = this.platformContext(namespace, revision, frozen);
      const contribution = driver.prepareRevision(context);
      if (
        contribution.registrationId !== frozen.id ||
        !isDeepStrictEqual(contribution.manifest, frozen.manifest)
      ) {
        throw new DependencyUnavailableError("Platform contribution changed.");
      }
      return contribution;
    });
    return { platform, authorizePlatform };
  }

  private async releasePlatform(claim: ClaimedWork) {
    const ns = claim.namespaceId;
    const id = claim.agentId!;
    try {
      const revision = await this.state.read(async (view) => {
        if (!(await view.agents.findAgentForBrowsing(ns, id))) {
          return null;
        }
        const saved = await view.agents.platformState(ns, id);
        if (!saved.withdrawn.includes(claim.revisionId!)) {
          throw new Error("Missing withdrawal.");
        }
        return view.revisions.findRevision(ns, id, claim.revisionId!);
      });
      if (revision === null) {
        requireClaimRenewal(await this.queue.heartbeat(claim));
        await this.queue.complete(claim, { code: "AGENT_DELETED" });
        this.passOutcome = "success";
        return;
      }
      // A published detach has no registrations. The recorded withdrawal
      // above still authorizes cleanup of that exact candidate.
      if (!revision) {
        throw new Error("Invalid withdrawal.");
      }
      await this.closeRevisionCredentials(claim, revision);
      await this.withClaimHeartbeat(claim, () => this.compute.stopRevision(revision));
      await this.retireRevisionCredentials(claim, revision);
      await this.state.transactWithQueue(async (unit, queue) => {
        await this.lockClaimScope(unit, claim);
        requireClaimRenewal(await queue.heartbeat(claim));
        await unit.agents.compareAndClearActiveRevision(ns, id, revision.id);
        const latest = (await unit.revisions.pageRevisionSummaries(ns, id, { limit: 1 }))
          .revisions[0];
        if (
          latest?.id === revision.id &&
          !(await unit.agents.findAgent(ns, id))?.activeRevisionId
        ) {
          await unit.agents.transitionAgentDesiredRuntimeState(ns, id, "running", "stopped");
        }
        await this.appendPlatformCleanup(unit, claim, revision);
        await queue.complete(claim, { code: "PLATFORM_WITHDRAWN" });
      });
      this.passOutcome = "success";
    } catch (error) {
      if (error instanceof WorkClaimLostError) {
        throw error;
      }
      await this.queue.defer(claim, { code: "PLATFORM_RELEASE_PENDING" }, { delayMs: 5000 });
      this.passOutcome = "pending";
    }
  }

  private async prepareRevisionPass(
    claim: ClaimedWork,
    revision: Readonly<AgentRevision>,
    context: ComputeRevisionContext,
  ): Promise<{
    readonly observation: ComputeReadiness;
    readonly context: ComputeRevisionContext;
    readonly preparedSourceIds?: ReadonlySet<string>;
  }> {
    if (revision.platform?.length) {
      context = { ...context, ...(await this.preparePlatformContext(claim, revision)) };
      const pins = await this.compute.admitPlatform?.(
        revision.namespaceId,
        revision.platform,
        revision,
      );
      if (!isDeepStrictEqual(pins, revision.platform)) {
        throw new DependencyUnavailableError("Platform inputs changed.");
      }
    }
    // Preparing a revision can recreate its runtime, so it is no longer known stopped.
    this.stoppedPredecessors.delete(revision.id);
    let earlier: readonly Readonly<AgentRevisionMetadata>[] = [];
    if (this.compute.requiresStoppedPredecessors?.(revision) === true) {
      earlier = await this.state.read(async (view) =>
        (
          await view.revisions.listRevisionMetadata(revision.namespaceId, revision.agentId, {
            runtimeOnly: true,
          })
        ).filter((candidate) => candidate.revision < revision.revision),
      );
      await this.stopPredecessors(claim, earlier, revision);
    }
    try {
      return await this.prepareAfterPredecessors(claim, revision, context);
    } catch (error) {
      // A failed pass may stem from a predecessor that came back; sweep it again.
      for (const previous of earlier) {
        this.stoppedPredecessors.delete(previous.id);
      }
      throw error;
    }
  }

  /**
   * Stops every predecessor before exclusive replacement prepares its candidate, so the
   * Harness's single-writer volumes are never mounted twice. A predecessor's Gateway drain yields
   * like a stopped Agent's (`drain` "yield", finding 1090): the pass ends pending as
   * `PREDECESSOR_STOP_YIELDED` before the candidate is touched, and the next pass repeats the
   * idempotent stop, which resumes the drain. The Harness is deleted only after the Gateway's Pods
   * are gone, and the candidate is prepared only after every predecessor's stop returned in this
   * pass. A newer deployment can take over the sweep and stop both revisions.
   */
  private async stopPredecessors(
    claim: ClaimedWork,
    earlier: readonly Readonly<AgentRevisionMetadata>[],
    candidate: Readonly<AgentRevision> | undefined,
    drain: "yield" | "wait" = "yield",
    load: (
      listed: Readonly<AgentRevisionMetadata>,
    ) => Promise<Readonly<AgentRevision> | undefined> = (listed) =>
      this.state.read((view) =>
        view.revisions.findRevision(listed.namespaceId, listed.agentId, listed.id),
      ),
  ): Promise<void> {
    const scopedCandidate =
      candidate && (isScopedDeployment(claim, candidate) || needsNetworkAuthority(candidate))
        ? candidate
        : undefined;
    for (const listed of earlier) {
      const record = this.stoppedPredecessors.get(listed.id);
      if (this.stoppedRecently(listed.id)) {
        continue;
      }
      // By default, decode only a predecessor this pass stops; a recently stopped one is skipped
      // unread (finding 1323). One that is gone went with its Agent or Namespace, whose own
      // teardown stops it.
      const previous = await load(listed);
      if (previous === undefined) {
        continue;
      }
      const replacement =
        candidate && (candidate.platform?.length || previous.platform?.length)
          ? candidate
          : undefined;
      if (replacement) {
        await this.authorizePlatform(claim, replacement);
      }
      const queueOptions =
        scopedCandidate || replacement
          ? { ...this.queueOptions, readCommitted: true }
          : this.queueOptions;
      const stopResult = await this.state.transactWithQueue(async (unit, queue) => {
        if (replacement && !scopedCandidate) {
          await unit.installations.holdIAMConfiguration("shared");
        }
        const agent = scopedCandidate
          ? await this.fenceScopedDeployment(unit, claim, scopedCandidate)
          : await this.lockClaimAgent(unit, claim);
        if ((await queue.heartbeat(claim)) === undefined) {
          throw new WorkClaimLostError();
        }
        this.untouchedCandidate = undefined;
        if (agent?.activeRevisionId !== previous.id || claim.revisionId === undefined) {
          return;
        }
        // Waiting for the Agent lock can outlive the earlier grant. Include
        // detach, where only the serving predecessor has Platform inputs.
        if (replacement) {
          const denied = await this.checkPlatformAuthorization(claim, agent, replacement, unit);
          this.requireDeploymentAuthorization(claim, replacement, denied);
        }
        const operation = await unit.agents.findPredecessorReplacement(
          previous.namespaceId,
          previous.agentId,
        );
        if (
          operation?.predecessorRevisionId === previous.id &&
          operation.phase === "pre-stop" &&
          operation.candidateRevisionId !== claim.revisionId
        ) {
          // Release the live claim so the winning deployment can run immediately.
          await queue.defer(claim, { code: "PREDECESSOR_STOP_RETARGETED" });
          return "retargeted" as const;
        }
        return unit.agents.recordPredecessorReplacement(previous.namespaceId, previous.agentId, {
          predecessorRevisionId: previous.id,
          candidateRevisionId: claim.revisionId,
          phase: "stopping",
        });
      }, queueOptions);
      if (stopResult === "retargeted") {
        // The transaction already released this claim and refunded its attempt.
        throw new WorkClaimLostError();
      }
      let replacementCandidateId: string | undefined;
      if (
        stopResult?.phase === "stopping" &&
        stopResult.predecessorRevisionId === previous.id &&
        stopResult.candidateRevisionId === claim.revisionId
      ) {
        this.deployTimings.recordPredecessorStopping(claim.idempotencyKey, stopResult.stoppingAt);
        if (candidate?.id === stopResult.candidateRevisionId) {
          replacementCandidateId = candidate.id;
        }
      }
      await this.closeRevisionCredentials(claim, previous);
      if (drain === "wait") {
        await this.withClaimHeartbeat(claim, () => this.compute.stopRevision(previous));
        await this.retireRevisionCredentials(claim, previous);
      } else {
        try {
          await capturePredecessorStop(replacementCandidateId, previous.id, () =>
            this.stopYieldingDrain(claim, previous),
          );
        } catch (error) {
          throw error instanceof ComputeStopYieldedError
            ? new PredecessorStopYieldedError(error)
            : error;
        }
      }
      // A failed candidate may never publish. Record the serving predecessor's
      // confirmed stop now, before any attempt to start its replacement.
      if (previous.platform?.length && stopResult?.phase === "stopping") {
        await this.state.transactWithQueue(async (unit, queue) => {
          const current = await this.lockClaimAgent(unit, claim);
          requireClaimRenewal(await queue.heartbeat(claim));
          if (current?.activeRevisionId === previous.id) {
            await this.appendPlatformCleanup(unit, claim, previous, "active-stop");
          }
        }, this.queueOptions);
      }
      this.recordStopped(
        previous.id,
        record === undefined ? this.leaseDurationMs : record.restopAfterMs * 2,
      );
    }
  }

  /** Whether this process stopped the revision within its record's re-stop interval. */
  private stoppedRecently(revisionId: string): boolean {
    const record = this.stoppedPredecessors.get(revisionId);
    return record !== undefined && Date.now() - record.stoppedAt < record.restopAfterMs;
  }

  /** Records a stop of the revision, so a sweep within `restopAfterMs` need not repeat it. */
  private recordStopped(revisionId: string, restopAfterMs: number): void {
    this.stoppedPredecessors.delete(revisionId);
    this.stoppedPredecessors.set(revisionId, { stoppedAt: Date.now(), restopAfterMs });
    if (this.stoppedPredecessors.size > MAX_STOPPED_PREDECESSOR_RECORDS) {
      // Forgetting a record only costs one repeated idempotent stop.
      const oldest = this.stoppedPredecessors.keys().next().value;
      if (oldest !== undefined) {
        this.stoppedPredecessors.delete(oldest);
      }
    }
  }

  private async prepareAfterPredecessors(
    claim: ClaimedWork,
    revision: Readonly<AgentRevision>,
    context: ComputeRevisionContext,
  ): Promise<{
    readonly observation: ComputeReadiness;
    readonly context: ComputeRevisionContext;
    readonly preparedSourceIds?: ReadonlySet<string>;
  }> {
    let prepared = context;
    let preparedSourceIds: ReadonlySet<string> | undefined;
    if (revision.repositoryCredentials !== undefined) {
      if (revision.credentialDeployment !== undefined) {
        // This recipient never opens a repository session. It must independently satisfy
        // the current Repo, issuer, Source, IAM and frozen native policy checks first.
        preparedSourceIds = await this.assertCurrentRepositoryAuthority(claim, revision);
      } else {
        const repositoryCredentials = await this.repositoryCredentials.prepare(claim, revision);
        prepared = {
          ...context,
          repositoryCredentials,
          verifyRepositorySessionRelease: (binding) =>
            this.repositoryCredentials.verifyRelease(claim, revision, binding),
        };
        await this.assertRepositoryAuthority(claim, revision);
        this.repositoryCredentials.validate(revision);
      }
    }
    await this.recheckRevokedCredentialSources(claim, revision);
    // Retained maintenance can refresh runtime policy without calling configureDeployment.
    // Always authorize staged credentials before prepareRevision so mismatched or missing
    // Proxy registrations fail closed and preparedSourceIds keeps its handoff fence.
    if (context.existingHarnessOnly && revision.credentialDeployment !== undefined) {
      const authorized = await this.withClaimHeartbeat(claim, (signal) =>
        this.authorizedCredentialDeployment(claim, revision, signal),
      );
      preparedSourceIds = mergeSourceIds(preparedSourceIds, authorized.sources.keys());
    }
    const prepare = () =>
      this.withRevisionDispatch(claim, revision, (committed) => {
        if (revision.credentialDeployment !== undefined) {
          prepared = {
            ...prepared,
            configureCredentialDeployment: (expected, signal) =>
              this.configureCredentialDeployment(
                claim,
                revision,
                expected,
                signal,
                committed,
                (sourceIds) => {
                  preparedSourceIds = mergeSourceIds(preparedSourceIds, sourceIds);
                },
              ),
          };
        }
        return this.compute.prepareRevision(revision, prepared);
      });
    this.preparedThisPass = revision.id;
    let observation = await prepare();
    if (!validRevisionObservation(observation, revision, this.compute)) {
      throw new RepositoryCredentialAuthorityError("INVALID_DRIVER_OBSERVATION");
    }
    if (observation.ready) {
      await this.repositoryCredentials.captureExecution(claim, revision);
    }
    const missing = observation.repositoryCredentialMaterialMissing;
    if (missing !== undefined) {
      if (
        observation.ready ||
        !Array.isArray(missing) ||
        missing.length === 0 ||
        prepared.repositoryCredentials === undefined ||
        missing.some(
          (entry: RepositoryCredentialMaterialRef) =>
            entry === null ||
            typeof entry !== "object" ||
            typeof entry.repositoryRef !== "string" ||
            typeof entry.sessionId !== "string" ||
            Object.keys(entry).some((key) => key !== "repositoryRef" && key !== "sessionId"),
        )
      ) {
        throw new RepositoryCredentialAuthorityError("INVALID_DRIVER_OBSERVATION");
      }
      const repositoryCredentials = await this.repositoryCredentials.repair(
        claim,
        revision,
        prepared.repositoryCredentials,
        missing,
      );
      prepared = { ...prepared, repositoryCredentials };
      await this.assertRepositoryAuthority(claim, revision);
      this.repositoryCredentials.validate(revision);
      observation = await prepare();
      if (
        !validRevisionObservation(observation, revision, this.compute) ||
        observation.repositoryCredentialMaterialMissing !== undefined
      ) {
        throw new RepositoryCredentialAuthorityError("INVALID_DRIVER_OBSERVATION");
      }
    }
    return {
      observation,
      context: prepared,
      ...(preparedSourceIds === undefined ? {} : { preparedSourceIds }),
    };
  }

  private async processRepositoryCleanup(
    claim: ClaimedWork,
    // Regular maintenance resumes here after expiry, without preparing or activating Git again.
    withdrawnRevision?: Readonly<AgentRevision>,
  ): Promise<void> {
    const cleanupRevisionId = withdrawnRevision?.id ?? repositoryCleanupRevisionId(claim);
    if (cleanupRevisionId === undefined) {
      await this.finalize(claim, undefined, {
        outcome: "permanent",
        code: "INVALID_TARGET",
      });
      return;
    }
    const effect = await this.runRepositoryCleanupEffects(
      claim,
      cleanupRevisionId,
      withdrawnRevision !== undefined,
    );
    const result = await this.settleRepositoryCleanup(claim, cleanupRevisionId, effect);
    this.passOutcome = result.settled ? "success" : "pending";
    this.reportRepositoryCleanupCause(claim, result.cause);
    this.emit({
      event: "worker.completed",
      ...agentWorkLogFields(claim),
      revisionId: cleanupRevisionId,
      outcome: this.passOutcome,
      code: result.code,
    });
  }

  private async runRepositoryCleanupEffects(
    claim: ClaimedWork,
    cleanupRevisionId: string,
    afterWithdrawal: boolean,
  ): Promise<RepositoryCleanupEffect> {
    try {
      const revision = await this.state.read(async (view) => {
        if (claim.agentId === undefined) {
          return undefined;
        }
        return view.revisions.findRevision(claim.namespaceId, claim.agentId, cleanupRevisionId);
      });
      if (revision === undefined) {
        const attempts = await this.state.read(async (view) =>
          (await view.repositorySessions.listNamespaceAttempts(claim.namespaceId)).filter(
            (attempt) => attempt.revisionId === cleanupRevisionId,
          ),
        );
        return await this.repositoryCredentials.cleanupRetained(claim, attempts);
      }
      const expiry = afterWithdrawal || isRepositoryExpiryCleanupWork(claim);
      const closeLiveSessions = expiry || isRepositoryRuntimeRetirementWork(claim);
      const cleanup = await this.repositoryCredentials.cleanup(claim, revision, {
        closeLiveSessions,
      });
      if (!closeLiveSessions) {
        return cleanup;
      }
      if (
        revision.compute.id !== this.compute.id ||
        revision.compute.implementation !== this.compute.implementation
      ) {
        throw new Error("COMPUTE_DRIVER_MISMATCH");
      }
      const resources = await this.state.read(async (view) => ({
        namespace: await view.namespaces.findNamespace(revision.namespaceId),
        agent: await view.agents.findAgent(revision.namespaceId, revision.agentId),
      }));
      const { namespace, agent } = resources;
      if (namespace !== undefined && agent !== undefined && this.compute.bindAgent !== undefined) {
        await this.withClaimHeartbeat(claim, async () => {
          await this.compute.bindAgent!({ namespace, agent });
        });
      }
      // Session service outages do not delay exact workload or material retirement.
      if (expiry) {
        const withdrawal = await this.withdrawExpiredRepositoryAccess(claim, revision, resources);
        const runtime = { kind: "expiry", revision, ...withdrawal } as const;
        return withdrawal.withdrawal === "pending"
          ? { settled: false, cause: cleanup.cause ?? "REPOSITORY_WITHDRAWAL_UNCONFIRMED", runtime }
          : { ...cleanup, runtime };
      }
      await this.withClaimHeartbeat(claim, () => this.compute.stopRevision(revision));
      await this.retireRevisionCredentials(claim, revision);
      return { ...cleanup, runtime: { kind: "stopped", revision } };
    } catch (error) {
      if (error instanceof WorkClaimLostError) {
        throw error;
      }
      return { settled: false, cause: repositoryCleanupFailureCode(error) };
    }
  }

  private async settleRepositoryCleanup(
    claim: ClaimedWork,
    cleanupRevisionId: string,
    effect: RepositoryCleanupEffect,
  ): Promise<RepositoryCleanupSettlement> {
    // A withdrawal can commit while we wait for the Namespace lock without changing the
    // Namespace or Agent row. A final withdrawal scan needs a fresh snapshot after that wait.
    const settleWithdrawals =
      effect.runtime?.kind === "stopped"
        ? this.retiredWithdrawalSettlement(effect.runtime.revision)
        : undefined;
    return this.state.transactWithQueue(async (unit, queue) => {
      const expiry = effect.runtime?.kind === "expiry" ? effect.runtime : undefined;
      let { settled } = effect;
      if (expiry?.nativeRemoval === true || expiry?.stagedRemoval === true) {
        // Configured IAM writers take this lock before Namespace and Agent.
        await unit.installations.holdIAMConfiguration("shared");
      }
      const agent =
        effect.runtime === undefined ? undefined : await this.lockClaimAgent(unit, claim);
      requireClaimRenewal(await queue.heartbeat(claim));
      if (expiry?.denial !== undefined) {
        await this.appendRevisionDenial(unit, claim, expiry.denial);
      }
      if (effect.runtime?.kind === "stopped") {
        const stoppedRevision = effect.runtime.revision;
        // Record a confirmed runtime stop even when session disposal is still pending.
        // A newer active revision and the Agent's desired run state are left intact.
        if (agent?.servicePrincipalId === stoppedRevision.servicePrincipalId) {
          if (agent.activeRevisionId === stoppedRevision.id) {
            await this.appendPlatformCleanup(unit, claim, stoppedRevision);
          }
          await this.settleWithdrawalsAndClearActiveRevision(
            unit,
            claim,
            agent,
            stoppedRevision.id,
            settleWithdrawals,
          );
        }
      }
      if (expiry !== undefined) {
        // Recheck the exact active owner under admission's locks after the supplier call. A
        // replacement or terminal retirement wins, including over pending. Stop keeps its
        // own supersedable runtime disposition while finite withdrawal remains fenced.
        const owner = {
          namespaceId: claim.namespaceId,
          agentId: claim.agentId!,
          revisionId: expiry.revision.id,
        };
        const expiryState = await queue.repositoryExpiryState(owner);
        const waitingForStop =
          expiryState === "removal" && agent?.desiredRuntimeState === "stopped";
        let retireRuntime =
          expiry.withdrawal === "retire-runtime" ||
          (expiry.nativeRemoval === true && expiryState !== "removal") ||
          (expiry.stagedRemoval === true &&
            expiryState !== "expiry" &&
            expiryState !== "removal") ||
          !ownsActiveRepositoryRevision(agent, expiry.revision) ||
          (!waitingForStop && agent.desiredRuntimeState !== "running") ||
          (await unit.namespaces.findNamespace(claim.namespaceId))?.status !== "ready" ||
          expiryState === "retiring";
        if (
          !retireRuntime &&
          (expiry.nativeRemoval === true || expiry.stagedRemoval === true) &&
          agent !== undefined
        ) {
          const refusal = await this.validateRetainedModelAuthority(
            claim,
            agent,
            expiry.revision,
            unit,
          );
          if (refusal?.authorization !== undefined) {
            await this.appendRevisionDenial(unit, claim, refusal);
          }
          retireRuntime = refusal !== undefined;
        }
        if (retireRuntime) {
          // Transfer every outstanding session and the runtime to irrevocable retirement.
          await queue.enqueueRepositoryCleanup(claim, owner, "terminal-runtime");
          const code = "REPOSITORY_RUNTIME_RETIREMENT_QUEUED";
          await queue.complete(claim, { code });
          return { settled: true, code };
        }
        if (waitingForStop) {
          // Stopped intent cannot authorize retirement, including after denied Stop.
          // Keep cleanup responsible for later running intent without repeating Git effects.
          settled = false;
        }
      }
      const attempts =
        claim.agentId === undefined
          ? (await unit.repositorySessions.listNamespaceAttempts(claim.namespaceId)).filter(
              (attempt) => attempt.revisionId === cleanupRevisionId,
            )
          : await unit.repositorySessions.listRevisionAttempts({
              namespaceId: claim.namespaceId,
              agentId: claim.agentId,
              revisionId: cleanupRevisionId,
            });
      settled &&=
        expiry === undefined
          ? !attempts.some(({ phase }) => phase === "closing" || phase === "invalidated")
          : attempts.every(({ phase }) => phase === "disposed");
      if (!settled) {
        const cause =
          effect.cause ??
          (attempts.some(({ phase }) => phase === "invalidated")
            ? "REPOSITORY_ATTEMPT_INVALIDATED"
            : undefined);
        const code = "REPOSITORY_CLEANUP_PENDING";
        // A closing session keeps its disposal cadence. Other stuck cleanups slow with age.
        const delayMs =
          cause === undefined || attempts.some(({ phase }) => phase === "closing")
            ? this.repositoryCleanupRetryMs
            : repositoryCleanupRecheckMs(this.repositoryCleanupRetryMs, this.workAgeMs(claim));
        await queue.defer(claim, { code }, { delayMs });
        return { settled: false, code, ...(cause === undefined ? {} : { cause }) };
      }
      if (expiry?.withdrawal === "withdrawn") {
        const expiryRevision = expiry.revision;
        // Publish withdrawal and resume normal runtime maintenance in this same transaction.
        // A recovered expiry claim may be far older than the interrupted maintenance bucket.
        const previous = claim.idempotencyKey.startsWith(
          `agent_revision:${expiryRevision.id}:maintenance:`,
        )
          ? claim.idempotencyKey
          : await queue.latestRevisionMaintenanceKey({
              namespaceId: claim.namespaceId,
              agentId: claim.agentId!,
              revisionId: expiryRevision.id,
            });
        const existing =
          previous === undefined || previous === claim.idempotencyKey
            ? undefined
            : await queue.findWork(previous);
        const maintenancePending = existing?.state === "queued" || existing?.state === "claimed";
        // Use the ordinary observation cadence. In particular, do not require the removed
        // standing policy (or its shorter renewal cadence) to supervise the retained runtime.
        // Another cleanup or the original deployment may already have started this chain.
        if (!maintenancePending && expiryRevision.repositoryCredentials?.standingApprovalId) {
          const interval = Math.min(
            this.maintenanceIntervalMs ?? Infinity,
            this.sandboxMaintenanceInterval(expiryRevision) ?? Infinity,
            this.repositoryCleanupRetryMs,
          );
          await this.enqueueMaintenance(queue, claim, expiryRevision, previous, interval);
        } else if (
          !maintenancePending &&
          this.revisionMaintenanceInterval(expiryRevision) !== undefined
        ) {
          await this.enqueueMaintenance(queue, claim, expiryRevision, previous);
        }
        // An unfinished original deployment can retain the verified runtime too, but this
        // observation proves neither activation nor workspace setup. Keep its nonactivation
        // result; only completeActivatedRevision publishes ordinary deployment success.
        const code = "REPOSITORY_ACCESS_WITHDRAWN";
        await queue.complete(claim, { code });
        return { settled: true, code };
      }
      await queue.complete(claim, {});
      return { settled: true, code: "REPOSITORY_CLEANUP_COMPLETE" };
    }, this.queueOptionsForWithdrawalSettlement(settleWithdrawals));
  }

  private async withdrawExpiredRepositoryAccess(
    claim: ClaimedWork,
    revision: Readonly<AgentRevision>,
    {
      namespace,
      agent,
    }: { namespace: Readonly<Namespace> | undefined; agent: Readonly<Agent> | undefined },
  ): Promise<RepositoryExpiryWithdrawal> {
    const compute = this.compute;
    if (namespace?.status !== "ready" || !ownsActiveRepositoryRevision(agent, revision)) {
      return { withdrawal: "pending" };
    }

    const { namespaceId, agentId, id: revisionId } = revision;
    return this.withClaimHeartbeat(claim, async (signal) => {
      // Recovery may be our first observation of expiry. Reapply the serving revision's
      // independent authority checks, including an actual model credential withdrawal. Never
      // run repository admission, prepareRevision or activation to observe this reduced runtime.
      const expiry = await this.queue.repositoryExpiryState({ namespaceId, agentId, revisionId });
      if (expiry === undefined || expiry === "retiring") {
        return { withdrawal: "pending" };
      }
      if (revision.credentialDeployment !== undefined) {
        if (!isNativeStagedRepositoryRevision(revision)) {
          return { withdrawal: "retire-runtime" };
        }
        const refusal = await this.validateRetainedModelAuthority(claim, agent, revision);
        signal.throwIfAborted();
        if (refusal !== undefined) {
          return {
            withdrawal: "retire-runtime",
            ...(refusal.authorization === undefined ? {} : { denial: refusal }),
          };
        }
        try {
          validateExecutionAdmission(compute, revision, this.credentialDeliveryRegistration?.ref);
        } catch {
          return { withdrawal: "retire-runtime" };
        }
        return {
          withdrawal: await this.withdrawStagedRepositoryAccess(revision, signal),
          stagedRemoval: true,
        };
      }
      if (
        expiry === "removal" &&
        this.repositoryCredentials.selectsFiniteNativeWithdrawal(revision)
      ) {
        const refusal = await this.validateRetainedModelAuthority(claim, agent, revision);
        signal.throwIfAborted();
        if (refusal !== undefined) {
          return {
            withdrawal: "retire-runtime",
            ...(refusal.authorization === undefined ? {} : { denial: refusal }),
          };
        }
        try {
          validateExecutionAdmission(compute, revision, this.credentialDeliveryRegistration?.ref);
        } catch (error) {
          if (!(error instanceof ComputeConfigurationFailure)) {
            throw error;
          }
          return { withdrawal: "retire-runtime" };
        }
        if (agent.desiredRuntimeState === "running") {
          // Resume independent source-withdrawal work through its own queued claim.
          await this.recoverPendingCredentialWithdrawals(claim, revision);
        }
        signal.throwIfAborted();
        return {
          withdrawal: await this.withdrawFiniteNativeRepositoryAccess(revision, signal),
          nativeRemoval: true,
        };
      }
      // These facts are independent. A failed read cannot erase a definite authority loss
      // established by the other read, and mutable Gateway readiness cannot hide a withdrawal.
      const [authorization, modelWithdrawn] = await Promise.allSettled([
        this.authorizeRevision(claim, agent, revision, "withdraw"),
        this.requiredModelCredentialWithdrawn(revision),
      ]);
      signal.throwIfAborted();
      if (
        (authorization.status === "fulfilled" &&
          authorization.value !== undefined &&
          ["AUTHORIZATION_DENIED", "ACTOR_REVOKED", "INVALID_AGENT_PRINCIPAL"].includes(
            authorization.value.code,
          )) ||
        (modelWithdrawn.status === "fulfilled" && modelWithdrawn.value) ||
        compute.retireExpiredRepositoryAccess === undefined
      ) {
        // The caller matched Compute to this revision. Missing withdrawal capability is
        // definitive too, even when an independent dependency cannot report its state.
        return {
          withdrawal: "retire-runtime",
          ...(authorization.status === "fulfilled" &&
          authorization.value?.authorization !== undefined
            ? { denial: authorization.value }
            : {}),
        };
      }
      if (agent.desiredRuntimeState !== "running" && expiry !== "removal") {
        return { withdrawal: "pending" };
      }
      // A committed finite removal must detach Git even if Stop is pending or denied.
      // Other source obligations remain owned by running maintenance, not this exception.
      if (agent.desiredRuntimeState === "running") {
        await this.recoverPendingCredentialWithdrawals(claim, revision);
      }
      if (
        authorization.status === "rejected" ||
        authorization.value !== undefined ||
        modelWithdrawn.status === "rejected"
      ) {
        return { withdrawal: "pending" };
      }
      const secrets = await this.resolveRevisionSecretContext(revision, "withdraw");
      if ("result" in secrets) {
        // Only the independently required Harness source produces this result. Optional
        // withdrawn sources remain detached and cannot require retirement of a healthy Agent.
        return {
          withdrawal: secrets.result.code === "CREDENTIAL_WITHDRAWN" ? "retire-runtime" : "pending",
        };
      }
      if ((await this.resolveRevisionBackend(revision)) !== undefined) {
        return { withdrawal: "pending" };
      }
      // Expiry recovery observes the original operation; it must not replay source detaches.
      signal.throwIfAborted();
      try {
        const result = await compute.retireExpiredRepositoryAccess(revision, signal);
        return {
          withdrawal: result === "withdrawn" || result === "retire-runtime" ? result : "pending",
        };
      } catch (error) {
        if (signal.aborted || error instanceof WorkClaimLostError) {
          throw error;
        }
        // PostgreSQL already fenced this expired grant. A lost supplier reply proves neither
        // successful withdrawal nor that the separately authorized runtime should be stopped.
        return { withdrawal: "pending" };
      }
    });
  }

  private async withdrawStagedRepositoryAccess(
    revision: Readonly<AgentRevision>,
    signal: AbortSignal,
  ): Promise<"withdrawn" | "pending" | "retire-runtime"> {
    const deployment = revision.credentialDeployment!;
    const binding = deployment.bindings.find(({ consumer }) => consumer.kind === "repository")!;
    if (
      !this.compute.withdrawCredentialSource ||
      deployment.bindings.some(
        (candidate) =>
          candidate.bindingRef !== binding.bindingRef &&
          candidate.sourceRef.id === binding.sourceRef.id,
      )
    ) {
      return "retire-runtime";
    }
    try {
      const source = await this.state.read((view) =>
        view.credentialSources.findCredentialSource(revision.namespaceId, binding.sourceRef.id),
      );
      if (!source || source.type !== "github-app-installation") {
        return "retire-runtime";
      }
      this.assertCredentialWithdrawalOwner(revision, source);
      const removed = await this.compute.withdrawCredentialSource(revision, source, signal);
      signal.throwIfAborted();
      if (removed.sourceId !== source.id) {
        return "retire-runtime";
      }
      if (removed.state === "revoked" || removed.state === "absent") {
        return "withdrawn";
      }
      return removed.state === "pending" ? "pending" : "retire-runtime";
    } catch (error) {
      if (signal.aborted || error instanceof WorkClaimLostError) {
        throw error;
      }
      return error instanceof CredentialWithdrawalRefusedError ||
        (error instanceof SandboxGatewayUnauthorizedError && !error.transient)
        ? "retire-runtime"
        : "pending";
    }
  }

  private async validateRetainedModelAuthority(
    claim: ClaimedWork,
    agent: Readonly<Agent>,
    revision: Readonly<AgentRevision>,
    unit?: PlatformUnitOfWork,
  ): Promise<RevisionDispatchResult | undefined> {
    const authorize = async (
      view: PlatformReadView,
    ): Promise<RevisionDispatchResult | undefined> => {
      if (
        unit !== undefined &&
        !(await this.servingPlatformRevision(claim, agent, revision, unit)) &&
        !(await unit.installations.holdPrincipalAccount(claim.actorId))
      ) {
        return { outcome: "permanent", code: "ACTOR_REVOKED" };
      }
      return this.authorizeRevision(claim, agent, revision, "withdraw", view);
    };
    const resolveModel = async (view: PlatformReadView) => {
      const auth = revision.harnessAuth;
      if (unit !== undefined && isServiceAccountHarnessAuth(auth)) {
        // The credential and binding writers hold this same account row.
        await unit.serviceAccounts.lockServiceAccount(revision.namespaceId, auth.source.id);
      }
      const backend = await this.resolveRevisionBackend(revision, view);
      if (backend !== undefined) {
        return backend;
      }
      const harness = await resolveRevisionHarnessAuth(
        revision,
        { state: this.state, ...this.revisionHarnessCredentialDependencies },
        view,
      );
      return "result" in harness ? harness.result : undefined;
    };
    if (unit === undefined) {
      // Independent read transactions preserve an authoritative refusal even if the
      // other query aborts its own PostgreSQL transaction.
      const [permission, model] = await Promise.allSettled([
        this.state.read(authorize),
        this.state.read(resolveModel),
      ]);
      const refusal =
        (permission.status === "fulfilled" ? permission.value : undefined) ??
        (model.status === "fulfilled" ? model.value : undefined);
      if (refusal !== undefined) {
        return refusal;
      }
      if (permission.status === "rejected") {
        throw permission.reason;
      }
      if (model.status === "rejected") {
        throw model.reason;
      }
      return undefined;
    }

    // Keep the existing claim and owner locks while recovering from a failed
    // authorization statement, so a successful model refusal can still commit.
    // A broken connection cannot roll back the savepoint and the transaction retries.
    await this.state.queryInTransaction(unit, "SAVEPOINT retained_model_authorization");
    const [permission] = await Promise.allSettled([authorize(unit)]);
    if (permission.status === "rejected") {
      await this.state.queryInTransaction(
        unit,
        "ROLLBACK TO SAVEPOINT retained_model_authorization",
      );
    }
    await this.state.queryInTransaction(unit, "RELEASE SAVEPOINT retained_model_authorization");
    if (permission.status === "fulfilled" && permission.value !== undefined) {
      return permission.value;
    }
    const model = await resolveModel(unit);
    if (model === undefined && permission.status === "rejected") {
      throw permission.reason;
    }
    return model;
  }

  private async withdrawFiniteNativeRepositoryAccess(
    revision: Readonly<AgentRevision>,
    signal: AbortSignal,
  ): Promise<"withdrawn" | "pending" | "retire-runtime"> {
    const observePrepared = this.observeNativeRepositoryWithdrawal;
    if (!observePrepared || typeof this.compute.observeRevision !== "function") {
      return "retire-runtime";
    }
    try {
      // The caller already observed the irreversible removal fence. Neither receipt
      // observation can issue a credential or reopen the original admission.
      const broker = await this.repositoryCredentials.observeFiniteNativeWithdrawal(revision);
      signal.throwIfAborted();
      if (broker.state !== "disposed") {
        return broker.state === "pending" ? "pending" : "retire-runtime";
      }
      const prepared = await observePrepared(revision, broker.sessions);
      signal.throwIfAborted();
      if (prepared !== "disposed") {
        return prepared === "pending" ? "pending" : "retire-runtime";
      }
    } catch (error) {
      if (signal.aborted || error instanceof WorkClaimLostError) {
        throw error;
      }
      // The fenced claim can retry receipt reads. The final transaction still
      // rechecks the removal, revision owner and required model credential.
      return unrecoverableRead(error) ? "retire-runtime" : "pending";
    }
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
    try {
      const runtime = await this.compute.observeRevision(revision, deadline);
      deadline.throwIfAborted();
      return runtime?.state === "running" ? "withdrawn" : "pending";
    } catch (error) {
      if (signal.aborted || error instanceof WorkClaimLostError) {
        throw error;
      }
      // An unavailable status read leaves the fenced claim pending.
      return "pending";
    }
  }

  /** Log a stuck cleanup's cause once per work item and cause, not on every recheck. */
  private reportRepositoryCleanupCause(claim: ClaimedWork, cause: string | undefined): void {
    const key = claim.idempotencyKey;
    if (cause === undefined) {
      this.repositoryCleanupCauses.delete(key);
      return;
    }
    if (this.repositoryCleanupCauses.get(key) === cause) {
      return;
    }
    this.repositoryCleanupCauses.delete(key);
    this.repositoryCleanupCauses.set(key, cause);
    if (this.repositoryCleanupCauses.size > MAX_STOPPED_PREDECESSOR_RECORDS) {
      // Forgetting a record only costs one repeated warning.
      const oldest = this.repositoryCleanupCauses.keys().next().value;
      if (oldest !== undefined) {
        this.repositoryCleanupCauses.delete(oldest);
      }
    }
    this.emit({
      event: "worker.repository-cleanup-warning",
      ...agentWorkLogFields(claim),
      revisionId: repositoryCleanupRevisionId(claim),
      code: "REPOSITORY_CLEANUP_STALLED",
      cause,
    });
  }

  private async closeRevisionCredentials(
    claim: ClaimedWork,
    revision: Readonly<AgentRevision>,
    options: { readonly awaitCleanup?: boolean } = {},
  ): Promise<void> {
    if (revision.repositoryCredentials !== undefined) {
      // An unavailable service leaves durable cleanup work; workload shutdown continues.
      await this.repositoryCredentials.closeRevision(claim, revision, options);
    }
  }

  private async process(claim: ClaimedWork): Promise<void> {
    if (claim.kind === "gateway_version") {
      await this.processGatewayVersion(claim);
      return;
    }
    if (claim.kind === "provisioning") {
      await this.processAgentProvisioning(claim);
      return;
    }
    if (claim.agentTarget === "sandbox_policy") {
      let completed: SandboxPolicyCompletion | undefined;
      this.passOutcome = await reconcileSandboxPolicy(
        {
          state: this.state,
          queueOptions: this.queueOptions,
          driver: this.sandbox,
          compute: this.compute,
          credentialDeliveryRef: this.credentialDeliveryRegistration?.ref,
          iam: this.iam,
          installationId: this.installation!.id,
          configurations: this.configurations,
          signal: this.abort.signal,
          maxAttempts: this.maxAttempts,
          deadlineMs: this.convergenceTimeoutMs,
          leaseDurationMs: this.leaseDurationMs,
          onComplete(result) {
            completed = result;
          },
        },
        claim,
      );
      if (completed !== undefined) {
        this.emit({
          event: "worker.completed",
          ...agentWorkLogFields(claim),
          ...(completed.revisionId === undefined ? {} : { revisionId: completed.revisionId }),
          outcome: completed.outcome,
          ...(completed.code === undefined ? {} : { code: completed.code }),
          ...(completed.failure === undefined ? {} : primaryFailureLogFields(completed.failure)),
        });
      }
      return;
    }
    if (isRepositoryCleanupWork(claim)) {
      await this.processRepositoryCleanup(claim);
      return;
    }
    // A withdrawal names the active revision, an admitted successor, or a predecessor not yet
    // retired, but never deploys it.
    if (isCredentialWithdrawalWork(claim)) {
      if (claim.idempotencyKey.includes(":credentials_withdrawn:platform-")) {
        await this.releasePlatform(claim);
        return;
      }
      await this.processCredentialWithdrawal(claim);
      return;
    }
    if (claim.revisionId !== undefined) {
      await this.processRevision(claim);
      return;
    }
    if (claim.agentTarget !== undefined) {
      if (claim.agentTarget === "deleted") {
        await this.processAgentDeletion(claim);
      } else {
        await this.processAgentStop(claim);
      }
      return;
    }
    await this.processNamespace(claim);
  }

  private async processNamespace(claim: ClaimedWork): Promise<void> {
    if (claim.agentId !== undefined || claim.namespaceTarget === undefined) {
      await this.finalize(claim, undefined, {
        outcome: "permanent",
        code: "INVALID_TARGET",
      });
      return;
    }
    let namespace: Readonly<PersistedNamespace> | undefined;
    let result: NamespaceDispatchResult;
    try {
      namespace = await this.state.read((view) =>
        view.namespaces.findNamespaceRecord(claim.namespaceId),
      );
      if (namespace?.status !== expectedNamespaceStatus(claim.namespaceTarget)) {
        await this.finalize(claim, namespace, {
          outcome: "success",
          code: "SUPERSEDED_TARGET",
        });
        return;
      }
      const denied = await this.authorizeNamespace(claim, namespace);
      if (denied !== undefined) {
        await this.finalize(claim, namespace, denied);
        return;
      }
      if (!(await this.renewClaim(claim))) {
        throw new WorkClaimLostError();
      }
      result = await this.observeNamespace(claim, namespace);
    } catch (error) {
      if (
        error instanceof WorkClaimLostError ||
        error instanceof AuditAppendUnavailableError ||
        error instanceof PostgresCommitOutcomeUnknownError
      ) {
        throw error;
      }
      // A delete claimed the Namespace after Compute completed its ensure, so there is nothing
      // left to provision. Settle the setup work as superseded, exactly as the dispatch-time
      // check above does, rather than spending a retry and reporting a dependency failure.
      result =
        error instanceof NamespaceSetupSupersededError
          ? { outcome: "success", code: "SUPERSEDED_TARGET" }
          : { outcome: "retry", code: "DEPENDENCY_UNAVAILABLE" };
    }
    await this.finalize(claim, namespace, result);
  }

  private async authorizeNamespace(
    claim: ClaimedWork,
    namespace: Readonly<Namespace>,
  ): Promise<DispatchResult | undefined> {
    const installation = this.installation;
    if (installation === undefined) {
      throw new Error("The worker Installation is unavailable.");
    }
    const state = await this.loadIAMState();
    const driver = this.iam;
    const exact: AuthorizationRequest = {
      principalId: claim.actorId,
      action: claim.namespaceTarget === "ready" ? "create" : "delete",
      resource: { kind: "namespace", id: namespace.id, namespaceId: namespace.id },
    };
    const request: AuthorizationRequest =
      claim.namespaceTarget === "ready"
        ? {
            principalId: claim.actorId,
            action: "create",
            resource: { kind: "namespace", id: installation.id },
          }
        : exact;
    const actorPresent = state.identities.some((identity) => identity.id === claim.actorId);
    const decision = await this.iamDecision(driver, request);
    if (!actorPresent) {
      return { outcome: "permanent", code: "ACTOR_REVOKED", decision, authorization: request };
    }
    if (!decision.allowed) {
      return deniedAuthorization(request, decision);
    }
    if (claim.namespaceTarget === "ready") {
      if (namespace.existingNamespace !== undefined) {
        const adminRequest: AuthorizationRequest = {
          principalId: claim.actorId,
          action: "administer",
          resource: { kind: "installation", id: installation.id },
        };
        const refusal = await this.checkGrant(driver, adminRequest);
        if (refusal !== undefined) {
          return refusal;
        }
      }
      const exactDecision = await this.iamDecision(driver, exact);
      if (exactDecision.evidence.restrictionIds.length > 0) {
        return deniedAuthorization(exact, exactDecision);
      }
    }
    return undefined;
  }

  private async observeNamespace(
    claim: ClaimedWork,
    namespace: Readonly<PersistedNamespace>,
  ): Promise<NamespaceDispatchResult> {
    return this.withClaimHeartbeat(claim, async (signal) => {
      if (claim.namespaceTarget === "deleted") {
        const attempts = await this.state.read((view) =>
          view.repositorySessions.listNamespaceAttempts(namespace.id),
        );
        const owners = new Map(attempts.map((attempt) => [attempt.revisionId, attempt]));
        for (const attempt of owners.values()) {
          const revision = await this.state.read((view) =>
            view.revisions.findRevision(attempt.namespaceId, attempt.agentId, attempt.revisionId),
          );
          if (revision !== undefined && revisionAdmittedBeforeWork(revision, claim)) {
            await this.closeRevisionCredentials(claim, revision);
          }
        }
      }
      const namespaceParticipants: NamespaceLifecycleEvidence[] = [];
      // The lifecycle decides participant cleanup from the persisted record, and its public
      // projection keeps persistence-only facts out of every Driver-visible context.
      const plan = namespaceCleanupPlan(namespace);
      const observe = () =>
        this.provisioningController!.observeNamespaceLifecycle(
          plan.namespace,
          claim.namespaceTarget ?? "ready",
          signal,
          async (evidence) => {
            namespaceParticipants.push(evidence);
            this.emit({
              event: "worker.namespace-participant",
              actorId: claim.actorId,
              namespaceId: namespace.id,
              workId: claim.idempotencyKey,
              ...evidence,
            });
          },
          {
            beforeParticipants: (owner) => this.recordParticipantsRan(claim, owner),
            skipParticipantCleanup: plan.skipParticipantCleanup,
            ...(plan.cleanupOwner !== undefined && { cleanupOwner: plan.cleanupOwner }),
            onClientCleanupWarning: (warning) =>
              this.emit({ event: "worker.credential-client-cleanup.warning", ...warning }),
          },
        );
      const observed = await captureNamespaceHint(observe);
      const { observation } = observed;
      if (!validObservation(observation, namespace.id, claim.namespaceTarget ?? "ready")) {
        return { outcome: "permanent", code: "INVALID_DRIVER_OBSERVATION" };
      }
      const complete =
        "namespaceReady" in observation ? observation.namespaceReady : observation.namespaceDeleted;
      let outcome: Outcome;
      if (observation.failure === "permanent") {
        outcome = "permanent";
      } else if (complete && observation.failure === undefined) {
        outcome = "success";
      } else if (observation.failure === "retryable") {
        outcome = "retry";
      } else {
        outcome = "pending";
      }
      return {
        outcome,
        code: complete ? "NAMESPACE_RECONCILED" : "NAMESPACE_INCOMPLETE",
        namespaceParticipants,
        ...observed,
      };
    });
  }

  /**
   * Persist that participants may hold effects immediately after Compute completes its ensure,
   * before any participant runs. A settle-time write would miss a delete that moves the Namespace
   * out of provisioning while participant hooks still run. A Namespace already deleting or
   * tombstoned must not accept participants, so this ends the pass without stamping.
   */
  private async recordParticipantsRan(claim: ClaimedWork, cleanupOwner?: string): Promise<void> {
    await this.state.transactWithQueue(async (unit, queue) => {
      requireClaimRenewal(await queue.heartbeat(claim));
      const current = await unit.namespaces.lockNamespace(claim.namespaceId, {
        includeDeleted: true,
      });
      if (
        current === undefined ||
        current.deletedAt !== undefined ||
        current.status !== expectedNamespaceStatus("ready")
      ) {
        // Participants never ran, so leaving the stamp false is correct, and provisioning them
        // into a deleting Namespace would leak effects the teardown no longer cleans up.
        throw new NamespaceSetupSupersededError();
      }
      await unit.namespaces.noteParticipantsRan(current.id, cleanupOwner);
    }, this.queueOptions);
  }

  private async finalize(
    claim: ClaimedWork,
    namespace: Readonly<Namespace> | undefined,
    result: NamespaceDispatchResult,
  ): Promise<void> {
    const expired =
      result.outcome === "pending" && this.workAgeMs(claim) >= this.convergenceTimeoutMs;
    const resolved: NamespaceDispatchResult = expired
      ? { ...result, outcome: "permanent", code: "CONVERGENCE_DEADLINE_EXCEEDED" }
      : result;
    const pendingAudit =
      resolved.outcome === "pending" && resolved.observation !== undefined
        ? // A varying Driver reason must not defeat the once-a-minute pending-audit
          // suppression, so the key keeps only the target, code, and failure class.
          JSON.stringify([
            claim.namespaceTarget,
            resolved.code,
            (({ reason: _reason, ...observation }) => observation)(resolved.observation),
          ])
        : undefined;
    const { idempotencyKey, namespaceTarget } = claim;
    const { observation, code } = resolved;
    const outcome = this.outcomeWithAttemptLimit(claim, resolved.outcome);
    const auditedObservation = await this.state.transactWithQueue(async (unit, queue) => {
      requireClaimRenewal(await queue.heartbeat(claim));
      const current =
        namespace === undefined
          ? undefined
          : await unit.namespaces.lockNamespace(namespace.id, { includeDeleted: true });
      const settlingNamespace =
        current !== undefined &&
        current.deletedAt === undefined &&
        namespaceTarget !== undefined &&
        current.status === expectedNamespaceStatus(namespaceTarget);
      const repeatedPending =
        pendingAudit !== undefined &&
        this.auditedPendingLifecycle.get(idempotencyKey) === pendingAudit;
      const shouldAppendObservation =
        observation !== undefined && resolved.decision === undefined && !repeatedPending;
      if (settlingNamespace) {
        let removedPolicy;
        if (namespaceTarget === "ready") {
          if (outcome === "success" || outcome === "permanent") {
            await unit.namespaces.transitionNamespaceStatus(
              current.id,
              "provisioning",
              outcome === "success" ? "ready" : "failed",
            );
          }
        } else if (outcome === "success") {
          await unit.pluginReleases.purgeNamespace(current.id);
          await unit.namespaces.markNamespaceDeleted(current.id, new Date().toISOString());
          // No grant outlives its Namespace. The lifecycle event records what was removed.
          removedPolicy = await removeNamespacePolicy(unit, current.id);
        }
        if (resolved.decision !== undefined || shouldAppendObservation) {
          await this.appendNamespaceEvidence(unit, claim, current, resolved, removedPolicy);
        }
      }

      if (outcome === "success") {
        await queue.complete(claim);
      } else if (outcome === "pending") {
        // The queue's reconcile evidence for this wait follows the lifecycle audit above.
        await queue.defer(claim, { code }, repeatedPending ? { recordEvidence: false } : {});
      } else if (outcome === "permanent") {
        await queue.fail(claim, { code });
      } else {
        await queue.retry(claim, { code });
      }
      return settlingNamespace && shouldAppendObservation;
    }, this.queueOptions);
    // Recorded after commit: a rolled-back audit row is written again next pass.
    if (pendingAudit === undefined) {
      this.auditedPendingLifecycle.delete(idempotencyKey);
    } else if (auditedObservation) {
      this.auditedPendingLifecycle.delete(idempotencyKey);
      if (this.auditedPendingLifecycle.size >= MAX_AUDITED_PENDING_LIFECYCLE_RECORDS) {
        // Drop the oldest; at worst that work's next identical pass is audited again.
        this.auditedPendingLifecycle.delete(this.auditedPendingLifecycle.keys().next().value!);
      }
      this.auditedPendingLifecycle.set(idempotencyKey, pendingAudit);
    }
    this.passOutcome = outcome;
    // A failed Namespace pass carries a bounded reason from Compute or the Sandbox
    // composition hook. The Namespace status keeps only the failure class; a failed delete
    // also records the reason next to the participant evidence in the lifecycle audit.
    const reason =
      resolved.observation?.failure === undefined
        ? undefined
        : namespaceFailureReason(resolved.observation);
    this.emit({
      event: "worker.completed",
      ...workLogFields(claim),
      namespaceId: claim.namespaceId,
      result: resolved.outcome,
      outcome: resolved.outcome,
      code: resolved.code,
      ...(reason === undefined ? {} : { reason }),
      ...(resolved.hintCode === undefined ? {} : { hintCode: resolved.hintCode }),
    });
  }

  private async appendNamespaceEvidence(
    unit: PlatformUnitOfWork,
    claim: ClaimedWork,
    namespace: Readonly<Namespace>,
    result: NamespaceDispatchResult,
    removedPolicy?: Parameters<typeof removedPolicyDetails>[0],
  ): Promise<void> {
    const installation = this.installation;
    if (installation === undefined) {
      throw new Error("The worker Installation is unavailable.");
    }
    const deleting = claim.namespaceTarget === "deleted";
    const subject = { actorId: claim.actorId, namespaceId: namespace.id };
    const resource = { kind: "namespace", id: namespace.id, namespaceId: namespace.id } as const;
    if (result.decision !== undefined) {
      await unit.audit.append({
        ...this.auditIdentity(installation, subject),
        kind: "authorization_denial",
        action: deleting ? "openclaw.namespaces.delete" : "openclaw.namespaces.create",
        resource,
        ...workerAuthorizationEvidence(result),
        reasonCode: result.code,
        outcome: "denied",
      });
      return;
    }
    const observation = result.observation;
    if (observation === undefined) {
      return;
    }
    // A failed delete keeps its bounded reason in the audit, and names which skip let OCC
    // reach Compute teardown without participant cleanup.
    const reason =
      deleting && observation.failure !== undefined
        ? namespaceFailureReason(observation)
        : undefined;
    const details = {
      ...(result.namespaceParticipants === undefined
        ? {}
        : { participants: result.namespaceParticipants.map((evidence) => ({ ...evidence })) }),
      computeDriverId: this.compute.id,
      ...("namespaceReady" in observation
        ? { namespaceReady: observation.namespaceReady }
        : { namespaceDeleted: observation.namespaceDeleted }),
      ...(observation.failure === undefined ? {} : { failure: observation.failure }),
      ...(reason === undefined ? {} : { reason }),
      ...participantCleanupSkippedDetail(result.namespaceParticipants ?? []),
      ...(result.outcome === "pending" ? { convergencePending: true } : {}),
      ...removedPolicyDetails(removedPolicy),
    };
    await unit.audit.append({
      ...this.auditIdentity(installation, subject),
      kind: "mutation",
      action: deleting
        ? "openclaw.namespaces.lifecycle.delete"
        : "openclaw.namespaces.lifecycle.ensure",
      resource,
      outcome: result.outcome === "success" || result.outcome === "pending" ? "success" : "failure",
      details,
    });
  }

  private async processGatewayVersion(claim: ClaimedWork): Promise<void> {
    const controller = this.provisioningController;
    const compute = this.compute;
    let started = claim.gatewayVersionStarted === true;
    const report = (
      code: string,
      outcome: "success" | "failure" | "retry" | "pending",
      reasonCode?: string,
    ) => {
      this.emit({
        event: "worker.completed",
        ...workLogFields(claim),
        code,
        outcome,
        ...(reasonCode === undefined ? {} : { reasonCode }),
      });
    };
    if (!controller || !compute.cleanupGatewayVersion) {
      if (started && claim.gatewayVersionCreation !== null) {
        await this.queue.retry(claim, { code: "GATEWAY_VERSION_DRIVER_UNAVAILABLE" });
        this.passOutcome = "retry";
        report("GATEWAY_VERSION_DRIVER_UNAVAILABLE", "retry");
      } else {
        await this.queue.fail(claim, { code: "GATEWAY_VERSION_UNSUPPORTED" });
        this.passOutcome = "permanent";
        report("GATEWAY_VERSION_UNSUPPORTED", "failure");
      }
      return;
    }
    // The claim transaction alone can bind an intentional handoff. No handoff
    // (including a crash immediately after claiming) means cleanup only.
    const resumed = started ? await this.queue.takeGatewayContinuation(claim) : undefined;
    let released =
      resumed?.released ?? (started ? await this.queue.gatewayReleasedIdentity(claim) : undefined);
    const recoveryOnly = started && !resumed;
    const refusal = released ? await this.queue.gatewaySavedRefusal(claim) : undefined;
    const deferReleased = async (privateVersion?: string) => {
      await this.state.transactWithQueue(async (_unit, queue) => {
        requireClaimRenewal(await queue.heartbeat(claim));
        await queue.saveGatewayContinuation(claim, privateVersion);
        await queue.defer(
          claim,
          {
            code:
              privateVersion === undefined
                ? "GATEWAY_VERSION_OBSERVATION_DEFERRED"
                : "GATEWAY_VERSION_RESULT_CLEANUP_DEFERRED",
          },
          { delayMs: 1000 },
        );
      }, this.queueOptions);
      this.passOutcome = "pending";
    };
    const recordCreation = (receipt: string | null) =>
      this.queue.recordGatewayVersionCreation(claim, receipt);
    const cleanup = (creationReceipt?: string) =>
      this.withClaimHeartbeat(claim, async (signal) => {
        const placementReceipt = await this.queue.gatewayVersionPlacement(claim);
        return compute.cleanupGatewayVersion!({
          namespaceId: claim.namespaceId,
          checkId: claim.idempotencyKey,
          signal,
          recordCreation,
          ...(recoveryOnly || released ? { observeOnce: true } : {}),
          ...(released ? { released } : {}),
          ...(placementReceipt === undefined ? {} : { placementReceipt }),
          ...(creationReceipt === undefined ? {} : { creationReceipt }),
        });
      });
    const dependencyCode = "GATEWAY_VERSION_DEPENDENCY_UNAVAILABLE";
    let unavailable: DependencyUnavailableError | undefined;
    const authorize = async (
      unit: PlatformUnitOfWork,
      queue: Pick<PostgresWorkQueue, keyof PostgresWorkQueue>,
      deniedCode: string,
    ) => {
      failureCode = "GATEWAY_VERSION_MEASUREMENT_FAILED";
      requireClaimRenewal(await queue.heartbeat(claim));
      const namespace = await unit.namespaces.lockNamespace(claim.namespaceId, {
        includeDeleted: true,
      });
      const work = await queue.findWork(claim.idempotencyKey);
      if (!namespace || !work) {
        throw new Error("The Gateway version owner is unavailable.");
      }
      try {
        await controller.authorizeGatewayVersionCheck(claim.actorId, namespace, work);
      } catch (error) {
        // Capture only the actual grant decision. Dependency outages, placement
        // changes and Driver failures must not be recorded as an IAM denial.
        if (error instanceof DependencyUnavailableError) {
          unavailable = error;
          failureCode = dependencyCode;
        } else if (error instanceof AuthorizationDeniedError) {
          failureCode = deniedCode;
          if (error.checkedPrincipalId === claim.actorId && error.authorization) {
            denial = error;
          }
        }
        throw error;
      }
    };
    let denial: Pick<AuthorizationDeniedError, "authorization" | "evidence"> | undefined =
      refusal?.kind
        ? {
            authorization: {
              action: "create",
              resource: {
                kind: refusal.kind,
                id: claim.namespaceId,
                namespaceId: claim.namespaceId,
              },
            },
            ...(refusal.evidence ? { evidence: refusal.evidence } : {}),
          }
        : undefined;
    let version: string | undefined;
    let failureCode = started
      ? "GATEWAY_VERSION_CLEANUP_RECOVERY"
      : "GATEWAY_VERSION_NOT_DISPATCHED";
    if (refusal) {
      failureCode = refusal.code;
    }
    let observationPending = false;
    let gateRecheckInProgress = false;
    try {
      if (resumed && !refusal) {
        await this.state.transactWithQueue(
          (unit, queue) => authorize(unit, queue, "GATEWAY_VERSION_DISPATCH_AUTHORIZATION"),
          this.queueOptions,
        );
        // A private pre-upgrade result is not authority to publish today.
        requireGatewayVersionCommissioning();
        failureCode = "GATEWAY_VERSION_MEASUREMENT_FAILED";
        if (resumed.version !== undefined) {
          version = resumed.version; // Still private, until cleanup and settlement reauthorization.
        } else {
          const placementReceipt = await this.queue.gatewayVersionPlacement(claim);
          if (
            !placementReceipt ||
            !compute.observeReleasedGatewayVersion ||
            resumed.released.imageDigest !== claim.gatewayImageDigest ||
            resumed.released.jobUid !== claim.gatewayVersionCreation
          ) {
            throw new Error("Cannot verify the released inspection.");
          }
          const result = await this.withClaimHeartbeat(claim, (signal) =>
            compute.observeReleasedGatewayVersion!({
              namespaceId: claim.namespaceId,
              checkId: claim.idempotencyKey,
              signal,
              placementReceipt,
              released: resumed.released,
            }),
          );
          if (result === "pending") {
            observationPending = true;
          } else {
            version = result;
          }
        }
      }
      // Recovery discharges cleanup; it must not start another execution.
      if (
        !started &&
        claim.gatewayVersionCreation !== null &&
        this.workAgeMs(claim) < 900_000 &&
        claim.attemptCount <= this.maxAttempts
      ) {
        const refused = await this.state.transactWithQueue(async (unit, queue) => {
          await authorize(unit, queue, "GATEWAY_VERSION_DISPATCH_AUTHORIZATION");
          const commissioning = gatewayVersionCommissioningRefusal();
          if (!commissioning) {
            return undefined;
          }
          // The lease and Namespace lock are current and Compute has not been
          // called. Never resolve an earlier, possibly in-flight CREATE as null.
          const work = await queue.findWork(claim.idempotencyKey);
          if (work?.gatewayVersionStarted !== false || work.gatewayVersionCreation !== undefined) {
            throw new WorkClaimLostError();
          }
          await queue.recordGatewayVersionCreation(claim, null);
          await queue.fail(claim, { code: commissioning.code });
          return commissioning.code;
        }, this.queueOptions);
        if (refused) {
          this.passOutcome = "permanent";
          report(refused, "failure");
          return;
        }
        failureCode = "GATEWAY_VERSION_COMPUTE_PREFLIGHT";
        const measured = await this.withClaimHeartbeat(claim, (signal) => {
          if (!compute.measureGatewayVersion || !claim.gatewayImageDigest) {
            throw new Error("Gateway version inspection is unsupported.");
          }
          return compute.measureGatewayVersion({
            namespaceId: claim.namespaceId,
            checkId: claim.idempotencyKey,
            imageDigest: claim.gatewayImageDigest,
            ...(compute.observeReleasedGatewayVersion
              ? {
                  prepareReleaseForDeferral: async (evidence) => {
                    gateRecheckInProgress = true;
                    await authorizeObservedGatewayGate(
                      this.state,
                      this.queueOptions,
                      claim,
                      evidence,
                      (unit, queue) =>
                        authorize(unit, queue, "GATEWAY_VERSION_CREATE_AUTHORIZATION"),
                    );
                    gateRecheckInProgress = false;
                    released = evidence;
                    failureCode = "GATEWAY_VERSION_MEASUREMENT_FAILED";
                  },
                }
              : {}),
            signal,
            recordCreation,
            beginCreation: async (placementReceipt) => {
              await this.state.transactWithQueue(async (unit, queue) => {
                await authorize(unit, queue, "GATEWAY_VERSION_CREATE_AUTHORIZATION");
                await queue.startGatewayVersion(claim, placementReceipt);
              }, this.queueOptions);
              started = true;
              failureCode = "GATEWAY_VERSION_MEASUREMENT_FAILED";
            },
          });
        });
        if (typeof measured === "string") {
          version = measured;
        } else {
          released = measured;
          observationPending = true;
        }
      }
    } catch (error) {
      if (error instanceof WorkClaimLostError || this.stopping) {
        throw error;
      }
      if (gateRecheckInProgress) {
        // Never retry the patch or publish an outcome here. A known refusal
        // is already durable; an uncertain write must be resolved by recovery.
        await this.queue.defer(
          claim,
          { code: "GATEWAY_VERSION_CLEANUP_DEFERRED" },
          { delayMs: 1000 },
        );
        this.passOutcome = "pending";
        report("GATEWAY_VERSION_GATE_RECHECK_DEFERRED", "pending");
        return;
      }
      if (error instanceof GatewayPodAdmissionWaitEnded && started && !released && !resumed) {
        await this.state.transactWithQueue(
          (_unit, queue) => queue.deferGatewayAdmissionCleanup(claim, error.jobUid),
          this.queueOptions,
        );
        this.passOutcome = "pending";
        report("GATEWAY_VERSION_POD_ADMISSION_DEFERRED", "pending");
        return;
      }
      // Never forward a Driver's error text, termination message or arbitrary code.
      failureCode = GatewayVersionEvidenceFailure.codeFor(error) ?? failureCode;
      version = undefined;
    }
    if (
      released &&
      (observationPending || (version !== undefined && resumed?.version === undefined))
    ) {
      // Even fast Pods hand their private result to cleanup. Neither the queue
      // row nor the API contains a package version until verified settlement.
      await deferReleased(version);
      return;
    }
    if (released && !recoveryOnly && version === undefined && !refusal) {
      const grant = denial?.authorization;
      if (
        grant &&
        (grant.action !== "create" ||
          grant.resource.id !== claim.namespaceId ||
          grant.resource.namespaceId !== claim.namespaceId ||
          (grant.resource.kind !== "agent" && grant.resource.kind !== "configuration"))
      ) {
        throw new Error("Unexpected version check grant scope.");
      }
      await this.state.transactWithQueue(async (_unit, q) => {
        requireClaimRenewal(await q.heartbeat(claim));
        await q.retainGatewayRefusal(
          claim,
          failureCode,
          grant?.resource.kind as "agent" | "configuration" | undefined,
          denial?.evidence,
        );
        await q.defer(claim, { code: "GATEWAY_VERSION_CLEANUP_DEFERRED" }, { delayMs: 1000 });
      }, this.queueOptions);
      this.passOutcome = "pending";
      report("GATEWAY_VERSION_REFUSAL_CLEANUP_DEFERRED", "pending");
      return;
    }
    const current = await this.queue.findWork(claim.idempotencyKey);
    if (!current) {
      throw new WorkClaimLostError();
    }
    started = current.gatewayVersionStarted === true;
    if (started) {
      let pending = false;
      try {
        const saved = current;
        if (saved?.gatewayVersionCreation !== null) {
          pending = (await cleanup(saved?.gatewayVersionCreation)) === "pending";
          if (pending && !recoveryOnly && (!released || version === undefined)) {
            throw new Error("Unexpected deferred cleanup without a durable result.");
          }
        }
      } catch (error) {
        if (error instanceof WorkClaimLostError || this.stopping) {
          throw error;
        }
        await this.queue.retry(claim, { code: "GATEWAY_VERSION_CLEANUP_PENDING" });
        this.passOutcome = "retry";
        report(
          "GATEWAY_VERSION_CLEANUP_PENDING",
          "retry",
          version === undefined && !claim.gatewayVersionStarted ? failureCode : undefined,
        );
        return;
      }
      if (pending) {
        if (released && version !== undefined) {
          await deferReleased(version);
          return;
        }
        await this.queue.defer(
          claim,
          { code: "GATEWAY_VERSION_CLEANUP_DEFERRED" },
          { delayMs: 1000 },
        );
        this.passOutcome = "pending";
        return;
      }
    }
    const settle = async (
      unit: PlatformUnitOfWork,
      queue: Pick<PostgresWorkQueue, keyof PostgresWorkQueue>,
    ) => {
      requireClaimRenewal(await queue.heartbeat(claim));
      if (version !== undefined) {
        try {
          await authorize(unit, queue, "GATEWAY_VERSION_SETTLEMENT_AUTHORIZATION");
          requireGatewayVersionCommissioning();
        } catch (error) {
          if (error instanceof WorkClaimLostError || this.stopping) {
            throw error;
          }
          failureCode = GatewayVersionEvidenceFailure.codeFor(error) ?? failureCode;
          version = undefined;
          // Native IAM reads through this transaction. If its dependency failed,
          // roll back instead of attempting another statement on a broken client.
          if (error === unavailable) {
            throw error;
          }
        }
      }
      if (version === undefined) {
        await queue.fail(claim, { code: failureCode });
        if (denial?.authorization) {
          if (!this.installation) {
            throw new Error("The Gateway version audit owner is unavailable.");
          }
          const { authorization, evidence } = denial;
          // A staged diagnostic could be lost after commit; require this receipt on the queue transaction.
          await this.state.appendAuditReceipt(unit, {
            ...this.auditIdentity(this.installation, claim),
            kind: "authorization_denial",
            action: "openclaw.agents.import_version.create",
            resource: authorization.resource,
            authorization: { principalId: claim.actorId, ...authorization },
            reasonCode: "AUTHORIZATION_DENIED",
            ...(evidence && evidence.bindingIds.length === 0
              ? { decisionReason: "No matching access binding was reported." }
              : evidence?.restrictionIds.length
                ? { decisionReason: "A matching Restriction denied the operation." }
                : {}),
            outcome: "denied",
            details: {
              workId: claim.idempotencyKey,
              code: failureCode,
              ...(evidence ? { iamEvidence: evidence } : {}),
            },
          });
        }
        this.passOutcome = "permanent";
      } else {
        await queue.complete(claim, {
          code: "GATEWAY_VERSION_CHECKED",
          gatewayPackageVersion: version,
        });
        this.passOutcome = "success";
      }
    };
    try {
      await this.state.transactWithQueue(settle, this.queueOptions);
    } catch (error) {
      if (
        !(error instanceof DependencyUnavailableError) ||
        error !== unavailable ||
        this.stopping
      ) {
        throw error;
      }
      // Only the observed authorization outage, never a commit error or a lost
      // claim, may settle as unavailable. fail checks the live lease again.
      await this.queue.fail(claim, { code: dependencyCode });
      this.passOutcome = "permanent";
    }
    if (version === undefined) {
      report(failureCode, "failure");
    } else {
      report("GATEWAY_VERSION_CHECKED", "success");
    }
  }

  private async processAgentProvisioning(claim: ClaimedWork): Promise<void> {
    const controller = this.provisioningController;
    if (controller === undefined) {
      throw new Error("The provisioning controller is unavailable.");
    }
    const result = await controller.processAgentProvisioning(claim, resolveApprovedHarness, {
      runEffect: (operation) => this.withClaimHeartbeat(claim, operation),
    });
    this.passOutcome = result.outcome === "succeeded" ? "success" : result.outcome;
    this.emit({
      event: "worker.completed",
      ...agentWorkLogFields(claim),
      outcome: this.passOutcome,
      code: result.outcome === "succeeded" ? "PROVISIONING_COMPLETED" : result.code,
      ...(result.outcome === "succeeded" ? { revisionId: result.revisionId } : {}),
      // A Compute refusal's reason; status and the Collector export keep only the code.
      ...(result.outcome !== "succeeded" && result.reason !== undefined
        ? { reason: result.reason }
        : {}),
      // A refused job's unrecorded Configuration its Driver could not delete (finding 1395).
      ...(result.outcome !== "succeeded" && result.orphanedConfigurationId !== undefined
        ? { orphanedConfigurationId: result.orphanedConfigurationId }
        : {}),
    });
  }

  private async processAgentStop(claim: ClaimedWork): Promise<void> {
    let result: AgentStopDispatchResult;
    let stoppingRevisionId: string | undefined;
    let stoppedRevisions: readonly Readonly<AgentRevision>[] = [];
    try {
      if (
        claim.agentId === undefined ||
        claim.agentTarget !== "stopped" ||
        claim.namespaceTarget !== undefined
      ) {
        return await this.finalizeAgentStop(claim, {
          outcome: "permanent",
          code: "INVALID_TARGET",
        });
      }
      const authorizedAgent = await this.state.read((view) =>
        view.agents.findAgent(claim.namespaceId, claim.agentId!),
      );
      if (authorizedAgent === undefined) {
        return await this.finalizeAgentStop(claim, {
          outcome: "permanent",
          code: "INVALID_AGENT_OWNER",
        });
      }
      const denied = await this.authorizeAgentAction(claim, authorizedAgent, "operate");
      if (denied !== undefined) {
        return await this.finalizeAgentStop(claim, denied);
      }
      // Admission may change desired state while IAM is consulted. Reload the exact
      // Agent immediately before any backend effect so a later deployment wins.
      const resources = await this.state.read(async (view) => {
        const agent = await view.agents.findAgent(claim.namespaceId, claim.agentId!);
        const namespace = await view.namespaces.findNamespace(claim.namespaceId);
        const revisions = await view.revisions.listRevisions(claim.namespaceId, claim.agentId!);
        return { namespace, agent, revisions };
      });
      const { namespace, agent, revisions } = resources;
      if (
        namespace === undefined ||
        agent === undefined ||
        agent.servicePrincipalId !== authorizedAgent.servicePrincipalId
      ) {
        return await this.finalizeAgentStop(claim, {
          outcome: "permanent",
          code: "INVALID_AGENT_OWNER",
        });
      }
      if (agent.desiredRuntimeState !== "stopped") {
        return await this.finalizeAgentStop(claim, {
          outcome: "success",
          code: "STOP_SUPERSEDED",
          servicePrincipalId: agent.servicePrincipalId,
        });
      }
      const active = revisions.find((revision) => revision.id === agent.activeRevisionId);
      if (agent.activeRevisionId !== undefined && active === undefined) {
        return await this.finalizeAgentStop(claim, {
          outcome: "permanent",
          code: "INVALID_ACTIVE_REVISION",
        });
      }
      if (active !== undefined && !revisionAdmittedBeforeWork(active, claim)) {
        return await this.finalizeAgentStop(claim, {
          outcome: "success",
          code: "STOP_SUPERSEDED",
          servicePrincipalId: agent.servicePrincipalId,
        });
      }
      const ownedByCompute = (revision: Readonly<AgentRevision>) =>
        revision.compute.id === this.compute.id &&
        revision.compute.implementation === this.compute.implementation;
      if (active !== undefined && !ownedByCompute(active)) {
        return await this.finalizeAgentStop(claim, {
          outcome: "permanent",
          code: "COMPUTE_DRIVER_MISMATCH",
          revisionId: active.id,
        });
      }
      // A terminal candidate or a predecessor with failed retirement can still
      // own resources. Capture this Driver's history once; never include a later
      // admission, and stop the serving revision before any candidate cleanup.
      const cleanup = [
        ...(active === undefined ? [] : [active]),
        ...revisions.filter(
          (revision) =>
            revision.id !== active?.id &&
            ownedByCompute(revision) &&
            revisionAdmittedBeforeWork(revision, claim),
        ),
      ];
      if (
        cleanup.some(
          (revision) =>
            revision.agentId !== agent.id ||
            revision.namespaceId !== agent.namespaceId ||
            revision.servicePrincipalId !== agent.servicePrincipalId,
        )
      ) {
        return await this.finalizeAgentStop(claim, {
          outcome: "permanent",
          code: "INVALID_REVISION_OWNER",
        });
      }
      if (cleanup.length > 0 && this.compute.bindAgent !== undefined) {
        await this.withClaimHeartbeat(claim, async () => {
          await this.compute.bindAgent!({ namespace, agent });
        });
      }
      for (const revision of cleanup) {
        const current = await this.state.read((view) =>
          view.agents.findAgent(claim.namespaceId, claim.agentId!),
        );
        if (current === undefined || current.servicePrincipalId !== agent.servicePrincipalId) {
          return await this.finalizeAgentStop(claim, {
            outcome: "permanent",
            code: "INVALID_AGENT_OWNER",
          });
        }
        if (current.desiredRuntimeState !== "stopped") {
          return await this.finalizeAgentStop(claim, {
            outcome: "success",
            code: "STOP_SUPERSEDED",
            servicePrincipalId: current.servicePrincipalId,
          });
        }
        await this.closeRevisionCredentials(claim, revision);
        const afterClose = await this.state.read((view) =>
          view.agents.findAgent(claim.namespaceId, claim.agentId!),
        );
        if (afterClose?.desiredRuntimeState !== "stopped") {
          return await this.finalizeAgentStop(claim, {
            outcome: "success",
            code: "STOP_SUPERSEDED",
            servicePrincipalId: afterClose?.servicePrincipalId,
          });
        }
        stoppingRevisionId = revision.id;
        await this.stopYieldingDrain(claim, revision);
      }
      stoppedRevisions = cleanup;
      result = {
        outcome: "success",
        code: active === undefined ? "AGENT_ALREADY_STOPPED" : "AGENT_STOPPED",
        servicePrincipalId: agent.servicePrincipalId,
        revisionId: active?.id,
      };
    } catch (error) {
      result =
        error instanceof ComputeStopYieldedError
          ? { outcome: "pending", code: "AGENT_STOP_YIELDED", revisionId: stoppingRevisionId }
          : agentTeardownFailure(error);
    }
    await this.finalizeAgentStop(claim, result, stoppedRevisions);
  }

  /**
   * Stops a revision whose Gateway drain may yield: a stopped Agent's revision, or a predecessor
   * that exclusive replacement stops before its successor starts. While the work is younger than
   * the convergence deadline, the Gateway drain wait ends once other Work is due
   * (ComputeStopYieldedError) and the work is deferred to repeat the stop. Older work keeps the
   * full bounded wait, so a drain that never ends cannot defer it forever (finding 1088). Age
   * counts from the work's creation: maintenance work is created one interval before it is due,
   * so a convergence deadline shorter than the maintenance interval leaves its stops without
   * yielding. Stops that yielded during their own drain do not count as due Work (see
   * withClaimHeartbeat; finding 1093).
   */
  private async stopYieldingDrain(
    claim: ClaimedWork,
    revision: Readonly<AgentRevision>,
  ): Promise<void> {
    await this.withClaimHeartbeat(claim, () =>
      stopWithDrainYield(this.workAgeMs(claim), this.convergenceTimeoutMs, () =>
        this.compute.stopRevision(revision),
      ),
    );
    await this.retireRevisionCredentials(claim, revision);
  }

  /**
   * True when the revision's selected Credential Proxy declares that withdrawing a staged
   * binding requires retiring the runtime instead of detaching the binding in place.
   */
  private requiresRuntimeRetirementForWithdrawal(
    revision: Readonly<AgentRevision> | undefined,
  ): boolean {
    const policy = revision?.credentialDeployment;
    const proxy = this.credentialDeploymentProxy;
    return (
      policy !== undefined &&
      proxy?.requiresRuntimeRetirementForWithdrawal === true &&
      policy.proxyDriverId === proxy.id &&
      policy.driver.id === proxy.id &&
      policy.driver.implementation === proxy.implementation
    );
  }

  /**
   * A published revision whose Credential Proxy requires runtime retirement can fail its
   * credential check on first activation, recovery, or maintenance. Stop its runtime to retire
   * staged bindings even if concurrent Git removal would otherwise keep the runtime.
   */
  private failedCredentialResult(
    claim: ClaimedWork,
    error: CredentialDeploymentFailedError,
    active: Readonly<AgentRevision> | undefined,
  ): RevisionDispatchResult {
    const retire =
      active !== undefined &&
      this.requiresRuntimeRetirementForWithdrawal(active) &&
      (claim.idempotencyKey.startsWith(`agent_revision:${active.id}:maintenance:`) ||
        matchesRevisionDeployment(claim, active));
    return {
      outcome: "permanent",
      code: error.code,
      ...(retire ? { retirement: "credential" as const } : {}),
    };
  }

  /**
   * A Proxy that drops staged bindings only with the runtime cannot finish first activation once
   * a pending withdrawal exists for any of the revision's staged Sources. The failure names the
   * withdrawal and retires the runtime even if Git removal is already queued.
   */
  private async withdrawnActivationFailure(
    unit: PlatformUnitOfWork,
    revision: Readonly<AgentRevision>,
  ): Promise<Pick<RevisionDispatchResult, "code" | "retirement"> | undefined> {
    if (!this.requiresRuntimeRetirementForWithdrawal(revision)) {
      return undefined;
    }
    const staged = new Set(
      revision.credentialDeployment!.bindings.map(({ sourceRef }) => sourceRef.id),
    );
    const withdrawn = (
      await unit.credentialSources.listCredentialWithdrawals(revision.namespaceId, revision.id)
    ).some(
      ({ state, credentialSourceId }) => state === "pending" && staged.has(credentialSourceId),
    );
    return withdrawn ? { code: "CREDENTIAL_WITHDRAWN", retirement: "credential" } : undefined;
  }

  private retiredWithdrawalSettlement(revision: Readonly<AgentRevision>) {
    const deployment = this.requiresRuntimeRetirementForWithdrawal(revision)
      ? revision.credentialDeployment
      : undefined;
    const startupSources = revisionStartupSourceIds(revision);
    if (!deployment && startupSources.size === 0) {
      return undefined;
    }
    // A withdrawal can arrive after Compute removes the copies but before Stop clears
    // the active revision. Both scans settle only requests that are still pending.
    return async (unit: PlatformUnitOfWork, claim: ClaimedWork) => {
      if (deployment) {
        await this.settleRetiredStagedWithdrawals(unit, claim, revision, deployment);
      }
      const revoked: string[] = [];
      for (const sourceId of startupSources) {
        const updated = await unit.credentialSources.markCredentialWithdrawalRevoked(
          revision.namespaceId,
          revision.id,
          sourceId,
          new Date().toISOString(),
        );
        if (updated !== undefined) {
          revoked.push(sourceId);
        }
      }
      if (revoked.length > 0) {
        await this.appendCredentialWithdrawalAudit(unit, claim, {
          actorId: claim.actorId,
          revisionId: revision.id,
          outcome: "success",
          code: "CREDENTIALS_WITHDRAWN",
          credentialSourceIds: revoked,
        });
      }
    };
  }

  private retiredWithdrawalsSettlement(revisions: readonly Readonly<AgentRevision>[]) {
    const settlements = revisions.flatMap((revision) => {
      const settle = this.retiredWithdrawalSettlement(revision);
      return settle === undefined ? [] : [settle];
    });
    if (settlements.length === 0) {
      return undefined;
    }
    return async (unit: PlatformUnitOfWork, claim: ClaimedWork) => {
      for (const settle of settlements) {
        await settle(unit, claim);
      }
    };
  }

  private queueOptionsForWithdrawalSettlement(
    settleWithdrawals: ReturnType<ControllerWorker["retiredWithdrawalSettlement"]>,
  ) {
    return this.revisionQueueOptions(undefined, settleWithdrawals !== undefined);
  }

  private async settleWithdrawalsAndClearActiveRevision(
    unit: PlatformUnitOfWork,
    claim: ClaimedWork,
    agent: Readonly<Agent>,
    stoppedRevisionId: string,
    settleWithdrawals: ReturnType<ControllerWorker["retiredWithdrawalSettlement"]>,
  ): Promise<void> {
    // Admission may have committed another withdrawal after the first retirement scan while this
    // transaction waited for the Namespace lock. Settle under the Namespace and Agent locks
    // (with a Read Committed snapshot) before clearing the active revision pointer.
    await settleWithdrawals?.(unit, claim);
    await unit.agents.compareAndClearActiveRevision(claim.namespaceId, agent.id, stoppedRevisionId);
  }

  private async settleRetiredStagedWithdrawals(
    unit: PlatformUnitOfWork,
    claim: ClaimedWork,
    revision: Readonly<AgentRevision>,
    deployment: NonNullable<AgentRevision["credentialDeployment"]>,
  ): Promise<void> {
    if (
      deployment.bindings.length === 0 ||
      deployment.bindings.some((binding) => binding.sourceRef.namespaceId !== revision.namespaceId)
    ) {
      throw new Error("Unexpected credential scope for a retired staged execution.");
    }
    const sourceIds = [...new Set(deployment.bindings.map((binding) => binding.sourceRef.id))];
    const at = new Date().toISOString();
    const code = "WITHDRAWAL_REVISION_RETIRED";
    const revokedSourceIds: string[] = [];
    for (const sourceId of sourceIds) {
      const recorded = await unit.credentialSources.recordCredentialWithdrawalAttempt(
        revision.namespaceId,
        revision.id,
        sourceId,
        { reason: code, at },
      );
      if (recorded === undefined) {
        continue;
      }
      await unit.credentialSources.markCredentialWithdrawalRevoked(
        revision.namespaceId,
        revision.id,
        sourceId,
        at,
      );
      revokedSourceIds.push(sourceId);
    }
    if (revokedSourceIds.length === 0) {
      return;
    }
    // Attribute retirement to the actor whose lifecycle operation stopped
    // this execution, even if someone else requested withdrawal.
    await this.appendCredentialWithdrawalAudit(
      unit,
      { ...claim, revisionId: revision.id },
      {
        actorId: claim.actorId,
        outcome: "success",
        code,
        credentialSourceIds: revokedSourceIds,
      },
    );
  }

  // Use the already drained revisions. A later, unstarted admission can
  // hide a pending Gateway. Deletion must collect evidence before removing Work.
  private async auditPlatformTeardown(
    unit: PlatformUnitOfWork,
    claim: ClaimedWork,
    agent: Readonly<Agent>,
    revisions: readonly Readonly<AgentRevision>[],
  ) {
    if (!revisions.some((r) => r.platform?.length)) {
      return;
    }
    const saved = await unit.agents.platformState(agent.namespaceId, agent.id);
    const auditedThrough = revisions.find((r) => r.id === saved.auditedStop)?.revision ?? 0;
    const active = revisions.find((r) => r.id === agent.activeRevisionId);
    if (active && active.revision > auditedThrough) {
      await this.appendPlatformCleanup(unit, claim, active, "active-stop");
    }
    // Skip prior stops and terminal history. Check progress only for pending
    // claims. An admission that has never run cannot have placed a workload.
    const boundary = Math.max(auditedThrough, active?.revision ?? 0);
    const candidates = revisions.filter((r) => r.platform?.length && r.revision > boundary);
    const key = (r: AgentRevision) => `agent_revision:${r.id}:reconcile`;
    const deployments = await unit.operations.findWorkByKeys(candidates.map(key));
    for (const candidate of candidates) {
      const work = deployments.get(key(candidate));
      if (!matchesRevisionDeployment(work, candidate)) {
        continue;
      }
      if (
        (work.reasonCode === "REVISION_STOPPED" &&
          work.completedAt &&
          work.completedAt >= claim.createdAt) ||
        (work.state === "queued" && (await unit.operations.findWorkAttempt(work.idempotencyKey)))
      ) {
        await this.appendPlatformCleanup(unit, claim, candidate, "active-stop");
      }
    }
  }

  // Record the owning transition, never the sweep over historical revisions.
  private async appendPlatformCleanup(
    unit: PlatformUnitOfWork,
    claim: ClaimedWork,
    revision: Readonly<AgentRevision> | undefined,
    transition: "active-stop" | "retired" = "retired",
  ) {
    if (!revision?.platform?.length) {
      return;
    }
    const { namespaceId, agentId } = revision;
    const saved = await unit.agents.platformState(namespaceId, agentId);
    if (saved.auditedStop === revision.id) {
      return;
    }
    // A pending or published deployment can be stopped again by a later
    // owner. Keep one ID, independent of registration count and Agent history.
    if (transition === "active-stop") {
      await unit.agents.savePlatformState(namespaceId, agentId, {
        ...saved,
        auditedStop: revision.id,
      });
    }
    await unit.audit.append({
      ...this.auditIdentity(this.installation!, claim),
      kind: "mutation",
      outcome: "success",
      action: "openclaw.agents.platform.cleanup",
      resource: { kind: "agent_revision", namespaceId: revision.namespaceId, id: revision.id },
      details: { platformDrivers: revision.platform.map(({ id }) => runtimeAuditReference(id)) },
    });
  }

  private async retireRevisionCredentials(
    claim: ClaimedWork,
    revision: Readonly<AgentRevision>,
  ): Promise<void> {
    const settleWithdrawals = this.retiredWithdrawalSettlement(revision);
    if (settleWithdrawals) {
      await this.state.transactWithQueue(async (unit, queue) => {
        await this.lockClaimScope(unit, claim);
        requireClaimRenewal(await queue.heartbeat(claim));
        await settleWithdrawals(unit, claim);
      }, this.queueOptionsForWithdrawalSettlement(settleWithdrawals));
    }
  }

  /** When work whose stop yielded to other Work runs again: 1 s, growing with its age to 5 s. */
  private stopYieldRecheckMs(claim: ClaimedWork): number {
    return stopYieldRecheckMs(this.workAgeMs(claim));
  }

  /**
   * Records a committed stop-yield deferral (`code`). Returns the work's yield count when its
   * `worker.completed` line is due: the first yield, then at most one a minute (finding 1094).
   */
  private recordStopYield(claim: ClaimedWork, code: StopYieldedCode): number | undefined {
    this.stopYieldedThisPass = true;
    return this.stopYields.yielded(claim.idempotencyKey, code);
  }

  private async processAgentDeletion(claim: ClaimedWork): Promise<void> {
    let result: AgentDeletionDispatchResult;
    try {
      if (
        claim.agentId === undefined ||
        claim.agentTarget !== "deleted" ||
        claim.namespaceTarget !== undefined
      ) {
        return await this.finalizeAgentDeletion(claim, {
          outcome: "permanent",
          code: "INVALID_TARGET",
        });
      }
      const resources = await this.state.read(async (view) => {
        const namespace = await view.namespaces.findNamespace(claim.namespaceId);
        const agent = await view.agents.findAgent(claim.namespaceId, claim.agentId!);
        const revisions =
          agent === undefined
            ? []
            : await view.revisions.listRevisions(claim.namespaceId, claim.agentId!);
        const provisioning =
          agent === undefined
            ? undefined
            : await view.provisioning.findByAgent(claim.namespaceId, claim.agentId!);
        return { namespace, agent, revisions, provisioning };
      });
      const { namespace, agent, revisions, provisioning } = resources;
      if (namespace === undefined || agent === undefined) {
        return await this.finalizeAgentDeletion(claim, {
          outcome: "permanent",
          code: "INVALID_AGENT_OWNER",
        });
      }
      if (agent.status !== "deleting" || agent.desiredRuntimeState !== "stopped") {
        return await this.finalizeAgentDeletion(claim, {
          outcome: "permanent",
          code: "INVALID_AGENT_STATE",
        });
      }
      const denied = await this.authorizeAgentAction(claim, agent, "delete");
      if (denied !== undefined) {
        return await this.finalizeAgentDeletion(claim, denied);
      }
      if (
        revisions.some(
          (revision) =>
            revision.namespaceId !== namespace.id ||
            revision.agentId !== agent.id ||
            revision.servicePrincipalId !== agent.servicePrincipalId,
        )
      ) {
        return await this.finalizeAgentDeletion(claim, {
          outcome: "permanent",
          code: "INVALID_REVISION_OWNER",
        });
      }
      if (
        revisions.some(
          (revision) =>
            revision.compute.id !== this.compute.id ||
            revision.compute.implementation !== this.compute.implementation,
        )
      ) {
        return await this.finalizeAgentDeletion(claim, {
          outcome: "permanent",
          code: "COMPUTE_DRIVER_MISMATCH",
        });
      }
      if (
        this.compute.provisionAgentRuntimeCredentials !== undefined &&
        this.compute.deleteAgentRuntimeCredentials === undefined
      ) {
        return await this.finalizeAgentDeletion(claim, {
          outcome: "permanent",
          code: "CREDENTIAL_DELETION_UNSUPPORTED",
        });
      }
      const pendingProvisioningEffect =
        provisioning === undefined ? undefined : provisioningPendingEffect(provisioning);
      const settledProvisioningEffect =
        pendingProvisioningEffect === undefined
          ? undefined
          : provisioningEffectReceiptForRecord(provisioning!);
      let abandonedProvisioningEffect: AgentDeletionDispatchResult["abandonedProvisioningEffect"];
      if (
        provisioning?.progress.pendingEffect !== undefined &&
        (pendingProvisioningEffect === undefined ||
          !pendingProvisioningEffect.ownerPresent ||
          settledProvisioningEffect === undefined ||
          settledProvisioningEffect.kind !== pendingProvisioningEffect.kind ||
          settledProvisioningEffect.owner !== pendingProvisioningEffect.owner ||
          settledProvisioningEffect.targetId !== pendingProvisioningEffect.targetId)
      ) {
        // A cancelled provisioning never runs again, so nothing else will settle
        // its effect. After a former claim's lease has run out, this teardown
        // removes what the effect could have written and settles it itself.
        // Malformed or conflicting evidence stays fail-closed.
        const abandonAfterMs = provisioning.updatedAt.getTime() + this.leaseDurationMs - Date.now();
        if (
          provisioning.status !== "cancelled" ||
          pendingProvisioningEffect?.ownerPresent !== true ||
          settledProvisioningEffect !== undefined ||
          abandonAfterMs > 0
        ) {
          return await this.finalizeAgentDeletion(claim, {
            outcome: "pending",
            code: "PROVISIONING_EFFECT_PENDING",
            ...(abandonAfterMs > 0 ? { delayMs: Math.ceil(abandonAfterMs) } : {}),
          });
        }
        abandonedProvisioningEffect = {
          workId: provisioning.workId,
          receipt: {
            kind: pendingProvisioningEffect.kind,
            owner: pendingProvisioningEffect.owner!,
            targetId: pendingProvisioningEffect.targetId,
          },
        };
      }
      if (revisions.length > 0 && this.compute.bindAgent !== undefined) {
        await this.withClaimHeartbeat(claim, async () => {
          await this.compute.bindAgent!({ namespace, agent });
        });
      }
      for (const revision of revisions) {
        await this.closeRevisionCredentials(claim, revision, { awaitCleanup: false });
        await this.withClaimHeartbeat(claim, () => this.compute.retireRevision(revision));
        await this.retireRevisionCredentials(claim, revision);
      }
      if (this.compute.deleteAgentRuntimeCredentials !== undefined) {
        await this.withClaimHeartbeat(claim, () =>
          this.compute.deleteAgentRuntimeCredentials!({ namespace, agent }),
        );
      }
      result = {
        outcome: "success",
        code: "AGENT_DELETED",
        retiredRevisions: revisions,
        ...(abandonedProvisioningEffect === undefined ? {} : { abandonedProvisioningEffect }),
      };
    } catch (error) {
      result = agentTeardownFailure(error);
    }
    await this.finalizeAgentDeletion(claim, result);
  }

  private async authorizeAgentAction(
    claim: ClaimedWork,
    agent: Readonly<Agent>,
    action: "delete" | "operate",
    principalId: string = claim.actorId,
  ): Promise<DispatchResult | undefined> {
    const authorization: AuthorizationRequest = {
      principalId,
      action,
      resource: { kind: "agent", id: agent.id, namespaceId: agent.namespaceId },
    };
    const state = await this.loadIAMState();
    // Consult IAM before classifying a revoked actor so Driver failures still retry.
    const decision = await this.iamDecision(this.iam, authorization);
    if (!state.identities.some((identity) => identity.id === principalId)) {
      return { outcome: "permanent", code: "ACTOR_REVOKED", authorization, decision };
    }
    if (!decision.allowed) {
      return deniedAuthorization(authorization, decision);
    }
    return undefined;
  }

  private outcomeWithAttemptLimit(claim: ClaimedWork, outcome: Outcome): Outcome {
    return outcome === "retry" && claim.attemptCount >= this.maxAttempts ? "permanent" : outcome;
  }

  private async finalizeAgentDeletion(
    claim: ClaimedWork,
    result: AgentDeletionDispatchResult,
  ): Promise<void> {
    if (result.outcome === "success") {
      if (claim.agentId === undefined) {
        throw new Error("The worker Agent deletion context is unavailable.");
      }
      const abandoned = result.abandonedProvisioningEffect;
      const completed = await this.state.transactWithQueue(async (unit, queue) => {
        if (abandoned !== undefined) {
          // Committed only with the finalizer's claim check in this transaction.
          await unit.provisioning.settleEffect(abandoned.workId, abandoned.receipt);
        }
        if (result.retiredRevisions?.some((r) => r.platform?.length)) {
          const agent = await this.lockClaimAgent(unit, claim);
          if (agent) {
            await this.auditPlatformTeardown(unit, claim, agent, result.retiredRevisions);
          }
        }
        const completed = await queue.completeAgentDeletion(
          claim,
          claim.namespaceId,
          claim.agentId!,
        );
        if (completed === "cleanup-pending") {
          await queue.defer(claim, { code: "REPOSITORY_CLEANUP_PENDING" });
        }
        return completed;
      }, this.queueOptions);
      if (completed === "cleanup-pending") {
        this.passOutcome = "pending";
        this.emit({
          event: "worker.completed",
          ...agentWorkLogFields(claim),
          outcome: "pending",
          code: "REPOSITORY_CLEANUP_PENDING",
        });
        return;
      }
      if (this.installation !== undefined) {
        this.state.observeAgentDeletionCompletion(this.installation.id, claim, completed.rows);
      }
    } else {
      await this.state.transactWithQueue(async (unit, queue) => {
        requireClaimRenewal(await queue.heartbeat(claim));
        await this.settleAgentTeardownAttempt(unit, queue, claim, {
          operation: "deletion",
          result,
        });
      }, this.queueOptions);
    }
    this.passOutcome = this.outcomeWithAttemptLimit(claim, result.outcome);
    this.emit({
      event: "worker.completed",
      ...agentWorkLogFields(claim),
      // `result` is the Driver's classification; `outcome` the queue's decision, so a retry that
      // spent the attempt budget reads `permanent` here, as the hint says (finding 1694).
      result: result.outcome,
      outcome: this.passOutcome,
      code: result.code,
      ...refusalHintField(this.passOutcome === "permanent", result.code),
    });
  }

  private async finalizeAgentStop(
    claim: ClaimedWork,
    observed: AgentStopDispatchResult,
    stoppedRevisions: readonly Readonly<AgentRevision>[] = [],
  ): Promise<void> {
    const settleWithdrawals =
      observed.outcome === "success"
        ? this.retiredWithdrawalsSettlement(stoppedRevisions)
        : undefined;
    const result = await this.state.transactWithQueue(async (unit, queue) => {
      let settled = observed;
      requireClaimRenewal(await queue.heartbeat(claim));
      if (observed.outcome === "success" && observed.servicePrincipalId !== undefined) {
        const agent = await this.lockClaimAgent(unit, claim);
        if (agent === undefined || agent.servicePrincipalId !== observed.servicePrincipalId) {
          settled = { outcome: "permanent", code: "INVALID_AGENT_OWNER" };
        } else if (agent.desiredRuntimeState !== "stopped") {
          // A later deployment may retain the old active pointer while preparing.
          // Never clear it merely because the final exact stop call completed.
          settled = { ...observed, code: "STOP_SUPERSEDED" };
        } else {
          // Admission may have committed another withdrawal for the active revision or any
          // companion revision stopped in this pass while this transaction waited for the
          // Namespace lock. Settle every stopped revision under the Namespace and Agent locks
          // (with a Read Committed snapshot) before clearing the active revision pointer.
          await settleWithdrawals?.(unit, claim);
          await this.auditPlatformTeardown(unit, claim, agent, stoppedRevisions);
          if (observed.revisionId !== undefined && agent.activeRevisionId === observed.revisionId) {
            await unit.agents.compareAndClearActiveRevision(
              claim.namespaceId,
              agent.id,
              observed.revisionId,
            );
          }
        }
      }
      await this.settleAgentTeardownAttempt(unit, queue, claim, {
        operation: "stop",
        result: settled,
      });
      return settled;
    }, this.queueOptionsForWithdrawalSettlement(settleWithdrawals));
    this.passOutcome = this.outcomeWithAttemptLimit(claim, result.outcome);
    if (result.outcome === "success" && result.code !== "STOP_SUPERSEDED") {
      this.metrics?.observeAgentOperation("stop", this.workAgeMs(claim) / 1000);
    }
    let stopYields: number | undefined;
    if (result.outcome === "pending" && result.code === "AGENT_STOP_YIELDED") {
      stopYields = this.recordStopYield(claim, result.code);
      if (stopYields === undefined) {
        return;
      }
    } else {
      stopYields = this.stopYields.count(claim.idempotencyKey);
    }
    this.emit({
      event: "worker.completed",
      ...agentWorkLogFields(claim),
      revisionId: result.revisionId,
      // As for a deletion: `outcome` is the queue's decision (finding 1694).
      result: result.outcome,
      outcome: this.passOutcome,
      code: result.code,
      ...stopYieldsField(stopYields),
      ...refusalHintField(this.passOutcome === "permanent", result.code),
    });
  }

  private async settleAgentTeardownAttempt(
    unit: PlatformUnitOfWork,
    queue: Pick<PostgresWorkQueue, "complete" | "fail" | "defer" | "retry">,
    claim: ClaimedWork,
    attempt: AgentTeardownAttempt,
  ): Promise<void> {
    const { operation, result } = attempt;
    const outcome = this.outcomeWithAttemptLimit(claim, result.outcome);
    if (result.decision !== undefined || outcome === "success" || outcome === "permanent") {
      await this.appendAgentTeardownEvidence(unit, claim, attempt);
    }
    if (outcome === "success") {
      await queue.complete(claim);
    } else if (outcome === "permanent") {
      await queue.fail(claim, { code: result.code });
    } else if (outcome === "pending") {
      // Both waits refund the attempt. A yielded stop records evidence only when it settles.
      if (operation === "stop") {
        await queue.defer(
          claim,
          { code: result.code },
          { delayMs: this.stopYieldRecheckMs(claim), recordEvidence: false },
        );
      } else {
        await queue.defer(
          claim,
          { code: result.code },
          result.delayMs === undefined ? {} : { delayMs: result.delayMs },
        );
      }
    } else {
      await queue.retry(claim, { code: result.code });
    }
  }

  private async appendAgentTeardownEvidence(
    unit: PlatformUnitOfWork,
    claim: ClaimedWork,
    { operation, result }: AgentTeardownAttempt,
  ): Promise<void> {
    if (this.installation === undefined || claim.agentId === undefined) {
      const context = result.decision === undefined ? "audit" : "authorization";
      throw new Error(`The worker Agent ${operation} ${context} context is unavailable.`);
    }
    const envelope = {
      ...this.auditIdentity(this.installation, claim),
      resource: { kind: "agent" as const, id: claim.agentId, namespaceId: claim.namespaceId },
    };
    const action = operation === "deletion" ? "delete" : "stop";
    if (result.decision !== undefined) {
      await unit.audit.append({
        ...envelope,
        kind: "authorization_denial",
        action: `openclaw.agents.${action}`,
        ...workerAuthorizationEvidence(result),
        reasonCode: result.code,
        outcome: "denied",
      });
    } else {
      const revisionId = operation === "stop" ? result.revisionId : undefined;
      await unit.audit.append({
        ...envelope,
        kind: "mutation",
        action: `openclaw.agents.lifecycle.${action}`,
        outcome: result.outcome === "success" ? "success" : "failure",
        details: {
          computeDriverId: this.compute.id,
          reasonCode: result.code,
          ...(revisionId === undefined ? {} : { revisionId }),
        },
      });
    }
  }

  /**
   * Revokes every pending withdrawal of the revision's sources from its Sandbox, in admission
   * order: the Harness source first, then each non-model source. A withdrawal is marked
   * `revoked` only after the gateway confirms it; anything still pending retries with backoff.
   */
  private async processCredentialWithdrawal(claim: ClaimedWork): Promise<void> {
    let result: CredentialWithdrawalDispatchResult;
    let requested: readonly Readonly<CredentialWithdrawal>[] = [];
    const denied: CredentialWithdrawalAttempt[] = [];
    const attempts: CredentialWithdrawalAttempt[] = [];
    try {
      if (claim.agentId === undefined || claim.revisionId === undefined) {
        await this.finalizeCredentialWithdrawal(claim, {
          outcome: "permanent",
          code: "INVALID_TARGET",
        });
        return;
      }
      const agent = await this.state.read((view) =>
        view.agents.findAgent(claim.namespaceId, claim.agentId!),
      );
      const target = agent === undefined ? undefined : await this.readWithdrawalTarget(claim);
      // A retired revision took its Sandbox and attachments with it.
      if (agent === undefined || target === undefined) {
        await this.finalizeCredentialWithdrawal(claim, {
          outcome: "success",
          code: "WITHDRAWAL_REVISION_RETIRED",
        });
        return;
      }
      const { revision, pending } = target;
      requested = pending.map(({ withdrawal }) => withdrawal);
      // Earlier attempts already revoked every requested source.
      if (pending.length === 0) {
        await this.finalizeCredentialWithdrawal(claim, {
          outcome: "success",
          code: "CREDENTIALS_WITHDRAWN",
        });
        return;
      }
      // Requests for different sources share this claim, so each withdrawal's own requester
      // must still operate the Agent before its source is detached. The claim actor's
      // authority never stands in for another requester's.
      const allowed: typeof pending = [];
      for (const entry of pending) {
        const denial = await this.authorizeAgentAction(
          claim,
          agent,
          "operate",
          entry.withdrawal.requestedBy,
        );
        if (denial === undefined) {
          allowed.push(entry);
        } else {
          denied.push({
            credentialSourceId: entry.withdrawal.credentialSourceId,
            requestedBy: entry.withdrawal.requestedBy,
            code: denial.code,
            revoked: false,
            denial: {
              ...(denial.authorization === undefined
                ? {}
                : { authorization: denial.authorization }),
              ...(denial.decision === undefined ? {} : { decision: denial.decision }),
            },
          });
        }
      }
      const retirementSources = revisionStartupSourceIds(revision, "delivery");
      const executionSources = new Set(revisionCredentialSourceIds(revision));
      const detachable: typeof allowed = [];
      for (const entry of allowed) {
        const { source, withdrawal } = entry;
        if (!executionSources.has(source.id)) {
          const revoked = !retirementSources.has(source.id);
          attempts.push({
            credentialSourceId: source.id,
            requestedBy: withdrawal.requestedBy,
            code: revoked
              ? "CREDENTIALS_WITHDRAWN"
              : CREDENTIAL_WITHDRAWAL_REQUIRES_RUNTIME_RETIREMENT,
            revoked,
          });
        } else {
          detachable.push(entry);
        }
      }
      if (detachable.length > 0) {
        const compute = this.compute;
        const matchesCompute =
          revision.compute.id === compute.id &&
          revision.compute.implementation === compute.implementation;
        const withdraw = matchesCompute
          ? compute.withdrawCredentialSource?.bind(compute)
          : undefined;
        if (withdraw === undefined) {
          const code = matchesCompute
            ? "CREDENTIAL_WITHDRAWAL_UNSUPPORTED"
            : "COMPUTE_DRIVER_MISMATCH";
          await this.finalizeCredentialWithdrawal(claim, {
            outcome: "permanent",
            code,
            attempts: [
              ...unrevokedAttempts(
                detachable.map(({ withdrawal }) => withdrawal),
                code,
              ),
              ...attempts,
              ...denied,
            ],
          });
          return;
        }
        for (const { withdrawal, source } of detachable) {
          this.assertCredentialWithdrawalOwner(revision, source);
          const attempt = { credentialSourceId: source.id, requestedBy: withdrawal.requestedBy };
          try {
            const status = await this.withClaimHeartbeat(claim, (signal) =>
              withdraw(revision, source, signal),
            );
            const detached = status.state === "revoked" || status.state === "absent";
            const needsRetirement = detached && retirementSources.has(source.id);
            const revoked = detached && !needsRetirement;
            let code = revoked ? "CREDENTIALS_WITHDRAWN" : "CREDENTIAL_WITHDRAWAL_PENDING";
            if (needsRetirement) {
              code = CREDENTIAL_WITHDRAWAL_REQUIRES_RUNTIME_RETIREMENT;
            }
            attempts.push({
              ...attempt,
              code,
              revoked,
            });
          } catch (error) {
            if (
              !(error instanceof CredentialWithdrawalRefusedError) ||
              error.code !== CREDENTIAL_WITHDRAWAL_REQUIRES_RUNTIME_RETIREMENT
            ) {
              throw error;
            }
            attempts.push({ ...attempt, code: error.code, revoked: false });
          }
        }
      }
      result = settleCredentialWithdrawal([...attempts, ...denied]);
    } catch (error) {
      if (error instanceof WorkClaimLostError) {
        throw error;
      }
      // Keep confirmed results. Retry the remaining sources unless the Driver refused
      // ownership, configuration, or a missing Workspace role. A transient gateway
      // authentication failure still retries with its original code.
      const coded =
        error instanceof CredentialWithdrawalRefusedError ||
        error instanceof SandboxGatewayUnauthorizedError;
      const refused =
        coded && !(error instanceof SandboxGatewayUnauthorizedError && error.transient);
      const code = coded ? error.code : "DEPENDENCY_UNAVAILABLE";
      const settled = new Set(
        [...attempts, ...denied].map(({ credentialSourceId }) => credentialSourceId),
      );
      result = {
        outcome: refused ? "permanent" : "retry",
        code,
        attempts: [
          ...attempts,
          ...unrevokedAttempts(
            requested.filter(({ credentialSourceId }) => !settled.has(credentialSourceId)),
            code,
          ),
          ...denied,
        ],
      };
    }
    await this.finalizeCredentialWithdrawal(claim, result);
  }

  private readWithdrawalTarget(claim: ClaimedWork) {
    return this.state.read(async (view) => {
      const { namespaceId } = claim;
      const revision = await view.revisions.findRevision(
        namespaceId,
        claim.agentId!,
        claim.revisionId!,
      );
      if (revision === undefined) {
        return undefined;
      }
      const pending = [];
      for (const sourceId of new Set([
        ...revisionCredentialSourceIds(revision),
        ...revisionStartupSourceIds(revision),
      ])) {
        const withdrawal = await view.credentialSources.findCredentialWithdrawal(
          namespaceId,
          revision.id,
          sourceId,
        );
        const source = await view.credentialSources.findCredentialSource(namespaceId, sourceId);
        // Deleting a source removes its withdrawal rows.
        if (withdrawal?.state === "pending" && source !== undefined) {
          pending.push({ withdrawal, source });
        }
      }
      return { revision, pending };
    });
  }

  private async finalizeCredentialWithdrawal(
    claim: ClaimedWork,
    dispatched: CredentialWithdrawalDispatchResult,
  ): Promise<void> {
    const outcomeFor = ({ outcome }: CredentialWithdrawalDispatchResult) =>
      this.outcomeWithAttemptLimit(claim, outcome);
    const { result, outcome } = await this.state.transactWithQueue(async (unit, queue) => {
      requireClaimRenewal(await queue.heartbeat(claim));
      let result = dispatched;
      // Match admission's Namespace and Agent lock order before updating withdrawal rows.
      // A concurrent replay can have reassigned a denial since dispatch.
      if (outcomeFor(dispatched) === "permanent") {
        await this.lockClaimScope(unit, claim);
        result = await this.withoutReassignedDenials(unit, claim, dispatched);
      }
      const outcome = outcomeFor(result);
      const terminalFailure = outcome === "permanent";
      const attempts = result.attempts ?? [];
      const at = new Date().toISOString();
      for (const attempt of attempts) {
        await unit.credentialSources.recordCredentialWithdrawalAttempt(
          claim.namespaceId,
          claim.revisionId!,
          attempt.credentialSourceId,
          { reason: attempt.code, at },
        );
        if (attempt.revoked) {
          await unit.credentialSources.markCredentialWithdrawalRevoked(
            claim.namespaceId,
            claim.revisionId!,
            attempt.credentialSourceId,
            at,
          );
        }
      }
      // Each confirmed revocation is audited as its requester's mutation in the pass that
      // confirmed it, so a later retry cannot lose it.
      const revokedBy = sourceIdsByRequester(attempts.filter(({ revoked }) => revoked));
      for (const [actorId, credentialSourceIds] of revokedBy) {
        await this.appendCredentialWithdrawalAudit(unit, claim, {
          actorId,
          outcome: "success",
          code: "CREDENTIALS_WITHDRAWN",
          credentialSourceIds,
        });
      }
      if (outcome !== "retry") {
        // Denials are final for this claim and audited once, against each denied requester.
        for (const attempt of attempts) {
          if (attempt.denial !== undefined) {
            await this.appendCredentialWithdrawalAudit(unit, claim, {
              actorId: attempt.requestedBy,
              outcome: "denied",
              code: attempt.code,
              credentialSourceIds: [attempt.credentialSourceId],
              ...attempt.denial,
            });
          }
        }
      }
      if (terminalFailure) {
        // A replay may have replaced the requester without changing the claim actor.
        const failedBy = sourceIdsByRequester(
          attempts.filter(({ revoked, denial }) => !revoked && denial === undefined),
        );
        if (attempts.length === 0) {
          failedBy.set(claim.actorId, []);
        }
        for (const [actorId, credentialSourceIds] of failedBy) {
          await this.appendCredentialWithdrawalAudit(unit, claim, {
            actorId,
            outcome: "failure",
            code: result.code,
            credentialSourceIds,
          });
        }
      }
      if (outcome === "success") {
        await queue.complete(claim);
      } else if (terminalFailure) {
        await queue.fail(claim, { code: result.code });
        if (result.outcome === "retry") {
          await this.scheduleCredentialWithdrawalRecovery(unit, queue, claim);
        }
      } else {
        await queue.retry(claim, { code: result.code });
      }
      return { result, outcome };
    }, this.queueOptions);
    this.passOutcome = outcome;
    this.emit({
      event: "worker.completed",
      ...agentWorkLogFields(claim),
      revisionId: claim.revisionId,
      // A retry at the attempt limit can queue a recovery series.
      result: result.outcome,
      outcome,
      code: result.code,
      ...refusalHintField(outcome === "permanent", result.code),
    });
  }

  /**
   * A denial checked the requester this pass read. A replay that made another operator the
   * requester since then (requestRevisionCredentialWithdrawal) leaves this claim as the
   * withdrawal's only work, so the denial must not end it: that withdrawal becomes unconfirmed
   * with CREDENTIAL_WITHDRAWAL_REASSIGNED, and a claim that only denials failed retries, so
   * its next attempt authorizes the new requester. Other outcomes stand. Runs under the
   * Namespace and Agent locks, which the replay takes before it reassigns.
   */
  private async withoutReassignedDenials(
    unit: PlatformUnitOfWork,
    claim: ClaimedWork,
    result: CredentialWithdrawalDispatchResult,
  ): Promise<CredentialWithdrawalDispatchResult> {
    const attempts = result.attempts ?? [];
    if (!attempts.some(({ denial }) => denial !== undefined)) {
      return result;
    }
    const current = await unit.credentialSources.listCredentialWithdrawals(
      claim.namespaceId,
      claim.revisionId!,
    );
    let reassigned = false;
    const settled = attempts.map((attempt): CredentialWithdrawalAttempt => {
      const withdrawal = current.find(
        ({ credentialSourceId }) => credentialSourceId === attempt.credentialSourceId,
      );
      if (
        attempt.denial === undefined ||
        withdrawal?.state !== "pending" ||
        withdrawal.requestedBy === attempt.requestedBy
      ) {
        return attempt;
      }
      reassigned = true;
      return {
        credentialSourceId: attempt.credentialSourceId,
        requestedBy: withdrawal.requestedBy,
        code: "CREDENTIAL_WITHDRAWAL_REASSIGNED",
        revoked: false,
      };
    });
    if (!reassigned) {
      return result;
    }
    // A reassigned denial needs another attempt even when another source requires runtime
    // retirement. Other failure classes keep their original outcome and code.
    if (
      result.outcome === "permanent" &&
      attempts.every(
        ({ revoked, denial, code }) =>
          revoked ||
          denial !== undefined ||
          code === CREDENTIAL_WITHDRAWAL_REQUIRES_RUNTIME_RETIREMENT,
      )
    ) {
      return { outcome: "retry", code: "CREDENTIAL_WITHDRAWAL_REASSIGNED", attempts: settled };
    }
    return { ...result, attempts: settled };
  }

  /** Whether this deployment waits for its native version's first GitHub token (finding 2415). */
  private gatesRepositoryGitMaterial(
    claim: ClaimedWork,
    revision: Readonly<AgentRevision>,
  ): boolean {
    return (
      this.repositoryGitMaterial !== undefined &&
      revision.repositoryCredentials !== undefined &&
      !isNativeStagedRepositoryRevision(revision) &&
      revision.credentialDeployment === undefined &&
      isCandidateDeployment(claim)
    );
  }

  /**
   * Native prepared Git issues a version's first GitHub token only after its active pointer is
   * published, so a ready runtime alone would report success before GitHub answered. Hold the
   * deployment until the token commits, and fail it when GitHub's answer quarantined the
   * preparation: no later pass prepares that version again (finding 2415). finalizeRevision then
   * keeps an existing Agent's version running (continueRevisionWithoutGit). Maintenance of a
   * running version is unchanged; its renewal failures stay in the worker log.
   */
  private async assertRepositoryGitMaterial(
    claim: ClaimedWork,
    revision: Readonly<AgentRevision>,
  ): Promise<void> {
    const material = this.repositoryGitMaterial;
    if (material === undefined || !this.gatesRepositoryGitMaterial(claim, revision)) {
      return;
    }
    const state = await this.withClaimHeartbeat(claim, () => material(revision.id));
    if (state === "quarantined") {
      throw new RepositoryCredentialAuthorityError("REPOSITORY_GIT_TOKEN_QUARANTINED");
    }
    if (state !== "ready") {
      throw new ActivationPendingError(
        "REPOSITORY_GIT_MATERIAL_PENDING",
        "The exact AgentRevision's first repository Git token is not committed.",
      );
    }
  }

  /**
   * Compute without maintenance needs another attempt series after a retryable failure
   * spends its budget. Call with the Namespace and Agent locked. The outstanding-work
   * check lets a replay that queued an attempt first own recovery.
   */
  private async scheduleCredentialWithdrawalRecovery(
    unit: PlatformUnitOfWork,
    queue: Pick<PostgresWorkQueue, "enqueue">,
    claim: ControllerWork,
  ): Promise<void> {
    const recovery = nextCredentialWithdrawalRecovery(claim.idempotencyKey);
    if (
      this.maintenanceIntervalMs !== undefined ||
      recovery.number > MAX_CREDENTIAL_WITHDRAWAL_RECOVERIES
    ) {
      return;
    }
    const next = firstPendingCredentialWithdrawal(
      await unit.credentialSources.listCredentialWithdrawals(claim.namespaceId, claim.revisionId!),
    );
    if (next === undefined || !(await credentialWithdrawalNeedsAttempt(unit, next))) {
      return;
    }
    await queue.enqueue({
      idempotencyKey: recovery.idempotencyKey,
      namespaceId: claim.namespaceId,
      agentId: claim.agentId!,
      revisionId: claim.revisionId!,
      actorId: claim.actorId,
      agentTarget: CREDENTIAL_WITHDRAWAL_TARGET,
      availableAt: new Date(Date.now() + credentialWithdrawalRecoveryDelayMs(recovery.number)),
    });
  }

  /**
   * Recover withdrawal work that lost its last lease before its finalizer could
   * schedule another series. Each item takes its own Namespace and Agent locks.
   */
  private async scheduleRecoveredCredentialWithdrawals(
    failed: readonly ControllerWork[],
  ): Promise<void> {
    if (this.maintenanceIntervalMs !== undefined) {
      return;
    }
    for (const work of failed) {
      if (!isCredentialWithdrawalWork(work) || work.agentId === undefined) {
        continue;
      }
      try {
        await this.state.transactWithQueue(async (unit, queue) => {
          await this.lockClaimScope(unit, work);
          await this.scheduleCredentialWithdrawalRecovery(unit, queue, work);
        }, this.queueOptions);
      } catch {
        this.emit({
          event: "worker.error",
          code: "WORKER_UNAVAILABLE",
          workId: work.idempotencyKey,
          operation: workOperation(work),
        });
      }
    }
  }

  private async appendCredentialWithdrawalAudit(
    unit: PlatformUnitOfWork,
    claim: ClaimedWork,
    entry: {
      readonly actorId: string;
      readonly outcome: "success" | "failure" | "denied";
      readonly code: string;
      readonly credentialSourceIds: readonly string[];
      readonly revisionId?: string;
      readonly authorization?: AuthorizationRequest;
      readonly decision?: AuthorizationDecision;
    },
  ): Promise<void> {
    if (this.installation === undefined || claim.agentId === undefined) {
      throw new Error("The worker credential withdrawal audit context is unavailable.");
    }
    await unit.audit.append({
      ...this.auditIdentity(this.installation, {
        actorId: entry.actorId,
        namespaceId: claim.namespaceId,
      }),
      kind: entry.outcome === "denied" ? "authorization_denial" : "mutation",
      action: "openclaw.agents.lifecycle.credentials_withdraw",
      resource: { kind: "agent", id: claim.agentId, namespaceId: claim.namespaceId },
      ...workerAuthorizationEvidence(entry),
      ...(entry.outcome === "denied" ? { reasonCode: entry.code } : {}),
      outcome: entry.outcome,
      details: {
        computeDriverId: this.compute.id,
        reasonCode: entry.code,
        ...((entry.revisionId ?? claim.revisionId) === undefined
          ? {}
          : { revisionId: entry.revisionId ?? claim.revisionId }),
        ...(entry.credentialSourceIds.length === 0
          ? {}
          : { credentialSourceIds: [...entry.credentialSourceIds] }),
      },
    });
  }

  /**
   * A model-withdrawn revision must not be prepared again. Maintenance recovers every pending
   * withdrawal, including tool sources and those of revisions that may still run with a source
   * (see pendingCredentialWithdrawals), and stops only after all revocations are confirmed.
   */
  private async completeWithdrawnRevisionMaintenance(
    claim: ClaimedWork,
    revision: Readonly<AgentRevision>,
  ): Promise<void> {
    try {
      await this.recheckRevokedCredentialSources(claim, revision);
    } catch (error) {
      if (error instanceof WorkClaimLostError) {
        throw error;
      }
      // A failed recheck ends only this claim; the maintenance chain continues, so the next
      // pass rechecks again and still re-queues pending withdrawals.
      const pending = activationPendingResult(error);
      await this.finalizeActiveRevision(claim, revision, pending.code, undefined, {
        ...(pending.dependencyFailure === undefined
          ? {}
          : { dependencyFailure: pending.dependencyFailure }),
        failureLogFields: revisionFailureLogFields(error),
      });
      return;
    }
    await this.state.transactWithQueue(async (unit, queue) => {
      // Namespace first, as every transaction that may also lock it (the work insert's
      // foreign key) must.
      await unit.namespaces.lockNamespace(revision.namespaceId, { includeDeleted: true });
      requireClaimRenewal(await queue.heartbeat(claim));
      const pending = await this.pendingCredentialWithdrawals(unit, revision);
      await this.requeueCredentialWithdrawals(unit, pending);
      await queue.complete(claim, { code: "CREDENTIAL_WITHDRAWN" });
      if (pending.length > 0 && this.revisionMaintenanceInterval(revision) !== undefined) {
        await this.enqueueMaintenance(queue, claim, revision);
      }
    }, this.queueOptions);
    this.passOutcome = "success";
    this.emit({
      event: "worker.completed",
      ...agentWorkLogFields(claim),
      revisionId: claim.revisionId,
      result: "success",
      outcome: "success",
      code: "CREDENTIAL_WITHDRAWN",
    });
  }

  /**
   * A withdrawal that found no Sandbox records the source revoked, yet a CreateSandbox that
   * OpenShell accepted before its worker lost the claim can still land afterwards, with the
   * source attached. Before each preparation, and each pass of a model-withdrawn revision,
   * the gateway detaches every revoked source again if the Sandbox still lists it. Revoked
   * rows stay revoked; the next pass checks again until the Sandbox no longer lists it. A
   * recheck needs no requester reauthorization: the revocation is already recorded.
   */
  private async recheckRevokedCredentialSources(
    claim: ClaimedWork,
    revision: Readonly<AgentRevision>,
  ): Promise<void> {
    const withdraw = this.compute.withdrawCredentialSource?.bind(this.compute);
    const sourceIds = revisionCredentialSourceIds(revision);
    if (withdraw === undefined || sourceIds.length === 0) {
      return;
    }
    this.untouchedCandidate = undefined;
    const sources = await this.state.read(async (view) => {
      const revokedIds = new Set(
        (await view.credentialSources.listCredentialWithdrawals(revision.namespaceId, revision.id))
          .filter(({ state }) => state === "revoked")
          .map(({ credentialSourceId }) => credentialSourceId),
      );
      const revoked: Readonly<CredentialSource>[] = [];
      // Admission order, as withdrawal uses.
      for (const sourceId of sourceIds) {
        if (!revokedIds.has(sourceId)) {
          continue;
        }
        // A deleted source took its gateway provider, and its withdrawals, with it.
        const source = await view.credentialSources.findCredentialSource(
          revision.namespaceId,
          sourceId,
        );
        if (source !== undefined) {
          revoked.push(source);
        }
      }
      return revoked;
    });
    for (const source of sources) {
      this.assertCredentialWithdrawalOwner(revision, source);
      await this.withClaimHeartbeat(claim, (signal) => withdraw(revision, source, signal));
    }
  }

  private assertCredentialWithdrawalOwner(revision: AgentRevision, source: CredentialSource): void {
    const snapshot = revisionCredentialSourceSnapshot(revision, source.id);
    const ownerId = this.provisioningController?.currentTokenServiceInstanceId();
    if (
      ownerId === undefined ||
      source.tokenServiceInstanceId !== ownerId ||
      !credentialSourceMatchesSnapshot(source, snapshot)
    ) {
      throw new CredentialWithdrawalRefusedError(
        "CREDENTIAL_WITHDRAWAL_OWNERSHIP_CONFLICT",
        "The source and selected owner must match the revision's credential source admission.",
      );
    }
  }

  /**
   * Withdrawal work retries a bounded number of times. Maintenance of a revision that keeps
   * running re-queues any pending non-model withdrawal, its own or that of a revision that may
   * still run with a source, so a gateway outage cannot leave a token usable after the gateway
   * recovers. Without Compute maintenance, scheduleCredentialWithdrawalRecovery queues a bounded
   * chain of later attempts instead. Ordinary maintenance then continues.
   */
  private async recoverPendingCredentialWithdrawals(
    claim: ClaimedWork,
    revision: Readonly<AgentRevision>,
  ): Promise<void> {
    const sourceIds = new Set([
      ...(revision.credentialSources ?? []).map(({ sourceId }) => sourceId),
      ...revisionStartupSourceIds(revision),
    ]);
    const pending = await this.state.read((view) =>
      this.pendingCredentialWithdrawals(view, revision, sourceIds),
    );
    if (pending.every(credentialWithdrawalAwaitsReplay)) {
      return;
    }
    await this.state.transactWithQueue(async (unit, queue) => {
      await unit.namespaces.lockNamespace(revision.namespaceId, { includeDeleted: true });
      requireClaimRenewal(await queue.heartbeat(claim));
      await this.requeueCredentialWithdrawals(
        unit,
        await this.pendingCredentialWithdrawals(unit, revision, sourceIds),
      );
    }, this.queueOptions);
  }

  /**
   * The pending credential withdrawals that maintenance of the active `revision` recovers, one
   * per revision, preferring one that does not await a replay: its own (only of `sourceIds`,
   * when given), then those of the revisions that may still run with a withdrawn source
   * (credentialWithdrawalCompanionRevisions). No other pass would ever queue those: a successor
   * has no maintenance before it activates, and a predecessor's ends once it is superseded. In
   * practice they are admitted successors: an active revision gets a maintenance chain only once
   * its deployment activated it, which retires its predecessors, so an unretired predecessor's
   * withdrawal is retried by a replay.
   */
  private async pendingCredentialWithdrawals(
    view: PlatformReadView,
    revision: Readonly<AgentRevision>,
    sourceIds?: ReadonlySet<string>,
  ): Promise<readonly Readonly<CredentialWithdrawal>[]> {
    const withdrawals = await view.credentialSources.listCredentialWithdrawals(
      revision.namespaceId,
      revision.id,
    );
    // A withdrawal records a row on the then-active revision with every other revision's, and
    // a successor that activates has its own, so without one there is nothing to recover. This
    // keeps the revision walk off the maintenance passes of Agents that never withdrew a source.
    if (withdrawals.length === 0) {
      return [];
    }
    const own = firstPendingCredentialWithdrawal(
      withdrawals.filter(
        ({ credentialSourceId }) => sourceIds === undefined || sourceIds.has(credentialSourceId),
      ),
    );
    const pending = own === undefined ? [] : [own];
    const companions = await credentialWithdrawalCompanionRevisions(
      view,
      await view.revisions.listRevisions(revision.namespaceId, revision.agentId),
      revision,
      new Date(),
    );
    for (const companion of companions) {
      // Rows exist only for sources the revision holds, so none needs filtering here.
      const found = firstPendingCredentialWithdrawal(
        await view.credentialSources.listCredentialWithdrawals(companion.namespaceId, companion.id),
      );
      if (found !== undefined) {
        pending.push(found);
      }
    }
    return pending;
  }

  /**
   * Queues withdrawal work for each revision's pending withdrawal that has no attempt queued
   * or running, so one outage costs one bounded series of attempts per maintenance pass. The
   * work re-checks each withdrawal's own requester, as for a replay. A withdrawal that awaits a
   * replay is skipped, so a denied requester's withdrawal is not retried on every pass. Its
   * revision's work, re-queued for another of its withdrawals, still rechecks and audits it.
   */
  private async requeueCredentialWithdrawals(
    unit: PlatformUnitOfWork,
    pending: readonly Readonly<CredentialWithdrawal>[],
  ): Promise<void> {
    for (const withdrawal of pending) {
      if (!(await credentialWithdrawalNeedsAttempt(unit, withdrawal))) {
        continue;
      }
      await unit.operations.append({
        kind: "agent_revision",
        action: "reconcile",
        target: CREDENTIAL_WITHDRAWAL_TARGET,
        namespaceId: withdrawal.namespaceId,
        resourceId: withdrawal.revisionId,
        actorId: withdrawal.requestedBy,
        operationId: randomUUID(),
      });
    }
  }

  /**
   * Activation gets one extra attempt for a candidate withdrawal that would
   * otherwise wait for a replay. A still-pending attempt retains the work.
   */
  private async queueActivatedRevisionWithdrawal(
    unit: PlatformUnitOfWork,
    revision: Readonly<AgentRevision>,
  ): Promise<void> {
    const refused = (
      await unit.credentialSources.listCredentialWithdrawals(revision.namespaceId, revision.id)
    ).find(
      ({ state, lastReason }) =>
        state === "pending" && lastReason === CREDENTIAL_WITHDRAWAL_REQUIRES_RUNTIME_RETIREMENT,
    );
    if (
      refused === undefined ||
      (await unit.operations.hasOutstandingCredentialWithdrawalWork(
        revision.namespaceId,
        revision.id,
      ))
    ) {
      return;
    }
    await unit.operations.append({
      kind: "agent_revision",
      action: "reconcile",
      target: CREDENTIAL_WITHDRAWAL_TARGET,
      namespaceId: revision.namespaceId,
      resourceId: revision.id,
      actorId: refused.requestedBy,
      operationId: "activation",
    });
  }

  private deployTimingFields(claim: ClaimedWork): Readonly<Record<string, number>> {
    return this.deployTimings.completionFields(
      claim.idempotencyKey,
      this.passOutcome === "success" || this.passOutcome === "permanent",
      () => this.workAgeMs(claim),
    );
  }

  private async processRevision(claim: ClaimedWork): Promise<void> {
    // Maintenance, cleanup and stop work are not deployments.
    if (claim.idempotencyKey === `agent_revision:${claim.revisionId}:reconcile`) {
      this.deployTimings.beginPass(claim.idempotencyKey);
    }
    let result: RevisionDispatchResult;
    let failureLogFields: Readonly<Record<string, string | number>> | undefined;
    let refusalWaitRead = false;
    let claimAgent: Readonly<Agent> | undefined;
    let supervisedRevision: Readonly<AgentRevision> | undefined;
    let maintainedRevision: Readonly<AgentRevision> | undefined;
    try {
      if (
        claim.agentId === undefined ||
        claim.revisionId === undefined ||
        claim.namespaceTarget !== undefined ||
        claim.agentTarget !== undefined
      ) {
        await this.finalizeRevision(claim, { outcome: "permanent", code: "INVALID_TARGET" });
        return;
      }
      const resources = await this.state.read(async (view) => {
        const namespace = await view.namespaces.findNamespace(claim.namespaceId);
        const agent = await view.agents.findAgent(claim.namespaceId, claim.agentId!);
        let revision: Readonly<AgentRevision> | undefined;
        try {
          revision = await view.revisions.findRevision(
            claim.namespaceId,
            claim.agentId!,
            claim.revisionId!,
          );
        } catch (error) {
          if (error instanceof RetiredRevisionError) {
            return "retired" as const;
          }
          throw error;
        }
        const previous =
          agent?.activeRevisionId === undefined
            ? undefined
            : await view.revisions.findRevision(
                claim.namespaceId,
                claim.agentId!,
                agent.activeRevisionId,
              );
        const platform =
          revision &&
          (revision.platform?.length ||
            (isCandidateDeployment(claim) &&
              agent?.activeRevisionId === revision.id &&
              revision.revision > 1))
            ? await view.agents.platformState(revision.namespaceId, revision.agentId)
            : undefined;
        return { namespace, agent, revision, previous, platform };
      });
      if (resources === "retired") {
        // Retired snapshots have no runnable configuration or runtime to clean up.
        await this.finalize(claim, undefined, {
          outcome: "permanent",
          code: "EXECUTION_ADMISSION_UNAVAILABLE",
        });
        return;
      }
      const { namespace, agent, revision, previous, platform } = resources;
      claimAgent = agent;
      if (namespace === undefined || agent === undefined || revision === undefined) {
        await this.finalizeRevision(claim, {
          outcome: "permanent",
          code: "INVALID_REVISION_OWNER",
        });
        return;
      }
      await this.readRefusalWait(claim, agent, revision.id);
      refusalWaitRead = true;
      const detaching =
        !revision.platform?.length &&
        (Boolean(previous?.platform?.length) || platform?.publishedDetach === revision.id);
      const platformChange = Boolean(revision.platform?.length) || detaching;
      // Only explicit admission decisions before runtime handoff may certify an untouched candidate.
      const refuseAdmission = async (result: RevisionDispatchResult) => {
        const untouched =
          this.untouchedCandidate === claim &&
          (platformChange ||
            isScopedDeployment(claim, revision) ||
            this.compute.requiresStoppedPredecessors?.(revision) !== true);
        if (
          result.outcome === "permanent" &&
          (untouched || (platformChange && (await this.beforePlatformStop(claim, agent, revision))))
        ) {
          await this.finalizeRevision(claim, { ...result, candidateNotStarted: true });
        } else {
          await this.finalizeRevision(claim, result);
        }
      };
      if (namespace.status !== "ready") {
        await refuseAdmission({
          outcome: "permanent",
          code: "NAMESPACE_NOT_READY",
        });
        return;
      }
      if (
        revision.namespaceId !== namespace.id ||
        revision.agentId !== agent.id ||
        revision.servicePrincipalId !== agent.servicePrincipalId
      ) {
        await refuseAdmission({
          outcome: "permanent",
          code: "INVALID_ADMITTED_REVISION",
        });
        return;
      }
      const approvedHarness = resolveApprovedHarness(revision.harness.id, revision.harness.mode);
      if (approvedHarness === undefined || revision.harness.version !== approvedHarness.version) {
        await refuseAdmission({
          outcome: "permanent",
          code: "HARNESS_DESCRIPTOR_MISMATCH",
        });
        return;
      }
      if (
        revision.compute.id !== this.compute.id ||
        revision.compute.implementation !== this.compute.implementation
      ) {
        await refuseAdmission({
          outcome: "permanent",
          code: "COMPUTE_DRIVER_MISMATCH",
        });
        return;
      }
      const maintenance = claim.idempotencyKey.startsWith(
        `agent_revision:${revision.id}:maintenance:`,
      );
      const repositoryWithdrawal =
        revision.repositoryCredentials !== undefined &&
        agent.activeRevisionId === revision.id &&
        agent.desiredRuntimeState === "running"
          ? await this.queue.repositoryExpiryState({
              namespaceId: revision.namespaceId,
              agentId: revision.agentId,
              revisionId: revision.id,
            })
          : undefined;
      if (maintenance) {
        const original = await this.queue.findWork(`agent_revision:${revision.id}:reconcile`);
        if (
          original === undefined ||
          (revision.platform?.length &&
            (!matchesRevisionDeployment(original, revision) || original.actorId !== claim.actorId))
        ) {
          await this.finalizeRevision(claim, { outcome: "retry", code: "DEPENDENCY_UNAVAILABLE" });
          return;
        }
        if (
          revision.platform?.length &&
          (original.state === "queued" || original.state === "claimed")
        ) {
          // Publishing the active pointer can precede activation. Only the original
          // deployment may finish those effects, with its deploy permission intact.
          await this.finalizeRevision(claim, { outcome: "retry", code: "DEPENDENCY_UNAVAILABLE" });
          return;
        }
        if (
          (original.state === "failed_permanent" &&
            // An existing Agent's version kept running without Git (continueRevisionWithoutGit)
            // is maintained: that failure queued this chain while the version was active.
            !REVISION_KEPT_WITHOUT_GIT_CODES.has(original.reasonCode ?? "") &&
            repositoryWithdrawal !== "removal" &&
            repositoryWithdrawal !== "retiring") ||
          original.reasonCode === "REVISION_SUPERSEDED"
        ) {
          // Maintenance must never prepare or reactivate a terminally failed deployment.
          await this.finalizeRevision(claim, { outcome: "permanent", code: "REVISION_SUPERSEDED" });
          return;
        }
      }
      if (agent.activeRevisionId !== undefined && previous === undefined) {
        await refuseAdmission({
          outcome: "permanent",
          code: "INVALID_ACTIVE_REVISION",
        });
        return;
      }
      const withdrawnExecutionWork =
        repositoryWithdrawal !== undefined &&
        (maintenance ||
          (isCandidateDeployment(claim) &&
            (repositoryWithdrawal === "removal" || repositoryWithdrawal === "retiring")));
      // A removal can commit after the original deployment published its active pointer.
      // Like maintenance, unfinished activation withdraws instead of readmitting Git; cleanup
      // cannot complete setup, publish activation success or retire its predecessors.
      if (!withdrawnExecutionWork) {
        // A maintenance tick queued before Stop or cutover has no deployment
        // to authorize. Keep the existing repository supervision path intact.
        if (
          maintenance &&
          revision.platform?.length &&
          !revision.repositoryCredentials &&
          (agent.activeRevisionId !== revision.id || agent.desiredRuntimeState === "stopped")
        ) {
          await this.completeStoppedRevisionWork(
            claim,
            revision,
            "REVISION_MAINTENANCE_SUPERSEDED",
          );
          return;
        }
        if (platform?.withdrawn.includes(revision.id)) {
          await this.finalizeRevision(claim, { outcome: "permanent", code: "PLATFORM_WITHDRAWN" });
          return;
        }
        const denied = platformChange
          ? await this.checkPlatformAuthorization(claim, agent, revision)
          : await this.authorizeRevision(claim, agent, revision, "reconcile");
        if (denied !== undefined) {
          if (
            (revision.platform?.length || platform?.publishedDetach === revision.id) &&
            (!maintenance ||
              (agent.activeRevisionId === revision.id &&
                agent.desiredRuntimeState === "running")) &&
            denied.outcome === "permanent"
          ) {
            await this.withdrawPlatform(claim, revision);
          }
          await refuseAdmission(denied);
          return;
        }
        const backend = await this.resolveRevisionBackend(revision);
        if (backend !== undefined) {
          await refuseAdmission(backend);
          return;
        }
      }
      // Reconciliation authorization and the backend are decided again above on every pass. Once a stored
      // refusal of theirs no longer stands (for example `deploy` granted again), the deployment
      // continues, as it did before the wait was stored. Past the convergence deadline it cannot
      // converge any more: preparing the candidate again only restarted it, and the deadline then
      // ended the work with it running beside a stopped predecessor (finding 1042). The wait
      // instead stops it and publishes the deadline.
      if (this.refusalWait !== undefined && REDECIDED_REFUSAL_CODES.has(this.refusalWait.refusal)) {
        this.refusalWait =
          this.workAgeMs(claim) >= this.convergenceTimeoutMs
            ? { ...this.refusalWait, refusal: "CONVERGENCE_DEADLINE_EXCEEDED" }
            : undefined;
      }
      if (agent.desiredRuntimeState === "stopped") {
        await this.stopRevisionForStoppedAgent(claim, namespace, agent, revision, maintenance);
        return;
      }
      const active = agent.activeRevisionId === revision.id;
      const supersession = await this.runtimeSuccessor(revision, active);
      if (
        supersession.kind === "eligible" ||
        (supersession.kind === "legacy-held" &&
          this.compute.requiresStoppedPredecessors?.(revision) === true)
      ) {
        await this.completeSupersededRevision(claim, revision, active, supersession.revision);
        return;
      }
      if (this.refusalWait !== undefined) {
        // The refusal is already decided and recorded: retry its stop before anything that could
        // restart the candidate or fail first. Re-running the pass re-stopped predecessors and
        // re-prepared the candidate when Compute had refused it, so on Kubernetes its fresh Pods
        // kept a yielding stop from ever finishing (finding 1034), and an error before the refusal
        // ended the work with the candidate running (finding 1033).
        if (previous !== undefined && previous.revision >= revision.revision) {
          // A newer revision activated beside this shared candidate; it retires the candidate. (An
          // error before this point retries the stop and publishes the refusal instead.)
          await this.finalizeRevision(claim, {
            outcome: "success",
            code: "REVISION_SUPERSEDED",
            supersededBy: previous,
          });
          return;
        }
        await this.finalizeRevision(claim, this.storedRefusalResult(this.refusalWait.refusal));
        return;
      }
      if (withdrawnExecutionWork) {
        // Cleanup owns continued supervision only after successor and refusal retirement.
        await this.processRepositoryCleanup(claim, revision);
        return;
      }
      const activeMaintenance = active && maintenance;
      if (activeMaintenance) {
        maintainedRevision = revision;
        // Before the repository authority check, which a pending withdrawal also refuses.
        await this.assertRetainedCredentialDeploymentUnexpiredBehindWithdrawal(claim, revision);
      }
      if (revision.repositoryCredentials !== undefined) {
        await this.assertCurrentRepositoryAuthority(claim, revision);
      }
      if (activeMaintenance && revision.harnessAuth.method === "credential_source") {
        if (await this.requiredModelCredentialWithdrawn(revision)) {
          await this.completeWithdrawnRevisionMaintenance(claim, revision);
          return;
        }
      }
      if (activeMaintenance) {
        await this.recoverPendingCredentialWithdrawals(claim, revision);
      }
      // Stop and withdrawal above stay available even if launch is refused.
      // A revision with no pinned Sandbox still runs on Compute after a Sandbox is installed.
      const sandbox = revision.sandboxDriverId === this.sandbox?.id ? this.sandbox : undefined;
      const placement = startupModelSourceAuth(revision.harness, revision.harnessAuth)?.startup;
      const exposure = developmentCredentialRefusal(this.startupOptions, {
        mode: revision.harness.mode,
        sandbox,
        harnessAuth: revision.harnessAuth,
        development: revision.development,
        repositorySession:
          revision.repositoryCredentials !== undefined &&
          revision.repositoryCredentials.authorization !== "credential_source",
      });
      let refusal: string | undefined;
      if (exposure) {
        refusal = "DEVELOPMENT_MODE_REQUIRED";
      } else if (!supportsFrozenNetworkLimits(sandbox, revision)) {
        refusal = "SANDBOX_POLICY_VALIDATION_FAILED";
      } else if (
        placement &&
        (revision.sandboxDriverId !== sandbox?.id ||
          dedicatedModelDelivery(sandbox) !== placement.delivery)
      ) {
        // Refuse a changed recipient before replacing the serving revision.
        refusal = "EXECUTION_ADMISSION_UNAVAILABLE";
      }
      const secretContext = refusal
        ? { result: { outcome: "permanent", code: refusal } as const }
        : await this.resolveRevisionSecretContext(revision, "reconcile");
      if ("result" in secretContext) {
        if (active) {
          await this.finalizeActiveRevision(claim, revision, secretContext.result.code);
        } else if (
          secretContext.result.code === "CREDENTIAL_WITHDRAWAL_PENDING" &&
          this.requiresRuntimeRetirementForWithdrawal(revision)
        ) {
          // A Proxy that drops staged bindings only with the runtime cannot detach a pending
          // withdrawal in place; fail and stop this unpublished candidate instead of waiting
          // for the convergence deadline.
          await this.finalizeRevision(claim, {
            outcome: "permanent",
            code: "CREDENTIAL_WITHDRAWN",
          });
        } else {
          await refuseAdmission(secretContext.result);
        }
        return;
      }
      const context = this.withStartupCredentials(
        claim,
        revision,
        this.withGatewayStartupCredentials(claim, revision, {
          ...secretContext.context,
          // Detaching the last registration still replaces a protected Gateway.
          ...(detaching && {
            authorizePlatform: async () => {
              await this.authorizePlatform(claim, revision);
            },
          }),
        }),
      );
      if (activeMaintenance && revision.repositoryCredentials?.standingApprovalId) {
        // Verify Git before any preparation or binding can repair the running execution.
        supervisedRevision = revision;
        await this.repositoryCredentials.authorize(claim, revision);
      }
      // A pending replacement or an unconfirmed runtime can fence repair.
      // The predecessor's own authority, expiry and withdrawal checks run first.
      if (
        supersession.kind === "blocked" &&
        (previous === undefined || previous.revision <= revision.revision)
      ) {
        const code = "SUCCESSOR_EXECUTION_ADMISSION_UNAVAILABLE";
        if (activeMaintenance) {
          await this.finalizeActiveRevision(claim, revision, code);
        } else {
          await this.finalizeRevision(claim, { outcome: "pending", code });
        }
        return;
      }
      // An incompatible active revision still needs withdrawal and standing execution supervision.
      // Verify its plugin owner before Compute can bind, prepare or activate anything.
      if (!this.revisionPluginDriverAvailable(revision)) {
        if (active) {
          await this.finalizeActiveRevision(claim, revision, "PLUGIN_DRIVER_MISMATCH");
        } else {
          await refuseAdmission({
            outcome: "permanent",
            code: "PLUGIN_DRIVER_MISMATCH",
          });
        }
        return;
      }
      if (this.compute.bindAgent !== undefined) {
        try {
          await this.withRevisionDispatch(claim, revision, async () => {
            await this.compute.bindAgent!({ namespace, agent });
          });
        } catch (error) {
          if (
            error instanceof ScopedDeploymentRefusal ||
            error instanceof CredentialDeploymentAuthorizationError ||
            error instanceof WorkClaimLostError ||
            agent.activeRevisionId !== revision.id
          ) {
            throw error;
          }
          await this.finalizeActiveRevision(claim, revision, "COMPUTE_BINDING_INCOMPLETE");
          return;
        }
      }
      if (active) {
        await this.repairActiveRevision(claim, revision, context, maintenance);
        return;
      }
      if (previous !== undefined && previous.revision >= revision.revision) {
        await this.finalizeRevision(claim, {
          outcome: "success",
          code: "REVISION_SUPERSEDED",
          supersededBy: previous,
        });
        return;
      }
      if (supersession.kind === "legacy-held") {
        await this.finalizeRevision(claim, {
          outcome: "success",
          code: "REVISION_SUPERSEDED",
          supersededBy: supersession.revision,
        });
        return;
      }
      if (!(await this.renewClaim(claim))) {
        throw new WorkClaimLostError();
      }
      result = await this.observeRevision(
        claim,
        revision,
        previous,
        agent.activeRevisionId,
        context,
      );
    } catch (error) {
      if (error instanceof WorkClaimLostError) {
        throw error;
      }
      if (error instanceof PlatformAuthorityPending) {
        // Uncertainty cannot revoke a serving revision or authorize a new one.
        // Retain the durable claim without exhausting its retry budget.
        await this.queue.defer(claim, { code: "PLATFORM_AUTHORITY_PENDING" }, { delayMs: 5000 });
        this.passOutcome = "pending";
        return;
      }
      if (error instanceof RepositorySessionWithdrawnError) {
        // Removal won the admission race. The next pass observes its durable cleanup
        // work without exhausting retries or retiring the independently authorized runtime.
        const code = "REPOSITORY_CLEANUP_PENDING";
        await this.queue.defer(claim, { code }, { delayMs: this.repositoryCleanupRetryMs });
        this.passOutcome = "pending";
        this.emit({
          event: "worker.completed",
          ...agentWorkLogFields(claim),
          revisionId: claim.revisionId,
          outcome: "pending",
          code,
        });
        return;
      }
      if (
        supervisedRevision !== undefined &&
        error instanceof RepositoryCredentialAuthorityError &&
        error.code === "REPOSITORY_EXECUTION_UNVERIFIED"
      ) {
        await this.superviseUnverifiedRepositoryExecution(claim, supervisedRevision);
        return;
      }
      if (
        error instanceof RepositoryCredentialAuthorityError &&
        (await this.completeStandingRepositoryWithdrawal(claim, error.code))
      ) {
        return;
      }
      if (!refusalWaitRead && !(error instanceof RefusedCandidateStopError)) {
        await this.rereadRefusalWait(claim, claimAgent, error);
      }
      if (error instanceof RefusedCandidateStopError) {
        ({ result, logFields: failureLogFields } = error.pending());
      } else {
        const dependencyFailure = revisionDependencyFailure(error);
        if (error instanceof CredentialDeploymentAuthorizationError) {
          result = error.denial;
        } else if (error instanceof RepositoryCredentialAuthorityError) {
          result = repositoryFailure(error);
        } else if (error instanceof ComputePreparationFailedError) {
          result = {
            outcome: "permanent",
            code: error.code,
            retirement: "preparation",
            ...(error.evidence === undefined ? {} : { data: { preparation: error.evidence } }),
          };
        } else if (error instanceof SandboxGatewayUnauthorizedError) {
          // A missing Workspace role fails the deployment at once; an identity the gateway
          // could not authenticate retries within the attempt budget first (finding 1694).
          result = { outcome: error.transient ? "retry" : "permanent", code: error.code };
        } else if (
          // Finding 2199: a revision admitted before deploy refused an unqualified Git sender
          // can never enroll, so it fails now instead of at the convergence deadline.
          error instanceof RepositoryGitSenderUnqualifiedError ||
          // Finding 2204: a Git plan with no delivery profile can never start either.
          error instanceof RepositoryGitProfileUnsupportedError ||
          error instanceof SandboxRevisionUnsupportedError ||
          error instanceof CredentialSourceRevisionError ||
          error instanceof ActivationFailedError ||
          // Finding 1770: Kubernetes refused a private Secret write with 403. An operator must
          // change a grant, admission policy or quota first, so no retry can succeed.
          error instanceof KubernetesSecretWriteForbiddenError ||
          // Issue 8494: Compute refused this revision's immutable snapshot, which no retry
          // changes. Fail now with its code instead of spending the attempt budget.
          error instanceof RevisionSnapshotConflict ||
          // Issue 8792: Compute refused this revision's immutable Gateway tool, skill, or agents
          // setting, which no retry changes. Fail now instead of retrying as unavailable.
          error instanceof RevisionGatewayConfigurationError
        ) {
          result = { outcome: "permanent", code: error.code };
        } else if (error instanceof CredentialDeploymentFailedError) {
          result = this.failedCredentialResult(claim, error, maintainedRevision);
        } else if (error instanceof ComputeStopYieldedError) {
          // A predecessor's or a stopped Agent's revision stop yielded to other Work; the next
          // pass repeats it.
          result = { outcome: "pending", code: stopYieldedCode(error)! };
        } else if (error instanceof ActivationPendingError) {
          result = activationPendingResult(error);
        } else if (dependencyFailure !== undefined) {
          // A dependency that recovers by itself must not spend the attempt budget:
          // five quick retries end long before a Gateway route, an API server
          // that is converging under load, or a restarting Sandbox gateway comes back (D28).
          result = { outcome: "pending", code: dependencyFailure.code, dependencyFailure };
        } else {
          result = { outcome: "retry", code: "DEPENDENCY_UNAVAILABLE" };
        }
        failureLogFields = revisionFailureLogFields(dependencyFailure ?? error);
      }
    }
    try {
      await this.finalizeRevision(claim, result, failureLogFields);
    } catch (error) {
      // A refusal caught above (for example lost repository authority) stops its candidate here.
      if (!(error instanceof RefusedCandidateStopError)) {
        throw error;
      }
      const pending = error.pending();
      const permissionDenials =
        result.code === "RUNTIME_CODEX_PERMISSION_POLICY_INCOMPATIBLE"
          ? failureLogFields?.failure
          : undefined;
      await this.finalizeRevision(
        claim,
        {
          ...pending.result,
          ...(result.authorization === undefined ? {} : { authorization: result.authorization }),
          ...(result.decision === undefined ? {} : { decision: result.decision }),
        },
        {
          ...pending.logFields,
          ...(permissionDenials === undefined ? {} : { failure: permissionDenials }),
        },
      );
    }
  }

  private async stopRevisionForStoppedAgent(
    claim: ClaimedWork,
    namespace: Readonly<Namespace>,
    agent: Readonly<Agent>,
    revision: Readonly<AgentRevision>,
    maintenance: boolean,
  ): Promise<void> {
    if (maintenance) {
      if (await this.yieldRemovedRevisionMaintenance(claim, revision)) {
        return;
      }
      if (revision.repositoryCredentials !== undefined) {
        await this.closeRevisionCredentials(claim, revision);
        if (this.compute.bindAgent !== undefined) {
          await this.withClaimHeartbeat(claim, async () => {
            await this.compute.bindAgent!({ namespace, agent });
          });
        }
        // Removal can commit while closing credentials or binding Compute.
        if (await this.yieldRemovedRevisionMaintenance(claim, revision)) {
          return;
        }
        await this.stopYieldingDrain(claim, revision);
      }
      await this.completeStoppedRevisionWork(claim, revision, "REVISION_MAINTENANCE_SUPERSEDED");
      return;
    }
    if (this.compute.bindAgent !== undefined) {
      await this.withClaimHeartbeat(claim, async () => {
        await this.compute.bindAgent!({ namespace, agent });
      });
    }
    await this.closeRevisionCredentials(claim, revision);
    await this.stopYieldingDrain(claim, revision);
    // An unset pointer can mean Stop cleared a published candidate's pointer.
    // This claim still owns retiring its predecessors.
    if (agent.activeRevisionId === revision.id || agent.activeRevisionId === undefined) {
      await this.retireEarlierRevisions(claim, revision);
    } else {
      // Finish any yielded predecessor stop whose Gateway this claim already removed.
      try {
        await this.finishYieldedPredecessorStops(
          claim,
          this.refusalWait === undefined ? "yield" : "wait",
          "throw",
        );
      } catch (error) {
        throw error instanceof PredecessorStopYieldedError
          ? new ComputeStopYieldedError(error.message)
          : error;
      }
    }
    await this.completeStoppedRevisionWork(claim, revision, "REVISION_STOPPED");
  }

  private async completeSupersededRevision(
    claim: ClaimedWork,
    revision: Readonly<AgentRevision>,
    active: boolean,
    successor: Readonly<AgentRevision>,
  ): Promise<void> {
    // Finish any recorded refusal stop before superseding. Newer attempt evidence can
    // follow a refusal without settling it, and a recent stop can already have settled it.
    const waited =
      claim.idempotencyKey === `agent_revision:${revision.id}:reconcile` &&
      !this.stoppedRecently(revision.id)
        ? await this.queue.findWorkAttempt(claim.idempotencyKey, "REFUSED_CANDIDATE_STOP_PENDING")
        : undefined;
    if (waited !== undefined) {
      await this.stopRefusedCandidate(claim, waited.refusal ?? "UNKNOWN_FAILURE");
    }
    // Finish a yielded predecessor stop so an interrupted handoff cannot strand its Harness.
    // Keep yielding unless a stored refusal owns the wait.
    const predecessorStop = await this.finishYieldedPredecessorStops(
      claim,
      this.refusalWait === undefined ? "yield" : "wait",
    );
    const exclusiveCandidate =
      !active && this.compute.requiresStoppedPredecessors?.(revision) === true;
    if (exclusiveCandidate && !this.stoppedRecently(revision.id)) {
      // Stop an unpublished exclusive candidate while this claim still owns its cleanup.
      // The successor might never pass admission. A yielded drain retries before superseding.
      await this.closeRevisionCredentials(claim, revision);
      try {
        await this.stopYieldingDrain(claim, revision);
      } catch (error) {
        throw error instanceof ComputeStopYieldedError
          ? new SupersededStopYieldedError(error)
          : error;
      }
      this.recordStopped(revision.id, this.leaseDurationMs);
    }
    await this.finalizeRevision(
      claim,
      {
        outcome: "success",
        code: "REVISION_SUPERSEDED",
        supersededBy: successor,
        // Only the original claim owns this candidate's terminal cleanup.
        ...(exclusiveCandidate && isCandidateDeployment(claim) && { candidateStopped: true }),
      },
      predecessorStop,
    );
  }

  private async renewRepositoryTokenLoan(
    claim: ClaimedWork,
    revision: Readonly<AgentRevision>,
  ): Promise<void> {
    const binding = revision.credentialDeployment?.bindings.find(
      (item) =>
        item.consumer.kind === "repository" &&
        revisionCredentialSourceSnapshot(revision, item.sourceRef.id)?.sourceType === "static",
    );
    if (!binding) {
      return;
    }
    await this.withClaimHeartbeat(claim, async (signal) => {
      const deployment = await this.authorizedCredentialDeployment(claim, revision, signal);
      if (!deployment.sources.has(binding.sourceRef.id)) {
        return;
      }
      const proxy = this.credentialDeploymentProxy;
      const owner = deployment.owner;
      const namespace = await this.compute.resolveSandboxNamespace?.(deployment.namespace);
      if (
        !(proxy instanceof OpenShellCredentialProxyDriver) ||
        !(owner instanceof OCCTokenServiceDriver) ||
        namespace?.id !== revision.namespaceId
      ) {
        throw new DependencyUnavailableError(
          "The repository token Sandbox placement is unavailable.",
        );
      }
      const sourceIds = new Set(deployment.sources.keys());
      const dispatch = <T>(send: () => Promise<T>) =>
        this.withStagedHandoffFence(claim, revision, true, sourceIds, () => send(), signal);
      await proxy.renewRepositoryToken(
        { namespace, revision, signal, dispatchStagedWrite: dispatch },
        binding,
        deployment.bindings,
        async () => {
          const checkedAt = await dispatch(async () => Date.now());
          return owner.resolveRepositoryToken(
            {
              sourceRef: binding.sourceRef,
              tokenServiceInstanceId: deployment.instanceId,
            },
            checkedAt,
            signal,
          );
        },
      );
    });
  }

  private async repairActiveRevision(
    claim: ClaimedWork,
    revision: Readonly<AgentRevision>,
    secretContext: ComputeRevisionContext,
    maintenance: boolean,
  ): Promise<void> {
    let resultData: Readonly<Record<string, unknown>> | undefined;
    let retiredPredecessors: readonly Readonly<AgentRevision>[];
    try {
      const compute = this.compute;
      if (maintenance) {
        await this.renewRepositoryTokenLoan(claim, revision);
      }
      // Publishing the active pointer precedes activation. Reobserve even when
      // periodic maintenance is disabled so recovery verifies current readiness.
      const existingHarnessOnly =
        maintenance &&
        this.sandbox?.maintenanceIntervalMs !== undefined &&
        this.sandbox.id === revision.sandboxDriverId;
      const {
        observation,
        context,
        preparedSourceIds: initialPreparedSourceIds,
      } = await this.prepareRevision(
        claim,
        revision,
        existingHarnessOnly ? { ...secretContext, existingHarnessOnly: true } : secretContext,
      );
      if (!validRevisionObservation(observation, revision, compute)) {
        await this.finalizeRevision(claim, {
          outcome: "permanent",
          code: "INVALID_DRIVER_OBSERVATION",
        });
        return;
      }
      resultData = pluginWarningsResultData(
        computePluginWarnings(observation.warnings, revision) ?? Object.freeze([]),
      );
      if (!observation.ready && !credentialActivationPrepared(observation, revision, compute)) {
        await this.finalizeActiveRevision(
          claim,
          revision,
          revisionPendingCode(observation),
          runtimeFailureFromObservation(observation),
        );
        return;
      }
      if (this.shouldActivatePublishedRevision(compute)) {
        let preparedSourceIds = initialPreparedSourceIds;
        if (revision.repositoryCredentials !== undefined) {
          const ids = await this.assertCurrentRepositoryAuthority(claim, revision);
          if (ids !== undefined) {
            preparedSourceIds = mergeSourceIds(preparedSourceIds, ids);
          }
        }
        await this.withClaimHeartbeat(claim, async (signal) => {
          if (revision.credentialDeployment !== undefined) {
            const authorized = await this.authorizedCredentialDeployment(claim, revision, signal);
            preparedSourceIds = mergeSourceIds(preparedSourceIds, authorized.sources.keys());
          }
          await this.stagedRevision(
            claim,
            "activateRevision",
            revision,
            signal,
            context,
            preparedSourceIds,
            true,
          );
        });
      }
      await this.assertRepositoryGitMaterial(claim, revision);
      retiredPredecessors = await this.retireEarlierRevisions(claim, revision);
    } catch (error) {
      // A yielded predecessor stop ends the pass pending below, like a candidate's.
      if (
        error instanceof WorkClaimLostError ||
        error instanceof PlatformAuthorityPending ||
        error instanceof RepositoryCredentialAuthorityError ||
        error instanceof CredentialDeploymentAuthorizationError ||
        error instanceof RepositorySessionWithdrawnError ||
        error instanceof ComputeStopYieldedError ||
        error instanceof ComputePreparationFailedError
      ) {
        throw error;
      }
      // As for a lost repository credential authority, this ends a maintenance
      // claim's chain too: the revision cannot activate without a new one.
      if (error instanceof CredentialDeploymentFailedError) {
        await this.finalizeRevision(
          claim,
          this.failedCredentialResult(claim, error, revision),
          revisionFailureLogFields(error),
        );
        return;
      }
      if (
        error instanceof ActivationFailedError ||
        error instanceof CredentialSourceRevisionError ||
        // Finding 2265: a 403 on a private Secret write fails the deployment at once here as
        // in preparation (finding 1770). A maintenance pass keeps the running revision's
        // chain instead, as for an outage: it recovers once an operator fixes the grant.
        (error instanceof KubernetesSecretWriteForbiddenError && !maintenance) ||
        // Issue 8494: so does a changed immutable snapshot. A maintenance pass keeps the
        // running revision's chain, whose Pods still mount the snapshot they started with.
        (error instanceof RevisionSnapshotConflict && !maintenance) ||
        // Issue 8792: so does a malformed stored Gateway tool, skill, or agents setting.
        // A maintenance pass keeps the running revision's chain.
        (error instanceof RevisionGatewayConfigurationError && !maintenance)
      ) {
        await this.finalizeRevision(
          claim,
          { outcome: "permanent", code: error.code },
          revisionFailureLogFields(error),
        );
        return;
      }
      if (error instanceof StandingRepositorySessionDisposingError) {
        // Ordinary turnover can close access before provider disposal finishes. Keep this
        // maintenance pending; the next claim must still verify disposal and every authority.
        const code = "REPOSITORY_SESSION_SUCCESSION_PENDING";
        await this.queue.defer(
          claim,
          { code },
          {
            delayMs: Math.min(5_000, this.revisionMaintenanceInterval(revision) ?? 5_000),
          },
        );
        this.passOutcome = "pending";
        this.emit({
          event: "worker.completed",
          ...agentWorkLogFields(claim),
          revisionId: revision.id,
          outcome: "pending",
          code,
        });
        return;
      }
      const pending = activationPendingResult(error);
      await this.finalizeActiveRevision(claim, revision, pending.code, undefined, {
        ...(pending.dependencyFailure === undefined
          ? {}
          : { dependencyFailure: pending.dependencyFailure }),
        failureLogFields: revisionFailureLogFields(error),
      });
      return;
    }
    await this.completeActivatedRevision(
      claim,
      {
        outcome: "success",
        code: "REVISION_ALREADY_ACTIVE",
        revision,
        ...(resultData === undefined ? {} : { resultData }),
      },
      retiredPredecessors,
    );
  }

  private async superviseUnverifiedRepositoryExecution(
    claim: ClaimedWork,
    revision: Readonly<AgentRevision>,
  ): Promise<void> {
    const isCurrent = (agent: Readonly<Agent> | undefined): boolean =>
      agent?.status === "active" &&
      agent.activeRevisionId === revision.id &&
      agent.desiredRuntimeState === "running" &&
      agent.servicePrincipalId === revision.servicePrincipalId;
    let harnessState: SandboxHarnessObservation["state"] = "unknown";
    try {
      if (this.compute.observeRevision) {
        const observed = await this.withClaimHeartbeat(claim, async (signal) => {
          const agent = await this.state.read((view) =>
            view.agents.findAgent(revision.namespaceId, revision.agentId),
          );
          if (!isCurrent(agent)) {
            return undefined;
          }
          return this.compute.observeRevision!(
            revision,
            AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
          );
        });
        // Driver observations are untrusted; publish only the allowlisted lifecycle state.
        const state = observed?.state;
        if (state && ["running", "starting", "lost", "unknown"].includes(state)) {
          harnessState = state;
        }
      }
    } catch (error) {
      if (error instanceof WorkClaimLostError) {
        throw error;
      }
      // An unavailable observer provides no assurance and must not end supervision.
    }
    const deferred = await this.state.transactWithQueue(async (unit, queue) => {
      const agent = await this.lockClaimAgent(unit, claim);
      requireClaimRenewal(await queue.heartbeat(claim));
      if (!isCurrent(agent)) {
        await queue.complete(claim, { code: "REVISION_MAINTENANCE_SUPERSEDED" });
        return false;
      }
      // Defer the durable claim without spending its failure budget or convergence window.
      // The next pass rechecks stop, replacement, withdrawal and all independent authority.
      await queue.defer(
        claim,
        { code: "REPOSITORY_EXECUTION_UNVERIFIED" },
        {
          delayMs: Math.min(5_000, this.maintenanceIntervalMs ?? 5_000),
        },
      );
      return true;
    }, this.queueOptions);
    const code = deferred ? "REPOSITORY_EXECUTION_UNVERIFIED" : "REVISION_MAINTENANCE_SUPERSEDED";
    this.passOutcome = deferred ? "pending" : "success";
    this.emit({
      event: "worker.completed",
      ...agentWorkLogFields(claim),
      revisionId: revision.id,
      outcome: this.passOutcome,
      code,
      ...(deferred ? { harnessState } : {}),
    });
  }

  /** Terminal repository authority loss does not revoke independent model authority.
   * Close Git admission durably; the existing cleanup owner verifies whether this
   * execution can remain running without it. Ordinary stop/replacement still owns Compute. */
  private async completeStandingRepositoryWithdrawal(
    claim: ClaimedWork,
    code: string,
  ): Promise<boolean> {
    if (
      !claim.agentId ||
      !claim.revisionId ||
      ![
        "REPOSITORY_STANDING_APPROVAL_REMOVED",
        "REPOSITORY_STANDING_POLICY_CHANGED",
        "REPOSITORY_EXECUTION_REDEPLOY_REQUIRED",
      ].includes(code)
    ) {
      return false;
    }
    const completed = await this.state.transactWithQueue(async (unit, queue) => {
      const agent = await this.lockClaimAgent(unit, claim);
      const namespace = await unit.namespaces.findNamespace(claim.namespaceId);
      requireClaimRenewal(await queue.heartbeat(claim));
      const revision = await unit.revisions.findRevision(
        claim.namespaceId,
        claim.agentId!,
        claim.revisionId!,
      );
      const owner = revision === undefined ? undefined : revisionOwner(revision);
      if (
        namespace?.status !== "ready" ||
        !revision?.repositoryCredentials?.standingApprovalId ||
        !ownsActiveRepositoryRevision(agent, revision) ||
        agent.desiredRuntimeState !== "running" ||
        owner === undefined ||
        (await queue.repositoryExpiryState(owner)) !== undefined
      ) {
        return false;
      }
      // A delayed error cannot remove an unrelated generation or a now-valid policy.
      // The Driver's terminal execution verdict cannot recover on this same revision;
      // the current claim and exact active owner were revalidated above.
      const snapshot = revision.repositoryCredentials;
      if (code === "REPOSITORY_STANDING_APPROVAL_REMOVED") {
        const approval = await unit.repositorySessions.findStandingApproval(
          revision.namespaceId,
          revision.agentId,
          snapshot.bindings[0]!.repositoryRef,
        );
        if (
          approval &&
          approval.id === snapshot.standingApprovalId &&
          approval.generation === snapshot.standingApprovalGeneration &&
          approval.scopeFingerprint === snapshot.standingApprovalScopeFingerprint
        ) {
          return false;
        }
      } else if (code === "REPOSITORY_STANDING_POLICY_CHANGED") {
        try {
          this.repositoryCredentials.validate(revision);
          return false;
        } catch (error) {
          if (!(error instanceof RepositoryCredentialAuthorityError) || error.code !== code) {
            throw error;
          }
        }
      }
      const attempts = await unit.repositorySessions.listRevisionAttempts(owner);
      for (const attempt of attempts) {
        if (attempt.phase === "opening" || attempt.phase === "open") {
          await unit.repositorySessions.advanceAttempt({
            admissionId: attempt.admissionId,
            expectedPhase: attempt.phase,
            phase: "closing",
            updatedAt: new Date().toISOString(),
          });
        }
      }
      // Both sides of the handoff commit together, even if the last session was already
      // disposed. The expiry owner withdraws native Git, checks the independent authority of
      // the retained runtime and continues its maintenance. It never reopens Git admission.
      if (!(await queue.enqueueRepositoryCleanup(claim, owner, "standing-withdrawal"))) {
        throw new Error("REPOSITORY_WITHDRAWAL_NOT_REGISTERED");
      }
      await queue.complete(claim, { code });
      return true;
    }, this.queueOptions);
    if (completed) {
      this.passOutcome = "success";
      this.emit({
        event: "worker.completed",
        ...agentWorkLogFields(claim),
        revisionId: claim.revisionId,
        result: "success",
        outcome: "success",
        code,
      });
    }
    return completed;
  }

  /**
   * When a Proxy drops withdrawn bindings only at runtime retirement, a pending withdrawal of one
   * of the revision's staged Sources refuses its maintenance until then. Meanwhile, read only
   * whether an OAuth token in the retained execution expired without a newer delivery: that fails
   * the maintenance work as an unblocked pass does. Nothing is delivered, pushed, refreshed,
   * released, or authorized. Worker stops waiting at 5 seconds, treats deadline expiry or errors
   * as unavailable, discards any late result, and preserves claim loss.
   */
  private async assertRetainedCredentialDeploymentUnexpiredBehindWithdrawal(
    claim: ClaimedWork,
    revision: Readonly<AgentRevision>,
  ): Promise<void> {
    if (
      !this.requiresRuntimeRetirementForWithdrawal(revision) ||
      this.compute.observeCredentialDeployment === undefined
    ) {
      return;
    }
    const policy = revision.credentialDeployment!;
    // The model Source is left out. Without Repository access it has its own withdrawal path
    // (requiredModelCredentialWithdrawn); with it, the authority check refuses first. Either way
    // chat is already blocked.
    const harnessSourceId = revisionHarnessSourceId(revision);
    const sourceIds = new Set(
      policy.bindings.map(({ sourceRef }) => sourceRef.id).filter((id) => id !== harnessSourceId),
    );
    if (sourceIds.size === 0) {
      return;
    }
    const withdrawals = await this.state.read((view) =>
      view.credentialSources.listCredentialWithdrawals(revision.namespaceId, revision.id),
    );
    if (
      !withdrawals.some(
        ({ state, credentialSourceId }) => state === "pending" && sourceIds.has(credentialSourceId),
      )
    ) {
      return;
    }
    const status = await this.withClaimHeartbeat(claim, async (claimSignal) => {
      const timeout = new AbortController();
      const deadline = performance.now() + OBSERVE_CREDENTIAL_DEPLOYMENT_TIMEOUT_MS;
      const timer = setTimeout(() => {
        timeout.abort(
          new DOMException("The credential deployment observation timed out.", "TimeoutError"),
        );
      }, OBSERVE_CREDENTIAL_DEPLOYMENT_TIMEOUT_MS);
      const observationSignal = AbortSignal.any([claimSignal, timeout.signal]);
      try {
        const result = await raceWithAbortSignal(observationSignal, () =>
          this.compute.observeCredentialDeployment!(revision, observationSignal),
        );
        // A read can settle after the deadline but before the timer callback runs.
        return performance.now() < deadline ? result : undefined;
      } finally {
        clearTimeout(timer);
      }
    }).catch((error: unknown) => {
      if (error instanceof WorkClaimLostError || error instanceof ComputeOwnershipFailure) {
        throw error;
      }
      // An unavailable status or deadline timeout keeps today's outcome for the pending withdrawal.
      return undefined;
    });
    if (status?.state === "failed") {
      throw new CredentialDeploymentFailedError(status.code);
    }
  }

  private async requiredModelCredentialWithdrawn(
    revision: Readonly<AgentRevision>,
  ): Promise<boolean> {
    if (revision.harnessAuth.method !== "credential_source") {
      return false;
    }
    const sourceId = revision.harnessAuth.sourceId;
    return this.state.read(
      async (view) =>
        (await view.credentialSources.findCredentialWithdrawal(
          revision.namespaceId,
          revision.id,
          sourceId,
        )) !== undefined,
    );
  }

  private async platformCandidate(view: PlatformReadView, agent: Agent, revision: AgentRevision) {
    return (
      Boolean(revision.platform?.length) ||
      (agent.activeRevisionId === revision.id &&
        revision.revision > 1 &&
        (await view.agents.platformState(agent.namespaceId, agent.id)).publishedDetach ===
          revision.id)
    );
  }

  private async beforePlatformStop(claim: ClaimedWork, agent: Agent, revision: AgentRevision) {
    if (
      !isCandidateDeployment(claim) ||
      !agent.activeRevisionId ||
      agent.activeRevisionId === revision.id ||
      !this.compute.requiresStoppedPredecessors?.(revision)
    ) {
      return false;
    }
    // Only the exact target may skip its own refusal stop. Repair separately
    // checks the entire range covered by a retargeted handoff.
    const replacement = await this.state.read((view) =>
      view.agents.findPredecessorReplacement(agent.namespaceId, agent.id),
    );
    return (
      replacement?.phase === "pre-stop" &&
      replacement.predecessorRevisionId === agent.activeRevisionId &&
      replacement.candidateRevisionId === revision.id
    );
  }

  private async servingPlatformRevision(
    claim: ClaimedWork,
    agent: Readonly<Agent>,
    revision: Readonly<AgentRevision>,
    view?: PlatformReadView,
  ): Promise<boolean> {
    if (
      !revision.platform?.length ||
      isCandidateDeployment(claim) ||
      claim.namespaceId !== revision.namespaceId ||
      claim.revisionId !== revision.id ||
      claim.agentId !== revision.agentId ||
      agent.activeRevisionId !== revision.id ||
      agent.id !== revision.agentId ||
      agent.namespaceId !== revision.namespaceId ||
      agent.servicePrincipalId !== revision.servicePrincipalId
    ) {
      return false;
    }
    // A published pointer alone is insufficient. In particular, staged activation
    // and crash recovery can still be executing the original deployment.
    const key = `agent_revision:${revision.id}:reconcile`;
    const original = view ? await view.operations.findWork(key) : await this.queue.findWork(key);
    return (
      matchesRevisionDeployment(original, revision) &&
      controllerWorkDeploymentStatus(original) === "succeeded"
    );
  }

  private async authorizeDeploymentActor(
    claim: ClaimedWork,
    agent: Readonly<Agent>,
    revision: Readonly<AgentRevision>,
    operation: "reconcile" | "withdraw",
    view?: PlatformReadView,
  ): Promise<RevisionDispatchResult | undefined> {
    const state = await this.loadIAMState();
    const driver = this.iam;
    const authorization: AuthorizationRequest = {
      principalId: claim.actorId,
      action: "deploy",
      resource: { kind: "agent", id: agent.id, namespaceId: agent.namespaceId },
    };
    const serving = await this.servingPlatformRevision(claim, agent, revision, view);
    const actor = state.identities.find((identity) => identity.id === claim.actorId);
    if (!serving && actor === undefined) {
      // A successful authoritative read already proved revocation. Preserve IAM evidence
      // when available, but an unavailable decision cannot turn that fact into uncertainty.
      let decision: AuthorizationDecision | undefined;
      try {
        decision = await this.iamDecision(driver, authorization);
      } catch {
        // No decision evidence is available; the State read remains authoritative.
      }
      return {
        outcome: "permanent",
        code: "ACTOR_REVOKED",
        authorization,
        ...(decision === undefined ? {} : { decision }),
      };
    }
    const identity = state.identities.find(
      (candidate) =>
        candidate.kind === "service_principal" &&
        candidate.id === revision.servicePrincipalId &&
        candidate.namespaceId === agent.namespaceId &&
        candidate.agentId === agent.id,
    );
    if (identity === undefined) {
      return { outcome: "permanent", code: "INVALID_AGENT_PRINCIPAL" };
    }
    if (serving) {
      return undefined;
    }
    const refusal = await this.checkGrant(driver, authorization);
    if (refusal !== undefined) {
      return refusal;
    }

    // After publication the original deployment claim can resume solely to
    // withdraw Git. Its deploy key survives, but no new policy is being applied.
    if (
      operation === "reconcile" &&
      agent.desiredRuntimeState !== "stopped" &&
      isScopedDeployment(claim, revision)
    ) {
      const policyId = `sbp_${agent.id.slice(4)}`;
      for (const [action, kind, id] of [
        ["read", "sandbox_policy", policyId],
        ["manage_policy", "agent", agent.id],
        ["update", "sandbox_policy", policyId],
      ] as const) {
        const request: AuthorizationRequest = {
          principalId: claim.actorId,
          action,
          resource: { kind, id, namespaceId: agent.namespaceId },
        };
        const refusal = await this.checkGrant(driver, request);
        if (refusal !== undefined) {
          return refusal;
        }
      }
    } else if (
      operation === "reconcile" &&
      agent.desiredRuntimeState !== "stopped" &&
      isCandidateDeployment(claim) &&
      revision.sandboxPolicy?.additions.length
    ) {
      // Deploying saved additions requires policy read, independent of edit permission.
      return this.checkGrant(driver, {
        principalId: claim.actorId,
        action: "read",
        resource: {
          kind: "sandbox_policy",
          id: `sbp_${agent.id.slice(4)}`,
          namespaceId: agent.namespaceId,
        },
      });
    }

    return undefined;
  }

  private async authorizeRevision(
    claim: ClaimedWork,
    agent: Readonly<Agent>,
    revision: Readonly<AgentRevision>,
    operation: "reconcile" | "withdraw",
    view?: PlatformReadView,
  ): Promise<RevisionDispatchResult | undefined> {
    const denied = await this.authorizeDeploymentActor(claim, agent, revision, operation, view);
    if (denied !== undefined) {
      return denied;
    }
    return this.authorizeRevisionResources(claim, revision, operation, view);
  }

  private async authorizeRevisionResources(
    claim: ClaimedWork,
    revision: Readonly<AgentRevision>,
    operation: "reconcile" | "withdraw",
    view?: PlatformReadView,
    preparedSourceIds?: ReadonlySet<string>,
  ): Promise<RevisionDispatchResult | undefined> {
    const driver = this.iam;
    const configurationAuthorization: AuthorizationRequest = {
      principalId: claim.actorId,
      action: "read",
      resource: {
        kind: "configuration",
        id: revision.configurationId,
        namespaceId: revision.namespaceId,
      },
    };
    const refusal = await this.checkGrant(driver, configurationAuthorization);
    if (refusal !== undefined) {
      return refusal;
    }

    if (revision.harnessAuth === undefined || revision.harnessAuth === null) {
      return { outcome: "permanent", code: "HARNESS_AUTH_REQUIRED" };
    }
    const secretBindings = revisionSecretBindings(revision);
    if ("result" in secretBindings) {
      return secretBindings.result;
    }
    const auth = revision.harnessAuth;
    if (
      !isServiceAccountHarnessAuth(auth) &&
      auth.method !== "credential_source" &&
      auth.method !== "runtime"
    ) {
      return { outcome: "permanent", code: "INVALID_HARNESS_AUTH" };
    }
    // Both the deploying actor and the Agent principal must still operate every source the
    // revision can attach. A withdrawn source, pending or revoked, never attaches again
    // (`resolveRevisionSecretContext`), so a grant removed from it must not fail maintenance
    // before maintenance re-queues the withdrawal itself.
    const listWithdrawals = (state: PlatformReadView) =>
      state.credentialSources.listCredentialWithdrawals(revision.namespaceId, revision.id);
    const withdrawals =
      view === undefined ? await this.state.read(listWithdrawals) : await listWithdrawals(view);
    const withdrawnSourceIds = new Set(
      withdrawals.map(({ credentialSourceId }) => credentialSourceId),
    );
    // During a staged write, material prepared before a withdrawal must not be
    // released. Already detached Sources are absent from the prepared set.
    if (
      preparedSourceIds &&
      withdrawals.some(({ credentialSourceId }) => preparedSourceIds.has(credentialSourceId))
    ) {
      throw new DependencyUnavailableError("The staged source is unavailable or withdrawn.");
    }
    const sourceIds = new Set(revisionCredentialSourceIds(revision));
    if (operation === "reconcile") {
      for (const id of revisionStartupSourceIds(revision)) {
        sourceIds.add(id);
      }
    } else if (auth.method === "credential_source") {
      // Withdrawing another binding can leave the model running. Its exact grants must still hold.
      sourceIds.add(auth.sourceId);
    }
    const resources: ResourceRef[] = [];
    for (const id of sourceIds) {
      if (!withdrawnSourceIds.has(id)) {
        resources.push({ kind: "credential_source", namespaceId: revision.namespaceId, id });
      }
    }
    for (const resource of resources) {
      for (const principalId of [claim.actorId, revision.servicePrincipalId]) {
        const refusal = await this.checkGrant(driver, { principalId, action: "operate", resource });
        if (refusal !== undefined) {
          return refusal;
        }
      }
    }

    if (isServiceAccountHarnessAuth(auth)) {
      if (auth.source.namespaceId !== revision.namespaceId) {
        return { outcome: "permanent", code: "INVALID_HARNESS_AUTH" };
      }
      const accountAuthorization: AuthorizationRequest = {
        principalId: claim.actorId,
        action: "read",
        resource: {
          kind: "service_account",
          id: auth.source.id,
          namespaceId: revision.namespaceId,
        },
      };
      return this.checkGrant(driver, accountAuthorization);
    }
    return undefined;
  }

  private async resolveRevisionBackend(
    revision: Readonly<AgentRevision>,
    _view?: PlatformReadView,
  ): Promise<RevisionDispatchResult | undefined> {
    if (
      revision.backendId !== null &&
      this.backendMap.get(revision.backendId)?.type !== "chatgpt"
    ) {
      return { outcome: "permanent", code: "BACKEND_UNAVAILABLE" };
    }
    const auth = revision.harnessAuth;
    if (!isServiceAccountHarnessAuth(auth)) {
      return undefined;
    }
    return { outcome: "permanent", code: "HARNESS_AUTH_SOURCE_CHANGED" };
  }

  private async observeRevision(
    claim: ClaimedWork,
    revision: Readonly<AgentRevision>,
    previous: Readonly<AgentRevision> | undefined,
    expectedActiveRevisionId: string | undefined,
    context: ComputeRevisionContext,
  ): Promise<RevisionDispatchResult> {
    return this.withClaimHeartbeat(claim, async (signal) => {
      const prepared = await this.prepareRevision(claim, revision, context);
      const observation = prepared.observation;
      context = prepared.context;
      if (!validRevisionObservation(observation, revision, this.compute)) {
        return { outcome: "permanent", code: "INVALID_DRIVER_OBSERVATION" };
      }
      const resultData = pluginWarningsResultData(
        computePluginWarnings(observation.warnings, revision) ?? Object.freeze([]),
      );
      // Staged preparation verifies policy and Provider readiness. The active pass starts
      // the Harness after OCC publishes this revision.
      const credentialPrepared = credentialActivationPrepared(observation, revision, this.compute);
      if (!observation.ready && !credentialPrepared) {
        const runtimeFailure = runtimeFailureFromObservation(observation);
        return {
          outcome: "pending",
          code: revisionPendingCode(observation),
          ...(runtimeFailure === undefined ? {} : { data: { runtimeFailure } }),
        };
      }
      let preparedSourceIds = prepared.preparedSourceIds;
      if (revision.repositoryCredentials !== undefined) {
        const ids = await this.assertCurrentRepositoryAuthority(claim, revision, true);
        if (ids !== undefined) {
          preparedSourceIds = mergeSourceIds(preparedSourceIds, ids);
        }
      } else if (
        this.compute.activationOrder === "beforeCommit" &&
        revision.credentialDeployment !== undefined
      ) {
        const authorized = await this.authorizedCredentialDeployment(claim, revision, signal, true);
        preparedSourceIds = mergeSourceIds(preparedSourceIds, authorized.sources.keys());
      }
      const agent = await this.state.read((view) =>
        view.agents.findAgent(revision.namespaceId, revision.agentId),
      );
      if (agent?.desiredRuntimeState !== "running") {
        // The Agent stopped during preparation. A yield ends the pass pending; the next pass
        // repeats the stop as a stopped Agent's revision.
        await this.closeRevisionCredentials(claim, revision);
        await this.stopYieldingDrain(claim, revision);
        return { outcome: "success", code: "REVISION_STOPPED" };
      }
      if (this.compute.activationOrder === "beforeCommit") {
        await this.stagedRevision(
          claim,
          "activateRevision",
          revision,
          signal,
          context,
          preparedSourceIds,
          false,
        );
      } else if (
        this.mode === "production" &&
        revision.harness.mode === "dedicated" &&
        expectedActiveRevisionId === undefined &&
        !credentialPrepared
      ) {
        await this.stagedRevision(claim, "deactivateRevision", revision, signal);
      }
      return {
        outcome: "success",
        code: credentialPrepared ? "CREDENTIAL_ACTIVATION_PENDING" : "REVISION_ACTIVATED",
        revision,
        ...(resultData === undefined ? {} : { resultData }),
        context,
        ...(preparedSourceIds === undefined ? {} : { preparedSourceIds }),
        ...(previous === undefined ? {} : { previous }),
        ...(expectedActiveRevisionId === undefined ? {} : { expectedActiveRevisionId }),
      };
    });
  }

  private revisionPluginDriverAvailable(revision: Readonly<AgentRevision>): boolean {
    const state = revision.plugins;
    if (state === undefined) {
      return true;
    }
    const driver = this.pluginDrivers.find(
      (driver) =>
        driver.id === state.driver.id && driver.implementation === state.driver.implementation,
    );
    if (!driver) {
      return false;
    }
    if (driver.harnessId === revision.harness.id) {
      return pluginRuntimeHarnessRequirement(driver.implementation, revision.harness) === undefined;
    }
    const catalog = driver.catalogForHarness?.(revision.harness);
    return !!catalog && Object.keys(state.plugins).every(catalog.accepts);
  }

  private withGatewayStartupCredentials(
    claim: ClaimedWork,
    revision: Readonly<AgentRevision>,
    context: ComputeRevisionContext,
  ): ComputeRevisionContext {
    const bindings = revisionSecretBindings(revision);
    if ("result" in bindings) {
      throw new DependencyUnavailableError("The Gateway credential bindings are unavailable.");
    }
    const exported = Object.entries(bindings.bindings).map(
      ([name, { source }]) => [name, source] as const,
    );
    const model = embeddedModelSourceAuth(revision.harness, revision.harnessAuth);
    if (exported.length === 0 && model === undefined) {
      return context;
    }
    const snapshot = model && revisionCredentialSourceSnapshot(revision, model.sourceId);
    const instanceId = revision.gatewayTokenServiceInstanceId ?? snapshot?.tokenServiceInstanceId;
    if (
      !this.startupSourceOwner ||
      !instanceId ||
      (exported.length !== 0 && !revision.gatewayTokenServiceInstanceId) ||
      (model !== undefined &&
        (snapshot?.sourceType !== "static" || snapshot.tokenServiceInstanceId !== instanceId))
    ) {
      throw new DependencyUnavailableError("Gateway credential export is not qualified.");
    }
    const authorize = (signal: AbortSignal, exactSource?: CredentialSourceReference) =>
      this.authorizeStartupDelivery(claim, revision, signal, {
        kind: "gateway",
        source: exactSource,
      });
    return {
      ...context,
      gatewayStartupCredentials: {
        authorize: async (signal) => {
          await authorize(signal);
        },
        resolve: async (signal, embeddedModelEnvironment?: string) => {
          const deliveries = [...exported];
          if (model !== undefined) {
            if (
              !embeddedModelEnvironment?.trim() ||
              Object.hasOwn(bindings.bindings, embeddedModelEnvironment)
            ) {
              throw new DependencyUnavailableError(
                "The embedded model credential destination is missing or conflicts with a Gateway binding.",
              );
            }
            deliveries.push([
              embeddedModelEnvironment,
              { kind: "credential_source", namespaceId: revision.namespaceId, id: model.sourceId },
            ]);
          } else if (embeddedModelEnvironment !== undefined) {
            throw new DependencyUnavailableError(
              "Unexpected embedded model credential destination.",
            );
          }
          await authorize(signal);
          const values = new Map<string, { value: string; version: string }>();
          for (const [, source] of deliveries) {
            if (values.has(source.id)) {
              continue;
            }
            const resolved = await this.resolveStartupSource(source, signal, () =>
              authorize(signal, source),
            );
            values.set(source.id, resolved);
          }
          await authorize(signal);
          return Object.freeze(
            Object.fromEntries(
              deliveries.map(([name, source]) => {
                const resolved = values.get(source.id)!;
                return [
                  name,
                  Object.freeze({ value: resolved.value, sourceVersion: resolved.version }),
                ];
              }),
            ),
          );
        },
      },
    };
  }

  /** Recheck the admitted revision and Source at each startup delivery boundary. */
  private async authorizeStartupDelivery(
    claim: ClaimedWork,
    revision: Readonly<AgentRevision>,
    signal: AbortSignal,
    target:
      | {
          readonly kind: "gateway";
          readonly source: CredentialSourceReference | undefined;
        }
      | { readonly kind: "network_proxy" | "harness"; readonly source: CredentialSourceReference },
  ): Promise<{ readonly owner: TokenServiceDriver; readonly instanceId: string }> {
    const exactSource = target.source;
    const model = startupModelSourceAuth(revision.harness, revision.harnessAuth);
    const modelSource = model && revisionCredentialSourceSnapshot(revision, model.sourceId);
    const owners = {
      gateway:
        revision.gatewayTokenServiceInstanceId ??
        (model?.startup ? undefined : modelSource?.tokenServiceInstanceId),
      network_proxy: revision.networkProxyTokenServiceInstanceId,
      harness: modelSource?.tokenServiceInstanceId,
    };
    const instanceId = owners[target.kind];
    const destination = { gateway: "Gateway", network_proxy: "Network proxy", harness: "Harness" }[
      target.kind
    ];
    signal.throwIfAborted();
    if (
      claim.namespaceId !== revision.namespaceId ||
      claim.agentId !== revision.agentId ||
      claim.revisionId !== revision.id ||
      (exactSource !== undefined && exactSource.namespaceId !== revision.namespaceId) ||
      !instanceId ||
      !this.startupSourceOwner ||
      this.provisioningController?.selectedDriver("token_service") !== this.startupSourceOwner ||
      this.provisioningController.currentTokenServiceInstanceId() !== instanceId
    ) {
      throw new DependencyUnavailableError(
        `The ${destination} credential owner or work does not match the revision.`,
      );
    }
    if (!(await this.renewClaim(claim))) {
      throw new WorkClaimLostError();
    }
    const current = await this.state.read(async (view) => {
      const namespace = await view.namespaces.findNamespace(revision.namespaceId);
      const agent = await view.agents.findAgent(revision.namespaceId, revision.agentId);
      const stored = await view.revisions.findRevision(
        revision.namespaceId,
        revision.agentId,
        revision.id,
      );
      if (
        namespace?.status !== "ready" ||
        agent?.status !== "active" ||
        agent.desiredRuntimeState !== "running" ||
        agent.servicePrincipalId !== revision.servicePrincipalId ||
        stored?.configurationId !== revision.configurationId
      ) {
        return undefined;
      }
      if (
        model &&
        target.kind !== "network_proxy" &&
        (target.kind === "harness" || !model.startup) &&
        (modelSource?.sourceType !== "static" ||
          modelSource.tokenServiceInstanceId !== instanceId ||
          !isDeepStrictEqual(revisionCredentialSourceSnapshot(stored, model.sourceId), modelSource))
      ) {
        return undefined;
      }
      const isCurrentSource = async (sourceId: string) => {
        const value = await view.credentialSources.findCredentialSource(
          revision.namespaceId,
          sourceId,
        );
        const withdrawal = await view.credentialSources.findCredentialWithdrawal(
          revision.namespaceId,
          revision.id,
          sourceId,
        );
        return (
          value?.namespaceId === revision.namespaceId &&
          value.state === "ready" &&
          value.type === "static" &&
          value.tokenServiceInstanceId === instanceId &&
          (target.kind !== "harness" ||
            (model?.startup !== undefined &&
              startupCodexLogin(value, model.startup.delivery) === model.startup.loginMode)) &&
          withdrawal === undefined
        );
      };
      if (target.kind === "network_proxy") {
        if (
          stored.networkProxyTokenServiceInstanceId !== instanceId ||
          !isDeepStrictEqual(stored.networkProxy, revision.networkProxy) ||
          !(await isCurrentSource(target.source.id))
        ) {
          return undefined;
        }
        return agent;
      }
      if (target.kind === "harness") {
        if (
          !model?.startup ||
          model.sourceId !== target.source.id ||
          !isDeepStrictEqual(stored.harnessAuth, revision.harnessAuth) ||
          !(await isCurrentSource(target.source.id))
        ) {
          return undefined;
        }
        return agent;
      }
      if (
        stored.harness.id !== revision.harness.id ||
        stored.harness.mode !== revision.harness.mode ||
        stored.gatewayTokenServiceInstanceId !== revision.gatewayTokenServiceInstanceId ||
        !isDeepStrictEqual(stored.harnessAuth, revision.harnessAuth) ||
        !isDeepStrictEqual(stored.secretBindings, revision.secretBindings)
      ) {
        return undefined;
      }
      if (
        Object.values(revision.secretBindings ?? {}).some(
          ({ source }) => source.namespaceId !== revision.namespaceId,
        )
      ) {
        return undefined;
      }
      // Include the embedded model and each explicit Gateway Source once, excluding Envoy.
      const sourceIds = gatewaySourceIds(revision);
      if (exactSource !== undefined && !sourceIds.has(exactSource.id)) {
        return undefined;
      }
      for (const id of exactSource === undefined ? sourceIds : [exactSource.id]) {
        if (!(await isCurrentSource(id))) {
          return undefined;
        }
      }
      return agent;
    });
    if (!current) {
      throw new DependencyUnavailableError(
        target.kind === "gateway"
          ? "The Gateway credential revision or binding is no longer current."
          : `The ${destination} credential revision or Source is no longer current.`,
      );
    }
    const successor = await this.runtimeSuccessor(
      revision,
      current.activeRevisionId === revision.id,
      "startup",
    );
    if (successor.kind !== "none") {
      throw new DependencyUnavailableError(
        `A successor fences ${destination} credential delivery.`,
      );
    }
    const denied =
      exactSource === undefined
        ? await this.authorizeRevision(claim, current, revision, "reconcile")
        : await this.authorizeDeliverySource(claim, current, revision, exactSource);
    if (denied) {
      throw new CredentialDeploymentAuthorizationError(denied);
    }
    signal.throwIfAborted();
    return { owner: this.startupSourceOwner, instanceId };
  }

  private withStartupCredentials(
    claim: ClaimedWork,
    revision: Readonly<AgentRevision>,
    context: ComputeRevisionContext,
  ): ComputeRevisionContext {
    const single = (kind: "harness" | "network_proxy", id: string) => {
      const source = { kind: "credential_source", namespaceId: revision.namespaceId, id } as const;
      const authorize = (signal: AbortSignal) =>
        this.authorizeStartupDelivery(claim, revision, signal, { kind, source });
      return {
        authorize: async (signal: AbortSignal) => {
          await authorize(signal);
        },
        resolve: (signal: AbortSignal) =>
          this.resolveStartupSource(source, signal, () => authorize(signal)),
      };
    };
    const model = startupModelSourceAuth(revision.harness, revision.harnessAuth);
    const proxy = revision.networkProxy?.credentialSourceId;
    return {
      ...context,
      ...(model?.startup && { harnessStartupCredential: single("harness", model.sourceId) }),
      ...(proxy && { networkProxyCredential: single("network_proxy", proxy) }),
    };
  }

  private async resolveStartupSource(
    sourceRef: CredentialSourceReference,
    signal: AbortSignal,
    authorize: () => Promise<{ readonly owner: TokenServiceDriver; readonly instanceId: string }>,
  ) {
    const { owner, instanceId } = await authorize();
    let resolved: ResolvedCredential;
    try {
      resolved = await owner.resolveCredential(
        { sourceRef, tokenServiceInstanceId: instanceId },
        signal,
      );
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof WorkClaimLostError) {
        throw error;
      }
      throw new DependencyUnavailableError(
        "The credential owner could not resolve the selected Source.",
      );
    }
    await authorize();
    if (
      typeof resolved.credential !== "string" ||
      resolved.credential.length === 0 ||
      typeof resolved.version !== "string" ||
      resolved.version.trim().length === 0
    ) {
      throw new DependencyUnavailableError(
        "The credential owner returned an invalid value or version.",
      );
    }
    return { value: resolved.credential, version: resolved.version };
  }

  private async authorizeDeliverySource(
    claim: ClaimedWork,
    agent: Readonly<Agent>,
    revision: Readonly<AgentRevision>,
    source: CredentialSourceReference,
  ): Promise<RevisionDispatchResult | undefined> {
    const actor = await this.authorizeDeploymentActor(claim, agent, revision, "reconcile");
    if (actor !== undefined) {
      return actor;
    }
    const configuration = await this.checkGrant(this.iam, {
      principalId: claim.actorId,
      action: "read",
      resource: {
        kind: "configuration",
        id: revision.configurationId,
        namespaceId: revision.namespaceId,
      },
    });
    if (configuration !== undefined) {
      return configuration;
    }
    for (const principalId of [claim.actorId, revision.servicePrincipalId]) {
      const denial = await this.checkGrant(this.iam, {
        principalId,
        action: "operate",
        resource: source,
      });
      if (denial !== undefined) {
        return denial;
      }
    }
    return undefined;
  }

  private async authorizedCredentialDeployment(
    claim: ClaimedWork,
    revision: Readonly<AgentRevision>,
    signal: AbortSignal,
    verifyMembership = false,
  ) {
    signal.throwIfAborted();
    const policy = revision.credentialDeployment;
    if (
      !policy ||
      claim.namespaceId !== revision.namespaceId ||
      claim.agentId !== revision.agentId ||
      claim.revisionId !== revision.id ||
      policy.proxyDriverId !== this.credentialDeploymentProxy?.id ||
      !isDeepStrictEqual(policy.driver, this.credentialDeliveryRegistration?.ref) ||
      revision.sandboxDriverId !== this.sandbox?.id ||
      !this.provisioningController
    ) {
      throw new DependencyUnavailableError(
        "The staged credential deployment does not match this revision.",
      );
    }
    if (!(await this.renewClaim(claim))) {
      throw new WorkClaimLostError();
    }
    const { namespace, agent, current, newest } = await this.state.read(async (view) => ({
      namespace: await view.namespaces.findNamespace(revision.namespaceId),
      agent: await view.agents.findAgent(revision.namespaceId, revision.agentId),
      current: await view.revisions.findRevision(
        revision.namespaceId,
        revision.agentId,
        revision.id,
      ),
      newest: (
        await view.revisions.listRevisionMetadata(revision.namespaceId, revision.agentId, {
          runtimeOnly: true,
        })
      ).at(-1),
    }));
    if (
      namespace?.status !== "ready" ||
      agent?.status !== "active" ||
      agent.desiredRuntimeState !== "running" ||
      agent.servicePrincipalId !== revision.servicePrincipalId ||
      newest?.id !== revision.id ||
      current?.configurationId !== revision.configurationId ||
      !isDeepStrictEqual(current.credentialDeployment, policy) ||
      !isDeepStrictEqual(
        current.plugins?.publicNetworkRequests,
        revision.plugins?.publicNetworkRequests,
      )
    ) {
      throw new DependencyUnavailableError("The staged Agent revision is no longer current.");
    }
    const denied = await this.authorizeRevision(claim, agent, revision, "reconcile");
    if (denied) {
      throw new CredentialDeploymentAuthorizationError(denied);
    }
    const owner = this.provisioningController.selectedDriver("token_service");
    const instanceId = this.provisioningController.currentTokenServiceInstanceId();
    const sources = new Map<string, Readonly<CredentialSource>>();
    for (const { sourceRef, consumer } of policy.bindings) {
      if (
        sourceRef.namespaceId !== revision.namespaceId ||
        sourceRef.kind !== "credential_source"
      ) {
        throw new DependencyUnavailableError(
          "The staged source does not belong to the Agent Namespace.",
        );
      }
      if (sources.has(sourceRef.id)) {
        continue;
      }
      const snapshot = revisionCredentialSourceSnapshot(revision, sourceRef.id);
      if (!snapshot || snapshot.tokenServiceInstanceId !== instanceId) {
        throw new DependencyUnavailableError(
          "The staged source does not belong to the selected TokenService instance.",
        );
      }
      const { source, withdrawal } = await resolveRevisionCredentialSource(
        this.state,
        revision,
        snapshot,
      );
      if (
        withdrawal?.state === "revoked" &&
        (consumer.kind === "plugin" ||
          consumer.kind === "repository" ||
          consumer.kind === "credential_source")
      ) {
        continue;
      }
      if (withdrawal !== undefined || !source || source.tokenServiceInstanceId !== instanceId) {
        throw new DependencyUnavailableError("The staged source is unavailable or withdrawn.");
      }
      sources.set(source.id, source);
    }
    signal.throwIfAborted();
    const modelBinding = policy.bindings.find(({ consumer }) => consumer.kind === "model");
    const model = modelBinding && sources.get(modelBinding.sourceRef.id);
    const agentGrant = strandsBoxAgentModelGrant({
      agent: current,
      sandbox: this.sandbox,
      harness: current.harness,
      source: model,
    });
    if (
      agentGrant &&
      (!isDeepStrictEqual(current, revision) ||
        !this.sandbox ||
        !this.credentialDeploymentProxy ||
        !supportsStrandsBoxCredentialDeployment({
          deploymentGrants: revision.sandboxPolicy?.deploymentGrants,
          sandbox: this.sandbox,
          proxy: this.credentialDeploymentProxy,
          policy,
          enforceAdmissionOptOut: false,
        }))
    ) {
      throw new DependencyUnavailableError("The whole-Agent model grant is no longer approved.");
    }
    const bindings = policy.bindings.filter(({ sourceRef }) => sources.has(sourceRef.id));
    const repositoryBinding = bindings.find(({ consumer }) => consumer.kind === "repository");
    if (repositoryBinding) {
      const repository = revision.repositoryCredentials;
      const grants = revision.sandboxPolicy?.repositoryNetworkPolicy?.grants;
      const source = sources.get(repositoryBinding.sourceRef.id);
      if (
        !isNativeStagedRepositoryRevision(revision) ||
        !repository ||
        !grants ||
        !source ||
        (source.type !== "static" && source.type !== "github-app-installation") ||
        !(owner instanceof OCCTokenServiceDriver || owner instanceof OpenShellTokenServiceDriver) ||
        (source.type === "static" && !(owner instanceof OCCTokenServiceDriver)) ||
        !repositoryAccessAuthorizesStagedRevision(
          agent.repositoryAccess,
          revision,
          source,
          (input) =>
            resolveGitHubRepositorySourceBinding(
              this.tokenServiceDrivers?.repositoryRegistry,
              input,
            ),
        )
      ) {
        throw new DependencyUnavailableError("The staged Repository authority is unavailable.");
      }
      const load = this.repositoryAdmission?.live;
      const discovering = verifyMembership && isCandidateDeployment(claim);
      const checkAssignment = async (view: PlatformReadView) => {
        const saved = await view.agents.findAgent(revision.namespaceId, revision.agentId);
        if (
          saved?.status !== "active" ||
          saved.desiredRuntimeState !== "running" ||
          saved.servicePrincipalId !== revision.servicePrincipalId ||
          (await view.operations.findWork(repositoryRemovalWorkKey(revision.id))) ||
          !repositoryAccessAuthorizesStagedRevision(
            saved.repositoryAccess,
            revision,
            source,
            undefined,
          )
        ) {
          throw new RepositoryCredentialAuthorityError("REPOSITORY_BINDING_UNAVAILABLE");
        }
        if (discovering) {
          // Waiting for the Client lock or for GitHub may outlive the actor's
          // authority or the candidate. Recheck on both sides of the key read.
          const namespace = await view.namespaces.findNamespace(revision.namespaceId);
          const newest = (
            await view.revisions.listRevisionMetadata(revision.namespaceId, revision.agentId, {
              runtimeOnly: true,
            })
          ).at(-1);
          if (namespace?.status !== "ready" || newest?.id !== revision.id) {
            throw new RepositoryCredentialAuthorityError("REPOSITORY_BINDING_UNAVAILABLE");
          }
          const denied = await this.authorizeRevision(claim, saved, revision, "reconcile", view);
          if (denied) {
            throw new CredentialDeploymentAuthorizationError(denied);
          }
        }
      };
      if (source.type === "github-app-installation" && load && discovering) {
        // Discovery commits confirmed losses independently. A retry or a later
        // reapproval cannot erase the withdrawal recorded for this revision.
        const membership = await this.provisioningController.verifyGitHubMembership(
          source.credentialClientId,
          source.scope.installationId,
          signal,
          claim.actorId,
          checkAssignment,
        );
        if (
          source.scope.repositories.some(
            ({ repositoryId, repository }) =>
              membership.get(repositoryId) !== repository.toLowerCase(),
          )
        ) {
          throw new RepositoryCredentialAuthorityError("REPOSITORY_BINDING_CHANGED");
        }
      }
      const live =
        source.type === "github-app-installation" && load
          ? await this.state.read(async (view) => {
              const selected = await load(
                view,
                revision.namespaceId,
                source.credentialClientId,
                source.scope.installationId,
              );
              await checkAssignment(view);
              if (!selected) {
                throw new RepositoryCredentialAuthorityError("REPOSITORY_BINDING_UNAVAILABLE");
              }
              return selected;
            })
          : undefined;
      if (live) {
        this.repositoryCredentials.validate(revision, live.policy);
      }
      if (source.type === "github-app-installation") {
        await owner.assertCurrentGitHubAppSourceScope(source);
      }
      const repositoryInput = {
        namespaceId: revision.namespaceId,
        source,
        bindings: repository.bindings,
        grants,
        ceiling:
          live?.repositoryNetworkPolicyCeiling ??
          this.tokenServiceDrivers?.installation.repositoryNetworkPolicyCeiling ??
          [],
        sandbox: this.sandbox,
        enforceAdmissionOptOut: false,
      };
      const admittedRepository = live
        ? live.admit(repositoryInput)
        : admitGitHubRepositoryCredentials(
            this.tokenServiceDrivers?.repositoryRegistry,
            repositoryInput,
          );
      if (
        !stagedRepositoryAccessApproved(revision, repositoryBinding.bindingRef, admittedRepository)
      ) {
        throw new DependencyUnavailableError("The staged Repository policy is no longer approved.");
      }
    }
    signal.throwIfAborted();
    return { namespace, owner, instanceId, sources, bindings };
  }

  private async configureCredentialDeployment(
    claim: ClaimedWork,
    revision: Readonly<AgentRevision>,
    expected: CredentialDeploymentConfiguration,
    signal: AbortSignal,
    computeCommitted: Promise<void>,
    onPreparedSources?: (sourceIds: ReadonlySet<string>) => void,
  ) {
    const target = expected.targetRef;
    if (
      target.namespaceId !== revision.namespaceId ||
      target.agentId !== revision.agentId ||
      target.revisionId !== revision.id ||
      typeof target.sandboxId !== "string" ||
      !target.sandboxId.trim() ||
      expected.configurationId !== revision.configurationId
    ) {
      throw new DependencyUnavailableError("The staged target does not match this revision.");
    }
    const current = await this.authorizedCredentialDeployment(claim, revision, signal, true);
    const preparedSourceIds = new Set(current.sources.keys());
    onPreparedSources?.(preparedSourceIds);
    const proxy = this.credentialDeploymentProxy;
    if (proxy === undefined) {
      throw new DependencyUnavailableError(
        "The selected Credential Proxy cannot configure a staged target.",
      );
    }
    const namespace = await this.compute.resolveSandboxNamespace?.(current.namespace);
    if (namespace === undefined || namespace.id !== revision.namespaceId) {
      throw new DependencyUnavailableError("The staged Sandbox placement is unavailable.");
    }
    const resolved = new Map<string, Promise<ResolvedCredential>>();
    const settled = new Map<string, ResolvedCredential>();
    let open = true;
    const requireOpen = () => {
      signal.throwIfAborted();
      if (!open) {
        throw new DependencyUnavailableError("The staged configuration operation has ended.");
      }
    };
    const resolveCredential = async (sourceRef: CredentialSourceReference) => {
      requireOpen();
      const source = current.sources.get(sourceRef.id);
      if (!source || source.tokenServiceInstanceId !== current.instanceId) {
        throw new DependencyUnavailableError("The authorized staged source is unavailable.");
      }
      const authorityCheckedAt = await this.withStagedHandoffFence(
        claim,
        revision,
        false,
        preparedSourceIds,
        async () => Date.now(),
        signal,
      );
      requireOpen();
      const cached = settled.get(sourceRef.id);
      if (cached !== undefined) {
        return cached;
      }
      let value = resolved.get(sourceRef.id);
      if (!value) {
        const owner = current.owner;
        const instance = { sourceRef, tokenServiceInstanceId: current.instanceId };
        const repositoryToken =
          source.type === "static" &&
          current.bindings.some(
            ({ sourceRef: selectedSource, consumer }) =>
              selectedSource.id === source.id && consumer.kind === "repository",
          );
        value =
          repositoryToken && owner instanceof OCCTokenServiceDriver
            ? owner.resolveRepositoryToken(instance, authorityCheckedAt, signal)
            : owner.resolveCredential(instance, signal);
        resolved.set(sourceRef.id, value);
      }
      const credential = await value;
      settled.set(sourceRef.id, credential);
      requireOpen();
      await this.withStagedHandoffFence(
        claim,
        revision,
        false,
        preparedSourceIds,
        async () => {},
        signal,
      );
      return credential;
    };
    try {
      // Native attachment checks the authoritative Provider without exporting a token.
      // Other Proxies can reuse a copy, so first verify the access token is still usable.
      for (const binding of current.bindings) {
        const type = current.sources.get(binding.sourceRef.id)?.type;
        if (
          current.owner instanceof OpenShellTokenServiceDriver ||
          !usesSharedTokenLifecycle(type)
        ) {
          continue;
        }
        try {
          await resolveCredential(binding.sourceRef);
        } catch (error) {
          if (!(error instanceof ResourceStateConflictError)) {
            throw error;
          }
          throw new ActivationPendingError(
            "CREDENTIAL_ACTIVATION_PENDING",
            "Deployment is waiting for a usable access token.",
          );
        }
      }
      const result = await this.withStagedHandoffFence(
        claim,
        revision,
        false,
        preparedSourceIds,
        (configurationCommitted) =>
          proxy.configureDeployment(
            {
              namespace,
              revision,
              signal,
              dispatchStagedWrite: async (send) => {
                await computeCommitted;
                await configurationCommitted;
                requireOpen();
                return this.withStagedHandoffFence(
                  claim,
                  revision,
                  false,
                  preparedSourceIds,
                  () => {
                    requireOpen();
                    return send();
                  },
                  signal,
                );
              },
            } satisfies CredentialDeploymentContext,
            {
              ...expected,
              bindings: current.bindings.map(({ bindingRef, sourceRef }) => ({
                bindingRef,
                resolveCredential: () => resolveCredential(sourceRef),
              })),
            },
          ),
        signal,
      );
      if (
        !Array.isArray(result.credentialProjections) ||
        result.credentialProjections.length !== current.bindings.length
      ) {
        throw new DependencyUnavailableError("The Credential Proxy returned invalid projections.");
      }
      const expectedBindings = new Map(
        current.bindings.map((binding) => [binding.bindingRef, binding]),
      );
      const credentialProjections: CredentialProjection[] = result.credentialProjections.map(
        (projection) => {
          const binding = projection && expectedBindings.get(projection.bindingRef);
          if (
            !binding ||
            binding.projection.environment !== projection.environment ||
            !projection.placeholder
          ) {
            throw new DependencyUnavailableError(
              "The Credential Proxy returned an invalid projection.",
            );
          }
          expectedBindings.delete(binding.bindingRef);
          const source = current.sources.get(binding.sourceRef.id);
          if (!source) {
            throw new DependencyUnavailableError(
              "The Credential Proxy returned an unknown binding.",
            );
          }
          const account =
            binding.consumer.kind === "model" &&
            source.type === "oauth2-refresh-token" &&
            source.consent.kind === "builtin_codex"
              ? source.consent.account
              : undefined;
          const placeholder = projection.placeholder;
          if (placeholder.kind === "runtime") {
            return {
              bindingRef: projection.bindingRef,
              environment: projection.environment,
              placeholder: { kind: "runtime" },
              ...(account === undefined ? {} : { account }),
            };
          }
          if (placeholder.kind === "proxy" && typeof placeholder.value === "string") {
            return {
              bindingRef: projection.bindingRef,
              environment: projection.environment,
              placeholder: { kind: "proxy", value: placeholder.value },
              ...(account === undefined ? {} : { account }),
            };
          }
          throw new DependencyUnavailableError(
            "The Credential Proxy returned an invalid placeholder.",
          );
        },
      );
      return { credentialProjections };
    } finally {
      open = false;
      resolved.clear();
    }
  }

  /** Renews the lease and re-anchors the work's age (`workAgeMs`); false once the claim is lost. */
  private async renewClaim(claim: ClaimedWork): Promise<boolean> {
    const renewed = await this.queue.heartbeat(claim);
    if (renewed === undefined) {
      return false;
    }
    this.workOrigins.set(claim, performance.now() - renewed.ageMs);
    return true;
  }

  private async withClaimHeartbeat<T>(
    claim: ClaimedWork,
    effect: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (this.stopping || this.abort.signal.aborted) {
      throw new ClaimLeaseLostError("WORKER_STOPPING");
    }
    // Consecutive short effects can each finish before their timer fires while
    // the whole sequence outlives the lease. Renew before every external effect.
    const firstRenewal = performance.now();
    if (!(await this.renewClaim(claim))) {
      throw new ClaimLeaseLostError("CLAIM_RENEWAL_REFUSED");
    }
    let lost: ClaimLossCause | undefined;
    const operation = new AbortController();
    const abandon = (cause: ClaimLossCause) => {
      lost ??= cause;
      operation.abort(new ClaimLeaseLostError(cause));
    };
    const stopping = () => abandon("WORKER_STOPPING");
    // A renewal that is never answered (a silent connection) waits for the
    // database timeout, long after the lease. Another worker may own the claim
    // by then, so stop when the last confirmed lease runs out. Measured from
    // when the renewal was sent, this is never later than the stored expiry.
    // The renewal stores clock_timestamp() + lease at an unknown moment between
    // send and answer, so one answered after the lease proves nothing about now:
    // lease recovery may already have given the work to another worker. A late
    // renewal therefore loses the claim at once (finding 2137).
    let lapse: ReturnType<typeof setTimeout> | undefined;
    const confirmLease = (renewedAt: number): boolean => {
      clearTimeout(lapse);
      const now = performance.now();
      const remainingMs = renewedAt + this.leaseDurationMs - now;
      if (remainingMs <= 0) {
        this.emit({
          event: "worker.claim-renewal-warning",
          ...workLogFields(claim),
          code: "CLAIM_RENEWAL_LATE",
          durationMs: now - renewedAt,
        });
        return false;
      }
      lapse = setTimeout(() => abandon("CLAIM_LEASE_LAPSED"), remainingMs);
      lapse.unref();
      return true;
    };
    if (!confirmLease(firstRenewal)) {
      throw new ClaimLeaseLostError("CLAIM_RENEWAL_LATE");
    }
    this.progress();
    let pending = Promise.resolve();
    this.abort.signal.addEventListener("abort", stopping, { once: true });
    if (this.abort.signal.aborted) {
      stopping();
    }
    const heartbeat = setInterval(
      () => {
        pending = pending.then(async () => {
          const renewedAt = performance.now();
          if (!(await this.renewClaim(claim))) {
            abandon("CLAIM_RENEWAL_REFUSED");
          } else if (lost === undefined) {
            if (!confirmLease(renewedAt)) {
              abandon("CLAIM_RENEWAL_LATE");
              return;
            }
            this.progress();
            void this.health(false);
          }
        });
        pending.catch(() => {
          abandon("CLAIM_RENEWAL_FAILED");
        });
      },
      Math.max(1, Math.floor(this.leaseDurationMs / 3)),
    );
    heartbeat.unref();
    // Readiness callbacks must not delay Compute or the next claim renewal.
    // health() serializes its own updates and reports failures separately.
    void this.health(false);
    let outcome: { ok: true; value: T } | { ok: false; error: unknown };
    try {
      // The worker is serial: Compute may end an optional in-pass wait early
      // when other Work could be claimed, instead of holding it back (D221).
      // Stops whose latest pass yielded during a Gateway drain are not due Work for a draining
      // stop, so draining stops do not take turns. Other waits skip a stopped Agent's or a
      // superseded version's own yielded stop, whose next pass just rechecks its drain; a
      // deployment whose predecessor's drain ended deploys next. Every wait that asks is optional and bounded, so this only lets it
      // run to its own end (findings 1093, 1090, 1108).
      const value = await withComputeAbortSignal(operation.signal, () =>
        withComputeWorkWaiting(
          (wait) => this.queue.claimableWorkWaiting({ except: this.stopYields.waiting(wait) }),
          () => effect(operation.signal),
        ),
      );
      outcome = { ok: true, value };
    } catch (error) {
      outcome = { ok: false, error };
    } finally {
      clearInterval(heartbeat);
      this.abort.signal.removeEventListener("abort", stopping);
      await pending.catch(() => {});
      clearTimeout(lapse);
    }
    // A lost claim lease supersedes the effect outcome (whether it returned or
    // failed/aborted after the lease lapsed).
    if (lost !== undefined) {
      throw new ClaimLeaseLostError(lost);
    }
    if (!outcome.ok) {
      throw outcome.error;
    }
    return outcome.value;
  }

  /**
   * Whether a candidate's deployment work last saw its OAuth bootstrap still running: of its
   * readiness evidence, the newest is HARNESS_CREDENTIAL_BOOTSTRAP_PENDING. Transient dependency
   * failures, retries and lost claims say nothing about the bootstrap and are skipped. A later
   * readiness code wins, as it would for a pass that saw the deployment at the deadline: a
   * runtime that failed by itself stays for diagnosis. A ready pass records no readiness code, so
   * a revision published since (its activation can still fail transiently) is never retired.
   */
  private async bootstrapLastPending(claim: ClaimedWork): Promise<boolean> {
    if (!isCandidateDeployment(claim)) {
      return false;
    }
    const latest = await this.queue.findWorkAttempt(claim.idempotencyKey, [
      ...REVISION_READINESS_CODES,
    ]);
    if (latest?.code !== "HARNESS_CREDENTIAL_BOOTSTRAP_PENDING") {
      return false;
    }
    // Only this claim publishes its candidate, so a pointer that is elsewhere now stays so.
    const agent = await this.state.read((view) =>
      view.agents.findAgent(claim.namespaceId, claim.agentId!),
    );
    return agent?.activeRevisionId !== claim.revisionId;
  }

  private async finalizeRevision(
    claim: ClaimedWork,
    result: RevisionDispatchResult,
    failureLogFields?: Readonly<Record<string, string | number>>,
  ): Promise<void> {
    if (
      this.refusalWait?.idempotencyKey === claim.idempotencyKey &&
      result.refusedCandidate === undefined &&
      (result.outcome === "retry" || result.outcome === "pending")
    ) {
      // A pass that failed before retrying its stored refusal's stop retries that stop instead,
      // keeping the refusal: neither the attempt budget nor the deadline may end the wait with
      // the refused candidate running (finding 1033).
      result = this.storedRefusalResult(this.refusalWait.refusal);
    }
    const runtimeFailure =
      result.outcome === "pending"
        ? safeRuntimeFailureEvidence(result.data?.runtimeFailure)
        : undefined;
    // A yielded stop is not convergence: it yields only before the deadline and then waits.
    const expired =
      result.outcome === "pending" &&
      result.refusedCandidate === undefined &&
      !isStopYieldedCode(result.code) &&
      this.workAgeMs(claim) >= this.convergenceTimeoutMs &&
      // Permanent failure transfers repository retirement. An overdue original
      // deployment can still own the published pointer when this hold applies.
      (result.code !== "SUCCESSOR_EXECUTION_ADMISSION_UNAVAILABLE" ||
        (await this.state.read((view) => view.agents.findAgent(claim.namespaceId, claim.agentId!)))
          ?.activeRevisionId !== claim.revisionId);
    // A held runtime reports a terminal startup failure after its own retries end.
    // Publish its cause immediately so the deadline cannot obscure it.
    const heldFailureCode =
      runtimeFailure === undefined ? undefined : heldRuntimeFailureCode(runtimeFailure);
    let resolved: RevisionDispatchResult;
    if (heldFailureCode !== undefined) {
      resolved = {
        outcome: "permanent",
        code: heldFailureCode,
        // A failed model probe keeps its evidence and the runtime's classified cause.
        ...(heldFailureCode === "RUNTIME_MODEL_PROBE_FAILED" ? { data: { runtimeFailure } } : {}),
      };
    } else if (expired && result.dependencyFailure !== undefined) {
      // The dependency was still failing at the deadline: name it, not the deadline.
      resolved = {
        outcome: "permanent",
        code: result.code,
        // This pass could not see the bootstrap, so the work's latest readiness evidence
        // stands in: a bootstrap last seen running is retired with the failure, as below
        // (finding 1165).
        ...((await this.bootstrapLastPending(claim)) ? { retirement: "preparation" as const } : {}),
      };
    } else if (expired) {
      resolved = {
        ...result,
        outcome: "permanent",
        code: "CONVERGENCE_DEADLINE_EXCEEDED",
        data: convergenceDeadlineResultData(this.convergenceTimeoutMs, runtimeFailure),
        // No runtime exists yet to keep for diagnosis, and nothing else retires this revision:
        // its bootstrap Job and seed Secret (the OAuth token bundle) go with the failure. Only
        // a candidate's own deployment work can observe a bootstrap; an active revision's
        // source is already consumed.
        ...(result.code === "HARNESS_CREDENTIAL_BOOTSTRAP_PENDING" && isCandidateDeployment(claim)
          ? { retirement: "preparation" as const }
          : {}),
      };
    } else {
      resolved = result;
    }
    if (resolved.outcome === "success" && resolved.revision?.repositoryCredentials !== undefined) {
      try {
        await this.assertCurrentRepositoryAuthority(claim, resolved.revision);
      } catch (error) {
        if (error instanceof WorkClaimLostError) {
          throw error;
        }
        if (error instanceof RepositoryCredentialAuthorityError) {
          resolved = repositoryFailure(error);
        } else {
          resolved = { outcome: "retry", code: "DEPENDENCY_UNAVAILABLE" };
          // Say why the check failed, as a failure in dispatch does (finding 2272).
          failureLogFields = revisionFailureLogFields(error);
        }
      }
    }
    if (
      resolved.outcome === "retry" &&
      claim.attemptCount >= this.maxAttempts &&
      (await this.continueExhaustedActiveRevision(claim, resolved.code, failureLogFields))
    ) {
      return;
    }
    if (
      resolved.code === "REPOSITORY_GIT_TOKEN_QUARANTINED" &&
      isCandidateDeployment(claim) &&
      (await this.continueRevisionWithoutGit(claim, resolved.code, failureLogFields))
    ) {
      return;
    }
    if (
      resolved.code === "CONVERGENCE_DEADLINE_EXCEEDED" &&
      result.code === "REPOSITORY_GIT_MATERIAL_PENDING" &&
      isCandidateDeployment(claim)
    ) {
      // Finding 2894: the deployment still waits for its version's first Git token (no attempt
      // finished: an unreadable App key, a worker restart mid-request). An existing Agent keeps
      // this version, as for a quarantined token. Compute's Sandbox install shares the wait
      // code, so the token state decides; a read failure keeps the deadline failure.
      const token = await this.repositoryGitMaterial?.(claim.revisionId!).catch(() => undefined);
      if (
        (token === "pending" || token === "quarantined") &&
        (await this.continueRevisionWithoutGit(
          claim,
          token === "pending" ? "REPOSITORY_GIT_TOKEN_PENDING" : "REPOSITORY_GIT_TOKEN_QUARANTINED",
          failureLogFields,
        ))
      ) {
        return;
      }
    }
    const outcome = this.outcomeWithAttemptLimit(claim, resolved.outcome);
    // A failed candidate may still hold a staged startup credential, including a direct model key.
    let abandonedStartupCredential = false;
    if (
      outcome === "permanent" &&
      heldFailureCode === undefined &&
      (expired || resolved.outcome === "retry") &&
      isCandidateDeployment(claim)
    ) {
      try {
        abandonedStartupCredential = await this.state.read(async (view) => {
          const revision = await view.revisions.findRevision(
            claim.namespaceId,
            claim.agentId!,
            claim.revisionId!,
          );
          return revision !== undefined && revisionStartupSourceIds(revision, "delivery").size > 0;
        });
      } catch (error) {
        // An invalid stored revision cannot be handed to Compute yet. Transfer its retirement
        // to durable cleanup atomically with failure; cleanup retries after the row is repaired.
        // Transient read failures still prevent publication until the revision can be checked.
        if (!unrecoverableRead(error)) {
          throw error;
        }
        resolved = { ...resolved, retirement: "preparation" };
      }
    }
    // OCC refused this candidate (its authority, credentials or configuration), so its runtime
    // must not keep serving. Held startup failures stay for diagnosis. A deadline or
    // exhausted retry also keeps the runtime unless this candidate needs credential cleanup.
    // A permanent activation failure also lands here, but no bundled Driver activates before
    // commit, so it only reaches a published (active) revision, which the stop skips.
    if (
      ((resolved.outcome === "permanent" && !expired) || abandonedStartupCredential) &&
      heldFailureCode === undefined &&
      resolved.retirement === undefined &&
      resolved.candidateNotStarted !== true
    ) {
      if (await this.stopRefusedCandidate(claim, resolved.code)) {
        resolved = { ...resolved, candidateStopped: true };
      }
    }
    const refusedStopRecheckMs =
      resolved.refusedCandidate === undefined
        ? undefined
        : await this.refusedStopRecheckMs(claim, resolved.refusedStopMs ?? 0);
    if (outcome === "permanent" && !resolved.candidateNotStarted) {
      failureLogFields = {
        ...failureLogFields,
        ...(await this.finishYieldedPredecessorStops(claim, "wait")),
      };
    }
    const stagedWithdrawalCheck: "override" | "retire" | undefined =
      outcome === "permanent" &&
      isCandidateDeployment(claim) &&
      this.credentialDeploymentProxy?.requiresRuntimeRetirementForWithdrawal === true &&
      resolved.retirement === undefined
        ? expired || resolved.outcome === "retry"
          ? "override"
          : "retire"
        : undefined;
    const transition = await this.commitRevisionTransition(
      claim,
      resolved,
      refusedStopRecheckMs,
      // A blocked activation or unpublished candidate with a staged withdrawal must read
      // pending withdrawals under admission's locks in the transaction that records failure.
      stagedWithdrawalCheck,
    );
    await this.finishRevisionTransition(
      claim,
      transition,
      (transition.kind === "attempt-recorded" ? transition.resolved : undefined) ?? resolved,
      outcome,
      failureLogFields,
    );
  }

  private async finishRevisionTransition(
    claim: ClaimedWork,
    transition: RevisionTransition,
    resolved: RevisionDispatchResult,
    outcome: Outcome,
    failureLogFields?: Readonly<Record<string, string | number>>,
  ): Promise<void> {
    if (transition.kind === "network-refused") {
      // Finish outside the admission locks so normal failed-candidate teardown can run.
      await this.finalizeRevision(claim, {
        outcome: "permanent",
        code: "SANDBOX_POLICY_CEILING_CHANGED",
      });
      return;
    }
    if (transition.kind === "stopped") {
      const stoppedCandidate = transition.revision;
      await this.closeRevisionCredentials(claim, stoppedCandidate);
      try {
        await this.stopYieldingDrain(claim, stoppedCandidate);
      } catch (error) {
        // Nothing was committed for this claim: the next pass repeats the stop as a stopped
        // Agent's revision.
        if (!(error instanceof ComputeStopYieldedError)) {
          throw error;
        }
        await this.finalizeRevision(claim, { outcome: "pending", code: "AGENT_STOP_YIELDED" });
        return;
      }
      await this.completeStoppedRevisionWork(claim, stoppedCandidate, "REVISION_STOPPED");
      return;
    }
    this.passOutcome =
      transition.kind === "retry" ? this.outcomeWithAttemptLimit(claim, "retry") : outcome;
    if (
      transition.kind === "attempt-recorded" &&
      outcome === "permanent" &&
      isCandidateDeployment(claim)
    ) {
      try {
        await this.harnessExposureSweep.enqueueFailedCandidate(claim);
      } catch {
        // The failure is committed; the next start lists the candidate from its deployment.
      }
    }
    if (transition.kind === "published") {
      const activated = transition.revision;
      const compute = this.compute;
      let retiredPredecessors: readonly Readonly<AgentRevision>[];
      try {
        const current = await this.state.read((view) =>
          view.agents.findAgent(claim.namespaceId, claim.agentId!),
        );
        if (current?.desiredRuntimeState !== "running") {
          await this.closeRevisionCredentials(claim, activated);
          await this.stopYieldingDrain(claim, activated);
          await this.retireEarlierRevisions(claim, activated);
          await this.completeStoppedRevisionWork(claim, activated, "REVISION_STOPPED");
          return;
        }
        if (this.shouldActivateAfterCommit(compute)) {
          let preparedSourceIds = resolved.preparedSourceIds;
          if (activated.repositoryCredentials !== undefined) {
            const ids = await this.assertCurrentRepositoryAuthority(claim, activated);
            if (ids !== undefined) {
              preparedSourceIds = mergeSourceIds(preparedSourceIds, ids);
            }
          }
          await this.withClaimHeartbeat(claim, async (signal) => {
            if (activated.credentialDeployment !== undefined) {
              const authorized = await this.authorizedCredentialDeployment(
                claim,
                activated,
                signal,
                true,
              );
              preparedSourceIds = mergeSourceIds(preparedSourceIds, authorized.sources.keys());
            }
            await this.stagedRevision(
              claim,
              "activateRevision",
              activated,
              signal,
              resolved.context,
              preparedSourceIds,
              true,
            );
          });
        }
        await this.assertRepositoryGitMaterial(claim, activated);
        retiredPredecessors = await this.retireEarlierRevisions(claim, activated);
      } catch (error) {
        if (error instanceof WorkClaimLostError) {
          throw error;
        }
        if (error instanceof CredentialDeploymentAuthorizationError) {
          await this.finalizeRevision(claim, error.denial);
          return;
        }
        if (error instanceof RepositoryCredentialAuthorityError) {
          await this.finalizeRevision(
            claim,
            repositoryFailure(error),
            computeCleanupLogFields(error),
          );
          return;
        }
        if (error instanceof ComputeStopYieldedError) {
          // The Agent stopped after activation and its stop yielded: the next pass repeats it as
          // the stopped Agent's active revision, then retires the earlier ones.
          await this.finalizeRevision(
            claim,
            { outcome: "pending", code: "AGENT_STOP_YIELDED" },
            computeCleanupLogFields(error),
          );
          return;
        }
        if (error instanceof CredentialDeploymentFailedError) {
          await this.finalizeRevision(
            claim,
            this.failedCredentialResult(claim, error, activated),
            revisionFailureLogFields(error),
          );
          return;
        }
        await this.finalizeRevision(
          claim,
          error instanceof ActivationFailedError ||
            error instanceof KubernetesSecretWriteForbiddenError ||
            error instanceof RevisionSnapshotConflict ||
            error instanceof RevisionGatewayConfigurationError
            ? { outcome: "permanent", code: error.code }
            : activationPendingResult(error),
          revisionFailureLogFields(error),
        );
        return;
      }
      await this.completeActivatedRevision(
        claim,
        resolved.code === "CREDENTIAL_ACTIVATION_PENDING"
          ? { ...resolved, code: "REVISION_ACTIVATED" }
          : resolved,
        retiredPredecessors,
      );
      return;
    }
    let stopYields: number | undefined;
    if (resolved.outcome === "pending" && isStopYieldedCode(resolved.code)) {
      stopYields = this.recordStopYield(claim, resolved.code);
      if (stopYields === undefined) {
        return;
      }
    } else {
      stopYields = this.stopYields.count(claim.idempotencyKey);
    }
    // Report the retry actually committed when publication was refused.
    this.emitRevisionCompletion(
      claim,
      transition.kind === "retry" ? { outcome: "retry", code: transition.code } : resolved,
      stopYields,
      failureLogFields,
    );
  }

  private emitRevisionCompletion(
    claim: ClaimedWork,
    result: Pick<RevisionDispatchResult, "outcome" | "code">,
    stopYields: number | undefined,
    failureLogFields?: Readonly<Record<string, string | number>>,
  ): void {
    this.emit({
      event: "worker.completed",
      ...agentWorkLogFields(claim),
      revisionId: claim.revisionId,
      result: result.outcome,
      outcome: result.outcome,
      code: result.code,
      ...failureLogFields,
      ...this.deployTimingFields(claim),
      ...stopYieldsField(stopYields),
    });
  }

  private revisionQueueOptions(revision?: Readonly<AgentRevision>, readCommitted = false) {
    // The heartbeat runs before the Namespace and Agent locks. A withdrawal
    // that commits during that wait can insert work without changing those rows.
    // Read its marker after the lock, even on Repeatable Read pools.
    return readCommitted ||
      (revision && needsNetworkAuthority(revision)) ||
      (this.repositoryAdmission?.live && revision?.repositoryCredentials)
      ? { ...this.queueOptions, readCommitted: true }
      : this.queueOptions;
  }

  // Register the terminal key under the live claim before failing it. Generic repository
  // cleanup then sees retirement, keeps any finite removal and still closes sessions.
  private enqueueFailedRevisionRetirement(
    queue: Pick<PostgresWorkQueue, "enqueueRepositoryCleanup">,
    claim: ClaimedWork,
  ) {
    return queue.enqueueRepositoryCleanup(
      claim,
      {
        namespaceId: claim.namespaceId,
        agentId: claim.agentId!,
        revisionId: claim.revisionId!,
      },
      "failed-preparation",
    );
  }

  private commitRevisionTransition(
    claim: ClaimedWork,
    observed: RevisionDispatchResult,
    refusedStopRecheckMs: number | undefined,
    stagedWithdrawalCheck?: "override" | "retire",
  ): Promise<RevisionTransition> {
    // A concurrent draft save can update the Agent while retirement waits for its lock.
    // Keep the observed credential failure even on pools that default to Repeatable Read.
    const options = this.revisionQueueOptions(
      observed.revision,
      stagedWithdrawalCheck !== undefined || observed.retirement === "credential",
    );
    return this.state.transactWithQueue(async (unit, queue) => {
      let resolved = observed;
      requireClaimRenewal(await queue.heartbeat(claim));
      if (resolved.supersededBy !== undefined && resolved.outcome === "success") {
        const revision = await unit.revisions.findRevision(
          claim.namespaceId,
          claim.agentId!,
          claim.revisionId!,
        );
        if (revision?.repositoryCredentials !== undefined) {
          await queue.enqueueRepositoryCleanup(
            claim,
            {
              namespaceId: revision.namespaceId,
              agentId: revision.agentId,
              revisionId: revision.id,
            },
            "terminal-runtime",
          );
        }
        if (resolved.candidateStopped) {
          await this.appendPlatformCleanup(unit, claim, revision);
        }
        await this.appendRevisionSuperseded(unit, claim, resolved.supersededBy);
      } else if (resolved.revision !== undefined && resolved.outcome === "success") {
        if (!(await holdNetworkAuthority(unit, resolved.revision))) {
          return { kind: "network-refused" };
        }
        const current = await this.lockClaimAgent(unit, claim);
        if (
          current !== undefined &&
          current.servicePrincipalId === resolved.revision.servicePrincipalId &&
          current.activeRevisionId === resolved.expectedActiveRevisionId
        ) {
          if (current.desiredRuntimeState !== "running") {
            return { kind: "stopped", revision: resolved.revision };
          }
          // Revocation serializes on this same Agent lock. Publishing a queued
          // revision must lose even when an administrator has already restored access.
          if (
            this.repositoryAdmission?.live &&
            resolved.revision.repositoryCredentials &&
            (await unit.operations.findWork(repositoryRemovalWorkKey(resolved.revision.id)))
          ) {
            const code = "REPOSITORY_BINDING_UNAVAILABLE";
            await queue.retry(claim, { code });
            return { kind: "retry", code };
          }
          const activeAgent = await unit.agents.compareAndSetActiveRevision(
            claim.namespaceId,
            current.id,
            resolved.expectedActiveRevisionId,
            resolved.revision.id,
          );
          if (activeAgent !== undefined) {
            if (resolved.previous?.platform?.length && !resolved.revision.platform?.length) {
              // After commit, previous is the candidate itself. Persist its
              // identity in the same transaction as the pointer so a crash
              // cannot turn an unfinished detach into an ordinary repair.
              const saved = await unit.agents.platformState(claim.namespaceId, current.id);
              await unit.agents.savePlatformState(claim.namespaceId, current.id, {
                ...saved,
                publishedDetach: resolved.revision.id,
              });
            }
            return { kind: "published", revision: resolved.revision };
          }
        }
        const code = "ACTIVE_REVISION_CHANGED";
        await queue.retry(claim, { code });
        return { kind: "retry", code };
      } else if (
        resolved.decision !== undefined ||
        (resolved.code === "ACTOR_REVOKED" && resolved.authorization !== undefined)
      ) {
        await this.appendRevisionDenial(unit, claim, resolved);
      }

      if (resolved.outcome === "success") {
        await queue.complete(claim, {
          code: resolved.code,
          ...(resolved.candidateStopped && { candidateStopped: true }),
          ...(resolved.resultData === undefined ? {} : { resultData: resolved.resultData }),
        });
      } else if (resolved.refusedCandidate !== undefined) {
        // Every deferral is recorded, so `lastAttempt.at` shows the stop is still retried; the
        // backoff bounds them to one per few minutes.
        await queue.defer(
          claim,
          {
            code: resolved.code,
            refusal: resolved.refusedCandidate,
            ...(resolved.refusedStopYielded === true ? { stopYielded: true } : {}),
          },
          { delayMs: refusedStopRecheckMs!, repeatEvidence: true },
        );
      } else if (resolved.outcome === "pending") {
        const ageMs = this.workAgeMs(claim);
        await queue.defer(
          claim,
          { code: resolved.code },
          // A transient dependency failure is rechecked on the readiness cadence:
          // like an unready runtime, it waits for convergence, not for a fix.
          isStopYieldedCode(resolved.code)
            ? { delayMs: this.stopYieldRecheckMs(claim) }
            : resolved.dependencyFailure !== undefined ||
                REVISION_READINESS_CODES.has(resolved.code)
              ? { delayMs: revisionReadinessRecheckMs(ageMs) }
              : {},
        );
      } else if (resolved.outcome === "permanent" || claim.attemptCount >= this.maxAttempts) {
        if (stagedWithdrawalCheck !== undefined) {
          // The withdrawal API takes the same locks: a withdrawal either commits before this
          // read and is named and retired here, or waits until the failure is recorded.
          const candidate = await this.lockCandidateWithdrawalRevision(unit, queue, claim);
          const withdrawn =
            candidate && (await this.withdrawnActivationFailure(unit, candidate.revision));
          if (withdrawn) {
            resolved =
              stagedWithdrawalCheck === "override"
                ? { outcome: "permanent", ...withdrawn }
                : {
                    ...resolved,
                    ...(withdrawn.retirement === undefined
                      ? {}
                      : { retirement: withdrawn.retirement }),
                  };
          }
        }
        if (resolved.retirement !== undefined) {
          await this.enqueueFailedRevisionRetirement(queue, claim);
        } else if (isCandidateDeployment(claim)) {
          // Commit a durable release obligation with every terminal Platform
          // failure, including held startups, timeouts and exhausted retries.
          const candidate = await this.lockCandidateWithdrawalRevision(unit, queue, claim);
          if (
            candidate &&
            (await this.platformCandidate(unit, candidate.agent, candidate.revision))
          ) {
            await this.recordPlatformWithdrawal(unit, claim, candidate.revision);
          }
        }
        await queue.fail(
          claim,
          {
            code: resolved.code,
            ...(resolved.data === undefined ? {} : { data: resolved.data }),
          },
          {
            ...(resolved.candidateNotStarted ? { candidateNotStarted: true } : {}),
            ...(resolved.candidateStopped ? { candidateStopped: true } : {}),
          },
        );
      } else {
        await queue.retry(claim, {
          code: resolved.code,
        });
      }
      return { kind: "attempt-recorded", ...(resolved === observed ? {} : { resolved }) };
    }, options);
  }

  /**
   * A deployment whose predecessor stop yielded (PREDECESSOR_STOP_YIELDED) already removed the
   * serving revision's Gateway; only its drain and the Harness deletion were left to a later pass.
   * Before such work ends in failure (a refusal, exhausted attempts, the deadline), superseded or
   * stopped, it finishes that stop, so the predecessor ends stopped, as when the stop never
   * yielded, rather than keeping its Harness and workspace with nothing left to stop it (findings
   * 1090, 1109). A failure finishes it with the full bounded wait (`drain` "wait"); a superseded
   * or stopped pass may still yield.
   * Work that never yielded its predecessor stop leaves the serving revision alone. A stop that
   * still fails is logged as `predecessorStop` and the result is published anyway, unless
   * `failures` is "throw": a stopped Agent's revision pass retries it instead (finding 1109).
   */
  private async finishYieldedPredecessorStops(
    claim: ClaimedWork,
    drain: "yield" | "wait" = "wait",
    failures: "log" | "throw" = "log",
  ): Promise<Readonly<Record<string, string | number>>> {
    if (
      claim.agentId === undefined ||
      claim.revisionId === undefined ||
      claim.namespaceTarget !== undefined ||
      claim.agentTarget !== undefined ||
      (await this.queue.findWorkAttempt(claim.idempotencyKey, "PREDECESSOR_STOP_YIELDED")) ===
        undefined
    ) {
      return {};
    }
    // This rare recovery decodes every revision up front, outside the try below: an unreadable
    // one fails the pass rather than being logged as a predecessor stop failure.
    const revisions = await this.state.read((view) =>
      view.revisions.listRevisions(claim.namespaceId, claim.agentId!),
    );
    const revision = revisions.find((candidate) => candidate.id === claim.revisionId);
    if (revision === undefined || this.compute.requiresStoppedPredecessors?.(revision) !== true) {
      return {};
    }
    try {
      await this.stopPredecessors(
        claim,
        revisions.filter((candidate) => candidate.revision < revision.revision),
        undefined,
        drain,
        async (listed) => revisions.find((candidate) => candidate.id === listed.id),
      );
      return {};
    } catch (error) {
      if (
        failures === "throw" ||
        error instanceof WorkClaimLostError ||
        error instanceof ComputeStopYieldedError
      ) {
        throw error;
      }
      return { predecessorStop: revisionFailureLogFields(error).cause ?? "Error" };
    }
  }

  /**
   * Exclusive replacement stops every predecessor before a candidate's first pass, so a
   * candidate that a later pass refuses (for example after its actor lost `deploy`) would be
   * the only runtime left, serving a deployment OCC rejected while the recorded active revision
   * has no workload (finding 990). Without an active revision, any Compute's candidate is the
   * Agent's only runtime too: a refused first embedded deployment on Kubernetes kept its Gateway
   * Pod with its model key, secret environment and private state until a later deployment, stop
   * or delete (finding 1016). Stop it under the live claim before the failure is published, so
   * the Agent is unavailable until a new revision activates. A refused active revision is left
   * alone: its workload is the one recorded, and active maintenance owns it.
   */
  private async stopRefusedCandidate(claim: ClaimedWork, refusal: string): Promise<boolean> {
    const compute = this.compute;
    // Only the deployment's own work can leave a candidate serving: maintenance exists only for
    // revisions that activated, and their retirement already stopped them.
    if (
      claim.agentId === undefined ||
      claim.revisionId === undefined ||
      claim.namespaceTarget !== undefined ||
      claim.agentTarget !== undefined ||
      claim.idempotencyKey !== `agent_revision:${claim.revisionId}:reconcile`
    ) {
      return false;
    }
    const { namespace, agent, revision } = await this.state.read(async (view) => ({
      namespace: await view.namespaces.findNamespace(claim.namespaceId),
      agent: await view.agents.findAgent(claim.namespaceId, claim.agentId!),
      revision: await view.revisions.findRevision(
        claim.namespaceId,
        claim.agentId!,
        claim.revisionId!,
      ),
    }));
    if (
      namespace === undefined ||
      agent === undefined ||
      revision === undefined ||
      namespace.status !== "ready" ||
      revision.namespaceId !== namespace.id ||
      revision.agentId !== agent.id ||
      revision.servicePrincipalId !== agent.servicePrincipalId ||
      revision.compute.id !== compute.id ||
      revision.compute.implementation !== compute.implementation ||
      agent.activeRevisionId === revision.id
    ) {
      return false;
    }
    if (compute.requiresStoppedPredecessors?.(revision) !== true) {
      // The active revision can still use resources shared with the candidate.
      // Leave cleanup to the next deployment, stop or delete.
      if (agent.activeRevisionId !== undefined) {
        return false;
      }
      // Only a candidate Compute prepared can have a runtime: this pass prepared it, or an
      // earlier pass that recorded evidence may have (stopping an unprepared one is idempotent).
      // A refusal decided before the work's first preparation leaves Compute untouched.
      if (
        this.preparedThisPass !== revision.id &&
        this.refusalWait?.idempotencyKey !== claim.idempotencyKey &&
        (await this.queue.findWorkAttempt(claim.idempotencyKey)) === undefined
      ) {
        return false;
      }
    }
    const started = Date.now();
    try {
      if (compute.bindAgent !== undefined) {
        await this.withClaimHeartbeat(claim, async () => {
          await compute.bindAgent!({ namespace, agent });
        });
      }
      await this.closeRevisionCredentials(claim, revision);
      // Its Pod-termination waits end when other Work is waiting; the stop then waits like a
      // failed one, for as long as it ran, and the next pass repeats it (finding 1022).
      await this.withClaimHeartbeat(claim, () =>
        withYieldingComputeStop(() => compute.stopRevision(revision)),
      );
      await this.retireRevisionCredentials(claim, revision);
    } catch (error) {
      if (error instanceof WorkClaimLostError) {
        // A graceful shutdown aborts a slow stop (a Pod-termination wait) like a lost claim.
        // While the lease holds, the pass waits on the stop instead, so a restart during the
        // first stop, before any wait evidence, neither spends an attempt nor leaves the refusal
        // unrecorded (finding 1021). The interrupted stop's duration lengthens the recheck like a
        // failed stop's, so the next controller does not repeat a blocking stop within seconds
        // (finding 1022). A lease that already ran out still loses the claim when the deferral
        // commits.
        if (!this.stopping) {
          throw error;
        }
        // Its log names the shutdown, not a lost claim.
        const stopping = new Error("The controller stopped during the refused candidate's stop.", {
          cause: error,
        });
        stopping.name = "WorkerStopping";
        // Capped so a rollout during a long Gateway drain rechecks within the backoff's maximum.
        throw new RefusedCandidateStopError(
          refusal,
          Math.min(
            Date.now() - started,
            REFUSED_CANDIDATE_STOP_RECHECK_MAX_MS / REFUSED_CANDIDATE_STOP_DURATION_FACTOR,
          ),
          stopping,
        );
      }
      throw new RefusedCandidateStopError(refusal, Date.now() - started, error);
    }
    // Like a swept predecessor, the next deployment need not stop it again within a lease.
    this.recordStopped(revision.id, this.leaseDurationMs);
    return true;
  }

  /**
   * Records the refusal this deployment pass waits to publish, if its work's latest evidence is a
   * stop wait. An active revision has none: its refused stop never runs.
   */
  private async readRefusalWait(
    claim: ClaimedWork,
    agent: Readonly<Agent>,
    revisionId: string,
  ): Promise<void> {
    if (
      claim.idempotencyKey !== `agent_revision:${revisionId}:reconcile` ||
      agent.activeRevisionId === revisionId
    ) {
      return;
    }
    const latest = await this.queue.findWorkAttempt(claim.idempotencyKey);
    // Deferral can refund the attempt count. Require the original schedule
    // and absence of prior work evidence as well as the first claim's count.
    if (
      latest === undefined &&
      claim.attemptCount === 1 &&
      claim.availableAt.getTime() <= claim.createdAt.getTime()
    ) {
      this.untouchedCandidate = claim;
    }
    if (
      latest?.refusal !== undefined &&
      (latest.code === "REFUSED_CANDIDATE_STOP_PENDING" || latest.code === "LEASE_EXPIRED")
    ) {
      this.refusalWait = { idempotencyKey: claim.idempotencyKey, refusal: latest.refusal };
    }
  }

  /**
   * After an error in the pass's first reads (its resources or `readRefusalWait`), reads the
   * stored refusal again, so the pass retries the wait's stop like any later failure. Recorded as
   * an ordinary retry instead, the error spent an attempt and its evidence ended the wait: the
   * next pass prepared the candidate again, and at the attempt limit the work failed with the
   * candidate running and the refusal lost (finding 1041). If this read fails too, the error
   * leaves the claim to lease recovery, which keeps a stored wait and refunds its attempt. An
   * invalid row (a ScopeViolationError, or persisted state its reader cannot decode) cannot
   * recover by itself, so it stays a retry that the attempt limit ends instead of a wait repeated
   * forever (finding 1801). After one, the wait is kept only if the stop can still read its
   * Namespace, Agent and revision: an unreadable active revision alone does not block the stop.
   */
  private async rereadRefusalWait(
    claim: ClaimedWork,
    agent: Readonly<Agent> | undefined,
    error: unknown,
  ): Promise<void> {
    const { agentId, revisionId } = claim;
    if (
      agentId === undefined ||
      revisionId === undefined ||
      claim.idempotencyKey !== `agent_revision:${revisionId}:reconcile`
    ) {
      return;
    }
    try {
      const current = await this.state.read(async (view) => {
        if (unrecoverableRead(error)) {
          // The rows `stopRefusedCandidate` reads.
          await view.namespaces.findNamespace(claim.namespaceId);
          await view.revisions.findRevision(claim.namespaceId, agentId, revisionId);
        }
        return agent ?? view.agents.findAgent(claim.namespaceId, agentId);
      });
      if (current !== undefined) {
        await this.readRefusalWait(claim, current, revisionId);
      }
    } catch (reread) {
      if (reread instanceof WorkClaimLostError) {
        throw reread;
      }
      if (unrecoverableRead(reread) || unrecoverableRead(error)) {
        return;
      }
      // The run loop's own log names no work.
      this.emit({
        event: "worker.error",
        code: "WORKER_UNAVAILABLE",
        ...workLogFields(claim),
        ...revisionFailureLogFields(error),
      });
      throw error;
    }
  }

  /** The permanent result that publishes a stored refusal once its candidate is stopped. */
  private storedRefusalResult(refusal: string): RevisionDispatchResult {
    return refusal === "CONVERGENCE_DEADLINE_EXCEEDED"
      ? {
          outcome: "permanent",
          code: refusal,
          data: convergenceDeadlineResultData(this.convergenceTimeoutMs, undefined),
        }
      : { outcome: "permanent", code: refusal };
  }

  /**
   * The recheck after this work's next unfinished refused-candidate stop: the readiness cadence,
   * doubled for each earlier consecutive failure up to REFUSED_CANDIDATE_STOP_RECHECK_MAX_MS, and
   * at least REFUSED_CANDIDATE_STOP_DURATION_FACTOR times as long as the stop took. The
   * earlier failures are counted from the work's evidence, so a restart keeps the backoff
   * (finding 1022); if that read fails, the backoff starts again. A stop that yielded to other
   * Work is not a failure, so a busy queue does not double it (finding 1025).
   */
  private async refusedStopRecheckMs(claim: ClaimedWork, stopMs: number): Promise<number> {
    const earlier = await this.queue.countRefusedStopWaits(claim.idempotencyKey).catch(() => 0);
    return Math.max(
      Math.min(
        REFUSED_CANDIDATE_STOP_RECHECK_MAX_MS,
        revisionReadinessRecheckMs(this.workAgeMs(claim)) * 2 ** Math.min(earlier, 20),
      ),
      Math.ceil(Math.max(0, stopMs) * REFUSED_CANDIDATE_STOP_DURATION_FACTOR),
    );
  }

  // Finite removal has its own durable supervision. A due ordinary maintenance
  // claim must not turn stopped intent (including a denied Stop) into runtime retirement.
  private async yieldRemovedRevisionMaintenance(
    claim: ClaimedWork,
    revision: Readonly<AgentRevision>,
  ): Promise<boolean> {
    if (!revision.repositoryCredentials || revision.repositoryCredentials.standingApprovalId) {
      return false;
    }
    const outcome = await this.state.transactWithQueue(async (unit, queue) => {
      requireClaimRenewal(await queue.heartbeat(claim));
      const agent = await this.lockClaimAgent(unit, claim);
      if (
        agent?.status !== "active" ||
        agent.activeRevisionId !== revision.id ||
        agent.servicePrincipalId !== revision.servicePrincipalId
      ) {
        return undefined;
      }
      const disposition = await queue.repositoryExpiryState({
        namespaceId: revision.namespaceId,
        agentId: revision.agentId,
        revisionId: revision.id,
      });
      if (disposition !== "removal" && disposition !== "retiring") {
        return undefined;
      }
      // Intent may have returned to running since the stopped snapshot. The same
      // durable owner still supervises removal; never drain from that stale snapshot.
      // Neither complete nor replace the removal/terminal row: its owner keeps
      // detachment, authority checks, and any irrevocable shutdown obligation.
      if (disposition === "removal") {
        // A completed cleanup may have relied on this pending maintenance row.
        // Retain it for a fresh dispatch instead of discarding the last supervisor.
        await queue.defer(
          claim,
          { code: "REPOSITORY_CLEANUP_PENDING" },
          { delayMs: this.repositoryCleanupRetryMs },
        );
        return "pending" as const;
      }
      await queue.complete(claim, { code: "REVISION_MAINTENANCE_SUPERSEDED" });
      return "success" as const;
    }, this.revisionQueueOptions(revision));
    if (outcome !== undefined) {
      this.passOutcome = outcome;
      this.emit({
        event: "worker.completed",
        ...agentWorkLogFields(claim),
        revisionId: revision.id,
        outcome,
        code:
          outcome === "pending" ? "REPOSITORY_CLEANUP_PENDING" : "REVISION_MAINTENANCE_SUPERSEDED",
      });
    }
    return outcome !== undefined;
  }

  private async completeStoppedRevisionWork(
    claim: ClaimedWork,
    revision: Readonly<AgentRevision>,
    code: string,
  ): Promise<void> {
    await this.closeRevisionCredentials(claim, revision);
    await this.state.transactWithQueue(async (_unit, queue) => {
      requireClaimRenewal(await queue.heartbeat(claim));
      await queue.complete(claim, { code });
    }, this.queueOptions);
    this.passOutcome = "success";
    this.emit({
      event: "worker.completed",
      ...agentWorkLogFields(claim),
      revisionId: revision.id,
      result: "success",
      outcome: "success",
      code,
      ...this.deployTimingFields(claim),
      ...stopYieldsField(this.stopYields.count(claim.idempotencyKey)),
    });
  }

  private async retireEarlierRevisions(
    claim: ClaimedWork,
    revision: Readonly<AgentRevision>,
  ): Promise<readonly Readonly<AgentRevision>[]> {
    const earlier = await this.state.read(async (view) =>
      (await view.revisions.listRevisions(revision.namespaceId, revision.agentId)).filter(
        (candidate) => candidate.revision < revision.revision,
      ),
    );
    for (const previous of earlier) {
      await this.closeRevisionCredentials(claim, previous);
      await this.withClaimHeartbeat(claim, () => this.compute.retireRevision(previous));
      await this.retireRevisionCredentials(claim, previous);
    }
    return earlier;
  }

  private async completeActivatedRevision(
    claim: ClaimedWork,
    result: RevisionDispatchResult,
    retiredPredecessors: readonly Readonly<AgentRevision>[] = [],
  ): Promise<void> {
    const revision = result.revision;
    if (revision === undefined) {
      throw new Error("The activated Agent revision is unavailable.");
    }
    const settlePredecessorWithdrawals = this.retiredWithdrawalsSettlement(retiredPredecessors);
    const transition = await this.state.transactWithQueue(
      async (unit, queue) => {
        requireClaimRenewal(await queue.heartbeat(claim));
        const agent = await this.lockClaimAgent(unit, claim);
        if (
          agent === undefined ||
          agent.id !== revision.agentId ||
          agent.servicePrincipalId !== revision.servicePrincipalId ||
          agent.activeRevisionId !== revision.id
        ) {
          await queue.retry(claim, { code: "ACTIVE_REVISION_CHANGED" });
          return "active-revision-changed" as const;
        }
        // Activation has completed under this claim. A later stop waits for its
        // acknowledgement instead of making this work repeat the stop itself.
        const repositoryWithdrawal = await queue.repositoryExpiryState({
          namespaceId: revision.namespaceId,
          agentId: revision.agentId,
          revisionId: revision.id,
        });
        if (
          repositoryWithdrawal === "retiring" ||
          (!isCandidateDeployment(claim) && repositoryWithdrawal === "removal")
        ) {
          // Maintenance observed the old Git admission. Its next pass must supervise withdrawal.
          // An original deployment reaching this method has already completed activation and
          // predecessor retirement; its completion does not consume the separate removal work.
          await queue.defer(claim, { code: "REPOSITORY_WITHDRAWAL_UNCONFIRMED" });
          return "withdrawal-pending" as const;
        }
        const setup = await unit.workspaceSetups.find(revision.namespaceId, revision.agentId);
        if (setup !== undefined && !setup.completed) {
          await unit.workspaceSetups.complete(revision.namespaceId, revision.agentId, setup.id);
        }
        await this.appendRevisionObservation(unit, claim, result);
        if (
          result.previous?.platform?.length &&
          !this.compute.requiresStoppedPredecessors?.(revision)
        ) {
          await this.appendPlatformCleanup(unit, claim, result.previous);
        }
        // Admission may have recorded a late withdrawal on a retired predecessor while this
        // transaction waited for the Namespace lock. Settle under the Namespace and Agent locks
        // (with a Read Committed snapshot) before completing activation.
        await settlePredecessorWithdrawals?.(unit, claim);
        if (isCandidateDeployment(claim)) {
          await this.queueActivatedRevisionWithdrawal(unit, revision);
        }
        await queue.complete(claim, {
          code: result.code,
          ...(result.resultData === undefined ? {} : { resultData: result.resultData }),
        });
        // Removal owns follow-through if Stop or deletion intervenes. Without it,
        // preserve maintenance: a later deployment can supersede Stop without replacing
        // this active revision, leaving no other owner to resume its observation.
        if (
          this.revisionMaintenanceInterval(revision) !== undefined &&
          (repositoryWithdrawal !== "removal" ||
            (agent.status === "active" &&
              agent.desiredRuntimeState === "running" &&
              (await unit.namespaces.findNamespace(claim.namespaceId))?.status === "ready"))
        ) {
          await this.enqueueMaintenance(queue, claim, revision);
        }
        return "completed" as const;
      },
      this.revisionQueueOptions(revision, settlePredecessorWithdrawals !== undefined),
    );
    if (transition === "withdrawal-pending") {
      this.passOutcome = "pending";
      this.emit({
        event: "worker.completed",
        ...agentWorkLogFields(claim),
        revisionId: claim.revisionId,
        result: "pending",
        outcome: "pending",
        code: "REPOSITORY_WITHDRAWAL_UNCONFIRMED",
      });
      return;
    }
    if (transition === "active-revision-changed") {
      this.passOutcome = this.outcomeWithAttemptLimit(claim, "retry");
      this.emitRevisionCompletion(
        claim,
        { outcome: "retry", code: "ACTIVE_REVISION_CHANGED" },
        this.stopYields.count(claim.idempotencyKey),
      );
      return;
    }
    this.passOutcome = result.outcome;
    // Original admission time survives queue waits and retries. Maintenance and
    // superseded work must not count as additional successful deployments.
    if (claim.idempotencyKey === `agent_revision:${revision.id}:reconcile`) {
      this.metrics?.observeAgentOperation("deploy", this.workAgeMs(claim) / 1000);
    }
    this.emitRevisionCompletion(claim, result, this.stopYields.count(claim.idempotencyKey));
  }

  private async finalizeActiveRevision(
    claim: ClaimedWork,
    revision: Readonly<AgentRevision>,
    code: string,
    runtimeFailure?: RuntimeFailureEvidence,
    failure: {
      readonly dependencyFailure?: TransientDependencyError;
      readonly failureLogFields?: Readonly<Record<string, string | number>>;
    } = {},
  ): Promise<void> {
    if (
      this.revisionMaintenanceInterval(revision) === undefined ||
      !new RegExp(`^agent_revision:${revision.id}:maintenance:(0|[1-9][0-9]*)$`).test(
        claim.idempotencyKey,
      )
    ) {
      await this.finalizeRevision(
        claim,
        {
          outcome: "pending",
          code,
          ...(runtimeFailure === undefined ? {} : { data: { runtimeFailure } }),
          ...(failure.dependencyFailure === undefined
            ? {}
            : { dependencyFailure: failure.dependencyFailure }),
        },
        failure.failureLogFields,
      );
      return;
    }
    if (revision.repositoryCredentials !== undefined) {
      try {
        await this.assertCurrentRepositoryAuthority(claim, revision);
      } catch (error) {
        if (error instanceof WorkClaimLostError) {
          throw error;
        }
        if (error instanceof RepositoryCredentialAuthorityError) {
          await this.finalizeRevision(claim, repositoryFailure(error));
          return;
        }
        throw error;
      }
    }
    const superseded = await this.state.transactWithQueue(async (unit, queue) => {
      requireClaimRenewal(await queue.heartbeat(claim));
      const agent = await this.lockClaimAgent(unit, claim);
      if (
        agent === undefined ||
        agent.servicePrincipalId !== revision.servicePrincipalId ||
        agent.activeRevisionId !== revision.id ||
        agent.desiredRuntimeState !== "running"
      ) {
        await queue.complete(claim);
        return true;
      }
      if (revision.repositoryCredentials !== undefined && !this.repositoryAdmission?.live) {
        this.repositoryCredentials.validate(revision);
      }
      // Keep each failed observation bounded without permanently abandoning
      // an authorized active runtime after one prolonged backend outage.
      await queue.fail(claim, { code }, { continuingRevision: true });
      await this.enqueueMaintenance(queue, claim, revision);
      return false;
    }, this.queueOptions);
    this.passOutcome = superseded ? "success" : "permanent";
    this.emit({
      event: "worker.completed",
      ...agentWorkLogFields(claim),
      revisionId: claim.revisionId,
      result: "pending",
      outcome: "pending",
      code,
      ...failure.failureLogFields,
      ...(runtimeFailure === undefined
        ? {}
        : { failure: recognizedRuntimeFailureValues(runtimeFailure).code }),
      ...stopYieldsField(this.stopYields.count(claim.idempotencyKey)),
    });
  }

  // A dependency outage that outlasts one maintenance claim's retries must not
  // retire the authorized active runtime. Fail only this bounded claim and keep
  // the maintenance chain, as finalizeActiveRevision does for failed
  // observations. The queue still refuses continuation past the credential
  // deadline, and the next pass re-checks authority before any new material.
  // The same holds for a deployment that already published the active pointer
  // (for example one recovered after its lease expired): its last retry fails
  // the deployment without retiring the runtime it activated, unless it is a new
  // Agent's native version without its first Git token (finding 2425).
  private async continueExhaustedActiveRevision(
    claim: ClaimedWork,
    code: string,
    failureLogFields?: Readonly<Record<string, string | number>>,
  ): Promise<boolean> {
    const revisionId = claim.revisionId;
    if (
      claim.agentId === undefined ||
      revisionId === undefined ||
      claim.namespaceTarget !== undefined
    ) {
      return false;
    }
    const maintenance = new RegExp(
      `^agent_revision:${revisionId}:maintenance:(0|[1-9][0-9]*)$`,
    ).test(claim.idempotencyKey);
    if (!maintenance && claim.idempotencyKey !== `agent_revision:${revisionId}:reconcile`) {
      return false;
    }
    // Read outside the locks; an unreadable state counts as no token.
    const material = this.repositoryGitMaterial;
    const gitReady =
      maintenance ||
      material === undefined ||
      (await material(revisionId).then(
        (state) => state === "ready",
        () => false,
      ));
    const checkStagedWithdrawal =
      !maintenance &&
      this.credentialDeploymentProxy?.requiresRuntimeRetirementForWithdrawal === true;
    const options = this.revisionQueueOptions(undefined, checkStagedWithdrawal);
    const settled = await this.state.transactWithQueue<
      | { readonly kind: "none" | "continued" }
      | { readonly kind: "withdrawn"; readonly code: string }
    >(async (unit, queue) => {
      const continuing = await this.lockContinuingRevision(unit, queue, claim);
      if (
        continuing === undefined ||
        // A published Platform deployment still needs successful activation.
        // Exhaustion of its original claim must transfer cleanup with failure.
        (!maintenance &&
          (await this.platformCandidate(unit, continuing.agent, continuing.revision))) ||
        (maintenance && this.revisionMaintenanceInterval(continuing.revision) === undefined) ||
        // Owner decision 2026-10-28: a new Agent with no Git access fails; only an existing
        // Agent keeps a version that has none.
        (!gitReady &&
          this.gatesRepositoryGitMaterial(claim, continuing.revision) &&
          !(await this.activatedEarlierRevision(unit, queue, continuing.revision)))
      ) {
        return { kind: "none" };
      }
      const withdrawn = checkStagedWithdrawal
        ? await this.withdrawnActivationFailure(unit, continuing.revision)
        : undefined;
      if (withdrawn !== undefined) {
        await this.enqueueFailedRevisionRetirement(queue, claim);
        await queue.fail(claim, { code: withdrawn.code });
        return { kind: "withdrawn", code: withdrawn.code };
      }
      await queue.fail(claim, { code }, { continuingRevision: true });
      if (maintenance) {
        await this.enqueueMaintenance(queue, claim, continuing.revision);
      }
      return { kind: "continued" };
    }, options);
    if (settled.kind === "none") {
      return false;
    }
    this.passOutcome = "permanent";
    if (settled.kind === "withdrawn") {
      if (isCandidateDeployment(claim)) {
        try {
          await this.harnessExposureSweep.enqueueFailedCandidate(claim);
        } catch {
          // The failure is committed; the next start lists the candidate from its deployment.
        }
      }
      this.emitRevisionCompletion(
        claim,
        { outcome: "permanent", code: settled.code },
        this.stopYields.count(claim.idempotencyKey),
        failureLogFields,
      );
      return true;
    }
    this.emit({
      event: "worker.completed",
      ...agentWorkLogFields(claim),
      revisionId,
      result: "retry",
      outcome: "retry",
      code,
      // Like any other ended pass, say why the last attempt failed (finding 1743).
      ...failureLogFields,
      ...this.deployTimingFields(claim),
    });
    return true;
  }

  /**
   * The claim's revision, under Namespace then Agent locks, when a permanent candidate failure
   * checks for pending staged withdrawals: either an active revision eligible to continue (same
   * rules as lockContinuingRevision) or an unpublished candidate whose Agent and Namespace still
   * own it.
   */
  private async lockCandidateWithdrawalRevision(
    unit: PlatformUnitOfWork,
    queue: Pick<PostgresWorkQueue, keyof PostgresWorkQueue>,
    claim: ClaimedWork,
  ): Promise<{ agent: Readonly<Agent>; revision: Readonly<AgentRevision> } | undefined> {
    requireClaimRenewal(await queue.heartbeat(claim));
    const agent = await this.lockClaimAgent(unit, claim);
    if (agent === undefined) {
      return undefined;
    }
    const namespace = await unit.namespaces.findNamespace(claim.namespaceId);
    const revision = await unit.revisions.findRevision(
      claim.namespaceId,
      claim.agentId!,
      claim.revisionId!,
    );
    if (
      namespace?.status !== "ready" ||
      revision === undefined ||
      revision.servicePrincipalId !== agent.servicePrincipalId
    ) {
      return undefined;
    }
    if (agent.activeRevisionId === claim.revisionId) {
      if (agent.desiredRuntimeState !== "running") {
        return undefined;
      }
      const repository = revision.repositoryCredentials;
      if (
        repository &&
        (revision.credentialDeployment !== undefined
          ? !isNativeStagedRepositoryRevision(revision)
          : repository.authorization === "credential_source" ||
            (repository.standingApprovalId === undefined &&
              Date.now() >= repository.deadlineWallMs))
      ) {
        return undefined;
      }
    }
    return { agent, revision };
  }

  /**
   * The claim's revision, under Namespace then Agent locks, if it may keep running after its
   * work fails: the running Agent's active revision, of the Agent's service principal, in a
   * ready Namespace with valid Repository authority. The queue checks legacy session deadlines
   * on the database clock.
   */
  private async lockContinuingRevision(
    unit: PlatformUnitOfWork,
    queue: Pick<PostgresWorkQueue, keyof PostgresWorkQueue>,
    claim: ClaimedWork,
  ): Promise<
    { readonly agent: Readonly<Agent>; readonly revision: Readonly<AgentRevision> } | undefined
  > {
    requireClaimRenewal(await queue.heartbeat(claim));
    const agent = await this.lockClaimAgent(unit, claim);
    if (
      agent === undefined ||
      agent.activeRevisionId !== claim.revisionId ||
      agent.desiredRuntimeState !== "running"
    ) {
      return undefined;
    }
    const namespace = await unit.namespaces.findNamespace(claim.namespaceId);
    const revision = await unit.revisions.findRevision(
      claim.namespaceId,
      claim.agentId!,
      claim.revisionId!,
    );
    if (
      namespace?.status !== "ready" ||
      revision === undefined ||
      revision.servicePrincipalId !== agent.servicePrincipalId
    ) {
      return undefined;
    }
    const repository = revision.repositoryCredentials;
    if (
      repository &&
      (revision.credentialDeployment !== undefined
        ? !isNativeStagedRepositoryRevision(revision)
        : repository.authorization === "credential_source" ||
          (repository.standingApprovalId === undefined && Date.now() >= repository.deadlineWallMs))
    ) {
      return undefined;
    }
    return { agent, revision };
  }

  /**
   * Owner decision 2026-10-28 (finding 2425): a native deployment whose first repository Git
   * token GitHub's answer quarantined fails. A new Agent's version is then retired like any
   * failed repository version. An existing Agent keeps this version running without Git, so it
   * can still chat and report the problem: the earlier version stopped serving when this one
   * was published, and no Driver can bring it back. A quarantined version is never prepared
   * again, so it cannot regain Git unsupervised. Fails the deployment and starts this version's
   * maintenance chain in one transaction, under Namespace then Agent locks. Returns false when
   * the Agent has no earlier activated version or no longer runs this one; the caller then
   * fails it for good. A token still pending at the convergence deadline is continued the same
   * way (REPOSITORY_GIT_TOKEN_PENDING, finding 2894): if it commits later, it gives Git to a
   * version that is authorized and maintained.
   */
  private async continueRevisionWithoutGit(
    claim: ClaimedWork,
    code: string,
    failureLogFields?: Readonly<Record<string, string | number>>,
  ): Promise<boolean> {
    if (claim.agentId === undefined || claim.revisionId === undefined) {
      return false;
    }
    const continued = await this.state.transactWithQueue(async (unit, queue) => {
      const continuing = await this.lockContinuingRevision(unit, queue, claim);
      if (
        continuing === undefined ||
        !this.gatesRepositoryGitMaterial(claim, continuing.revision) ||
        this.revisionMaintenanceInterval(continuing.revision) === undefined ||
        !(await this.activatedEarlierRevision(unit, queue, continuing.revision))
      ) {
        return false;
      }
      await queue.fail(claim, { code }, { continuingRevision: true });
      await this.enqueueMaintenance(queue, claim, continuing.revision);
      return true;
    }, this.queueOptions);
    if (!continued) {
      return false;
    }
    this.passOutcome = "permanent";
    this.emit({
      event: "worker.completed",
      ...agentWorkLogFields(claim),
      revisionId: claim.revisionId,
      result: "permanent",
      outcome: "permanent",
      code,
      ...failureLogFields,
      ...this.deployTimingFields(claim),
    });
    return true;
  }

  /**
   * Only a scoped successor's own deployment can replace its predecessor.
   * Pending, held or unconfirmed scoped successors fence repair.
   * Another queue entry is not evidence of a replacement or a stop.
   */
  private async runtimeSuccessor(
    revision: Readonly<AgentRevision>,
    active: boolean,
    purpose: "reconcile" | "startup" = "reconcile",
  ): Promise<RuntimeSuccessor> {
    // Before an unpublished candidate receives credentials, account for every newer
    // deployment. Only a confirmed stop or refusal before launch can rule out live work.
    const requireRetired = purpose === "startup" && !active;
    const { namespaceId, agentId } = revision;
    return this.state.read(async (view) => {
      const {
        revisions: [newest],
      } = await view.revisions.pageRevisionSummaries(namespaceId, agentId, {
        limit: 1,
        runtimeOnly: true,
      });
      if (newest === undefined) {
        return { kind: requireRetired ? "blocked" : "none" };
      }
      if (newest.revision <= revision.revision) {
        return { kind: "none" };
      }
      const later =
        newest.revision === revision.revision + 1
          ? [newest]
          : (
              await view.revisions.listRevisionMetadata(namespaceId, agentId, { runtimeOnly: true })
            ).filter((entry) => entry.revision > revision.revision);
      const deployments = await view.operations.findWorkByKeys(
        later.map(({ id }) => `agent_revision:${id}:reconcile`),
      );
      const replacement = active
        ? await view.agents.findPredecessorReplacement(namespaceId, agentId)
        : undefined;
      const predecessorStopping =
        replacement?.predecessorRevisionId === revision.id && replacement.phase === "stopping";
      // Admission can move A's target from B to C while the Worker is down.
      // It cannot reset stopping to pre-stop for the same predecessor. Check
      // the live pointer and the current target before trusting that boundary.
      const preStop =
        replacement?.phase === "pre-stop" &&
        replacement.predecessorRevisionId === revision.id &&
        replacement.candidateRevisionId === newest.id &&
        (revision.platform?.length || newest.platformDrivers?.length);
      const target = preStop
        ? await view.revisions.findRevision(namespaceId, agentId, newest.id)
        : undefined;
      if (preStop) {
        const owner = await view.agents.findAgent(namespaceId, agentId);
        if (
          owner?.activeRevisionId !== revision.id ||
          owner.desiredRuntimeState !== "running" ||
          owner.status !== "active" ||
          owner.servicePrincipalId !== revision.servicePrincipalId ||
          !target ||
          target.servicePrincipalId !== owner.servicePrincipalId ||
          target.compute.id !== this.compute.id ||
          target.compute.implementation !== this.compute.implementation ||
          !this.compute.requiresStoppedPredecessors?.(target)
        ) {
          return { kind: "blocked" };
        }
      }
      let legacyExclusive: Readonly<AgentRevision> | undefined;
      let legacyHeld: Readonly<AgentRevision> | undefined;
      for (const entry of later) {
        const work = deployments.get(`agent_revision:${entry.id}:reconcile`);
        const deployment = matchesRevisionDeployment(work, entry) ? work : undefined;
        const runtimeAcknowledged =
          deployment?.state === "succeeded" &&
          (deployment.reasonCode === "REVISION_STOPPED" ||
            (!requireRetired && controllerWorkDeploymentStatus(deployment) === "succeeded"));
        if (
          runtimeAcknowledged &&
          !predecessorStopping &&
          (legacyExclusive !== undefined || this.compute.requiresStoppedPredecessors === undefined)
        ) {
          continue;
        }
        const candidate =
          target?.id === entry.id
            ? target
            : await view.revisions.findRevision(namespaceId, agentId, entry.id);
        if (
          candidate === undefined ||
          candidate.compute.id !== this.compute.id ||
          candidate.compute.implementation !== this.compute.implementation
        ) {
          if (requireRetired || preStop) {
            return { kind: "blocked" };
          }
          continue;
        }
        const exclusive = this.compute.requiresStoppedPredecessors?.(candidate) === true;
        const held =
          deployment?.state === "failed_permanent" &&
          deployment.reasonCode !== undefined &&
          HELD_RUNTIME_DEPLOYMENT_CODES.has(deployment.reasonCode);
        // A queued Platform replacement (including detach) cannot end the serving
        // revision's maintenance. A refusal before launch permits its repair again.
        if (
          candidate.sandboxPolicy?.repositoryNetworkPolicy === undefined &&
          !(active && (revision.platform?.length || candidate.platform?.length))
        ) {
          // Keep legacy exclusive replacement and the newest shared failure's
          // existing behavior for an older, unpublished deployment.
          if (
            legacyExclusive === undefined &&
            exclusive &&
            this.revisionPluginDriverAvailable(candidate)
          ) {
            legacyExclusive = candidate;
          }
          if (held && !active && candidate.id === newest.id && !candidate.repositoryCredentials) {
            legacyHeld = candidate;
          }
          if (!requireRetired) {
            continue;
          }
        }
        if (
          target &&
          exclusive &&
          (revision.platform?.length || candidate.platform?.length) &&
          candidate.servicePrincipalId === revision.servicePrincipalId &&
          candidate.revision > revision.revision &&
          candidate.revision <= target.revision
        ) {
          // A failed exclusive deployment could not have started before this
          // handoff. Supersession also needs the candidate's own stop evidence.
          if (deployment?.state === "failed_permanent" && !held) {
            continue;
          }
          if (
            candidate.id !== target.id &&
            deployment?.state === "succeeded" &&
            deployment.reasonCode === "REVISION_SUPERSEDED"
          ) {
            const attempt = await view.operations.findWorkAttempt(deployment.idempotencyKey);
            if (attempt?.code === deployment.reasonCode && attempt.candidateStopped) {
              continue;
            }
          }
        }
        if (!predecessorStopping && deployment?.state === "failed_permanent") {
          const attempt = await view.operations.findWorkAttempt(deployment.idempotencyKey);
          // A confirmed stop settles a shared candidate for startup. It cannot undo
          // a repository policy change or reverse an exclusive handoff.
          const sharedStop =
            requireRetired &&
            !exclusive &&
            candidate.sandboxPolicy?.repositoryNetworkPolicy === undefined &&
            attempt?.candidateStopped === true;
          if (
            attempt &&
            attempt.code === deployment.reasonCode &&
            (attempt.candidateNotStarted || sharedStop)
          ) {
            continue;
          }
        }
        if (predecessorStopping || !runtimeAcknowledged) {
          return { kind: "blocked" };
        }
      }
      if (legacyExclusive !== undefined) {
        return { kind: "eligible", revision: legacyExclusive };
      }
      return legacyHeld === undefined
        ? { kind: "none" }
        : { kind: "legacy-held", revision: legacyHeld };
    });
  }

  /**
   * Whether an earlier version of this Agent was activated by its own deployment. A stopped or
   * superseded deployment completes without activation and does not count
   * (controllerWorkDeploymentStatus). Revisions belong to one Agent, whose service principal
   * never changes. Newest first; a fail path, so the linear scan is bounded by the Agent's
   * revision history.
   */
  private async activatedEarlierRevision(
    unit: PlatformUnitOfWork,
    queue: Pick<PostgresWorkQueue, keyof PostgresWorkQueue>,
    revision: Readonly<AgentRevision>,
  ): Promise<boolean> {
    const earlier = (
      await unit.revisions.listRevisionMetadata(revision.namespaceId, revision.agentId)
    ).filter((candidate) => candidate.revision < revision.revision);
    for (const listed of earlier.reverse()) {
      const deployment = await queue.findWork(`agent_revision:${listed.id}:reconcile`);
      if (deployment !== undefined && controllerWorkDeploymentStatus(deployment) === "succeeded") {
        return true;
      }
    }
    return false;
  }

  // Lock the claim's Agent in admission order: Namespace, then Agent. These
  // transactions can later take Namespace locks (a Controller work insert's
  // foreign key, or the queue's cleanup transfer), so locking the Agent first
  // deadlocks with a concurrent Namespace-scoped mutation that then locks the
  // Agent, such as deploy, stop, delete or credential withdrawal.
  private async lockClaimAgent(
    unit: PlatformUnitOfWork,
    claim: Pick<ControllerWork, "namespaceId" | "agentId">,
  ): Promise<Readonly<Agent> | undefined> {
    await unit.namespaces.lockNamespace(claim.namespaceId, { includeDeleted: true });
    return unit.agents.lockAgent(claim.namespaceId, claim.agentId!);
  }

  // lockClaimAgent for work that may carry no Agent (a malformed withdrawal target).
  private async lockClaimScope(
    unit: PlatformUnitOfWork,
    claim: Pick<ControllerWork, "namespaceId" | "agentId">,
  ): Promise<void> {
    if (claim.agentId === undefined) {
      await unit.namespaces.lockNamespace(claim.namespaceId, { includeDeleted: true });
    } else {
      await this.lockClaimAgent(unit, claim);
    }
  }

  private async enqueueMaintenance(
    queue: Pick<PostgresWorkQueue, keyof PostgresWorkQueue>,
    claim: ClaimedWork,
    revision: Readonly<AgentRevision>,
    previousMaintenanceKey = claim.idempotencyKey,
    withdrawnInterval?: number,
  ): Promise<void> {
    const interval = withdrawnInterval ?? this.revisionMaintenanceInterval(revision)!;
    let maintenanceBucket = Math.floor((Date.now() + interval) / interval);
    const maintenancePrefix = `agent_revision:${revision.id}:maintenance:`;
    const currentBucket = previousMaintenanceKey.startsWith(maintenancePrefix)
      ? Number(previousMaintenanceKey.slice(maintenancePrefix.length))
      : undefined;
    // A clock adjustment or cadence change can leave the next time bucket behind
    // the durable key. Advance the key without interpreting a prior bucket as a date.
    if (
      currentBucket !== undefined &&
      Number.isSafeInteger(currentBucket) &&
      currentBucket >= 0 &&
      maintenanceBucket <= currentBucket
    ) {
      maintenanceBucket = currentBucket + 1;
    }
    await queue.enqueue(
      {
        idempotencyKey: `agent_revision:${revision.id}:maintenance:${maintenanceBucket}`,
        namespaceId: revision.namespaceId,
        agentId: revision.agentId,
        revisionId: revision.id,
        actorId: claim.actorId,
      },
      undefined,
      { delayMs: interval },
    );
  }

  private auditIdentity(
    installation: Readonly<Installation>,
    subject: Pick<ClaimedWork, "actorId" | "namespaceId">,
  ) {
    return {
      id: `aud_${randomUUID()}`,
      installationId: installation.id,
      namespaceId: subject.namespaceId,
      occurredAt: new Date().toISOString(),
      actorId: subject.actorId,
      source: "occ",
      iamDriverId: this.iamDriverId,
    } as const;
  }

  private async appendRevisionObservation(
    unit: PlatformUnitOfWork,
    claim: ClaimedWork,
    result: RevisionDispatchResult,
  ): Promise<void> {
    const installation = this.installation;
    const revision = result.revision;
    if (installation === undefined || revision === undefined) {
      throw new Error("The worker revision activation is unavailable.");
    }
    await unit.audit.append({
      ...this.auditIdentity(installation, {
        actorId: claim.actorId,
        namespaceId: revision.namespaceId,
      }),
      kind: "mutation",
      action: "openclaw.agents.lifecycle.activate",
      resource: { kind: "agent_revision", id: revision.id, namespaceId: revision.namespaceId },
      outcome: "success",
      details: {
        computeDriverId: this.compute.id,
        ...(result.previous === undefined ? {} : { previousRevisionId: result.previous.id }),
      },
    });
  }

  private async appendRevisionSuperseded(
    unit: PlatformUnitOfWork,
    claim: ClaimedWork,
    active: Readonly<AgentRevision>,
  ): Promise<void> {
    const installation = this.installation;
    if (installation === undefined || claim.revisionId === undefined) {
      throw new Error("The worker superseded revision is unavailable.");
    }
    await unit.audit.append({
      ...this.auditIdentity(installation, claim),
      kind: "mutation",
      action: "openclaw.agents.lifecycle.supersede",
      resource: {
        kind: "agent_revision",
        id: claim.revisionId,
        namespaceId: claim.namespaceId,
      },
      outcome: "success",
      details: {
        activeRevisionId: active.id,
        reasonCode: "REVISION_SUPERSEDED",
      },
    });
  }

  private async appendRevisionDenial(
    unit: PlatformUnitOfWork,
    claim: ClaimedWork,
    result: RevisionDispatchResult,
  ): Promise<void> {
    const installation = this.installation;
    if (
      installation === undefined ||
      claim.agentId === undefined ||
      claim.revisionId === undefined
    ) {
      throw new Error("The worker revision authorization is unavailable.");
    }
    await unit.audit.append({
      ...this.auditIdentity(installation, claim),
      kind: "authorization_denial",
      action: "openclaw.agents.deploy",
      resource: { kind: "agent", id: claim.agentId, namespaceId: claim.namespaceId },
      ...workerAuthorizationEvidence(result),
      reasonCode: result.code,
      outcome: "denied",
      details: { revisionId: claim.revisionId },
    });
  }
}

export function createControllerWorker(options: ControllerWorkerOptions): ControllerWorker {
  return new ControllerWorker(options);
}
