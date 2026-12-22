import type { InstallationSandboxNetworkPolicyCeiling } from "@openclaw-enterprise/contracts";
import type {
  AuditContentSecret,
  BackgroundAuditDelivery,
  BackgroundAuditDeliveryOptions,
  SealedAuditContent,
} from "@openclaw-enterprise/audit";
import type { AuditCaptureObserver, CaptureItem } from "../audit-capture-observer.ts";
import {
  createPostgresAuditOtlp,
  prepareAuditOtlp,
  type AuditOtlpClaim,
  type AuditOtlpEvent,
  type AuditOtlpPrepareResult,
  type AuditOtlpPreparedSelection,
} from "./postgres-audit-otlp.ts";
import { postgresAuditPolicy } from "./postgres-audit-policy.ts";
import type {
  InspectedPluginPackage,
  PluginRelease,
  PreparedTokenCurrentProof,
} from "@openclaw-enterprise/contracts";
import { AsyncLocalStorage } from "node:async_hooks";
import { createPostgresAuthTransactionBinding } from "../auth-persistence/postgres-auth-binding.ts";
import type { SchemaAuthBoundaryV1 } from "../auth-persistence/schema-auth-boundary-v1.ts";

import type { PresetRepository } from "../ports/presets.ts";
import type { AgentAuditSelection, DeletedAgentPosition } from "../ports/agent-audit.ts";
import { RepositoryTransactionLifetime } from "../ports/transaction.ts";
import { bindRepository } from "../ports/repository-factory.ts";
import { bindPlatformUnitOfWork } from "../ports/platform-unit-of-work.ts";
import { createPlatformReadView } from "../ports/platform-read-view.ts";
import { postgresOAuthCredentials } from "./postgres-oauth-credentials.ts";
import { postgresAuthenticationStates } from "./postgres-authentication-states.ts";
import { postgresModelProviders } from "./postgres-model-providers.ts";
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
  deleteResourceAccessBindings,
  jsonObject,
  optionalText,
  queryAbandonedByClient,
  queryTimeoutFailure,
  text,
  timestamp,
  type PostgresRow,
} from "./postgres-row-helpers.ts";
import { postgresProvisioning } from "./postgres-provisioning.ts";
import { postgresOperations } from "./postgres-operations.ts";
import { postgresAgentRepositories } from "./postgres-agents.ts";
import { postgresRevisions } from "./postgres-revisions.ts";
import { postgresCredentialSources } from "./postgres-credential-sources.ts";
import { postgresServiceAccounts } from "./postgres-service-accounts.ts";
import { IAM_CONFIGURATION_LOCK_KEY, postgresIAMPolicy } from "./postgres-iam-policy.ts";
import {
  insertIAMState,
  addLocalGroupMemberships,
  insertNativeIAMPrincipal,
  readNativeIAMState,
  removeLocalGroupMemberships,
  type PersistedNativeIAMPrincipalSeed,
  type PersistedNativeIAMState,
} from "./postgres-native-iam.ts";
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
import type { AuditEvent, Installation, Namespace, Preset } from "@openclaw-enterprise/contracts";
import { asRecord, immutableCopy } from "@openclaw-enterprise/utils";
import {
  AuditAppendUnavailableError,
  DELETED_NAMESPACE_NAME_CONFLICT,
  DependencyUnavailableError,
  PersistedStateInvalidError,
  PostgresCommitOutcomeUnknownError,
  ResourceConflictError,
  ResourceStateConflictError,
  ScopeViolationError,
} from "../errors.ts";

import type { ConfigurationOwnership, ConfigurationRepository } from "../ports/configurations.ts";

import type { InstallationRepository } from "../ports/installations.ts";
import type { NamespaceRepository, PersistedNamespace } from "../ports/namespaces.ts";
import {
  PLUGIN_ARCHIVE_CONFLICT,
  PLUGIN_ID_CONFLICT,
  catalogRelease,
  type StoredPluginPackage,
  storePluginPackage,
  readPluginPackage,
  type PluginReleaseRepository,
} from "../ports/plugin-releases.ts";
import type { PlatformAuditSink } from "./platform-state.ts";
import type { PlatformReadView } from "../ports/platform-read-view.ts";
import type {
  PlatformStateStore,
  PlatformTransactionOptions,
} from "../ports/platform-state-store.ts";
import type { PlatformUnitOfWork } from "../ports/platform-unit-of-work.ts";
import type { TokenServiceInstance } from "../ports/token-service.ts";
import {
  PostgresWorkQueue,
  type AgentDeletionResultRow,
  type PostgresQueryClient,
  type PostgresWorkQueueOptions,
  type WorkAuditObservation,
} from "./postgres-work-queue.ts";

export type {
  GatewayRuntimeAuditGrant,
  PersistedNativeIAMPrincipalSeed,
  PersistedNativeIAMState,
  PostgresClient,
  PostgresPool,
  ReceiptAuditDetails,
  ReceiptAuditObserver,
  ReceiptAuditScope,
};

export interface PostgresPlatformStateOptions {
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
  readonly joinNestedReads: boolean;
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
      readonly joinNestedReads?: boolean;
      readonly work: (state: PlatformUnitOfWork, context: TransactionContext) => Promise<T>;
    };

const SNAPSHOT_BEGIN = "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY";
const TRANSACTION_BEGIN = {
  read: SNAPSHOT_BEGIN,
  "read-context": SNAPSHOT_BEGIN,
  write: "BEGIN",
  "read-committed": "BEGIN ISOLATION LEVEL READ COMMITTED",
} as const;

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

export class PostgresPlatformState implements PlatformStateStore {
  readonly captureObserver: AuditCaptureObserver;
  readonly auditSink: PlatformAuditSink;
  readonly auditDelivery: BackgroundAuditDelivery;
  private readonly pool: PostgresPool;
  private readonly auditPool: PostgresPool;
  private readonly auditLifecycle: PostgresAuditLifecycle;
  private readonly runtimeAudit: ReturnType<typeof postgresRuntimeAudit>;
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

  auditCleanupHealth() {
    return this.auditLifecycle.health();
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
      return current.lifetime.run(() =>
        readNativeIAMState(current, () => this.currentInstallation(current), installationId),
      );
    }
    return this.execute({
      mode: "read-context",
      work: async (context) => {
        const installation = await this.currentInstallation(context);
        if (installation === undefined && this.bootstrapNativeIAM !== undefined) {
          return this.bootstrapNativeIAM;
        }
        return readNativeIAMState(context, () => this.currentInstallation(context), installationId);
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
    return context.lifetime.run(() =>
      readNativeIAMState(context, () => this.currentInstallation(context), installationId),
    );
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
      await insertIAMState(context.client, state);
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
    return insertNativeIAMPrincipal(context.client, () => this.currentInstallation(context), seed);
  }

  async addLocalGroupMemberships(
    unit: PlatformUnitOfWork,
    principalId: string,
    groupIds: readonly string[],
  ): Promise<readonly string[]> {
    const context = this.contexts.get(unit);
    if (context === undefined) {
      throw new DependencyUnavailableError("The platform transaction is unavailable.");
    }
    return addLocalGroupMemberships(context.client, principalId, groupIds);
  }

  async removeLocalGroupMemberships(
    unit: PlatformUnitOfWork,
    principalId: string,
    groupIds: readonly string[],
  ): Promise<readonly string[]> {
    const context = this.contexts.get(unit);
    if (context === undefined) {
      throw new DependencyUnavailableError("The platform transaction is unavailable.");
    }
    return removeLocalGroupMemberships(context.client, principalId, groupIds);
  }

  async close(): Promise<void> {
    const deadline = Date.now() + 1_000;
    this.auditLifecycle.close();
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
    const current = this.currentTransaction.getStore();
    if (current?.joinNestedReads) {
      return current.lifetime.run(() =>
        work(createPlatformReadView(this.repositories(current), current.lifetime)),
      );
    }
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
  async transactReadCommitted<T>(
    work: (state: PlatformUnitOfWork) => Promise<T>,
    options?: { readonly joinNestedReads: boolean },
  ): Promise<T> {
    return this.execute({
      mode: "read-committed",
      joinNestedReads: options?.joinNestedReads === true,
      work: async (state) => work(state),
    });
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

  auditOtlpOutbox(installationId: string, destinationId: string) {
    const outbox = createPostgresAuditOtlp(this.pool, installationId, destinationId);
    const prepare = async <T>(
      claim: AuditOtlpClaim,
      ids: readonly string[],
      authorize: () => Promise<boolean>,
      selectPayload: (
        events: readonly AuditOtlpEvent[],
      ) => AuditOtlpPreparedSelection<T> | undefined,
    ): Promise<AuditOtlpPrepareResult<T>> => {
      if (ids.length === 0) {
        return { status: "cancelled" };
      }
      let lockContended = false;
      try {
        return await this.transactWithNativeIAMAuthority(installationId, "read", async (unit) => {
          const query = this.queryInTransaction.bind(this, unit);
          const { namespaceId, agentId, principalId } = claim;
          try {
            await boundAgentAuditTransaction(query);
            // Stop disabled or SCIM-deprovisioned human accounts from authorizing OTLP export.
            if (!(await unit.installations.holdPrincipalAccount(principalId))) {
              return { status: "cancelled" };
            }
            const held = await holdAgentAuditResource(
              query,
              installationId,
              namespaceId,
              agentId,
              "evidence",
            );
            if (!held) {
              const deleting = await query(
                `SELECT 1 FROM occ.agents
                   WHERE namespace_id = $1 AND id = $2 AND status = 'deleting'`,
                [namespaceId, agentId],
              );
              return deleting.rowCount === 1 ? { status: "deferred" } : { status: "cancelled" };
            }
            if (
              (await agentAuditHistoryCoverage(query, namespaceId, agentId)) ===
                "legacy_incomplete" ||
              !(await authorize())
            ) {
              return { status: "cancelled" };
            }
            // Acquire the shared metadata retention lock before reading policy or updating the outbox.
            await query("SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))", [
              `occ-audit-metadata-retention:${installationId}`,
            ]);
            return await prepareAuditOtlp(query, claim, destinationId, ids, selectPayload);
          } catch (error) {
            const code =
              error instanceof Error && "code" in error && typeof error.code === "string"
                ? error.code
                : undefined;
            if (code === "55P03" || code === "57014") {
              lockContended = true;
            }
            throw error;
          }
        });
      } catch (error) {
        if (
          lockContended ||
          (error instanceof DependencyUnavailableError &&
            error.message === "The platform persistence lock timeout expired.")
        ) {
          return { status: "deferred" };
        }
        throw error;
      }
    };
    return { ...outbox, prepare };
  }

  async holdNativeIAMPolicyForRead(unit: PlatformUnitOfWork, installationId: string) {
    await this.queryInTransaction(unit, "SELECT occ.hold_agent_audit_policy($1)", [installationId]);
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
    const assertUsable = () => {
      if (transportError !== undefined) {
        throw transportError;
      }
      if (abandoned) {
        throw queryTimeoutFailure();
      }
    };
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
      assertUsable();
      try {
        await client.query(TRANSACTION_BEGIN[transaction.mode]);
      } catch (error) {
        // A BEGIN abandoned by a client query timeout may still be in flight on this
        // connection; every later statement would queue behind it. Never reuse it.
        discard = true;
        throw error;
      }
      started = true;
      assertUsable();
      const runStatement = async <T>(query: () => Promise<T>): Promise<T> => {
        // Counted before anything can fail: a cached policy must not outlive a write
        // that was issued, even one whose outcome is unknown.
        context.statements += 1;
        lifetime.assertActive();
        assertUsable();
        let result: T;
        try {
          result = await query();
        } catch (error) {
          abandoned ||= queryAbandonedByClient(error);
          throw error;
        }
        lifetime.assertActive();
        assertUsable();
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
        joinNestedReads:
          transaction.mode === "read-committed" && transaction.joinNestedReads === true,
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
      // A caught failure or one observed only while draining still prevents COMMIT.
      assertUsable();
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
      discard ||= committing;
      await lifetime.finish();
      // An uncertain COMMIT, broken transport or abandoned statement must not be queried again.
      if (started && !committing && transportError === undefined && !abandoned) {
        try {
          // Never pool a client without confirmation that its transaction ended.
          const reply: unknown = await client.query("ROLLBACK");
          if ((reply as { command?: unknown } | null)?.command !== "ROLLBACK") {
            discard = true;
          }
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
        // Draining can abandon a statement after the transaction callback has failed.
        client.release(discard || transportError !== undefined || abandoned);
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
      getBootstrapActor: async () => {
        const result = await client.query(
          "SELECT actor_id FROM occ.audit_events WHERE kind = 'bootstrap' AND resource_kind = 'installation' ORDER BY occurred_at, id LIMIT 1",
        );
        const row = decodeQueryRows(result)[0];
        return row === undefined ? undefined : text(row, "actor_id");
      },
      getAgentSystemPrompt: async () => {
        const installation = await this.currentInstallation(context);
        if (installation === undefined) {
          return undefined;
        }
        const result = await client.query(
          `SELECT installation_id, version, template, updated_at, updated_by
           FROM occ.installation_agent_system_prompt WHERE installation_id = $1`,
          [installation.id],
        );
        const row = decodeQueryRows(result)[0];
        if (row === undefined) {
          return undefined;
        }
        return immutableCopy({
          installationId: text(row, "installation_id"),
          version: Number(row.version),
          // Empty text disables the addition. NULL selects the built-in template.
          template: row.template as string | null,
          updatedAt: timestamp(row, "updated_at"),
          updatedBy: text(row, "updated_by"),
        });
      },
      saveAgentSystemPrompt: async (prompt, expectedVersion) => {
        await this.requireInstallation(context, prompt.installationId);
        const values = [
          prompt.installationId,
          prompt.version,
          prompt.template,
          prompt.updatedAt,
          prompt.updatedBy,
        ];
        const result =
          expectedVersion === 0
            ? await client.query(
                `INSERT INTO occ.installation_agent_system_prompt
                   (installation_id, version, template, updated_at, updated_by)
                 SELECT $1, $2, $3, $4, $5 WHERE $2::integer = 1
                 ON CONFLICT (installation_id) DO NOTHING`,
                values,
              )
            : await client.query(
                `UPDATE occ.installation_agent_system_prompt
                 SET version = $2, template = $3, updated_at = $4, updated_by = $5
                 WHERE installation_id = $1 AND version = $6 AND $2::integer = $6::integer + 1`,
                [...values, expectedVersion],
              );
        return result.rowCount === 1 ? immutableCopy(prompt) : undefined;
      },
      holdSandboxNetworkPolicyCeiling: async (mode) => {
        await client.query(
          mode === "shared"
            ? "SELECT pg_advisory_xact_lock_shared(hashtextextended('occ.installation.sandbox-network-policy-ceiling', 0))"
            : "SELECT pg_advisory_xact_lock(hashtextextended('occ.installation.sandbox-network-policy-ceiling', 0))",
        );
      },
      getSandboxNetworkPolicyCeiling: async () => {
        const installation = await this.currentInstallation(context);
        if (installation === undefined) {
          return undefined;
        }
        const result = await client.query(
          "SELECT installation_id, version, rules, updated_at, updated_by FROM occ.installation_network_policy_ceiling WHERE installation_id = $1",
          [installation.id],
        );
        const row = decodeQueryRows(result)[0];
        if (row === undefined) {
          return undefined;
        }
        return immutableCopy({
          installationId: text(row, "installation_id"),
          version: Number(row.version),
          rules: row.rules as InstallationSandboxNetworkPolicyCeiling["rules"],
          updatedAt: timestamp(row, "updated_at"),
          updatedBy: text(row, "updated_by"),
        });
      },
      saveSandboxNetworkPolicyCeiling: async (ceiling, expectedVersion) => {
        await this.requireInstallation(context, ceiling.installationId);
        const result = await client.query(
          `INSERT INTO occ.installation_network_policy_ceiling (installation_id, version, rules, updated_at, updated_by)
          SELECT $1, $2, $3::jsonb, $4, $5 WHERE $6::integer = 0
          ON CONFLICT (installation_id) DO NOTHING RETURNING installation_id`,
          [
            ceiling.installationId,
            ceiling.version,
            JSON.stringify(ceiling.rules),
            ceiling.updatedAt,
            ceiling.updatedBy,
            expectedVersion,
          ],
        );
        if (expectedVersion === 0) {
          return result.rowCount === 1 ? immutableCopy(ceiling) : undefined;
        }
        const updated = await client.query(
          `UPDATE occ.installation_network_policy_ceiling SET version = $2, rules = $3::jsonb, updated_at = $4, updated_by = $5
          WHERE installation_id = $1 AND version = $6 AND $2::integer = $6::integer + 1 RETURNING installation_id`,
          [
            ceiling.installationId,
            ceiling.version,
            JSON.stringify(ceiling.rules),
            ceiling.updatedAt,
            ceiling.updatedBy,
            expectedVersion,
          ],
        );
        return updated.rowCount === 1 ? immutableCopy(ceiling) : undefined;
      },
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
          await insertIAMState(context.client, this.bootstrapNativeIAM);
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
      consumeAgentInteractCheck: async () => {
        const installation = await this.requireInitialized(context);
        const result = await client.query(
          `UPDATE occ.installation SET agent_interact_pending = false
           WHERE id = $1 AND agent_interact_pending`,
          [installation.id],
        );
        return result.rowCount === 1;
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
               FOR NO KEY UPDATE`,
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
               FROM occ.namespaces WHERE id = $1 AND status = 'deleting' FOR NO KEY UPDATE`,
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
      findPinned: async (namespaceId, digest) => {
        const result = await client.query(
          `SELECT document - 'presentation' AS document FROM occ.plugin_releases
           WHERE digest = $2 AND (namespace_id = $1 OR namespace_id IS NULL)
           ORDER BY namespace_id NULLS LAST LIMIT 1`,
          [namespaceId, digest],
        );
        const row = decodeQueryRows(result)[0];
        if (!row) {
          return undefined;
        }
        // Pins from before catalog summaries already contain the complete package.
        const document = row.document as StoredPluginPackage | InspectedPluginPackage;
        return "summary" in document ? readPluginPackage(document) : document;
      },
      list: async (namespaceId, ids, includeSource = false) => {
        const rows = decodeQueryRows(
          await client.query(
            `SELECT DISTINCT ON (document#>>'{summary,id}') document->'summary' AS summary,
                    CASE WHEN $3 THEN document->>'format' END AS format,
                    CASE WHEN $3 THEN document#>>'{presentation,sourceUrl}' END AS source_url
               FROM occ.plugin_releases
              WHERE published AND (namespace_id = $1 OR namespace_id IS NULL)
                AND ($2::text[] IS NULL OR document#>>'{summary,id}' = ANY($2))
              ORDER BY document#>>'{summary,id}', namespace_id NULLS LAST`,
            [namespaceId, ids ?? null, includeSource],
          ),
        );
        return rows.map((row) => {
          const summary = row.summary as PluginRelease;
          return includeSource ? catalogRelease(summary, row.format, row.source_url) : summary;
        });
      },
      listScope: async (namespaceId) => {
        const result = await client.query(
          `SELECT document->'summary' AS summary, document->>'format' AS format,
                  document#>>'{presentation,sourceUrl}' AS source_url,
                  COALESCE(document#>>'{presentation,logo}', document#>>'{presentation,logoDark}') AS logo
             FROM occ.plugin_releases
            WHERE published AND namespace_id IS NOT DISTINCT FROM $1
            ORDER BY document#>>'{summary,name}', digest`,
          [namespaceId],
        );
        return decodeQueryRows(result).map((row) =>
          catalogRelease(row.summary as PluginRelease, row.format, row.source_url, row.logo),
        );
      },
      findPublished: async (namespaceId, pluginId) => {
        const result = await client.query(
          `SELECT document FROM occ.plugin_releases
           WHERE namespace_id IS NOT DISTINCT FROM $1 AND document#>>'{summary,id}' = $2 AND published`,
          [namespaceId, pluginId],
        );
        const row = decodeQueryRows(result)[0];
        return row && readPluginPackage(row.document as StoredPluginPackage);
      },
      publish: async (namespaceId, actorId, release) => {
        const document = storePluginPackage(release);
        const { summary } = document;
        // Installation publications overlap every Namespace, so serialize by release ID across scopes.
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
          "plugin_release:" + summary.id,
        ]);
        const found = await client.query(
          `SELECT digest, published, document->>'archiveSha256' AS archive
             FROM occ.plugin_releases
            WHERE (document#>>'{summary,id}' = $1 AND digest <> $2
                   AND ((published AND ($3::text IS NULL OR namespace_id IS NULL OR namespace_id = $3))
                        OR (document#>>'{summary,version}' IS NOT NULL AND namespace_id IS NOT DISTINCT FROM $3)))
               OR (digest = $2 AND namespace_id IS NOT DISTINCT FROM $3)`,
          [summary.id, release.digest, namespaceId],
        );
        for (const row of decodeQueryRows(found)) {
          if (row.digest !== release.digest) {
            throw new ResourceStateConflictError(PLUGIN_ID_CONFLICT);
          }
          if (row.archive !== release.archiveSha256) {
            throw new ResourceStateConflictError(PLUGIN_ARCHIVE_CONFLICT);
          }
          if (row.published) {
            return false;
          }
        }
        await client.query(
          `INSERT INTO occ.plugin_releases (namespace_id, digest, actor_id, document) VALUES ($1, $2, $3, $4::jsonb)
           ON CONFLICT (namespace_id, digest) DO UPDATE SET published = true`,
          [namespaceId, release.digest, actorId, JSON.stringify(document)],
        );
        return true;
      },
      unpublish: async (namespaceId, digest) => {
        const result = await client.query(
          `UPDATE occ.plugin_releases SET published = false
           WHERE namespace_id IS NOT DISTINCT FROM $1 AND digest = $2 AND published`,
          [namespaceId, digest],
        );
        return result.rowCount === 1;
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

    const credentialSources = postgresCredentialSources(client, {
      requireInitialized: () => this.requireInitialized(context),
      lockNamespace: namespaces.lockNamespace,
    });

    const serviceAccounts = postgresServiceAccounts(client, {
      requireInitialized: () => this.requireInitialized(context),
      lockNamespace: namespaces.lockNamespace,
    });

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

    const iamPolicy = postgresIAMPolicy(client, {
      requireInitialized: () => this.requireInitialized(context),
      lockNamespace: namespaces.lockNamespace,
    });

    return {
      installations,
      namespaces,
      configurations,
      oauthCredentials: postgresOAuthCredentials(client),
      modelProviders: postgresModelProviders(client, () => this.requireInitialized(context)),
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
}
