import { GIT_SOURCE_GRACE_MS } from "../ports/credential-sources.ts";
import { CredentialDeliveryReductions } from "./credential-delivery-reductions.ts";
import type {
  AuditContentSecret,
  BackgroundAuditDelivery,
  BackgroundAuditDeliveryOptions,
  SealedAuditContent,
} from "@openclaw-enterprise/audit";
import type { AuditCaptureObserver, CaptureItem } from "../audit-capture-observer.ts";
import { postgresAuditPolicy } from "./postgres-audit-policy.ts";
import type { EgressInstallation, PreparedTokenCurrentProof } from "@openclaw-enterprise/contracts";
import { CONFIGURED_IAM_ID_PREFIXES, isConfiguredRoleId } from "@openclaw-enterprise/contracts";
import { postgresEgressSendReceipts } from "./egress-send-receipts.ts";
import type {
  CredentialSourceRepository,
  StoredCredentialWithdrawal,
} from "../ports/credential-sources.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { createPostgresAuthTransactionBinding } from "../auth-persistence/postgres-auth-binding.ts";
import type { SchemaAuthBoundaryV1 } from "../auth-persistence/schema-auth-boundary-v1.ts";

import { CREDENTIAL_WITHDRAWAL_TARGET } from "../controller-work.ts";
import type { PresetRepository } from "../ports/presets.ts";
import type { AgentAuditSelection, DeletedAgentPosition } from "../ports/agent-audit.ts";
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
  AUDIT_RECEIPT_TIMEOUTS,
  capLocalTimeoutsMs,
  endAuditPoolBefore,
  type PostgresClient,
  type PostgresPool,
} from "./postgres-audit-client.ts";
import {
  commitOutcomeUnknown,
  databaseError,
  decodeQueryRows,
  decodeRows,
  deleteResourceAccessBindings,
  jsonObject,
  optionalText,
  queryAbandonedByClient,
  text,
  timestamp,
  type PostgresRow,
} from "./postgres-row-helpers.ts";
import { postgresProvisioning } from "./postgres-provisioning.ts";
import { postgresOperations } from "./postgres-operations.ts";
import { postgresAgentRepositories } from "./postgres-agents.ts";
import { postgresRevisions } from "./postgres-revisions.ts";
import {
  secretBindingsFromJson,
  serializeSecretBindings,
  validateSecretBindingsAvailable,
} from "./postgres-saved-configuration.ts";
import {
  appendAuditRow,
  appendAuditRows,
  auditFromRow,
  createAuditCaptureObserver,
  createBackgroundAuditDelivery,
  createWorkAuditEvent,
  observeAgentDeletionCompletion,
  observeProtectedAudit,
  observeReceiptAuthorization,
  receiptAuthorizationEvent,
  type AgentDeletionAuditClaim,
  type ReceiptAuditDetails,
  type ReceiptAuditObserver,
  type ReceiptAuditScope,
} from "./postgres-audit-delivery.ts";
import {
  PostgresAuditLifecycle,
  agentAuditDeletionStatus,
  agentAuditHistoryCoverage,
  boundAgentAuditTransaction,
  findAgentAuditContent,
  findAgentAuditMessageLink,
  findDeletedAgentAudit,
  holdAgentAuditResource,
  listAgentAuditInTransaction,
  listDeletedAgentAudit,
  requestAgentAuditDeletion,
} from "./postgres-audit-lifecycle.ts";
import {
  postgresRuntimeAudit,
  type GatewayRuntimeAuditGrant,
  type GatewayRuntimeReplayRegistration,
  type GatewayRuntimeReplayScope,
  type StoredGatewayRuntimeGrant,
} from "./postgres-audit-runtime.ts";
import type {
  AccessBinding,
  AuditEvent,
  CredentialSource,
  GitHubAppInstallationScope,
  Group,
  GroupMembership,
  Identity,
  Installation,
  Namespace,
  InspectedPluginPackage,
  Preset,
  Permission,
  Principal,
  Restriction,
  Role,
  ServiceAccount,
  ServicePrincipal,
} from "@openclaw-enterprise/contracts";
import {
  PERMISSION_ACTIONS as PLATFORM_PERMISSION_ACTIONS,
  RESOURCE_KINDS as PLATFORM_RESOURCE_KINDS,
} from "@openclaw-enterprise/contracts";
import {
  asRecord,
  freezeSnapshot,
  immutableCopy,
  isNonEmptyString,
} from "@openclaw-enterprise/utils";
import {
  AuditAppendUnavailableError,
  DELETED_NAMESPACE_NAME_CONFLICT,
  DependencyUnavailableError,
  PersistedStateInvalidError,
  IAMPolicyValidationError,
  IAMRoleInUseError,
  PostgresCommitOutcomeUnknownError,
  ResourceConflictError,
  ResourceStateConflictError,
  ScopeViolationError,
} from "../errors.ts";

import type { ConfigurationOwnership, ConfigurationRepository } from "../ports/configurations.ts";

import type { InstallationRepository } from "../ports/installations.ts";
import type { IAMPolicyRepository } from "@openclaw-enterprise/contracts";
import type { NamespaceRepository, PersistedNamespace } from "../ports/namespaces.ts";
import type { PluginReleaseRepository } from "../ports/plugin-releases.ts";
import type { PlatformAuditSink } from "./platform-state.ts";
import type { PlatformReadView } from "../ports/platform-read-view.ts";
import type {
  PlatformStateStore,
  PlatformTransactionOptions,
} from "../ports/platform-state-store.ts";
import type { PlatformUnitOfWork } from "../ports/platform-unit-of-work.ts";
import type { ServiceAccountRepository } from "../ports/service-accounts.ts";
import type { TokenServiceInstance } from "../ports/token-service.ts";
import {
  namespaceRoleGrantsLifecycleAccess,
  assertBindingSubjectNotEmail,
} from "./platform-state.ts";
import {
  PostgresWorkQueue,
  type AgentDeletionResultRow,
  type PostgresQueryClient,
  type PostgresWorkQueueOptions,
  type WorkAuditObservation,
} from "./postgres-work-queue.ts";

export type {
  GatewayRuntimeAuditGrant,
  PostgresClient,
  PostgresPool,
  ReceiptAuditDetails,
  ReceiptAuditObserver,
  ReceiptAuditScope,
};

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

const CREDENTIAL_SOURCE_COLUMNS = `cs.id, cs.namespace_id, cs.name, cs.type, cs.config,
  cs.owner_capability, cs.state, cs.created_at,
  cs.token_service_instance_id, cs.backend_ref, cs.connection_template_id, cs.oauth_provenance, cs.oauth_account, cs.oauth_consent_version, cs.oauth_client_id, cs.oauth_owner_principal_id, cs.oauth_requested_scopes, cs.oauth_granted_scopes, cs.oauth_revocation_requested_by, cs.oauth_revoked_at, cs.github_app_client_id, cs.github_app_scope`;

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
  if (
    (state !== "registering" && state !== "ready" && state !== "deleting") ||
    ownerCapability !== "token_service" ||
    Object.values(config).some((value) => typeof value !== "string")
  ) {
    throw new PersistedStateInvalidError("Persisted credential source metadata is invalid.");
  }
  const common = {
    id: text(row, "id"),
    namespaceId,
    name: text(row, "name"),
    createdAt: timestamp(row, "created_at"),
  };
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

export class PostgresPlatformState implements PlatformStateStore {
  readonly captureObserver: AuditCaptureObserver;
  readonly auditSink: PlatformAuditSink;
  readonly auditDelivery: BackgroundAuditDelivery;
  private readonly pool: PostgresPool;
  private readonly auditPool: PostgresPool;
  private readonly auditLifecycle: PostgresAuditLifecycle;
  private readonly runtimeAudit: ReturnType<typeof postgresRuntimeAudit>;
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
    this.auditDelivery = createBackgroundAuditDelivery({
      auditPool: this.auditPool,
      auditWriteTimeoutMs: options.auditWriteTimeoutMs,
      deliveryOptions: options.auditDelivery,
      mapDatabaseError: databaseError,
      queryAbandonedByClient,
      commitOutcomeUnknown,
    });
    this.auditLifecycle = new PostgresAuditLifecycle(this.auditPool, this.auditDelivery);
    this.auditSink = { append: async (event) => this.auditDelivery.enqueue(event) };
    this.captureObserver = createAuditCaptureObserver({
      auditPool: this.auditPool,
      auditDelivery: this.auditDelivery,
      observeProtected: (event, content) => this.observeProtectedAudit(event, content),
    });
    this.runtimeAudit = postgresRuntimeAudit({
      transactReadCommitted: (work) => this.transactReadCommitted(work),
      readStatement: (statement, parameters) => this.readStatement(statement, parameters),
      queryInTransaction: (unit, statement, parameters) =>
        this.queryInTransaction(unit, statement, parameters),
      appendAuditRowsInTransaction: (unit, events) =>
        this.appendAuditRowsInTransaction(unit, events),
      appendRuntimeAuditRowInTransaction: (unit, event) =>
        this.appendRuntimeAuditRowInTransaction(unit, event),
      auditDelivery: this.auditDelivery,
      captureObserver: this.captureObserver,
    });
  }

  startAuditLifecycle(): void {
    this.auditLifecycle.start();
  }

  stopAuditLifecycle(): void {
    this.auditLifecycle.stop();
  }

  wakeAuditLifecycle(): void {
    this.auditLifecycle.wake();
  }

  /** Metadata and sealed sidecars are bounded and delivered independently of work. */
  observeProtectedAudit(event: AuditEvent, content: readonly SealedAuditContent[]): void {
    observeProtectedAudit(this.auditDelivery, event, content);
  }

  /** Called after the finalizer's business transaction commits. Observation failures cannot undo deletion. */
  observeAgentDeletionCompletion(
    installationId: string,
    claim: AgentDeletionAuditClaim,
    rows: readonly AgentDeletionResultRow[],
  ): void {
    observeAgentDeletionCompletion(this.auditDelivery, installationId, claim, rows);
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
    return this.runtimeAudit.registerGatewayRuntimeGrant(grant, replay);
  }

  /** Revoke the revision's grant whatever its token: the caller has stopped its Gateway. */
  async removeGatewayRuntimeGrant(grant: GatewayRuntimeAuditGrant): Promise<void> {
    return this.runtimeAudit.removeGatewayRuntimeGrant(grant);
  }

  async hasGatewayRuntimeGrant(grant: GatewayRuntimeAuditGrant): Promise<boolean> {
    return this.runtimeAudit.hasGatewayRuntimeGrant(grant);
  }

  /** Returns false when no binding exists afterwards: the revision has no Gateway grant. */
  async bindSandboxRuntimeAudit(
    revision: { readonly namespaceId: string; readonly agentId: string; readonly id: string },
    sandboxId: string,
  ): Promise<boolean> {
    return this.runtimeAudit.bindSandboxRuntimeAudit(revision, sandboxId);
  }

  async unbindSandboxRuntimeAudit(revision: {
    readonly namespaceId: string;
    readonly agentId: string;
    readonly id: string;
  }): Promise<void> {
    return this.runtimeAudit.unbindSandboxRuntimeAudit(revision);
  }

  private async appendAuditRowsInTransaction(
    unit: PlatformUnitOfWork,
    events: readonly AuditEvent[],
  ): Promise<void> {
    const context = this.contexts.get(unit);
    if (context === undefined) {
      throw new DependencyUnavailableError("The platform transaction is unavailable.");
    }
    await context.lifetime.run(() => appendAuditRows(context.client, events, databaseError));
  }

  async appendSandboxRuntimeAudit(
    sandboxId: string,
    build: (
      installationId: string,
      grant: Omit<GatewayRuntimeAuditGrant, "runtimeSource">,
    ) => readonly AuditEvent[],
  ): Promise<boolean> {
    return this.runtimeAudit.appendSandboxRuntimeAudit(sandboxId, build);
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
        AUDIT_RECEIPT_TIMEOUTS,
      );
    }
    const retained = await context.lifetime.run(() =>
      appendAuditRow(context.client, event, databaseError),
    );
    if (!retained) {
      throw new AuditAppendUnavailableError();
    }
  }

  private async appendRuntimeAuditRowInTransaction(
    unit: PlatformUnitOfWork,
    event: AuditEvent,
  ): Promise<void> {
    const context = await this.auditWriteContext(unit, event);
    await context.lifetime.run(() => appendAuditRow(context.client, event, databaseError, false));
  }

  async appendGatewayRuntimeAudit(
    tokenDigest: string,
    build: (installationId: string, grant: GatewayRuntimeAuditGrant) => AuditEvent,
  ): Promise<boolean> {
    return this.runtimeAudit.appendGatewayRuntimeAudit(tokenDigest, build);
  }

  async gatewayRuntimeCapturePolicy(tokenDigest: string, source: string | undefined) {
    return this.runtimeAudit.gatewayRuntimeCapturePolicy(tokenDigest, source);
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
    return this.runtimeAudit.reportGatewayRuntimeCaptureGap(tokenDigest, validate);
  }

  async appendGatewayRuntimeCapture(
    tokenDigest: string,
    secret: AuditContentSecret,
    build: (
      installationId: string,
      grant: GatewayRuntimeAuditGrant,
    ) => { event: AuditEvent; version: string; items: readonly CaptureItem[] },
  ): Promise<boolean> {
    return this.runtimeAudit.appendGatewayRuntimeCapture(tokenDigest, secret, build);
  }

  async appendGatewayRuntimeAuditReplay(
    tokenDigest: string,
    senderSource: string | undefined,
    replay: GatewayRuntimeReplayScope,
    verify: () => boolean,
    build: (installationId: string, original: GatewayRuntimeAuditGrant) => AuditEvent,
  ): Promise<"saved" | "unauthenticated" | "forbidden"> {
    return this.runtimeAudit.appendGatewayRuntimeAuditReplay(
      tokenDigest,
      senderSource,
      replay,
      verify,
      build,
    );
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
    await boundAgentAuditTransaction((statement, parameters) =>
      this.queryInTransaction(unit, statement, parameters),
    );
  }

  async holdAgentAuditResource(
    unit: PlatformUnitOfWork,
    installationId: string,
    namespaceId: string,
    agentId: string,
    mode: "evidence" | "purge_request" | "purge_status",
  ): Promise<boolean> {
    return holdAgentAuditResource(
      (statement, parameters) => this.queryInTransaction(unit, statement, parameters),
      installationId,
      namespaceId,
      agentId,
      mode,
    );
  }

  async agentAuditHistoryCoverage(
    unit: PlatformUnitOfWork,
    namespaceId: string,
    agentId: string,
  ): Promise<"complete" | "legacy_incomplete" | undefined> {
    return agentAuditHistoryCoverage(
      (statement, parameters) => this.queryInTransaction(unit, statement, parameters),
      namespaceId,
      agentId,
    );
  }

  async findDeletedAgentAudit(unit: PlatformUnitOfWork, namespaceId: string, agentId: string) {
    return findDeletedAgentAudit(
      (statement, parameters) => this.queryInTransaction(unit, statement, parameters),
      namespaceId,
      agentId,
    );
  }

  async listDeletedAgentAudit(
    unit: PlatformUnitOfWork,
    namespaceId: string,
    after: DeletedAgentPosition | undefined,
    limit: number,
  ) {
    return listDeletedAgentAudit(
      (statement, parameters) => this.queryInTransaction(unit, statement, parameters),
      namespaceId,
      after,
      limit,
    );
  }

  async requestAgentAuditDeletion(
    unit: PlatformUnitOfWork,
    namespaceId: string,
    agentId: string,
    actorId: string,
  ) {
    return requestAgentAuditDeletion(
      (statement, parameters) => this.queryInTransaction(unit, statement, parameters),
      namespaceId,
      agentId,
      actorId,
    );
  }

  async agentAuditDeletionStatus(unit: PlatformUnitOfWork, namespaceId: string, agentId: string) {
    return agentAuditDeletionStatus(
      (statement, parameters) => this.queryInTransaction(unit, statement, parameters),
      namespaceId,
      agentId,
    );
  }

  private async installationIdForAudit(unit: PlatformUnitOfWork): Promise<string> {
    const installation = await unit.installations.getInstallation();
    if (installation === undefined) {
      throw new ScopeViolationError("The server-owned Installation has not been initialized.");
    }
    return installation.id;
  }

  async listAgentAuditInTransaction(
    unit: PlatformUnitOfWork,
    namespaceId: string,
    agentId: string,
    selection: AgentAuditSelection,
  ) {
    return listAgentAuditInTransaction(
      (statement, parameters) => this.queryInTransaction(unit, statement, parameters),
      () => this.installationIdForAudit(unit),
      namespaceId,
      agentId,
      selection,
    );
  }

  async findAgentAuditContent(
    unit: PlatformUnitOfWork,
    namespaceId: string,
    agentId: string,
    auditEventId: string,
    ref: string,
  ): Promise<SealedAuditContent | undefined> {
    return findAgentAuditContent(
      (statement, parameters) => this.queryInTransaction(unit, statement, parameters),
      namespaceId,
      agentId,
      auditEventId,
      ref,
    );
  }

  async findAgentAuditMessageLink(
    unit: PlatformUnitOfWork,
    namespaceId: string,
    agentId: string,
    auditEventId: string,
  ) {
    return findAgentAuditMessageLink(
      (statement, parameters) => this.queryInTransaction(unit, statement, parameters),
      () => this.installationIdForAudit(unit),
      namespaceId,
      agentId,
      auditEventId,
    );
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
    observeReceiptAuthorization(this.auditDelivery, scope, receipt);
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
      const event = createWorkAuditEvent(installationId, observation);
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
        await deleteResourceAccessBindings(client, "preset", presetId);
        return true;
      },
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
          client,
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
        await validateSecretBindingsAvailable(client, namespaceId, secretBindings);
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
        await deleteResourceAccessBindings(client, "configuration", configurationId);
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
        try {
          await client.query(
            `INSERT INTO occ.credential_sources
             (id, namespace_id, name, type, config, state, created_at, owner_capability, token_service_instance_id, connection_template_id, oauth_provenance, oauth_account, oauth_consent_version, oauth_client_id, oauth_owner_principal_id, oauth_requested_scopes, oauth_granted_scopes, oauth_revocation_requested_by, oauth_revoked_at, github_app_client_id, github_app_scope, backend_ref, git_cleanup_after)
             VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, $10, $11, $12::jsonb, $13, $14, $15, $16, $17, $18, $19, $20, $21::jsonb, $22::jsonb, CASE WHEN $23::boolean THEN clock_timestamp() + $24::integer * interval '1 millisecond' END)`,
            [
              source.id,
              source.namespaceId,
              source.name,
              source.type,
              JSON.stringify(source.type === "static" ? source.config : {}),
              source.state,
              source.createdAt,
              source.ownerCapability,
              source.tokenServiceInstanceId,
              source.type !== "github-app-installation"
                ? (source.connectionTemplateId ?? null)
                : null,
              ...(source.type === "oauth2-refresh-token"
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
              ...(source.type === "github-app-installation"
                ? [source.credentialClientId, JSON.stringify(source.scope)]
                : [null, null]),
              source.backendRef !== undefined ? JSON.stringify(source.backendRef) : null,
              deployment,
              GIT_SOURCE_GRACE_MS,
            ],
          );
        } catch (error) {
          throw databaseError(error);
        }
        return immutableCopy(source);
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
                   AND (predecessor.network_proxy_credential_source_id = $2
                     -- Embedded and Dedicated startup models both leave a revision copy.
                     OR (predecessor.admitted_spec #>> '{harness_auth,sourceId}' = $2
                         AND predecessor.admitted_spec->'harness_auth' ? 'tokenServiceInstanceId'
                         AND (predecessor.admitted_spec #>> '{harness,mode}' = 'embedded'
                           OR predecessor.admitted_spec->'harness_auth' ? 'startup'))
                     OR EXISTS (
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
        await deleteResourceAccessBindings(client, "credential_source", credentialSourceId);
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
        await deleteResourceAccessBindings(client, "service_account", serviceAccountId);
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

    const { agents, sandboxPolicies, workspaceSetups } = postgresAgentRepositories(client, {
      requireInitialized: () => this.requireInitialized(context),
      lockNamespace: namespaces.lockNamespace,
      findConfiguration: configurations.findConfiguration,
      serviceAccounts,
      credentialSources,
    });

    const revisions = postgresRevisions(client, {
      requireInitialized: () => this.requireInitialized(context),
      findAgent: agents.findAgent,
      serviceAccounts,
      credentialSources,
    });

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
      provisioning: postgresProvisioning(client, {
        queue,
        requireInitialized: () => this.requireInitialized(context),
        lockNamespace: namespaces.lockNamespace,
        observeWorkAudit: (observation) => this.observeWorkAudit(observation, context),
      }),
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
      operations: postgresOperations(client, {
        queue,
        requireInitialized: () => this.requireInitialized(context),
      }),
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
