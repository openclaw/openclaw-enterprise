import { GIT_SOURCE_GRACE_MS } from "../ports/credential-sources.ts";
import { createHash } from "node:crypto";
import { CredentialDeliveryReductions } from "./credential-delivery-reductions.ts";
import {
  AuditEventFactory,
  AuditWriteFailure,
  BackgroundAuditDelivery,
  auditContentCipher,
  effectiveCapturePolicy,
  redactAuditDetails,
  type BackgroundAuditDeliveryOptions,
  type SealedAuditContent,
} from "@openclaw-enterprise/audit";
import { AuditCaptureObserver, type CaptureItem } from "../audit-capture-observer.ts";
import { appendProtectedAuditContent } from "./postgres-audit-content.ts";
import { postgresAuditPolicy } from "./postgres-audit-policy.ts";
import type { AuditContentKind, PreparedTokenCurrentProof } from "@openclaw-enterprise/contracts";
import {
  isCanonicalRepositoryNetworkPolicy,
  assertExecutionAdmission,
  projectRuntimeAgentAuditDetails,
  projectGenericAgentAuditDetails,
  projectAgentHttpChatAuditDetails,
  CONFIGURED_IAM_ID_PREFIXES,
  CONTROLLER_WORK_AUDIT_ACTIONS,
  isAgentAuditMessageLink,
  isConfiguredRoleId,
  normalizeAgentNetworkProxy,
} from "@openclaw-enterprise/contracts";
import { postgresEgressSendReceipts } from "./egress-send-receipts.ts";
import type { ProtectedEgressSource, EgressInstallation } from "@openclaw-enterprise/contracts";
import type { RepositoryNetworkPolicy, SandboxPolicy } from "@openclaw-enterprise/contracts";
import type {
  AgentRepository,
  AgentRevisionRepository,
  SandboxPolicyRepository,
  WorkspaceSetupRepository,
} from "../ports/agents.ts";
import type {
  CredentialSourceRepository,
  StoredCredentialWithdrawal,
} from "../ports/credential-sources.ts";
import type { PredecessorReplacement } from "../ports/agent-reads.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { isDeepStrictEqual } from "node:util";
import { DatabaseError } from "pg";
import { createPostgresAuthTransactionBinding } from "../auth-persistence/postgres-auth-binding.ts";
import type { SchemaAuthBoundaryV1 } from "../auth-persistence/schema-auth-boundary-v1.ts";

import {
  CREDENTIAL_WITHDRAWAL_TARGET,
  credentialWithdrawalOperationId,
  credentialWithdrawalWorkKey,
} from "../controller-work.ts";
import {
  REPOSITORY_CLEANUP_KEY_SEPARATOR,
  repositoryCleanupRevisionId,
} from "../repository-withdrawal.ts";
import type { PresetRepository } from "../ports/presets.ts";
import type {
  AgentAuditSelection,
  DeletedAgentAuditRecord,
  DeletedAgentPosition,
} from "../ports/agent-audit.ts";
import { RepositoryTransactionLifetime } from "../ports/transaction.ts";
import { bindRepository } from "../ports/repository-factory.ts";
import { bindPlatformUnitOfWork } from "../ports/platform-unit-of-work.ts";
import { createPlatformReadView } from "../ports/platform-read-view.ts";
import { postgresOAuthCredentials } from "./postgres-oauth-credentials.ts";
import { postgresAuthenticationStates } from "./postgres-authentication-states.ts";
import { postgresConnectionTemplates } from "./postgres-connection-templates.ts";
import { postgresCredentialClients } from "./postgres-credential-clients.ts";
import { postgresRepositorySessions } from "./postgres-repository-sessions.ts";
import {
  postgresRuntimeEvidenceStore,
  projectAgentAuditRows,
  SELECT_AGENT_AUDIT,
  SELECT_LINKED_AUDIT_MESSAGE,
} from "./postgres-agent-audit.ts";
import {
  normalizedRepositoryAccess,
  validRepositoryRevisionState,
} from "../repository-credential-validation.ts";
import type {
  AccessBinding,
  Agent,
  AgentCredentialSourceBinding,
  AgentMetadata,
  AgentRead,
  AgentRevisionMetadata,
  AgentRevisionSummary,
  AgentRevisionRead,
  ConfigurationReadError,
  WorkspaceSetup,
  AgentRevision,
  AuditEvent,
  StoredCredentialSource as CredentialSource,
  GitHubAppInstallationScope,
  Group,
  GroupMembership,
  Identity,
  Installation,
  Namespace,
  InspectedPluginPackage,
  PluginDesiredState,
  PluginDriverIdentity,
  PluginApprovers,
  Preset,
  Permission,
  Principal,
  Restriction,
  Role,
  Secret,
  SecretBindings,
  ServiceAccount,
  ServicePrincipal,
} from "@openclaw-enterprise/contracts";
import {
  DIRECT_CREDENTIAL_ENVIRONMENT_MAX_LENGTH,
  DIRECT_CREDENTIAL_ENVIRONMENT_PATTERN,
  normalizePluginDesiredState,
  normalizePluginApprovers,
  normalizeHarnessAuthBinding,
  normalizeSecretBindings,
  PERMISSION_ACTIONS as PLATFORM_PERMISSION_ACTIONS,
  RESOURCE_KINDS as PLATFORM_RESOURCE_KINDS,
  validPluginRevisionState,
  validPluginApprovers,
} from "@openclaw-enterprise/contracts";
import {
  asRecord,
  freezeSnapshot,
  immutableCopy,
  isNonEmptyString,
} from "@openclaw-enterprise/utils";
import {
  CallerStateDeniedError,
  AGENT_NAME_CONFLICT,
  AuditAppendUnavailableError,
  CREDENTIAL_SOURCE_NAME_CONFLICT,
  DELETED_NAMESPACE_NAME_CONFLICT,
  DependencyUnavailableError,
  PersistedStateInvalidError,
  EGRESS_REVISION_INSTALLED_CONFLICT,
  EGRESS_SANDBOX_INSTALLED_CONFLICT,
  IAMPolicyValidationError,
  IAMRoleInUseError,
  NAMESPACE_NAME_CONFLICT,
  PRESET_NAME_CONFLICT,
  PostgresCommitOutcomeUnknownError,
  ResourceConflictError,
  ResourceStateConflictError,
  LegacyRepositoryPolicyResetNotReadyError,
  SECRET_NAME_CONFLICT,
  SERVICE_ACCOUNT_NAME_CONFLICT,
  ScopeViolationError,
  RepositorySessionWithdrawnError,
  WorkClaimLostError,
} from "../errors.ts";

import type { ConfigurationOwnership, ConfigurationRepository } from "../ports/configurations.ts";

import type { InstallationRepository } from "../ports/installations.ts";
import type { IAMPolicyRepository } from "@openclaw-enterprise/contracts";
import type { NamespaceRepository, PersistedNamespace } from "../ports/namespaces.ts";
import type { PluginReleaseRepository } from "../ports/plugin-releases.ts";
import type { PlatformAuditSink } from "./platform-state.ts";
import type { AgentOperation, PlatformOperation } from "../ports/platform-operations.ts";
import type { PlatformReadView } from "../ports/platform-read-view.ts";
import type {
  PlatformStateStore,
  PlatformTransactionOptions,
} from "../ports/platform-state-store.ts";
import type { PlatformUnitOfWork } from "../ports/platform-unit-of-work.ts";
import type { SecretReferenceKind, SecretRepository } from "../ports/secrets.ts";
import type { ServiceAccountRepository } from "../ports/service-accounts.ts";
import type { TokenServiceInstance } from "../ports/token-service.ts";
import {
  copyProvisioningRecord,
  phaseAtLeast,
  validateProvisioningCheckpoint,
  validateProvisioningCreate,
  validateProvisioningEffectSettlement,
  validateProvisioningFailure,
  validateProvisioningReplay,
} from "./agent-provisioning.ts";
import type {
  AgentProvisioningCheckpoint,
  AgentProvisioningEffectSettlement,
  AgentProvisioningFailure,
  AgentProvisioningRecord,
  CreateAgentProvisioningRecord,
} from "../ports/agent-provisioning.ts";
import {
  assertHarnessAuthAvailable,
  assertRevisionAuthAvailable,
  assertSameCredentialSourceFields,
  harnessAuthMatches,
  credentialSourcesMatch,
  validCredentialSourceSnapshots,
  validStandaloneCredentialDeployment,
  namespaceRoleGrantsLifecycleAccess,
  assertBindingSubjectNotEmail,
  validHarnessAuthSnapshot,
} from "./platform-state.ts";
import {
  asWork,
  PostgresWorkQueue,
  repositoryCleanupSql,
  type AgentDeletionResultRow,
  type PostgresQueryClient,
  type PostgresWorkQueueOptions,
  type WorkAuditObservation,
} from "./postgres-work-queue.ts";
import { beginProvisioningEffectProgress } from "../provisioning-effects.ts";

type PostgresRow = Record<string, unknown>;

function predecessorReplacementFromJson(
  value: unknown,
): Readonly<PredecessorReplacement> | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }
  const record = asRecord(value);
  if (
    !record ||
    !isNonEmptyString(record.predecessorRevisionId) ||
    !isNonEmptyString(record.candidateRevisionId) ||
    (record.phase !== "pre-stop" && record.phase !== "stopping") ||
    typeof record.startedAt !== "string" ||
    !Number.isFinite(Date.parse(record.startedAt)) ||
    (record.phase === "stopping" &&
      (typeof record.stoppingAt !== "string" || !Number.isFinite(Date.parse(record.stoppingAt))))
  ) {
    throw new PersistedStateInvalidError("Persisted predecessor replacement is invalid.");
  }
  return immutableCopy({
    predecessorRevisionId: record.predecessorRevisionId,
    candidateRevisionId: record.candidateRevisionId,
    phase: record.phase,
    startedAt: record.startedAt,
    ...(typeof record.stoppingAt === "string" ? { stoppingAt: record.stoppingAt } : {}),
  });
}

export interface PostgresClient extends PostgresQueryClient {
  release(discard?: boolean): void;
  on?(event: "error", listener: (error: Error) => void): unknown;
  removeListener?(event: "error", listener: (error: Error) => void): unknown;
}

export interface PostgresPool {
  connect(): Promise<PostgresClient>;
  end(): Promise<void>;
}

/** Cancel a queued checkout without ever abandoning a later checked-out connection. */
function checkoutAuditClient(pool: PostgresPool, signal: AbortSignal): Promise<PostgresClient> {
  return new Promise((resolve, reject) => {
    let completed = false;
    const cancel = () => {
      if (completed) {
        return;
      }
      completed = true;
      reject(new AuditWriteFailure("AUDIT_SHUTDOWN_TIMEOUT", "rejected"));
    };
    if (signal.aborted) {
      cancel();
      return;
    }
    signal.addEventListener("abort", cancel, { once: true });
    void pool.connect().then(
      (client) => {
        signal.removeEventListener("abort", cancel);
        if (completed) {
          try {
            client.release(true);
          } catch {
            /* Already closing. */
          }
          return;
        }
        completed = true;
        resolve(client);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", cancel);
        if (!completed) {
          completed = true;
          reject(error);
        }
      },
    );
  });
}

async function endAuditPoolBefore(pool: PostgresPool, deadline: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pool.end().then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), Math.max(1, deadline - Date.now()));
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

export interface PersistedNativeIAMState {
  readonly identities: readonly Identity[];
  readonly groups: readonly Group[];
  readonly memberships: readonly GroupMembership[];
  readonly roles: readonly Role[];
  readonly bindings: readonly AccessBinding[];
  readonly restrictions: readonly Restriction[];
}

export interface PostgresPlatformStateOptions {
  readonly auditReceiptAuthorizations?: boolean;
  /** Installed Token Service binds its custody proof to this exact transaction. */
  readonly preparedTokenProof?:
    ((transaction: PostgresQueryClient) => PreparedTokenCurrentProof) | undefined;
  readonly bootstrapNativeIAM?: PersistedNativeIAMState;
  readonly workQueue?: PostgresWorkQueueOptions;
  /** Server-side deadline for statements in standalone audit writes. */
  readonly auditWriteTimeoutMs?: number;
  readonly auditDelivery?: Omit<BackgroundAuditDeliveryOptions, "write">;
  /** An isolated one-connection pool prevents an unhealthy writer from consuming business connections. */
  readonly auditPool?: PostgresPool;
}

export interface PersistedNativeIAMPrincipalSeed {
  readonly principal: Principal;
  readonly roles: readonly Role[];
  readonly bindings: readonly AccessBinding[];
  /** Configured Installation Groups the new Principal joins, such as `iam.defaultUserGroups`. */
  readonly groupIds?: readonly string[];
}

export { PostgresCommitOutcomeUnknownError };

/**
 * Node and OpenSSL codes for a server certificate that failed identity or chain validation.
 */
const CERTIFICATE_ERROR_CODES = new Set([
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "CERT_REVOKED",
  "CERT_SIGNATURE_FAILURE",
  "CERT_UNTRUSTED",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
]);

/**
 * The database server's TLS certificate was refused. `reason` is only the TLS error code,
 * never the certificate or the connection URL, so startup can log it.
 */
export class PostgresCertificateRejectedError extends DependencyUnavailableError {
  readonly reason: string;

  constructor(reason: string) {
    super("The platform persistence repository is unavailable.");
    this.name = "PostgresCertificateRejectedError";
    this.reason = reason;
  }
}

function checkoutFailure(error: unknown): Error {
  if (error instanceof ScopeViolationError || error instanceof DependencyUnavailableError) {
    return error;
  }
  const code = error instanceof Error ? (error as { code?: unknown }).code : undefined;
  return typeof code === "string" && CERTIFICATE_ERROR_CODES.has(code)
    ? new PostgresCertificateRejectedError(code)
    : new DependencyUnavailableError("The platform persistence repository is unavailable.");
}

interface TransactionContext {
  readonly lifetime: RepositoryTransactionLifetime;
  readonly client: PostgresClient;
  readonly bindAuthDatabase: () => Promise<SchemaAuthBoundaryV1>;
  installation: Readonly<Installation> | undefined;
  installationLoaded: boolean;
  /** A READ ONLY REPEATABLE READ unit: every statement sees one snapshot and nothing writes. */
  readonly readOnly: boolean;
  /** Statements issued on this unit so far, counted when each is issued. */
  statements: number;
  /** The policy this unit last read, with the statement count of the read that produced it. */
  nativeIAM: { readonly state: PersistedNativeIAMState; readonly statement: number } | undefined;
  readonly auditEvents: AuditEvent[];
  auditBytes: number;
  readonly auditDrops: Map<string, number>;
}

type TransactionWork<T> =
  | { readonly mode: "read"; readonly work: (state: PlatformReadView) => Promise<T> }
  | { readonly mode: "read-context"; readonly work: (context: TransactionContext) => Promise<T> }
  | {
      readonly mode: "write" | "read-committed";
      readonly work: (state: PlatformUnitOfWork, context: TransactionContext) => Promise<T>;
    };

const SNAPSHOT_BEGIN = "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY";
const TRANSACTION_BEGIN = {
  read: SNAPSHOT_BEGIN,
  "read-context": SNAPSHOT_BEGIN,
  write: "BEGIN",
  "read-committed": "BEGIN ISOLATION LEVEL READ COMMITTED",
} as const;

const PERMISSION_ACTIONS = new Set<string>(PLATFORM_PERMISSION_ACTIONS);
const RESOURCE_KINDS = new Set<string>(PLATFORM_RESOURCE_KINDS);
const AUDIT_METADATA_KEY = "__occAuditMetadata";
const CREDENTIAL_SOURCE_IDENTIFIER =
  /^cs_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const TOKEN_SERVICE_INSTANCE_IDENTIFIER =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const NAMESPACE_IDENTIFIER =
  /^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function decodeRows(value: unknown[]): PostgresRow[] {
  return value.map((row) => {
    if (row === null || typeof row !== "object" || Array.isArray(row)) {
      throw new DependencyUnavailableError("The persistence repository returned invalid data.");
    }
    return row as PostgresRow;
  });
}

function decodeQueryRows(result: { readonly rows: unknown[] }): PostgresRow[] {
  return decodeRows(result.rows);
}

function text(row: PostgresRow, key: string): string {
  const value = row[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new PersistedStateInvalidError("Persisted platform state is invalid or incomplete.");
  }
  return value;
}

function boolean(row: PostgresRow, key: string): boolean {
  const value = row[key];
  if (typeof value !== "boolean") {
    throw new DependencyUnavailableError("Persisted platform state is invalid or incomplete.");
  }
  return value;
}

function optionalText(row: PostgresRow, key: string): string | undefined {
  const value = row[key];
  if (value === null || value === undefined) {
    return undefined;
  }
  return text(row, key);
}

function timestamp(row: PostgresRow, key: string): string {
  const value = row[key];
  const date = value instanceof Date ? value : typeof value === "string" ? new Date(value) : null;
  if (date === null || Number.isNaN(date.getTime())) {
    throw new PersistedStateInvalidError("Persisted platform state has an invalid timestamp.");
  }
  return date.toISOString();
}

function jsonObject(value: unknown): Record<string, unknown> {
  const parsed = typeof value === "string" ? (JSON.parse(value) as unknown) : value;
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new PersistedStateInvalidError("Persisted platform state contains invalid JSON.");
  }
  return parsed as Record<string, unknown>;
}

class SavedConfigurationReadError extends PersistedStateInvalidError {
  readonly field: ConfigurationReadError["field"];

  constructor(field: ConfigurationReadError["field"], message: string) {
    super(message);
    this.field = field;
  }
}

function configurationRead<T>(field: ConfigurationReadError["field"], read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof DependencyUnavailableError || error instanceof SyntaxError) {
      throw new SavedConfigurationReadError(field, "Persisted saved configuration is invalid.");
    }
    throw error;
  }
}

function invalidPersistedPluginState(message: string): never {
  throw new PersistedStateInvalidError(message);
}

function browseSavedConfiguration<T extends object, M extends object>(
  metadata: M,
  read: () => T,
): T | (M & { readonly configurationReadError: ConfigurationReadError }) {
  try {
    return read();
  } catch (error) {
    if (!(error instanceof SavedConfigurationReadError)) {
      throw error;
    }
    // Only payload decoding is recoverable here. Queries and identity/lifecycle
    // reads stay outside this boundary; invalid settings never become defaults.
    return immutableCopy({
      ...metadata,
      configurationReadError: {
        code: "SAVED_CONFIGURATION_UNREADABLE" as const,
        field: error.field,
      },
    });
  }
}

function invalidPluginState(message: string): never {
  throw new ScopeViolationError(message);
}

function normalizedPlugins(plugins?: PluginDesiredState): PluginDesiredState | undefined {
  return normalizePluginDesiredState(plugins, invalidPluginState);
}

function normalizedPluginApprovers(approvers?: PluginApprovers): PluginApprovers | undefined {
  return normalizePluginApprovers(approvers, invalidPluginState);
}

function pluginApproversFromJson(value: unknown): PluginApprovers | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }
  return normalizePluginApprovers(value, invalidPersistedPluginState);
}

function pluginStateFromJson(value: unknown): PluginDesiredState | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }
  const parsed = jsonObject(value);
  return normalizePluginDesiredState(parsed, invalidPersistedPluginState);
}

function installationFromRow(row: PostgresRow): Readonly<Installation> {
  return immutableCopy({
    id: text(row, "id"),
    name: text(row, "name"),
    createdAt: timestamp(row, "created_at"),
  });
}

function namespaceFromRow(row: PostgresRow): Readonly<PersistedNamespace> {
  const status = text(row, "status");
  if (!["provisioning", "ready", "failed", "deleting"].includes(status)) {
    throw new PersistedStateInvalidError("Persisted Namespace status is invalid.");
  }
  const deletedAt =
    row.deleted_at === null || row.deleted_at === undefined
      ? undefined
      : timestamp(row, "deleted_at");
  // Public reads omit the private lifecycle fields.
  const participantsRan = row.participants_ran;
  if (participantsRan !== undefined && typeof participantsRan !== "boolean") {
    throw new PersistedStateInvalidError("Persisted Namespace participant history is invalid.");
  }
  const existingNamespace = optionalText(row, "existing_namespace");
  const cleanupOwner = optionalText(row, "cleanup_owner");
  return immutableCopy({
    id: text(row, "id"),
    name: text(row, "name"),
    ...(existingNamespace === undefined ? {} : { existingNamespace }),
    status: status as Namespace["status"],
    createdAt: timestamp(row, "created_at"),
    ...(deletedAt === undefined ? {} : { deletedAt }),
    ...(participantsRan === undefined ? {} : { participantsRan }),
    ...(cleanupOwner === undefined ? {} : { cleanupOwner }),
  });
}

function presetFromRow(row: PostgresRow): Readonly<Preset> {
  return immutableCopy({
    id: text(row, "id"),
    namespaceId: text(row, "namespace_id"),
    name: text(row, "name"),
    template: jsonObject(row.template) as Preset["template"],
    createdAt: timestamp(row, "created_at"),
  });
}

function agentMetadataFromRow(row: PostgresRow): Readonly<AgentMetadata> {
  const activeRevisionId = optionalText(row, "active_revision_id");

  const desiredRuntimeState = text(row, "desired_runtime_state");
  if (desiredRuntimeState !== "running" && desiredRuntimeState !== "stopped") {
    throw new PersistedStateInvalidError("Persisted Agent desired runtime state is invalid.");
  }
  return Object.freeze({
    id: text(row, "id"),
    namespaceId: text(row, "namespace_id"),
    name: text(row, "name"),
    configurationId: text(row, "configuration_id"),
    backendId: row.backend_id === null ? null : text(row, "backend_id"),
    executionMode: text(row, "execution_mode") as Agent["executionMode"],
    gatewayManagedMode: boolean(row, "gateway_managed_mode"),
    sandboxPolicyEditing: row.sandbox_policy_editing === true,

    servicePrincipalId: text(row, "service_principal_id"),
    ...(activeRevisionId === undefined ? {} : { activeRevisionId }),
    desiredRuntimeState,
    status: text(row, "status") as Agent["status"],
    createdAt: timestamp(row, "created_at"),
  } satisfies AgentMetadata & Record<string, string | number | boolean | null | undefined>);
}

function agentFromRow(row: PostgresRow, metadata = agentMetadataFromRow(row)): Readonly<Agent> {
  const networkProxy = configurationRead("networkProxy", () => networkProxyFromRow(row));
  const pluginApprovers = configurationRead("pluginApprovers", () =>
    pluginApproversFromJson(row.plugin_approvers),
  );
  let harnessAuth: Agent["harnessAuth"];
  try {
    harnessAuth = normalizeHarnessAuthBinding(row.harness_auth);
  } catch {
    throw new SavedConfigurationReadError(
      "harnessAuth",
      "Persisted Agent harness authentication is invalid.",
    );
  }
  const plugins = configurationRead("plugins", () => pluginStateFromJson(row.plugins));
  const credentialSources = configurationRead("credentialSources", () =>
    agentCredentialSourcesFromJson(row.credential_sources),
  );
  let repositoryAccess: Agent["repositoryAccess"];
  try {
    repositoryAccess = normalizedRepositoryAccess(
      row.repository_access == null ? undefined : jsonObject(row.repository_access),
    );
  } catch {
    throw new SavedConfigurationReadError(
      "repositoryAccess",
      "Persisted Agent repository access is invalid.",
    );
  }
  return immutableCopy({
    ...metadata,
    ...(row.plugin_driver == null
      ? {}
      : { pluginDriver: row.plugin_driver as PluginDriverIdentity }),
    ...(plugins === undefined ? {} : { plugins }),
    ...(pluginApprovers === undefined ? {} : { pluginApprovers }),
    ...(repositoryAccess === undefined ? {} : { repositoryAccess }),
    ...(networkProxy === undefined ? {} : { networkProxy }),
    harnessAuth,
    ...(credentialSources === undefined ? {} : { credentialSources }),
  });
}

function networkProxyFromRow(row: PostgresRow): Agent["networkProxy"] {
  const url = optionalText(row, "network_proxy_url");
  const credentialSourceId = optionalText(row, "network_proxy_credential_source_id");
  if (url === undefined) {
    if (credentialSourceId !== undefined) {
      throw new Error("Invalid persisted Network proxy selection.");
    }
    return undefined;
  }
  const selection = normalizeAgentNetworkProxy({
    url,
    ...(credentialSourceId === undefined ? {} : { credentialSourceId }),
  });
  if (selection.url !== url) {
    throw new Error("Invalid persisted Network proxy selection.");
  }
  return selection;
}

function agentCredentialSourcesFromJson(
  value: unknown,
): readonly AgentCredentialSourceBinding[] | undefined {
  if (value == null) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw new Error("Persisted Agent credential sources are invalid.");
  }
  const seenIds = new Set<string>();
  const seenEnvironments = new Set<string>();
  const parsed: AgentCredentialSourceBinding[] = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new Error("Persisted Agent credential sources are invalid.");
    }
    const record = entry as Record<string, unknown>;
    const keys = Object.keys(record);
    if (
      keys.some((key) => key !== "sourceId" && key !== "environment") ||
      !isNonEmptyString(record.sourceId) ||
      seenIds.has(record.sourceId)
    ) {
      throw new Error("Persisted Agent credential sources are invalid.");
    }
    seenIds.add(record.sourceId);
    if (Object.hasOwn(record, "environment")) {
      if (
        typeof record.environment !== "string" ||
        record.environment.length > DIRECT_CREDENTIAL_ENVIRONMENT_MAX_LENGTH ||
        !DIRECT_CREDENTIAL_ENVIRONMENT_PATTERN.test(record.environment) ||
        seenEnvironments.has(record.environment)
      ) {
        throw new Error("Persisted Agent credential sources are invalid.");
      }
      seenEnvironments.add(record.environment);
      parsed.push({ sourceId: record.sourceId, environment: record.environment });
    } else {
      parsed.push({ sourceId: record.sourceId });
    }
  }
  return Object.freeze(parsed);
}

function agentForBrowsingFromRow(row: PostgresRow): Readonly<AgentRead> {
  const metadata = agentMetadataFromRow(row);
  return browseSavedConfiguration(metadata, () => agentFromRow(row, metadata));
}

function serviceAccountFromRow(row: PostgresRow): Readonly<ServiceAccount> {
  const credentialSourceId = optionalText(row, "credential_source_id");
  return immutableCopy({
    id: text(row, "id"),
    namespaceId: text(row, "namespace_id"),
    name: text(row, "name"),
    ...(credentialSourceId === undefined ? {} : { credentialSourceId }),
  });
}

function configurationFromRow(row: PostgresRow): Readonly<ConfigurationOwnership> {
  const secretBindings =
    row.secret_bindings === null || row.secret_bindings === undefined
      ? undefined
      : secretBindingsFromJson(row.secret_bindings, text(row, "namespace_id"));
  return immutableCopy({
    id: text(row, "id"),
    namespaceId: text(row, "namespace_id"),
    kind: text(row, "kind") as ConfigurationOwnership["kind"],
    generation: Number(row.generation),
    ...(secretBindings === undefined ? {} : { secretBindings }),
    createdAt: timestamp(row, "created_at"),
  });
}

function secretFromRow(row: PostgresRow): Readonly<Secret> {
  return immutableCopy({
    id: text(row, "id"),
    namespaceId: text(row, "namespace_id"),
    name: text(row, "name"),
    driverId: text(row, "driver_id"),
    backendRef: {
      namespaceName: text(row, "backend_namespace_name"),
      name: text(row, "backend_name"),
      key: text(row, "backend_key"),
      uid: text(row, "backend_uid"),
    },
    createdAt: timestamp(row, "created_at"),
  });
}

const CREDENTIAL_SOURCE_COLUMNS = `cs.id, cs.namespace_id, cs.name, cs.type, cs.config,
  cs.driver_id, cs.owner_capability, cs.state, cs.created_at, cs.egress,
  cs.token_service_instance_id, cs.backend_ref, cs.connection_template_id, cs.oauth_provenance, cs.oauth_account, cs.oauth_consent_version, cs.oauth_client_id, cs.oauth_owner_principal_id, cs.oauth_requested_scopes, cs.oauth_granted_scopes, cs.oauth_revocation_requested_by, cs.oauth_revoked_at, cs.github_app_client_id, cs.github_app_scope,
  COALESCE((
    SELECT jsonb_object_agg(css.field, css.secret_id)
    FROM occ.credential_source_secrets AS css
    WHERE css.credential_source_id = cs.id
  ), '{}'::jsonb) AS secret_ids`;

// Preserve the original reliable installation receipt. The current view uses only a
// separately confirmed successor; an unobserved request never changes authority.
const currentEgressInstallation = `SELECT COALESCE((
  SELECT policy_observed FROM occ.credential_delivery_reductions r
  WHERE r.revision_id=e.revision_id AND r.policy_observed IS NOT NULL
  ORDER BY (r.policy_observed #>> '{plan,generation}')::bigint DESC LIMIT 1
), installation) AS installation FROM occ.egress_installations e`;

const CREDENTIAL_WITHDRAWAL_COLUMNS = `namespace_id, agent_id, revision_id, credential_source_id,
  state, requested_by, requested_at, completed_at, last_reason, last_attempt_at`;

function credentialWithdrawalFromRow(row: PostgresRow): Readonly<StoredCredentialWithdrawal> {
  const state = text(row, "state");
  if (state !== "pending" && state !== "revoked") {
    throw new PersistedStateInvalidError("Persisted credential withdrawal state is invalid.");
  }
  const completedAt = row.completed_at === null ? undefined : timestamp(row, "completed_at");
  const lastReason = optionalText(row, "last_reason");
  const lastAttemptAt =
    row.last_attempt_at === null ? undefined : timestamp(row, "last_attempt_at");
  return Object.freeze({
    namespaceId: text(row, "namespace_id"),
    agentId: text(row, "agent_id"),
    revisionId: text(row, "revision_id"),
    credentialSourceId: text(row, "credential_source_id"),
    state,
    requestedBy: text(row, "requested_by"),
    requestedAt: timestamp(row, "requested_at"),
    ...(completedAt === undefined ? {} : { completedAt }),
    ...(lastReason === undefined ? {} : { lastReason }),
    ...(lastAttemptAt === undefined ? {} : { lastAttemptAt }),
  });
}

function credentialSourceFromRow(row: PostgresRow): Readonly<CredentialSource> {
  const namespaceId = text(row, "namespace_id");
  const state = text(row, "state");
  const type = text(row, "type");
  const ownerCapability = text(row, "owner_capability");
  const config = jsonObject(row.config);
  const secretIds = jsonObject(row.secret_ids);
  if (
    (state !== "registering" && state !== "ready" && state !== "deleting") ||
    Object.values(config).some((value) => typeof value !== "string") ||
    Object.values(secretIds).some((value) => typeof value !== "string")
  ) {
    throw new PersistedStateInvalidError("Persisted credential source metadata is invalid.");
  }
  const common = {
    id: text(row, "id"),
    namespaceId,
    name: text(row, "name"),
    createdAt: timestamp(row, "created_at"),
  };
  if (ownerCapability === "token_service") {
    if (Object.keys(secretIds).length !== 0) {
      throw new PersistedStateInvalidError("Persisted TokenService Source is invalid.");
    }
    const owned = {
      ...common,
      ownerCapability,
      tokenServiceInstanceId: text(row, "token_service_instance_id"),
      ...(row.backend_ref == null
        ? {}
        : { backendRef: jsonObject(row.backend_ref) as Record<string, string> }),
    } as const;
    if (type === "static" || type === "github-app-installation") {
      if (type === "static") {
        if (state === "registering") {
          throw new PersistedStateInvalidError("Static Sources cannot be registering.");
        }
        return immutableCopy({
          ...owned,
          state,
          type,
          config: config as Record<string, string>,
          ...(row.connection_template_id == null
            ? {}
            : { connectionTemplateId: text(row, "connection_template_id") }),
        });
      }
      return immutableCopy({
        ...owned,
        state,
        type,
        credentialClientId: text(row, "github_app_client_id"),
        scope: jsonObject(row.github_app_scope) as unknown as GitHubAppInstallationScope,
      });
    }
    if (
      type !== "oauth2-refresh-token" ||
      !Array.isArray(row.oauth_requested_scopes) ||
      !Array.isArray(row.oauth_granted_scopes)
    ) {
      throw new PersistedStateInvalidError("Persisted OAuth Source consent is invalid.");
    }
    const consent = {
      ownerPrincipalId: text(row, "oauth_owner_principal_id"),
      requestedScopes: row.oauth_requested_scopes as string[],
      grantedScopes: row.oauth_granted_scopes as string[],
      ...(row.oauth_revocation_requested_by == null
        ? {}
        : { revocationRequestedBy: text(row, "oauth_revocation_requested_by") }),
      ...(row.oauth_revoked_at == null ? {} : { revokedAt: timestamp(row, "oauth_revoked_at") }),
    };
    if (
      row.oauth_provenance === "connection_template" &&
      Number.isSafeInteger(row.oauth_consent_version)
    ) {
      return immutableCopy({
        ...owned,
        state,
        type,
        connectionTemplateId: text(row, "connection_template_id"),
        credentialClientId: text(row, "oauth_client_id"),
        consent: {
          ...consent,
          kind: "connection_template",
          version: row.oauth_consent_version as number,
        },
      });
    }
    if (row.oauth_provenance === "builtin_codex") {
      const account = jsonObject(row.oauth_account);
      if (
        typeof account.accountId !== "string" ||
        typeof account.planType !== "string" ||
        typeof account.isFedramp !== "boolean" ||
        [account.userId, account.email, account.accountUserId].some(
          (value) => value !== undefined && typeof value !== "string",
        )
      ) {
        throw new PersistedStateInvalidError("Persisted Codex OAuth account is invalid.");
      }
      return immutableCopy({
        ...owned,
        state,
        type,
        consent: {
          ...consent,
          kind: "builtin_codex",
          account: {
            accountId: account.accountId,
            planType: account.planType,
            isFedramp: account.isFedramp,
            ...(account.userId === undefined ? {} : { userId: account.userId as string }),
            ...(account.email === undefined ? {} : { email: account.email as string }),
            ...(account.accountUserId === undefined
              ? {}
              : { accountUserId: account.accountUserId as string }),
          },
        },
      });
    }
    throw new PersistedStateInvalidError("Persisted OAuth Source provenance is invalid.");
  }
  if (ownerCapability !== "credential_gateway" && ownerCapability !== "credential_proxy") {
    throw new PersistedStateInvalidError("Persisted credential source owner is invalid.");
  }
  return immutableCopy({
    ...common,
    config: config as Record<string, string>,
    type,
    ownerCapability,
    driverId: text(row, "driver_id"),
    state,
    ...(row.egress == null
      ? {}
      : { egress: jsonObject(row.egress) as unknown as ProtectedEgressSource }),
    secrets: Object.fromEntries(
      Object.entries(secretIds as Record<string, string>).map(([field, id]) => [
        field,
        { kind: "secret" as const, namespaceId, id },
      ]),
    ),
  });
}

function revisionMetadataFromRow(row: PostgresRow): Readonly<AgentRevisionMetadata> {
  const rawNumber = row.revision_number;
  const revision = typeof rawNumber === "string" ? Number(rawNumber) : rawNumber;
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision <= 0) {
    throw new PersistedStateInvalidError("Persisted AgentRevision numbering is invalid.");
  }
  return Object.freeze({
    id: text(row, "id"),
    namespaceId: text(row, "namespace_id"),
    agentId: text(row, "agent_id"),
    revision,
    backendId: row.backend_id === null ? null : text(row, "backend_id"),
    createdAt: timestamp(row, "admitted_at"),
  } satisfies Record<string, string | number | boolean | null | undefined>);
}

function revisionSummaryFromRow(row: PostgresRow): Readonly<AgentRevisionSummary> {
  const metadata = revisionMetadataFromRow(row);
  const rawGeneration = row.configuration_generation;
  const configurationGeneration =
    typeof rawGeneration === "string" ? Number(rawGeneration) : rawGeneration;
  const harness = asRecord(row.harness);
  if (
    typeof configurationGeneration !== "number" ||
    !Number.isSafeInteger(configurationGeneration) ||
    configurationGeneration <= 0 ||
    harness === undefined ||
    typeof harness.id !== "string" ||
    typeof harness.version !== "string" ||
    (harness.mode !== "embedded" && harness.mode !== "dedicated")
  ) {
    throw new PersistedStateInvalidError("Persisted AgentRevision summary is invalid.");
  }
  const networkProxy = networkProxyFromRow(row);
  return immutableCopy({
    ...metadata,
    configurationId: text(row, "configuration_id"),
    configurationGeneration,
    ...(networkProxy === undefined ? {} : { networkProxy }),
    harness: {
      id: harness.id,
      version: harness.version,
      mode: harness.mode,
      ...(harness.overrides === undefined ? {} : { overrides: jsonObject(harness.overrides) }),
      ...(harness.configuration === undefined
        ? {}
        : { configuration: jsonObject(harness.configuration) }),
    },
  });
}

type StoredExecutionAdmission = AgentRevision["executionAdmission"] & {
  readonly repositoryNetworkPolicyVersion?: unknown;
};

function executionAdmissionFromRow(
  stored: StoredExecutionAdmission,
  policy: RepositoryNetworkPolicy | undefined,
  revision: Pick<
    AgentRevision,
    "egressPlan" | "credentialDeployment" | "harness" | "harnessAuth" | "credentialSources"
  >,
): AgentRevision["executionAdmission"] {
  try {
    const { repositoryNetworkPolicyVersion, ...admission } = stored;
    const hasReaderVersion = Object.hasOwn(stored, "repositoryNetworkPolicyVersion");
    // Bind the storage-only marker to the policy before exposing a scoped revision to Worker.
    if (
      hasReaderVersion !== (policy !== undefined) ||
      (hasReaderVersion &&
        (policy?.version !== 1 ||
          repositoryNetworkPolicyVersion !== policy.version ||
          !isCanonicalRepositoryNetworkPolicy(policy)))
    ) {
      throw new Error("Invalid persisted repository network policy reader version.");
    }
    const executionAdmission = hasReaderVersion ? admission : stored;
    assertExecutionAdmission({ executionAdmission, ...revision });
    return executionAdmission;
  } catch {
    throw new SavedConfigurationReadError(
      "configuration",
      "Persisted AgentRevision execution admission is missing, unsupported or inconsistent.",
    );
  }
}

function revisionFromRow(
  row: PostgresRow,
  metadata = revisionMetadataFromRow(row),
): Readonly<AgentRevision> {
  const admitted = configurationRead("configuration", () => jsonObject(row.admitted_spec)) as {
    configuration_id: AgentRevision["configurationId"];
    configuration_kind: AgentRevision["configurationKind"];
    configuration_generation: AgentRevision["configurationGeneration"];
    draft_spec: AgentRevision["configuration"];
    harness: AgentRevision["harness"];
    compute: AgentRevision["compute"];
    sandbox_driver_id?: AgentRevision["sandboxDriverId"];
    sandbox_policy?: AgentRevision["sandboxPolicy"];
    harness_auth: AgentRevision["harnessAuth"] & { readonly protectedExecutionVersion?: number };
    credential_sources?: AgentRevision["credentialSources"];
    credential_deployment?: AgentRevision["credentialDeployment"];
    egress_plan?: AgentRevision["egressPlan"];
    execution_admission: StoredExecutionAdmission;
    secret_bindings?: AgentRevision["secretBindings"];
    gateway_token_service_instance_id?: AgentRevision["gatewayTokenServiceInstanceId"];
    plugins?: AgentRevision["plugins"];
    plugin_approvers?: AgentRevision["pluginApprovers"];
    repository_credentials?: AgentRevision["repositoryCredentials"];
  };
  // The protected marker fences old readers; standalone is fenced by its distinct
  // execution admission and TokenService snapshot shape instead.
  const { protectedExecutionVersion, ...harnessAuth } = admitted.harness_auth ?? {};
  const executionAdmission = executionAdmissionFromRow(
    admitted.execution_admission,
    admitted.sandbox_policy?.repositoryNetworkPolicy,
    {
      harness: admitted.harness,
      harnessAuth,
      ...(admitted.egress_plan === undefined ? {} : { egressPlan: admitted.egress_plan }),
      ...(admitted.credential_deployment === undefined
        ? {}
        : { credentialDeployment: admitted.credential_deployment }),
      ...(admitted.credential_sources === undefined
        ? {}
        : { credentialSources: admitted.credential_sources }),
    },
  );
  // Older readers require an exact Harness-auth shape, rejecting the protected
  // reader version before handing a revision to Compute. It grants no authority.
  const protectedAdmission = executionAdmission.mode === "protected";
  if (
    Object.hasOwn(admitted, "service_account") ||
    protectedExecutionVersion !== (protectedAdmission ? executionAdmission.version : undefined) ||
    !validHarnessAuthSnapshot(harnessAuth, text(row, "namespace_id"))
  ) {
    throw new SavedConfigurationReadError(
      "harnessAuth",
      "Persisted AgentRevision harness authentication is invalid or legacy.",
    );
  }
  if (!validCredentialSourceSnapshots(admitted.credential_sources)) {
    throw new SavedConfigurationReadError(
      "credentialSources",
      "Persisted AgentRevision credential sources are invalid.",
    );
  }
  if (
    !validStandaloneCredentialDeployment({
      namespaceId: metadata.namespaceId,
      executionAdmission,
      harnessAuth,
      harness: admitted.harness,
      ...(admitted.sandbox_driver_id === undefined
        ? {}
        : { sandboxDriverId: admitted.sandbox_driver_id }),
      ...(admitted.sandbox_policy === undefined ? {} : { sandboxPolicy: admitted.sandbox_policy }),
      ...(admitted.repository_credentials === undefined
        ? {}
        : { repositoryCredentials: admitted.repository_credentials }),
      ...(admitted.egress_plan === undefined ? {} : { egressPlan: admitted.egress_plan }),
      ...(admitted.plugins === undefined ? {} : { plugins: admitted.plugins }),
      ...(admitted.credential_deployment === undefined
        ? {}
        : { credentialDeployment: admitted.credential_deployment }),
      ...(admitted.credential_sources === undefined
        ? {}
        : { credentialSources: admitted.credential_sources }),
    })
  ) {
    throw new SavedConfigurationReadError(
      "configuration",
      "Persisted AgentRevision standalone credential binding is inconsistent.",
    );
  }
  const secretBindings =
    admitted.secret_bindings === undefined
      ? undefined
      : configurationRead("secretBindings", () =>
          secretBindingsFromJson(admitted.secret_bindings, metadata.namespaceId),
        );
  const hasGatewaySource = Object.keys(secretBindings ?? {}).length > 0;
  if (
    hasGatewaySource !== (admitted.gateway_token_service_instance_id !== undefined) ||
    (admitted.gateway_token_service_instance_id !== undefined &&
      !TOKEN_SERVICE_INSTANCE_IDENTIFIER.test(admitted.gateway_token_service_instance_id))
  ) {
    throw new SavedConfigurationReadError(
      "secretBindings",
      "Persisted AgentRevision Gateway credential owner is inconsistent.",
    );
  }
  if (!validPluginRevisionState(admitted.plugins)) {
    throw new SavedConfigurationReadError(
      "plugins",
      "Persisted AgentRevision plugin state is invalid.",
    );
  }
  if (!validPluginApprovers(admitted.plugin_approvers)) {
    throw new SavedConfigurationReadError(
      "pluginApprovers",
      "Persisted AgentRevision plugin approvers are invalid.",
    );
  }
  if (
    admitted.repository_credentials !== undefined &&
    (!validRepositoryRevisionState(admitted.repository_credentials) ||
      (executionAdmission.mode === "standalone" && executionAdmission.version === 8) !==
        (admitted.repository_credentials.authorization === "credential_source"))
  ) {
    throw new SavedConfigurationReadError(
      "repositoryCredentials",
      "Persisted AgentRevision repository credentials are invalid.",
    );
  }
  const networkProxy = configurationRead("networkProxy", () => networkProxyFromRow(row));
  const networkProxyAdmission = optionalText(row, "network_proxy_admission");
  const networkProxyTokenServiceInstanceId = optionalText(
    row,
    "network_proxy_token_service_instance_id",
  );
  return immutableCopy({
    ...metadata,
    configurationId: admitted.configuration_id,
    configurationKind: admitted.configuration_kind,
    configurationGeneration: admitted.configuration_generation,
    configuration: admitted.draft_spec,
    gatewayManagedMode: boolean(row, "gateway_managed_mode"),
    ...(networkProxy === undefined ? {} : { networkProxy }),
    ...(networkProxyTokenServiceInstanceId === undefined
      ? {}
      : { networkProxyTokenServiceInstanceId }),
    harness: admitted.harness,
    compute: {
      ...admitted.compute,
      ...(networkProxyAdmission === undefined ? {} : { networkProxyAdmission }),
    },
    ...(admitted.sandbox_policy === undefined ? {} : { sandboxPolicy: admitted.sandbox_policy }),
    ...(admitted.sandbox_driver_id === undefined
      ? {}
      : { sandboxDriverId: admitted.sandbox_driver_id }),
    ...(secretBindings === undefined ? {} : { secretBindings }),
    ...(admitted.gateway_token_service_instance_id === undefined
      ? {}
      : { gatewayTokenServiceInstanceId: admitted.gateway_token_service_instance_id }),
    ...(admitted.plugins === undefined ? {} : { plugins: admitted.plugins }),
    ...(admitted.plugin_approvers === undefined
      ? {}
      : { pluginApprovers: admitted.plugin_approvers }),
    ...(admitted.repository_credentials === undefined
      ? {}
      : { repositoryCredentials: admitted.repository_credentials }),
    harnessAuth,
    executionAdmission,
    ...(admitted.egress_plan === undefined ? {} : { egressPlan: admitted.egress_plan }),
    ...(admitted.credential_deployment === undefined
      ? {}
      : { credentialDeployment: admitted.credential_deployment }),
    ...(admitted.credential_sources === undefined
      ? {}
      : { credentialSources: admitted.credential_sources }),
    servicePrincipalId: text(row, "service_principal_id"),
  });
}

function revisionForBrowsingFromRow(row: PostgresRow): Readonly<AgentRevisionRead> {
  const metadata = revisionMetadataFromRow(row);
  return browseSavedConfiguration(metadata, () => {
    const revision = revisionFromRow(row, metadata);
    if (revision.harness.overrides === undefined || revision.harness.configuration === undefined) {
      throw new SavedConfigurationReadError(
        "configuration",
        "This revision predates recorded Harness settings.",
      );
    }
    return revision;
  });
}

function secretBindingsFromJson(value: unknown, namespaceId: string): SecretBindings | undefined {
  if (!NAMESPACE_IDENTIFIER.test(namespaceId)) {
    throw new PersistedStateInvalidError("Persisted Secret bindings have an invalid Namespace.");
  }
  let parsed: unknown;
  try {
    parsed = typeof value === "string" ? (JSON.parse(value) as unknown) : value;
  } catch {
    throw new PersistedStateInvalidError("Persisted Secret bindings are invalid.");
  }
  let normalized: SecretBindings;
  try {
    normalized = normalizeSecretBindings(parsed);
  } catch {
    throw new PersistedStateInvalidError("Persisted Secret bindings are invalid.");
  }
  for (const { source } of Object.values(normalized)) {
    if (source.namespaceId !== namespaceId || !CREDENTIAL_SOURCE_IDENTIFIER.test(source.id)) {
      throw new PersistedStateInvalidError(
        "Persisted Secret bindings reference invalid resources.",
      );
    }
  }
  return Object.keys(normalized).length === 0 ? undefined : immutableCopy(normalized);
}

function secretBindingsFromState(
  value: SecretBindings,
  namespaceId: string,
): SecretBindings | undefined {
  try {
    return secretBindingsFromJson(value, namespaceId);
  } catch (error) {
    if (error instanceof DependencyUnavailableError) {
      throw new ScopeViolationError("Secret bindings are invalid.");
    }
    throw error;
  }
}

function serializeSecretBindings(
  namespaceId: string,
  bindings: SecretBindings | undefined,
): string | null {
  const normalized =
    bindings === undefined ? undefined : secretBindingsFromState(bindings, namespaceId);
  return normalized === undefined ? null : JSON.stringify(normalized);
}

function referencedBindingIds(namespaceId: string, bindings?: SecretBindings): readonly string[] {
  const normalized = bindings && secretBindingsFromState(bindings, namespaceId);
  return [...new Set(Object.values(normalized ?? {}).map(({ source }) => source.id))];
}

/**
 * Unique constraints on caller-chosen names, mapped to the duplicate-name text the memory
 * store also raises. Identity (id) collisions stay generic. The caller was already authorized
 * to create (or rename) that resource kind in that scope, and the 409 alone reveals that the
 * name is taken, so naming the kind discloses nothing new.
 */
const NAME_CONFLICTS: Readonly<Record<string, string>> = Object.freeze({
  oauth_template_callback_collision: "This callback belongs to different OAuth endpoints.",
  agents_namespace_id_name_unique: AGENT_NAME_CONFLICT,
  secrets_namespace_id_name_unique: SECRET_NAME_CONFLICT,
  presets_namespace_id_name_unique: PRESET_NAME_CONFLICT,
  service_accounts_namespace_id_name_unique: SERVICE_ACCOUNT_NAME_CONFLICT,
  credential_sources_namespace_id_name_unique: CREDENTIAL_SOURCE_NAME_CONFLICT,
  // The inline `name ... UNIQUE` on occ.namespaces (0000_occ_initial.sql) gets this default name.
  namespaces_name_key: NAMESPACE_NAME_CONFLICT,
  // Not a name: the installation's inline UNIQUE (namespace_id, revision_id). A second
  // Sandbox for one revision is the state conflict the memory store raises, not an id collision.
  egress_installations_namespace_id_revision_id_key: EGRESS_REVISION_INSTALLED_CONFLICT,
  egress_installations_current_sandbox: EGRESS_SANDBOX_INSTALLED_CONFLICT,
});

const AUDIT_ROW_CHECKS = new Set([
  "audit_events_id_format",
  "audit_events_outcome_valid",
  "audit_events_details_object",
]);
// Tiers that refuse workload-produced rows below the shared limit.
const AUDIT_HEADROOM_CONSTRAINTS = new Set([
  "gateway_runtime_audit_capacity",
  "openshell_audit_capacity",
]);

function databaseError(error: unknown): Error {
  if (
    error instanceof ScopeViolationError ||
    error instanceof DependencyUnavailableError ||
    !(error instanceof Error)
  ) {
    return error instanceof Error
      ? error
      : new DependencyUnavailableError("The platform persistence repository is unavailable.");
  }

  const code = "code" in error && typeof error.code === "string" ? error.code : undefined;
  const constraint =
    "constraint" in error && typeof error.constraint === "string" ? error.constraint : undefined;
  if (constraint === "control_plane_audit_capacity") {
    return new AuditAppendUnavailableError("AUDIT_CAPACITY_EXCEEDED");
  }
  if (constraint !== undefined && AUDIT_HEADROOM_CONSTRAINTS.has(constraint)) {
    return new AuditAppendUnavailableError("AUDIT_HEADROOM_EXCEEDED");
  }
  // Preserve the existing scope error for an audit row that violates the ledger schema.
  const invalidAuditRow =
    code === "23502" || (constraint !== undefined && AUDIT_ROW_CHECKS.has(constraint));
  if (
    ("table" in error && error.table === "audit_events" && !invalidAuditRow) ||
    constraint === "control_plane_audit_event_size"
  ) {
    return new AuditAppendUnavailableError();
  }
  if (code === "23514" && constraint === "held_authentication_session_is_current") {
    return new CallerStateDeniedError("The assigning session is no longer current.");
  }
  if (code === "23514" && constraint === "legacy_repository_policy_reset_not_ready") {
    return new LegacyRepositoryPolicyResetNotReadyError();
  }
  if (code === "23514" && constraint === "repository_session_admission_not_withdrawn") {
    return new RepositorySessionWithdrawnError();
  }
  if (code === "23505") {
    const nameConflict =
      constraint !== undefined && Object.hasOwn(NAME_CONFLICTS, constraint)
        ? NAME_CONFLICTS[constraint]
        : undefined;
    if (nameConflict !== undefined) {
      return new ResourceStateConflictError(nameConflict);
    }
    return new ResourceConflictError(
      "A platform resource with this identity or name already exists.",
    );
  }
  if (
    code === "23001" ||
    code === "23503" ||
    code === "23514" ||
    code === "23502" ||
    code === "55000"
  ) {
    return new ScopeViolationError("The resource violates its exact platform ownership or state.");
  }
  if (queryAbandonedByClient(error)) {
    return new DependencyUnavailableError("The platform persistence query timeout expired.");
  }
  if (code === "55P03") {
    // A lock timeout is transient contention, retryable like a statement timeout (57014).
    return new DependencyUnavailableError("The platform persistence lock timeout expired.");
  }
  if (code === "40001" || code === "40P01") {
    // A serialization failure or deadlock aborts the whole transaction before
    // COMMIT (see commitOutcomeUnknown), so the caller can safely retry it.
    return new DependencyUnavailableError(
      "The platform persistence transaction conflicted with a concurrent transaction.",
    );
  }
  if (
    code?.startsWith("08") ||
    code?.startsWith("53") ||
    code?.startsWith("57") ||
    code === "3D000" ||
    code === "3F000" ||
    code === "42P01" ||
    code === "ECONNREFUSED" ||
    code === "ECONNRESET" ||
    code === "ETIMEDOUT"
  ) {
    return new DependencyUnavailableError("The platform persistence repository is unavailable.");
  }
  return error;
}

/**
 * pg's client-side `query_timeout` rejects with this code-less error and leaves the statement
 * running on the connection, so anything queued after it would wait for it. The message comes
 * from pg/lib/client.js (`query_timeout` handling); recheck it when upgrading pg.
 */
function queryAbandonedByClient(error: unknown): boolean {
  return error instanceof Error && !("code" in error) && error.message === "Query read timeout";
}

function commitOutcomeUnknown(error: unknown): boolean {
  const code =
    error instanceof DatabaseError && typeof error.code === "string" ? error.code : undefined;
  // Only server responses that establish transaction rejection prove no commit.
  // 40003 and arbitrary SQLSTATEs retain the possibly committed outcome.
  return !(
    code !== undefined &&
    (/^23[0-9A-Z]{3}$/.test(code) || code === "40001" || code === "40P01" || code === "25P02")
  );
}

function auditDetails(event: AuditEvent): Record<string, unknown> | undefined {
  const details: Record<string, unknown> = { ...(event.details ?? {}) };
  if (AUDIT_METADATA_KEY in details) {
    throw new ScopeViolationError("The audit details contain reserved persistence metadata.");
  }

  const metadata: Record<string, unknown> = {};
  for (const key of [
    "schemaVersion",
    "source",
    "requestId",
    "admissionDecisionId",
    "actor",
    "iamDriverId",
    "authorization",
    "decisionReason",
    "reasonCode",
  ] as const) {
    const value = event[key];
    if (value !== undefined) {
      metadata[key] = value;
    }
  }
  if (Object.keys(metadata).length > 0) {
    details[AUDIT_METADATA_KEY] = metadata;
  }
  return Object.keys(details).length > 0 ? details : undefined;
}

async function appendAuditRow(
  client: PostgresQueryClient,
  event: AuditEvent,
  matchOccurredAt = true,
) {
  const details = auditDetails(event);
  const values = [
    event.id,
    event.occurredAt,
    event.kind,
    event.actorId,
    event.action,
    event.namespaceId ?? null,
    event.resource.kind,
    event.resource.id,
    event.outcome,
    details === undefined ? null : JSON.stringify(details),
  ];
  let inserted;
  try {
    // Skip known IDs before the insert trigger checks capacity. A concurrent
    // delivery may still win the insert, so read the stored row on either conflict.
    inserted = await client.query(
      `INSERT INTO occ.audit_events
       (id, occurred_at, kind, actor_id, action, namespace_id, resource_kind, resource_id,
        outcome, details)
       SELECT $1, $2::timestamptz, $3, $4, $5, $6, $7, $8, $9, $10::jsonb
       WHERE NOT EXISTS (SELECT 1 FROM occ.audit_events WHERE id = $1)
       ON CONFLICT (id) DO NOTHING`,
      values,
    );
  } catch (error) {
    const mapped = databaseError(error);
    throw mapped instanceof AuditAppendUnavailableError || mapped instanceof ScopeViolationError
      ? mapped
      : new AuditAppendUnavailableError();
  }
  if (inserted.rowCount === 0) {
    // Hold a KEY SHARE lock on the existing event via SECURITY DEFINER so
    // concurrent metadata expiry cannot delete and allow ID reuse before content attaches.
    await client.query("SELECT occ.hold_audit_event($1)", [event.id]);
    // Runtime producers with deterministic eventIds can re-emit identical evidence with
    // a new wall-clock occurredAt after a restart. Keep the original occurred_at immutable
    // and accept only when every non-timestamp evidence field matches exactly.
    const sameEvent = matchOccurredAt
      ? await client.query(
          `SELECT id FROM occ.audit_events
           WHERE id = $1 AND occurred_at = $2::timestamptz AND kind = $3
             AND actor_id = $4 AND action = $5 AND namespace_id IS NOT DISTINCT FROM $6
             AND resource_kind = $7 AND resource_id = $8 AND outcome = $9
             AND details IS NOT DISTINCT FROM $10::jsonb`,
          values,
        )
      : await client.query(
          `SELECT id FROM occ.audit_events
           WHERE id = $1 AND kind = $2 AND actor_id = $3 AND action = $4
             AND namespace_id IS NOT DISTINCT FROM $5 AND resource_kind = $6
             AND resource_id = $7 AND outcome = $8
             AND details IS NOT DISTINCT FROM $9::jsonb`,
          [values[0], ...values.slice(2)],
        );
    if (sameEvent.rowCount !== 1) {
      const purged = await client.query(
        `SELECT 1 FROM occ.deleted_agents d WHERE d.agent_id=occ.audit_agent_owner($1,$2,$3,$4::jsonb)
          AND d.namespace_id=$1 AND d.audit_disposition IN ('delete_requested','deleted')
          AND NOT EXISTS (SELECT 1 FROM occ.audit_events WHERE id=$5)`,
        [event.namespaceId ?? null, event.resource.kind, event.resource.id, values[9], event.id],
      );
      if (purged.rowCount === 1) {
        return false;
      }
      throw new ResourceConflictError("The audit event ID already identifies different evidence.");
    }
  }
  return true;
}

const SANDBOX_UUID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

function assertSandboxUuid(sandboxId: string): void {
  if (!SANDBOX_UUID_PATTERN.test(sandboxId)) {
    throw new ScopeViolationError("The Sandbox ID must be a lowercase UUID.");
  }
}

async function appendAuditRows(client: PostgresQueryClient, events: readonly AuditEvent[]) {
  if (events.length === 0) {
    return;
  }
  const ids: string[] = [];
  const occurredAts: string[] = [];
  const kinds: string[] = [];
  const actorIds: string[] = [];
  const actions: string[] = [];
  const namespaceIds: (string | null)[] = [];
  const resourceKinds: string[] = [];
  const resourceIds: string[] = [];
  const outcomes: string[] = [];
  const detailsValues: (string | null)[] = [];
  for (const event of events) {
    const details = auditDetails(event);
    ids.push(event.id);
    occurredAts.push(event.occurredAt);
    kinds.push(event.kind);
    actorIds.push(event.actorId);
    actions.push(event.action);
    namespaceIds.push(event.namespaceId ?? null);
    resourceKinds.push(event.resource.kind);
    resourceIds.push(event.resource.id);
    outcomes.push(event.outcome);
    detailsValues.push(details === undefined ? null : JSON.stringify(details));
  }
  const values = [
    ids,
    occurredAts,
    kinds,
    actorIds,
    actions,
    namespaceIds,
    resourceKinds,
    resourceIds,
    outcomes,
    detailsValues,
  ];
  let inserted;
  try {
    // Skip known IDs before the insert trigger checks capacity. A concurrent
    // delivery may still win the insert, so verify every event on any conflict.
    inserted = await client.query(
      `INSERT INTO occ.audit_events
       (id, occurred_at, kind, actor_id, action, namespace_id, resource_kind, resource_id,
        outcome, details)
       SELECT incoming.id, incoming.occurred_at, incoming.kind, incoming.actor_id, incoming.action,
              incoming.namespace_id, incoming.resource_kind, incoming.resource_id,
              incoming.outcome, incoming.details
       FROM unnest(
         $1::text[], $2::timestamptz[], $3::text[], $4::text[], $5::text[],
         $6::text[], $7::text[], $8::text[], $9::text[], $10::jsonb[]
       ) AS incoming(
         id, occurred_at, kind, actor_id, action, namespace_id,
         resource_kind, resource_id, outcome, details
       )
       WHERE NOT EXISTS (SELECT 1 FROM occ.audit_events AS existing WHERE existing.id = incoming.id)
       ON CONFLICT (id) DO NOTHING`,
      values,
    );
  } catch (error) {
    const mapped = databaseError(error);
    throw mapped instanceof AuditAppendUnavailableError || mapped instanceof ScopeViolationError
      ? mapped
      : new AuditAppendUnavailableError();
  }
  if ((inserted.rowCount ?? 0) < events.length) {
    const sameEvents = await client.query(
      `SELECT count(*)::integer AS matched
       FROM unnest(
         $1::text[], $2::timestamptz[], $3::text[], $4::text[], $5::text[],
         $6::text[], $7::text[], $8::text[], $9::text[], $10::jsonb[]
       ) AS incoming(
         id, occurred_at, kind, actor_id, action, namespace_id,
         resource_kind, resource_id, outcome, details
       )
       LEFT JOIN occ.audit_events AS existing ON existing.id = incoming.id
       WHERE (existing.id IS NOT NULL AND existing.occurred_at = incoming.occurred_at
        AND existing.kind = incoming.kind
        AND existing.actor_id = incoming.actor_id
        AND existing.action = incoming.action
        AND existing.namespace_id IS NOT DISTINCT FROM incoming.namespace_id
        AND existing.resource_kind = incoming.resource_kind
        AND existing.resource_id = incoming.resource_id
        AND existing.outcome = incoming.outcome
        AND existing.details IS NOT DISTINCT FROM incoming.details)
       OR (existing.id IS NULL AND EXISTS (SELECT 1 FROM occ.deleted_agents d
          WHERE d.namespace_id=incoming.namespace_id AND d.audit_disposition IN ('delete_requested','deleted')
            AND d.agent_id=occ.audit_agent_owner(incoming.namespace_id,incoming.resource_kind,incoming.resource_id,incoming.details)))`,
      values,
    );
    const matched = Number(decodeQueryRows(sameEvents)[0]?.matched ?? 0);
    if (matched !== events.length) {
      throw new ResourceConflictError("The audit event ID already identifies different evidence.");
    }
  }
}

const receiptAuditFactory = new AuditEventFactory();

export type ReceiptAuditScope = {
  installationId: string;
  namespaceId: string;
  agentId: string;
  revisionId: string;
};
export type ReceiptAuditDetails =
  | { policy: "repository_send"; receiptId: string; operationId?: string }
  | {
      policy: "egress_send";
      senderId: string;
      senderGeneration: number;
      instanceId: string;
      useId: string;
      attemptId: string;
    };
export type ReceiptAuditObserver = (scope: ReceiptAuditScope, receipt: ReceiptAuditDetails) => void;

/** Build an observation after the receipt owner has authorized the send. */
function receiptAuthorizationEvent(
  scope: ReceiptAuditScope,
  receipt: ReceiptAuditDetails,
): AuditEvent | undefined {
  const action = "openclaw.runtime.policy.decided";
  const projection = projectRuntimeAgentAuditDetails(action, {
    ...receipt,
    decision: "allow",
    runtimeSource: "occ",
    agentRevisionId: scope.revisionId,
  });
  if (!projection) {
    return undefined;
  }
  return receiptAuditFactory.create({
    installationId: scope.installationId,
    namespaceId: scope.namespaceId,
    resource: { kind: "agent", id: scope.agentId, namespaceId: scope.namespaceId },
    kind: "runtime_activity",
    actor: { unresolved: true },
    action,
    outcome: "success",
    details: projection.details,
  });
}

function auditFromRow(row: PostgresRow, installationId: string): Readonly<AuditEvent> {
  const namespaceId = optionalText(row, "namespace_id");
  const resourceKind = text(row, "resource_kind");
  const outcome = text(row, "outcome");
  const kind = text(row, "kind");
  if (
    !RESOURCE_KINDS.has(resourceKind) ||
    !["success", "denied", "failure"].includes(outcome) ||
    ![
      "bootstrap",
      "mutation",
      "access",
      "authorization_denial",
      "api_request",
      "runtime_activity",
    ].includes(kind)
  ) {
    throw new PersistedStateInvalidError("Persisted audit evidence contains an invalid event.");
  }

  const rawDetails = row.details === null ? undefined : jsonObject(row.details);
  const details = rawDetails === undefined ? undefined : { ...rawDetails };
  const rawMetadata = details?.[AUDIT_METADATA_KEY];
  if (details !== undefined) {
    delete details[AUDIT_METADATA_KEY];
  }
  const storedMetadata = rawMetadata === undefined ? {} : jsonObject(rawMetadata);
  const metadata: Record<string, unknown> = {};
  for (const key of [
    "schemaVersion",
    "source",
    "requestId",
    "admissionDecisionId",
    "actor",
    "iamDriverId",
    "authorization",
    "decisionReason",
    "reasonCode",
  ] as const) {
    if (Object.hasOwn(storedMetadata, key)) {
      metadata[key] = storedMetadata[key];
    }
  }

  return immutableCopy({
    id: text(row, "id"),
    installationId,
    ...(namespaceId === undefined ? {} : { namespaceId }),
    occurredAt: timestamp(row, "occurred_at"),
    kind: kind as AuditEvent["kind"],
    actorId: text(row, "actor_id"),
    action: text(row, "action"),
    resource: {
      kind: resourceKind as AuditEvent["resource"]["kind"],
      id: text(row, "resource_id"),
      ...(namespaceId === undefined ? {} : { namespaceId }),
    },
    outcome: outcome as AuditEvent["outcome"],
    ...metadata,
    ...(details === undefined || Object.keys(details).length === 0 ? {} : { details }),
  });
}

function timestampDate(row: PostgresRow, key: string): Date {
  return new Date(timestamp(row, key));
}

const PROVISIONING_CLAIM_OWNER_CTE = `owner AS MATERIALIZED (
  SELECT work.*
  FROM occ.controller_work AS work
  JOIN occ.agent_provisioning_work AS provisioning
    ON provisioning.work_id = work.idempotency_key
  WHERE provisioning.work_id = $1
    AND work.work_kind = 'provisioning'
    AND work.namespace_id = provisioning.namespace_id
    AND work.agent_id IS NULL
    AND work.actor_id = provisioning.actor_id
    AND work.revision_id IS NULL
    AND work.namespace_target IS NULL
    AND work.agent_target IS NULL
    AND work.state = 'claimed'
    AND work.claim_token = $2::uuid
    AND work.lease_expires_at > clock_timestamp()
  FOR UPDATE OF work
)`;

function provisioningRecordFromRow(row: PostgresRow): Readonly<AgentProvisioningRecord> {
  const status = text(row, "status");
  if (
    status !== "queued" &&
    status !== "running" &&
    status !== "failed" &&
    status !== "succeeded" &&
    status !== "cancelled"
  ) {
    throw new PersistedStateInvalidError("Persisted Agent provisioning status is invalid.");
  }
  const completedPhase = text(row, "completed_phase");
  if (
    completedPhase !== "admitted" &&
    completedPhase !== "configuration" &&
    completedPhase !== "transport" &&
    completedPhase !== "handoff"
  ) {
    throw new PersistedStateInvalidError("Persisted Agent provisioning phase is invalid.");
  }
  const agentId = optionalText(row, "agent_id");
  const configurationId = optionalText(row, "configuration_id");
  return copyProvisioningRecord({
    workId: text(row, "work_id"),
    namespaceId: text(row, "namespace_id"),
    ...(agentId === undefined ? {} : { agentId }),
    ...(configurationId === undefined ? {} : { configurationId }),
    actorId: text(row, "actor_id"),
    requestId: text(row, "request_id"),
    requestFingerprint: text(row, "request_fingerprint"),
    status,
    completedPhase,
    ...(row.revision_id === null || row.revision_id === undefined
      ? {}
      : { revisionId: text(row, "revision_id") }),
    plan: jsonObject(row.plan),
    progress: jsonObject(row.progress),
    createdAt: timestampDate(row, "created_at"),
    updatedAt: timestampDate(row, "updated_at"),
  });
}

function pendingEffect(value: Readonly<Record<string, unknown>>): unknown {
  return value.pendingEffect;
}

function effectReceipt(value: Readonly<Record<string, unknown>>): unknown {
  return value.effectReceipt;
}

function recordValue(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

function pendingEffectMatchesReceipt(progress: Readonly<Record<string, unknown>>): boolean {
  const pending = recordValue(pendingEffect(progress));
  const receipt = recordValue(effectReceipt(progress));
  if (pending === undefined || receipt === undefined) {
    return false;
  }
  return (
    (pending.kind === "configuration" || pending.kind === "transport") &&
    typeof pending.owner === "string" &&
    pending.owner.length > 0 &&
    typeof pending.targetId === "string" &&
    pending.targetId.length > 0 &&
    pending.kind === receipt.kind &&
    pending.owner === receipt.owner &&
    pending.targetId === receipt.targetId
  );
}

function pendingEffectChanged(
  current: Readonly<Record<string, unknown>>,
  next: AgentProvisioningCheckpoint,
): boolean {
  if (next.progress === undefined) {
    return false;
  }
  const currentPending = pendingEffect(current);
  const nextPending = pendingEffect(next.progress);
  if (currentPending !== undefined && nextPending === undefined) {
    return !pendingEffectMatchesReceipt(current);
  }
  return (
    currentPending !== undefined &&
    nextPending !== undefined &&
    !isDeepStrictEqual(currentPending, nextPending)
  );
}

function validateProvisioningProgressStep(
  current: Readonly<AgentProvisioningRecord>,
  next: AgentProvisioningCheckpoint,
): void {
  if (!phaseAtLeast(next.completedPhase, current.completedPhase)) {
    throw new ScopeViolationError("Agent provisioning checkpoints cannot move backward.");
  }
  if (pendingEffectChanged(current.progress, next)) {
    throw new ScopeViolationError("Agent provisioning pending effects cannot be replaced.");
  }
}

function restrictionFromRow(row: PostgresRow): Readonly<Restriction> {
  const namespaceId = optionalText(row, "namespace_id");
  const action = text(row, "action");
  const resourceKind = text(row, "resource_kind");
  const resourceId = optionalText(row, "resource_id");
  if (
    !PERMISSION_ACTIONS.has(action) ||
    !RESOURCE_KINDS.has(resourceKind) ||
    text(row, "effect") !== "deny"
  ) {
    throw new PersistedStateInvalidError("Persisted IAM restriction is invalid.");
  }
  return immutableCopy({
    id: text(row, "id"),
    ...(namespaceId === undefined ? {} : { namespaceId }),
    action: action as Restriction["action"],
    resourceKind: resourceKind as Restriction["resourceKind"],
    ...(resourceId === undefined ? {} : { resourceId }),
    effect: "deny" as const,
  });
}

function permissions(value: unknown): readonly Permission[] {
  const parsed = typeof value === "string" ? (JSON.parse(value) as unknown) : value;
  if (!Array.isArray(parsed)) {
    throw new PersistedStateInvalidError("Persisted IAM permissions must be an array.");
  }
  return Object.freeze(
    parsed.map((permission): Permission => {
      if (
        permission === null ||
        typeof permission !== "object" ||
        typeof permission.action !== "string" ||
        !PERMISSION_ACTIONS.has(permission.action) ||
        typeof permission.resourceKind !== "string" ||
        !RESOURCE_KINDS.has(permission.resourceKind)
      ) {
        throw new PersistedStateInvalidError("Persisted IAM permissions are invalid.");
      }
      // A new object of two strings: freezing it is all a copy would add.
      return Object.freeze({
        action: permission.action as Permission["action"],
        resourceKind: permission.resourceKind as Permission["resourceKind"],
      });
    }),
  );
}

/** The advisory lock that serializes writes of durable authority with the `iam` configuration. */
const IAM_CONFIGURATION_LOCK_KEY = "occ:iam-configuration";

/** A LIKE pattern for IDs that start with `prefix`, which contains `_`. */
function prefixPattern(prefix: string): string {
  return `${prefix.replaceAll("_", "\\_")}%`;
}

const auditReceiptTimeouts = [
  ["lock_timeout", 1000],
  ["statement_timeout", 3000],
] as const;

/**
 * Cap transaction-local millisecond GUC timeouts using `current_setting(name)` instead of
 * scanning `pg_catalog.pg_settings` (which materializes every server GUC on every call).
 * Preserves `0` as unlimited, unit-suffixed values (`ms`/`s`/`min`/`h`/`d`), tighter caller
 * `SET LOCAL` values, and transaction-local scope (failing closed on unknown parameters).
 */
async function capLocalTimeoutsMs(
  query: (
    statement: string,
    parameters?: readonly unknown[],
  ) => Promise<{ rows: unknown[]; rowCount: number | null }>,
  limits: readonly (readonly [name: string, maxMs: number])[],
): Promise<void> {
  const names = limits.map(([name]) => name);
  const maximums = limits.map(([, maxMs]) => maxMs);
  await query(
    `SELECT pg_catalog.set_config(
       limits.name,
       CASE WHEN limits.current_ms = 0 THEN limits.maximum::text
            ELSE LEAST(limits.current_ms, limits.maximum)::text END,
       true
     )
     FROM (
       SELECT
         v.name,
         v.maximum,
         round(EXTRACT(EPOCH FROM pg_catalog.current_setting(v.name)::interval) * 1000)::bigint AS current_ms
       FROM unnest($1::text[], $2::bigint[]) AS v(name, maximum)
     ) AS limits`,
    [names, maximums],
  );
}

export interface GatewayRuntimeAuditGrant {
  readonly namespaceId: string;
  readonly agentId: string;
  readonly agentRevisionId: string;
  readonly runtimeSource: "openclaw" | "codex";
}

type StoredGatewayRuntimeGrant = GatewayRuntimeAuditGrant & { readonly tokenDigest: string };

interface GatewayRuntimeReplayRegistration {
  readonly endpoint: string;
  readonly replayVerifier: string;
}

interface GatewayRuntimeReplayScope {
  readonly revisionId: string;
  readonly source: "openclaw" | "codex";
  readonly endpoint: string;
  readonly verifier: string;
}

export class PostgresPlatformState implements PlatformStateStore {
  private lifecycleTimer: ReturnType<typeof setTimeout> | undefined;
  private lifecycleActive: AbortController | undefined;
  private lifecycleWakePending = false;
  private lifecycleUsers = 0;

  startAuditLifecycle(): void {
    this.lifecycleUsers++;
    this.wakeAuditLifecycle();
  }
  stopAuditLifecycle(): void {
    this.lifecycleUsers = Math.max(0, this.lifecycleUsers - 1);
    if (this.lifecycleUsers === 0) {
      clearTimeout(this.lifecycleTimer);
      this.lifecycleTimer = undefined;
      this.lifecycleActive?.abort();
    }
  }
  wakeAuditLifecycle(): void {
    if (!this.lifecycleUsers) {
      return;
    }
    if (this.lifecycleActive) {
      this.lifecycleWakePending = true;
      return;
    }
    clearTimeout(this.lifecycleTimer);
    this.lifecycleTimer = setTimeout(() => void this.auditLifecycleBatch(), 0);
    this.lifecycleTimer.unref?.();
  }
  private async auditLifecycleBatch(): Promise<void> {
    if (!this.lifecycleUsers || this.lifecycleActive) {
      return;
    }
    this.lifecycleTimer = undefined;
    const controller = new AbortController();
    this.lifecycleActive = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(1500)]);
    let client: PostgresClient | undefined;
    let released = false;
    let broken = false;
    let more = false;
    const release = (discard: boolean) => {
      if (client && !released) {
        released = true;
        client.release(discard);
      }
    };
    const onError = () => {
      broken = true;
    };
    const onAbort = () => {
      broken = true;
      release(true);
    };
    try {
      client = await checkoutAuditClient(this.auditPool, signal);
      client.on?.("error", onError);
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) {
        throw new Error("Audit lifecycle stopped");
      }
      const transaction = async (run: () => Promise<void>) => {
        try {
          await client!.query("BEGIN");
          await capLocalTimeoutsMs(
            (s, p) => client!.query(s, p),
            [
              ["statement_timeout", 500],
              ["lock_timeout", 100],
            ],
          );
          await run();
          await client!.query("COMMIT");
        } catch (error) {
          if (!released && !broken) {
            try {
              await client!.query("ROLLBACK");
            } catch {
              broken = true;
            }
          }
          if (!controller.signal.aborted) {
            this.auditDelivery.recordFailure("AUDIT_LIFECYCLE_UNAVAILABLE");
          }
          if (broken || signal.aborted) {
            throw error;
          }
        }
      };
      // Expiry must commit independently of a blocked purge, and vice versa.
      await transaction(async () => {
        const expired = await client!.query(
          "SELECT occ.expire_audit_content(100) AS content, occ.expire_audit_metadata(100) AS metadata",
        );
        const row = expired.rows[0] as { content?: unknown; metadata?: unknown } | undefined;
        more ||= Number(row?.content ?? 0) >= 100 || Number(row?.metadata ?? 0) >= 100;
      });
      let purgeFailed = false;
      await transaction(async () => {
        const result = await client!.query("SELECT occ.purge_agent_audit_batch(100) AS removed");
        purgeFailed = Number((result.rows[0] as { removed?: unknown } | undefined)?.removed) === -2;
        const pending = await client!.query(
          "SELECT EXISTS (SELECT 1 FROM occ.agent_audit_deletion_jobs WHERE completed_at IS NULL AND blocked_reason IS NULL) AS pending",
        );
        more ||= (pending.rows[0] as { pending?: boolean } | undefined)?.pending === true;
      });
      if (purgeFailed) {
        this.auditDelivery.recordFailure("AUDIT_LIFECYCLE_UNAVAILABLE");
      }
    } catch {
      if (client && !released && !broken) {
        try {
          await client.query("ROLLBACK");
        } catch {
          broken = true;
        }
      }
      if (!controller.signal.aborted) {
        this.auditDelivery.recordFailure("AUDIT_LIFECYCLE_UNAVAILABLE");
      }
    } finally {
      signal.removeEventListener("abort", onAbort);
      release(broken);
      client?.removeListener?.("error", onError);
      this.lifecycleActive = undefined;
      if (this.lifecycleUsers) {
        const delay = this.lifecycleWakePending ? 0 : more ? 250 : 30_000;
        this.lifecycleWakePending = false;
        this.lifecycleTimer = setTimeout(() => void this.auditLifecycleBatch(), delay);
        this.lifecycleTimer.unref?.();
      }
    }
  }
  readonly captureObserver: AuditCaptureObserver;
  readonly auditSink: PlatformAuditSink;
  readonly auditDelivery: BackgroundAuditDelivery;
  private readonly pool: PostgresPool;
  private readonly auditPool: PostgresPool;
  private readonly auditReceiptAuthorizations: boolean;
  private readonly queueOptions: PostgresWorkQueueOptions;
  private readonly preparedTokenProof: NonNullable<
    PostgresPlatformStateOptions["preparedTokenProof"]
  >;
  private knownInstallationId: string | undefined;
  private bootstrapNativeIAM: PersistedNativeIAMState | undefined;
  private readonly contexts = new WeakMap<PlatformUnitOfWork, TransactionContext>();
  private readonly currentTransaction = new AsyncLocalStorage<TransactionContext>();

  constructor(pool: PostgresPool, options: PostgresPlatformStateOptions = {}) {
    this.pool = pool;
    this.auditPool = options.auditPool ?? pool;
    this.preparedTokenProof =
      options.preparedTokenProof ?? (() => ({ current: async () => false }));
    this.auditReceiptAuthorizations = options.auditReceiptAuthorizations === true;
    this.queueOptions = Object.freeze({ ...(options.workQueue ?? {}) });
    this.bootstrapNativeIAM = options.bootstrapNativeIAM;
    const auditWriteTimeoutMs = options.auditWriteTimeoutMs;
    const uncertainContentWrites = new Set<string>();
    this.auditDelivery = new BackgroundAuditDelivery({
      ...options.auditDelivery,
      onDisposition: (event, outcome) => {
        uncertainContentWrites.delete(event.id);
        options.auditDelivery?.onDisposition?.(event, outcome);
      },
      write: async (event, signal, content, replayRefs) => {
        let client: PostgresClient;
        try {
          client = await checkoutAuditClient(this.auditPool, signal);
        } catch {
          throw new AuditWriteFailure("AUDIT_WRITER_UNAVAILABLE", "rejected");
        }
        let discard = false;
        let released = false;
        let committing = false;
        let lostContent = 0;
        let transportError: Error | undefined;
        const release = (destroy: boolean) => {
          if (!released) {
            released = true;
            client.release(destroy);
          }
        };
        const onTransportError = (error: Error) => {
          transportError ??= error;
          discard = true;
        };
        const onAbort = () => {
          discard = true;
          release(true);
        };
        try {
          client.on?.("error", onTransportError);
          signal.addEventListener("abort", onAbort, { once: true });
          if (signal.aborted) {
            onAbort();
            throw new Error("Audit writer closed");
          }
          await client.query("BEGIN");
          await capLocalTimeoutsMs(
            (statement, parameters) => client.query(statement, parameters),
            [
              ["statement_timeout", auditWriteTimeoutMs ?? 2_000],
              ["lock_timeout", auditWriteTimeoutMs ?? 2_000],
            ],
          );
          const installation = await client.query("SELECT id FROM occ.installation WHERE id = $1", [
            event.installationId,
          ]);
          if (installation.rowCount !== 1 || event.resource.namespaceId !== event.namespaceId) {
            throw new ScopeViolationError("The audit event scope does not match.");
          }
          const evidence = event;
          const matchOccurredAt = evidence.source !== "openclaw" && evidence.source !== "codex";
          const retained = await appendAuditRow(client, evidence, matchOccurredAt);
          if (content?.length || evidence.content?.length) {
            // A quota wait must yield its shared capture-policy locks well before
            // an administrator's policy transaction deadline. Retry only evidence.
            await capLocalTimeoutsMs(
              (statement, parameters) => client.query(statement, parameters),
              [["lock_timeout", 100]],
            );
          }
          lostContent = retained
            ? await appendProtectedAuditContent(
                client,
                evidence,
                content,
                uncertainContentWrites.has(event.id),
                replayRefs,
              )
            : 0;
          committing = true;
          const committed = await client.query("COMMIT");
          if ((committed as { command?: unknown }).command !== "COMMIT") {
            throw new Error("Audit commit was not acknowledged");
          }
          committing = false;
          uncertainContentWrites.delete(event.id);
          for (let i = 0; i < lostContent; i++) {
            this.auditDelivery.recordContentLoss("AUDIT_CONTENT_UNAVAILABLE");
          }
        } catch (error) {
          const uncertain =
            committing && (transportError !== undefined || commitOutcomeUnknown(error));
          if (uncertain && lostContent > 0) {
            uncertainContentWrites.add(event.id);
          }
          discard ||= transportError !== undefined || queryAbandonedByClient(error) || committing;
          if (!discard && !released) {
            try {
              await client.query("ROLLBACK");
            } catch {
              discard = true;
            }
          }
          const code =
            typeof error === "object" &&
            error !== null &&
            "reasonCode" in error &&
            typeof error.reasonCode === "string"
              ? error.reasonCode
              : "AUDIT_WRITER_UNAVAILABLE";
          throw new AuditWriteFailure(code, uncertain ? "unconfirmed" : "rejected");
        } finally {
          signal.removeEventListener("abort", onAbort);
          try {
            release(discard);
          } finally {
            client.removeListener?.("error", onTransportError);
          }
        }
      },
    });
    this.auditSink = { append: async (event) => this.auditDelivery.enqueue(event) };
    this.captureObserver = new AuditCaptureObserver({
      load: (installationId, namespaceId, signal) =>
        this.loadEffectiveCapturePolicy(installationId, namespaceId, signal),
      startup: (installationId, signal, recentNamespaceIds) =>
        this.loadCaptureStartup(installationId, signal, recentNamespaceIds),
      failure: (reason) => this.auditDelivery.recordFailure(reason),
      deliver: (event, content) => {
        if (
          event.kind === "runtime_activity" &&
          (event.source === "openclaw" || event.source === "codex") &&
          projectRuntimeAgentAuditDetails(event.action, event.details)
        ) {
          this.auditDelivery.enqueue(event, content);
        } else if (
          event.action === "openclaw.agents.chat.admitted" ||
          event.action === "openclaw.agents.chat.completed" ||
          event.action === "openclaw.agents.chat.failed" ||
          event.action === "openclaw.agents.chat.interrupted"
        ) {
          const details = event.details ?? {};
          if (
            event.kind !== "mutation" ||
            event.source !== "occ" ||
            !projectAgentHttpChatAuditDetails(
              event.action,
              details.revisionId,
              details.messageCount,
              details.completionIdHash,
              undefined,
            )
          ) {
            this.auditDelivery.recordLoss("AUDIT_EVENT_INVALID");
            return;
          }
          this.auditDelivery.enqueue(event, content);
        } else {
          this.observeProtectedAudit(event, content);
        }
      },
      loss: (reason) => this.auditDelivery.recordContentLoss(reason),
    });
  }

  private async loadEffectiveCapturePolicy(
    installationId: string,
    namespaceId: string,
    cancel: AbortSignal,
  ) {
    const signal = AbortSignal.any([cancel, AbortSignal.timeout(2000)]);
    const client = await checkoutAuditClient(this.auditPool, signal);
    let released = false;
    let broken = false;
    const release = (discard: boolean) => {
      if (!released) {
        released = true;
        client.release(discard);
      }
    };
    const onError = () => {
      broken = true;
    };
    const onAbort = () => {
      broken = true;
      release(true);
    };
    client.on?.("error", onError);
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      if (signal.aborted) {
        onAbort();
        throw new Error("Audit policy lookup expired");
      }
      const result = await client.query(
        `SELECT i.version,i.enabled,i.allow_namespace_override,i.allow_audit_deletion,
        i.content_retention_days,i.max_item_bytes,i.capacity_bytes,n.version AS namespace_version,n.enabled AS namespace_enabled
        FROM occ.installation_audit_capture_policy i LEFT JOIN occ.namespace_audit_capture_policy n
          ON n.installation_id=i.installation_id AND n.namespace_id=$2 WHERE i.installation_id=$1`,
        [installationId, namespaceId],
      );
      const row = result.rows[0] as Record<string, unknown> | undefined;
      if (!row) {
        return effectiveCapturePolicy();
      }
      const controls = {
        allowNamespaceOverride: row.allow_namespace_override === true,
        allowAuditDeletion: row.allow_audit_deletion === true,
      };
      const policy: import("@openclaw-enterprise/contracts").InstallationAuditCapturePolicy =
        row.enabled === true
          ? {
              enabled: true,
              ...controls,
              contentRetentionDays: Number(row.content_retention_days),
              maxItemBytes: Number(row.max_item_bytes),
              capacityBytes: Number(row.capacity_bytes),
            }
          : { enabled: false, ...controls };
      return effectiveCapturePolicy(
        { version: String(row.version), policy },
        typeof row.namespace_version === "string"
          ? { version: row.namespace_version, policy: { enabled: row.namespace_enabled === true } }
          : undefined,
      );
    } finally {
      signal.removeEventListener("abort", onAbort);
      release(broken);
      client.removeListener?.("error", onError);
    }
  }

  private async loadCaptureStartup(
    installationId: string,
    signal: AbortSignal,
    recentNamespaceIds: readonly string[],
  ): Promise<import("../audit-capture-observer.ts").CaptureStartupSnapshot> {
    const client = await checkoutAuditClient(this.auditPool, signal);
    let released = false;
    let broken = false;
    const release = (discard: boolean) => {
      if (!released) {
        released = true;
        client.release(discard);
      }
    };
    const onError = () => {
      broken = true;
    };
    const onAbort = () => {
      broken = true;
      release(true);
    };
    client.on?.("error", onError);
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      if (signal.aborted) {
        onAbort();
        throw new Error("Audit policy startup expired");
      }
      const result = await client.query(
        `SELECT p.version,p.enabled,p.allow_namespace_override,p.allow_audit_deletion,
        p.content_retention_days,p.max_item_bytes,p.capacity_bytes,o.namespace_id,
        o.version AS namespace_version,o.enabled AS namespace_enabled,o.recent
        FROM occ.installation i LEFT JOIN occ.installation_audit_capture_policy p ON p.installation_id=i.id
        LEFT JOIN LATERAL (
          (SELECT namespace_id,version,enabled,false AS recent FROM occ.namespace_audit_capture_policy
            WHERE installation_id=i.id AND p.allow_namespace_override ORDER BY namespace_id LIMIT 1025)
          UNION ALL
          SELECT requested.namespace_id,override.version,override.enabled,true AS recent
          FROM unnest($2::text[]) AS requested(namespace_id)
          LEFT JOIN occ.namespace_audit_capture_policy override ON override.installation_id=i.id AND override.namespace_id=requested.namespace_id AND p.allow_namespace_override
        ) o ON true
        WHERE i.id=$1`,
        [installationId, recentNamespaceIds.slice(0, 256)],
      );
      const first = result.rows[0] as Record<string, unknown> | undefined;
      if (!first) {
        throw new Error("The Installation is unavailable");
      }
      const controls = {
        allowNamespaceOverride: first.allow_namespace_override === true,
        allowAuditDeletion: first.allow_audit_deletion === true,
      };
      const policy: import("@openclaw-enterprise/contracts").InstallationAuditCapturePolicy =
        first.enabled === true
          ? {
              enabled: true,
              ...controls,
              contentRetentionDays: Number(first.content_retention_days),
              maxItemBytes: Number(first.max_item_bytes),
              capacityBytes: Number(first.capacity_bytes),
            }
          : { enabled: false, ...controls };
      const installation = {
        version: typeof first.version === "string" ? first.version : "off",
        policy,
      };
      const selected = (result.rows as Record<string, unknown>[]).flatMap((row) =>
        typeof row.namespace_id === "string"
          ? [
              {
                id: row.namespace_id,
                recent: row.recent === true,
                policy: effectiveCapturePolicy(
                  installation,
                  typeof row.namespace_version === "string"
                    ? {
                        version: row.namespace_version,
                        policy: { enabled: row.namespace_enabled === true },
                      }
                    : undefined,
                ),
              },
            ]
          : [],
      );
      return {
        installation,
        namespaces: selected.filter((item) => !item.recent).slice(0, 1024),
        recentNamespaces: selected.filter((item) => item.recent),
        completeOverrides: selected.filter((item) => !item.recent).length <= 1024,
      };
    } finally {
      signal.removeEventListener("abort", onAbort);
      release(broken);
      client.removeListener?.("error", onError);
    }
  }

  /** Metadata and sealed sidecars are bounded and delivered independently of work. */
  observeProtectedAudit(event: AuditEvent, content: readonly SealedAuditContent[]): void {
    const source = event.source ?? "occ";
    const metadata = projectGenericAgentAuditDetails(
      event.action,
      source,
      event.details ?? {},
      event.content ?? [],
    );
    if ((event.schemaVersion !== undefined && event.schemaVersion !== 2) || !metadata) {
      this.auditDelivery.recordLoss("AUDIT_EVENT_INVALID");
      return;
    }
    // Only traverse the bounded metadata projection, then remove fields that no longer
    // satisfy their typed contract after credential redaction.
    const redacted = projectGenericAgentAuditDetails(
      event.action,
      source,
      redactAuditDetails(metadata.details),
      event.content ?? [],
    );
    this.auditDelivery.enqueue(
      { ...event, schemaVersion: 2, source, details: redacted?.details ?? {} },
      content,
    );
  }

  /** Called after the finalizer's business transaction commits. Observation failures cannot undo deletion. */
  observeAgentDeletionCompletion(
    installationId: string,
    claim: {
      namespaceId: string;
      agentId?: string;
      actorId: string;
      attemptCount: number;
      auditAttemptId?: string;
      idempotencyKey: string;
    },
    rows: readonly AgentDeletionResultRow[],
  ): void {
    try {
      const tombstone = rows.find((row) => row.deleted_at !== null);
      if (
        !tombstone ||
        !claim.agentId ||
        !tombstone.deleted_by_actor_id ||
        !tombstone.audit_disposition
      ) {
        throw new Error("Deletion result has no tombstone");
      }
      const removedBindings = rows.filter((row) => row.binding_id !== null);
      const removedRestrictions = rows.filter((row) => row.restriction_id !== null);
      const truncated = removedBindings.length > 256 || removedRestrictions.length > 256;
      this.auditDelivery.enqueue({
        id: `aud_${crypto.randomUUID()}`,
        occurredAt: tombstone.deleted_at!.toISOString(),
        schemaVersion: 2,
        source: "occ",
        installationId,
        namespaceId: claim.namespaceId,
        actorId: "unresolved",
        actor: { unresolved: true },
        kind: "mutation",
        action: "agent.deletion.completed",
        resource: { kind: "agent", id: claim.agentId, namespaceId: claim.namespaceId },
        outcome: "success",
        details: {
          deletedAgentId: claim.agentId,
          requestedByActorId: tombstone.deleted_by_actor_id,
          deletedAt: tombstone.deleted_at!.toISOString(),
          auditDisposition: tombstone.audit_disposition,
          reasonCode: "AGENT_DELETED",
          attemptCount: claim.attemptCount,
          ...(claim.auditAttemptId ? { attemptId: claim.auditAttemptId } : {}),
          workId: claim.idempotencyKey,
          ...(removedBindings.length
            ? {
                accessBindingsRemoved: removedBindings.slice(0, 256).map((row) => ({
                  id: row.binding_id,
                  subjectKind: row.identity_subject_id ? "identity" : "group",
                  subjectId: row.identity_subject_id ?? row.group_subject_id,
                  roleId: row.role_id,
                  ...(row.binding_resource_kind ? { resourceKind: row.binding_resource_kind } : {}),
                  ...(row.binding_resource_id ? { resourceId: row.binding_resource_id } : {}),
                })),
              }
            : {}),
          ...(removedRestrictions.length
            ? {
                restrictionsRemoved: removedRestrictions.slice(0, 256).map((row) => ({
                  id: row.restriction_id,
                  ...(row.restriction_namespace_id
                    ? { namespaceId: row.restriction_namespace_id }
                    : {}),
                  action: row.restriction_action,
                  resourceKind: row.restriction_resource_kind,
                  ...(row.restriction_resource_id
                    ? { resourceId: row.restriction_resource_id }
                    : {}),
                  effect: row.restriction_effect,
                })),
              }
            : {}),
          ...(truncated
            ? {
                coverage: "partial",
                removedBindingCount: removedBindings.length,
                removedRestrictionCount: removedRestrictions.length,
              }
            : {}),
        },
      });
      if (truncated) {
        this.auditDelivery.recordLoss("AUDIT_EVENT_TRUNCATED");
      }
    } catch {
      this.auditDelivery.recordLoss("AUDIT_EVENT_INVALID");
    }
  }

  setBootstrapNativeIAM(state: PersistedNativeIAMState): void {
    this.bootstrapNativeIAM = state;
  }

  async loadInstallation(): Promise<Readonly<Installation> | undefined> {
    const installation = await this.read(async (state) => state.installations.getInstallation());
    this.knownInstallationId = installation?.id;
    return installation;
  }

  async loadNativeIAMState(installationId?: string): Promise<PersistedNativeIAMState> {
    const current = this.currentTransaction.getStore();
    if (current !== undefined) {
      // The selected Driver must observe policy on the same unit as its caller's
      // mutation and audit. An escaped callback retains a closed lifetime and
      // cannot silently acquire a new client after the original operation ends.
      return current.lifetime.run(() => this.readNativeIAMState(current, installationId));
    }
    return this.execute({
      mode: "read-context",
      work: async (context) => {
        const installation = await this.currentInstallation(context);
        if (installation === undefined && this.bootstrapNativeIAM !== undefined) {
          return this.bootstrapNativeIAM;
        }
        return this.readNativeIAMState(context, installationId);
      },
    });
  }

  /**
   * Read all six policy collections on the original unit in one statement.
   * This snapshot is not an authority fence; the caller must order all
   * participating invalidators through the selected writer protocol.
   */
  async loadNativeIAMStateInTransaction(
    unit: PlatformUnitOfWork,
    installationId?: string,
  ): Promise<PersistedNativeIAMState> {
    const context = this.contexts.get(unit);
    if (context === undefined) {
      throw new DependencyUnavailableError("The platform transaction is unavailable.");
    }
    return context.lifetime.run(() => this.readNativeIAMState(context, installationId));
  }

  private async readNativeIAMState(
    context: TransactionContext,
    installationId?: string,
  ): Promise<PersistedNativeIAMState> {
    const installation = await this.currentInstallation(context);
    if (installation === undefined) {
      throw new DependencyUnavailableError("The platform Installation has not been initialized.");
    }
    if (installationId !== undefined && installation.id !== installationId) {
      throw new ScopeViolationError("IAM state belongs to another Installation.");
    }

    // Read the policy once per unit of work, not once per decision. A READ ONLY REPEATABLE
    // READ unit sees one snapshot and writes nothing, so its policy cannot change. Any other
    // unit reuses the policy only while no statement has been issued since it was read, so
    // its own IAM writes (and anything else it does) are always seen. A commit by another
    // unit, even one nested in this unit's callback, is not a statement here: back-to-back
    // decisions do not see it, as if it had committed just after them. Nothing outlives the
    // unit: a new unit always reads again.
    const cached = context.nativeIAM;
    if (cached !== undefined && (context.readOnly || cached.statement === context.statements)) {
      return cached.state;
    }

    // One statement gives the borrowed READ COMMITTED unit one policy snapshot.
    const pending = context.client.query(`SELECT
        COALESCE((SELECT jsonb_agg(v ORDER BY id) FROM
          (SELECT id, namespace_id, agent_id, kind, issuer, subject FROM occ.iam_identities) v),
          '[]'::jsonb) AS identities,
        COALESCE((SELECT jsonb_agg(v ORDER BY id) FROM
          (SELECT id, namespace_id, name, permissions FROM occ.iam_roles) v),
          '[]'::jsonb) AS roles,
        COALESCE((SELECT jsonb_agg(v ORDER BY id) FROM
          (SELECT id, namespace_id, name FROM occ.iam_groups) v),
          '[]'::jsonb) AS groups,
        COALESCE((SELECT jsonb_agg(v ORDER BY group_id, principal_id) FROM
          (SELECT namespace_id, group_id, principal_id FROM occ.iam_group_memberships) v),
          '[]'::jsonb) AS memberships,
        COALESCE((SELECT jsonb_agg(v ORDER BY id) FROM
          (SELECT id, namespace_id, identity_subject_id, group_subject_id, role_id,
            resource_kind, resource_id FROM occ.iam_access_bindings) v),
          '[]'::jsonb) AS bindings,
        COALESCE((SELECT jsonb_agg(v ORDER BY id) FROM
          (SELECT id, namespace_id, action, resource_kind, resource_id, effect
            FROM occ.iam_restrictions) v), '[]'::jsonb) AS restrictions`);
    // The query counted itself when it was issued; a later statement makes this policy stale.
    const statement = context.statements;
    const [snapshot] = decodeQueryRows(await pending);
    const collection = (key: keyof PersistedNativeIAMState): PostgresRow[] => {
      const value = snapshot?.[key];
      if (!Array.isArray(value)) {
        throw new PersistedStateInvalidError("Persisted IAM collections are invalid.");
      }
      return decodeRows(value);
    };
    const identityRows = collection("identities");
    const roleRows = collection("roles");
    const groupRows = collection("groups");
    const membershipRows = collection("memberships");
    const bindingRows = collection("bindings");
    const restrictionRows = collection("restrictions");

    const identities = identityRows.map((row): Identity => {
      const id = text(row, "id");
      const kind = text(row, "kind");
      const namespaceId = optionalText(row, "namespace_id");
      if (kind === "principal") {
        return {
          id,
          kind,
          issuer: text(row, "issuer"),
          subject: text(row, "subject"),
        };
      }
      if (kind === "service_principal") {
        const agentId = optionalText(row, "agent_id");
        if (agentId !== undefined && namespaceId === undefined) {
          throw new PersistedStateInvalidError("Persisted IAM identity has an invalid owner.");
        }
        return {
          id,
          kind,
          ...(namespaceId === undefined ? {} : { namespaceId }),
          ...(agentId === undefined ? {} : { agentId }),
        };
      }
      throw new PersistedStateInvalidError("Persisted IAM identity has an invalid owner.");
    });

    const roles = roleRows.map((row): Role => {
      const namespaceId = optionalText(row, "namespace_id");
      const name = optionalText(row, "name");
      return {
        id: text(row, "id"),
        ...(namespaceId === undefined ? {} : { namespaceId }),
        ...(name === undefined ? {} : { name }),
        permissions: permissions(row.permissions),
      };
    });

    const groups = groupRows.map((row): Group => {
      const namespaceId = optionalText(row, "namespace_id");
      return {
        id: text(row, "id"),
        ...(namespaceId === undefined ? {} : { namespaceId }),
        name: text(row, "name"),
      };
    });

    const memberships = membershipRows.map((row): GroupMembership => {
      const namespaceId = optionalText(row, "namespace_id");
      return {
        ...(namespaceId === undefined ? {} : { namespaceId }),
        groupId: text(row, "group_id"),
        principalId: text(row, "principal_id"),
      };
    });

    const bindings = bindingRows.map((row): AccessBinding => {
      const namespaceId = optionalText(row, "namespace_id");
      const resourceKind = optionalText(row, "resource_kind");
      const resourceId = optionalText(row, "resource_id");
      if (
        (resourceKind === undefined) !== (resourceId === undefined) ||
        (resourceKind !== undefined && !RESOURCE_KINDS.has(resourceKind))
      ) {
        throw new PersistedStateInvalidError("Persisted IAM binding has an invalid resource.");
      }
      const identitySubjectId = optionalText(row, "identity_subject_id");
      const groupSubjectId = optionalText(row, "group_subject_id");
      if ((identitySubjectId === undefined) === (groupSubjectId === undefined)) {
        throw new PersistedStateInvalidError("Persisted IAM binding has an ambiguous subject.");
      }
      return {
        id: text(row, "id"),
        ...(namespaceId === undefined ? {} : { namespaceId }),
        subjectKind: identitySubjectId === undefined ? "group" : "identity",
        subjectId: identitySubjectId ?? groupSubjectId!,
        roleId: text(row, "role_id"),
        ...(resourceKind === undefined
          ? {}
          : { resourceKind: resourceKind as NonNullable<AccessBinding["resourceKind"]> }),
        ...(resourceId === undefined ? {} : { resourceId }),
      };
    });

    const restrictions = restrictionRows.map(restrictionFromRow);

    const state = { identities, groups, memberships, roles, bindings, restrictions };
    this.validateIAMState(state, true);
    // Everything above was built from this query's rows and is shared with nobody, so freezing
    // it in place makes the whole policy immutable without a copy (permissions and restrictions
    // come back already frozen all the way down). An immutable snapshot also lets the IAM
    // Driver validate and index it once per unit.
    const policy = freezeSnapshot(state);
    context.nativeIAM = { state: policy, statement };
    return policy;
  }

  async seedNativeIAM(state: PersistedNativeIAMState): Promise<void> {
    return this.transact(async (unit) => {
      const context = this.contexts.get(unit);
      if (context === undefined) {
        throw new DependencyUnavailableError("The platform transaction is unavailable.");
      }
      const installation = await this.currentInstallation(context);
      if (installation === undefined) {
        throw new ScopeViolationError("IAM state requires an initialized Installation.");
      }
      await this.insertIAMState(context, state);
    });
  }

  async appendNativeIAMPrincipal(
    seed: PersistedNativeIAMPrincipalSeed,
    auditEvent?: AuditEvent,
  ): Promise<PersistedNativeIAMState> {
    let installationId: string | undefined;
    await this.transact(async (unit) => {
      installationId = await this.insertNativeIAMPrincipal(unit, seed);
      if (auditEvent !== undefined) {
        await unit.audit.append(auditEvent);
      }
    });
    return this.loadNativeIAMState(installationId);
  }

  /** Inserts one account Principal and its exact Installation bindings in the caller's transaction. */
  async insertNativeIAMPrincipal(
    unit: PlatformUnitOfWork,
    seed: PersistedNativeIAMPrincipalSeed,
  ): Promise<string> {
    const context = this.contexts.get(unit);
    if (context === undefined) {
      throw new DependencyUnavailableError("The platform transaction is unavailable.");
    }
    const installation = await this.currentInstallation(context);
    if (installation === undefined) {
      throw new ScopeViolationError("IAM state requires an initialized Installation.");
    }
    if (seed.roles.length > 0) {
      throw new ScopeViolationError("Account provisioning must bind an existing IAM Role.");
    }
    for (const binding of seed.bindings) {
      if (
        binding.subjectKind !== "identity" ||
        binding.subjectId !== seed.principal.id ||
        (binding.resourceKind !== undefined &&
          (binding.resourceKind !== "installation" ||
            binding.resourceId !== installation.id ||
            binding.namespaceId !== undefined)) ||
        (binding.resourceKind === undefined && binding.resourceId !== undefined)
      ) {
        throw new ScopeViolationError(
          "Account provisioning requires a supported initial Role binding.",
        );
      }
    }
    await context.client.query(
      `INSERT INTO occ.iam_identities (id, namespace_id, agent_id, kind, issuer, subject)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        seed.principal.id,
        null,
        null,
        seed.principal.kind,
        seed.principal.issuer,
        seed.principal.subject,
      ],
    );
    for (const binding of seed.bindings) {
      await context.client.query(
        `INSERT INTO occ.iam_access_bindings
         (id, namespace_id, identity_subject_id, group_subject_id, role_id,
          resource_kind, resource_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          binding.id,
          binding.namespaceId ?? null,
          binding.subjectId,
          null,
          binding.roleId,
          binding.resourceKind,
          binding.resourceId,
        ],
      );
    }
    if ((seed.groupIds ?? []).length > 0) {
      // A configuration change that deletes one of these Groups commits before or after this.
      await context.client.query("SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))", [
        IAM_CONFIGURATION_LOCK_KEY,
      ]);
    }
    for (const groupId of seed.groupIds ?? []) {
      const inserted = await context.client.query(
        `INSERT INTO occ.iam_group_memberships (namespace_id, group_id, principal_id)
         SELECT NULL, id, $2 FROM occ.iam_groups WHERE id = $1 AND namespace_id IS NULL`,
        [groupId, seed.principal.id],
      );
      if (inserted.rowCount !== 1) {
        throw new ScopeViolationError(`The configured IAM Group ${groupId} does not exist.`);
      }
    }
    return installation.id;
  }

  async close(): Promise<void> {
    const deadline = Date.now() + 1_000;
    this.captureObserver.close();
    await this.auditDelivery.close(Math.max(0, deadline - Date.now()));
    if (this.auditPool !== this.pool) {
      try {
        if (!(await endAuditPoolBefore(this.auditPool, deadline))) {
          this.auditDelivery.recordFailure("AUDIT_POOL_SHUTDOWN_TIMEOUT");
        }
      } catch {
        this.auditDelivery.recordFailure("AUDIT_POOL_SHUTDOWN_FAILED");
      }
    }
    await this.pool.end();
  }

  async registerGatewayRuntimeGrant(
    grant: StoredGatewayRuntimeGrant,
    replay: GatewayRuntimeReplayRegistration,
  ): Promise<void> {
    const scope = [grant.namespaceId, grant.agentId, grant.agentRevisionId, grant.runtimeSource];
    await this.transactReadCommitted(async (unit) => {
      await this.boundAgentAuditTransaction(unit);
      // Serialize enrollment for one Agent. A retry can reuse only its own credential.
      const eligible = await this.queryInTransaction(
        unit,
        `SELECT revision.id FROM occ.agent_revisions AS revision
         JOIN occ.agents AS agent ON (agent.namespace_id, agent.id) = (revision.namespace_id, revision.agent_id)
         WHERE (revision.namespace_id, revision.agent_id, revision.id) = ($1, $2, $3)
           AND agent.status = 'active' AND revision.admitted_spec #>> '{harness,id}' = $4
         FOR NO KEY UPDATE OF agent`,
        scope,
      );
      if (eligible.rows.length !== 1) {
        throw new ScopeViolationError(
          "The runtime audit credential requires a matching Agent revision.",
        );
      }
      // The controller-owned Secret holds the current credential. A grant left by a lost
      // Secret is stale for this exact revision and source. Another revision's grant is
      // never replaced: the token digest stays unique.
      // Preserve any live Sandbox binding across grant replacement so ON DELETE CASCADE
      // cannot leave a running Sandbox unbound.
      const replaced = await this.queryInTransaction(
        unit,
        `SELECT 1 FROM occ.gateway_runtime_audit_grants
         WHERE (namespace_id, agent_id, revision_id, runtime_source) = ($1, $2, $3, $4)
           AND token_digest <> $5
         FOR UPDATE`,
        [...scope, grant.tokenDigest],
      );
      let preservedSandboxId: string | undefined;
      if (replaced.rows.length > 0) {
        const binding = await this.queryInTransaction(
          unit,
          `SELECT sandbox_id FROM occ.sandbox_runtime_audit_bindings
           WHERE (namespace_id, agent_id, revision_id) = ($1, $2, $3)
           FOR UPDATE`,
          [grant.namespaceId, grant.agentId, grant.agentRevisionId],
        );
        const existingBinding = decodeQueryRows(binding)[0];
        if (existingBinding !== undefined) {
          preservedSandboxId = text(existingBinding, "sandbox_id");
        }
        await this.queryInTransaction(
          unit,
          `DELETE FROM occ.gateway_runtime_audit_grants
           WHERE (namespace_id, agent_id, revision_id, runtime_source) = ($1, $2, $3, $4)
             AND token_digest <> $5`,
          [...scope, grant.tokenDigest],
        );
      }
      await this.queryInTransaction(
        unit,
        `INSERT INTO occ.gateway_runtime_audit_grants
           (namespace_id, agent_id, revision_id, runtime_source, token_digest)
         SELECT $1, $2, $3, $4, $5
         WHERE NOT EXISTS (
           SELECT FROM occ.gateway_runtime_audit_grants
           WHERE (namespace_id, agent_id, revision_id, runtime_source, token_digest) = ($1, $2, $3, $4, $5)
           FOR KEY SHARE
         )`,
        [...scope, grant.tokenDigest],
      );
      if (preservedSandboxId !== undefined) {
        await this.queryInTransaction(
          unit,
          `INSERT INTO occ.sandbox_runtime_audit_bindings
             (namespace_id, agent_id, revision_id, sandbox_id)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (namespace_id, agent_id, revision_id) DO NOTHING`,
          [grant.namespaceId, grant.agentId, grant.agentRevisionId, preservedSandboxId],
        );
      }
      await this.queryInTransaction(
        unit,
        `INSERT INTO occ.gateway_runtime_audit_replay_verifiers
           (namespace_id, agent_id, revision_id, runtime_source, token_digest, endpoint, replay_verifier)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (token_digest) DO NOTHING`,
        [...scope, grant.tokenDigest, replay.endpoint, replay.replayVerifier],
      );
      const registered = await this.queryInTransaction(
        unit,
        `SELECT 1 FROM occ.gateway_runtime_audit_replay_verifiers
         WHERE (namespace_id, agent_id, revision_id, runtime_source, token_digest, endpoint, replay_verifier)
           = ($1, $2, $3, $4, $5, $6, $7)
         FOR KEY SHARE`,
        [...scope, grant.tokenDigest, replay.endpoint, replay.replayVerifier],
      );
      if (registered.rows.length !== 1) {
        throw new ResourceConflictError(
          "The runtime audit replay verifier conflicts with its credential.",
        );
      }
    });
  }

  /** Revoke the revision's grant whatever its token: the caller has stopped its Gateway. */
  async removeGatewayRuntimeGrant(grant: GatewayRuntimeAuditGrant): Promise<void> {
    await this.transactReadCommitted(async (unit) => {
      await this.boundAgentAuditTransaction(unit);
      // Match register/append lock order so concurrent revocations and appends cannot deadlock.
      await this.queryInTransaction(
        unit,
        `SELECT id FROM occ.agents WHERE namespace_id = $1 AND id = $2 FOR NO KEY UPDATE`,
        [grant.namespaceId, grant.agentId],
      );
      await this.queryInTransaction(
        unit,
        `DELETE FROM occ.gateway_runtime_audit_grants
         WHERE (namespace_id, agent_id, revision_id, runtime_source) = ($1, $2, $3, $4)`,
        [grant.namespaceId, grant.agentId, grant.agentRevisionId, grant.runtimeSource],
      );
    });
  }

  private async lockGatewayRuntimeAuditAgent(
    unit: PlatformUnitOfWork,
    tokenDigest: string,
  ): Promise<boolean> {
    // Lock the Agent before its grant row so appends match register/remove lock order
    // regardless of the join plan in the credential query below.
    const locked = await this.queryInTransaction(
      unit,
      `SELECT id FROM occ.agents
       WHERE (namespace_id, id) = (
         SELECT namespace_id, agent_id FROM occ.gateway_runtime_audit_grants WHERE token_digest = $1
       ) AND status = 'active'
       FOR SHARE`,
      [tokenDigest],
    );
    return locked.rows.length === 1;
  }

  async hasGatewayRuntimeGrant(grant: GatewayRuntimeAuditGrant): Promise<boolean> {
    const grants = await this.readStatement(
      `SELECT 1 FROM occ.gateway_runtime_audit_grants
       WHERE (namespace_id, agent_id, revision_id, runtime_source) = ($1, $2, $3, $4)`,
      [grant.namespaceId, grant.agentId, grant.agentRevisionId, grant.runtimeSource],
    );
    return grants.length > 0;
  }

  /** Returns false when no binding exists afterwards: the revision has no Gateway grant. */
  async bindSandboxRuntimeAudit(
    revision: { readonly namespaceId: string; readonly agentId: string; readonly id: string },
    sandboxId: string,
  ): Promise<boolean> {
    assertSandboxUuid(sandboxId);
    const binding = [revision.namespaceId, revision.agentId, revision.id, sandboxId];
    // Execution-cluster Gateways have no grant for the control-cluster listener.
    return this.transactReadCommitted(async (unit) => {
      await this.boundAgentAuditTransaction(unit);
      // Serialize concurrent binding updates for one Agent and match the global
      // agents -> grants -> bindings lock hierarchy.
      await this.queryInTransaction(
        unit,
        `SELECT id FROM occ.agents WHERE namespace_id = $1 AND id = $2 FOR NO KEY UPDATE`,
        [revision.namespaceId, revision.agentId],
      );
      await this.queryInTransaction(
        unit,
        `INSERT INTO occ.sandbox_runtime_audit_bindings (namespace_id, agent_id, revision_id, sandbox_id)
         SELECT namespace_id, agent_id, revision_id, $4 FROM occ.gateway_runtime_audit_grants
         WHERE (namespace_id, agent_id, revision_id) = ($1, $2, $3) FOR KEY SHARE
         ON CONFLICT (namespace_id, agent_id, revision_id)
         DO UPDATE SET sandbox_id = EXCLUDED.sandbox_id
           WHERE sandbox_runtime_audit_bindings.sandbox_id <> EXCLUDED.sandbox_id`,
        binding,
      );
      // An unchanged binding updates no row, so check what exists instead of the row count.
      const bound = await this.queryInTransaction(
        unit,
        `SELECT FROM occ.sandbox_runtime_audit_bindings
         WHERE (namespace_id, agent_id, revision_id, sandbox_id) = ($1, $2, $3, $4)`,
        binding,
      );
      return bound.rows.length === 1;
    });
  }

  async unbindSandboxRuntimeAudit(revision: {
    readonly namespaceId: string;
    readonly agentId: string;
    readonly id: string;
  }): Promise<void> {
    await this.transactReadCommitted(async (unit) => {
      await this.boundAgentAuditTransaction(unit);
      await this.queryInTransaction(
        unit,
        `SELECT id FROM occ.agents WHERE namespace_id = $1 AND id = $2 FOR NO KEY UPDATE`,
        [revision.namespaceId, revision.agentId],
      );
      await this.queryInTransaction(
        unit,
        `DELETE FROM occ.sandbox_runtime_audit_bindings
         WHERE (namespace_id, agent_id, revision_id) = ($1, $2, $3)`,
        [revision.namespaceId, revision.agentId, revision.id],
      );
    });
  }

  private async appendAuditRowsInTransaction(
    unit: PlatformUnitOfWork,
    events: readonly AuditEvent[],
  ): Promise<void> {
    const context = this.contexts.get(unit);
    if (context === undefined) {
      throw new DependencyUnavailableError("The platform transaction is unavailable.");
    }
    await context.lifetime.run(() => appendAuditRows(context.client, events));
  }

  async appendSandboxRuntimeAudit(
    sandboxId: string,
    build: (
      installationId: string,
      grant: Omit<GatewayRuntimeAuditGrant, "runtimeSource">,
    ) => readonly AuditEvent[],
  ): Promise<boolean> {
    assertSandboxUuid(sandboxId);
    // Returns false, writing nothing, when no active Agent revision owns the Sandbox.
    return this.transactReadCommitted(async (unit) => {
      await this.boundAgentAuditTransaction(unit);
      // Grant replacement and revocation lock the Agent before cascading to
      // the binding. Lock the active Agent first regardless of the query plan.
      const locked = await this.queryInTransaction(
        unit,
        `SELECT namespace_id, id FROM occ.agents
         WHERE (namespace_id, id) = (
           SELECT namespace_id, agent_id FROM occ.sandbox_runtime_audit_bindings WHERE sandbox_id = $1
         ) AND status = 'active'
         FOR SHARE`,
        [sandboxId],
      );
      const agent = decodeQueryRows(locked)[0];
      if (agent === undefined) {
        return false;
      }
      // Recheck the binding within the locked Agent's scope and hold it
      // through COMMIT so a concurrent replacement cannot redirect the batch.
      const result = await this.queryInTransaction(
        unit,
        `SELECT namespace_id, agent_id, revision_id
         FROM occ.sandbox_runtime_audit_bindings
         WHERE sandbox_id = $1 AND (namespace_id, agent_id) = ($2, $3)
         FOR SHARE`,
        [sandboxId, text(agent, "namespace_id"), text(agent, "id")],
      );
      const row = decodeQueryRows(result)[0];
      if (row === undefined) {
        return false;
      }
      const installation = await unit.installations.getInstallation();
      if (installation === undefined) {
        throw new ScopeViolationError("A runtime audit event requires an Installation.");
      }
      const events = build(installation.id, {
        namespaceId: text(row, "namespace_id"),
        agentId: text(row, "agent_id"),
        agentRevisionId: text(row, "revision_id"),
      });
      if (events.length === 0) {
        return true;
      }
      for (const event of events) {
        if (event.installationId !== installation.id) {
          throw new ScopeViolationError(
            "The resource does not belong to the server-owned Installation.",
          );
        }
        if (event.resource.namespaceId !== event.namespaceId) {
          throw new ScopeViolationError("The audit event and resource scopes do not match.");
        }
      }
      await this.appendAuditRowsInTransaction(unit, events);
      return true;
    });
  }

  private async auditWriteContext(unit: PlatformUnitOfWork, event: AuditEvent) {
    const context = this.contexts.get(unit);
    if (context === undefined) {
      throw new DependencyUnavailableError("The platform transaction is unavailable.");
    }
    await this.requireInstallation(context, event.installationId);
    if (event.resource.namespaceId !== event.namespaceId) {
      throw new ScopeViolationError("The audit event and resource scopes do not match.");
    }
    return context;
  }

  /** A required receipt belongs to the caller's transaction, outside background delivery. */
  async appendAuditReceipt(unit: PlatformUnitOfWork, event: AuditEvent): Promise<void> {
    const context = await this.auditWriteContext(unit, event);
    // Agent reads already cap these waits. The fresh Job holds uncommitted
    // grants while writing its receipt and has no reader transaction limits.
    if (event.kind === "bootstrap") {
      await capLocalTimeoutsMs(
        (statement, parameters) => this.queryInTransaction(unit, statement, parameters),
        auditReceiptTimeouts,
      );
    }
    const retained = await context.lifetime.run(() => appendAuditRow(context.client, event));
    if (!retained) {
      throw new AuditAppendUnavailableError();
    }
  }

  private async appendRuntimeAuditRowInTransaction(
    unit: PlatformUnitOfWork,
    event: AuditEvent,
  ): Promise<void> {
    const context = await this.auditWriteContext(unit, event);
    await context.lifetime.run(() => appendAuditRow(context.client, event, false));
  }

  private async appendRuntimeAuditEvidence(
    unit: PlatformUnitOfWork,
    row: PostgresRow,
    build: (installationId: string, grant: GatewayRuntimeAuditGrant) => AuditEvent,
  ): Promise<void> {
    const installation = await unit.installations.getInstallation();
    if (installation === undefined) {
      throw new ScopeViolationError("A runtime audit event requires an Installation.");
    }
    await this.appendRuntimeAuditRowInTransaction(
      unit,
      build(installation.id, {
        namespaceId: text(row, "namespace_id"),
        agentId: text(row, "agent_id"),
        agentRevisionId: text(row, "revision_id"),
        runtimeSource: text(row, "runtime_source") as GatewayRuntimeAuditGrant["runtimeSource"],
      }),
    );
  }

  private async withGatewayRuntimeAuditGrant<T>(
    tokenDigest: string,
    work: (
      unit: PlatformUnitOfWork,
      installationId: string,
      grant: GatewayRuntimeAuditGrant,
    ) => Promise<T>,
  ): Promise<T | undefined> {
    return this.transactReadCommitted(async (unit) => {
      await this.boundAgentAuditTransaction(unit);
      if (!(await this.lockGatewayRuntimeAuditAgent(unit, tokenDigest))) {
        return undefined;
      }
      // Hold the credential through COMMIT. A revoked credential must not authorize a later append.
      const result = await this.queryInTransaction(
        unit,
        `SELECT credential.namespace_id, credential.agent_id, credential.revision_id, credential.runtime_source
         FROM occ.gateway_runtime_audit_grants AS credential
         JOIN occ.agent_revisions AS revision
           ON (revision.namespace_id, revision.agent_id, revision.id) =
              (credential.namespace_id, credential.agent_id, credential.revision_id)
         JOIN occ.agents AS agent ON (agent.namespace_id, agent.id) = (revision.namespace_id, revision.agent_id)
         WHERE credential.token_digest = $1 AND agent.status = 'active'
           AND revision.admitted_spec #>> '{harness,id}' = credential.runtime_source
         FOR SHARE OF agent FOR KEY SHARE OF credential`,
        [tokenDigest],
      );
      const row = decodeQueryRows(result)[0];
      if (row === undefined) {
        return undefined;
      }
      const installation = await unit.installations.getInstallation();
      if (!installation) {
        throw new ScopeViolationError("A runtime audit event requires an Installation.");
      }
      return work(unit, installation.id, {
        namespaceId: text(row, "namespace_id"),
        agentId: text(row, "agent_id"),
        agentRevisionId: text(row, "revision_id"),
        runtimeSource: text(row, "runtime_source") as GatewayRuntimeAuditGrant["runtimeSource"],
      });
    });
  }

  async appendGatewayRuntimeAudit(
    tokenDigest: string,
    build: (installationId: string, grant: GatewayRuntimeAuditGrant) => AuditEvent,
  ): Promise<boolean> {
    return (
      (await this.withGatewayRuntimeAuditGrant(tokenDigest, async (unit, installationId, grant) => {
        await this.appendRuntimeAuditRowInTransaction(unit, build(installationId, grant));
        return true;
      })) === true
    );
  }

  async gatewayRuntimeCapturePolicy(tokenDigest: string, source: string | undefined) {
    return this.withGatewayRuntimeAuditGrant(tokenDigest, async (unit, installationId, grant) => {
      if (source !== grant.runtimeSource) {
        return undefined;
      }
      const policy = this.auditPolicy(unit);
      const installation = await policy.installation(installationId);
      const namespace = installation.policy.allowNamespaceOverride
        ? await policy.namespace(installationId, grant.namespaceId)
        : undefined;
      return effectiveCapturePolicy(installation, namespace);
    });
  }

  async reportGatewayRuntimeCaptureGap(
    tokenDigest: string,
    validate: (
      grant: GatewayRuntimeAuditGrant,
      installationId: string,
    ) => {
      batchId: string;
      occurredAt: string;
      count: number;
      disposition: "lost" | "unconfirmed";
      affectedEventId?: string;
    },
  ): Promise<boolean> {
    const accepted = await this.withGatewayRuntimeAuditGrant(
      tokenDigest,
      async (unit, installationId, grant) => {
        const batch = validate(grant, installationId);
        const digest = createHash("sha256")
          .update(
            JSON.stringify([
              "runtime-content-gap",
              installationId,
              grant.agentRevisionId,
              grant.runtimeSource,
              batch.batchId,
            ]),
          )
          .digest("hex");
        const variant = ((Number.parseInt(digest[16]!, 16) & 3) | 8).toString(16);
        const id = `aud_${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-${variant}${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
        await this.queryInTransaction(
          unit,
          "SELECT pg_advisory_xact_lock(hashtextextended($1,0))",
          [id],
        );
        const prior = await this.queryInTransaction(
          unit,
          "SELECT id FROM occ.audit_events WHERE id=$1",
          [id],
        );
        const event = new AuditEventFactory({
          clock: () => batch.occurredAt,
          idGenerator: () => id,
        }).create({
          installationId,
          actor: { unresolved: true },
          kind: "runtime_activity",
          source: grant.runtimeSource,
          schemaVersion: 2,
          resource: { kind: "installation", id: installationId },
          action: "audit.collection_gap.observed",
          outcome: "failure",
          details: {
            affectedSource: grant.runtimeSource,
            agentRevisionId: grant.agentRevisionId,
            batchId: batch.batchId,
            ...(batch.disposition === "lost"
              ? { lostContentItemCount: batch.count }
              : { unconfirmedContentItemCount: batch.count }),
            ...(batch.affectedEventId ? { affectedEventId: batch.affectedEventId } : {}),
            countAccuracy: batch.disposition === "lost" ? "exact" : "unknown",
            coverage: "partial",
            firstObservedAt: batch.occurredAt,
            lastObservedAt: batch.occurredAt,
            reasonCode: "AUDIT_RUNTIME_CONTENT_GAP",
          },
        });
        await this.appendRuntimeAuditRowInTransaction(unit, event);
        return {
          count: batch.count,
          disposition: batch.disposition,
          inserted: decodeQueryRows(prior).length === 0,
        };
      },
    );
    if (accepted === undefined) {
      return false;
    }
    if (accepted.inserted) {
      this.auditDelivery.recordPersistedContentOutcome(
        "AUDIT_RUNTIME_CONTENT_GAP",
        accepted.count,
        accepted.disposition,
      );
    }
    return true;
  }

  async appendGatewayRuntimeCapture(
    tokenDigest: string,
    secret: import("@openclaw-enterprise/audit").AuditContentSecret,
    build: (
      installationId: string,
      grant: GatewayRuntimeAuditGrant,
    ) => { event: AuditEvent; version: string; items: readonly CaptureItem[] },
  ): Promise<boolean> {
    const authorized = await this.withGatewayRuntimeAuditGrant(
      tokenDigest,
      async (unit, installationId, grant) => {
        const observation = build(installationId, grant);
        const selected = this.auditPolicy(unit);
        const installation = await selected.installation(installationId);
        const namespace = installation.policy.allowNamespaceOverride
          ? await selected.namespace(installationId, grant.namespaceId)
          : undefined;
        return { ...observation, policy: effectiveCapturePolicy(installation, namespace) };
      },
    );
    if (!authorized) {
      return false;
    }
    if (authorized.policy.version !== authorized.version) {
      const cipher = auditContentCipher(secret);
      const scope = {
        installationId: authorized.event.installationId,
        namespaceId: authorized.event.namespaceId!,
        agentId: authorized.event.resource.id,
        eventId: authorized.event.id,
      };
      const replayRefs = authorized.items.map((item, ordinal) =>
        item.value === undefined || item.available === false
          ? null
          : cipher.runtimeReference(scope, item.kind, authorized.version, ordinal, item),
      );
      this.auditDelivery.enqueue(
        {
          ...authorized.event,
          content: authorized.items.map((item) => ({
            kind: item.kind,
            status: "unavailable" as const,
            capturePolicyVersion: authorized.version,
          })),
        },
        undefined,
        replayRefs,
      );
    } else {
      this.captureObserver.observeWithPolicy(
        authorized.event,
        authorized.items,
        secret,
        authorized.policy,
        true,
      );
    }
    return true;
  }

  async appendGatewayRuntimeAuditReplay(
    tokenDigest: string,
    senderSource: string | undefined,
    replay: GatewayRuntimeReplayScope,
    verify: () => boolean,
    build: (installationId: string, original: GatewayRuntimeAuditGrant) => AuditEvent,
  ): Promise<"saved" | "unauthenticated" | "forbidden"> {
    return this.transactReadCommitted(async (unit) => {
      await this.boundAgentAuditTransaction(unit);
      if (!(await this.lockGatewayRuntimeAuditAgent(unit, tokenDigest))) {
        return "unauthenticated";
      }
      // Keep the current credential locked through COMMIT. Its holder can relay
      // records only for the same Agent and the same registered destination.
      const senderResult = await this.queryInTransaction(
        unit,
        `SELECT credential.namespace_id, credential.agent_id, credential.runtime_source, sender.endpoint
         FROM occ.gateway_runtime_audit_grants AS credential
         JOIN occ.gateway_runtime_audit_replay_verifiers AS sender ON sender.token_digest = credential.token_digest
         JOIN occ.agent_revisions AS revision ON (revision.namespace_id, revision.agent_id, revision.id) =
           (credential.namespace_id, credential.agent_id, credential.revision_id)
         JOIN occ.agents AS agent ON (agent.namespace_id, agent.id) = (revision.namespace_id, revision.agent_id)
         WHERE credential.token_digest = $1 AND agent.status = 'active'
           AND revision.admitted_spec #>> '{harness,id}' = credential.runtime_source
         FOR SHARE OF agent FOR KEY SHARE OF credential, sender`,
        [tokenDigest],
      );
      const sender = decodeQueryRows(senderResult)[0];
      if (sender === undefined) {
        return "unauthenticated";
      }
      if (
        senderSource !== text(sender, "runtime_source") ||
        replay.endpoint !== text(sender, "endpoint")
      ) {
        return "forbidden";
      }
      const originalResult = await this.queryInTransaction(
        unit,
        `SELECT namespace_id, agent_id, revision_id, runtime_source
         FROM occ.gateway_runtime_audit_replay_verifiers
         WHERE (replay_verifier, namespace_id, agent_id, revision_id, runtime_source, endpoint)
           = ($1, $2, $3, $4, $5, $6)
         FOR KEY SHARE`,
        [
          replay.verifier,
          text(sender, "namespace_id"),
          text(sender, "agent_id"),
          replay.revisionId,
          replay.source,
          replay.endpoint,
        ],
      );
      const original = decodeQueryRows(originalResult)[0];
      if (original === undefined || !verify()) {
        return "forbidden";
      }
      await this.appendRuntimeAuditEvidence(unit, original, build);
      return "saved";
    });
  }

  async read<T>(work: (state: PlatformReadView) => Promise<T>): Promise<T> {
    return this.execute({ mode: "read", work });
  }

  async transact<T>(
    work: (state: PlatformUnitOfWork) => Promise<T>,
    options?: PlatformTransactionOptions,
  ): Promise<T> {
    return options?.readCommitted
      ? this.transactReadCommitted(work)
      : this.execute({ mode: "write", work: async (state) => work(state) });
  }

  /** Observe changes committed while acquiring locks, regardless of the connection default. */
  async transactReadCommitted<T>(work: (state: PlatformUnitOfWork) => Promise<T>): Promise<T> {
    return this.execute({ mode: "read-committed", work: async (state) => work(state) });
  }

  /**
   * Run one read-only statement on a pooled connection outside any transaction (one round
   * trip, no BEGIN/COMMIT). Only for a single SELECT that needs no snapshot shared with
   * other statements, locks nothing and writes nothing.
   */
  async readStatement(
    statement: string,
    parameters?: readonly unknown[],
  ): Promise<readonly PostgresRow[]> {
    let client: PostgresClient;
    try {
      client = await this.pool.connect();
    } catch (error) {
      throw checkoutFailure(error);
    }
    let transportError: Error | undefined;
    const onTransportError = (error: Error) => {
      transportError ??= error;
    };
    let discard = false;
    try {
      client.on?.("error", onTransportError);
      const result = await client.query(statement, parameters);
      if (transportError !== undefined) {
        throw transportError;
      }
      return decodeQueryRows(result);
    } catch (error) {
      discard = true;
      if (transportError !== undefined) {
        throw new DependencyUnavailableError("The platform persistence repository is unavailable.");
      }
      throw databaseError(error);
    } finally {
      try {
        client.release(discard || transportError !== undefined);
      } catch {
        // The statement's outcome stands; a failed release only loses the connection.
      }
      try {
        client.removeListener?.("error", onTransportError);
      } catch {
        // As above.
      }
    }
  }

  /**
   * Hold Installation authority for the original transaction. Participants
   * must await the complete protected operation and take write intent before
   * acquiring account, policy, or resource locks.
   */
  async transactWithNativeIAMAuthority<T>(
    installationId: string,
    intent: "read" | "write",
    work: (state: PlatformUnitOfWork) => Promise<T>,
  ): Promise<T> {
    if (
      typeof installationId !== "string" ||
      installationId.length === 0 ||
      (intent !== "read" && intent !== "write")
    ) {
      throw new ScopeViolationError("The Installation authority request is invalid.");
    }
    return this.execute({
      mode: "read-committed",
      work: async (state, context) => {
        const statement =
          intent === "read"
            ? "SELECT pg_catalog.pg_advisory_xact_lock_shared(pg_catalog.hashtextextended($1, 0))"
            : "SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))";
        // Respect a stricter caller limit and bound authority acquisition without scanning
        // pg_catalog.pg_settings. Materialize the prior value before calling set_config.
        const timeout = await context.client.query(
          `WITH prev AS MATERIALIZED (
             SELECT
               raw,
               round(EXTRACT(EPOCH FROM raw::interval) * 1000)::bigint AS current_ms
             FROM (SELECT pg_catalog.current_setting('lock_timeout') AS raw) AS s
           )
           SELECT prev.raw AS setting,
                  pg_catalog.set_config(
                    'lock_timeout',
                    CASE WHEN prev.current_ms = 0 THEN $1::text
                         ELSE LEAST(prev.current_ms, $1::bigint)::text END,
                    true
                  )
           FROM prev`,
          [5000],
        );
        const previousLockTimeout = text(decodeQueryRows(timeout)[0] ?? {}, "setting");
        await context.client.query(statement, [`native-account-security-v1:${installationId}`]);
        await context.client.query("SELECT pg_catalog.set_config('lock_timeout', $1, true)", [
          previousLockTimeout,
        ]);
        await this.requireInstallation(context, installationId);
        return work(state);
      },
    });
  }

  queryInTransaction(
    unit: PlatformUnitOfWork,
    statement: string,
    parameters?: readonly unknown[],
  ): Promise<{ rows: unknown[]; rowCount: number | null }> {
    const context = this.contexts.get(unit);
    if (context === undefined) {
      throw new DependencyUnavailableError("The platform transaction is unavailable.");
    }
    return context.lifetime.run(() => context.client.query(statement, parameters));
  }

  auditPolicy(unit: PlatformUnitOfWork) {
    return postgresAuditPolicy((statement, values) =>
      this.queryInTransaction(unit, statement, values),
    );
  }

  /** Reuse the original client for auth persistence within this unit's lifetime. */
  withAuthDatabase<T>(
    unit: PlatformUnitOfWork,
    work: (binding: SchemaAuthBoundaryV1) => Promise<T>,
  ): Promise<T> {
    const context = this.contexts.get(unit);
    if (context === undefined) {
      throw new DependencyUnavailableError("The platform transaction is unavailable.");
    }
    return context.lifetime.run(async () => work(await context.bindAuthDatabase()));
  }

  async boundAgentAuditTransaction(unit: PlatformUnitOfWork): Promise<void> {
    // A caller can configure a lower timeout. Keep it for this transaction too.
    await capLocalTimeoutsMs(
      (statement, parameters) => this.queryInTransaction(unit, statement, parameters),
      [...auditReceiptTimeouts, ["transaction_timeout", 5000]],
    );
  }

  async holdAgentAuditResource(
    unit: PlatformUnitOfWork,
    installationId: string,
    namespaceId: string,
    agentId: string,
    mode: "evidence" | "purge_request" | "purge_status",
  ): Promise<boolean> {
    const namespace = await this.queryInTransaction(
      unit,
      `SELECT id FROM occ.namespaces
        WHERE id = $1 AND status = 'ready' AND deleted_at IS NULL FOR SHARE NOWAIT`,
      [namespaceId],
    );
    if (namespace.rowCount !== 1) {
      return false;
    }
    const agent =
      mode === "evidence"
        ? await this.queryInTransaction(
            unit,
            `SELECT id FROM occ.agents
        WHERE namespace_id = $1 AND id = $2 AND status = 'active' FOR SHARE NOWAIT`,
            [namespaceId, agentId],
          )
        : { rowCount: 0, rows: [] };
    if (agent.rowCount !== 1) {
      const deleted = await this.queryInTransaction(
        unit,
        "SELECT occ.hold_deleted_agent_audit($1,$2,$3) AS held",
        [namespaceId, agentId, mode],
      );
      if ((deleted.rows[0] as { held?: boolean } | undefined)?.held !== true) {
        return false;
      }
    }
    await this.queryInTransaction(unit, "SELECT occ.hold_agent_audit_policy($1)", [installationId]);
    return true;
  }

  async agentAuditHistoryCoverage(
    unit: PlatformUnitOfWork,
    namespaceId: string,
    agentId: string,
  ): Promise<"complete" | "legacy_incomplete" | undefined> {
    const result = await this.queryInTransaction(
      unit,
      "SELECT audit_history_coverage FROM occ.deleted_agents WHERE namespace_id=$1 AND agent_id=$2",
      [namespaceId, agentId],
    );
    const coverage = (result.rows[0] as { audit_history_coverage?: unknown } | undefined)
      ?.audit_history_coverage;
    return coverage === "complete" || coverage === "legacy_incomplete" ? coverage : undefined;
  }

  private deletedAgentRecord(row: PostgresRow): DeletedAgentAuditRecord {
    const disposition = text(row, "audit_disposition");
    const coverage = text(row, "audit_history_coverage");
    if (
      !["keep", "delete_requested", "deleted"].includes(disposition) ||
      !["complete", "legacy_incomplete"].includes(coverage)
    ) {
      throw new PersistedStateInvalidError("The deleted Agent has invalid audit lifecycle state.");
    }
    return {
      agentId: text(row, "agent_id"),
      namespaceId: text(row, "namespace_id"),
      name: text(row, "name"),
      deletedByActorId: text(row, "deleted_by_actor_id"),
      deletedAt: timestamp(row, "deleted_at"),
      auditDisposition: disposition as DeletedAgentAuditRecord["auditDisposition"],
      auditHistoryCoverage: coverage as DeletedAgentAuditRecord["auditHistoryCoverage"],
    };
  }

  async findDeletedAgentAudit(unit: PlatformUnitOfWork, namespaceId: string, agentId: string) {
    const result = await this.queryInTransaction(
      unit,
      "SELECT agent_id,namespace_id,name,deleted_by_actor_id,deleted_at,audit_disposition,audit_history_coverage FROM occ.deleted_agents WHERE namespace_id=$1 AND agent_id=$2",
      [namespaceId, agentId],
    );
    return result.rows[0] ? this.deletedAgentRecord(result.rows[0] as PostgresRow) : undefined;
  }

  async listDeletedAgentAudit(
    unit: PlatformUnitOfWork,
    namespaceId: string,
    after: DeletedAgentPosition | undefined,
    limit: number,
  ) {
    const result = await this.queryInTransaction(
      unit,
      `SELECT agent_id,namespace_id,name,deleted_by_actor_id,deleted_at,audit_disposition,audit_history_coverage,
              to_char(deleted_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_time
         FROM occ.deleted_agents WHERE namespace_id=$1
          AND ($2::timestamptz IS NULL OR deleted_at < $2::timestamptz OR (deleted_at=$2::timestamptz AND agent_id>$3))
        ORDER BY deleted_at DESC,agent_id ASC LIMIT $4`,
      [namespaceId, after?.deletedAt ?? null, after?.agentId ?? null, limit],
    );
    return result.rows.map((value) => {
      const row = value as PostgresRow;
      const record = this.deletedAgentRecord(row);
      return { record, position: { deletedAt: text(row, "cursor_time"), agentId: record.agentId } };
    });
  }

  private deletionJob(row: PostgresRow) {
    return {
      agentId: text(row, "agent_id"),
      namespaceId: text(row, "namespace_id"),
      requestedBy: text(row, "requested_by"),
      policyVersion: text(row, "policy_version"),
      requestedAt: timestamp(row, "requested_at"),
      completedAt: row.completed_at == null ? null : timestamp(row, "completed_at"),
      blockedReason:
        row.blocked_reason === "LEGACY_HISTORY_INCOMPLETE"
          ? ("LEGACY_HISTORY_INCOMPLETE" as const)
          : null,
      previouslyReportedCompletedAt:
        row.previously_reported_completed_at == null
          ? null
          : timestamp(row, "previously_reported_completed_at"),
    };
  }
  async requestAgentAuditDeletion(
    unit: PlatformUnitOfWork,
    namespaceId: string,
    agentId: string,
    actorId: string,
  ) {
    const result = await this.queryInTransaction(
      unit,
      `WITH prior AS MATERIALIZED (
         SELECT EXISTS (SELECT 1 FROM occ.agent_audit_deletion_jobs WHERE namespace_id=$1 AND agent_id=$2) AS existed
       ), requested AS MATERIALIZED (
         SELECT occ.request_agent_audit_deletion($1,$2,$3) AS job, NOT existed AS created FROM prior
       ) SELECT (job).*, created FROM requested`,
      [namespaceId, agentId, actorId],
    );
    const row = decodeQueryRows(result)[0]!;
    return { job: this.deletionJob(row), created: row.created === true };
  }
  async agentAuditDeletionStatus(unit: PlatformUnitOfWork, namespaceId: string, agentId: string) {
    const result = await this.queryInTransaction(
      unit,
      "SELECT * FROM occ.agent_audit_deletion_jobs WHERE namespace_id=$1 AND agent_id=$2",
      [namespaceId, agentId],
    );
    const row = decodeQueryRows(result)[0];
    return row ? this.deletionJob(row) : undefined;
  }

  private async projectAuditSelection(
    unit: PlatformUnitOfWork,
    namespaceId: string,
    agentId: string,
    rows: PostgresRow[],
  ) {
    const installation = await unit.installations.getInstallation();
    if (installation === undefined) {
      throw new ScopeViolationError("The server-owned Installation has not been initialized.");
    }
    const scope = { installationId: installation.id, namespaceId, agentId };
    return projectAgentAuditRows(scope, rows, postgresRuntimeEvidenceStore(scope, rows));
  }

  async listAgentAuditInTransaction(
    unit: PlatformUnitOfWork,
    namespaceId: string,
    agentId: string,
    selection: AgentAuditSelection,
  ) {
    const result = await this.queryInTransaction(unit, SELECT_AGENT_AUDIT, [
      namespaceId,
      agentId,
      selection.start,
      selection.end,
      selection.after?.occurredAt ?? null,
      selection.after?.id ?? null,
      selection.limit + 1,
      selection.projectionVersion ?? 5,
    ]);
    return this.projectAuditSelection(unit, namespaceId, agentId, decodeQueryRows(result));
  }

  async findAgentAuditContent(
    unit: PlatformUnitOfWork,
    namespaceId: string,
    agentId: string,
    auditEventId: string,
    ref: string,
  ): Promise<SealedAuditContent | undefined> {
    const result = await this.queryInTransaction(
      unit,
      `SELECT d.kind,d.original_status,d.policy_version,d.ref,d.expires_at,p.key_id,p.media_type,p.sealed
      FROM occ.audit_content_descriptors d JOIN occ.audit_events e ON e.id=d.event_id
      JOIN occ.audit_content_payloads p ON p.ref=d.ref
      WHERE d.namespace_id=$1 AND d.agent_id=$2 AND d.event_id=$3 AND d.ref=$4::uuid
        AND e.namespace_id=$1 AND e.resource_kind='agent' AND e.resource_id=$2
        AND p.installation_id=(SELECT id FROM occ.installation)
        AND d.removed_at IS NULL AND d.expires_at > clock_timestamp()`,
      [namespaceId, agentId, auditEventId, ref],
    );
    const row = result.rows[0] as
      | {
          kind: AuditContentKind;
          original_status: "captured" | "truncated" | "redacted";
          policy_version: string;
          ref: string;
          expires_at: Date;
          key_id: string;
          media_type: "text/plain" | "application/json";
          sealed: Buffer;
        }
      | undefined;
    if (!row) {
      return undefined;
    }
    return {
      descriptor: {
        kind: row.kind,
        status: row.original_status,
        capturePolicyVersion: row.policy_version,
        ref: row.ref,
      },
      keyId: row.key_id,
      mediaType: row.media_type,
      sealed: row.sealed.toString("base64"),
      expiresAt: row.expires_at.toISOString(),
    };
  }

  async findAgentAuditMessageLink(
    unit: PlatformUnitOfWork,
    namespaceId: string,
    agentId: string,
    auditEventId: string,
  ) {
    const result = await this.queryInTransaction(unit, SELECT_LINKED_AUDIT_MESSAGE, [
      namespaceId,
      agentId,
      auditEventId,
    ]);
    const [event] = await this.projectAuditSelection(
      unit,
      namespaceId,
      agentId,
      decodeQueryRows(result),
    );
    if (event === undefined) {
      return undefined;
    }
    if (!isAgentAuditMessageLink(event)) {
      throw new PersistedStateInvalidError("The saved audit message reference is invalid.");
    }
    return event;
  }

  /**
   * Hold the native IAM policy barrier on the original unit. The SQL supplier
   * verifies the preheld Installation authority. Account and session writers
   * must participate separately in the same authority protocol.
   */
  async guardNativeIAMPolicyInTransaction(
    unit: PlatformUnitOfWork,
    installationId: string,
    intent: "read" | "write",
  ): Promise<void> {
    if (
      typeof installationId !== "string" ||
      installationId.length === 0 ||
      (intent !== "read" && intent !== "write")
    ) {
      throw new ScopeViolationError("The native IAM policy barrier request is invalid.");
    }
    const context = this.contexts.get(unit);
    if (context === undefined) {
      throw new DependencyUnavailableError("The platform transaction is unavailable.");
    }
    await context.lifetime.run(async () => {
      await context.client.query("SELECT occ.native_iam_policy_barrier($1, $2)", [
        installationId,
        intent === "write",
      ]);
    });
  }

  /** Select Read Committed when protected reads must see commits made while waiting for locks. */
  async transactWithQueue<T>(
    work: (
      state: PlatformUnitOfWork,
      queue: Pick<PostgresWorkQueue, keyof PostgresWorkQueue>,
    ) => Promise<T>,
    options: PostgresWorkQueueOptions & { readonly readCommitted?: boolean } = {},
  ): Promise<T> {
    const { readCommitted, ...queueOverrides } = options;
    const queueOptions = { ...this.queueOptions, ...queueOverrides };
    return this.execute({
      mode: readCommitted ? "read-committed" : "write",
      work: async (state, context) => work(state, this.bindQueue(context, queueOptions)),
    });
  }

  /**
   * Acquire write authority and the IAM barrier before exposing either
   * repository. Other transactions still need to participate explicitly.
   */
  async transactWithNativeIAMPolicyQueue<T>(
    installationId: string,
    work: (
      state: PlatformUnitOfWork,
      queue: Pick<PostgresWorkQueue, keyof PostgresWorkQueue>,
    ) => Promise<T>,
    options: PostgresWorkQueueOptions = {},
  ): Promise<T> {
    const queueOptions = { ...this.queueOptions, ...options };
    return this.transactWithNativeIAMAuthority(installationId, "write", async (state) => {
      await this.guardNativeIAMPolicyInTransaction(state, installationId, "write");
      const context = this.contexts.get(state);
      if (context === undefined) {
        throw new DependencyUnavailableError("The platform transaction is unavailable.");
      }
      return work(state, this.bindQueue(context, queueOptions));
    });
  }

  observeReceiptAuthorization: ReceiptAuditObserver = (scope, receipt) => {
    try {
      const event = receiptAuthorizationEvent(scope, receipt);
      if (event) {
        this.auditDelivery.enqueue(event);
      } else {
        this.auditDelivery.recordLoss("AUDIT_EVENT_INVALID");
      }
    } catch {
      this.auditDelivery.recordLoss("AUDIT_EVENT_INVALID");
    }
  };

  private recordStagedDrop(context: TransactionContext | undefined, code: string): void {
    if (context) {
      context.auditDrops.set(code, (context.auditDrops.get(code) ?? 0) + 1);
    } else {
      this.auditDelivery.recordLoss(code);
    }
  }

  private stageAudit(context: TransactionContext, event: AuditEvent): void {
    try {
      const encoded = JSON.stringify(event);
      const bytes = Buffer.byteLength(encoded);
      if (context.auditEvents.length >= 1024 || bytes > 8 * 1024 * 1024 - context.auditBytes) {
        this.recordStagedDrop(context, "AUDIT_TRANSACTION_BUFFER_FULL");
        return;
      }
      context.auditEvents.push(JSON.parse(encoded) as AuditEvent);
      context.auditBytes += bytes;
    } catch {
      this.recordStagedDrop(context, "AUDIT_EVENT_INVALID");
    }
  }

  observeWorkAudit(observation: WorkAuditObservation, context?: TransactionContext): void {
    try {
      const installationId = context?.installation?.id ?? this.knownInstallationId;
      if (installationId === undefined) {
        this.recordStagedDrop(context, "AUDIT_SCOPE_UNAVAILABLE");
        return;
      }
      const { work, action, reasonCode, outcome } = observation;
      const agentId = work.agentId ?? observation.provisioningAgentId;
      const revisionId = work.revisionId ?? repositoryCleanupRevisionId(work);
      const resource =
        revisionId !== undefined
          ? { kind: "agent_revision" as const, id: revisionId, namespaceId: work.namespaceId }
          : agentId !== undefined
            ? { kind: "agent" as const, id: agentId, namespaceId: work.namespaceId }
            : { kind: "namespace" as const, id: work.namespaceId, namespaceId: work.namespaceId };
      const created = receiptAuditFactory.create({
        installationId,
        namespaceId: work.namespaceId,
        actorId: work.actorId,
        kind: "mutation",
        action,
        resource,
        outcome,
        ...(observation.requestId === undefined ? {} : { requestId: observation.requestId }),
        details: {
          reasonCode,
          attemptCount: work.attemptCount,
          workId: work.idempotencyKey,
          ...(agentId === undefined ? {} : { agentId }),
          ...(work.auditAttemptId === undefined || action === CONTROLLER_WORK_AUDIT_ACTIONS.queued
            ? {}
            : { attemptId: work.auditAttemptId, workState: work.state }),
          ...(work.state === "failed_permanent" ? { final: true } : {}),
          ...observation.details,
        },
      });
      const event = {
        ...created,
        occurredAt: work.updatedAt.toISOString(),
        ...(observation.id === undefined ? {} : { id: observation.id }),
      };
      if (context === undefined) {
        this.auditDelivery.enqueue(event);
      } else {
        this.stageAudit(context, event);
      }
    } catch {
      this.recordStagedDrop(context, "AUDIT_EVENT_INVALID");
    }
  }

  private bindQueue(
    context: TransactionContext,
    options: PostgresWorkQueueOptions,
  ): Pick<PostgresWorkQueue, keyof PostgresWorkQueue> {
    return bindRepository(
      new PostgresWorkQueue(context.client, {
        ...options,
        observeAudit: (observation) => this.observeWorkAudit(observation, context),
      }),
      context.lifetime,
      [
        "enqueue",
        "enqueueRepositoryCleanup",
        "claim",
        "heartbeat",
        "pending",
        "claimableWorkWaiting",
        "complete",
        "completeAgentDeletion",
        "defer",
        "retry",
        "fail",
        "recoverStale",
        "findWork",
        "findWorkByKeys",
        "findWorkAttempt",
        "hasRepositoryExecutionRedeployRequired",
        "repositoryExpiryState",
        "latestRevisionMaintenanceKey",
        "countRefusedStopWaits",
      ],
    );
  }

  private async execute<T>(transaction: TransactionWork<T>): Promise<T> {
    let client: PostgresClient;
    try {
      client = await this.pool.connect();
    } catch (error) {
      // No statement has run yet, so any checkout failure (DNS, routing, TLS,
      // credentials or a password callback) is unavailability, not a server verdict.
      throw checkoutFailure(error);
    }

    // Checked-out pg clients emit transport errors independently of query rejection.
    // The transaction owner retains the event through release; repository callers
    // still receive the original query failure or the exact unknown-COMMIT outcome.
    let transportError: Error | undefined;
    const onTransportError = (error: Error) => {
      transportError ??= error;
    };
    const lifetime = new RepositoryTransactionLifetime();
    let started = false;
    let committing = false;
    let discard = false;
    let cleanupFailed = false;
    // A statement the client abandoned (query_timeout) may still run on this connection;
    // a ROLLBACK would only queue behind it, so the connection is discarded instead.
    let abandoned = false;
    let unit: PlatformUnitOfWork | undefined;
    let result: T;
    let committedAuditEvents: readonly AuditEvent[];
    let stagedAuditEvents: readonly AuditEvent[] = [];
    let stagedAuditDrops: ReadonlyMap<string, number> = new Map();
    try {
      try {
        client.on?.("error", onTransportError);
      } catch (error) {
        discard = true;
        throw error;
      }
      if (transportError !== undefined) {
        throw transportError;
      }
      try {
        await client.query(TRANSACTION_BEGIN[transaction.mode]);
      } catch (error) {
        // A BEGIN abandoned by a client query timeout may still be in flight on this
        // connection; every later statement would queue behind it. Never reuse it.
        discard = true;
        throw error;
      }
      started = true;
      if (transportError !== undefined) {
        throw transportError;
      }
      const runStatement = async <T>(query: () => Promise<T>): Promise<T> => {
        // Counted before anything can fail: a cached policy must not outlive a write
        // that was issued, even one whose outcome is unknown.
        context.statements += 1;
        lifetime.assertActive();
        if (transportError !== undefined) {
          throw transportError;
        }
        let result: T;
        try {
          result = await query();
        } catch (error) {
          abandoned ||= queryAbandonedByClient(error);
          throw error;
        }
        lifetime.assertActive();
        if (transportError !== undefined) {
          throw transportError;
        }
        return result;
      };
      const context: TransactionContext = {
        lifetime,
        bindAuthDatabase: () =>
          createPostgresAuthTransactionBinding(client, (query) =>
            lifetime.run(() => runStatement(query)),
          ),
        client: {
          query: (statement, parameters) => runStatement(() => client.query(statement, parameters)),
          release: () => {
            throw new ScopeViolationError("Only the transaction owner releases the client.");
          },
        },
        installation: undefined,
        installationLoaded: false,
        readOnly: transaction.mode === "read" || transaction.mode === "read-context",
        statements: 0,
        nativeIAM: undefined,
        auditEvents: [],
        auditBytes: 0,
        auditDrops: new Map(),
      };
      stagedAuditEvents = context.auditEvents;
      stagedAuditDrops = context.auditDrops;
      let run: () => Promise<T>;
      if (transaction.mode === "read") {
        const { work } = transaction;
        const repositories = this.repositories(context);
        run = async () => work(createPlatformReadView(repositories, lifetime));
      } else if (transaction.mode === "read-context") {
        run = () => transaction.work(context);
      } else {
        const activeUnit = bindPlatformUnitOfWork(this.repositories(context), lifetime);
        unit = activeUnit;
        this.contexts.set(activeUnit, context);
        run = () => transaction.work(activeUnit, context);
      }
      const committedResult = await this.currentTransaction.run(context, run);
      await lifetime.finish();
      if (transportError) {
        throw transportError;
      }
      committing = true;
      let completion: unknown;
      try {
        completion = await client.query("COMMIT");
      } catch (error) {
        if (transportError !== undefined || commitOutcomeUnknown(error)) {
          throw new PostgresCommitOutcomeUnknownError();
        }
        committing = false;
        throw error;
      }
      if (transportError !== undefined) {
        throw new PostgresCommitOutcomeUnknownError();
      }
      // Inspect acknowledgment separately: a throwing projection is not a server
      // rejection, even if its exception happens to contain a SQLSTATE.
      const command = (completion as { command?: unknown } | null)?.command;
      if (command === "ROLLBACK") {
        committing = false;
        started = false;
        throw new DependencyUnavailableError("The platform transaction was rolled back.");
      }
      if (command !== "COMMIT") {
        throw new PostgresCommitOutcomeUnknownError();
      }
      committing = false;
      started = false;
      result = committedResult;
      if (context.installationLoaded) {
        this.knownInstallationId = context.installation?.id;
      }
      committedAuditEvents = context.auditEvents;
    } catch (error) {
      discard ||= committing || transportError !== undefined || abandoned;
      await lifetime.finish();
      // An uncertain COMMIT, broken transport or abandoned statement must not be queried again.
      if (started && !committing && transportError === undefined && !abandoned) {
        try {
          await client.query("ROLLBACK");
        } catch {
          discard = true;
        }
      }
      if (committing) {
        for (const count of stagedAuditDrops.values()) {
          for (let index = 0; index < count; index++) {
            this.auditDelivery.recordUnconfirmed("AUDIT_BUSINESS_COMMIT_UNCONFIRMED");
          }
        }
        for (const _event of stagedAuditEvents) {
          this.auditDelivery.recordUnconfirmed("AUDIT_BUSINESS_COMMIT_UNCONFIRMED");
        }
        // Even inspecting a failed acknowledgment can throw. Never let that
        // secondary error authorize compensation for a possibly committed write.
        throw new PostgresCommitOutcomeUnknownError();
      }
      // An observed client error means the connection is broken, whatever code it
      // carries; classify it as unavailable rather than as a server verdict.
      if (transportError !== undefined && error === transportError) {
        throw new DependencyUnavailableError("The platform persistence repository is unavailable.");
      }
      throw databaseError(error);
    } finally {
      lifetime.close();
      if (unit !== undefined) {
        this.contexts.delete(unit);
      }
      try {
        client.release(discard || transportError !== undefined);
      } catch {
        cleanupFailed = true;
      }
      try {
        client.removeListener?.("error", onTransportError);
      } catch {
        cleanupFailed = true;
      }
    }
    for (const [code, count] of stagedAuditDrops) {
      for (let index = 0; index < count; index++) {
        this.auditDelivery.recordLoss(code);
      }
    }
    for (const event of committedAuditEvents) {
      this.auditDelivery.enqueue(event);
    }
    // A failure after acknowledged COMMIT can never be reported as definite
    // rollback or authorize an automatic replay.
    if (cleanupFailed || transportError !== undefined) {
      throw new PostgresCommitOutcomeUnknownError();
    }
    return result;
  }

  private async currentInstallation(
    context: TransactionContext,
  ): Promise<Readonly<Installation> | undefined> {
    if (!context.installationLoaded) {
      const candidates = decodeQueryRows(
        await context.client.query(
          "SELECT id, name, created_at FROM occ.installation ORDER BY id LIMIT 2",
        ),
      );
      if (candidates.length > 1) {
        throw new DependencyUnavailableError("The platform Installation is ambiguous.");
      }
      context.installation =
        candidates[0] === undefined ? undefined : installationFromRow(candidates[0]);
      context.installationLoaded = true;
      this.knownInstallationId = context.installation?.id;
    }
    return context.installation;
  }

  private async requireInitialized(context: TransactionContext): Promise<Readonly<Installation>> {
    const installation = await this.currentInstallation(context);
    if (installation === undefined) {
      throw new ScopeViolationError("The server-owned Installation has not been initialized.");
    }
    return installation;
  }

  private async requireInstallation(
    context: TransactionContext,
    installationId: string,
  ): Promise<Readonly<Installation>> {
    const installation = await this.requireInitialized(context);
    if (installation.id !== installationId) {
      throw new ScopeViolationError(
        "The resource does not belong to the server-owned Installation.",
      );
    }
    return installation;
  }

  private repositories(context: TransactionContext): PlatformUnitOfWork {
    const { client } = context;
    const queue = new PostgresWorkQueue(client, {
      ...this.queueOptions,
      observeAudit: (observation) => this.observeWorkAudit(observation, context),
    });

    const installations: InstallationRepository = {
      findInstallation: async (installationId) => {
        const installation = await this.currentInstallation(context);
        return installation?.id === installationId ? immutableCopy(installation) : undefined;
      },
      getInstallation: async () => {
        const installation = await this.currentInstallation(context);
        return installation === undefined ? undefined : immutableCopy(installation);
      },
      selectTokenServiceInstance: async (candidate: TokenServiceInstance) => {
        const installation = await this.requireInitialized(context);
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
          "token_service_instance:" + installation.id,
        ]);
        const [row] = decodeQueryRows(
          await client.query(
            "SELECT id, driver_id, store_identity FROM occ.token_service_instances WHERE installation_id=$1",
            [installation.id],
          ),
        );
        if (
          row &&
          text(row, "driver_id") === candidate.driverId &&
          text(row, "store_identity") === candidate.storeIdentity
        ) {
          return immutableCopy({
            id: text(row, "id"),
            driverId: text(row, "driver_id"),
            storeIdentity: text(row, "store_identity"),
          });
        }
        if (row) {
          const id = text(row, "id");
          if (id === candidate.id) {
            throw new ResourceStateConflictError(
              "The TokenService instance still has registrations.",
            );
          }
          try {
            await client.query("DELETE FROM occ.token_service_instances WHERE id=$1", [id]);
          } catch (error) {
            const failure = asRecord(error);
            if (
              (failure?.code === "23001" || failure?.code === "23503") &&
              failure.constraint === "credential_sources_token_service_instance_id_fkey"
            ) {
              throw new ResourceStateConflictError(
                "The TokenService instance still has registrations.",
              );
            }
            throw error;
          }
        }
        await client.query(
          "INSERT INTO occ.token_service_instances (installation_id,id,driver_id,store_identity) VALUES ($1,$2,$3,$4)",
          [installation.id, candidate.id, candidate.driverId, candidate.storeIdentity],
        );
        return immutableCopy(candidate);
      },
      createInstallation: async (installation) => {
        if ((await this.currentInstallation(context)) !== undefined) {
          throw new ResourceConflictError("An Installation has already been bootstrapped.");
        }
        await client.query(
          "INSERT INTO occ.installation (id, name, created_at) VALUES ($1, $2, $3)",
          [installation.id, installation.name, installation.createdAt],
        );
        context.installation = immutableCopy(installation);
        context.installationLoaded = true;
        if (this.bootstrapNativeIAM !== undefined) {
          await this.insertIAMState(context, this.bootstrapNativeIAM);
        }
        return immutableCopy(installation);
      },
      holdPrincipalAccount: async (principalId) => {
        const installation = await this.currentInstallation(context);
        if (installation === undefined) {
          throw new DependencyUnavailableError(
            "The platform Installation has not been initialized.",
          );
        }
        // FOR SHARE conflicts with the account UPDATE that disables it.
        const [account] = decodeQueryRows(
          await client.query(
            `SELECT disabled FROM occ.human_authentication_accounts
               WHERE principal_id = $1 AND installation_id = $2 FOR SHARE`,
            [principalId, installation.id],
          ),
        );
        return account === undefined || account.disabled === false;
      },
      holdAuthenticationSession: async (sessionId, userId) => {
        // Account and method revocation lock the user first. Take the same order
        // before Namespace/policy locks; deleting a held session then waits for COMMIT.
        const user = await client.query('SELECT id FROM occ."user" WHERE id = $1 FOR SHARE', [
          userId,
        ]);
        if (user.rowCount !== 1) {
          return false;
        }
        // The unchanged UPDATE both holds this row and queues its deferred
        // currentness constraint. No session timestamp or lifetime is extended.
        const session = await client.query(
          `UPDATE occ.session SET updated_at = updated_at
           WHERE id = $1 AND user_id = $2 AND expires_at > clock_timestamp()
           RETURNING id`,
          [sessionId, userId],
        );
        return session.rowCount === 1;
      },
      holdCredentialProxyAdmission: async () => {
        const installation = await this.requireInitialized(context);
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
          `occ:credential-proxy-admission:${installation.id}`,
        ]);
      },
      holdIAMConfiguration: async (mode) => {
        // A transaction-scoped advisory lock: no row stands for the whole configuration.
        await client.query(
          mode === "shared"
            ? "SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))"
            : "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
          [IAM_CONFIGURATION_LOCK_KEY],
        );
      },
    };

    async function namespaceResourceExists(
      statement: string,
      namespaceId: string,
    ): Promise<boolean> {
      const result = await client.query(statement, [namespaceId]);
      return decodeQueryRows(result)[0]?.present === true;
    }

    const namespaces: NamespaceRepository = {
      findNamespace: async (namespaceId) => {
        const found = decodeQueryRows(
          await client.query(
            `SELECT id, name, existing_namespace, status, created_at, deleted_at
               FROM occ.namespaces WHERE id = $1 AND deleted_at IS NULL`,
            [namespaceId],
          ),
        )[0];
        return found === undefined ? undefined : namespaceFromRow(found);
      },
      listNamespaces: async () => {
        const found = decodeQueryRows(
          await client.query(
            `SELECT id, name, existing_namespace, status, created_at, deleted_at
               FROM occ.namespaces WHERE deleted_at IS NULL ORDER BY created_at, id`,
          ),
        );
        return Object.freeze(found.map((row) => namespaceFromRow(row)));
      },
      findNamespaceRecord: async (namespaceId) => {
        const found = decodeQueryRows(
          await client.query(
            `SELECT id, name, existing_namespace, status, created_at, deleted_at, participants_ran, cleanup_owner
               FROM occ.namespaces WHERE id = $1 AND deleted_at IS NULL`,
            [namespaceId],
          ),
        )[0];
        return found === undefined ? undefined : namespaceFromRow(found);
      },
      createNamespace: async (namespace) => {
        await this.requireInitialized(context);
        // A tombstone keeps its name UNIQUE; say so instead of reporting a live Namespace.
        const tombstoned = decodeQueryRows(
          await client.query(
            "SELECT EXISTS (SELECT 1 FROM occ.namespaces WHERE name = $1 AND deleted_at IS NOT NULL) AS present",
            [namespace.name],
          ),
        )[0];
        if (tombstoned?.present === true) {
          throw new ResourceStateConflictError(DELETED_NAMESPACE_NAME_CONFLICT);
        }
        await client.query(
          `INSERT INTO occ.namespaces (id, name, existing_namespace, status, created_at)
           VALUES ($1, $2, $3, $4, $5)`,
          [
            namespace.id,
            namespace.name,
            namespace.existingNamespace ?? null,
            namespace.status,
            namespace.createdAt,
          ],
        );
        return immutableCopy(namespace);
      },
      lockNamespace: async (namespaceId, options = {}) => {
        const found = decodeQueryRows(
          await client.query(
            `SELECT id, name, existing_namespace, status, created_at, deleted_at, participants_ran, cleanup_owner
               FROM occ.namespaces
               WHERE id = $1${options.includeDeleted === true ? "" : " AND deleted_at IS NULL"}
               FOR UPDATE`,
            [namespaceId],
          ),
        )[0];
        return found === undefined ? undefined : namespaceFromRow(found);
      },
      hasAgents: (namespaceId) =>
        namespaceResourceExists(
          "SELECT EXISTS (SELECT 1 FROM occ.agents WHERE namespace_id = $1) AS present",
          namespaceId,
        ),
      hasConfigurations: (namespaceId) =>
        namespaceResourceExists(
          "SELECT EXISTS (SELECT 1 FROM occ.configurations WHERE namespace_id = $1) AS present",
          namespaceId,
        ),
      listConfigurationIds: async (namespaceId) =>
        Object.freeze(
          decodeQueryRows(
            await client.query(
              "SELECT id FROM occ.configurations WHERE namespace_id = $1 ORDER BY created_at, id",
              [namespaceId],
            ),
          ).map((row) => String(row.id)),
        ),
      hasPresets: (namespaceId) =>
        namespaceResourceExists(
          "SELECT EXISTS (SELECT 1 FROM occ.presets WHERE namespace_id = $1) AS present",
          namespaceId,
        ),
      hasServiceAccounts: (namespaceId) =>
        namespaceResourceExists(
          "SELECT EXISTS (SELECT 1 FROM occ.service_accounts WHERE namespace_id = $1) AS present",
          namespaceId,
        ),
      hasSecrets: (namespaceId) =>
        namespaceResourceExists(
          "SELECT EXISTS (SELECT 1 FROM occ.secrets WHERE namespace_id = $1) AS present",
          namespaceId,
        ),
      hasCredentialSources: (namespaceId) =>
        namespaceResourceExists(
          "SELECT EXISTS (SELECT 1 FROM occ.credential_sources WHERE namespace_id = $1) AS present",
          namespaceId,
        ),
      transitionNamespaceStatus: async (namespaceId, expected, next) => {
        await this.requireInitialized(context);
        const expectedStatuses = Array.isArray(expected) ? expected : [expected];
        const found = decodeQueryRows(
          await client.query(
            `UPDATE occ.namespaces SET status = $3
               WHERE id = $1 AND status = ANY($2::text[]) AND deleted_at IS NULL
               RETURNING id, name, existing_namespace, status, created_at, deleted_at`,
            [namespaceId, expectedStatuses, next],
          ),
        )[0];
        return found === undefined ? undefined : namespaceFromRow(found);
      },
      noteParticipantsRan: async (namespaceId, cleanupOwner) => {
        await this.requireInitialized(context);
        const updated = await client.query(
          `UPDATE occ.namespaces SET participants_ran = true, cleanup_owner = $2
             WHERE id = $1 AND deleted_at IS NULL
               AND (NOT participants_ran OR cleanup_owner IS NOT DISTINCT FROM $2)`,
          [namespaceId, cleanupOwner ?? null],
        );
        if (updated.rowCount !== 1) {
          throw new ResourceStateConflictError("The Namespace or its cleanup owner changed.");
        }
      },
      markNamespaceDeleted: async (namespaceId, deletedAt) => {
        await this.requireInitialized(context);
        const updated = decodeQueryRows(
          await client.query(
            `UPDATE occ.namespaces SET deleted_at = $2
               WHERE id = $1 AND status = 'deleting' AND deleted_at IS NULL
               RETURNING id, name, existing_namespace, status, created_at, deleted_at`,
            [namespaceId, deletedAt],
          ),
        )[0];
        if (updated !== undefined) {
          await client.query(
            "DELETE FROM occ.authentication_states WHERE kind = 'device_authorization' AND namespace_id = $1",
            [namespaceId],
          );
          return namespaceFromRow(updated);
        }
        const existing = decodeQueryRows(
          await client.query(
            `SELECT id, name, existing_namespace, status, created_at, deleted_at
               FROM occ.namespaces WHERE id = $1 AND status = 'deleting' FOR UPDATE`,
            [namespaceId],
          ),
        )[0];
        return existing === undefined ? undefined : namespaceFromRow(existing);
      },
    };

    // Deleting a Namespace resource also removes the AccessBindings that grant
    // on it (as Agent deletion does), so none outlive their target or keep
    // blocking deletion of the Role they reference. Resource ids are unique.
    const deleteResourceAccessBindings = async (
      resourceKind: "configuration" | "preset" | "secret" | "credential_source" | "service_account",
      resourceId: string,
    ): Promise<void> => {
      await client.query(
        "DELETE FROM occ.iam_access_bindings WHERE resource_kind = $1 AND resource_id = $2",
        [resourceKind, resourceId],
      );
    };

    const findPreset = async (
      namespaceId: string,
      presetId: string,
      lock = false,
    ): Promise<Readonly<Preset> | undefined> => {
      const found = decodeQueryRows(
        await client.query(
          `SELECT p.id, p.namespace_id, p.name, p.template, p.created_at
         FROM occ.presets AS p
         JOIN occ.namespaces AS n ON n.id = p.namespace_id AND n.deleted_at IS NULL
         WHERE p.namespace_id = $1 AND p.id = $2${lock ? " FOR UPDATE OF p" : ""}`,
          [namespaceId, presetId],
        ),
      )[0];
      return found === undefined ? undefined : presetFromRow(found);
    };
    const pluginReleases: PluginReleaseRepository = {
      find: async (namespaceId, digest) => {
        const result = await client.query(
          "SELECT document FROM occ.plugin_releases WHERE namespace_id = $1 AND digest = $2",
          [namespaceId, digest],
        );
        return decodeQueryRows(result)[0]?.document as InspectedPluginPackage | undefined;
      },
      list: async (namespaceId) =>
        decodeQueryRows(
          await client.query(
            `SELECT jsonb_strip_nulls(jsonb_build_object('name', document->'name', 'version', document->'version',
          'description', document->'description', 'digest', digest, 'mcpServers',document->'mcpServers')) AS summary FROM occ.plugin_releases
          WHERE namespace_id = $1 ORDER BY document->>'name', digest`,
            [namespaceId],
          ),
        ).map(
          (row) =>
            row.summary as Pick<
              InspectedPluginPackage,
              "name" | "description" | "digest" | "version" | "mcpServers"
            >,
        ),
      publish: async (namespaceId, actorId, release) => {
        await client.query(
          `INSERT INTO occ.plugin_releases (namespace_id, digest, actor_id, document) VALUES ($1, $2, $3, $4::jsonb)
           ON CONFLICT (namespace_id, digest) DO NOTHING`,
          [namespaceId, release.digest, actorId, JSON.stringify(release)],
        );
      },
      purgeNamespace: async (namespaceId) => {
        await client.query("SELECT occ.purge_namespace_plugin_releases($1)", [namespaceId]);
      },
    };

    const presets: PresetRepository = {
      findPreset,
      listPresetSummaries: async (namespaceId) =>
        Object.freeze(
          decodeQueryRows(
            await client.query(
              `SELECT p.id, p.namespace_id, p.name, p.created_at
         FROM occ.presets AS p
         JOIN occ.namespaces AS n ON n.id = p.namespace_id AND n.deleted_at IS NULL
         WHERE p.namespace_id = $1 ORDER BY p.id`,
              [namespaceId],
            ),
          ).map((row) =>
            immutableCopy({
              id: text(row, "id"),
              namespaceId: text(row, "namespace_id"),
              name: text(row, "name"),
              createdAt: timestamp(row, "created_at"),
            }),
          ),
        ),
      listPresets: async (namespaceId) =>
        Object.freeze(
          decodeQueryRows(
            await client.query(
              `SELECT p.id, p.namespace_id, p.name, p.template, p.created_at
         FROM occ.presets AS p
         JOIN occ.namespaces AS n ON n.id = p.namespace_id AND n.deleted_at IS NULL
         WHERE p.namespace_id = $1 ORDER BY p.id`,
              [namespaceId],
            ),
          ).map(presetFromRow),
        ),
      createPreset: async (preset) => {
        await this.requireInitialized(context);
        const namespace = await namespaces.lockNamespace(preset.namespaceId);
        if (namespace === undefined || !["provisioning", "ready"].includes(namespace.status)) {
          throw new ScopeViolationError("The Preset belongs to an unavailable Namespace.");
        }
        await client.query(
          `INSERT INTO occ.presets (id, namespace_id, name, template, created_at)
           VALUES ($1, $2, $3, $4::jsonb, $5)`,
          [
            preset.id,
            preset.namespaceId,
            preset.name,
            JSON.stringify(preset.template),
            preset.createdAt,
          ],
        );
        return immutableCopy(preset);
      },
      lockPreset: async (namespaceId, presetId) => findPreset(namespaceId, presetId, true),
      updatePreset: async (namespaceId, presetId, changes) => {
        const current = await findPreset(namespaceId, presetId, true);
        if (current === undefined) {
          return undefined;
        }
        const found = decodeQueryRows(
          await client.query(
            `UPDATE occ.presets SET name = $3, template = $4::jsonb
           WHERE namespace_id = $1 AND id = $2
           RETURNING id, namespace_id, name, template, created_at`,
            [
              namespaceId,
              presetId,
              changes.name ?? current.name,
              JSON.stringify(changes.template ?? current.template),
            ],
          ),
        )[0];
        return found === undefined ? undefined : presetFromRow(found);
      },
      deletePreset: async (namespaceId, presetId) => {
        const deleted = await client.query(
          `DELETE FROM occ.presets AS p USING occ.namespaces AS n
           WHERE p.namespace_id = $1 AND p.id = $2 AND n.id = p.namespace_id AND n.deleted_at IS NULL`,
          [namespaceId, presetId],
        );
        if (deleted.rowCount !== 1) {
          return false;
        }
        await deleteResourceAccessBindings("preset", presetId);
        return true;
      },
    };

    const findSecret = async (
      namespaceId: string,
      secretId: string,
      lock = false,
    ): Promise<Readonly<Secret> | undefined> => {
      const found = decodeQueryRows(
        await client.query(
          `SELECT s.id, s.namespace_id, s.name, s.driver_id,
                    s.backend_namespace_name, s.backend_name, s.backend_key, s.backend_uid,
                    s.created_at
             FROM occ.secrets AS s
             JOIN occ.namespaces AS n ON n.id = s.namespace_id AND n.deleted_at IS NULL
             WHERE s.namespace_id = $1 AND s.id = $2${lock ? " FOR UPDATE OF s" : ""}`,
          [namespaceId, secretId],
        ),
      )[0];
      return found === undefined ? undefined : secretFromRow(found);
    };

    const listSecrets = async (namespaceId: string): Promise<readonly Readonly<Secret>[]> =>
      Object.freeze(
        decodeQueryRows(
          await client.query(
            `SELECT s.id, s.namespace_id, s.name, s.driver_id,
                      s.backend_namespace_name, s.backend_name, s.backend_key, s.backend_uid,
                      s.created_at
               FROM occ.secrets AS s
               JOIN occ.namespaces AS n ON n.id = s.namespace_id AND n.deleted_at IS NULL
               WHERE s.namespace_id = $1
               ORDER BY s.created_at, s.id`,
            [namespaceId],
          ),
        ).map(secretFromRow),
      );

    const validateSecretBindingsAvailable = async (
      namespaceId: string,
      bindings: SecretBindings | undefined,
      gatewayTokenServiceInstanceId?: string,
    ): Promise<void> => {
      const sourceIds = referencedBindingIds(namespaceId, bindings);
      if (sourceIds.length > 0) {
        const found = decodeQueryRows(
          await client.query(
            `SELECT id FROM occ.credential_sources
               WHERE namespace_id = $1 AND id = ANY($2::text[])
                 AND type = 'static' AND state = 'ready' AND owner_capability = 'token_service'
                 AND ($3::text IS NULL OR token_service_instance_id = $3)
               ORDER BY id FOR SHARE`,
            [namespaceId, sourceIds, gatewayTokenServiceInstanceId ?? null],
          ),
        );
        if (found.length !== sourceIds.length) {
          throw new ScopeViolationError(
            "Secret bindings reference unavailable static CredentialSources.",
          );
        }
      }
    };

    const findConfiguration = async (
      namespaceId: string,
      configurationId: string,
      lock = false,
    ): Promise<Readonly<ConfigurationOwnership> | undefined> => {
      const found = decodeQueryRows(
        await client.query(
          `SELECT c.id, c.namespace_id, c.kind, c.generation, c.created_at
                  , c.secret_bindings
             FROM occ.configurations AS c
             JOIN occ.namespaces AS n ON n.id = c.namespace_id AND n.deleted_at IS NULL
             WHERE c.namespace_id = $1 AND c.id = $2${lock ? " FOR UPDATE OF c" : ""}`,
          [namespaceId, configurationId],
        ),
      )[0];
      return found === undefined ? undefined : configurationFromRow(found);
    };

    const configurations: ConfigurationRepository = {
      findConfiguration,
      createConfiguration: async (configuration) => {
        await this.requireInitialized(context);
        // The memory adapter's rule, checked before the INSERT: a fractional generation would
        // otherwise fail PostgreSQL's bigint cast with a raw 22P02 instead of this refusal.
        if (
          configuration.kind !== "agent" ||
          !Number.isSafeInteger(configuration.generation) ||
          configuration.generation <= 0
        ) {
          throw new ScopeViolationError("The Configuration kind or generation is invalid.");
        }
        const namespace = await namespaces.lockNamespace(configuration.namespaceId);
        if (
          namespace === undefined ||
          (namespace.status !== "provisioning" && namespace.status !== "ready")
        ) {
          throw new ScopeViolationError("The Configuration belongs to an unavailable Namespace.");
        }
        const serializedSecretBindings = serializeSecretBindings(
          configuration.namespaceId,
          configuration.secretBindings,
        );
        await validateSecretBindingsAvailable(
          configuration.namespaceId,
          configuration.secretBindings,
        );
        await client.query(
          `INSERT INTO occ.configurations
           (id, namespace_id, kind, generation, secret_bindings, created_at)
           VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
          [
            configuration.id,
            configuration.namespaceId,
            configuration.kind,
            configuration.generation,
            serializedSecretBindings,
            configuration.createdAt,
          ],
        );
        const { secretBindings: _providedSecretBindings, ...withoutSecretBindings } = configuration;
        const storedSecretBindings =
          serializedSecretBindings === null
            ? undefined
            : secretBindingsFromJson(serializedSecretBindings, configuration.namespaceId);
        const saved: ConfigurationOwnership =
          storedSecretBindings === undefined
            ? withoutSecretBindings
            : { ...withoutSecretBindings, secretBindings: storedSecretBindings };
        return immutableCopy({
          ...saved,
        });
      },
      lockConfiguration: async (namespaceId, configurationId) =>
        findConfiguration(namespaceId, configurationId, true),
      advanceConfigurationGeneration: async (
        namespaceId,
        configurationId,
        expectedGeneration,
        nextSecretBindings,
      ) => {
        const current = await findConfiguration(namespaceId, configurationId, true);
        if (current === undefined || current.generation !== expectedGeneration) {
          return undefined;
        }
        const secretBindings =
          nextSecretBindings === undefined ? current.secretBindings : nextSecretBindings;
        await validateSecretBindingsAvailable(namespaceId, secretBindings);
        const serializedSecretBindings = serializeSecretBindings(namespaceId, secretBindings);
        const updated = decodeQueryRows(
          await client.query(
            `UPDATE occ.configurations AS c
               SET generation = c.generation + 1, secret_bindings = $4::jsonb
               FROM occ.namespaces AS n
               WHERE c.namespace_id = $1 AND c.id = $2 AND c.generation = $3
                 AND n.id = c.namespace_id AND n.deleted_at IS NULL
               RETURNING c.id, c.namespace_id, c.kind, c.generation, c.secret_bindings,
                         c.created_at`,
            [namespaceId, configurationId, expectedGeneration, serializedSecretBindings],
          ),
        )[0];
        return updated === undefined ? undefined : configurationFromRow(updated);
      },
      deleteConfiguration: async (namespaceId, configurationId) => {
        const deleted = await client.query(
          `DELETE FROM occ.configurations AS c USING occ.namespaces AS n
           WHERE c.namespace_id = $1 AND c.id = $2
             AND n.id = c.namespace_id AND n.deleted_at IS NULL`,
          [namespaceId, configurationId],
        );
        if (deleted.rowCount !== 1) {
          return false;
        }
        await deleteResourceAccessBindings("configuration", configurationId);
        return true;
      },
    };

    const secrets: SecretRepository = {
      findSecret,
      listSecrets,
      lockSecret: async (namespaceId, secretId) => findSecret(namespaceId, secretId, true),
      createSecret: async (secret) => {
        await this.requireInitialized(context);
        const namespace = await namespaces.lockNamespace(secret.namespaceId);
        if (
          namespace === undefined ||
          (namespace.status !== "provisioning" && namespace.status !== "ready")
        ) {
          throw new ScopeViolationError("The Secret belongs to an unavailable Namespace.");
        }
        await client.query(
          `INSERT INTO occ.secrets
           (id, namespace_id, name, driver_id, backend_namespace_name, backend_name,
            backend_key, backend_uid, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [
            secret.id,
            secret.namespaceId,
            secret.name,
            secret.driverId,
            secret.backendRef.namespaceName,
            secret.backendRef.name,
            secret.backendRef.key,
            secret.backendRef.uid,
            secret.createdAt,
          ],
        );
        return immutableCopy(secret);
      },
      listReferences: async (namespaceId, secretId, limit) => {
        // One statement for every kind, and none for a Secret that is gone or whose Namespace
        // is deleted (as findSecret); LIMIT limit + 1 tells a full page from a truncated one.
        const found = decodeQueryRows(
          await client.query(
            `SELECT reference.kind, reference.id FROM (
                 SELECT 'credential_source'::text AS kind, credential_source_id AS id
                 FROM occ.credential_source_secrets
                 WHERE namespace_id = $1 AND secret_id = $2
                 UNION
                 SELECT 'agent', id FROM occ.agents
                 WHERE namespace_id = $1 AND harness_auth_secret_id = $2
                 UNION
                 SELECT 'agent', a.id FROM occ.agents AS a
                 JOIN occ.agent_revisions AS r ON r.namespace_id = a.namespace_id
                   AND r.agent_id = a.id AND r.id = a.active_revision_id
                 WHERE a.namespace_id = $1
                   AND r.admitted_spec #>> '{harness_auth,source,kind}' = 'secret'
                   AND r.admitted_spec #>> '{harness_auth,source,id}' = $2
                 UNION
                 SELECT 'agent', w.agent_id FROM occ.controller_work AS w
                 JOIN occ.agent_revisions AS r ON r.namespace_id = w.namespace_id
                   AND r.agent_id = w.agent_id AND r.id = w.revision_id
                 WHERE w.namespace_id = $1 AND w.state IN ('queued', 'claimed')
                   AND r.admitted_spec #>> '{harness_auth,source,kind}' = 'secret'
                   AND r.admitted_spec #>> '{harness_auth,source,id}' = $2
                 UNION
                 -- A queued or running guided provisioning plan creates its Configuration and
                 -- Agent from these references later. A failed plan does not block: nothing
                 -- removes it, and reading or retrying it then names the deleted Secret.
                 SELECT 'provisioning_request', p.work_id FROM occ.agent_provisioning_work AS p
                 WHERE p.namespace_id = $1 AND p.status IN ('queued', 'running')
                   AND p.plan #>> '{harnessAuth,source,kind}' = 'secret'
                   AND p.plan #>> '{harnessAuth,source,id}' = $2
               ) AS reference
               WHERE EXISTS (
                 SELECT 1 FROM occ.secrets AS s
                 JOIN occ.namespaces AS n ON n.id = s.namespace_id AND n.deleted_at IS NULL
                 WHERE s.namespace_id = $1 AND s.id = $2
               )
               ORDER BY reference.kind COLLATE "C", reference.id COLLATE "C"
               LIMIT $3`,
            [namespaceId, secretId, limit + 1],
          ),
        );
        const references = found.slice(0, limit).map((row) =>
          Object.freeze({
            kind: text(row, "kind") as SecretReferenceKind,
            id: text(row, "id"),
          }),
        );
        return Object.freeze({
          references: Object.freeze(references),
          truncated: found.length > limit,
        });
      },
      hasReferences: async (namespaceId, secretId) =>
        (await secrets.listReferences(namespaceId, secretId, 1)).references.length > 0,
      deleteSecret: async (namespaceId, secretId) => {
        if ((await findSecret(namespaceId, secretId)) === undefined) {
          return false;
        }
        if (await secrets.hasReferences(namespaceId, secretId)) {
          throw new ScopeViolationError("The Secret is referenced by active platform state.");
        }
        const deleted = await client.query(
          `DELETE FROM occ.secrets AS s USING occ.namespaces AS n
           WHERE s.namespace_id = $1 AND s.id = $2
             AND n.id = s.namespace_id AND n.deleted_at IS NULL`,
          [namespaceId, secretId],
        );
        if (deleted.rowCount !== 1) {
          return false;
        }
        await deleteResourceAccessBindings("secret", secretId);
        return true;
      },
    };

    const findServiceAccount = async (
      namespaceId: string,
      serviceAccountId: string,
      lock = false,
    ): Promise<Readonly<ServiceAccount> | undefined> => {
      const found = decodeQueryRows(
        await client.query(
          `SELECT s.id, s.namespace_id, s.name, s.credential_source_id
             FROM occ.service_accounts AS s
             JOIN occ.namespaces AS n ON n.id = s.namespace_id AND n.deleted_at IS NULL
             WHERE s.namespace_id = $1 AND s.id = $2${lock ? " FOR UPDATE OF s" : ""}`,
          [namespaceId, serviceAccountId],
        ),
      )[0];
      return found === undefined ? undefined : serviceAccountFromRow(found);
    };

    const findCredentialSource = async (
      namespaceId: string,
      credentialSourceId: string,
      lock = false,
    ): Promise<Readonly<CredentialSource> | undefined> => {
      const found = decodeQueryRows(
        await client.query(
          `SELECT ${CREDENTIAL_SOURCE_COLUMNS}
             FROM occ.credential_sources AS cs
             JOIN occ.namespaces AS n ON n.id = cs.namespace_id AND n.deleted_at IS NULL
             WHERE cs.namespace_id = $1 AND cs.id = $2${lock ? " FOR UPDATE OF cs" : ""}`,
          [namespaceId, credentialSourceId],
        ),
      )[0];
      return found === undefined ? undefined : credentialSourceFromRow(found);
    };

    const findCredentialWithdrawal = async (
      namespaceId: string,
      revisionId: string,
      credentialSourceId: string,
    ): Promise<Readonly<StoredCredentialWithdrawal> | undefined> => {
      const found = decodeQueryRows(
        await client.query(
          `SELECT ${CREDENTIAL_WITHDRAWAL_COLUMNS} FROM occ.credential_withdrawals
             WHERE namespace_id = $1 AND revision_id = $2 AND credential_source_id = $3`,
          [namespaceId, revisionId, credentialSourceId],
        ),
      )[0];
      return found === undefined ? undefined : credentialWithdrawalFromRow(found);
    };

    const credentialSources: CredentialSourceRepository = {
      requestOAuthRevocation: async (namespaceId, sourceId, principalId) => {
        await client.query(
          "UPDATE occ.credential_sources SET oauth_revocation_requested_by=$3 WHERE namespace_id=$1 AND id=$2 AND oauth_revocation_requested_by IS NULL",
          [namespaceId, sourceId, principalId],
        );
      },
      confirmOAuthRevocation: async (namespaceId, sourceId, at) => {
        await client.query(
          "UPDATE occ.credential_sources SET oauth_revoked_at=$3 WHERE namespace_id=$1 AND id=$2 AND oauth_revocation_requested_by IS NOT NULL AND oauth_revoked_at IS NULL",
          [namespaceId, sourceId, at],
        );
      },
      isEgressMaterialRejected: async (evidence) => {
        const found = await client.query(
          "SELECT 1 FROM occ.egress_rejected_material WHERE namespace_id = $1 AND secret_driver_id = $2 AND material_id = $3 AND material_version = $4",
          [
            evidence.source.namespaceId,
            evidence.kind === "static" ? evidence.secretDriver.id : evidence.source.provider.id,
            evidence.materialId,
            evidence.materialVersion,
          ],
        );
        return found.rows.length > 0;
      },
      rejectEgressMaterial: async (evidence) => {
        await client.query(
          "INSERT INTO occ.egress_rejected_material (namespace_id, secret_driver_id, material_id, material_version) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING",
          [
            evidence.source.namespaceId,
            evidence.kind === "static" ? evidence.secretDriver.id : evidence.source.provider.id,
            evidence.materialId,
            evidence.materialVersion,
          ],
        );
      },
      findEgressInstallation: async (senderId, sandboxId) => {
        const result = await client.query(
          `${currentEgressInstallation} WHERE sender_id = $1 AND sandbox_id = $2 AND NOT retired`,
          [senderId, sandboxId],
        );
        const row = decodeQueryRows(result)[0];
        return row === undefined
          ? undefined
          : immutableCopy(jsonObject(row.installation) as unknown as EgressInstallation);
      },
      findRevisionEgressInstallation: async (namespaceId, revisionId) => {
        const result = await client.query(
          `${currentEgressInstallation} WHERE namespace_id = $1 AND revision_id = $2`,
          [namespaceId, revisionId],
        );
        const row = decodeQueryRows(result)[0];
        return row === undefined
          ? undefined
          : immutableCopy(jsonObject(row.installation) as unknown as EgressInstallation);
      },
      listCredentialPolicyReductions: (namespaceId, revisionId) =>
        new CredentialDeliveryReductions(client).listPolicies(namespaceId, revisionId),
      saveCredentialPolicyReduction: (namespaceId, revisionId, bindingId, expected, next) =>
        new CredentialDeliveryReductions(client).savePolicy(
          namespaceId,
          revisionId,
          bindingId,
          expected,
          next,
        ),
      recordEgressInstallation: async (installation) => {
        const execution = installation.plan.execution;
        const inserted = await client.query(
          `INSERT INTO occ.egress_installations (sender_id, sandbox_id, namespace_id, revision_id, installation, agent_id)
          SELECT $1, $2, $3, $4, $5::jsonb, $7 FROM occ.agent_revisions
          WHERE namespace_id = $3 AND id = $4 AND admitted_spec->'egress_plan' = $6::jsonb
          ON CONFLICT (sender_id, sandbox_id, revision_id) DO UPDATE SET installation = occ.egress_installations.installation
          WHERE NOT occ.egress_installations.retired
            AND occ.egress_installations.installation->'plan' = EXCLUDED.installation->'plan'
            AND occ.egress_installations.installation->'sender' = EXCLUDED.installation->'sender'
            AND occ.egress_installations.installation->'enforcement' = EXCLUDED.installation->'enforcement'`,
          [
            installation.sender.id,
            installation.sandboxId,
            execution.namespaceId,
            execution.revisionId,
            JSON.stringify(installation),
            JSON.stringify(installation.plan),
            execution.agentId,
          ],
        );
        if (inserted.rowCount !== 1) {
          throw new ResourceStateConflictError(
            "Egress installation does not match its admitted execution.",
          );
        }
      },
      retireEgressInstallation: async (namespaceId, revisionId) => {
        await client.query(
          "UPDATE occ.egress_installations SET retired = true WHERE namespace_id = $1 AND revision_id = $2 AND NOT retired",
          [namespaceId, revisionId],
        );
      },
      admitEgressSource: async (namespaceId, sourceId, expectedGeneration, egress) => {
        const updated = await client.query(
          `UPDATE occ.credential_sources SET egress = $4::jsonb
          WHERE namespace_id = $1 AND id = $2 AND state = 'ready'
          AND COALESCE((egress->'key'->'source'->>'generation')::bigint, 0) = $3
          AND ($4::jsonb->'key'->'source'->>'generation')::bigint = $3 + 1`,
          [namespaceId, sourceId, expectedGeneration, JSON.stringify(egress)],
        );
        return updated.rowCount === 1 ? findCredentialSource(namespaceId, sourceId) : undefined;
      },
      findCredentialSource,
      findCredentialWithdrawal,
      listCredentialWithdrawals: async (namespaceId, revisionId) =>
        Object.freeze(
          decodeQueryRows(
            await client.query(
              `SELECT ${CREDENTIAL_WITHDRAWAL_COLUMNS} FROM occ.credential_withdrawals
                 WHERE namespace_id = $1 AND revision_id = $2
                 ORDER BY credential_source_id`,
              [namespaceId, revisionId],
            ),
          ).map(credentialWithdrawalFromRow),
        ),
      requestCredentialWithdrawal: async (withdrawal) => {
        await this.requireInitialized(context);
        // Replays return the recorded withdrawal; the primary key admits one per revision and source.
        await client.query(
          `INSERT INTO occ.credential_withdrawals
           (namespace_id, agent_id, revision_id, credential_source_id, state, requested_by,
            requested_at, completed_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (namespace_id, revision_id, credential_source_id) DO NOTHING`,
          [
            withdrawal.namespaceId,
            withdrawal.agentId,
            withdrawal.revisionId,
            withdrawal.credentialSourceId,
            withdrawal.state,
            withdrawal.requestedBy,
            withdrawal.requestedAt,
            withdrawal.completedAt ?? null,
          ],
        );
        const saved = await findCredentialWithdrawal(
          withdrawal.namespaceId,
          withdrawal.revisionId,
          withdrawal.credentialSourceId,
        );
        if (saved === undefined || saved.agentId !== withdrawal.agentId) {
          throw new ResourceConflictError("The credential withdrawal could not be recorded.");
        }
        return saved;
      },
      reassignCredentialWithdrawal: async (
        namespaceId,
        revisionId,
        credentialSourceId,
        requestedBy,
      ) => {
        if (!isNonEmptyString(requestedBy)) {
          throw new ScopeViolationError("A credential withdrawal requester is missing.");
        }
        const updated = await client.query(
          `UPDATE occ.credential_withdrawals SET requested_by = $4
           WHERE namespace_id = $1 AND revision_id = $2 AND credential_source_id = $3
             AND state = 'pending'`,
          [namespaceId, revisionId, credentialSourceId, requestedBy],
        );
        return updated.rowCount === 1
          ? findCredentialWithdrawal(namespaceId, revisionId, credentialSourceId)
          : undefined;
      },
      recordCredentialWithdrawalAttempt: async (
        namespaceId,
        revisionId,
        credentialSourceId,
        attempt,
      ) => {
        const updated = await client.query(
          `UPDATE occ.credential_withdrawals SET last_reason = $4, last_attempt_at = $5
           WHERE namespace_id = $1 AND revision_id = $2 AND credential_source_id = $3
             AND state = 'pending'`,
          [namespaceId, revisionId, credentialSourceId, attempt.reason, attempt.at],
        );
        return updated.rowCount === 1
          ? findCredentialWithdrawal(namespaceId, revisionId, credentialSourceId)
          : undefined;
      },
      markCredentialWithdrawalRevoked: async (
        namespaceId,
        revisionId,
        credentialSourceId,
        completedAt,
      ) => {
        const updated = await client.query(
          `UPDATE occ.credential_withdrawals SET state = 'revoked', completed_at = $4
           WHERE namespace_id = $1 AND revision_id = $2 AND credential_source_id = $3
             AND state = 'pending'`,
          [namespaceId, revisionId, credentialSourceId, completedAt],
        );
        return updated.rowCount === 1
          ? findCredentialWithdrawal(namespaceId, revisionId, credentialSourceId)
          : undefined;
      },
      listCredentialSources: async (namespaceId) =>
        Object.freeze(
          decodeQueryRows(
            await client.query(
              `SELECT ${CREDENTIAL_SOURCE_COLUMNS}
                 FROM occ.credential_sources AS cs
                 JOIN occ.namespaces AS n ON n.id = cs.namespace_id AND n.deleted_at IS NULL
                 WHERE cs.namespace_id = $1
                 ORDER BY cs.created_at, cs.id`,
              [namespaceId],
            ),
          ).map(credentialSourceFromRow),
        ),
      scanReadyTokenServiceSourceIds: async (type, tokenServiceInstanceId, limit, afterId) =>
        Object.freeze(
          decodeQueryRows(
            await client.query(
              `SELECT cs.namespace_id, cs.id FROM occ.credential_sources cs
               JOIN occ.namespaces n ON n.id=cs.namespace_id
               WHERE cs.owner_capability='token_service' AND cs.type=$1
                 AND cs.token_service_instance_id=$2 AND cs.state='ready'
                 AND n.status='ready' AND n.deleted_at IS NULL AND cs.id>$3
               ORDER BY cs.id LIMIT $4`,
              [type, tokenServiceInstanceId, afterId ?? "", limit],
            ),
          ).map((row) => ({ namespaceId: text(row, "namespace_id"), id: text(row, "id") })),
        ),
      lockCredentialSource: async (namespaceId, credentialSourceId) =>
        findCredentialSource(namespaceId, credentialSourceId, true),
      listDueGitSources: async (instanceId, now, limit) =>
        decodeQueryRows(
          await client.query(
            `SELECT cs.namespace_id, cs.id FROM occ.credential_sources cs
           JOIN occ.namespaces n ON n.id=cs.namespace_id
           WHERE cs.token_service_instance_id=$1 AND cs.type='github-app-installation'
             AND n.status='ready' AND n.deleted_at IS NULL
             AND (cs.git_cleanup_after IS NOT NULL OR cs.state='registering')
             AND coalesce(cs.git_cleanup_after, cs.created_at + $4::integer * interval '1 millisecond') <= $2
           ORDER BY coalesce(cs.git_cleanup_after, cs.created_at + $4::integer * interval '1 millisecond'), cs.id LIMIT $3`,
            [instanceId, now, limit, GIT_SOURCE_GRACE_MS],
          ),
        ).map((row) => ({ namespaceId: text(row, "namespace_id"), id: text(row, "id") })),
      deferGitSourceCleanup: async (namespaceId, id, next, dueBy) =>
        (
          await client.query(
            `UPDATE occ.credential_sources SET git_cleanup_after=$3
           WHERE namespace_id=$1 AND id=$2 AND type='github-app-installation'
             AND (git_cleanup_after IS NOT NULL OR state='registering')
             AND ($4::timestamptz IS NULL OR coalesce(git_cleanup_after, created_at + $5::integer * interval '1 millisecond') <= $4)`,
            [namespaceId, id, next, dueBy ?? null, GIT_SOURCE_GRACE_MS],
          )
        ).rowCount === 1,
      createCredentialSource: async (source, deployment = false) => {
        await this.requireInitialized(context);
        const namespace = await namespaces.lockNamespace(source.namespaceId);
        if (
          namespace === undefined ||
          (namespace.status !== "provisioning" && namespace.status !== "ready")
        ) {
          throw new ScopeViolationError(
            "The credential source belongs to an unavailable Namespace.",
          );
        }
        const secretInputs =
          source.ownerCapability === "token_service" ? [] : Object.entries(source.secrets);
        // Only the Secret ID is stored; the row's Namespace makes every input same-Namespace.
        if (
          secretInputs.some(
            ([, reference]) =>
              reference.kind !== "secret" || reference.namespaceId !== source.namespaceId,
          )
        ) {
          throw new ScopeViolationError(
            "Credential source Secret inputs must reference exact Secrets.",
          );
        }
        try {
          await client.query(
            `INSERT INTO occ.credential_sources
             (id, namespace_id, name, type, config, driver_id, state, created_at, egress, owner_capability, token_service_instance_id, connection_template_id, oauth_provenance, oauth_account, oauth_consent_version, oauth_client_id, oauth_owner_principal_id, oauth_requested_scopes, oauth_granted_scopes, oauth_revocation_requested_by, oauth_revoked_at, github_app_client_id, github_app_scope, backend_ref, git_cleanup_after)
             VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9::jsonb, $10, $11, $12, $13, $14::jsonb, $15, $16, $17, $18, $19, $20, $21, $22, $23::jsonb, $24::jsonb, CASE WHEN $25::boolean THEN clock_timestamp() + $26::integer * interval '1 millisecond' END)`,
            [
              source.id,
              source.namespaceId,
              source.name,
              source.type,
              JSON.stringify(
                source.ownerCapability === "token_service" && source.type !== "static"
                  ? {}
                  : source.config,
              ),
              source.ownerCapability === "token_service" ? null : source.driverId,
              source.state,
              source.createdAt,
              source.ownerCapability === "token_service" || source.egress === undefined
                ? null
                : JSON.stringify(source.egress),
              source.ownerCapability,
              source.ownerCapability === "token_service"
                ? (source.tokenServiceInstanceId ?? null)
                : null,
              source.ownerCapability === "token_service" &&
              source.type !== "github-app-installation"
                ? (source.connectionTemplateId ?? null)
                : null,
              ...(source.ownerCapability === "token_service" &&
              source.type === "oauth2-refresh-token"
                ? [
                    source.consent.kind,
                    source.consent.kind === "builtin_codex"
                      ? JSON.stringify(source.consent.account)
                      : null,
                    source.consent.kind === "connection_template" ? source.consent.version : null,
                    source.credentialClientId ?? null,
                    source.consent.ownerPrincipalId,
                    source.consent.requestedScopes,
                    source.consent.grantedScopes,
                    source.consent.revocationRequestedBy ?? null,
                    source.consent.revokedAt ?? null,
                  ]
                : [null, null, null, null, null, null, null, null, null]),
              ...(source.ownerCapability === "token_service" &&
              source.type === "github-app-installation"
                ? [source.credentialClientId, JSON.stringify(source.scope)]
                : [null, null]),
              source.ownerCapability === "token_service" && source.backendRef !== undefined
                ? JSON.stringify(source.backendRef)
                : null,
              deployment,
              GIT_SOURCE_GRACE_MS,
            ],
          );
        } catch (error) {
          throw databaseError(error);
        }
        if (secretInputs.length > 0) {
          await client.query(
            `INSERT INTO occ.credential_source_secrets
             (namespace_id, credential_source_id, field, secret_id)
             SELECT $1, $2, input.field, input.secret_id
             FROM unnest($3::text[], $4::text[]) AS input(field, secret_id)`,
            [
              source.namespaceId,
              source.id,
              secretInputs.map(([field]) => field),
              secretInputs.map(([, reference]) => reference.id),
            ],
          );
        }
        return immutableCopy(source);
      },
      replaceCredentialSourceSecrets: async (namespaceId, credentialSourceId, secrets) => {
        const current = await findCredentialSource(namespaceId, credentialSourceId);
        if (
          current === undefined ||
          current.ownerCapability === "token_service" ||
          current.state !== "ready"
        ) {
          return undefined;
        }
        assertSameCredentialSourceFields(current.secrets, secrets);
        const inputs = Object.entries(secrets);
        if (
          inputs.some(
            ([, reference]) => reference.kind !== "secret" || reference.namespaceId !== namespaceId,
          )
        ) {
          throw new ScopeViolationError(
            "Credential source Secret inputs must reference exact Secrets.",
          );
        }
        // The Secret foreign key rejects a missing or foreign Secret.
        const updated = await client.query(
          `UPDATE occ.credential_source_secrets AS css SET secret_id = input.secret_id
           FROM unnest($3::text[], $4::text[]) AS input(field, secret_id)
           WHERE css.namespace_id = $1 AND css.credential_source_id = $2
             AND css.field = input.field`,
          [
            namespaceId,
            credentialSourceId,
            inputs.map(([field]) => field),
            inputs.map(([, reference]) => reference.id),
          ],
        );
        if (updated.rowCount !== inputs.length) {
          throw new DependencyUnavailableError(
            "Persisted credential source Secret fields are invalid.",
          );
        }
        return findCredentialSource(namespaceId, credentialSourceId);
      },
      updateCredentialSourceConfig: async (namespaceId, credentialSourceId, config) => {
        const result = await client.query(
          "UPDATE occ.credential_sources SET config=$3::jsonb WHERE namespace_id=$1 AND id=$2 AND state='ready' AND type='static' AND token_service_instance_id IS NOT NULL",
          [namespaceId, credentialSourceId, JSON.stringify(config)],
        );
        return result.rowCount === 1
          ? findCredentialSource(namespaceId, credentialSourceId)
          : undefined;
      },
      markCredentialSourceReady: async (namespaceId, credentialSourceId) => {
        const updated = await client.query(
          `UPDATE occ.credential_sources AS cs SET state = 'ready'
           FROM occ.namespaces AS n
           WHERE cs.namespace_id = $1 AND cs.id = $2 AND cs.state = 'registering'
             AND n.id = cs.namespace_id AND n.deleted_at IS NULL`,
          [namespaceId, credentialSourceId],
        );
        return updated.rowCount === 1
          ? findCredentialSource(namespaceId, credentialSourceId)
          : undefined;
      },
      markCredentialSourceDeleting: async (namespaceId, credentialSourceId) => {
        const updated = await client.query(
          `UPDATE occ.credential_sources AS cs SET state = 'deleting'
           FROM occ.namespaces AS n
           WHERE cs.namespace_id = $1 AND cs.id = $2 AND cs.state IN ('registering', 'ready')
             AND n.id = cs.namespace_id AND n.deleted_at IS NULL`,
          [namespaceId, credentialSourceId],
        );
        return updated.rowCount === 1
          ? findCredentialSource(namespaceId, credentialSourceId)
          : undefined;
      },
      hasReferences: async (namespaceId, credentialSourceId) =>
        (await credentialSources.findBlockingReference(namespaceId, credentialSourceId)) !==
        undefined,
      findBlockingReference: async (namespaceId, credentialSourceId) => {
        if ((await findCredentialSource(namespaceId, credentialSourceId)) === undefined) {
          return undefined;
        }
        // Withdrawal work is reported only when nothing else references the source, so the
        // refusal can name the way out that applies.
        const found = decodeQueryRows(
          await client.query(
            `WITH held_work AS (
                 -- Outstanding work for a revision admitted with the source.
                 SELECT w.agent_target IS NOT DISTINCT FROM $3 AS withdrawal
                 FROM occ.controller_work AS w
                 JOIN occ.agent_revisions AS r ON r.namespace_id = w.namespace_id
                   AND r.agent_id = w.agent_id AND r.id = w.revision_id
                 WHERE w.namespace_id = $1 AND w.state IN ('queued', 'claimed')
                   AND ((r.admitted_spec #>> '{harness_auth,method}' = 'credential_source'
                         AND r.admitted_spec #>> '{harness_auth,sourceId}' = $2)
                     OR r.network_proxy_credential_source_id = $2
                     OR r.admitted_spec->'credential_sources' @> jsonb_build_array(
                          jsonb_build_object('sourceId', $2::text))
                     OR EXISTS (
                       SELECT 1 FROM jsonb_each(COALESCE(r.admitted_spec->'secret_bindings', '{}'::jsonb)) AS binding(env, value)
                       WHERE binding.value #>> '{source,kind}' = 'credential_source'
                         AND binding.value #>> '{source,namespaceId}' = $1
                         AND binding.value #>> '{source,id}' = $2
                     ))
               )
               SELECT EXISTS (
                 SELECT 1 FROM occ.configurations AS c,
                   jsonb_each(COALESCE(c.secret_bindings, '{}'::jsonb)) AS binding(env, value)
                 WHERE c.namespace_id = $1 AND binding.value #>> '{source,kind}' = 'credential_source'
                   AND binding.value #>> '{source,namespaceId}' = $1
                   AND binding.value #>> '{source,id}' = $2
               ) OR EXISTS (
                 SELECT 1 FROM occ.agents
                 WHERE namespace_id = $1 AND (harness_auth_credential_source_id = $2 OR network_proxy_credential_source_id = $2)
               ) OR EXISTS (
                 SELECT 1 FROM occ.agent_credential_sources
                 WHERE namespace_id = $1 AND credential_source_id = $2
               ) OR EXISTS (
                 SELECT 1 FROM occ.agents AS a
                 JOIN occ.agent_revisions AS r ON r.namespace_id = a.namespace_id
                   AND r.agent_id = a.id AND r.id = a.active_revision_id
                 WHERE a.namespace_id = $1
                   AND ((r.admitted_spec #>> '{harness_auth,method}' = 'credential_source'
                         AND r.admitted_spec #>> '{harness_auth,sourceId}' = $2)
                     OR r.network_proxy_credential_source_id = $2
                     OR r.admitted_spec->'credential_sources' @> jsonb_build_array(
                          jsonb_build_object('sourceId', $2::text))
                     OR EXISTS (
                       SELECT 1 FROM jsonb_each(COALESCE(r.admitted_spec->'secret_bindings', '{}'::jsonb)) AS binding(env, value)
                       WHERE binding.value #>> '{source,kind}' = 'credential_source'
                         AND binding.value #>> '{source,namespaceId}' = $1
                         AND binding.value #>> '{source,id}' = $2
                     ))
               ) OR EXISTS (
                 -- A published replacement may still owe retirement of older revisions. Only
                 -- successful activation proves retirement; superseded success does not.
                 SELECT 1 FROM occ.agents AS a
                 JOIN occ.agent_revisions AS active ON active.namespace_id = a.namespace_id
                   AND active.agent_id = a.id AND active.id = a.active_revision_id
                 JOIN occ.agent_revisions AS predecessor ON predecessor.namespace_id = a.namespace_id
                   AND predecessor.agent_id = a.id AND predecessor.revision_number < active.revision_number
                 WHERE a.namespace_id = $1
                   AND (predecessor.network_proxy_credential_source_id = $2 OR EXISTS (
                     SELECT 1 FROM jsonb_each(COALESCE(predecessor.admitted_spec->'secret_bindings', '{}'::jsonb)) AS binding(env, value)
                     WHERE binding.value #>> '{source,kind}' = 'credential_source'
                       AND binding.value #>> '{source,namespaceId}' = $1
                       AND binding.value #>> '{source,id}' = $2
                   ))
                   AND NOT EXISTS (
                     SELECT 1 FROM occ.agent_revisions AS retired_by
                     JOIN occ.controller_work AS completed ON completed.namespace_id = retired_by.namespace_id
                       AND completed.agent_id = retired_by.agent_id AND completed.revision_id = retired_by.id
                       AND completed.idempotency_key = 'agent_revision:' || retired_by.id || ':reconcile'
                       AND completed.state = 'succeeded'
                       AND completed.reason_code IN ('REVISION_ACTIVATED', 'REVISION_ALREADY_ACTIVE')
                     WHERE retired_by.namespace_id = predecessor.namespace_id
                       AND retired_by.agent_id = predecessor.agent_id
                       AND retired_by.revision_number > predecessor.revision_number
                       AND retired_by.revision_number <= active.revision_number
                   )
               ) OR EXISTS (
                 -- Before an Agent exists, its queued plan still holds selected Sources.
                 SELECT 1 FROM occ.agent_provisioning_work AS p
                 WHERE p.namespace_id = $1 AND p.status IN ('queued', 'running')
                   AND ((p.plan #>> '{harnessAuth,method}' = 'credential_source'
                         AND p.plan #>> '{harnessAuth,sourceId}' = $2)
                     OR p.plan #>> '{networkProxy,credentialSourceId}' = $2
                     OR EXISTS (
                       SELECT 1 FROM jsonb_each(COALESCE(p.plan #> '{configuration,secretBindings}', '{}'::jsonb)) AS binding(env, value)
                       WHERE binding.value #>> '{source,kind}' = 'credential_source'
                         AND binding.value #>> '{source,namespaceId}' = $1
                         AND binding.value #>> '{source,id}' = $2
                     ))
               ) OR EXISTS (SELECT 1 FROM held_work WHERE NOT withdrawal) AS referenced,
               EXISTS (SELECT 1 FROM held_work WHERE withdrawal) AS withdrawal_work`,
            [namespaceId, credentialSourceId, CREDENTIAL_WITHDRAWAL_TARGET],
          ),
        )[0];
        if (found?.referenced === true) {
          return "reference";
        }
        return found?.withdrawal_work === true ? "withdrawal_work" : undefined;
      },
      deleteCredentialSource: async (namespaceId, credentialSourceId) => {
        if ((await findCredentialSource(namespaceId, credentialSourceId)) === undefined) {
          return false;
        }
        if (await credentialSources.hasReferences(namespaceId, credentialSourceId)) {
          throw new ScopeViolationError(
            "The credential source is referenced by active platform state.",
          );
        }
        const deleted = await client.query(
          `DELETE FROM occ.credential_sources AS cs USING occ.namespaces AS n
           WHERE cs.namespace_id = $1 AND cs.id = $2
             AND n.id = cs.namespace_id AND n.deleted_at IS NULL`,
          [namespaceId, credentialSourceId],
        );
        if (deleted.rowCount !== 1) {
          return false;
        }
        await deleteResourceAccessBindings("credential_source", credentialSourceId);
        return true;
      },
    };

    const serviceAccounts: ServiceAccountRepository = {
      findServiceAccount,
      findServiceAccountByCredentialSource: async (namespaceId, sourceId) => {
        const found = decodeQueryRows(
          await client.query(
            `SELECT s.id, s.namespace_id, s.name, s.credential_source_id
               FROM occ.service_accounts AS s
               JOIN occ.namespaces AS n ON n.id = s.namespace_id AND n.deleted_at IS NULL
              WHERE s.namespace_id = $1 AND s.credential_source_id = $2`,
            [namespaceId, sourceId],
          ),
        )[0];
        return found === undefined ? undefined : serviceAccountFromRow(found);
      },
      listServiceAccounts: async (namespaceId) =>
        Object.freeze(
          decodeQueryRows(
            await client.query(
              `SELECT s.id, s.namespace_id, s.name, s.credential_source_id
                 FROM occ.service_accounts AS s
                 JOIN occ.namespaces AS n ON n.id = s.namespace_id AND n.deleted_at IS NULL
                 WHERE s.namespace_id = $1
                 ORDER BY s.name, s.id`,
              [namespaceId],
            ),
          ).map(serviceAccountFromRow),
        ),
      findServiceAccountBackendBinding: async (namespaceId, serviceAccountId) => {
        const found = decodeQueryRows(
          await client.query(
            `SELECT b.backend_id, b.driver_id, b.workspace_id,
                      b.external_credential_id IS NOT NULL AS credential_issued
               FROM occ.service_account_driver_bindings AS b
               JOIN occ.namespaces AS n ON n.id = b.namespace_id AND n.deleted_at IS NULL
               WHERE b.namespace_id = $1 AND b.service_account_id = $2`,
            [namespaceId, serviceAccountId],
          ),
        )[0];
        return found === undefined
          ? undefined
          : immutableCopy({
              backendId: text(found, "backend_id"),
              driverId: text(found, "driver_id"),
              workspaceId: text(found, "workspace_id"),
              credentialIssued: found.credential_issued === true,
            });
      },
      lockServiceAccount: async (namespaceId, serviceAccountId) =>
        findServiceAccount(namespaceId, serviceAccountId, true),
      createServiceAccount: async (account) => {
        await this.requireInitialized(context);
        const namespace = await namespaces.lockNamespace(account.namespaceId);
        if (
          namespace === undefined ||
          (namespace.status !== "provisioning" && namespace.status !== "ready")
        ) {
          throw new ScopeViolationError("The ServiceAccount belongs to an unavailable Namespace.");
        }
        await client.query(
          `INSERT INTO occ.service_accounts
           (id, namespace_id, name, credential_source_id)
           VALUES ($1, $2, $3, $4)`,
          [account.id, account.namespaceId, account.name, account.credentialSourceId ?? null],
        );
        return immutableCopy(account);
      },
      setCredentialSource: async (namespaceId, serviceAccountId, credentialSourceId) => {
        const updated = decodeQueryRows(
          await client.query(
            `UPDATE occ.service_accounts AS s
               SET credential_source_id = $3
               FROM occ.namespaces AS n
               WHERE s.namespace_id = $1 AND s.id = $2
                 AND n.id = s.namespace_id AND n.deleted_at IS NULL
               RETURNING s.id, s.namespace_id, s.name, s.credential_source_id`,
            [namespaceId, serviceAccountId, credentialSourceId],
          ),
        )[0];
        return updated === undefined ? undefined : serviceAccountFromRow(updated);
      },
      hasReferences: async (namespaceId, serviceAccountId) => {
        if ((await findServiceAccount(namespaceId, serviceAccountId)) === undefined) {
          return false;
        }
        // One statement observes both sides of the worker's pending-to-active handoff.
        const found = decodeQueryRows(
          await client.query(
            `SELECT EXISTS (
                 SELECT 1 FROM occ.agents
                 WHERE namespace_id = $1 AND harness_auth_service_account_id = $2
               ) OR EXISTS (
                 SELECT 1 FROM occ.agents AS a
                 JOIN occ.agent_revisions AS r
                   ON r.namespace_id = a.namespace_id
                  AND r.agent_id = a.id
                  AND r.id = a.active_revision_id
                 WHERE a.namespace_id = $1
                   AND r.admitted_spec #>> '{harness_auth,source,kind}' = 'service_account'
                   AND r.admitted_spec #>> '{harness_auth,source,id}' = $2
               ) OR EXISTS (
                 SELECT 1 FROM occ.controller_work AS w
                 JOIN occ.agent_revisions AS r
                   ON r.namespace_id = w.namespace_id
                  AND r.agent_id = w.agent_id
                  AND r.id = w.revision_id
                 WHERE w.namespace_id = $1
                   AND w.state IN ('queued', 'claimed')
                   AND r.admitted_spec #>> '{harness_auth,source,kind}' = 'service_account'
                   AND r.admitted_spec #>> '{harness_auth,source,id}' = $2
               ) OR EXISTS (
                 -- A queued or running guided provisioning plan creates its Agent from this
                 -- account later. A failed plan does not block: nothing removes it, and
                 -- reading or retrying it then names the deleted ServiceAccount.
                 SELECT 1 FROM occ.agent_provisioning_work AS p
                 WHERE p.namespace_id = $1 AND p.status IN ('queued', 'running')
                   AND p.plan #>> '{harnessAuth,source,kind}' = 'service_account'
                   AND p.plan #>> '{harnessAuth,source,id}' = $2
               ) AS present`,
            [namespaceId, serviceAccountId],
          ),
        )[0];
        return found?.present === true;
      },
      deleteServiceAccount: async (namespaceId, serviceAccountId) => {
        if (await serviceAccounts.hasReferences(namespaceId, serviceAccountId)) {
          throw new ScopeViolationError(
            "The ServiceAccount is referenced by active platform state.",
          );
        }
        const deleted = await client.query(
          `DELETE FROM occ.service_accounts AS s USING occ.namespaces AS n
           WHERE s.namespace_id = $1 AND s.id = $2
             AND n.id = s.namespace_id AND n.deleted_at IS NULL`,
          [namespaceId, serviceAccountId],
        );
        if (deleted.rowCount !== 1) {
          return false;
        }
        await deleteResourceAccessBindings("service_account", serviceAccountId);
        return true;
      },
      findIssuedCredentialBinding: async (namespaceId, serviceAccountId) => {
        const found = decodeQueryRows(
          await client.query(
            `SELECT b.backend_id, b.workspace_id, b.external_account_id, b.external_credential_id
               FROM occ.service_account_driver_bindings AS b
               JOIN occ.namespaces AS n ON n.id = b.namespace_id AND n.deleted_at IS NULL
               WHERE b.namespace_id = $1 AND b.service_account_id = $2
                 AND b.external_credential_id IS NOT NULL`,
            [namespaceId, serviceAccountId],
          ),
        )[0];
        return found === undefined
          ? undefined
          : immutableCopy({
              backendId: text(found, "backend_id"),
              workspaceId: text(found, "workspace_id"),
              externalAccountId: text(found, "external_account_id"),
              credentialId: text(found, "external_credential_id"),
            });
      },
    };

    const findAgentRow = async (
      namespaceId: string,
      agentId: string,
      lock = false,
    ): Promise<PostgresRow | undefined> => {
      const found = decodeQueryRows(
        await client.query(
          `SELECT a.id, a.namespace_id, a.name, a.configuration_id, a.execution_mode,
                    a.backend_id, a.plugins, a.plugin_driver, a.plugin_approvers, a.repository_access, a.service_principal_id, a.harness_auth, a.credential_sources,
                    a.active_revision_id, a.desired_runtime_state, a.status, a.created_at, a.sandbox_policy_editing, a.gateway_managed_mode, a.network_proxy_url, a.network_proxy_credential_source_id
             FROM occ.agents AS a
             JOIN occ.namespaces AS n ON n.id = a.namespace_id AND n.deleted_at IS NULL
             WHERE a.namespace_id = $1 AND a.id = $2${lock ? " FOR UPDATE OF a" : ""}`,
          [namespaceId, agentId],
        ),
      )[0];
      return found;
    };

    const setupFromRow = (row: PostgresRow): Readonly<WorkspaceSetup> =>
      immutableCopy({
        id: row.id as string,
        namespaceId: row.namespace_id as string,
        agentId: row.agent_id as string,
        ...(row.defaults_id === null ? {} : { defaultsId: row.defaults_id as string }),
        ...(row.files === null ? {} : { files: row.files as NonNullable<WorkspaceSetup["files"]> }),
        completed: row.completed as boolean,
      });
    const workspaceSetups: WorkspaceSetupRepository = {
      find: async (namespaceId, agentId) => {
        const row = decodeQueryRows(
          await client.query(
            "SELECT id, namespace_id, agent_id, defaults_id, files, completed FROM occ.workspace_setups WHERE namespace_id = $1 AND agent_id = $2",
            [namespaceId, agentId],
          ),
        )[0];
        return row === undefined ? undefined : setupFromRow(row);
      },
      create: async (setup) => {
        const row = decodeQueryRows(
          await client.query(
            `INSERT INTO occ.workspace_setups (id, namespace_id, agent_id, defaults_id, files, completed)
           VALUES ($1, $2, $3, $4, $5::jsonb, $6) RETURNING *`,
            [
              setup.id,
              setup.namespaceId,
              setup.agentId,
              setup.defaultsId ?? null,
              setup.files === undefined ? null : JSON.stringify(setup.files),
              setup.completed,
            ],
          ),
        )[0];
        return setupFromRow(row!);
      },
      complete: async (namespaceId, agentId, id) => {
        const row = decodeQueryRows(
          await client.query(
            `UPDATE occ.workspace_setups SET files = NULL, completed = true
           WHERE namespace_id = $1 AND agent_id = $2 AND id = $3 RETURNING *`,
            [namespaceId, agentId, id],
          ),
        )[0];
        return row === undefined ? undefined : setupFromRow(row);
      },
      delete: async (namespaceId, agentId) =>
        decodeQueryRows(
          await client.query(
            "DELETE FROM occ.workspace_setups WHERE namespace_id = $1 AND agent_id = $2 RETURNING id",
            [namespaceId, agentId],
          ),
        ).length > 0,
    };

    const listAgentRows = async (namespaceId: string): Promise<PostgresRow[]> => {
      const found = decodeQueryRows(
        await client.query(
          `SELECT a.id, a.namespace_id, a.name, a.configuration_id, a.execution_mode,
                      a.backend_id, a.plugins, a.plugin_driver, a.plugin_approvers, a.repository_access, a.service_principal_id, a.harness_auth, a.credential_sources,
                      a.active_revision_id, a.desired_runtime_state, a.status, a.created_at, a.sandbox_policy_editing, a.gateway_managed_mode, a.network_proxy_url, a.network_proxy_credential_source_id
               FROM occ.agents AS a
               JOIN occ.namespaces AS n ON n.id = a.namespace_id AND n.deleted_at IS NULL
               WHERE a.namespace_id = $1 ORDER BY a.created_at, a.id`,
          [namespaceId],
        ),
      );
      return found;
    };

    const sandboxPolicies: SandboxPolicyRepository = {
      supportsRepositoryNetworkPolicy: true,
      find: async (namespaceId, agentId) => {
        const row = decodeQueryRows(
          await client.query(
            "SELECT document FROM occ.sandbox_policies WHERE namespace_id = $1 AND agent_id = $2",
            [namespaceId, agentId],
          ),
        )[0];
        return row === undefined
          ? undefined
          : immutableCopy(row.document as unknown as SandboxPolicy);
      },
      save: async (policy, expectedVersion) => {
        const result = await client.query(
          "UPDATE occ.sandbox_policies SET version = $4, document = $5::jsonb WHERE namespace_id = $1 AND agent_id = $2 AND id = $3 AND version = $6 RETURNING document",
          [
            policy.namespaceId,
            policy.agentId,
            policy.id,
            policy.version,
            JSON.stringify(policy),
            expectedVersion,
          ],
        );
        const row = decodeQueryRows(result)[0];
        return row === undefined
          ? undefined
          : immutableCopy(row.document as unknown as SandboxPolicy);
      },
    };
    const agents: AgentRepository = {
      findPredecessorReplacement: async (namespaceId, agentId) => {
        const row = decodeQueryRows(
          await client.query(
            `SELECT a.predecessor_replacement FROM occ.agents a
           JOIN occ.namespaces n ON n.id = a.namespace_id AND n.deleted_at IS NULL
           WHERE a.namespace_id = $1 AND a.id = $2`,
            [namespaceId, agentId],
          ),
        )[0];
        return predecessorReplacementFromJson(row?.predecessor_replacement);
      },
      recordPredecessorReplacement: async (namespaceId, agentId, input) => {
        const row = decodeQueryRows(
          await client.query(
            `UPDATE occ.agents a SET predecessor_replacement =
             CASE WHEN a.predecessor_replacement->>'predecessorRevisionId' = $3
               THEN a.predecessor_replacement || jsonb_build_object('candidateRevisionId', $4::text) ||
                 CASE WHEN $5 = 'stopping' AND a.predecessor_replacement->>'phase' = 'pre-stop'
                   THEN jsonb_build_object('phase', 'stopping', 'stoppingAt', clock_timestamp()) ELSE '{}'::jsonb END
               ELSE jsonb_build_object('predecessorRevisionId', $3::text, 'candidateRevisionId', $4::text,
                 'phase', $5::text, 'startedAt', clock_timestamp()) ||
                 CASE WHEN $5 = 'stopping' THEN jsonb_build_object('stoppingAt', clock_timestamp()) ELSE '{}'::jsonb END
             END
           FROM occ.namespaces n, occ.agent_revisions p, occ.agent_revisions c
           WHERE a.namespace_id = $1 AND a.id = $2 AND a.active_revision_id = $3
             AND n.id = a.namespace_id AND n.deleted_at IS NULL
             AND p.namespace_id = a.namespace_id AND p.agent_id = a.id AND p.id = $3
             AND c.namespace_id = a.namespace_id AND c.agent_id = a.id AND c.id = $4
             AND c.revision_number > p.revision_number
           RETURNING a.predecessor_replacement`,
            [
              namespaceId,
              agentId,
              input.predecessorRevisionId,
              input.candidateRevisionId,
              input.phase,
            ],
          ),
        )[0];
        return predecessorReplacementFromJson(row?.predecessor_replacement);
      },
      setSandboxPolicyEditing: async (namespaceId, agentId, enabled) => {
        await client.query(
          "UPDATE occ.agents SET sandbox_policy_editing = $3 WHERE namespace_id = $1 AND id = $2",
          [namespaceId, agentId, enabled],
        );
        const row = await findAgentRow(namespaceId, agentId);
        return row === undefined ? undefined : agentFromRow(row);
      },
      findAgent: async (namespaceId, agentId) => {
        const row = await findAgentRow(namespaceId, agentId);
        return row === undefined ? undefined : agentFromRow(row);
      },
      hasDeletedAgent: async (namespaceId, agentId) =>
        (
          await client.query(
            "SELECT 1 FROM occ.deleted_agents WHERE namespace_id=$1 AND agent_id=$2",
            [namespaceId, agentId],
          )
        ).rowCount === 1,
      findAgentForBrowsing: async (namespaceId, agentId) => {
        const row = await findAgentRow(namespaceId, agentId);
        return row === undefined ? undefined : agentForBrowsingFromRow(row);
      },
      listAgents: async (namespaceId) =>
        Object.freeze((await listAgentRows(namespaceId)).map((row) => agentFromRow(row))),
      // One probe of the (namespace_id, name) unique index.
      hasAgentNamed: async (namespaceId, name) =>
        (
          await client.query(
            `SELECT 1
             FROM occ.agents AS a
             JOIN occ.namespaces AS n ON n.id = a.namespace_id AND n.deleted_at IS NULL
             WHERE a.namespace_id = $1 AND a.name = $2`,
            [namespaceId, name],
          )
        ).rows.length > 0,
      listAgentsForBrowsing: async (namespaceId) =>
        Object.freeze((await listAgentRows(namespaceId)).map(agentForBrowsingFromRow)),
      listAgentReferences: async () =>
        Object.freeze(
          decodeQueryRows(
            await client.query(
              `SELECT a.id, a.namespace_id
                 FROM occ.agents AS a
                 JOIN occ.namespaces AS n ON n.id = a.namespace_id AND n.deleted_at IS NULL`,
            ),
          ).map((row) =>
            Object.freeze({ id: text(row, "id"), namespaceId: text(row, "namespace_id") }),
          ),
        ),
      lockAgent: async (namespaceId, agentId) => {
        const row = await findAgentRow(namespaceId, agentId, true);
        return row === undefined ? undefined : agentFromRow(row);
      },
      createAgent: async (agent) => {
        await this.requireInitialized(context);
        const namespace = await namespaces.lockNamespace(agent.namespaceId);
        if (
          namespace === undefined ||
          (namespace.status !== "provisioning" && namespace.status !== "ready")
        ) {
          throw new ScopeViolationError("The Agent belongs to an unavailable Namespace.");
        }
        const configuration = await configurations.findConfiguration(
          agent.namespaceId,
          agent.configurationId,
        );
        if (configuration === undefined) {
          throw new ScopeViolationError("The Agent references an unavailable Configuration.");
        }
        await validateSecretBindingsAvailable(agent.namespaceId, configuration.secretBindings);
        await assertHarnessAuthAvailable(
          { secrets, serviceAccounts, credentialSources },
          agent.namespaceId,
          agent.harnessAuth,
        );
        const plugins = normalizedPlugins(agent.plugins);
        const pluginApprovers = normalizedPluginApprovers(agent.pluginApprovers);
        const repositoryAccess = normalizedRepositoryAccess(agent.repositoryAccess);
        const {
          repositoryAccess: _providedRepositoryAccess,
          plugins: _providedPlugins,
          pluginApprovers: _providedPluginApprovers,
          credentialSources: providedCredentialSources,
          ...withoutPlugins
        } = agent;
        const agentCredentialSources =
          providedCredentialSources?.length === 0 ? undefined : providedCredentialSources;
        const saved = immutableCopy({
          ...withoutPlugins,
          gatewayManagedMode: agent.gatewayManagedMode ?? true,
          ...(agentCredentialSources === undefined
            ? {}
            : { credentialSources: agentCredentialSources }),
          ...(plugins === undefined ? {} : { plugins }),
          ...(pluginApprovers === undefined ? {} : { pluginApprovers }),
          ...(repositoryAccess === undefined ? {} : { repositoryAccess }),
          sandboxPolicyEditing: false,
          desiredRuntimeState: "stopped" as const,
          status: "active" as const,
        });
        await client.query(
          `INSERT INTO occ.agents
           (id, namespace_id, name, configuration_id, backend_id, execution_mode,
             service_principal_id, harness_auth, active_revision_id, created_at, plugins,
             plugin_approvers, repository_access, credential_sources, gateway_managed_mode, plugin_driver,
             network_proxy_url, network_proxy_credential_source_id)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11::jsonb, $12::jsonb,
                    $13::jsonb, $14::jsonb, $15, $16::jsonb, $17, $18)`,
          [
            saved.id,
            saved.namespaceId,
            saved.name,
            saved.configurationId,
            saved.backendId,
            saved.executionMode,
            saved.servicePrincipalId,
            saved.harnessAuth === null ? null : JSON.stringify(saved.harnessAuth),
            saved.activeRevisionId ?? null,
            saved.createdAt,
            plugins === undefined ? null : JSON.stringify(plugins),
            pluginApprovers === undefined ? null : JSON.stringify(pluginApprovers),
            repositoryAccess === undefined ? null : JSON.stringify(repositoryAccess),
            agentCredentialSources === undefined ? null : JSON.stringify(agentCredentialSources),
            saved.gatewayManagedMode,
            saved.pluginDriver === undefined ? null : JSON.stringify(saved.pluginDriver),
            saved.networkProxy?.url ?? null,
            saved.networkProxy?.credentialSourceId ?? null,
          ],
        );
        await client.query(
          `INSERT INTO occ.iam_identities (id, namespace_id, agent_id, kind, issuer, subject)
           VALUES ($1, $2, $3, 'service_principal', NULL, NULL)`,
          [saved.servicePrincipalId, saved.namespaceId, saved.id],
        );
        return saved;
      },
      updateConfiguration: async (
        namespaceId,
        agentId,
        configurationId,
        executionMode,
        harnessAuth,
        backendId,
        plugins,
        pluginApprovers,
        repositoryAccess,
        nextCredentialSources,
        gatewayManagedMode,
        pluginDriver,
        networkProxy,
      ) => {
        if (harnessAuth !== undefined) {
          await assertHarnessAuthAvailable(
            { secrets, serviceAccounts, credentialSources },
            namespaceId,
            harnessAuth,
          );
        }
        const configuration = await configurations.findConfiguration(namespaceId, configurationId);
        if (configuration === undefined) {
          throw new ScopeViolationError("The Agent references an unavailable Configuration.");
        }
        await validateSecretBindingsAvailable(namespaceId, configuration.secretBindings);
        const nextPlugins = plugins === undefined ? undefined : normalizedPlugins(plugins);
        const nextPluginApprovers =
          pluginApprovers == null ? undefined : normalizedPluginApprovers(pluginApprovers);
        const updated = decodeQueryRows(
          await client.query(
            `UPDATE occ.agents AS a
               SET configuration_id = $3, execution_mode = COALESCE($4::text, a.execution_mode),
                   harness_auth = CASE WHEN $5::boolean THEN $6::jsonb ELSE a.harness_auth END,
                   backend_id = CASE WHEN $7::boolean THEN $8::text ELSE a.backend_id END,
                   plugins = CASE WHEN $9::boolean THEN $10::jsonb ELSE a.plugins END,
                   plugin_approvers = CASE WHEN $11::boolean THEN $12::jsonb ELSE a.plugin_approvers END,
                   repository_access = CASE WHEN $13::boolean THEN $14::jsonb ELSE a.repository_access END,
                   credential_sources = CASE WHEN $15::boolean THEN $16::jsonb ELSE a.credential_sources END,
                   gateway_managed_mode = COALESCE($17::boolean, a.gateway_managed_mode),
                   plugin_driver = CASE WHEN $18::boolean THEN $19::jsonb ELSE a.plugin_driver END,
                   network_proxy_url = CASE WHEN $20::boolean THEN $21::text ELSE a.network_proxy_url END,
                   network_proxy_credential_source_id = CASE WHEN $20::boolean THEN $22::text ELSE a.network_proxy_credential_source_id END
               FROM occ.namespaces AS n
               WHERE a.namespace_id = $1 AND a.id = $2
                 AND n.id = a.namespace_id AND n.deleted_at IS NULL
                 RETURNING a.id, a.namespace_id, a.name, a.configuration_id, a.execution_mode,
                          a.backend_id, a.plugins, a.plugin_driver, a.plugin_approvers, a.repository_access, a.service_principal_id, a.harness_auth, a.credential_sources,
                          a.active_revision_id, a.desired_runtime_state, a.status, a.created_at, a.sandbox_policy_editing, a.gateway_managed_mode, a.network_proxy_url, a.network_proxy_credential_source_id`,
            [
              namespaceId,
              agentId,
              configurationId,
              executionMode ?? null,
              harnessAuth !== undefined,
              harnessAuth == null ? null : JSON.stringify(harnessAuth),
              backendId !== undefined,
              backendId ?? null,
              plugins !== undefined,
              nextPlugins === undefined ? null : JSON.stringify(nextPlugins),
              pluginApprovers !== undefined,
              nextPluginApprovers === undefined ? null : JSON.stringify(nextPluginApprovers),
              repositoryAccess !== undefined,
              repositoryAccess == null
                ? null
                : JSON.stringify(normalizedRepositoryAccess(repositoryAccess)),
              nextCredentialSources !== undefined,
              nextCredentialSources === undefined || nextCredentialSources.length === 0
                ? null
                : JSON.stringify(nextCredentialSources),
              gatewayManagedMode ?? null,
              pluginDriver !== undefined,
              pluginDriver == null ? null : JSON.stringify(pluginDriver),
              networkProxy !== undefined,
              networkProxy?.url ?? null,
              networkProxy?.credentialSourceId ?? null,
            ],
          ),
        )[0];
        return updated === undefined ? undefined : agentFromRow(updated);
      },
      compareAndSetActiveRevision: async (
        namespaceId,
        agentId,
        expectedRevisionId,
        candidateRevisionId,
      ) => {
        const updated = decodeQueryRows(
          await client.query(
            `UPDATE occ.agents AS a SET active_revision_id = $4
               FROM occ.namespaces AS n
               WHERE a.namespace_id = $1 AND a.id = $2
                AND a.active_revision_id IS NOT DISTINCT FROM $3::text
                  AND n.id = a.namespace_id AND n.deleted_at IS NULL
                  RETURNING a.id, a.namespace_id, a.name, a.configuration_id, a.execution_mode,
                          a.backend_id, a.plugins, a.plugin_driver, a.plugin_approvers, a.repository_access, a.service_principal_id, a.harness_auth, a.credential_sources,
                          a.active_revision_id, a.desired_runtime_state, a.status, a.created_at, a.sandbox_policy_editing, a.gateway_managed_mode, a.network_proxy_url, a.network_proxy_credential_source_id`,
            [namespaceId, agentId, expectedRevisionId ?? null, candidateRevisionId],
          ),
        )[0];
        return updated === undefined ? undefined : agentFromRow(updated);
      },
      compareAndClearActiveRevision: async (namespaceId, agentId, expectedRevisionId) => {
        const updated = decodeQueryRows(
          await client.query(
            `UPDATE occ.agents AS a SET active_revision_id = NULL
               FROM occ.namespaces AS n
               WHERE a.namespace_id = $1 AND a.id = $2 AND a.active_revision_id = $3
                 AND n.id = a.namespace_id AND n.deleted_at IS NULL
                RETURNING a.id, a.namespace_id, a.name, a.configuration_id, a.execution_mode,
                         a.backend_id, a.plugins, a.plugin_driver, a.plugin_approvers, a.repository_access, a.service_principal_id, a.harness_auth, a.credential_sources,
                         a.active_revision_id, a.desired_runtime_state, a.status, a.created_at, a.sandbox_policy_editing, a.gateway_managed_mode, a.network_proxy_url, a.network_proxy_credential_source_id`,
            [namespaceId, agentId, expectedRevisionId],
          ),
        )[0];
        return updated === undefined ? undefined : agentFromRow(updated);
      },
      transitionAgentDesiredRuntimeState: async (namespaceId, agentId, expected, next) => {
        const expectedStates = Array.isArray(expected) ? expected : [expected];
        const updated = decodeQueryRows(
          await client.query(
            `UPDATE occ.agents AS a SET desired_runtime_state = $4
               FROM occ.namespaces AS n
               WHERE a.namespace_id = $1 AND a.id = $2
                 AND a.desired_runtime_state = ANY($3::text[])
                 AND n.id = a.namespace_id AND n.deleted_at IS NULL
                RETURNING a.id, a.namespace_id, a.name, a.configuration_id, a.execution_mode,
                         a.backend_id, a.plugins, a.plugin_driver, a.plugin_approvers, a.repository_access, a.service_principal_id, a.harness_auth, a.credential_sources,
                         a.active_revision_id, a.desired_runtime_state, a.status, a.created_at, a.sandbox_policy_editing, a.gateway_managed_mode, a.network_proxy_url, a.network_proxy_credential_source_id`,
            [namespaceId, agentId, expectedStates, next],
          ),
        )[0];
        return updated === undefined ? undefined : agentFromRow(updated);
      },
      transitionAgentStatus: async (namespaceId, agentId, expected, next) => {
        const expectedStatuses = Array.isArray(expected) ? expected : [expected];
        // Only a row currently holding one of the expected statuses matches, as
        // in transitionNamespaceStatus. Callers that treat an already-deleting
        // Agent as success check its status before transitioning.
        const updated = decodeQueryRows(
          await client.query(
            `UPDATE occ.agents AS a SET status = $4
               FROM occ.namespaces AS n
               WHERE a.namespace_id = $1 AND a.id = $2
                 AND a.status = ANY($3::text[])
                 AND n.id = a.namespace_id AND n.deleted_at IS NULL
               RETURNING a.id, a.namespace_id, a.name, a.configuration_id, a.execution_mode,
                         a.backend_id, a.plugins, a.plugin_driver, a.plugin_approvers, a.repository_access, a.service_principal_id, a.harness_auth, a.credential_sources,
                         a.active_revision_id, a.desired_runtime_state, a.status, a.created_at, a.sandbox_policy_editing, a.gateway_managed_mode, a.network_proxy_url, a.network_proxy_credential_source_id`,
            [namespaceId, agentId, expectedStatuses, next],
          ),
        )[0];
        return updated === undefined ? undefined : agentFromRow(updated);
      },
    };

    const findRevisionRow = async (
      namespaceId: string,
      agentId: string,
      revisionId: string,
    ): Promise<PostgresRow | undefined> => {
      const found = decodeQueryRows(
        await client.query(
          `SELECT r.id, r.namespace_id, r.agent_id, r.revision_number, r.backend_id,
                      r.admitted_spec, r.gateway_managed_mode, r.network_proxy_url, r.network_proxy_credential_source_id, r.network_proxy_admission,
                      r.network_proxy_token_service_instance_id,
                      r.admitted_at, a.service_principal_id
               FROM occ.agent_revisions AS r
               JOIN occ.agents AS a ON a.namespace_id = r.namespace_id AND a.id = r.agent_id
               JOIN occ.namespaces AS n ON n.id = r.namespace_id AND n.deleted_at IS NULL
               WHERE r.namespace_id = $1 AND r.agent_id = $2 AND r.id = $3`,
          [namespaceId, agentId, revisionId],
        ),
      )[0];
      return found;
    };

    const listRevisionRows = async (
      namespaceId: string,
      agentId: string,
    ): Promise<PostgresRow[]> => {
      const found = decodeQueryRows(
        await client.query(
          `SELECT r.id, r.namespace_id, r.agent_id, r.revision_number, r.backend_id,
                      r.admitted_spec, r.gateway_managed_mode, r.network_proxy_url, r.network_proxy_credential_source_id, r.network_proxy_admission,
                      r.network_proxy_token_service_instance_id,
                      r.admitted_at, a.service_principal_id
               FROM occ.agent_revisions AS r
               JOIN occ.agents AS a ON a.namespace_id = r.namespace_id AND a.id = r.agent_id
               JOIN occ.namespaces AS n ON n.id = r.namespace_id AND n.deleted_at IS NULL
               WHERE r.namespace_id = $1 AND r.agent_id = $2 ORDER BY r.revision_number`,
          [namespaceId, agentId],
        ),
      );
      return found;
    };

    const revisions: AgentRevisionRepository = {
      findFirstDeploymentReceipt: async (namespaceId, agentId, digest) => {
        const row = decodeQueryRows(
          await client.query(
            `SELECT r.id, r.namespace_id, r.agent_id, r.admitted_at,
                  r.admitted_spec->>'configuration_id' AS configuration_id,
                  r.admitted_spec->>'configuration_generation' AS configuration_generation
           FROM occ.agent_revisions r
           JOIN occ.namespaces n ON n.id = r.namespace_id AND n.deleted_at IS NULL
           WHERE r.namespace_id = $1 AND r.agent_id = $2 AND r.revision_number = 1
             AND r.first_deployment_digest = $3`,
            [namespaceId, agentId, digest],
          ),
        )[0];
        return row === undefined
          ? undefined
          : Object.freeze({
              revisionId: text(row, "id"),
              namespaceId,
              agentId,
              configurationId: text(row, "configuration_id"),
              configurationGeneration: Number(row.configuration_generation),
              createdAt: timestamp(row, "admitted_at"),
            });
      },
      findRevision: async (namespaceId, agentId, revisionId) => {
        const row = await findRevisionRow(namespaceId, agentId, revisionId);
        return row === undefined ? undefined : revisionFromRow(row);
      },
      findRevisionForBrowsing: async (namespaceId, agentId, revisionId) => {
        const row = await findRevisionRow(namespaceId, agentId, revisionId);
        return row === undefined ? undefined : revisionForBrowsingFromRow(row);
      },
      listRevisions: async (namespaceId, agentId) =>
        Object.freeze(
          (await listRevisionRows(namespaceId, agentId)).map((row) => revisionFromRow(row)),
        ),
      listRevisionsForBrowsing: async (namespaceId, agentId) =>
        Object.freeze(
          (await listRevisionRows(namespaceId, agentId)).map(revisionForBrowsingFromRow),
        ),
      hasConflictingCredentialProxyRevision: async (selection, source) => {
        const sourceBinding =
          source === undefined
            ? null
            : JSON.stringify({
                bindings: [
                  {
                    sourceRef: {
                      kind: source.kind,
                      id: source.id,
                      namespaceId: source.namespaceId,
                    },
                  },
                ],
              });
        const found = await client.query(
          `SELECT EXISTS (
             SELECT 1
             FROM occ.agent_revisions AS r
             WHERE r.admitted_spec ? 'credential_deployment'
               AND ($1::text IS NULL OR
                 (r.admitted_spec #>> '{credential_deployment,driver,id}',
                  r.admitted_spec #>> '{credential_deployment,driver,implementation}')
                   IS DISTINCT FROM ($1::text, $2::text))
               AND ($3::text IS NULL OR (r.namespace_id = $3 AND
                 (r.admitted_spec->'credential_deployment') @> $4::jsonb))
           ) AS present`,
          [
            selection?.id ?? null,
            selection?.implementation ?? null,
            source?.namespaceId ?? null,
            sourceBinding,
          ],
        );
        return decodeQueryRows(found)[0]?.present === true;
      },
      listRevisionMetadata: async (namespaceId, agentId) =>
        Object.freeze(
          decodeQueryRows(
            await client.query(
              `SELECT r.id, r.namespace_id, r.agent_id, r.revision_number, r.backend_id,
                        r.admitted_at
                 FROM occ.agent_revisions AS r
                 JOIN occ.agents AS a ON a.namespace_id = r.namespace_id AND a.id = r.agent_id
                 JOIN occ.namespaces AS n ON n.id = r.namespace_id AND n.deleted_at IS NULL
                 WHERE r.namespace_id = $1 AND r.agent_id = $2 ORDER BY r.revision_number`,
              [namespaceId, agentId],
            ),
          ).map(revisionMetadataFromRow),
        ),
      pageRevisionSummaries: async (namespaceId, agentId, { before, limit }) => {
        // The inner query picks the page, plus one row that tells whether older revisions
        // remain; only those rows open their snapshot, once each, for the few top-level fields
        // a summary carries. The admitted_spec CHECK constraint guarantees their shape.
        const found = decodeQueryRows(
          await client.query(
            `SELECT p.id, p.namespace_id, p.agent_id, p.revision_number, p.backend_id,
                      p.admitted_at, p.network_proxy_url, p.network_proxy_credential_source_id, s.configuration_id, s.configuration_generation, s.harness
               FROM (
                 SELECT r.id, r.namespace_id, r.agent_id, r.revision_number, r.backend_id,
                        r.admitted_at, r.admitted_spec, r.network_proxy_url, r.network_proxy_credential_source_id
                 FROM occ.agent_revisions AS r
                 JOIN occ.agents AS a ON a.namespace_id = r.namespace_id AND a.id = r.agent_id
                 JOIN occ.namespaces AS n ON n.id = r.namespace_id AND n.deleted_at IS NULL
                 WHERE r.namespace_id = $1 AND r.agent_id = $2
                   AND ($3::bigint IS NULL OR r.revision_number < $3::bigint)
                 ORDER BY r.revision_number DESC
                 LIMIT $4
               ) AS p
               CROSS JOIN LATERAL jsonb_to_record(p.admitted_spec)
                 AS s(configuration_id text, configuration_generation bigint, harness jsonb)
               ORDER BY p.revision_number DESC`,
            [namespaceId, agentId, before ?? null, limit + 1],
          ),
        ).map(revisionSummaryFromRow);
        const page = found.slice(0, limit);
        return Object.freeze({
          revisions: Object.freeze(page),
          ...(found.length > limit ? { nextBefore: page.at(-1)!.revision } : {}),
        });
      },
      createRevision: async (input, firstDeploymentDigest, selectedPluginBindings) => {
        const revision = immutableCopy(input);
        await this.requireInitialized(context);
        try {
          assertExecutionAdmission(revision);
        } catch {
          throw new ScopeViolationError(
            "The AgentRevision execution admission is missing or inconsistent.",
          );
        }
        const repositoryPolicy = revision.sandboxPolicy?.repositoryNetworkPolicy;
        if (
          Object.hasOwn(revision, "serviceAccount") ||
          !validHarnessAuthSnapshot(revision.harnessAuth, revision.namespaceId) ||
          !validCredentialSourceSnapshots(revision.credentialSources)
        ) {
          throw new ScopeViolationError(
            "The AgentRevision harness authentication is invalid or legacy.",
          );
        }
        if (
          revision.credentialSources?.length ||
          revision.harnessAuth?.method === "credential_source"
        ) {
          // OCC admission takes Namespace, Agent, then source locks. Take the ownership
          // locks before sources too, rather than waiting for the Agent FK at INSERT.
          await client.query(
            "SELECT id FROM occ.namespaces WHERE id = $1 AND deleted_at IS NULL FOR SHARE",
            [revision.namespaceId],
          );
          await client.query(
            "SELECT id FROM occ.agents WHERE namespace_id = $1 AND id = $2 FOR KEY SHARE",
            [revision.namespaceId, revision.agentId],
          );
        }
        const modelTemplate = await assertRevisionAuthAvailable(
          { secrets, serviceAccounts, credentialSources },
          revision,
          async (ids) =>
            decodeQueryRows(
              await client.query(
                `SELECT cs.id, cs.namespace_id, cs.type, cs.state, cs.owner_capability,
                        cs.driver_id, cs.token_service_instance_id, cs.connection_template_id
                   FROM occ.credential_sources AS cs
                   JOIN occ.namespaces AS n ON n.id = cs.namespace_id AND n.deleted_at IS NULL
                   WHERE cs.namespace_id = $1 AND cs.id = ANY($2::text[])
                   ORDER BY cs.id COLLATE "C" FOR SHARE OF cs`,
                [revision.namespaceId, ids],
              ),
            ).map((row) => ({
              id: text(row, "id"),
              namespaceId: text(row, "namespace_id"),
              type: text(row, "type"),
              state: text(row, "state") as CredentialSource["state"],
              ownerCapability: text(row, "owner_capability") as CredentialSource["ownerCapability"],
              ...(row.connection_template_id == null
                ? {}
                : { connectionTemplateId: text(row, "connection_template_id") }),
              ...(row.driver_id == null ? {} : { driverId: text(row, "driver_id") }),
              ...(row.token_service_instance_id == null
                ? {}
                : { tokenServiceInstanceId: text(row, "token_service_instance_id") }),
            })),
        );
        if (modelTemplate) {
          // Hold the selected version through COMMIT. Never wait here: a Template editor
          // can hold this row while waiting for our session, or DELETE for our Source.
          const pinned = await client.query(
            `SELECT id FROM occ.connection_templates
             WHERE id = $1 AND current_version = $2 FOR SHARE SKIP LOCKED`,
            [modelTemplate.id, modelTemplate.version],
          );
          if (pinned.rowCount !== 1) {
            throw new ResourceStateConflictError(
              "The model Connection Template changed or is being edited. Review the current Template before deploying.",
            );
          }
        }
        // Hold the direct and Plugin Template versions the same way, in ID order, without waiting.
        const frozenTemplates = new Map<string, number>();
        for (const { connectionTemplate } of revision.credentialSources ?? []) {
          if (connectionTemplate === undefined) {
            continue;
          }
          const { id, version } = connectionTemplate;
          if ((frozenTemplates.get(id) ?? version) !== version) {
            throw new ResourceStateConflictError(
              "A Connection Template changed during deployment. Review the Agent before deploying.",
            );
          }
          frozenTemplates.set(id, version);
        }
        if (frozenTemplates.size > 0) {
          const ids = [...frozenTemplates.keys()].sort();
          const pinned = await client.query(
            `SELECT t.id FROM occ.connection_templates AS t
               JOIN unnest($1::text[], $2::int[]) AS frozen(id, version)
                 ON frozen.id = t.id AND frozen.version = t.current_version
              ORDER BY t.id COLLATE "C" FOR SHARE OF t SKIP LOCKED`,
            [ids, ids.map((id) => frozenTemplates.get(id))],
          );
          if (pinned.rowCount !== ids.length) {
            throw new ResourceStateConflictError(
              "A Connection Template changed or is being edited. Retry, or review the Agent before deploying.",
            );
          }
        }
        const owner = await agents.findAgent(revision.namespaceId, revision.agentId);
        if (
          owner === undefined ||
          owner.servicePrincipalId !== revision.servicePrincipalId ||
          owner.backendId !== revision.backendId ||
          revision.gatewayManagedMode !== owner.gatewayManagedMode ||
          !isDeepStrictEqual(revision.networkProxy, owner.networkProxy) ||
          !harnessAuthMatches(owner.harnessAuth, revision.harnessAuth) ||
          !credentialSourcesMatch(owner, revision, selectedPluginBindings)
        ) {
          throw new ScopeViolationError("The AgentRevision belongs to an unavailable Agent.");
        }
        const secretBindings =
          revision.secretBindings === undefined
            ? undefined
            : secretBindingsFromState(revision.secretBindings, revision.namespaceId);
        await validateSecretBindingsAvailable(
          revision.namespaceId,
          secretBindings,
          revision.gatewayTokenServiceInstanceId,
        );
        if (!validPluginRevisionState(revision.plugins)) {
          throw new ScopeViolationError("The AgentRevision plugin state is invalid.");
        }
        if (!validPluginApprovers(revision.pluginApprovers)) {
          throw new ScopeViolationError("The AgentRevision plugin approvers are invalid.");
        }
        // The database clock stamps admission, as it stamps controller work, so a stop or
        // deletion orders this revision against its own creation without controller clock
        // skew (finding 1195). The caller's createdAt is replaced, not stored.
        const compute = asRecord(revision.compute);
        const { networkProxyAdmission, ...storedCompute } = compute ?? {};
        const admitted = await client.query(
          `INSERT INTO occ.agent_revisions
           (id, namespace_id, agent_id, revision_number, backend_id, admitted_spec, gateway_managed_mode, admitted_at, first_deployment_digest,
            network_proxy_url, network_proxy_credential_source_id, network_proxy_admission, network_proxy_token_service_instance_id)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, clock_timestamp(), $8, $9, $10, $11, $12)
           RETURNING admitted_at`,
          [
            revision.id,
            revision.namespaceId,
            revision.agentId,
            revision.revision,
            revision.backendId,
            JSON.stringify({
              configuration_id: revision.configurationId,
              configuration_kind: revision.configurationKind,
              configuration_generation: revision.configurationGeneration,
              draft_spec: revision.configuration,
              harness: revision.harness,
              compute: compute === undefined ? revision.compute : storedCompute,
              ...(revision.sandboxPolicy === undefined
                ? {}
                : { sandbox_policy: revision.sandboxPolicy }),
              ...(revision.sandboxDriverId === undefined
                ? {}
                : { sandbox_driver_id: revision.sandboxDriverId }),
              ...(secretBindings === undefined ? {} : { secret_bindings: secretBindings }),
              ...(revision.gatewayTokenServiceInstanceId === undefined
                ? {}
                : { gateway_token_service_instance_id: revision.gatewayTokenServiceInstanceId }),
              ...(revision.plugins === undefined ? {} : { plugins: revision.plugins }),
              ...(revision.pluginApprovers === undefined
                ? {}
                : { plugin_approvers: revision.pluginApprovers }),
              ...(revision.repositoryCredentials === undefined
                ? {}
                : { repository_credentials: revision.repositoryCredentials }),
              harness_auth:
                revision.executionAdmission.mode === "protected"
                  ? {
                      ...revision.harnessAuth,
                      protectedExecutionVersion: revision.executionAdmission.version,
                    }
                  : revision.harnessAuth,
              execution_admission:
                repositoryPolicy === undefined
                  ? revision.executionAdmission
                  : {
                      ...revision.executionAdmission,
                      repositoryNetworkPolicyVersion: 1,
                    },
              ...(revision.egressPlan === undefined ? {} : { egress_plan: revision.egressPlan }),
              ...(revision.credentialDeployment === undefined
                ? {}
                : { credential_deployment: revision.credentialDeployment }),
              ...(revision.credentialSources === undefined
                ? {}
                : { credential_sources: revision.credentialSources }),
            }),
            revision.gatewayManagedMode,
            firstDeploymentDigest ?? null,
            revision.networkProxy?.url ?? null,
            revision.networkProxy?.credentialSourceId ?? null,
            networkProxyAdmission ?? null,
            revision.networkProxyTokenServiceInstanceId ?? null,
          ],
        );
        const [stamped] = decodeQueryRows(admitted);
        if (stamped === undefined) {
          throw new DependencyUnavailableError("The AgentRevision admission was not recorded.");
        }
        const { secretBindings: _providedSecretBindings, ...withoutSecretBindings } = revision;
        return immutableCopy({
          ...withoutSecretBindings,
          ...(secretBindings === undefined ? {} : { secretBindings }),
          createdAt: timestamp(stamped, "admitted_at"),
        });
      },
    };

    const roleFromRow = (row: PostgresRow): Readonly<Role> => {
      const namespaceId = optionalText(row, "namespace_id");
      const name = optionalText(row, "name");
      return immutableCopy({
        id: text(row, "id"),
        ...(namespaceId === undefined ? {} : { namespaceId }),
        ...(name === undefined ? {} : { name }),
        permissions: permissions(row.permissions),
      });
    };

    const servicePrincipalFromRow = (row: PostgresRow): Readonly<ServicePrincipal> =>
      Object.freeze({
        kind: "service_principal",
        id: text(row, "id"),
        namespaceId: text(row, "namespace_id"),
      });

    const accessBindingFromRow = (row: PostgresRow): Readonly<AccessBinding> => {
      const namespaceId = optionalText(row, "namespace_id");
      const resourceKind = optionalText(row, "resource_kind");
      const resourceId = optionalText(row, "resource_id");
      const identitySubjectId = optionalText(row, "identity_subject_id");
      const groupSubjectId = optionalText(row, "group_subject_id");
      return immutableCopy({
        id: text(row, "id"),
        ...(namespaceId === undefined ? {} : { namespaceId }),
        subjectKind: identitySubjectId === undefined ? "group" : "identity",
        subjectId: identitySubjectId ?? groupSubjectId!,
        roleId: text(row, "role_id"),
        ...(resourceKind === undefined
          ? {}
          : { resourceKind: resourceKind as NonNullable<AccessBinding["resourceKind"]> }),
        ...(resourceId === undefined ? {} : { resourceId }),
      });
    };

    const lockTarget = async (
      namespaceId: string,
      resourceKind: NonNullable<AccessBinding["resourceKind"]>,
      resourceId: string,
    ): Promise<boolean> => {
      const queryByKind: Record<string, string> = {
        namespace: "SELECT 1 FROM occ.namespaces WHERE id = $1 AND id = $2 FOR KEY SHARE",
        // Status can change without changing a key. SHARE also fences the
        // active -> deleting transition until the policy transaction settles.
        agent:
          "SELECT 1 FROM occ.agents WHERE namespace_id = $1 AND id = $2 AND status = 'active' FOR SHARE",
        // A revision of a deleting Agent is removed with it, so it admits no new binding.
        agent_revision: `SELECT 1 FROM occ.agent_revisions AS r
           JOIN occ.agents AS a ON a.namespace_id = r.namespace_id AND a.id = r.agent_id
           WHERE r.namespace_id = $1 AND r.id = $2 AND a.status = 'active'
           FOR SHARE OF a`,
        configuration:
          "SELECT 1 FROM occ.configurations WHERE namespace_id = $1 AND id = $2 FOR KEY SHARE",
        preset: "SELECT 1 FROM occ.presets WHERE namespace_id = $1 AND id = $2 FOR KEY SHARE",
        secret: "SELECT 1 FROM occ.secrets WHERE namespace_id = $1 AND id = $2 FOR KEY SHARE",
        credential_source:
          "SELECT 1 FROM occ.credential_sources WHERE namespace_id = $1 AND id = $2 FOR KEY SHARE",
        sandbox_policy: `SELECT 1 FROM occ.sandbox_policies AS p JOIN occ.agents AS a ON a.namespace_id = p.namespace_id AND a.id = p.agent_id WHERE p.namespace_id = $1 AND p.id = $2 AND a.status = 'active' FOR SHARE OF a`,
        service_account:
          "SELECT 1 FROM occ.service_accounts WHERE namespace_id = $1 AND id = $2 FOR KEY SHARE",
      };
      const query = queryByKind[resourceKind];
      if (query === undefined) {
        return false;
      }
      const found = await client.query(query, [namespaceId, resourceId]);
      return found.rowCount === 1;
    };

    const iamPolicy: IAMPolicyRepository = {
      listRoles: async (namespaceId) =>
        Object.freeze(
          decodeQueryRows(
            await client.query(
              "SELECT id, namespace_id, name, permissions FROM occ.iam_roles WHERE namespace_id = $1 ORDER BY id",
              [namespaceId],
            ),
          ).map(roleFromRow),
        ),
      getRole: async (namespaceId, roleId) => {
        const found = decodeQueryRows(
          await client.query(
            "SELECT id, namespace_id, name, permissions FROM occ.iam_roles WHERE namespace_id = $1 AND id = $2",
            [namespaceId, roleId],
          ),
        )[0];
        return found === undefined ? undefined : roleFromRow(found);
      },
      createRole: async (role) => {
        await this.requireInitialized(context);
        const namespace = await namespaces.lockNamespace(role.namespaceId ?? "");
        if (
          namespace === undefined ||
          (namespace.status !== "provisioning" && namespace.status !== "ready") ||
          role.namespaceId !== namespace.id ||
          role.permissions.length === 0
        ) {
          throw new ScopeViolationError("The IAM Role must belong to an available Namespace.");
        }
        if (namespaceRoleGrantsLifecycleAccess(role)) {
          throw new ScopeViolationError(
            "Namespace IAM Roles can read the Namespace or publish plugins in it.",
          );
        }
        await client.query(
          "INSERT INTO occ.iam_roles (id, namespace_id, name, permissions) VALUES ($1, $2, $3, $4::jsonb)",
          [role.id, namespace.id, role.name ?? null, JSON.stringify(role.permissions)],
        );
        return immutableCopy(role);
      },
      deleteRole: async (namespaceId, roleId) => {
        const existing = await iamPolicy.getRole(namespaceId, roleId);
        if (existing === undefined) {
          return false;
        }
        const references = await client.query(
          "SELECT 1 FROM occ.iam_access_bindings WHERE namespace_id = $1 AND role_id = $2 LIMIT 1",
          [namespaceId, roleId],
        );
        if (references.rowCount !== 0) {
          throw new IAMRoleInUseError();
        }
        const deleted = await client.query(
          "DELETE FROM occ.iam_roles WHERE namespace_id = $1 AND id = $2",
          [namespaceId, roleId],
        );
        return deleted.rowCount === 1;
      },
      listAccessBindings: async (namespaceId) =>
        Object.freeze(
          decodeQueryRows(
            await client.query(
              `SELECT id, namespace_id, identity_subject_id, group_subject_id, role_id,
                        resource_kind, resource_id
                 FROM occ.iam_access_bindings
                 WHERE namespace_id = $1 ORDER BY id`,
              [namespaceId],
            ),
          ).map(accessBindingFromRow),
        ),
      // Not Namespace-scoped: the Agent deletion finalizer's DELETE is not either, and an
      // Installation Restriction (no Namespace) may name a Namespace resource.
      listRestrictionsTargeting: async (resourceKind, resourceIds) =>
        Object.freeze(
          resourceIds.length === 0
            ? []
            : decodeQueryRows(
                await client.query(
                  `SELECT id, namespace_id, action, resource_kind, resource_id, effect
                     FROM occ.iam_restrictions
                     WHERE resource_kind = $1 AND resource_id = ANY($2::text[]) ORDER BY id`,
                  [resourceKind, [...resourceIds]],
                ),
              ).map(restrictionFromRow),
        ),
      getAccessBinding: async (namespaceId, bindingId) => {
        const found = decodeQueryRows(
          await client.query(
            `SELECT id, namespace_id, identity_subject_id, group_subject_id, role_id,
                      resource_kind, resource_id
               FROM occ.iam_access_bindings
               WHERE namespace_id = $1 AND id = $2`,
            [namespaceId, bindingId],
          ),
        )[0];
        return found === undefined ? undefined : accessBindingFromRow(found);
      },
      createAccessBinding: async (binding) => {
        await this.requireInitialized(context);
        const namespace = await namespaces.lockNamespace(binding.namespaceId ?? "");
        if (
          namespace === undefined ||
          (namespace.status !== "provisioning" && namespace.status !== "ready") ||
          binding.namespaceId !== namespace.id ||
          binding.subjectKind !== "identity" ||
          binding.resourceKind === undefined ||
          binding.resourceId === undefined
        ) {
          throw new ScopeViolationError(
            "The IAM AccessBinding must belong to an available Namespace.",
          );
        }
        assertBindingSubjectNotEmail(binding.subjectId);
        // Same subject rule as the in-memory adapter: a human without a Namespace, a
        // non-Agent ServicePrincipal of the exact Namespace, or the ServicePrincipal of a
        // live Agent there. The Agent owner key is deferred, so it cannot vouch mid-unit.
        // Deleting the Agent removes bindings for its ServicePrincipal, so SHARE fences
        // the active -> deleting transition until this policy transaction settles (the
        // Namespace lock above already serializes with deletion; this keeps the fence
        // local to the Agent row, as lockTarget does for Agent targets).
        await client.query(
          `SELECT 1 FROM occ.agents
           WHERE namespace_id = $1 AND service_principal_id = $2 FOR SHARE`,
          [namespace.id, binding.subjectId],
        );
        const identity = await client.query(
          `SELECT 1 FROM occ.iam_identities AS i
           WHERE i.id = $2 AND (
             (i.kind = 'principal' AND i.namespace_id IS NULL) OR
             (i.kind = 'service_principal' AND i.namespace_id = $1 AND (
               i.agent_id IS NULL OR EXISTS (
                 SELECT 1 FROM occ.agents AS a
                 WHERE a.namespace_id = $1 AND a.id = i.agent_id
                   AND a.service_principal_id = i.id AND a.status = 'active'
               )
             ))
           )`,
          [namespace.id, binding.subjectId],
        );
        if (identity.rowCount !== 1) {
          throw new IAMPolicyValidationError(
            "/subjectId",
            "The IAM AccessBinding subject must be a human Principal, a non-Agent ServicePrincipal of this Namespace, or the ServicePrincipal of a live Agent here.",
          );
        }
        const role = await iamPolicy.getRole(namespace.id, binding.roleId);
        if (role === undefined) {
          throw new IAMPolicyValidationError(
            "/roleId",
            "The IAM AccessBinding Role does not exist in this Namespace.",
          );
        }
        if (binding.resourceKind === "namespace" && namespaceRoleGrantsLifecycleAccess(role)) {
          throw new IAMPolicyValidationError(
            "/roleId",
            "Namespace IAM Roles can read the Namespace or publish plugins in it.",
          );
        }
        if (!(await lockTarget(namespace.id, binding.resourceKind, binding.resourceId))) {
          const deleted =
            binding.resourceKind === "agent" &&
            (
              await client.query("SELECT occ.hold_deleted_agent($1,$2) AS held", [
                namespace.id,
                binding.resourceId,
              ])
            ).rows.some((row) => (row as { held?: boolean }).held === true);
          if (!deleted) {
            throw new IAMPolicyValidationError(
              "/resourceId",
              "The IAM AccessBinding target does not exist in this Namespace or is being deleted.",
            );
          }
          if (
            role.permissions.some(
              (permission) =>
                permission.resourceKind !== "agent" ||
                !["read_audit", "read_audit_content", "delete_audit"].includes(permission.action),
            )
          ) {
            throw new IAMPolicyValidationError(
              "/roleId",
              "A deleted Agent binding can grant only audit permissions.",
            );
          }
        }
        await client.query(
          `INSERT INTO occ.iam_access_bindings
           (id, namespace_id, identity_subject_id, group_subject_id, role_id,
            resource_kind, resource_id)
           VALUES ($1, $2, $3, NULL, $4, $5, $6)`,
          [
            binding.id,
            namespace.id,
            binding.subjectId,
            binding.roleId,
            binding.resourceKind,
            binding.resourceId,
          ],
        );
        return immutableCopy(binding);
      },
      deleteAccessBinding: async (namespaceId, bindingId) => {
        const deleted = await client.query(
          "DELETE FROM occ.iam_access_bindings WHERE namespace_id = $1 AND id = $2",
          [namespaceId, bindingId],
        );
        return deleted.rowCount === 1;
      },
      listConfiguredPolicy: async () => {
        const roles = decodeQueryRows(
          await client.query(
            `SELECT id, namespace_id, name, permissions FROM occ.iam_roles
               WHERE id LIKE $1 ORDER BY id`,
            [prefixPattern(CONFIGURED_IAM_ID_PREFIXES.role)],
          ),
        ).map(roleFromRow);
        const groups = decodeQueryRows(
          await client.query(`SELECT id, name FROM occ.iam_groups WHERE id LIKE $1 ORDER BY id`, [
            prefixPattern(CONFIGURED_IAM_ID_PREFIXES.group),
          ]),
        ).map((row) => Object.freeze({ id: text(row, "id"), name: text(row, "name") }));
        const bindings = decodeQueryRows(
          await client.query(
            `SELECT id, namespace_id, identity_subject_id, group_subject_id, role_id,
                      resource_kind, resource_id
               FROM occ.iam_access_bindings WHERE id LIKE $1 ORDER BY id`,
            [prefixPattern(CONFIGURED_IAM_ID_PREFIXES.binding)],
          ),
        ).map(accessBindingFromRow);
        return Object.freeze({
          roles: Object.freeze(roles),
          groups: Object.freeze(groups),
          bindings: Object.freeze(bindings),
        });
      },
      putConfiguredRole: async (role) => {
        await this.requireInitialized(context);
        if (!isConfiguredRoleId(role.id) || role.namespaceId !== undefined) {
          throw new ScopeViolationError("A configured IAM Role is an Installation Role.");
        }
        const existing = decodeQueryRows(
          await client.query(
            "SELECT id, namespace_id, name, permissions FROM occ.iam_roles WHERE id = $1 FOR UPDATE",
            [role.id],
          ),
        ).map(roleFromRow)[0];
        const permissionsJson = JSON.stringify(role.permissions);
        if (existing === undefined) {
          await client.query(
            "INSERT INTO occ.iam_roles (id, namespace_id, name, permissions) VALUES ($1, NULL, $2, $3::jsonb)",
            [role.id, role.name ?? null, permissionsJson],
          );
          return "created";
        }
        if (
          existing.name === role.name &&
          JSON.stringify(existing.permissions) === permissionsJson
        ) {
          return "unchanged";
        }
        // iam_configured_role_update_only refuses an update of any other Role.
        await client.query(
          "UPDATE occ.iam_roles SET name = $2, permissions = $3::jsonb WHERE id = $1",
          [role.id, role.name ?? null, permissionsJson],
        );
        return "updated";
      },
      deleteConfiguredRole: async (roleId) => {
        if (!isConfiguredRoleId(roleId)) {
          throw new ScopeViolationError("Only a configured IAM Role is deleted this way.");
        }
        const references = await client.query(
          "SELECT id FROM occ.iam_access_bindings WHERE role_id = $1 ORDER BY id LIMIT 3",
          [roleId],
        );
        if (references.rowCount !== 0) {
          throw new ResourceConflictError(
            `The configuration no longer lists IAM Role ${roleId}, but AccessBindings use it: ${decodeQueryRows(
              references,
            )
              .map((row) => text(row, "id"))
              .join(", ")}. Delete those AccessBindings or list the Role again.`,
          );
        }
        await client.query("DELETE FROM occ.iam_roles WHERE id = $1 AND namespace_id IS NULL", [
          roleId,
        ]);
      },
      createConfiguredGroup: async (group) => {
        await this.requireInitialized(context);
        if (
          !group.id.startsWith(CONFIGURED_IAM_ID_PREFIXES.group) ||
          group.namespaceId !== undefined
        ) {
          throw new ScopeViolationError("A configured IAM Group is an Installation Group.");
        }
        await client.query(
          `INSERT INTO occ.iam_groups (id, namespace_id, name) VALUES ($1, NULL, $2)
           ON CONFLICT (id) DO NOTHING`,
          [group.id, group.name ?? group.id],
        );
      },
      deleteConfiguredGroup: async (groupId) => {
        if (!groupId.startsWith(CONFIGURED_IAM_ID_PREFIXES.group)) {
          throw new ScopeViolationError("Only a configured IAM Group is deleted this way.");
        }
        const references = await client.query(
          "SELECT id FROM occ.iam_access_bindings WHERE group_subject_id = $1 ORDER BY id LIMIT 3",
          [groupId],
        );
        if (references.rowCount !== 0) {
          throw new ResourceConflictError(
            `The configuration no longer lists IAM Group ${groupId}, but AccessBindings use it: ${decodeQueryRows(
              references,
            )
              .map((row) => text(row, "id"))
              .join(", ")}. Delete those AccessBindings or list the Group again.`,
          );
        }
        await client.query("DELETE FROM occ.iam_group_memberships WHERE group_id = $1", [groupId]);
        await client.query("DELETE FROM occ.iam_groups WHERE id = $1 AND namespace_id IS NULL", [
          groupId,
        ]);
      },
      createOCCBinding: async (binding) => {
        await this.requireInitialized(context);
        if (!isConfiguredRoleId(binding.roleId)) {
          throw new ScopeViolationError("The AccessBinding must name a configured IAM Role.");
        }
        if (binding.namespaceId !== undefined) {
          const namespace = await namespaces.lockNamespace(binding.namespaceId);
          if (
            namespace === undefined ||
            (namespace.status !== "provisioning" && namespace.status !== "ready")
          ) {
            throw new ScopeViolationError(
              "The AccessBinding must belong to an available Namespace.",
            );
          }
        }
        const inserted = await client.query(
          `INSERT INTO occ.iam_access_bindings
           (id, namespace_id, identity_subject_id, group_subject_id, role_id,
            resource_kind, resource_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (id) DO NOTHING`,
          [
            binding.id,
            binding.namespaceId ?? null,
            binding.subjectKind === "identity" ? binding.subjectId : null,
            binding.subjectKind === "group" ? binding.subjectId : null,
            binding.roleId,
            binding.resourceKind ?? null,
            binding.resourceId ?? null,
          ],
        );
        return inserted.rowCount === 1;
      },
      deleteConfiguredBinding: async (bindingId) => {
        await this.requireInitialized(context);
        const deleted = await client.query(
          "DELETE FROM occ.iam_access_bindings WHERE id = $1 AND id LIKE $2",
          [bindingId, prefixPattern(CONFIGURED_IAM_ID_PREFIXES.binding)],
        );
        return deleted.rowCount === 1;
      },
      listServicePrincipals: async (namespaceId) =>
        Object.freeze(
          decodeQueryRows(
            await client.query(
              `SELECT id, namespace_id FROM occ.iam_identities
                 WHERE kind = 'service_principal' AND namespace_id = $1 AND agent_id IS NULL
                 ORDER BY id`,
              [namespaceId],
            ),
          ).map(servicePrincipalFromRow),
        ),
      getServicePrincipal: async (namespaceId, servicePrincipalId) => {
        const found = decodeQueryRows(
          await client.query(
            `SELECT id, namespace_id FROM occ.iam_identities
               WHERE kind = 'service_principal' AND namespace_id = $1 AND agent_id IS NULL
                 AND id = $2`,
            [namespaceId, servicePrincipalId],
          ),
        )[0];
        return found === undefined ? undefined : servicePrincipalFromRow(found);
      },
      createServicePrincipal: async (servicePrincipal) => {
        await this.requireInitialized(context);
        const namespace = await namespaces.lockNamespace(servicePrincipal.namespaceId ?? "");
        if (
          namespace === undefined ||
          (namespace.status !== "provisioning" && namespace.status !== "ready") ||
          servicePrincipal.namespaceId !== namespace.id ||
          servicePrincipal.agentId !== undefined
        ) {
          throw new ScopeViolationError(
            "The ServicePrincipal must belong to an available Namespace.",
          );
        }
        await client.query(
          `INSERT INTO occ.iam_identities (id, namespace_id, agent_id, kind, issuer, subject)
           VALUES ($1, $2, NULL, 'service_principal', NULL, NULL)`,
          [servicePrincipal.id, namespace.id],
        );
        return servicePrincipalFromRow({ id: servicePrincipal.id, namespace_id: namespace.id });
      },
    };

    return {
      installations,
      namespaces,
      configurations,
      oauthCredentials: postgresOAuthCredentials(client),
      connectionTemplates: postgresConnectionTemplates(client, () =>
        this.requireInitialized(context),
      ),
      credentialClients: postgresCredentialClients(client, () => this.requireInitialized(context)),
      presets,
      pluginReleases,
      authenticationStates: postgresAuthenticationStates(client, () =>
        this.requireInitialized(context),
      ),
      secrets,
      credentialSources,
      serviceAccounts,
      agents,
      sandboxPolicies,
      workspaceSetups,
      revisions,
      iamPolicy,
      repositorySessions: postgresRepositorySessions(client, (observation) =>
        this.observeWorkAudit(observation, context),
      ),
      preparedTokenProof: this.preparedTokenProof(client),
      egressSendReceipts: postgresEgressSendReceipts(
        client,
        this.auditReceiptAuthorizations
          ? async (input, authorization) => {
              try {
                const event = receiptAuthorizationEvent(authorization.association.execution, {
                  policy: "egress_send",
                  senderId: input.sender.id,
                  senderGeneration: input.sender.generation,
                  instanceId: input.instanceId,
                  useId: input.useId,
                  attemptId: input.attemptId,
                });
                if (event) {
                  this.stageAudit(context, event);
                } else {
                  this.recordStagedDrop(context, "AUDIT_EVENT_INVALID");
                }
              } catch {
                this.recordStagedDrop(context, "AUDIT_EVENT_INVALID");
              }
            }
          : undefined,
      ),
      provisioning: {
        findByWorkId: async (workId) => {
          const found = decodeQueryRows(
            await client.query("SELECT * FROM occ.agent_provisioning_work WHERE work_id = $1", [
              workId,
            ]),
          );
          return found[0] === undefined ? undefined : provisioningRecordFromRow(found[0]);
        },
        findWithWork: async (workId) => {
          // One statement, one snapshot: separate reads under READ COMMITTED can pair a
          // job with a queue row from a later commit (a failed queue row, a running job).
          // PostgreSQL judges lease liveness on its own clock, as findWork does; a missing
          // queue row stays null because NULL || jsonb is NULL.
          const found = decodeQueryRows(
            await client.query(
              `SELECT provisioning.*,
                        to_jsonb(work) || jsonb_build_object(
                          'lease_active',
                          work.state = 'claimed' AND work.lease_expires_at > clock_timestamp()
                        ) AS controller_work
                 FROM occ.agent_provisioning_work AS provisioning
                 LEFT JOIN occ.controller_work AS work
                   ON work.idempotency_key = provisioning.work_id
                 WHERE provisioning.work_id = $1`,
              [workId],
            ),
          );
          if (found[0] === undefined) {
            return undefined;
          }
          const work = found[0].controller_work;
          return Object.freeze({
            record: provisioningRecordFromRow(found[0]),
            ...(work === null || work === undefined ? {} : { work: asWork(work) }),
          });
        },
        hasPendingNamespaceProvisioning: async (namespaceId) => {
          // An external write is unresolved until a receipt matches its pending effect
          // exactly, the rule occ.finalize_agent_deletion applies. A settled effect on
          // terminal work is history, not work in flight. Missing or malformed
          // evidence still blocks deletion.
          const found = await client.query(
            `SELECT 1
             FROM occ.agent_provisioning_work AS provisioning
             JOIN occ.controller_work AS work
               ON work.idempotency_key = provisioning.work_id
             WHERE provisioning.namespace_id = $1
               AND (
                 (
                   (
                     provisioning.progress ? 'pendingEffect'
                     OR provisioning.progress ? 'effectReceipt'
                   )
                   AND NOT COALESCE(
                     provisioning.progress->'effectReceipt'->>'kind' =
                       provisioning.progress->'pendingEffect'->>'kind'
                     AND provisioning.progress->'effectReceipt'->>'owner' =
                       provisioning.progress->'pendingEffect'->>'owner'
                     AND provisioning.progress->'effectReceipt'->>'targetId' =
                       provisioning.progress->'pendingEffect'->>'targetId',
                     false
                   )
                 )
                 OR provisioning.status IN ('queued', 'running')
                 OR work.state IN ('queued', 'claimed')
               )
             LIMIT 1`,
            [namespaceId],
          );
          return (found.rowCount ?? 0) > 0;
        },
        findByAgent: async (namespaceId, agentId) => {
          const found = decodeQueryRows(
            await client.query(
              `SELECT * FROM occ.agent_provisioning_work
                 WHERE namespace_id = $1 AND agent_id = $2`,
              [namespaceId, agentId],
            ),
          );
          return found[0] === undefined ? undefined : provisioningRecordFromRow(found[0]);
        },
        findByConfiguration: async (namespaceId, configurationId) => {
          const found = decodeQueryRows(
            await client.query(
              `SELECT * FROM occ.agent_provisioning_work
                 WHERE namespace_id = $1 AND configuration_id = $2`,
              [namespaceId, configurationId],
            ),
          );
          return found[0] === undefined ? undefined : provisioningRecordFromRow(found[0]);
        },
        findByRequest: async (namespaceId, actorId, requestId) => {
          const found = decodeQueryRows(
            await client.query(
              `SELECT * FROM occ.agent_provisioning_work
                 WHERE namespace_id = $1 AND actor_id = $2 AND request_id = $3`,
              [namespaceId, actorId, requestId],
            ),
          );
          return found[0] === undefined ? undefined : provisioningRecordFromRow(found[0]);
        },
        create: async (input: CreateAgentProvisioningRecord, requestId) => {
          const record = validateProvisioningCreate(input);
          await this.requireInitialized(context);
          await queue.enqueue(
            {
              kind: "provisioning",
              idempotencyKey: record.workId,
              namespaceId: record.namespaceId,
              actorId: record.actorId,
            },
            requestId,
          );
          const inserted = decodeQueryRows(
            await client.query(
              `INSERT INTO occ.agent_provisioning_work (
                   work_id, namespace_id, actor_id, request_id, request_fingerprint,
                   status, completed_phase, plan, progress, created_at, updated_at
                 )
                 SELECT work.idempotency_key, work.namespace_id, work.actor_id, $3::text,
                   $4::text, 'queued', 'admitted', $5::jsonb, '{}'::jsonb,
                   clock_timestamp(), clock_timestamp()
                 FROM occ.controller_work AS work
                 WHERE work.idempotency_key = $1
                   AND work.work_kind = 'provisioning'
                   AND work.namespace_id = $2
                   AND work.agent_id IS NULL
                   AND work.actor_id = $6
                   AND work.revision_id IS NULL
                   AND work.namespace_target IS NULL
                   AND work.agent_target IS NULL
                 ON CONFLICT (namespace_id, actor_id, request_id) DO NOTHING
                 RETURNING *`,
              [
                record.workId,
                record.namespaceId,
                record.requestId,
                record.requestFingerprint,
                JSON.stringify(record.plan),
                record.actorId,
              ],
            ),
          );
          if (inserted[0] !== undefined) {
            return Object.freeze({
              record: provisioningRecordFromRow(inserted[0]),
              replayed: false,
            });
          }
          const existing = await this.repositories(context).provisioning.findByRequest(
            record.namespaceId,
            record.actorId,
            record.requestId,
          );
          if (existing === undefined) {
            throw new ResourceConflictError(
              "The Agent provisioning work could not be reserved with its accepted plan.",
            );
          }
          validateProvisioningReplay(existing, record);
          return Object.freeze({ record: existing, replayed: true });
        },
        beginEffect: async (claim, effect) => {
          const current = await this.repositories(context).provisioning.findByWorkId(
            claim.idempotencyKey,
          );
          if (current === undefined) {
            throw new ResourceConflictError("The Agent provisioning record is unavailable.");
          }
          const progress = beginProvisioningEffectProgress(current, effect);
          const updated = decodeQueryRows(
            await client.query(
              `WITH ${PROVISIONING_CLAIM_OWNER_CTE}, updated_provisioning AS (
                   UPDATE occ.agent_provisioning_work AS provisioning
                   SET status = 'running',
                       -- The database clock stamps the effect, so a later attempt on any
                       -- replica can age it against updated_at (finding 911).
                       progress = jsonb_set(
                         $3::jsonb,
                         '{pendingEffect,startedAt}',
                         to_jsonb(to_char(clock_timestamp() AT TIME ZONE 'UTC',
                           'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
                       ),
                       updated_at = clock_timestamp()
                   FROM owner
                   WHERE provisioning.work_id = owner.idempotency_key
                     AND provisioning.status NOT IN ('failed', 'succeeded', 'cancelled')
                     AND NOT (provisioning.progress ? 'pendingEffect')
                     AND NOT (provisioning.progress ? 'effectReceipt')
                   RETURNING provisioning.*
                 )
                 SELECT * FROM updated_provisioning`,
              [claim.idempotencyKey, claim.claimToken, JSON.stringify(progress)],
            ),
          );
          if (updated[0] === undefined) {
            throw new WorkClaimLostError();
          }
          return provisioningRecordFromRow(updated[0]);
        },
        checkpoint: async (claim, checkpoint: AgentProvisioningCheckpoint) => {
          const next = validateProvisioningCheckpoint(checkpoint);
          const current = await this.repositories(context).provisioning.findByWorkId(
            claim.idempotencyKey,
          );
          if (current === undefined) {
            throw new ResourceConflictError("The Agent provisioning record is unavailable.");
          }
          validateProvisioningProgressStep(current, next);
          if (next.status === "failed" || next.status === "cancelled") {
            throw new ScopeViolationError(
              "Agent provisioning terminal failures must use their lifecycle repository methods.",
            );
          }
          if (
            next.status === "succeeded" &&
            (next.completedPhase !== "handoff" || next.revisionId === undefined)
          ) {
            throw new ScopeViolationError(
              "Agent provisioning success requires the exact handoff revision.",
            );
          }
          if (
            current.status === "cancelled" ||
            current.status === "failed" ||
            current.status === "succeeded"
          ) {
            throw new ScopeViolationError(
              "Terminal Agent provisioning work cannot be checkpointed.",
            );
          }
          const updated = decodeQueryRows(
            await client.query(
              `WITH ${PROVISIONING_CLAIM_OWNER_CTE}, updated_provisioning AS (
                   UPDATE occ.agent_provisioning_work AS provisioning
                   SET completed_phase = $3::text,
                       status = COALESCE($4::text, provisioning.status),
                       agent_id = COALESCE($5::text, provisioning.agent_id),
                       configuration_id = COALESCE($6::text, provisioning.configuration_id),
                       revision_id = COALESCE($7::text, provisioning.revision_id),
                       progress = COALESCE($8::jsonb, provisioning.progress),
                       updated_at = clock_timestamp()
                   FROM owner
	                   WHERE provisioning.work_id = owner.idempotency_key
	                     AND provisioning.status NOT IN ('failed', 'succeeded', 'cancelled')
	                     AND provisioning.progress = $9::jsonb
	                   RETURNING provisioning.*
	                 ), completed_work AS (
                   UPDATE occ.controller_work AS work
                   SET state = 'succeeded',
                       claim_token = NULL,
                       lease_expires_at = NULL,
                       completed_at = clock_timestamp(),
                       reason_code = 'PROVISIONING_HANDOFF',
                       result_data = NULL,
                       updated_at = clock_timestamp()
                   WHERE $4::text = 'succeeded'
                     AND $3::text = 'handoff'
                     AND work.idempotency_key = $1
                     AND EXISTS (SELECT 1 FROM updated_provisioning)
                   RETURNING work.*
                 )
                 SELECT provisioning.*, to_jsonb(work) AS completed_work
                 FROM updated_provisioning AS provisioning
                 LEFT JOIN completed_work AS work ON work.idempotency_key = provisioning.work_id`,
              [
                claim.idempotencyKey,
                claim.claimToken,
                next.completedPhase,
                next.status ?? null,
                next.agentId ?? null,
                next.configurationId ?? null,
                next.revisionId ?? null,
                next.progress === undefined ? null : JSON.stringify(next.progress),
                JSON.stringify(current.progress),
              ],
            ),
          );
          if (updated[0] === undefined) {
            throw new WorkClaimLostError();
          }
          const completedWork = updated[0].completed_work;
          if (completedWork !== null && completedWork !== undefined) {
            const work = asWork(completedWork);
            if (work.auditAttemptId !== undefined) {
              this.observeWorkAudit(
                {
                  work,
                  provisioningAgentId: updated[0].agent_id as string,
                  action: CONTROLLER_WORK_AUDIT_ACTIONS.completed,
                  reasonCode: "PROVISIONING_HANDOFF",
                  outcome: "success",
                },
                context,
              );
            }
          }
          return provisioningRecordFromRow(updated[0]);
        },
        recordFailure: async (
          claim,
          checkpoint: AgentProvisioningCheckpoint,
          failure: AgentProvisioningFailure,
        ) => {
          const next = validateProvisioningCheckpoint(checkpoint);
          const failed = validateProvisioningFailure(failure);
          if (next.status === "succeeded" || next.status === "cancelled") {
            throw new ScopeViolationError(
              "Agent provisioning failure cannot record success or cancellation.",
            );
          }
          const current = await this.repositories(context).provisioning.findByWorkId(
            claim.idempotencyKey,
          );
          if (current === undefined) {
            throw new ResourceConflictError("The Agent provisioning record is unavailable.");
          }
          validateProvisioningProgressStep(current, next);
          if (
            current.status === "cancelled" ||
            current.status === "failed" ||
            current.status === "succeeded"
          ) {
            throw new ScopeViolationError("Terminal Agent provisioning work cannot fail again.");
          }
          // A permanent or exhausted failure's queue transition locks the Namespace for
          // cleanup. Take it before the work row: stopping or deleting the provisioned Agent
          // locks the Namespace, then the Agent, then this work row (cancelByAgent).
          await namespaces.lockNamespace(current.namespaceId, { includeDeleted: true });
          const checkpointed = decodeQueryRows(
            await client.query(
              `WITH ${PROVISIONING_CLAIM_OWNER_CTE}, updated_provisioning AS (
	                   UPDATE occ.agent_provisioning_work AS provisioning
	                   SET completed_phase = $3::text,
	                       status = CASE
		                         WHEN $10::text = 'permanent' THEN 'failed'
		                         ELSE 'running'
		                       END,
		                       agent_id = COALESCE($4::text, provisioning.agent_id),
		                       configuration_id = COALESCE($5::text, provisioning.configuration_id),
		                       revision_id = COALESCE($6::text, provisioning.revision_id),
		                       progress = COALESCE($7::jsonb, provisioning.progress) ||
		                         jsonb_build_object(
		                           'error',
		                           jsonb_build_object('code', $8::text, 'message', $9::text)
		                         ),
		                       updated_at = clock_timestamp()
	                   FROM owner
	                   WHERE provisioning.work_id = owner.idempotency_key
	                     AND provisioning.status NOT IN ('failed', 'succeeded', 'cancelled')
	                     AND provisioning.progress = $11::jsonb
	                   RETURNING provisioning.*
	                 )
	                 SELECT * FROM updated_provisioning`,
              [
                claim.idempotencyKey,
                claim.claimToken,
                next.completedPhase,
                next.agentId ?? null,
                next.configurationId ?? null,
                next.revisionId ?? null,
                next.progress === undefined ? null : JSON.stringify(next.progress),
                failed.code,
                failed.message,
                failed.disposition,
                JSON.stringify(current.progress),
              ],
            ),
          );
          if (checkpointed[0] === undefined) {
            throw new WorkClaimLostError();
          }
          if (failed.disposition === "permanent") {
            await queue.fail(claim, { code: failed.code });
            return provisioningRecordFromRow(checkpointed[0]);
          }
          if (failed.disposition === "defer") {
            // The provisioning failure audit the caller appends already records this wait.
            await queue.defer(
              claim,
              { code: failed.code },
              { delayMs: failed.delayMs!, recordEvidence: false },
            );
            return provisioningRecordFromRow(checkpointed[0]);
          }
          await queue.retry(claim, { code: failed.code });
          const work = await queue.findWork(claim.idempotencyKey);
          if (work?.state !== "failed_permanent") {
            return provisioningRecordFromRow(checkpointed[0]);
          }
          const terminal = decodeQueryRows(
            await client.query(
              `SELECT * FROM occ.agent_provisioning_work
                 WHERE work_id = $1 AND status = 'failed'`,
              [claim.idempotencyKey],
            ),
          );
          if (terminal[0] === undefined) {
            throw new ResourceConflictError(
              "The Agent provisioning retry exhaustion was not recorded.",
            );
          }
          return provisioningRecordFromRow(terminal[0]);
        },
        settleEffect: async (workId: string, input: AgentProvisioningEffectSettlement) => {
          const settlement = validateProvisioningEffectSettlement(input);
          const receiptJson = JSON.stringify(settlement);
          const settled = decodeQueryRows(
            await client.query(
              `WITH matched AS MATERIALIZED (
                   SELECT provisioning.*
                   FROM occ.agent_provisioning_work AS provisioning
                   WHERE provisioning.work_id = $1
                     AND provisioning.progress -> 'pendingEffect' ->> 'kind' = $2
                     AND provisioning.progress -> 'pendingEffect' ->> 'owner' = $3
                     AND provisioning.progress -> 'pendingEffect' ->> 'targetId' = $4
	                   FOR UPDATE
	                 ), updated_provisioning AS (
	                   UPDATE occ.agent_provisioning_work AS provisioning
	                   SET progress = provisioning.progress ||
	                         jsonb_build_object('effectReceipt', $5::jsonb),
	                       updated_at = clock_timestamp()
                   FROM matched
                   WHERE provisioning.work_id = matched.work_id
                     AND (
                       NOT (provisioning.progress ? 'effectReceipt')
	                       OR provisioning.progress -> 'effectReceipt' = $5::jsonb
                     )
                   RETURNING provisioning.*
                 )
                 SELECT * FROM updated_provisioning`,
              [workId, settlement.kind, settlement.owner, settlement.targetId, receiptJson],
            ),
          );
          if (settled[0] === undefined) {
            throw new ResourceConflictError(
              "The Agent provisioning effect settlement does not match.",
            );
          }
          return provisioningRecordFromRow(settled[0]);
        },
        cancel: async (claim, error) => {
          const code = typeof error.code === "string" ? error.code : "";
          const message = typeof error.message === "string" ? error.message : "";
          if (code.length === 0 || message.length === 0) {
            throw new ScopeViolationError(
              "Agent provisioning cancellation requires a safe reason.",
            );
          }
          const cancelled = decodeQueryRows(
            await client.query(
              `WITH ${PROVISIONING_CLAIM_OWNER_CTE}, updated_provisioning AS (
	                   UPDATE occ.agent_provisioning_work AS provisioning
		                   SET status = 'cancelled',
		                       progress = provisioning.progress || jsonb_build_object(
		                         'error', jsonb_build_object('code', $3::text, 'message', $4::text)
		                       ),
		                       updated_at = clock_timestamp()
	                   FROM owner
	                   WHERE provisioning.work_id = owner.idempotency_key
	                     AND provisioning.status NOT IN ('failed', 'succeeded', 'cancelled')
	                   RETURNING provisioning.*
                 ), completed_work AS (
                   UPDATE occ.controller_work AS work
                   SET state = 'failed_permanent',
                       claim_token = NULL,
                       lease_expires_at = NULL,
                       completed_at = clock_timestamp(),
                       reason_code = 'PROVISIONING_CANCELLED',
                       result_data = NULL,
                       updated_at = clock_timestamp()
                   WHERE work.idempotency_key = $1
                     AND EXISTS (SELECT 1 FROM updated_provisioning)
                   RETURNING work.idempotency_key
                 )
                 SELECT * FROM updated_provisioning`,
              [claim.idempotencyKey, claim.claimToken, code, message],
            ),
          );
          if (cancelled[0] === undefined) {
            throw new WorkClaimLostError();
          }
          return provisioningRecordFromRow(cancelled[0]);
        },
        cancelByAgent: async (namespaceId, agentId, error) => {
          const code = typeof error.code === "string" ? error.code : "";
          const message = typeof error.message === "string" ? error.message : "";
          if (code.length === 0 || message.length === 0) {
            throw new ScopeViolationError(
              "Agent provisioning cancellation requires a safe reason.",
            );
          }
          const cancelled = decodeQueryRows(
            await client.query(
              `WITH owner AS MATERIALIZED (
                   SELECT work.*
                   FROM occ.controller_work AS work
                   JOIN occ.agent_provisioning_work AS provisioning
                     ON provisioning.work_id = work.idempotency_key
                   WHERE provisioning.namespace_id = $1
	                     AND provisioning.agent_id = $2
	                     AND provisioning.status NOT IN ('cancelled', 'succeeded')
	                     AND provisioning.revision_id IS NULL
	                     AND work.work_kind = 'provisioning'
	                     AND work.namespace_id = provisioning.namespace_id
		                     AND work.agent_id IS NULL
	                     AND work.actor_id = provisioning.actor_id
	                     AND work.revision_id IS NULL
	                     AND work.namespace_target IS NULL
	                     AND work.agent_target IS NULL
	                     AND work.state IN ('queued', 'claimed', 'failed_permanent')
	                   FOR UPDATE OF work
	                 ), updated_provisioning AS (
	                   UPDATE occ.agent_provisioning_work AS provisioning
		                   SET status = 'cancelled',
		                       progress = provisioning.progress || jsonb_build_object(
		                         'error', jsonb_build_object('code', $3::text, 'message', $4::text)
		                       ) || CASE
		                         -- The live claim's attempt may still be writing until its lease
		                         -- runs out: its worker stops issuing requests by then.
		                         WHEN owner.state = 'claimed' THEN jsonb_build_object(
		                           'cancelledClaimExpiresAt', to_jsonb(owner.lease_expires_at)
		                         )
		                         ELSE '{}'::jsonb
		                       END,
		                       updated_at = clock_timestamp()
                   FROM owner
                   WHERE provisioning.work_id = owner.idempotency_key
                   RETURNING provisioning.*
                 ), completed_work AS (
                   UPDATE occ.controller_work AS work
                   SET state = 'failed_permanent',
                       claim_token = NULL,
                       lease_expires_at = NULL,
                       completed_at = clock_timestamp(),
                       reason_code = 'PROVISIONING_CANCELLED',
                       result_data = NULL,
                       updated_at = clock_timestamp()
                   FROM owner
                   WHERE work.idempotency_key = owner.idempotency_key
                     AND EXISTS (SELECT 1 FROM updated_provisioning)
                   RETURNING work.idempotency_key, CASE WHEN owner.state = 'claimed'
                     THEN 'aud_' || owner.audit_attempt_id::text END AS attempt_id
                 )
                 SELECT idempotency_key, attempt_id FROM completed_work`,
              [namespaceId, agentId, code, message],
            ),
          );
          if (cancelled[0] === undefined) {
            return undefined;
          }
          const attemptId = optionalText(cancelled[0], "attempt_id");
          return {
            workId: text(cancelled[0], "idempotency_key"),
            ...(attemptId === undefined ? {} : { attemptId }),
          };
        },
        settleAbandonedEffect: async (namespaceId, agentId) => {
          // A cancelled job never runs again (finding 1384). Once the claim that began its
          // transport write has lapsed, its worker has stopped issuing requests, so the exact
          // pending effect is recorded as settled, as Agent deletion does (a request already sent
          // may still land; the write creates only absent Secrets). A receipt that already
          // exists, or malformed evidence, matches nothing and stays fail-closed.
          const settled = decodeQueryRows(
            await client.query(
              `WITH matched AS MATERIALIZED (
                   SELECT provisioning.work_id,
                          provisioning.progress -> 'pendingEffect' ->> 'owner' AS owner
                   FROM occ.agent_provisioning_work AS provisioning
                   WHERE provisioning.namespace_id = $1
                     AND provisioning.agent_id = $2
                     AND provisioning.status = 'cancelled'
                     AND provisioning.revision_id IS NULL
                     AND provisioning.progress -> 'pendingEffect' ->> 'kind' = 'transport'
                     AND provisioning.progress -> 'pendingEffect' ->> 'targetId' = $2
                     AND COALESCE(provisioning.progress -> 'pendingEffect' ->> 'owner', '') <> ''
                     AND NOT (provisioning.progress ? 'effectReceipt')
                     AND COALESCE(
                       (provisioning.progress ->> 'cancelledClaimExpiresAt')::timestamptz
                         <= clock_timestamp(),
                       true
                     )
                   FOR UPDATE
                 )
                 UPDATE occ.agent_provisioning_work AS provisioning
                 SET progress = provisioning.progress || jsonb_build_object(
                       'effectReceipt', jsonb_build_object(
                         'kind', 'transport', 'owner', matched.owner, 'targetId', $2::text
                       )
                     ),
                     updated_at = clock_timestamp()
                 FROM matched
                 WHERE provisioning.work_id = matched.work_id
                 RETURNING provisioning.*`,
              [namespaceId, agentId],
            ),
          );
          return settled[0] === undefined ? undefined : provisioningRecordFromRow(settled[0]);
        },
        retryByWorkId: async (namespaceId, workId, actorId) => {
          const retried = decodeQueryRows(
            await client.query(
              `WITH owner AS MATERIALIZED (
                   SELECT work.*
                   FROM occ.controller_work AS work
                   JOIN occ.agent_provisioning_work AS provisioning
                     ON provisioning.work_id = work.idempotency_key
                   WHERE provisioning.namespace_id = $1
                     AND provisioning.work_id = $2
                     AND provisioning.actor_id = $3
	                     AND provisioning.status = 'failed'
	                     AND provisioning.revision_id IS NULL
	                     AND work.work_kind = 'provisioning'
	                     AND work.namespace_id = provisioning.namespace_id
		                     AND work.agent_id IS NULL
	                     AND work.actor_id = provisioning.actor_id
	                     AND work.revision_id IS NULL
	                     AND work.namespace_target IS NULL
	                     AND work.agent_target IS NULL
	                     AND work.state = 'failed_permanent'
	                   FOR UPDATE OF work
                 ), updated_provisioning AS (
                   UPDATE occ.agent_provisioning_work AS provisioning
                   SET status = 'queued',
                       updated_at = clock_timestamp()
                   FROM owner
                   WHERE provisioning.work_id = owner.idempotency_key
                   RETURNING provisioning.*
                 ), queued_work AS (
                   UPDATE occ.controller_work AS work
                   SET state = 'queued',
                       attempt_count = 0,
                       available_at = clock_timestamp(),
                       claim_token = NULL,
                       lease_expires_at = NULL,
                       completed_at = NULL,
                       reason_code = NULL,
                       result_data = NULL,
                       updated_at = clock_timestamp()
                   FROM owner
                   WHERE work.idempotency_key = owner.idempotency_key
                     AND EXISTS (SELECT 1 FROM updated_provisioning)
                   RETURNING work.idempotency_key
                 )
                 SELECT * FROM updated_provisioning`,
              [namespaceId, workId, actorId],
            ),
          );
          if (retried[0] === undefined) {
            throw new ResourceConflictError("The Agent provisioning work is not retryable.");
          }
          return provisioningRecordFromRow(retried[0]);
        },
        releaseConfiguration: async (namespaceId, configurationId) => {
          const released = await client.query(
            `UPDATE occ.agent_provisioning_work AS provisioning
             SET configuration_id = NULL,
                 updated_at = clock_timestamp()
             WHERE provisioning.namespace_id = $1
               AND provisioning.configuration_id = $2
               AND provisioning.status = 'succeeded'
               AND NOT EXISTS (
                 SELECT 1 FROM occ.agents AS agent
                 WHERE agent.namespace_id = provisioning.namespace_id
                   AND agent.id = provisioning.agent_id
                   AND agent.configuration_id = provisioning.configuration_id
               )`,
            [namespaceId, configurationId],
          );
          return released.rowCount === 1;
        },
      },
      audit: {
        append: async (event) => {
          this.stageAudit(context, event);
        },
        list: async () => {
          const installation = await this.currentInstallation(context);
          if (installation === undefined) {
            return Object.freeze([]);
          }
          const found = decodeQueryRows(
            await client.query(
              `SELECT id, occurred_at, kind, actor_id, action, namespace_id, resource_kind,
                        resource_id, outcome, details
                 FROM occ.audit_events ORDER BY occurred_at, id`,
            ),
          );
          return Object.freeze(found.map((row) => auditFromRow(row, installation.id)));
        },
      },
      operations: {
        append: async (operation, requestId) => {
          await this.requireInitialized(context);
          const namespaceId = operation.namespaceId;
          if (namespaceId === undefined) {
            throw new ScopeViolationError("Controller work requires an exact Namespace owner.");
          }

          let agentId: string | undefined;
          let revisionId: string | undefined;
          let namespaceTarget: "ready" | "deleted" | undefined;
          let agentTarget: AgentOperation["target"];
          if (operation.kind === "namespace") {
            if (namespaceId !== operation.resourceId) {
              throw new ScopeViolationError("Namespace work does not match its exact owner.");
            }
            namespaceTarget = operation.target;
          } else if (operation.kind === "agent_revision") {
            revisionId = operation.resourceId;
            const owner = decodeQueryRows(
              await client.query(
                "SELECT agent_id FROM occ.agent_revisions WHERE namespace_id = $1 AND id = $2",
                [namespaceId, revisionId],
              ),
            )[0];
            if (owner === undefined) {
              throw new ScopeViolationError("AgentRevision work does not match its exact owner.");
            }
            agentId = text(owner, "agent_id");
            agentTarget = operation.target;
          } else if (operation.kind === "agent") {
            // Validate the Agent-wide target before resolving its exact owner.
            if (namespaceId === operation.resourceId) {
              throw new ScopeViolationError("Agent work must name its exact Agent.");
            }
            const owner = decodeQueryRows(
              await client.query("SELECT id FROM occ.agents WHERE namespace_id = $1 AND id = $2", [
                namespaceId,
                operation.resourceId,
              ]),
            )[0];
            if (owner === undefined) {
              throw new ScopeViolationError("Agent work does not match its exact owner.");
            }
            agentId = text(owner, "id");
            agentTarget = operation.target;
          } else {
            throw new ScopeViolationError("Unsupported controller work resource kind.");
          }

          await queue.enqueue(
            {
              idempotencyKey:
                operation.kind === "agent"
                  ? operation.target !== "deleted"
                    ? `agent:${operation.resourceId}:${operation.action}:${operation.target}:${operation.operationId}`
                    : `agent:${operation.resourceId}:${operation.action}:${operation.target}`
                  : operation.kind === "agent_revision" &&
                      operation.target === CREDENTIAL_WITHDRAWAL_TARGET
                    ? credentialWithdrawalWorkKey(operation.resourceId, operation.operationId)
                    : `${operation.kind}:${operation.resourceId}:${operation.action}${
                        namespaceTarget === undefined ? "" : `:${namespaceTarget}`
                      }`,
              namespaceId,
              ...(agentId === undefined ? {} : { agentId }),
              ...(revisionId === undefined ? {} : { revisionId }),
              ...(namespaceTarget === undefined ? {} : { namespaceTarget }),
              ...(agentTarget === undefined ? {} : { agentTarget }),
              actorId: operation.actorId,
            },
            requestId,
          );
        },
        list: async () => {
          await this.requireInitialized(context);
          // CASE skips revision-specific regex compilation for ordinary lifecycle work.
          const found = decodeQueryRows(
            await client.query(
              `SELECT idempotency_key, namespace_id, agent_id, revision_id, actor_id,
                        namespace_target, agent_target
                 FROM occ.controller_work
                 WHERE work_kind = 'lifecycle'
                   AND CASE
                     WHEN strpos(idempotency_key, '${REPOSITORY_CLEANUP_KEY_SEPARATOR}') = 0 THEN TRUE
                     ELSE NOT ${repositoryCleanupSql("controller_work")}
                   END
                 ORDER BY created_at, idempotency_key`,
            ),
          );
          return Object.freeze(
            found.map((row): Readonly<PlatformOperation> => {
              const namespaceId = text(row, "namespace_id");
              const revisionId = optionalText(row, "revision_id");
              const agentId = optionalText(row, "agent_id");
              const base = {
                action: "reconcile" as const,
                namespaceId,
                resourceId: revisionId ?? agentId ?? namespaceId,
                actorId: text(row, "actor_id"),
              };
              // The three shapes are distinguished by which owner columns are
              // populated: a revision names one, Agent teardown names only its
              // Agent, and Namespace work names neither and carries a target.
              if (agentId === undefined) {
                const target = text(row, "namespace_target");
                if (target !== "ready" && target !== "deleted") {
                  throw new PersistedStateInvalidError(
                    "Persisted Namespace work has an invalid target.",
                  );
                }
                return immutableCopy({ ...base, kind: "namespace", target });
              }
              if (revisionId === undefined) {
                const target = text(row, "agent_target");
                if (target !== "stopped" && target !== "deleted" && target !== "sandbox_policy") {
                  throw new PersistedStateInvalidError(
                    "Persisted Agent work has an invalid target.",
                  );
                }
                if (target === "deleted") {
                  return immutableCopy({ ...base, kind: "agent", target });
                }
                const key = text(row, "idempotency_key");
                const prefix = `agent:${agentId}:reconcile:${target}:`;
                if (!key.startsWith(prefix) || key.length === prefix.length) {
                  throw new PersistedStateInvalidError(
                    "Persisted Agent work has an invalid operation identity.",
                  );
                }
                return immutableCopy({
                  ...base,
                  kind: "agent",
                  target,
                  operationId: key.slice(prefix.length),
                });
              }
              const revisionTarget = optionalText(row, "agent_target");
              if (revisionTarget === undefined) {
                return immutableCopy({ ...base, kind: "agent_revision" });
              }
              const operationId = credentialWithdrawalOperationId(
                revisionId,
                text(row, "idempotency_key"),
              );
              if (revisionTarget !== CREDENTIAL_WITHDRAWAL_TARGET || operationId === undefined) {
                throw new PersistedStateInvalidError(
                  "Persisted AgentRevision work has an invalid target.",
                );
              }
              return immutableCopy({
                ...base,
                kind: "agent_revision",
                target: revisionTarget,
                operationId,
              });
            }),
          );
        },
        retryFailedAgentDeletion: async (namespaceId, agentId, initiatingActorId, actorId) => {
          await this.requireInitialized(context);
          // Work actor identity is frozen for the application role; this
          // definer function is the one path that may hand terminal teardown
          // to another caller after OCC has verified the takeover.
          const retried = await client.query(
            "SELECT occ.retry_failed_agent_deletion($1::text, $2::text, $3::text, $4::text) AS retried",
            [namespaceId, agentId, initiatingActorId, actorId],
          );
          return (retried.rows[0] as { retried?: unknown } | undefined)?.retried === true;
        },
        retryFailedNamespaceDeletion: async (namespaceId, initiatingActorId, actorId) => {
          await this.requireInitialized(context);
          // created_at is immutable, so a retry keeps the original convergence
          // deadline: the retried pass succeeds only once teardown has finished.
          // Work actor identity is frozen for the application role; this
          // definer function is the one path that may hand terminal teardown
          // to another caller after OCC has verified the takeover.
          const retried = await client.query(
            "SELECT occ.retry_failed_namespace_deletion($1::text, $2::text, $3::text) AS retried",
            [namespaceId, initiatingActorId, actorId],
          );
          return (retried.rows[0] as { retried?: unknown } | undefined)?.retried === true;
        },
        findWork: async (idempotencyKey) => {
          await this.requireInitialized(context);
          return queue.findWork(idempotencyKey);
        },
        findWorkByKeys: async (idempotencyKeys) => {
          await this.requireInitialized(context);
          return queue.findWorkByKeys(idempotencyKeys);
        },
        findWorkAttempt: async (idempotencyKey) => {
          await this.requireInitialized(context);
          return queue.findWorkAttempt(idempotencyKey);
        },
        hasRepositoryExecutionRedeployRequired: async (owner) => {
          await this.requireInitialized(context);
          return queue.hasRepositoryExecutionRedeployRequired(owner);
        },
        hasOutstandingCredentialWithdrawalWork: async (namespaceId, revisionId) => {
          await this.requireInitialized(context);
          const found = await client.query(
            `SELECT 1 FROM occ.controller_work
             WHERE namespace_id = $1 AND revision_id = $2 AND agent_target = $3
               AND state IN ('queued', 'claimed')
             LIMIT 1`,
            [namespaceId, revisionId, CREDENTIAL_WITHDRAWAL_TARGET],
          );
          return found.rowCount === 1;
        },
        expediteCredentialWithdrawalWork: async (namespaceId, revisionId) => {
          await this.requireInitialized(context);
          const expedited = await client.query(
            `UPDATE occ.controller_work
             SET available_at = clock_timestamp(), updated_at = clock_timestamp()
             WHERE namespace_id = $1 AND revision_id = $2 AND agent_target = $3
               AND state = 'queued' AND available_at > clock_timestamp()`,
            [namespaceId, revisionId, CREDENTIAL_WITHDRAWAL_TARGET],
          );
          return (expedited.rowCount ?? 0) > 0;
        },
      },
    };
  }

  private validateIAMState(state: PersistedNativeIAMState, requireComplete: boolean): void {
    const identities = new Map<string, Identity>();
    const groups = new Map<string, Group>();
    const roles = new Map<string, Role>();
    const membershipKeys = new Set<string>();
    const bindingIds = new Set<string>();
    const restrictionIds = new Set<string>();
    for (const identity of state.identities) {
      if (identities.has(identity.id)) {
        throw new PersistedStateInvalidError("Persisted IAM identities are invalid or ambiguous.");
      }
      identities.set(identity.id, identity);
    }
    for (const group of state.groups) {
      if (groups.has(group.id)) {
        throw new PersistedStateInvalidError("Persisted IAM groups are invalid or ambiguous.");
      }
      groups.set(group.id, group);
    }
    for (const membership of state.memberships) {
      const group = groups.get(membership.groupId);
      const principal = identities.get(membership.principalId);
      const key = `${membership.groupId}\u0000${membership.principalId}`;
      if (
        group === undefined ||
        principal?.kind !== "principal" ||
        group.namespaceId !== membership.namespaceId ||
        membershipKeys.has(key)
      ) {
        throw new PersistedStateInvalidError("Persisted IAM group memberships violate scope.");
      }
      membershipKeys.add(key);
    }
    for (const role of state.roles) {
      if (roles.has(role.id)) {
        throw new PersistedStateInvalidError("Persisted IAM roles are invalid or ambiguous.");
      }
      permissions(role.permissions);
      roles.set(role.id, role);
    }
    for (const binding of state.bindings) {
      const identity =
        binding.subjectKind === "identity" ? identities.get(binding.subjectId) : undefined;
      const group = binding.subjectKind === "group" ? groups.get(binding.subjectId) : undefined;
      const role = roles.get(binding.roleId);
      if (
        bindingIds.has(binding.id) ||
        (binding.subjectKind === "identity" && identity === undefined) ||
        (binding.subjectKind === "group" && group === undefined) ||
        (binding.subjectKind !== "identity" && binding.subjectKind !== "group") ||
        role === undefined ||
        (identity?.namespaceId !== undefined && identity.namespaceId !== binding.namespaceId) ||
        // An Installation Group, such as a configured one, can be bound in one Namespace.
        (group?.namespaceId !== undefined && group.namespaceId !== binding.namespaceId) ||
        (role.namespaceId !== undefined && role.namespaceId !== binding.namespaceId) ||
        (binding.resourceKind === undefined) !== (binding.resourceId === undefined) ||
        (binding.resourceKind !== undefined && !RESOURCE_KINDS.has(binding.resourceKind)) ||
        (binding.namespaceId !== undefined && binding.resourceKind === "installation") ||
        (binding.namespaceId !== undefined &&
          binding.resourceKind === "namespace" &&
          binding.resourceId !== undefined &&
          binding.resourceId !== binding.namespaceId)
      ) {
        throw new PersistedStateInvalidError("Persisted IAM access bindings violate exact scope.");
      }
      bindingIds.add(binding.id);
    }
    for (const restriction of state.restrictions) {
      if (
        restrictionIds.has(restriction.id) ||
        restriction.effect !== "deny" ||
        !PERMISSION_ACTIONS.has(restriction.action) ||
        !RESOURCE_KINDS.has(restriction.resourceKind) ||
        (restriction.namespaceId !== undefined &&
          restriction.resourceKind === "namespace" &&
          restriction.resourceId !== undefined &&
          restriction.resourceId !== restriction.namespaceId) ||
        (restriction.namespaceId !== undefined && restriction.resourceKind === "installation")
      ) {
        throw new PersistedStateInvalidError("Persisted IAM restrictions violate exact scope.");
      }
      restrictionIds.add(restriction.id);
    }
    if (
      requireComplete &&
      (!state.identities.some((identity) => identity.kind === "principal") ||
        state.roles.length === 0 ||
        state.bindings.length === 0)
    ) {
      throw new PersistedStateInvalidError("Persisted native IAM state is incomplete.");
    }
  }

  private async insertIAMState(
    context: TransactionContext,
    state: PersistedNativeIAMState,
  ): Promise<void> {
    this.validateIAMState(state, true);
    for (const identity of state.identities) {
      await context.client.query(
        `INSERT INTO occ.iam_identities (id, namespace_id, agent_id, kind, issuer, subject)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          identity.id,
          identity.namespaceId ?? null,
          identity.kind === "service_principal" ? (identity.agentId ?? null) : null,
          identity.kind,
          identity.kind === "principal" ? identity.issuer : null,
          identity.kind === "principal" ? identity.subject : null,
        ],
      );
    }
    for (const role of state.roles) {
      await context.client.query(
        "INSERT INTO occ.iam_roles (id, namespace_id, name, permissions) VALUES ($1, $2, $3, $4::jsonb)",
        [role.id, role.namespaceId ?? null, role.name ?? null, JSON.stringify(role.permissions)],
      );
    }
    for (const group of state.groups) {
      await context.client.query(
        "INSERT INTO occ.iam_groups (id, namespace_id, name) VALUES ($1, $2, $3)",
        [group.id, group.namespaceId ?? null, group.name],
      );
    }
    for (const membership of state.memberships) {
      await context.client.query(
        `INSERT INTO occ.iam_group_memberships (namespace_id, group_id, principal_id)
         VALUES ($1, $2, $3)`,
        [membership.namespaceId ?? null, membership.groupId, membership.principalId],
      );
    }
    for (const binding of state.bindings) {
      await context.client.query(
        `INSERT INTO occ.iam_access_bindings
         (id, namespace_id, identity_subject_id, group_subject_id, role_id,
          resource_kind, resource_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          binding.id,
          binding.namespaceId ?? null,
          binding.subjectKind === "identity" ? binding.subjectId : null,
          binding.subjectKind === "group" ? binding.subjectId : null,
          binding.roleId,
          binding.resourceKind ?? null,
          binding.resourceId ?? null,
        ],
      );
    }
    for (const restriction of state.restrictions) {
      await context.client.query(
        `INSERT INTO occ.iam_restrictions
         (id, namespace_id, action, resource_kind, resource_id, effect)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          restriction.id,
          restriction.namespaceId ?? null,
          restriction.action,
          restriction.resourceKind,
          restriction.resourceId ?? null,
          restriction.effect,
        ],
      );
    }
  }
}
