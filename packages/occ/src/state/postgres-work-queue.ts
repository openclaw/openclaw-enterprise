import {
  REPOSITORY_CLEANUP_FORMATS,
  REPOSITORY_CLEANUP_KEY_PREFIX,
  REPOSITORY_CLEANUP_KEY_SEPARATOR,
  REPOSITORY_CLEANUP_KEY_TAIL_PATTERN,
  REVISION_ID_PATTERN,
  repositoryCleanupWorkKey,
  repositoryRemovalWorkKey,
} from "../repository-withdrawal.ts";
import { isPositiveSafeInteger } from "@openclaw-enterprise/utils";
import {
  CONTROLLER_WORK_AUDIT_ACTIONS,
  type ReleasedGatewayInspection,
  type AuthorizationEvidence,
} from "@openclaw-enterprise/contracts";
import { randomUUID } from "node:crypto";
import {
  CREDENTIAL_WITHDRAWAL_TARGET,
  nonempty,
  type AgentWorkTarget,
  type ClaimedWork,
  type ControllerWork,
  type ControllerWorkKind,
  type ControllerWorkState,
} from "../controller-work.ts";
import {
  ResourceConflictError,
  ResourceStateConflictError,
  ScopeViolationError,
  WorkClaimLostError,
} from "../errors.ts";
import { validateFailureData, validateSuccessResultData } from "../controller-work-result.ts";
import type { ControllerWorkAttempt, ControllerWorkLookup, WorkClaim } from "../controller-work.ts";
import type {
  DeferredWork,
  EnqueueWork,
  PermanentFailure,
  RetryableFailure,
  WorkResult,
} from "../controller-work.ts";

export {
  isRepositoryCleanupWork,
  isRepositoryExpiryCleanupWork,
  isRepositoryRuntimeRetirementWork,
  repositoryCleanupRevisionId,
} from "../repository-withdrawal.ts";
export { WorkClaimLostError } from "../errors.ts";
export type { ClaimedWork, ControllerWork, ControllerWorkState } from "../controller-work.ts";
export type {
  EnqueueWork,
  PermanentFailure,
  RetryableFailure,
  WorkResult,
} from "../controller-work.ts";
import type { RepositoryRevisionOwner } from "../ports/repository-sessions.ts";

export interface PostgresQueryClient {
  query(
    text: string,
    values?: readonly unknown[],
  ): Promise<{ rows: unknown[]; rowCount: number | null }>;
}

/** Rows returned by the deletion's business DELETE/INSERT statements. Format evidence only after commit. */
export interface AgentDeletionResultRow {
  readonly completed: boolean | null;
  readonly binding_id: string | null;
  readonly identity_subject_id: string | null;
  readonly group_subject_id: string | null;
  readonly role_id: string | null;
  readonly binding_resource_kind: string | null;
  readonly binding_resource_id: string | null;
  readonly restriction_id: string | null;
  readonly restriction_namespace_id: string | null;
  readonly restriction_action: string | null;
  readonly restriction_resource_kind: string | null;
  readonly restriction_resource_id: string | null;
  readonly restriction_effect: string | null;
  readonly deleted_at: Date | null;
  readonly deleted_by_actor_id: string | null;
  readonly audit_disposition: string | null;
}

export interface ClaimRequest {
  readonly claimToken?: string;
  /** Assign an audit correlation identity to the claim. */
  readonly recordAudit?: boolean;
}

export interface RecoveryRequest {
  readonly limit?: number;
}

export interface RecoverySummary {
  /** Expired claims this pass recovered. */
  readonly recovered: number;
  /** Work queued again: recovered claims, and queued work at its limit given one more attempt. */
  readonly requeued: number;
  /** Work this pass failed permanently, from expired claims or queued exhaustion. */
  readonly failedPermanent: number;
  /** Queued work at its attempt limit that this pass failed permanently. */
  readonly exhaustedQueued: number;
  /** The work this pass failed permanently, for follow-up the worker owns. */
  readonly failed: readonly ControllerWork[];
}

export interface PostgresWorkQueueOptions {
  readonly maxAttempts?: number;
  readonly leaseDurationMs?: number;
  readonly claimRaceRetries?: number;
  readonly random?: () => number;
  readonly workKind?: "all" | "namespace";
  readonly controlPlaneAuditEnabled?: boolean;
  readonly observeAudit?: (observation: WorkAuditObservation) => void;
  /**
   * Selected staged Credential Proxy driver identity (`id`, `implementation`) that requires
   * runtime retirement when a staged binding is withdrawn. When set, stale-lease and
   * exhausted-queued recovery acquires Namespace and Agent locks first in an explicit
   * READ COMMITTED transaction, then reads pending withdrawals on a fresh snapshot so an
   * activation-blocked published `:reconcile` fails `CREDENTIAL_WITHDRAWN` and transfers
   * terminal-runtime retirement atomically.
   */
  readonly stagedRetirementDriver?: Readonly<{
    readonly id: string;
    readonly implementation: string;
  }>;
}

export interface WorkAuditObservation {
  readonly provisioningAgentId?: string;
  readonly work: ControllerWork;
  readonly action: string;
  readonly outcome: "success" | "failure";
  readonly reasonCode: string;
  readonly id?: string;
  readonly requestId?: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

interface PostgresPoolLike extends PostgresQueryClient {
  connect(): Promise<PostgresQueryClient & { release(destroy?: boolean): void }>;
}

function isPoolLike(client: PostgresQueryClient): client is PostgresPoolLike {
  const candidate = client as {
    connect?: unknown;
    release?: unknown;
    end?: unknown;
    totalCount?: unknown;
  };
  return (
    typeof candidate.connect === "function" &&
    typeof candidate.release !== "function" &&
    (typeof candidate.totalCount === "number" || typeof candidate.end !== "function")
  );
}

interface WorkRow {
  readonly work_kind: ControllerWorkKind | null;
  readonly backup_version: string | null;
  readonly gateway_image_digest: string | null;
  readonly gateway_package_version: string | null;
  readonly gateway_version_started: boolean;
  readonly gateway_creation_resolved: boolean;
  readonly gateway_creation_receipt: string | null;
  readonly idempotency_key: string;
  readonly namespace_id: string;
  readonly agent_id: string | null;
  readonly revision_id: string | null;
  readonly actor_id: string;
  readonly namespace_target: "ready" | "deleted" | null;
  readonly agent_target: AgentWorkTarget | null;
  readonly state: ControllerWorkState;
  readonly available_at: Date | string;
  readonly attempt_count: number;
  readonly claim_token: string | null;
  readonly audit_attempt_id: string | null;
  readonly provisioning_agent_id?: string | null;
  readonly lease_expires_at: Date | string | null;
  readonly lease_active?: boolean;
  readonly age_ms?: number;
  readonly completed_at: Date | string | null;
  readonly reason_code: string | null;
  readonly result_data: Record<string, unknown> | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

/** The work's age on PostgreSQL's clock, for a claim or renewal to return. */
const CLAIM_AGE_SQL = (alias: string) =>
  `GREATEST(0, EXTRACT(EPOCH FROM clock_timestamp() - ${alias}.created_at) * 1000)::double precision AS age_ms`;

// Provisioning work always targets the Namespace. Capture its checkpoint owner in
// the transition statement so a later checkpoint or deletion cannot retarget the event.
const provisioningAuditAgentSql = (work: string) =>
  `CASE WHEN ${work}.work_kind = 'provisioning' THEN (
    SELECT provisioning.agent_id FROM occ.agent_provisioning_work AS provisioning
    WHERE provisioning.work_id = ${work}.idempotency_key
      AND provisioning.namespace_id = ${work}.namespace_id
      AND provisioning.actor_id = ${work}.actor_id
  ) END AS provisioning_agent_id`;

const MAX_BACKOFF_MS = 300_000;
export const PENDING_WORK_PREDICATE = "state IN ('queued', 'claimed')";
const INITIAL_BACKOFF_MS = 1_000;
const DEFAULT_MAX_ATTEMPTS = 10;
const DEFAULT_LEASE_DURATION_MS = 60_000;
const DEFAULT_RECOVERY_LIMIT = 100;
const MAX_RECOVERY_LIMIT = 1_000;
const CLAIM_RACE_CODES = new Set(["23505", "40001", "40P01"]);
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAINTENANCE_KEY = new RegExp(
  `^agent_revision:(${REVISION_ID_PATTERN}):maintenance:(0|[1-9][0-9]*)$`,
);
const REVISION_RECONCILE_KEY = new RegExp(`^agent_revision:${REVISION_ID_PATTERN}:reconcile$`);
/** Recovery evidence that a published deployment got its one extra attempt. */
const ACTIVE_REVISION_RECOVERY = "ACTIVE_REVISION_RECOVERY";
/** Recovery evidence that a deployment with a started predecessor stop got its one extra attempt. */
const PREDECESSOR_STOP_RECOVERY = "PREDECESSOR_STOP_RECOVERY";

function backoffDelayMsSql(
  attemptCount: string,
  maximum: string,
  initial: string,
  jitter: string,
): string {
  return `LEAST(${maximum}::double precision,
    ${initial}::double precision * POWER(2::double precision,
      LEAST(GREATEST(${attemptCount} - 1, 0), 30))) * ${jitter}::double precision`;
}

// Only the trusted revision alias varies; key fragments come from the fixed formats.
function repositoryWithdrawalKeySql(
  revision: string,
  purpose: "expiry" | "removal" | "terminal-runtime",
): string {
  const id = `${revision}.revision_id`;
  const format = REPOSITORY_CLEANUP_FORMATS[purpose];
  const prefix = `'${REPOSITORY_CLEANUP_KEY_PREFIX}' || ${id} || '${REPOSITORY_CLEANUP_KEY_SEPARATOR}'`;
  const suffix = format.suffix ? `'${format.suffix}' || ` : "";
  const input = format.hashPrefix ? `'${format.hashPrefix}' || ${id}` : id;
  return `${prefix} || ${suffix}encode(sha256(convert_to(${input}, 'UTF8')), 'hex')`;
}

/**
 * The irrevocable Git-only withdrawal owned by this revision, including a standing approval
 * removed before its first deadline. Terminal retirement always wins. Both rows keep the
 * established cleanup key grammar; only an owned transfer can enqueue them.
 */
export function repositoryWithdrawalStateSql(revision: string): string {
  const id = `${revision}.revision_id`;
  const expiry = repositoryWithdrawalKeySql(revision, "expiry");
  const removal = repositoryWithdrawalKeySql(revision, "removal");
  const retirement = repositoryWithdrawalKeySql(revision, "terminal-runtime");
  const retirementSuffix = REPOSITORY_CLEANUP_FORMATS["terminal-runtime"].suffix;
  return `(SELECT CASE WHEN cleanup.idempotency_key LIKE '%:${retirementSuffix}%' THEN 'retiring'
      WHEN cleanup.idempotency_key = ${removal} THEN 'removal'
      ELSE 'expiry' END AS withdrawal
    FROM occ.controller_work cleanup
    WHERE (cleanup.namespace_id, cleanup.agent_id, cleanup.revision_id) =
          (${revision}.namespace_id, ${revision}.agent_id, ${id})
      AND cleanup.agent_target IS NULL AND cleanup.namespace_target IS NULL
      AND cleanup.idempotency_key IN (
        ${expiry},
        ${removal},
        ${retirement})
    ORDER BY withdrawal DESC LIMIT 1)`;
}

function withdrawnStandingMaintenanceSql(source: string): string {
  return `((revision.admitted_spec->'repository_credentials') ? 'standingApprovalId'
    AND ${source}.idempotency_key ~
      ('^agent_revision:' || revision.id || ':maintenance:(0|[1-9][0-9]*)$')
    AND ${repositoryWithdrawalStateSql(source)} = 'expiry')`;
}

// Release-only work must remain claimable even if the final attempt crashes.
function durableCleanupSql(alias: string): string {
  // Ordinary queue operations also run while preparing an upgrade, before the
  // version columns exist. Only inspect those fields on a version-check row.
  return `(CASE WHEN ${alias}.work_kind = 'gateway_version' THEN
      to_jsonb(${alias}) @> '{"gateway_version_started":true}'::jsonb
      AND NOT (to_jsonb(${alias}) @> '{"gateway_creation_resolved":true,"gateway_creation_receipt":null}'::jsonb)
    ELSE false END OR ${repositoryCleanupSql(alias)} OR
    (${alias}.agent_target IS NOT DISTINCT FROM '${CREDENTIAL_WITHDRAWAL_TARGET}'
      AND starts_with(${alias}.idempotency_key, 'agent_revision:' || ${alias}.revision_id ||
        ':reconcile:${CREDENTIAL_WITHDRAWAL_TARGET}:platform-')))`;
}

export function repositoryCleanupSql(alias: string): string {
  return `(${alias}.namespace_target IS NULL AND ${alias}.agent_target IS NULL
    AND (
      (${alias}.agent_id IS NOT NULL
        AND ${alias}.revision_id IS NOT NULL
        AND ${alias}.revision_id ~ '^${REVISION_ID_PATTERN}$'
        AND ${alias}.idempotency_key ~
          ('^${REPOSITORY_CLEANUP_KEY_PREFIX}' || ${alias}.revision_id || '${REPOSITORY_CLEANUP_KEY_TAIL_PATTERN}'))
      OR (${alias}.agent_id IS NULL
        AND ${alias}.revision_id IS NULL
        AND ${alias}.idempotency_key ~
          '^${REPOSITORY_CLEANUP_KEY_PREFIX}${REVISION_ID_PATTERN}${REPOSITORY_CLEANUP_KEY_TAIL_PATTERN}')
    ))`;
}

// Keep the creating source actor for audit attribution. Only lifecycle columns
// are writable by occ_app; an owner collision must roll back the transfer.
const CLEANUP_REUSABLE_OWNER_SQL = `(controller_work.namespace_id = EXCLUDED.namespace_id
  AND controller_work.agent_id = EXCLUDED.agent_id
  AND controller_work.revision_id = EXCLUDED.revision_id
  AND controller_work.namespace_target IS NULL
  AND controller_work.agent_target IS NULL
  AND controller_work.state <> 'failed_permanent')`;
const CLEANUP_CONFLICT_SQL = `
  ON CONFLICT (idempotency_key) DO UPDATE
  SET attempt_count = CASE WHEN ${CLEANUP_REUSABLE_OWNER_SQL}
        THEN controller_work.attempt_count ELSE -1 END,
      state = 'queued', completed_at = NULL, reason_code = NULL, result_data = NULL,
      available_at = clock_timestamp(), updated_at = clock_timestamp()
  WHERE controller_work.state = 'succeeded' OR ${CLEANUP_REUSABLE_OWNER_SQL} IS NOT TRUE`;

const TERMINAL_REPOSITORY_CLEANUP_OWNERSHIP_SQL = `OR (source.agent_target = 'stopped' AND source.revision_id IS NULL
          AND source.agent_id = revision.agent_id AND revision.admitted_at <= source.created_at)
        OR (source.agent_target = 'deleted' AND source.revision_id IS NULL
          AND source.agent_id = revision.agent_id AND agent.status = 'deleting'
          AND agent.desired_runtime_state = 'stopped' AND revision.admitted_at <= source.created_at)
        OR (source.namespace_target = 'deleted' AND source.agent_id IS NULL
          AND source.revision_id IS NULL AND namespace.status = 'deleting'
          AND revision.admitted_at <= source.created_at)`;

function transferRepositoryCleanupSql(
  continuingRevision = "false",
  mayHaveReachedRepositoryDeadline = "false",
  withdrawnStagedActivation = "false",
): string {
  return `
    cleanup_sources AS MATERIALIZED (
      SELECT * FROM transitioned AS source
      WHERE source.state = 'failed_permanent'
        AND NOT ${repositoryCleanupSql("source")}
        AND NOT (${continuingRevision})
    ), cleanup_namespaces AS MATERIALIZED (
      SELECT namespace.id, namespace.status
      FROM occ.namespaces AS namespace
      WHERE EXISTS (
        SELECT 1 FROM cleanup_sources AS source WHERE source.namespace_id = namespace.id
      )
      ORDER BY namespace.id
      FOR NO KEY UPDATE OF namespace
    ), cleanup_agents AS MATERIALIZED (
      SELECT agent.namespace_id, agent.id, agent.status, agent.desired_runtime_state, agent.active_revision_id
      FROM occ.agents AS agent
      JOIN cleanup_namespaces AS namespace ON namespace.id = agent.namespace_id
      WHERE EXISTS (
        SELECT 1 FROM cleanup_sources AS source
        WHERE source.namespace_id = agent.namespace_id
          AND (source.agent_id = agent.id OR source.namespace_target = 'deleted')
      )
      ORDER BY agent.namespace_id, agent.id
      FOR UPDATE OF agent
    ), cleanup_revisions AS MATERIALIZED (
      SELECT source.idempotency_key AS source_key, source.actor_id,
        revision.namespace_id, revision.agent_id, revision.id AS revision_id,
        -- Committed removal or expiry of this revision's maintenance can retain its runtime.
        -- Recovery has no observation: require the durable removal or database-clock deadline.
        -- Pending Stop owns runtime disposition; it cannot undo the active revision's removal.
        CASE WHEN source.revision_id = revision.id
          AND (${withdrawnStagedActivation})
        THEN 'retire'
        WHEN source.revision_id = revision.id
          AND revision.admitted_spec->'repository_credentials' IS NOT NULL THEN
          CASE WHEN namespace.status='ready' AND agent.status='active'
            AND agent.active_revision_id=revision.id
            AND ${repositoryWithdrawalStateSql("source")} = 'removal'
            THEN 'removal'
          WHEN (${mayHaveReachedRepositoryDeadline}) AND namespace.status = 'ready'
            AND agent.status = 'active' AND agent.desired_runtime_state = 'running'
            AND agent.active_revision_id = revision.id
            AND source.idempotency_key ~
              ('^agent_revision:' || revision.id || ':maintenance:(0|[1-9][0-9]*)$')
            AND (revision.admitted_spec #>> '{repository_credentials,deadlineWallMs}')::bigint <=
              EXTRACT(EPOCH FROM clock_timestamp()) * 1000
          THEN 'expiry' ELSE 'retire' END
        ELSE 'sessions' END AS cleanup_purpose,
        (source.revision_id IS NOT NULL OR
          (source.agent_target = 'stopped' AND agent.desired_runtime_state = 'stopped') OR
          (source.agent_target = 'deleted' AND agent.status = 'deleting'
            AND agent.desired_runtime_state = 'stopped'))
          AS close_live
      FROM cleanup_sources AS source
      JOIN occ.agent_revisions AS revision ON revision.namespace_id = source.namespace_id
      JOIN cleanup_agents AS agent
        ON agent.namespace_id = revision.namespace_id AND agent.id = revision.agent_id
      JOIN cleanup_namespaces AS namespace ON namespace.id = source.namespace_id
      -- Credential withdrawal work (agent_target = 'credentials_withdrawn', see
      -- CREDENTIAL_WITHDRAWAL_TARGET) leaves its active revision running, so it owns no cleanup.
      -- admitted_at and created_at are both on this database's clock (finding 1195).
      WHERE (source.revision_id = revision.id AND source.agent_id = revision.agent_id
          AND source.agent_target IS NULL)
        ${TERMINAL_REPOSITORY_CLEANUP_OWNERSHIP_SQL}
    ), locked_attempts AS MATERIALIZED (
      SELECT attempt.admission_id
      FROM occ.repository_session_attempts AS attempt
      WHERE EXISTS (
        SELECT 1 FROM cleanup_revisions AS revision
        WHERE attempt.namespace_id = revision.namespace_id
          AND attempt.agent_id = revision.agent_id AND attempt.revision_id = revision.revision_id
      )
      ORDER BY attempt.namespace_id, attempt.agent_id, attempt.revision_id, attempt.admission_id
      FOR UPDATE OF attempt
    ), closing_attempts AS (
      UPDATE occ.repository_session_attempts AS attempt
      SET phase = 'closing', updated_at = GREATEST(clock_timestamp(), attempt.updated_at)
      FROM cleanup_revisions AS revision
      WHERE revision.close_live
        AND attempt.namespace_id = revision.namespace_id
        AND attempt.agent_id = revision.agent_id AND attempt.revision_id = revision.revision_id
        AND attempt.admission_id IN (SELECT admission_id FROM locked_attempts)
        AND attempt.phase IN ('opening', 'open')
      RETURNING attempt.namespace_id, attempt.agent_id, attempt.revision_id
    ), cleanup_obligations AS (
      SELECT namespace_id, agent_id, revision_id FROM closing_attempts
      UNION
      SELECT attempt.namespace_id, attempt.agent_id, attempt.revision_id
      FROM occ.repository_session_attempts AS attempt
      JOIN cleanup_revisions AS revision
        ON attempt.namespace_id = revision.namespace_id AND attempt.agent_id = revision.agent_id
        AND attempt.revision_id = revision.revision_id
      WHERE attempt.phase IN ('closing', 'invalidated')
    ), cleanup_inserted AS (
      INSERT INTO occ.controller_work (
        idempotency_key, namespace_id, agent_id, revision_id, actor_id,
        namespace_target, agent_target, state, available_at, attempt_count, created_at, updated_at
      )
      SELECT DISTINCT ON (revision.namespace_id, revision.agent_id, revision.revision_id,
        revision.cleanup_purpose)
        '${REPOSITORY_CLEANUP_KEY_PREFIX}' || revision.revision_id || '${REPOSITORY_CLEANUP_KEY_SEPARATOR}' ||
          CASE WHEN revision.cleanup_purpose = 'retire' THEN '${REPOSITORY_CLEANUP_FORMATS["terminal-runtime"].suffix}' ELSE '' END ||
          encode(sha256(convert_to(
            CASE WHEN revision.cleanup_purpose = 'expiry' THEN '${REPOSITORY_CLEANUP_FORMATS.expiry.hashPrefix}'
              WHEN revision.cleanup_purpose = 'removal' THEN '${REPOSITORY_CLEANUP_FORMATS.removal.hashPrefix}' ELSE '' END ||
            revision.revision_id, 'UTF8')), 'hex'),
        revision.namespace_id, revision.agent_id, revision.revision_id, revision.actor_id,
        NULL, NULL, 'queued', statement_timestamp(), 0, statement_timestamp(), statement_timestamp()
      FROM cleanup_revisions AS revision
      LEFT JOIN cleanup_obligations AS obligation
        ON obligation.namespace_id = revision.namespace_id AND obligation.agent_id = revision.agent_id
        AND obligation.revision_id = revision.revision_id
      WHERE revision.cleanup_purpose <> 'sessions' OR obligation.revision_id IS NOT NULL
      ORDER BY revision.namespace_id, revision.agent_id, revision.revision_id,
        revision.cleanup_purpose, revision.source_key
      ${CLEANUP_CONFLICT_SQL}
      RETURNING *
    ),`;
}

// Recovery counterpart of fail(..., { continuingRevision: true }): an exhausted
// maintenance item of the active running revision whose worker lost its lease
// (crash or restart) must not retire that runtime or end its maintenance
// chain. The same holds for the revision's own deployment (`:reconcile`) when its
// worker lost the lease after publishing the active pointer: see
// RECOVERING_ACTIVATIONS_SQL. `candidates` holds locked work keys; `$2` is
// maxAttempts. Locks follow the cleanup transfer's order (Namespace, then Agent).
function continuingMaintenanceSql(
  candidates: string,
  driverIdParam?: string,
  driverImplParam?: string,
): string {
  const withdrawnCte =
    driverIdParam !== undefined && driverImplParam !== undefined
      ? `), withdrawn_staged_activations AS MATERIALIZED (
      SELECT source.idempotency_key
      FROM continuing_sources AS source
      JOIN continuing_agents AS agent
        ON agent.namespace_id = source.namespace_id AND agent.id = source.agent_id
        AND agent.active_revision_id = source.revision_id
      JOIN occ.agent_revisions AS revision
        ON revision.namespace_id = agent.namespace_id AND revision.agent_id = agent.id
        AND revision.id = agent.active_revision_id
      JOIN continuing_namespaces AS namespace ON namespace.id = agent.namespace_id
      WHERE ${driverIdParam}::text IS NOT NULL
        AND ${driverImplParam}::text IS NOT NULL
        AND source.idempotency_key = 'agent_revision:' || source.revision_id || ':reconcile'
        AND agent.desired_runtime_state = 'running'
        AND namespace.status = 'ready' AND namespace.deleted_at IS NULL
        AND revision.admitted_spec->'credential_deployment' IS NOT NULL
        AND revision.admitted_spec #>> '{credential_deployment,proxyDriverId}' = ${driverIdParam}::text
        AND revision.admitted_spec #>> '{credential_deployment,driver,id}' = ${driverIdParam}::text
        AND revision.admitted_spec #>> '{credential_deployment,driver,implementation}' = ${driverImplParam}::text
        AND jsonb_typeof(revision.admitted_spec->'credential_deployment'->'bindings') = 'array'
        AND EXISTS (
          SELECT 1
          FROM occ.credential_withdrawals AS withdrawal
          WHERE withdrawal.namespace_id = revision.namespace_id
            AND withdrawal.revision_id = revision.id
            AND withdrawal.state = 'pending'
            AND EXISTS (
              SELECT 1
              FROM jsonb_array_elements(revision.admitted_spec->'credential_deployment'->'bindings') AS binding
              WHERE binding #>> '{sourceRef,id}' = withdrawal.credential_source_id
            )
        )`
      : "";
  const excludeWithdrawn =
    driverIdParam !== undefined && driverImplParam !== undefined
      ? "\n        AND source.idempotency_key NOT IN (SELECT idempotency_key FROM withdrawn_staged_activations)"
      : "";
  return `
    continuing_sources AS MATERIALIZED (
      SELECT work.idempotency_key, work.namespace_id, work.agent_id, work.revision_id
      FROM occ.controller_work AS work
      JOIN ${candidates} AS candidate ON candidate.idempotency_key = work.idempotency_key
      WHERE work.attempt_count >= $2::integer
        AND work.namespace_target IS NULL AND work.agent_target IS NULL
        AND work.agent_id IS NOT NULL AND work.revision_id IS NOT NULL
        AND (work.idempotency_key ~
            ('^agent_revision:' || work.revision_id || ':maintenance:(0|[1-9][0-9]*)$')
          OR work.idempotency_key = 'agent_revision:' || work.revision_id || ':reconcile')
    ), continuing_namespaces AS MATERIALIZED (
      SELECT namespace.id, namespace.status, namespace.deleted_at
      FROM occ.namespaces AS namespace
      WHERE namespace.id IN (SELECT namespace_id FROM continuing_sources)
      ORDER BY namespace.id
      FOR NO KEY UPDATE OF namespace
    ), continuing_agents AS MATERIALIZED (
      SELECT agent.namespace_id, agent.id, agent.active_revision_id, agent.desired_runtime_state,
             agent.platform_state
      FROM occ.agents AS agent
      WHERE (agent.namespace_id, agent.id) IN (
        SELECT namespace_id, agent_id FROM continuing_sources
      )
      ORDER BY agent.namespace_id, agent.id
      FOR UPDATE OF agent
    ${withdrawnCte}
    ), continuing_maintenance AS MATERIALIZED (
      SELECT source.idempotency_key
      FROM continuing_sources AS source
      JOIN continuing_agents AS agent
        ON agent.namespace_id = source.namespace_id AND agent.id = source.agent_id
        AND agent.active_revision_id = source.revision_id
      JOIN occ.agent_revisions AS revision
        ON revision.namespace_id = agent.namespace_id AND revision.agent_id = agent.id
        AND revision.id = agent.active_revision_id
      JOIN continuing_namespaces AS namespace ON namespace.id = agent.namespace_id
      WHERE agent.desired_runtime_state = 'running'
        AND namespace.status = 'ready' AND namespace.deleted_at IS NULL${excludeWithdrawn}
        AND (revision.admitted_spec->'repository_credentials' IS NULL OR
          revision.admitted_spec #>> '{repository_credentials,authorization}' = 'credential_source' OR
          occ.repository_standing_execution_is_current(revision.admitted_spec->'repository_credentials',revision.namespace_id,revision.agent_id,revision.id) OR
          (revision.admitted_spec #>> '{repository_credentials,deadlineWallMs}')::bigint >
            EXTRACT(EPOCH FROM clock_timestamp()) * 1000 OR
          ${withdrawnStandingMaintenanceSql("source")})
    ),`;
}

// The original deployment can exhaust its budget outside Worker finalization.
// continuing_agents holds the exact owner lock. Record withdrawal and release
// in the same statement as failure. Publication alone does not prove activation.
// Only failure of the original deployment can transfer Platform cleanup here.
const RECOVER_PLATFORM_CANDIDATES_SQL = `
  failed_platform_candidates AS MATERIALIZED (
    SELECT work.namespace_id, work.agent_id, work.revision_id, work.actor_id
    FROM transitioned work
    JOIN continuing_agents owner ON owner.id=work.agent_id AND owner.namespace_id=work.namespace_id
    JOIN occ.agent_revisions rev ON rev.namespace_id=work.namespace_id
      AND rev.agent_id=work.agent_id AND rev.id=work.revision_id
    WHERE work.state='failed_permanent'
      AND work.idempotency_key='agent_revision:' || rev.id || ':reconcile'
      AND (rev.platform <> '[]'::jsonb OR
           (owner.active_revision_id = rev.id AND owner.platform_state->>'publishedDetach' = rev.id))
      AND NOT ((owner.platform_state->'withdrawn') ? rev.id)
  ), withdrawn_platform_agents AS (
    UPDATE occ.agents a SET platform_state=jsonb_set(a.platform_state,'{withdrawn}',
      (a.platform_state->'withdrawn') || failed.ids)
    FROM (SELECT namespace_id,agent_id,jsonb_agg(revision_id) AS ids
          FROM failed_platform_candidates GROUP BY namespace_id,agent_id) failed
    WHERE a.namespace_id=failed.namespace_id AND a.id=failed.agent_id
    RETURNING a.namespace_id,a.id
  ), platform_releases AS (
    INSERT INTO occ.controller_work
      (idempotency_key,namespace_id,agent_id,revision_id,actor_id,agent_target,state,
       available_at,attempt_count,created_at,updated_at)
    SELECT 'agent_revision:' || c.revision_id || ':reconcile:${CREDENTIAL_WITHDRAWAL_TARGET}:platform-recovery',
      c.namespace_id,c.agent_id,c.revision_id,c.actor_id,'${CREDENTIAL_WITHDRAWAL_TARGET}',
      'queued',clock_timestamp(),0,clock_timestamp(),clock_timestamp()
    FROM failed_platform_candidates c JOIN withdrawn_platform_agents a
      ON a.namespace_id=c.namespace_id AND a.id=c.agent_id
    ON CONFLICT (idempotency_key) DO NOTHING
  ),`;

// Enqueue the next maintenance bucket for each continued item, deferred by the
// maximum retry backoff (`delayParameter`, in milliseconds). The worker derives
// later buckets from this key, so the chain stays strictly increasing.
function continueMaintenanceSql(delayParameter: string): string {
  return `
    continued_maintenance AS (
      INSERT INTO occ.controller_work (
        idempotency_key, namespace_id, agent_id, revision_id, actor_id,
        namespace_target, agent_target, state, available_at, attempt_count, created_at, updated_at
      )
      SELECT 'agent_revision:' || source.revision_id || ':maintenance:' ||
          (substring(source.idempotency_key from ':maintenance:([0-9]+)$')::numeric + 1)::text,
        source.namespace_id, source.agent_id, source.revision_id, source.actor_id,
        NULL, NULL, 'queued',
        clock_timestamp() + ${delayParameter}::double precision * interval '1 millisecond',
        0, clock_timestamp(), clock_timestamp()
      FROM transitioned AS source
      WHERE source.state = 'failed_permanent'
        AND source.idempotency_key ~ ':maintenance:(0|[1-9][0-9]*)$'
        AND source.idempotency_key IN (SELECT idempotency_key FROM continuing_maintenance)
      ON CONFLICT (idempotency_key) DO NOTHING
      RETURNING *
    ),`;
}

const CONTINUING_MAINTENANCE_SOURCE_SQL =
  "source.idempotency_key IN (SELECT idempotency_key FROM continuing_maintenance)";
const WITHDRAWN_STAGED_ACTIVATION_SOURCE_SQL =
  "source.idempotency_key IN (SELECT idempotency_key FROM withdrawn_staged_activations)";

// A deployment whose worker lost its lease on the last counted attempt after publishing the
// active pointer has an active, running revision but has not activated it, retired its
// predecessors, or completed. Failing it would report a failed deployment for the active
// revision. Recovery instead requeues it once with one more attempt, so a worker finishes it
// through the already-active path; ACTIVE_REVISION_RECOVERY evidence bounds this to once per
// deployment. Another loss fails the claim. A Platform activation or detach
// that never completed also transfers its exact cleanup obligation.
// Requires continuingMaintenanceSql; the evidence lookup matches audit_events_work_attempt_idx.
const RECOVERING_ACTIVATIONS_SQL = `
    recovering_activations AS MATERIALIZED (
      SELECT work.idempotency_key
      FROM occ.controller_work AS work
      JOIN continuing_maintenance AS continuing
        ON continuing.idempotency_key = work.idempotency_key
      WHERE work.idempotency_key = 'agent_revision:' || work.revision_id || ':reconcile'
        AND NOT EXISTS (SELECT 1 FROM occ.controller_work_progress AS prior
          WHERE prior.work_id = work.idempotency_key AND prior.reason_code = '${ACTIVE_REVISION_RECOVERY}')
    ),`;

// A deployment that waits to stop its refused candidate (REFUSED_CANDIDATE_STOP_PENDING) has no
// deadline or attempt limit, since the candidate may still serve. A claim lost during that wait,
// typically a controller restart while the stop blocks, refunds its attempt like the wait's own
// deferrals, so restarts cannot end the work LEASE_EXPIRED with the candidate running and the
// refusal unrecorded (finding 1010). The recovery evidence keeps the refusal, so later losses
// still match. An active revision is excluded: its refused stop never runs.
// Requires RECOVERING_ACTIVATIONS_SQL; the lookup matches audit_events_work_attempt_idx.
const RECOVERING_REFUSED_STOPS_SQL = `
    recovering_refused_stops AS MATERIALIZED (
      SELECT work.idempotency_key, latest.refusal
      FROM occ.controller_work AS work
      JOIN candidates AS candidate ON candidate.idempotency_key = work.idempotency_key
      CROSS JOIN LATERAL (
        SELECT prior.reason_code, prior.refusal
        FROM occ.controller_work_progress AS prior WHERE prior.work_id = work.idempotency_key
        ORDER BY prior.occurred_at DESC, prior.id DESC
        LIMIT 1
      ) AS latest
      WHERE work.namespace_target IS NULL AND work.agent_target IS NULL
        AND work.agent_id IS NOT NULL AND work.revision_id IS NOT NULL
        AND work.idempotency_key = 'agent_revision:' || work.revision_id || ':reconcile'
        AND latest.reason_code IN ('REFUSED_CANDIDATE_STOP_PENDING', 'LEASE_EXPIRED')
        AND latest.refusal IS NOT NULL
        AND work.idempotency_key NOT IN (SELECT idempotency_key FROM recovering_activations)
        AND NOT EXISTS (
          SELECT 1 FROM occ.agents AS agent
          WHERE agent.namespace_id = work.namespace_id AND agent.id = work.agent_id
            AND agent.active_revision_id = work.revision_id
        )
    ),`;

// Work bound evidence of `work` with reason `code` (the lookup matches
// audit_events_work_attempt_idx and the bindings of PostgresWorkQueue.findWorkAttempt).
function workEvidenceExistsSql(code: string): string {
  return `EXISTS (SELECT 1 FROM occ.controller_work_progress AS prior
    WHERE prior.work_id = work.idempotency_key AND prior.reason_code = '${code}')`;
}

// A deployment whose predecessor stop yielded (PREDECESSOR_STOP_YIELDED) already removed the
// serving revision's Gateway; only a worker pass finishes that stop before the deployment fails
// (finding 1090). Recovery that would end such a deployment on its attempt limit (an expired
// claim, or queued exhaustion) without a pass instead requeues it once with one more attempt,
// so the predecessor is not left with its Harness, workspace and credentials and no Gateway
// (finding 1107). PREDECESSOR_STOP_RECOVERY evidence bounds this to once per deployment, so a
// pass that keeps crashing cannot requeue it forever: the next limit ends it as before. It never
// follows an ACTIVE_REVISION_RECOVERY grant (the pointer was published, so the predecessors were
// already stopped); that recovery keeps its own once-only grant, so a deployment gets at most
// two. `candidates` holds locked work keys and `excluded` keys another recovery owns; `$2` is
// maxAttempts.
function recoveringPredecessorStopsSql(candidates: string, excluded: string): string {
  return `
    recovering_predecessor_stops AS MATERIALIZED (
      SELECT work.idempotency_key
      FROM occ.controller_work AS work
      JOIN ${candidates} AS candidate ON candidate.idempotency_key = work.idempotency_key
      WHERE work.attempt_count >= $2::integer
        AND work.namespace_target IS NULL AND work.agent_target IS NULL
        AND work.agent_id IS NOT NULL AND work.revision_id IS NOT NULL
        AND work.idempotency_key = 'agent_revision:' || work.revision_id || ':reconcile'
        AND ${excluded}
        AND ${workEvidenceExistsSql("PREDECESSOR_STOP_YIELDED")}
        AND NOT ${workEvidenceExistsSql(PREDECESSOR_STOP_RECOVERY)}
        AND NOT ${workEvidenceExistsSql(ACTIVE_REVISION_RECOVERY)}
    ),`;
}

function safeFailureCode(value: string): string {
  const normalized = nonempty(value, "Controller work failure code")
    .toUpperCase()
    .replace(/[^A-Z0-9_]/g, "_")
    .slice(0, 64);
  return normalized.length === 0 ? "UNKNOWN_FAILURE" : normalized;
}

function positiveInteger(value: number, name: string): number {
  if (!isPositiveSafeInteger(value)) {
    throw new ScopeViolationError(`${name} must be a positive safe integer.`);
  }
  return value;
}

function asDate(value: Date | string): Date {
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new ScopeViolationError("The controller work contains an invalid timestamp.");
  }
  return date;
}

function asRow(value: unknown): WorkRow {
  if (typeof value !== "object" || value === null) {
    throw new ScopeViolationError("PostgreSQL returned an invalid controller work row.");
  }
  return value as WorkRow;
}

export function asWork(value: unknown): ControllerWork {
  const row = asRow(value);
  return Object.freeze({
    kind: row.work_kind ?? "lifecycle",
    ...(row.gateway_creation_resolved
      ? { gatewayVersionCreation: row.gateway_creation_receipt }
      : {}),
    ...(row.work_kind === "gateway_version"
      ? { gatewayVersionStarted: row.gateway_version_started }
      : {}),
    ...(row.backup_version == null ? {} : { backupVersion: row.backup_version }),
    ...(row.gateway_image_digest == null ? {} : { gatewayImageDigest: row.gateway_image_digest }),
    ...(row.gateway_package_version == null
      ? {}
      : { gatewayPackageVersion: row.gateway_package_version }),
    ...(row.work_kind === "gateway_version" && typeof row.age_ms === "number"
      ? { versionCheckAgeMs: row.age_ms }
      : {}),
    idempotencyKey: row.idempotency_key,
    namespaceId: row.namespace_id,
    ...(row.agent_id === null ? {} : { agentId: row.agent_id }),
    ...(row.revision_id === null ? {} : { revisionId: row.revision_id }),
    actorId: row.actor_id,
    ...(row.namespace_target === null ? {} : { namespaceTarget: row.namespace_target }),
    ...(row.agent_target === null || row.agent_target === undefined
      ? {}
      : { agentTarget: row.agent_target }),
    state: row.state,
    availableAt: asDate(row.available_at),
    attemptCount: row.attempt_count,
    ...(row.claim_token === null ? {} : { claimToken: row.claim_token }),
    ...(row.audit_attempt_id == null ? {} : { auditAttemptId: `aud_${row.audit_attempt_id}` }),
    ...(row.lease_expires_at === null ? {} : { leaseExpiresAt: asDate(row.lease_expires_at) }),
    ...(typeof row.lease_active === "boolean" ? { leaseActive: row.lease_active } : {}),
    ...(row.completed_at === null ? {} : { completedAt: asDate(row.completed_at) }),
    ...(row.reason_code === null ? {} : { reasonCode: row.reason_code }),
    ...(row.result_data === null ? {} : { resultData: Object.freeze({ ...row.result_data }) }),
    createdAt: asDate(row.created_at),
    updatedAt: asDate(row.updated_at),
  });
}

function asClaimedWork(value: unknown): ClaimedWork {
  const work = asWork(value);
  const ageMs = asRow(value).age_ms;
  if (
    work.state !== "claimed" ||
    work.claimToken === undefined ||
    work.leaseExpiresAt === undefined ||
    typeof ageMs !== "number" ||
    !Number.isFinite(ageMs)
  ) {
    throw new ScopeViolationError("PostgreSQL returned an invalid claimed controller work row.");
  }
  return Object.freeze({
    ...work,
    state: "claimed" as const,
    claimToken: work.claimToken,
    leaseExpiresAt: work.leaseExpiresAt,
    ageMs,
  });
}

function validateClaim(claim: WorkClaim): void {
  nonempty(claim.idempotencyKey, "Controller work idempotency key");
  if (!UUID_V4.test(claim.claimToken)) {
    throw new ScopeViolationError("The controller work claim token must be a version 4 UUID.");
  }
}

function sqlState(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return undefined;
  }
  return typeof error.code === "string" ? error.code : undefined;
}

// Recovery has no worker finalization step; publish provisioning failure in
// the same statement as terminal work and its attributable audit evidence.
const FAIL_EXHAUSTED_NAMESPACES_SQL = `
  failed_namespaces AS (
    UPDATE occ.namespaces AS namespace
    SET status = 'failed'
    FROM transitioned
    WHERE namespace.id = transitioned.namespace_id
      AND namespace.status = 'provisioning'
      AND namespace.deleted_at IS NULL
      AND transitioned.namespace_target = 'ready'
      AND transitioned.state = 'failed_permanent'
    RETURNING namespace.id
  )`;

/** Persist only the work progress that revision recovery requires. Audit delivery is separate. */
const recordProgressCteSql = ({
  filter = "",
  reasonCode = "$4::text",
  details = "'{}'::jsonb",
  action = "'reconcile'",
  outcome = "$3::text",
} = {}) => `progress AS (
  INSERT INTO occ.controller_work_progress (id, work_id, occurred_at, reason_code, outcome, refusal, candidate_not_started, candidate_stopped, stop_yielded)
  SELECT 'prg_' || gen_random_uuid()::text, transitioned.idempotency_key, clock_timestamp(), ${reasonCode}, ${outcome},
    (${details})->>'refusal', COALESCE((${details})->'candidateNotStarted' = 'true'::jsonb, false),
    COALESCE((${details})->'candidateStopped' = 'true'::jsonb, false),
    COALESCE((${details})->'stopYielded' = 'true'::jsonb, false)
  FROM transitioned WHERE transitioned.revision_id IS NOT NULL AND ${action} = 'reconcile' ${filter}
  RETURNING work_id, reason_code, outcome, refusal, candidate_not_started, candidate_stopped, stop_yielded
)`;
const RECORD_PROGRESS_SQL = `${recordProgressCteSql({ details: "$7::jsonb" })} SELECT transitioned.* FROM transitioned`;
const cleanupSuccessorsSql = `(SELECT COALESCE(jsonb_agg(to_jsonb(successor)), '[]'::jsonb) FROM cleanup_inserted AS successor)`;
const maintenanceSuccessorsSql = `(SELECT COALESCE(jsonb_agg(to_jsonb(successor)), '[]'::jsonb) FROM continued_maintenance AS successor)`;
const hasNewDeferralProgressSql = `($9::boolean AND ($11::boolean OR NOT EXISTS (
  SELECT 1 FROM (SELECT prior.outcome, prior.reason_code FROM occ.controller_work_progress prior
    WHERE prior.work_id = transitioned.idempotency_key ORDER BY occurred_at DESC, id DESC LIMIT 1) latest
  WHERE latest.outcome = $3::text AND latest.reason_code = $4::text)))`;
const RECORD_DEFER_PROGRESS_SQL = `${recordProgressCteSql({
  filter: `AND ${hasNewDeferralProgressSql}`,
  details: `jsonb_strip_nulls(jsonb_build_object('refusal', $10::text, 'stopYielded', CASE WHEN $12::boolean THEN true END))`,
})} SELECT transitioned.*, EXISTS (SELECT 1 FROM progress WHERE work_id = transitioned.idempotency_key) AS progress_recorded FROM transitioned`;
const SETTLE_PROVISIONING_FAILURE_SQL = `
  settled_provisioning_failures AS (
    UPDATE occ.agent_provisioning_work AS provisioning
    SET status = 'failed',
        updated_at = clock_timestamp()
    FROM transitioned
    WHERE provisioning.work_id = transitioned.idempotency_key
      AND transitioned.work_kind = 'provisioning'
      AND transitioned.state = 'failed_permanent'
      AND provisioning.status NOT IN ('failed', 'succeeded', 'cancelled')
    RETURNING provisioning.work_id
  ),`;

/**
 * A repository is scoped to one query client. Supplying an already checked-out
 * transaction client lets enqueue join business State. Queue transitions return
 * the changed source and successor rows; their observations are delivered separately.
 */
export class PostgresWorkQueue {
  private readonly client: PostgresQueryClient;
  private readonly maxAttempts: number;
  private readonly leaseDurationMs: number;
  private readonly claimRaceRetries: number;
  private readonly random: () => number;
  private readonly workKind: "all" | "namespace";
  private readonly controlPlaneAuditEnabled: boolean;
  private readonly observeAudit: PostgresWorkQueueOptions["observeAudit"];
  private readonly stagedRetirementDriver:
    Readonly<{ readonly id: string; readonly implementation: string }> | undefined;

  constructor(client: PostgresQueryClient, options: PostgresWorkQueueOptions = {}) {
    this.client = client;
    this.maxAttempts = positiveInteger(
      options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
      "Maximum controller work attempts",
    );
    this.leaseDurationMs = positiveInteger(
      options.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS,
      "Controller work lease duration",
    );
    this.claimRaceRetries = positiveInteger(
      options.claimRaceRetries ?? 3,
      "Maximum controller work claim races",
    );
    this.random = options.random ?? Math.random;
    this.controlPlaneAuditEnabled = options.controlPlaneAuditEnabled === true;
    this.observeAudit = options.observeAudit;
    this.workKind = options.workKind ?? "all";
    if (this.workKind !== "all" && this.workKind !== "namespace") {
      throw new ScopeViolationError("The controller work kind must be all or namespace.");
    }
    this.stagedRetirementDriver =
      options.stagedRetirementDriver === undefined
        ? undefined
        : Object.freeze({
            id: nonempty(options.stagedRetirementDriver.id, "Staged retirement driver ID"),
            implementation: nonempty(
              options.stagedRetirementDriver.implementation,
              "Staged retirement driver implementation",
            ),
          });
  }

  /** A relative delay is measured by the same database clock that makes Work claimable. */
  async enqueue(
    input: EnqueueWork,
    requestId?: string,
    options: { readonly delayMs?: number } = {},
  ): Promise<ControllerWork> {
    const { delayMs } = options;
    if (
      delayMs !== undefined &&
      (!isPositiveSafeInteger(delayMs) || input.availableAt !== undefined)
    ) {
      throw new ScopeViolationError("The relative Work delay is invalid.");
    }
    const idempotencyKey = nonempty(input.idempotencyKey, "Controller work idempotency key");
    const kind = input.kind ?? "lifecycle";
    if (kind !== "lifecycle" && kind !== "provisioning" && kind !== "gateway_version") {
      throw new ScopeViolationError("Controller work requires a supported kind.");
    }
    if (idempotencyKey.length > 512) {
      throw new ScopeViolationError("The controller work idempotency key exceeds 512 characters.");
    }
    if (/^agent_revision:.*:repository_cleanup(?::|$)/.test(idempotencyKey)) {
      throw new ScopeViolationError("Repository cleanup work requires an owned cleanup transfer.");
    }
    const namespaceId = nonempty(input.namespaceId, "Controller work Namespace ID");
    const actorId = nonempty(input.actorId, "Controller work actor ID");
    const agentId =
      input.agentId === undefined ? null : nonempty(input.agentId, "Controller work Agent ID");
    const revisionId =
      input.revisionId === undefined
        ? null
        : nonempty(input.revisionId, "Controller work revision ID");
    // A revision still requires its owning Agent, but the converse no longer
    // holds: Agent teardown is Agent-scoped and names no single revision.
    if (revisionId !== null && agentId === null) {
      throw new ScopeViolationError(
        "Controller work revisions require both their exact owning Agent and revision.",
      );
    }
    const namespaceTarget = input.namespaceTarget ?? null;
    const agentTarget = input.agentTarget ?? null;
    if (
      kind === "lifecycle" &&
      ((agentId === null &&
        (revisionId !== null ||
          (namespaceTarget !== "ready" && namespaceTarget !== "deleted") ||
          agentTarget !== null)) ||
        (agentId !== null &&
          revisionId === null &&
          (namespaceTarget !== null ||
            (agentTarget !== "stopped" &&
              agentTarget !== "deleted" &&
              agentTarget !== "sandbox_policy"))) ||
        (revisionId !== null &&
          (namespaceTarget !== null ||
            (agentTarget !== null && agentTarget !== CREDENTIAL_WITHDRAWAL_TARGET))))
    ) {
      throw new ScopeViolationError(
        "Controller work requires one exact Namespace, Agent, or revision target shape.",
      );
    }
    if (
      kind !== "lifecycle" &&
      (agentId !== null || revisionId !== null || namespaceTarget !== null || agentTarget !== null)
    ) {
      throw new ScopeViolationError("Pre-Agent work requires one exact Namespace target.");
    }
    const availableAt = input.availableAt === undefined ? null : asDate(input.availableAt);

    const versionCheck = kind === "gateway_version";
    if (
      !versionCheck &&
      (input.backupVersion !== undefined || input.gatewayImageDigest !== undefined)
    ) {
      throw new ScopeViolationError(
        "Only a Gateway version check can specify a backup version and image digest.",
      );
    }
    const versionInputs = versionCheck ? [input.backupVersion, input.gatewayImageDigest] : [];
    const insert = `INSERT INTO occ.controller_work (
         work_kind, idempotency_key, namespace_id, agent_id, revision_id, actor_id, namespace_target,
         agent_target, ${versionCheck ? "backup_version, gateway_image_digest," : ""}
         state, available_at, attempt_count, created_at, updated_at
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7, $8, ${versionCheck ? "$11, $12," : ""}
         'queued', COALESCE(
           $9::timestamptz,
           clock_timestamp() + COALESCE($10::double precision, 0) * interval '1 millisecond'
         ), 0,
         clock_timestamp(), clock_timestamp()
       )
       ON CONFLICT ${versionCheck ? "" : "(idempotency_key)"} DO NOTHING
       RETURNING *`;
    const parameters = [
      kind,
      idempotencyKey,
      namespaceId,
      agentId,
      revisionId,
      actorId,
      namespaceTarget,
      agentTarget,
      availableAt,
      delayMs ?? null,
      ...versionInputs,
    ];
    const inserted = await this.client.query(insert, parameters);

    if (inserted.rows[0] !== undefined) {
      const work = asWork(inserted.rows[0]);
      if (requestId !== undefined || this.controlPlaneAuditEnabled) {
        this.observe(
          inserted.rows[0],
          CONTROLLER_WORK_AUDIT_ACTIONS.queued,
          "WORK_QUEUED",
          "success",
          requestId === undefined ? {} : { requestId },
        );
      }
      return work;
    }

    const existing = await this.client.query(
      `SELECT *,
          namespace_id IS DISTINCT FROM $2::text
          OR agent_id IS DISTINCT FROM $3::text
          OR revision_id IS DISTINCT FROM $4::text
          OR actor_id IS DISTINCT FROM $5::text
          OR work_kind IS DISTINCT FROM $6::text AS owner_conflict,
          namespace_target IS DISTINCT FROM $7::text
          OR agent_target IS DISTINCT FROM $8::text
          ${versionCheck ? "OR backup_version IS DISTINCT FROM $9::text OR gateway_image_digest IS DISTINCT FROM $10::text" : ""} AS target_conflict
       FROM occ.controller_work
       WHERE idempotency_key = $1`,
      [
        idempotencyKey,
        namespaceId,
        agentId,
        revisionId,
        actorId,
        kind,
        namespaceTarget,
        agentTarget,
        ...versionInputs,
      ],
    );
    const row = existing.rows[0];
    if (row === undefined) {
      if (versionCheck) {
        throw new ResourceStateConflictError(
          "A Gateway version check is already active in this Namespace. Wait for it to finish and retry.",
        );
      }
      throw new ResourceConflictError("The existing controller work could not be verified.");
    }
    if (
      (row as WorkRow & { owner_conflict: boolean; target_conflict: boolean }).owner_conflict ||
      (row as WorkRow & { owner_conflict: boolean; target_conflict: boolean }).target_conflict
    ) {
      throw new ResourceConflictError(
        "The controller work idempotency key already belongs to another owner or actor.",
      );
    }
    return asWork(row);
  }

  async enqueueRepositoryCleanup(
    claim: WorkClaim,
    owner: RepositoryRevisionOwner,
    purpose:
      "sessions" | "terminal-runtime" | "failed-preparation" | "standing-withdrawal" = "sessions",
  ): Promise<ControllerWork | undefined> {
    validateClaim(claim);
    const revisionId = nonempty(owner.revisionId, "Repository cleanup revision ID");
    if (revisionId.length !== 40 || !new RegExp(`^${REVISION_ID_PATTERN}$`).test(revisionId)) {
      throw new ScopeViolationError("Repository cleanup requires an exact revision ID.");
    }
    if (
      purpose !== "sessions" &&
      purpose !== "terminal-runtime" &&
      purpose !== "failed-preparation" &&
      purpose !== "standing-withdrawal"
    ) {
      throw new ScopeViolationError("Repository cleanup requires a supported purpose.");
    }
    const withdrawStanding = purpose === "standing-withdrawal";
    const runtimeCleanup = purpose !== "sessions";
    const key = repositoryCleanupWorkKey(
      revisionId,
      withdrawStanding ? "expiry" : runtimeCleanup ? "terminal-runtime" : "sessions",
    );
    const namespaceId = nonempty(owner.namespaceId, "Repository cleanup Namespace ID");
    const agentId = nonempty(owner.agentId, "Repository cleanup Agent ID");
    const result = await this.client.query(
      `WITH source AS MATERIALIZED (
         SELECT * FROM occ.controller_work AS work
         WHERE work.idempotency_key = $1 AND work.claim_token = $2::uuid
           AND work.state = 'claimed' AND work.lease_expires_at > clock_timestamp()
         FOR UPDATE OF work
       ), namespace_owner AS MATERIALIZED (
         SELECT namespace.id, namespace.status
         FROM occ.namespaces AS namespace JOIN source ON source.namespace_id = namespace.id
         FOR NO KEY UPDATE OF namespace
       ), agent_owner AS MATERIALIZED (
         SELECT agent.* FROM occ.agents AS agent
         JOIN namespace_owner AS namespace ON namespace.id = agent.namespace_id
         WHERE agent.namespace_id = $3 AND agent.id = $4
         FOR UPDATE OF agent
       ), owner AS MATERIALIZED (
         SELECT revision.namespace_id, revision.agent_id, revision.id AS revision_id
         FROM occ.agent_revisions AS revision
         JOIN agent_owner AS agent
           ON agent.namespace_id = revision.namespace_id AND agent.id = revision.agent_id
         JOIN namespace_owner AS namespace ON namespace.id = revision.namespace_id
         JOIN source ON source.namespace_id = revision.namespace_id
         LEFT JOIN occ.agent_revisions AS source_revision
           ON source_revision.namespace_id = source.namespace_id
           AND source_revision.agent_id = source.agent_id AND source_revision.id = source.revision_id
         WHERE revision.namespace_id = $3 AND revision.agent_id = $4 AND revision.id = $5
           -- Withdrawal cleanup that cannot prove safe retention transfers to terminal retirement.
           -- No other cleanup can transfer, and retirement can never transfer back.
           AND (NOT ${repositoryCleanupSql("source")} OR
             ($7::boolean AND NOT $8::boolean AND NOT $10::boolean AND source.idempotency_key IN ($9::text,$11::text)))
           -- The worker revalidated the denial under these Namespace and Agent locks. Only this
           -- active revision's own work can transfer standing Git to irreversible withdrawal.
           AND (NOT $10::boolean OR (source.agent_id = agent.id AND source.revision_id = revision.id
             AND namespace.status = 'ready' AND agent.status = 'active'
             AND agent.active_revision_id = revision.id AND agent.desired_runtime_state = 'running'
             AND (revision.admitted_spec->'repository_credentials') ? 'standingApprovalId'
             AND (source.idempotency_key ~
               ('^agent_revision:' || revision.id || ':maintenance:(0|[1-9][0-9]*)$')
               OR source.idempotency_key = 'agent_revision:' || revision.id || ':reconcile')))
           AND (NOT $7::boolean OR (source.revision_id = revision.id
             AND ($8::boolean OR revision.admitted_spec->'repository_credentials' IS NOT NULL)))
           AND (
             (source.agent_id = revision.agent_id AND source.revision_id IS NOT NULL
               -- Excludes credential withdrawal work; see CREDENTIAL_WITHDRAWAL_TARGET.
               AND source.agent_target IS NULL
               AND revision.revision_number <= source_revision.revision_number)
             -- admitted_at and created_at are both on this database's clock (finding 1195).
             ${TERMINAL_REPOSITORY_CLEANUP_OWNERSHIP_SQL}
           )
       ), registration_target AS MATERIALIZED (
         SELECT owner.*, source.actor_id
         FROM owner CROSS JOIN source
         WHERE source.lease_expires_at > clock_timestamp() AND ($7::boolean OR EXISTS (
           SELECT 1 FROM occ.repository_session_attempts AS attempt
           WHERE attempt.namespace_id = owner.namespace_id AND attempt.agent_id = owner.agent_id
             AND attempt.revision_id = owner.revision_id AND attempt.phase IN ('closing', 'invalidated')
         ))
       ), registered AS (
         INSERT INTO occ.controller_work (
           idempotency_key, namespace_id, agent_id, revision_id, actor_id,
           namespace_target, agent_target, state, available_at, attempt_count, created_at, updated_at
         )
         SELECT $6, target.namespace_id, target.agent_id, target.revision_id, target.actor_id,
           NULL, NULL, 'queued', clock_timestamp(), 0, clock_timestamp(), clock_timestamp()
         FROM registration_target AS target
         ${CLEANUP_CONFLICT_SQL}
         RETURNING *
       )
       SELECT EXISTS (SELECT 1 FROM source) AS claim_current,
         EXISTS (SELECT 1 FROM owner) AS owner_allowed,
         EXISTS (SELECT 1 FROM registration_target) AS registration_needed,
         (SELECT row_to_json(registered) FROM registered) AS work`,
      [
        claim.idempotencyKey,
        claim.claimToken,
        namespaceId,
        agentId,
        revisionId,
        key,
        runtimeCleanup,
        purpose === "failed-preparation",
        repositoryCleanupWorkKey(revisionId, "expiry"),
        withdrawStanding,
        repositoryRemovalWorkKey(revisionId),
      ],
    );
    const row = result.rows[0] as
      | {
          claim_current: boolean;
          owner_allowed: boolean;
          registration_needed: boolean;
          work: unknown;
        }
      | undefined;
    if (row?.claim_current !== true) {
      throw new WorkClaimLostError();
    }
    if (!row.owner_allowed) {
      throw new ScopeViolationError("The current work does not own this repository cleanup.");
    }
    if (row.work !== null) {
      const work = asWork(row.work);
      if (this.controlPlaneAuditEnabled) {
        this.observe(
          row.work,
          CONTROLLER_WORK_AUDIT_ACTIONS.queued,
          "REPOSITORY_CLEANUP_QUEUED",
          "success",
        );
      }
      return work;
    }
    if (!row.registration_needed) {
      return undefined;
    }
    // An already queued or claimed cleanup needs no update. Read it in a new statement so
    // a concurrent insert that committed during conflict resolution is visible too.
    const existing = await this.client.query(
      `SELECT * FROM occ.controller_work
       WHERE idempotency_key = $1 AND namespace_id = $2 AND agent_id = $3 AND revision_id = $4
         AND namespace_target IS NULL AND agent_target IS NULL`,
      [key, namespaceId, agentId, revisionId],
    );
    if (existing.rows[0] === undefined) {
      throw new ResourceConflictError(
        "The existing repository cleanup work could not be verified.",
      );
    }
    return asWork(existing.rows[0]);
  }

  async claim(input: ClaimRequest = {}): Promise<ClaimedWork | undefined> {
    const claimToken = input.claimToken ?? randomUUID();
    if (!UUID_V4.test(claimToken)) {
      throw new ScopeViolationError("The controller work claim token must be a version 4 UUID.");
    }
    const candidate = `WITH candidate AS (
      SELECT work.idempotency_key
      FROM occ.controller_work AS work
      WHERE ${this.claimablePredicate("$2")}
      ORDER BY work.available_at, work.created_at, work.idempotency_key
      FOR UPDATE OF work SKIP LOCKED
      LIMIT 1
    )`;
    const recordAudit = input.recordAudit ?? this.controlPlaneAuditEnabled;
    const transition = `UPDATE occ.controller_work AS work
      SET state = 'claimed',
          attempt_count = CASE WHEN ${durableCleanupSql("work")}
            THEN LEAST(work.attempt_count::bigint + 1, $2::integer)::integer
            ELSE work.attempt_count + 1 END,
          claim_token = $1::uuid,
          audit_attempt_id = $4::uuid,
          lease_expires_at = clock_timestamp() + $3::double precision * interval '1 millisecond',
          updated_at = clock_timestamp()
      FROM candidate
      WHERE work.idempotency_key = candidate.idempotency_key
      RETURNING work.*, ${CLAIM_AGE_SQL("work")}, ${provisioningAuditAgentSql("work")}`;
    const parameters = [
      claimToken,
      this.maxAttempts,
      this.leaseDurationMs,
      recordAudit ? randomUUID() : null,
    ];
    const claimSql = `${candidate} ${transition}`;

    for (let attempt = 0; attempt < this.claimRaceRetries; attempt += 1) {
      try {
        const claimed = await this.client.query(claimSql, parameters);
        if (claimed.rows[0] === undefined) {
          return undefined;
        }
        const work = asClaimedWork(claimed.rows[0]);
        if (recordAudit) {
          this.observe(
            claimed.rows[0],
            CONTROLLER_WORK_AUDIT_ACTIONS.claimed,
            "WORK_CLAIMED",
            "success",
            work.auditAttemptId === undefined ? {} : { id: work.auditAttemptId },
          );
        }
        return work;
      } catch (error) {
        const state = sqlState(error);
        if (state === undefined || !CLAIM_RACE_CODES.has(state)) {
          throw error;
        }
        if (attempt === this.claimRaceRetries - 1) {
          throw error;
        }
      }
    }
    return undefined;
  }

  async heartbeat(claim: WorkClaim): Promise<ClaimedWork | undefined> {
    validateClaim(claim);
    const renewed = await this.client.query(
      `UPDATE occ.controller_work AS work
       SET lease_expires_at = clock_timestamp() + $3::double precision * interval '1 millisecond',
           updated_at = clock_timestamp()
       WHERE idempotency_key = $1
         AND state = 'claimed'
         AND claim_token = $2::uuid
         AND lease_expires_at > clock_timestamp()
       RETURNING work.*, ${CLAIM_AGE_SQL("work")}`,
      [claim.idempotencyKey, claim.claimToken, this.leaseDurationMs],
    );
    return renewed.rows[0] === undefined ? undefined : asClaimedWork(renewed.rows[0]);
  }

  /**
   * Whether some Work could be claimed now. Work for an Agent or Namespace that
   * already has a claim (the caller's own included) does not count: no worker
   * could take it. Neither does Work named in `except`.
   */
  async claimableWorkWaiting(
    options: { readonly except?: readonly string[] } = {},
  ): Promise<boolean> {
    const except = options.except ?? [];
    if (!Array.isArray(except) || except.some((key) => typeof key !== "string")) {
      throw new ScopeViolationError("The excluded controller work keys are invalid.");
    }
    const waiting = await this.client.query(
      `SELECT EXISTS (
         SELECT 1
         FROM occ.controller_work AS work
         WHERE ${this.claimablePredicate("$1")}
           AND work.idempotency_key <> ALL($2::text[])
       ) AS waiting`,
      [this.maxAttempts, except],
    );
    const value = (waiting.rows[0] as { waiting?: unknown } | undefined)?.waiting;
    if (typeof value !== "boolean") {
      throw new ScopeViolationError("The controller work backlog returned an invalid answer.");
    }
    return value;
  }

  async pending(): Promise<number> {
    const pending = await this.client.query(
      `SELECT count(*)::integer AS count
       FROM occ.controller_work
       WHERE ${PENDING_WORK_PREDICATE}
         ${this.namespaceFilter()}`,
    );
    const count = (pending.rows[0] as { count?: unknown } | undefined)?.count;
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) {
      throw new ScopeViolationError("The controller work backlog contains an invalid count.");
    }
    return count;
  }

  async findWork(idempotencyKey: string): Promise<ControllerWork | undefined> {
    const found = await this.client.query(
      `SELECT *, state = 'claimed' AND lease_expires_at > clock_timestamp() AS lease_active,
              ${CLAIM_AGE_SQL("controller_work")}
       FROM occ.controller_work WHERE idempotency_key = $1`,
      [nonempty(idempotencyKey, "Controller work idempotency key")],
    );
    return found.rows[0] === undefined ? undefined : asWork(found.rows[0]);
  }

  async findWorkByKeys(idempotencyKeys: readonly string[]): Promise<ControllerWorkLookup> {
    if (idempotencyKeys.length === 0) {
      return new Map();
    }
    const found = await this.client.query(
      `SELECT *, state = 'claimed' AND lease_expires_at > clock_timestamp() AS lease_active
       FROM occ.controller_work WHERE idempotency_key = ANY($1::text[])`,
      [idempotencyKeys.map((key) => nonempty(key, "Controller work idempotency key"))],
    );
    const workByKey = new Map(
      found.rows.map((row) => {
        const work = asRow(row);
        return [work.idempotency_key, work];
      }),
    );
    return {
      // Decode in the caller's operation order so a later malformed row does not
      // mask the first refusal.
      get(idempotencyKey) {
        const work = workByKey.get(idempotencyKey);
        return work === undefined ? undefined : asWork(work);
      },
    };
  }

  async hasRepositoryExecutionRedeployRequired(owner: RepositoryRevisionOwner): Promise<boolean> {
    // Terminal maintenance commits its cleanup obligation in the same transaction.
    // Most deployment reads have no withdrawal; use its indexed key before history.
    if ((await this.repositoryExpiryState(owner)) === undefined) {
      return false;
    }
    const { namespaceId, agentId, revisionId } = owner;
    const found = await this.client.query(
      `SELECT 1 FROM occ.controller_work
       WHERE namespace_id = $1 AND agent_id = $2 AND revision_id = $3
         AND work_kind = 'lifecycle' AND namespace_target IS NULL AND agent_target IS NULL
         AND state = 'succeeded' AND reason_code = 'REPOSITORY_EXECUTION_REDEPLOY_REQUIRED'
         AND (idempotency_key = 'agent_revision:' || revision_id || ':reconcile'
           OR idempotency_key ~
             ('^agent_revision:' || revision_id || ':maintenance:(0|[1-9][0-9]*)$'))
       LIMIT 1`,
      [namespaceId, agentId, revisionId],
    );
    return found.rows.length === 1;
  }

  /**
   * Only these exact, durable obligations change maintenance of the still-active revision.
   * A terminal retirement always wins, even after completion. The application cannot delete or
   * retarget these rows; Agent deletion detaches them using the existing cleanup key grammar.
   */
  async repositoryExpiryState(
    owner: RepositoryRevisionOwner,
  ): Promise<"expiry" | "removal" | "retiring" | undefined> {
    const { namespaceId, agentId, revisionId } = owner;
    const result = await this.client.query(
      `SELECT ${repositoryWithdrawalStateSql("owner")} AS withdrawal
       FROM (VALUES ($1::text, $2::text, $3::text)) AS owner(namespace_id, agent_id, revision_id)`,
      [namespaceId, agentId, revisionId],
    );
    const row = result.rows[0] as { withdrawal: "expiry" | "removal" | "retiring" | null };
    return row.withdrawal ?? undefined;
  }

  /** Resume the maintenance chain interrupted by Git expiry, even after a clock adjustment. */
  async latestRevisionMaintenanceKey(owner: RepositoryRevisionOwner): Promise<string | undefined> {
    const { namespaceId, agentId, revisionId } = owner;
    const prefix = `agent_revision:${revisionId}:maintenance:`;
    const result = await this.client.query(
      `SELECT idempotency_key FROM occ.controller_work
       WHERE namespace_id = $1 AND agent_id = $2 AND revision_id = $3
         AND idempotency_key ~ ('^' || $4 || '(0|[1-9][0-9]*)$')
       ORDER BY length(idempotency_key) DESC, idempotency_key DESC LIMIT 1`,
      [namespaceId, agentId, revisionId, prefix],
    );
    return (result.rows[0] as Pick<WorkRow, "idempotency_key"> | undefined)?.idempotency_key;
  }

  /**
   * The latest evidence bound to this work item, or the latest with `code` (one of `code`, for a
   * list) when given.
   */
  async findWorkAttempt(
    idempotencyKey: string,
    code?: string | readonly string[],
  ): Promise<ControllerWorkAttempt | undefined> {
    const codes =
      code === undefined
        ? null
        : (typeof code === "string" ? [code] : [...code]).map((each) =>
            nonempty(each, "Controller work attempt code"),
          );
    // A revision can also have maintenance and cleanup work. Only evidence bound
    // to this exact work item can explain its progress; unbound history is unknown.
    const found = await this.client.query(
      `SELECT occurred_at, reason_code, refusal, candidate_not_started, candidate_stopped FROM occ.controller_work_progress
       WHERE work_id = $1 AND ($2::text[] IS NULL OR reason_code = ANY($2::text[]))
       ORDER BY occurred_at DESC, id DESC LIMIT 1`,
      [nonempty(idempotencyKey, "Controller work idempotency key"), codes],
    );
    const row = found.rows[0] as
      | {
          occurred_at: Date | string;
          reason_code: string;
          refusal: string | null;
          candidate_not_started: boolean | null;
          candidate_stopped: boolean | null;
        }
      | undefined;
    return row === undefined
      ? undefined
      : Object.freeze({
          at: asDate(row.occurred_at),
          code: row.reason_code,
          ...(row.refusal === null ? {} : { refusal: row.refusal }),
          ...(row.candidate_not_started === true ? { candidateNotStarted: true as const } : {}),
          ...(row.candidate_stopped === true ? { candidateStopped: true as const } : {}),
        });
  }

  /**
   * How many `REFUSED_CANDIDATE_STOP_PENDING` deferrals for a failed stop this work item recorded
   * since its latest evidence without a refusal, reading its latest 64 evidence rows. A stop that
   * yielded to other Work (`stopYielded`) and a recovered lost claim (`LEASE_EXPIRED` with a
   * refusal) continue that run without adding to it.
   */
  async countRefusedStopWaits(idempotencyKey: string): Promise<number> {
    // The same work-bound evidence as findWorkAttempt, newest first.
    const found = await this.client.query(
      `SELECT reason_code, refusal, CASE WHEN stop_yielded THEN 'true' END AS stop_yielded
       FROM occ.controller_work_progress WHERE work_id = $1 ORDER BY occurred_at DESC, id DESC LIMIT 64`,
      [nonempty(idempotencyKey, "Controller work idempotency key")],
    );
    let waits = 0;
    for (const row of found.rows as {
      reason_code: string | null;
      refusal: string | null;
      stop_yielded: string | null;
    }[]) {
      if (row.refusal === null) {
        break;
      }
      if (row.reason_code === "REFUSED_CANDIDATE_STOP_PENDING" && row.stop_yielded === null) {
        waits += 1;
      }
    }
    return waits;
  }

  async recordGatewayVersionCreation(claim: WorkClaim, receipt: string | null): Promise<void> {
    validateClaim(claim);
    if (receipt !== null && typeof receipt !== "string") {
      throw new ScopeViolationError(
        "Gateway creation needs an explicit receipt or confirmed non-creation.",
      );
    }
    const result = await this.client.query(
      "UPDATE occ.controller_work SET gateway_creation_resolved=true,gateway_creation_receipt=$3::text WHERE idempotency_key=$1 AND claim_token=$2::uuid AND state='claimed' AND lease_expires_at>clock_timestamp() AND work_kind='gateway_version' AND (gateway_version_started OR $3::text IS NULL) AND (NOT gateway_creation_resolved OR gateway_creation_receipt IS NOT DISTINCT FROM $3::text) RETURNING idempotency_key",
      [claim.idempotencyKey, claim.claimToken, receipt],
    );
    if (result.rows.length !== 1) {
      throw new WorkClaimLostError();
    }
  }

  /** Bind immutable Driver evidence and dispatch intent together under the live claim. */
  async startGatewayVersion(claim: WorkClaim, placementReceipt: string): Promise<void> {
    validateClaim(claim);
    if (
      typeof placementReceipt !== "string" ||
      !/^[A-Za-z0-9._:-]{1,128}$/u.test(placementReceipt)
    ) {
      throw new ScopeViolationError("Gateway inspection requires a bounded placement receipt.");
    }
    const result = await this.client.query(
      `WITH started AS (
         UPDATE occ.controller_work SET gateway_version_started=true
         WHERE idempotency_key=$1 AND claim_token=$2::uuid AND state='claimed'
           AND lease_expires_at>clock_timestamp() AND work_kind='gateway_version'
           AND NOT gateway_version_started AND NOT gateway_creation_resolved
         RETURNING idempotency_key
       ) INSERT INTO occ.gateway_version_placements(work_id, receipt)
         SELECT idempotency_key, $3::text FROM started RETURNING work_id`,
      [claim.idempotencyKey, claim.claimToken, placementReceipt],
    );
    if (result.rows.length !== 1) {
      throw new WorkClaimLostError();
    }
  }

  /** Use the bound queue: leave dispatch intent and the UID in place, but
   * do not arm a continuation. The next claim can only verify cleanup. */
  async deferGatewayAdmissionCleanup(claim: WorkClaim, jobUid: string): Promise<void> {
    const current = await this.heartbeat(claim);
    if (
      !current ||
      current.kind !== "gateway_version" ||
      !current.gatewayVersionStarted ||
      current.gatewayVersionCreation !== jobUid ||
      !jobUid ||
      (await this.gatewayReleasedIdentity(claim))
    ) {
      throw new WorkClaimLostError();
    }
    await this.defer(claim, { code: "GATEWAY_VERSION_POD_ADMISSION_DEFERRED" }, { delayMs: 1000 });
  }

  /** Save immutable cleanup evidence before the initial gate patch, never a right to resume. */
  async recordGatewayRelease(claim: WorkClaim, released: ReleasedGatewayInspection): Promise<void> {
    validateClaim(claim);
    const saved = await this.client.query(
      `INSERT INTO occ.gateway_version_continuations
         (work_id,consumed_by,taken,job_uid,pod_uid,pod_name,image_digest,config_digest,deadline_ms)
       SELECT w.idempotency_key,$2::uuid,true,$3,$4,$5,$6,$7,$8 FROM occ.controller_work w
       JOIN occ.gateway_version_placements p ON p.work_id=w.idempotency_key
       WHERE w.idempotency_key=$1 AND w.claim_token=$2::uuid AND w.state='claimed'
         AND w.lease_expires_at>clock_timestamp() AND w.work_kind='gateway_version'
         AND w.gateway_version_started AND w.gateway_creation_resolved
         AND w.gateway_creation_receipt=$3 AND w.gateway_image_digest=$6 RETURNING work_id`,
      [
        claim.idempotencyKey,
        claim.claimToken,
        released.jobUid,
        released.podUid,
        released.podName,
        released.imageDigest,
        released.configDigest,
        released.deadlineMs,
      ],
    );
    if (saved.rows.length !== 1) {
      throw new WorkClaimLostError();
    }
  }

  /** Call on the bound queue in the very same transaction as defer. */
  async saveGatewayContinuation(claim: WorkClaim, privateVersion?: string): Promise<void> {
    validateClaim(claim);
    const saved = await this.client.query(
      `UPDATE occ.gateway_version_continuations c SET consumed_by=NULL,taken=false,private_version=$3
       FROM occ.controller_work w WHERE w.idempotency_key=$1 AND w.claim_token=$2::uuid AND w.state='claimed'
       AND w.lease_expires_at>clock_timestamp() AND c.work_id=w.idempotency_key AND c.consumed_by=w.claim_token AND c.taken AND c.refusal_code IS NULL RETURNING c.work_id`,
      [claim.idempotencyKey, claim.claimToken, privateVersion ?? null],
    );
    if (saved.rows.length !== 1) {
      throw new WorkClaimLostError();
    }
  }

  async gatewayReleasedIdentity(claim: WorkClaim): Promise<ReleasedGatewayInspection | undefined> {
    validateClaim(claim);
    const { rows } = await this.client.query(
      `SELECT c.job_uid AS "jobUid", c.pod_uid AS "podUid", c.pod_name AS "podName",
        c.image_digest AS "imageDigest", c.config_digest AS "configDigest", c.deadline_ms::float8 AS "deadlineMs"
       FROM occ.gateway_version_continuations c JOIN occ.controller_work w ON w.idempotency_key=c.work_id
       WHERE w.idempotency_key=$1 AND w.claim_token=$2::uuid AND w.state='claimed' AND w.lease_expires_at>clock_timestamp()
         AND c.job_uid=w.gateway_creation_receipt AND c.image_digest=w.gateway_image_digest`,
      [claim.idempotencyKey, claim.claimToken],
    );
    return rows[0] as ReleasedGatewayInspection | undefined;
  }

  /** A saved refusal permits only cleanup. Keep the exact denial facts for
   * the single audit receipt written with terminal failure, even on takeover. */
  async retainGatewayRefusal(
    claim: WorkClaim,
    code: string,
    kind?: "agent" | "configuration",
    evidence?: AuthorizationEvidence,
  ): Promise<void> {
    validateClaim(claim);
    const r = await this.client.query(
      `UPDATE occ.gateway_version_continuations c SET
      private_version=NULL,refusal_code=$3,denied_kind=$4,grant_evidence=$5::jsonb
      FROM occ.controller_work w WHERE w.idempotency_key=$1 AND w.claim_token=$2::uuid
      AND w.state='claimed' AND w.lease_expires_at>clock_timestamp() AND c.work_id=w.idempotency_key
      AND c.consumed_by=w.claim_token AND c.taken AND c.refusal_code IS NULL RETURNING c.work_id`,
      [
        claim.idempotencyKey,
        claim.claimToken,
        safeFailureCode(code),
        kind ?? null,
        evidence === undefined ? null : JSON.stringify(evidence),
      ],
    );
    if (r.rows.length !== 1) {
      throw new WorkClaimLostError();
    }
  }

  async gatewaySavedRefusal(claim: WorkClaim): Promise<
    | {
        code: string;
        kind: "agent" | "configuration" | null;
        evidence: AuthorizationEvidence | null;
      }
    | undefined
  > {
    validateClaim(claim);
    const r = await this.client.query(
      `SELECT c.refusal_code AS code,c.denied_kind AS kind,c.grant_evidence AS evidence
      FROM occ.gateway_version_continuations c JOIN occ.controller_work w ON w.idempotency_key=c.work_id
      WHERE w.idempotency_key=$1 AND w.claim_token=$2::uuid AND w.state='claimed' AND w.lease_expires_at>clock_timestamp()
      AND c.refusal_code IS NOT NULL`,
      [claim.idempotencyKey, claim.claimToken],
    );
    return r.rows[0] as
      | {
          code: string;
          kind: "agent" | "configuration" | null;
          evidence: AuthorizationEvidence | null;
        }
      | undefined;
  }

  /** Claim bound the handoff before returning, even if its worker never called take. */
  async takeGatewayContinuation(
    claim: WorkClaim,
  ): Promise<{ released: ReleasedGatewayInspection; version?: string } | undefined> {
    validateClaim(claim);
    const { rows } = await this.client.query(
      `UPDATE occ.gateway_version_continuations c SET taken=true FROM occ.controller_work w
       WHERE w.idempotency_key=$1 AND w.claim_token=$2::uuid AND w.state='claimed'
         AND w.lease_expires_at>clock_timestamp() AND w.work_kind='gateway_version'
         AND c.work_id=w.idempotency_key AND c.consumed_by=w.claim_token AND NOT c.taken
         AND c.job_uid=w.gateway_creation_receipt AND c.image_digest=w.gateway_image_digest
       RETURNING c.job_uid AS "jobUid", c.pod_uid AS "podUid", c.pod_name AS "podName", c.image_digest AS "imageDigest",
         c.config_digest AS "configDigest", c.deadline_ms::float8 AS "deadlineMs", c.private_version AS version`,
      [claim.idempotencyKey, claim.claimToken],
    );
    const row = rows[0] as (ReleasedGatewayInspection & { version: string | null }) | undefined;
    if (!row) {
      return undefined;
    }
    const { version, ...released } = row;
    return { released, ...(version === null ? {} : { version }) };
  }

  /** Ordinary work never reads this table. An absent legacy receipt is not proof of placement. */
  async gatewayVersionPlacement(claim: WorkClaim): Promise<string | undefined> {
    validateClaim(claim);
    const result = await this.client.query(
      `SELECT p.receipt FROM occ.controller_work AS w
       LEFT JOIN occ.gateway_version_placements AS p ON p.work_id=w.idempotency_key
       WHERE w.idempotency_key=$1 AND w.claim_token=$2::uuid AND w.state='claimed'
         AND w.lease_expires_at>clock_timestamp() AND w.work_kind='gateway_version'`,
      [claim.idempotencyKey, claim.claimToken],
    );
    if (result.rows.length !== 1) {
      throw new WorkClaimLostError();
    }
    const receipt = (result.rows[0] as { receipt: string | null }).receipt;
    return receipt ?? undefined;
  }

  async complete(
    claim: WorkClaim,
    result: WorkResult & { readonly candidateStopped?: true } = {},
  ): Promise<void> {
    validateClaim(claim);
    const reasonCode = safeFailureCode(result.code ?? "RECONCILE_SUCCEEDED");
    const resultData = validateSuccessResultData(result.resultData);
    const completed = await this.client.query(
      `WITH transitioned AS (
         UPDATE occ.controller_work
         SET state = 'succeeded',
             claim_token = NULL,
             lease_expires_at = NULL,
             completed_at = clock_timestamp(),
             reason_code = $5::text,
             result_data = $6::jsonb,
             ${result.gatewayPackageVersion === undefined ? "" : "gateway_package_version = $8::text,"}
             updated_at = clock_timestamp()
         WHERE idempotency_key = $1
           AND state = 'claimed'
           AND claim_token = $2::uuid
           AND lease_expires_at > clock_timestamp()
         RETURNING *, ${provisioningAuditAgentSql("controller_work")}
       ), ${RECORD_PROGRESS_SQL}`,
      [
        claim.idempotencyKey,
        claim.claimToken,
        "success",
        reasonCode,
        reasonCode,
        resultData === undefined ? null : JSON.stringify(resultData),
        result.candidateStopped ? JSON.stringify({ candidateStopped: true }) : null,
        ...(result.gatewayPackageVersion === undefined ? [] : [result.gatewayPackageVersion]),
      ],
    );
    if (completed.rows.length === 0) {
      throw new WorkClaimLostError();
    }
    this.observe(completed.rows[0], "reconcile", reasonCode, "success");
  }

  async completeAgentDeletion(
    claim: WorkClaim,
    namespaceId: string,
    agentId: string,
  ): Promise<
    | "cleanup-pending"
    | { readonly status: "completed"; readonly rows: readonly AgentDeletionResultRow[] }
  > {
    validateClaim(claim);
    nonempty(namespaceId, "Agent deletion Namespace ID");
    nonempty(agentId, "Agent deletion Agent ID");
    const completed = await this.client.query(
      `SELECT r.completed, (r.removed_binding).id AS binding_id,
         (r.removed_binding).identity_subject_id, (r.removed_binding).group_subject_id,
         (r.removed_binding).role_id, (r.removed_binding).resource_kind AS binding_resource_kind,
         (r.removed_binding).resource_id AS binding_resource_id,
         (r.removed_restriction).id AS restriction_id,
         (r.removed_restriction).namespace_id AS restriction_namespace_id,
         (r.removed_restriction).action AS restriction_action,
         (r.removed_restriction).resource_kind AS restriction_resource_kind,
         (r.removed_restriction).resource_id AS restriction_resource_id,
         (r.removed_restriction).effect AS restriction_effect,
         (r.tombstone).deleted_at, (r.tombstone).deleted_by_actor_id, (r.tombstone).audit_disposition
       FROM occ.finalize_agent_deletion_result($1::text,$2::text,$3::text,$4::uuid) r`,
      [namespaceId, agentId, claim.idempotencyKey, claim.claimToken],
    );
    const outcome = (completed.rows[0] as { completed?: unknown } | undefined)?.completed;
    if (outcome === null) {
      return "cleanup-pending";
    }
    if (outcome !== true) {
      throw new WorkClaimLostError();
    }
    return { status: "completed", rows: completed.rows as AgentDeletionResultRow[] };
  }

  /**
   * `recordEvidence: false` is for a caller that knows this deferral repeats the waiting state it
   * already recorded for the same work item (the evidence lookup covers revision work only).
   * `repeatEvidence: true` records a deferral even when it repeats the latest evidence, for a
   * wait whose deferrals are minutes apart and whose readers need to see it is still retrying.
   */
  async defer(
    claim: WorkClaim,
    pending: DeferredWork,
    options: {
      readonly delayMs?: number;
      readonly recordEvidence?: boolean;
      readonly repeatEvidence?: boolean;
    } = {},
  ): Promise<void> {
    validateClaim(claim);
    if (options.delayMs !== undefined && !isPositiveSafeInteger(options.delayMs)) {
      throw new ScopeViolationError("The deferred Work delay is invalid.");
    }
    if (
      (options.recordEvidence !== undefined && typeof options.recordEvidence !== "boolean") ||
      (options.repeatEvidence !== undefined && typeof options.repeatEvidence !== "boolean")
    ) {
      throw new ScopeViolationError("The deferred Work evidence option is invalid.");
    }
    const deferred = await this.client.query(
      `WITH transitioned AS (
         UPDATE occ.controller_work
         SET state = 'queued',
             attempt_count = GREATEST(attempt_count - 1, 0),
             available_at = clock_timestamp() +
               COALESCE($8::double precision, ${backoffDelayMsSql("attempt_count", "$5", "$6", "$7")}) * interval '1 millisecond',
             claim_token = NULL,
             lease_expires_at = NULL,
             updated_at = clock_timestamp()
         WHERE idempotency_key = $1
           AND state = 'claimed'
           AND claim_token = $2::uuid
           AND lease_expires_at > clock_timestamp()
         RETURNING *, ${provisioningAuditAgentSql("controller_work")}
       ), ${RECORD_DEFER_PROGRESS_SQL}`,
      [
        claim.idempotencyKey,
        claim.claimToken,
        "success",
        safeFailureCode(pending.code),
        MAX_BACKOFF_MS,
        INITIAL_BACKOFF_MS,
        this.nextRandom(),
        options.delayMs ?? null,
        options.recordEvidence ?? true,
        pending.refusal === undefined ? null : safeFailureCode(pending.refusal),
        options.repeatEvidence ?? false,
        pending.refusal !== undefined && pending.stopYielded === true,
      ],
    );
    if (deferred.rows.length === 0) {
      throw new WorkClaimLostError();
    }
    const work = asWork(deferred.rows[0]);
    const progress =
      (deferred.rows[0] as { progress_recorded?: boolean }).progress_recorded === true;
    const record = progress || (work.revisionId === undefined && (options.recordEvidence ?? true));
    if (record || work.auditAttemptId !== undefined) {
      this.observe(
        deferred.rows[0],
        record ? "reconcile" : CONTROLLER_WORK_AUDIT_ACTIONS.deferred,
        safeFailureCode(pending.code),
        "success",
        {
          details: {
            ...(pending.refusal === undefined ? {} : { refusal: pending.refusal }),
            ...(pending.stopYielded ? { stopYielded: true } : {}),
          },
        },
      );
    }
  }

  async retry(claim: WorkClaim, failure: RetryableFailure): Promise<void> {
    validateClaim(claim);
    const failureCode = safeFailureCode(failure.code);
    const jitter = this.nextRandom();
    const exhausted = `(attempt_count >= $5::integer AND NOT ${durableCleanupSql("work")})`;
    const retried = await this.client.query(
      `WITH transitioned AS (
         UPDATE occ.controller_work AS work
         SET state = CASE
               WHEN ${exhausted} THEN 'failed_permanent'
               ELSE 'queued'
             END,
             available_at = CASE
               WHEN ${exhausted} THEN available_at
               ELSE clock_timestamp() +
                 ${backoffDelayMsSql("attempt_count", "$6", "$7", "$8")} * interval '1 millisecond'
             END,
             claim_token = NULL,
             lease_expires_at = NULL,
             completed_at = CASE
               WHEN ${exhausted} THEN clock_timestamp()
               ELSE NULL
             END,
             reason_code = CASE
               WHEN ${exhausted} THEN $4::text
               ELSE NULL
             END,
             result_data = NULL,
             updated_at = clock_timestamp()
         WHERE idempotency_key = $1
           AND state = 'claimed'
           AND claim_token = $2::uuid
           AND lease_expires_at > clock_timestamp()
         RETURNING *, ${provisioningAuditAgentSql("work")}
       ), ${transferRepositoryCleanupSql("false", "false")} ${SETTLE_PROVISIONING_FAILURE_SQL}
       ${recordProgressCteSql()} SELECT transitioned.*, ${cleanupSuccessorsSql} AS cleanup_successors FROM transitioned`,
      [
        claim.idempotencyKey,
        claim.claimToken,
        "failure",
        failureCode,
        this.maxAttempts,
        MAX_BACKOFF_MS,
        INITIAL_BACKOFF_MS,
        jitter,
      ],
    );
    if (retried.rows.length === 0) {
      throw new WorkClaimLostError();
    }
    this.observe(retried.rows[0], "reconcile", failureCode, "failure");
    this.observeSuccessors(retried.rows[0]);
  }

  async fail(
    claim: WorkClaim,
    failure: PermanentFailure,
    options: {
      readonly continuingRevision?: true;
      readonly candidateNotStarted?: true;
      readonly candidateStopped?: true;
    } = {},
  ): Promise<void> {
    validateClaim(claim);
    const failureCode = safeFailureCode(failure.code);
    const data = validateFailureData(failureCode, failure.data);
    // A lost claimant can still complete an earlier write after this stop.
    const candidateStopped =
      options.candidateStopped === true &&
      (await this.findWorkAttempt(claim.idempotencyKey, "LEASE_EXPIRED")) === undefined;
    const continuingRevision = options.continuingRevision === true;
    const maintenanceKey = MAINTENANCE_KEY.exec(claim.idempotencyKey);
    if (
      continuingRevision &&
      (maintenanceKey === null || maintenanceKey[0] !== claim.idempotencyKey) &&
      !REVISION_RECONCILE_KEY.test(claim.idempotencyKey)
    ) {
      throw new ScopeViolationError(
        "Only an active revision's deployment or maintenance can continue after failure.",
      );
    }
    // continuing_agent locks the Agent without its Namespace. Callers that continue a
    // revision must already hold the Namespace (then the Agent) in this transaction, as
    // the worker does, or this deadlocks with admission's Namespace-then-Agent order.
    const failed = await this.client.query(
      `WITH source AS MATERIALIZED (
         SELECT * FROM occ.controller_work AS work
         WHERE work.idempotency_key = $1 AND work.state = 'claimed'
           AND work.claim_token = $2::uuid AND work.lease_expires_at > clock_timestamp()
         FOR UPDATE OF work
       ), continuing_agent AS MATERIALIZED (
         SELECT agent.namespace_id, agent.id, agent.active_revision_id, agent.desired_runtime_state
         FROM occ.agents AS agent
         JOIN source ON source.namespace_id = agent.namespace_id AND source.agent_id = agent.id
         WHERE $7::boolean
         FOR UPDATE OF agent
       ), eligible AS (
         SELECT source.* FROM source
         WHERE NOT ${repositoryCleanupSql("source")}
           AND (NOT $7::boolean OR EXISTS (
             SELECT 1 FROM continuing_agent AS agent
             JOIN occ.agent_revisions AS revision
               ON revision.namespace_id = agent.namespace_id AND revision.agent_id = agent.id
               AND revision.id = agent.active_revision_id
             JOIN occ.namespaces AS namespace ON namespace.id = agent.namespace_id
             WHERE source.revision_id = revision.id AND source.namespace_target IS NULL
               AND source.agent_target IS NULL AND agent.desired_runtime_state = 'running'
               AND namespace.status = 'ready' AND namespace.deleted_at IS NULL
               AND (source.idempotency_key ~
                 ('^agent_revision:' || revision.id || ':maintenance:(0|[1-9][0-9]*)$')
                 OR source.idempotency_key = 'agent_revision:' || revision.id || ':reconcile')
               AND (revision.admitted_spec->'repository_credentials' IS NULL OR
                 revision.admitted_spec #>> '{repository_credentials,authorization}' = 'credential_source' OR
                 occ.repository_standing_execution_is_current(revision.admitted_spec->'repository_credentials',revision.namespace_id,revision.agent_id,revision.id) OR
                 (revision.admitted_spec #>> '{repository_credentials,deadlineWallMs}')::bigint >
                   EXTRACT(EPOCH FROM clock_timestamp()) * 1000 OR
                 ${withdrawnStandingMaintenanceSql("source")})
           ))
       ), transitioned AS (
         UPDATE occ.controller_work AS work
         SET state = 'failed_permanent',
             claim_token = NULL,
             lease_expires_at = NULL,
             completed_at = clock_timestamp(),
             reason_code = $5::text,
             result_data = $6::jsonb,
             updated_at = clock_timestamp()
         FROM eligible
         WHERE work.idempotency_key = eligible.idempotency_key
           AND work.lease_expires_at > clock_timestamp()
         RETURNING work.*, ${provisioningAuditAgentSql("work")}
       ), ${transferRepositoryCleanupSql("$7::boolean", "source.reason_code = 'REPOSITORY_CREDENTIAL_DEADLINE_EXCEEDED'")} ${SETTLE_PROVISIONING_FAILURE_SQL}
       ${recordProgressCteSql({ details: "$8::jsonb" })}
       SELECT EXISTS (SELECT 1 FROM source) AS claim_current,
         EXISTS (SELECT 1 FROM transitioned) AS failed, (SELECT row_to_json(transitioned) FROM transitioned) AS work,
         ${cleanupSuccessorsSql} AS cleanup_successors`,
      [
        claim.idempotencyKey,
        claim.claimToken,
        "failure",
        failureCode,
        failureCode,
        data === undefined ? null : JSON.stringify(data),
        continuingRevision,
        JSON.stringify({
          candidateNotStarted: options.candidateNotStarted,
          ...(candidateStopped ? { candidateStopped: true } : {}),
        }),
      ],
    );
    const result = failed.rows[0] as
      | { claim_current: boolean; failed: boolean; work: unknown; cleanup_successors: unknown }
      | undefined;
    if (result?.claim_current !== true) {
      throw new WorkClaimLostError();
    }
    if (!result.failed) {
      throw new ScopeViolationError(
        "Cleanup cannot be abandoned, and maintenance continuation requires a current active revision.",
      );
    }
    const failureDetails = {
      ...(options.candidateNotStarted ? { candidateNotStarted: true } : {}),
      ...(candidateStopped ? { candidateStopped: true } : {}),
    };
    this.observe(
      result.work,
      "reconcile",
      failureCode,
      "failure",
      Object.keys(failureDetails).length > 0 ? { details: failureDetails } : {},
    );
    this.observeSuccessors(result);
  }

  private observeSuccessors(row: unknown): void {
    if (!this.controlPlaneAuditEnabled || typeof row !== "object" || row === null) {
      return;
    }
    const successors = row as { cleanup_successors?: unknown; maintenance_successors?: unknown };
    for (const [items, reason] of [
      [successors.cleanup_successors, "REPOSITORY_CLEANUP_QUEUED"],
      [successors.maintenance_successors, "MAINTENANCE_RECOVERY_QUEUED"],
    ] as const) {
      if (!Array.isArray(items)) {
        continue;
      }
      for (const item of items) {
        try {
          this.observe(item, CONTROLLER_WORK_AUDIT_ACTIONS.queued, reason, "success");
        } catch {
          // Formatting an observation cannot change committed successor work.
        }
      }
    }
  }

  private async withReadCommittedTransaction<T>(
    work: (client: PostgresQueryClient) => Promise<T>,
  ): Promise<T> {
    if (isPoolLike(this.client)) {
      const conn = await this.client.connect();
      let started = false;
      let discard = false;
      try {
        await conn.query("BEGIN ISOLATION LEVEL READ COMMITTED");
        started = true;
        const result = await work(conn);
        await conn.query("COMMIT");
        started = false;
        return result;
      } catch (error) {
        if (started) {
          try {
            await conn.query("ROLLBACK");
          } catch {
            discard = true;
          }
        } else {
          discard = true;
        }
        throw error;
      } finally {
        conn.release(discard);
      }
    }
    let inTransaction = true;
    try {
      await this.client.query("SAVEPOINT occ_recover_stale_probe");
      await this.client.query("RELEASE SAVEPOINT occ_recover_stale_probe");
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === "25P01") {
        inTransaction = false;
      } else {
        throw error;
      }
    }
    if (inTransaction) {
      const isolation = await this.client.query("SHOW transaction_isolation");
      const level = (isolation.rows[0] as { transaction_isolation?: unknown } | undefined)
        ?.transaction_isolation;
      if (level !== "read committed") {
        throw new ScopeViolationError(
          "Staged withdrawal recovery requires a READ COMMITTED transaction.",
        );
      }
      return work(this.client);
    }
    let started = false;
    try {
      await this.client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      started = true;
      const result = await work(this.client);
      await this.client.query("COMMIT");
      started = false;
      return result;
    } catch (error) {
      if (started) {
        try {
          await this.client.query("ROLLBACK");
        } catch {
          // Preserve the original failure.
        }
      }
      throw error;
    }
  }

  async recoverStale(input: RecoveryRequest = {}): Promise<RecoverySummary> {
    const requestedLimit = positiveInteger(input.limit ?? DEFAULT_RECOVERY_LIMIT, "Recovery limit");
    if (requestedLimit > MAX_RECOVERY_LIMIT) {
      throw new ScopeViolationError(`Recovery limit cannot exceed ${MAX_RECOVERY_LIMIT}.`);
    }
    const recovering =
      "work.idempotency_key IN (SELECT idempotency_key FROM recovering_activations)";
    const refusedStop =
      "work.idempotency_key IN (SELECT idempotency_key FROM recovering_refused_stops)";
    const predecessorStop =
      "work.idempotency_key IN (SELECT idempotency_key FROM recovering_predecessor_stops)";
    const exhaustedClaim = `(work.attempt_count >= $2::integer AND NOT ${durableCleanupSql("work")} AND NOT ${recovering} AND NOT ${refusedStop} AND NOT ${predecessorStop})`;
    const driver = this.stagedRetirementDriver;
    if (driver !== undefined) {
      // Acquire Namespace FOR NO KEY UPDATE and Agent FOR UPDATE locks in a first statement inside
      // an explicit READ COMMITTED transaction, then classify withdrawals and commit
      // failures/retirement in a subsequent statement so any withdrawal that committed while
      // waiting on the lock is visible in the fresh statement snapshot.
      const withdrawnActivation =
        "work.idempotency_key IN (SELECT idempotency_key FROM withdrawn_staged_activations)";
      const { staleRows, exhaustedResultRows } = await this.withReadCommittedTransaction(
        async (client) => {
          const locked = await client.query(
            `WITH stale_candidates AS MATERIALIZED (
               SELECT work.idempotency_key, work.namespace_id, work.agent_id, work.revision_id,
                      work.attempt_count, work.namespace_target, work.agent_target,
                      'stale'::text AS bucket
               FROM occ.controller_work AS work
               WHERE work.state = 'claimed'
                 AND work.lease_expires_at <= clock_timestamp()
                 ${this.namespaceFilter("work")}
               ORDER BY work.lease_expires_at, work.idempotency_key
               FOR UPDATE SKIP LOCKED
               LIMIT $1::integer
             ), exhausted_candidates AS MATERIALIZED (
               SELECT work.idempotency_key, work.namespace_id, work.agent_id, work.revision_id,
                      work.attempt_count, work.namespace_target, work.agent_target,
                      'exhausted'::text AS bucket
               FROM occ.controller_work AS work
               WHERE work.state = 'queued'
                 AND work.attempt_count >= $2::integer
                 AND NOT ${durableCleanupSql("work")}
                 ${this.namespaceFilter("work")}
               ORDER BY work.available_at, work.created_at, work.idempotency_key
               FOR UPDATE SKIP LOCKED
               LIMIT $1::integer
             ), all_candidates AS MATERIALIZED (
               SELECT * FROM stale_candidates
               UNION ALL
               SELECT * FROM exhausted_candidates
             ), lock_sources AS MATERIALIZED (
               SELECT DISTINCT candidate.namespace_id, candidate.agent_id, candidate.namespace_target
               FROM all_candidates AS candidate
               WHERE candidate.attempt_count >= $2::integer
             ), locked_namespaces AS MATERIALIZED (
               SELECT namespace.id
               FROM occ.namespaces AS namespace
               WHERE namespace.id IN (SELECT namespace_id FROM lock_sources)
               ORDER BY namespace.id
               FOR NO KEY UPDATE OF namespace
             ), locked_agents AS MATERIALIZED (
               SELECT agent.namespace_id, agent.id
               FROM occ.agents AS agent
               JOIN locked_namespaces AS namespace ON namespace.id = agent.namespace_id
               WHERE EXISTS (
                 SELECT 1 FROM lock_sources AS source
                 WHERE source.namespace_id = agent.namespace_id
                   AND (source.agent_id = agent.id OR source.namespace_target = 'deleted')
               )
               ORDER BY agent.namespace_id, agent.id
               FOR UPDATE OF agent
             )
             SELECT candidate.idempotency_key, candidate.bucket
             FROM all_candidates AS candidate
             WHERE (SELECT count(*) FROM locked_namespaces) >= 0
               AND (SELECT count(*) FROM locked_agents) >= 0`,
            [requestedLimit, this.maxAttempts],
          );
          const staleKeys: string[] = [];
          const exhaustedKeys: string[] = [];
          for (const raw of locked.rows) {
            const row = raw as { idempotency_key: string; bucket: string };
            if (row.bucket === "stale") {
              staleKeys.push(row.idempotency_key);
            } else if (row.bucket === "exhausted") {
              exhaustedKeys.push(row.idempotency_key);
            }
          }
          const staleRows =
            staleKeys.length === 0
              ? []
              : (
                  await client.query(
                    `WITH candidates AS (
                       SELECT idempotency_key
                       FROM occ.controller_work
                       WHERE idempotency_key = ANY($1::text[])
                       FOR UPDATE
                     ), ${continuingMaintenanceSql("candidates", "$8", "$9")} ${RECOVERING_ACTIVATIONS_SQL}
                     ${RECOVERING_REFUSED_STOPS_SQL} ${recoveringPredecessorStopsSql(
                       "candidates",
                       `work.idempotency_key NOT IN (SELECT idempotency_key FROM recovering_activations)
                        AND work.idempotency_key NOT IN (SELECT idempotency_key FROM recovering_refused_stops)
                        AND work.idempotency_key NOT IN (SELECT idempotency_key FROM withdrawn_staged_activations)`,
                     )} transitioned AS (
                       UPDATE occ.controller_work AS work
                       SET state = CASE
                             WHEN ${exhaustedClaim} THEN 'failed_permanent'
                             ELSE 'queued'
                           END,
                           attempt_count = CASE
                             WHEN ${recovering} OR ${predecessorStop} THEN GREATEST($2::integer - 1, 0)
                             WHEN ${refusedStop} THEN GREATEST(work.attempt_count - 1, 0)
                             ELSE work.attempt_count
                           END,
                           available_at = CASE
                             WHEN ${exhaustedClaim} THEN work.available_at
                             -- The runtime already runs, or a half-stopped predecessor waits: nothing to back
                             -- off from.
                             WHEN ${recovering} OR ${predecessorStop} THEN clock_timestamp() +
                               $6::double precision * $7::double precision * interval '1 millisecond'
                             ELSE clock_timestamp() +
                               ${backoffDelayMsSql("work.attempt_count", "$5", "$6", "$7")} * interval '1 millisecond'
                           END,
                           claim_token = NULL,
                           lease_expires_at = NULL,
                           completed_at = CASE
                             WHEN ${exhaustedClaim} THEN clock_timestamp()
                             ELSE NULL
                           END,
                           reason_code = CASE
                             WHEN ${exhaustedClaim} THEN
                               CASE WHEN ${withdrawnActivation} THEN 'CREDENTIAL_WITHDRAWN' ELSE $4::text END
                             ELSE NULL
                           END,
                           result_data = NULL,
                           updated_at = clock_timestamp()
                       FROM candidates
                       WHERE work.idempotency_key = candidates.idempotency_key
                       RETURNING work.*, ${provisioningAuditAgentSql("work")}
                     ), ${RECOVER_PLATFORM_CANDIDATES_SQL} ${continueMaintenanceSql("$5")} ${FAIL_EXHAUSTED_NAMESPACES_SQL},
                     ${transferRepositoryCleanupSql(
                       CONTINUING_MAINTENANCE_SOURCE_SQL,
                       "true",
                       WITHDRAWN_STAGED_ACTIVATION_SOURCE_SQL,
                     )}
                     ${SETTLE_PROVISIONING_FAILURE_SQL}
                     ${recordProgressCteSql({
                       reasonCode: `CASE WHEN transitioned.idempotency_key IN (SELECT idempotency_key FROM recovering_activations)
                          THEN '${ACTIVE_REVISION_RECOVERY}'
                          WHEN transitioned.idempotency_key IN (SELECT idempotency_key FROM recovering_predecessor_stops)
                          THEN '${PREDECESSOR_STOP_RECOVERY}'
                          WHEN transitioned.idempotency_key IN (SELECT idempotency_key FROM withdrawn_staged_activations)
                          THEN 'CREDENTIAL_WITHDRAWN' ELSE $4::text END`,
                       details: `COALESCE((SELECT jsonb_build_object('refusal', stop.refusal)
                          FROM recovering_refused_stops AS stop
                          WHERE stop.idempotency_key = transitioned.idempotency_key), '{}'::jsonb)`,
                     })}
                     SELECT transitioned.*, progress.reason_code AS progress_reason, progress.refusal AS progress_refusal,
                       CASE WHEN row_number() OVER (ORDER BY transitioned.idempotency_key)=1 THEN ${cleanupSuccessorsSql} END AS cleanup_successors,
                       CASE WHEN row_number() OVER (ORDER BY transitioned.idempotency_key)=1 THEN ${maintenanceSuccessorsSql} END AS maintenance_successors
                     FROM transitioned LEFT JOIN progress ON progress.work_id = transitioned.idempotency_key
                     ORDER BY transitioned.idempotency_key`,
                    [
                      staleKeys,
                      this.maxAttempts,
                      "failure",
                      "LEASE_EXPIRED",
                      MAX_BACKOFF_MS,
                      INITIAL_BACKOFF_MS,
                      this.nextRandom(),
                      driver.id,
                      driver.implementation,
                    ],
                  )
                ).rows;

          const exhaustedResultRows =
            exhaustedKeys.length === 0
              ? []
              : (
                  await client.query(
                    `WITH candidates AS (
                       SELECT idempotency_key
                       FROM occ.controller_work
                       WHERE idempotency_key = ANY($1::text[])
                       FOR UPDATE
                     ), ${continuingMaintenanceSql("candidates", "$6", "$7")} ${recoveringPredecessorStopsSql(
                       "candidates",
                       "work.idempotency_key NOT IN (SELECT idempotency_key FROM withdrawn_staged_activations)",
                     )} transitioned AS (
                       -- A requeued row keeps its available_at: it was already queued.
                       UPDATE occ.controller_work AS work
                       SET state = CASE WHEN ${predecessorStop} THEN 'queued' ELSE 'failed_permanent' END,
                           attempt_count = CASE
                             WHEN ${predecessorStop} THEN GREATEST($2::integer - 1, 0)
                             ELSE work.attempt_count
                           END,
                           completed_at = CASE WHEN ${predecessorStop} THEN NULL ELSE clock_timestamp() END,
                           reason_code = CASE
                             WHEN ${predecessorStop} THEN NULL
                             WHEN ${withdrawnActivation} THEN 'CREDENTIAL_WITHDRAWN'
                             ELSE $4::text
                           END,
                           result_data = NULL,
                           updated_at = clock_timestamp()
                       FROM candidates
                       WHERE work.idempotency_key = candidates.idempotency_key
                       RETURNING work.*, ${provisioningAuditAgentSql("work")}
                     ), ${RECOVER_PLATFORM_CANDIDATES_SQL} ${continueMaintenanceSql("$5")} ${FAIL_EXHAUSTED_NAMESPACES_SQL},
                     ${transferRepositoryCleanupSql(
                       CONTINUING_MAINTENANCE_SOURCE_SQL,
                       "true",
                       WITHDRAWN_STAGED_ACTIVATION_SOURCE_SQL,
                     )}
                     ${SETTLE_PROVISIONING_FAILURE_SQL}
                     ${recordProgressCteSql({
                       reasonCode: `CASE WHEN transitioned.state = 'queued' THEN '${PREDECESSOR_STOP_RECOVERY}'
                          WHEN transitioned.idempotency_key IN (SELECT idempotency_key FROM withdrawn_staged_activations)
                          THEN 'CREDENTIAL_WITHDRAWN' ELSE $4::text END`,
                     })}
                     SELECT transitioned.*, progress.reason_code AS progress_reason, progress.refusal AS progress_refusal,
                       CASE WHEN row_number() OVER (ORDER BY transitioned.idempotency_key)=1 THEN ${cleanupSuccessorsSql} END AS cleanup_successors,
                       CASE WHEN row_number() OVER (ORDER BY transitioned.idempotency_key)=1 THEN ${maintenanceSuccessorsSql} END AS maintenance_successors
                     FROM transitioned LEFT JOIN progress ON progress.work_id = transitioned.idempotency_key
                     ORDER BY transitioned.idempotency_key`,
                    [
                      exhaustedKeys,
                      this.maxAttempts,
                      "failure",
                      "MAX_ATTEMPTS_EXHAUSTED",
                      MAX_BACKOFF_MS,
                      driver.id,
                      driver.implementation,
                    ],
                  )
                ).rows;

          return { staleRows, exhaustedResultRows };
        },
      );
      for (const [rows, fallback] of [
        [staleRows, "LEASE_EXPIRED"],
        [exhaustedResultRows, "MAX_ATTEMPTS_EXHAUSTED"],
      ] as const) {
        for (const row of rows) {
          const progress = row as { progress_reason?: string; progress_refusal?: string };
          this.observe(
            row,
            "reconcile",
            progress.progress_reason ?? fallback,
            "failure",
            progress.progress_refusal ? { details: { refusal: progress.progress_refusal } } : {},
          );
        }
      }
      this.observeSuccessors(staleRows[0]);
      this.observeSuccessors(exhaustedResultRows[0]);
      const recovered = staleRows.map(asWork);
      const exhaustedRows = exhaustedResultRows.map(asWork);
      const exhaustedFailed = exhaustedRows.filter(({ state }) => state === "failed_permanent");
      const failed = [
        ...recovered.filter(({ state }) => state === "failed_permanent"),
        ...exhaustedFailed,
      ];
      return Object.freeze({
        recovered: recovered.length,
        requeued:
          recovered.filter(({ state }) => state === "queued").length +
          exhaustedRows.length -
          exhaustedFailed.length,
        failedPermanent: failed.length,
        exhaustedQueued: exhaustedFailed.length,
        failed: Object.freeze(failed),
      });
    }
    const stale = await this.client.query(
      `WITH candidates AS (
         SELECT idempotency_key
         FROM occ.controller_work
         WHERE state = 'claimed'
           AND lease_expires_at <= clock_timestamp()
           ${this.namespaceFilter()}
         ORDER BY lease_expires_at, idempotency_key
         FOR UPDATE SKIP LOCKED
         LIMIT $1::integer
       ), ${continuingMaintenanceSql("candidates")} ${RECOVERING_ACTIVATIONS_SQL}
       ${RECOVERING_REFUSED_STOPS_SQL} ${recoveringPredecessorStopsSql(
         "candidates",
         `work.idempotency_key NOT IN (SELECT idempotency_key FROM recovering_activations)
          AND work.idempotency_key NOT IN (SELECT idempotency_key FROM recovering_refused_stops)`,
       )} transitioned AS (
         UPDATE occ.controller_work AS work
         SET state = CASE
               WHEN ${exhaustedClaim} THEN 'failed_permanent'
               ELSE 'queued'
             END,
             attempt_count = CASE
               WHEN ${recovering} OR ${predecessorStop} THEN GREATEST($2::integer - 1, 0)
               WHEN ${refusedStop} THEN GREATEST(work.attempt_count - 1, 0)
               ELSE work.attempt_count
             END,
             available_at = CASE
               WHEN ${exhaustedClaim} THEN work.available_at
               -- The runtime already runs, or a half-stopped predecessor waits: nothing to back
               -- off from.
               WHEN ${recovering} OR ${predecessorStop} THEN clock_timestamp() +
                 $6::double precision * $7::double precision * interval '1 millisecond'
               ELSE clock_timestamp() +
                 ${backoffDelayMsSql("work.attempt_count", "$5", "$6", "$7")} * interval '1 millisecond'
             END,
             claim_token = NULL,
             lease_expires_at = NULL,
             completed_at = CASE
               WHEN ${exhaustedClaim} THEN clock_timestamp()
               ELSE NULL
             END,
             reason_code = CASE
               WHEN ${exhaustedClaim} THEN $4::text
               ELSE NULL
             END,
             result_data = NULL,
             updated_at = clock_timestamp()
         FROM candidates
         WHERE work.idempotency_key = candidates.idempotency_key
         RETURNING work.*, ${provisioningAuditAgentSql("work")}
       ), ${RECOVER_PLATFORM_CANDIDATES_SQL} ${continueMaintenanceSql("$5")} ${FAIL_EXHAUSTED_NAMESPACES_SQL},
       ${transferRepositoryCleanupSql(CONTINUING_MAINTENANCE_SOURCE_SQL, "true")}
       ${SETTLE_PROVISIONING_FAILURE_SQL}
       ${recordProgressCteSql({
         reasonCode: `CASE WHEN transitioned.idempotency_key IN (SELECT idempotency_key FROM recovering_activations)
            THEN '${ACTIVE_REVISION_RECOVERY}'
            WHEN transitioned.idempotency_key IN (SELECT idempotency_key FROM recovering_predecessor_stops)
            THEN '${PREDECESSOR_STOP_RECOVERY}' ELSE $4::text END`,
         details: `COALESCE((SELECT jsonb_build_object('refusal', stop.refusal)
            FROM recovering_refused_stops AS stop
            WHERE stop.idempotency_key = transitioned.idempotency_key), '{}'::jsonb)`,
       })}
       SELECT transitioned.*, progress.reason_code AS progress_reason, progress.refusal AS progress_refusal,
         CASE WHEN row_number() OVER (ORDER BY transitioned.idempotency_key)=1 THEN ${cleanupSuccessorsSql} END AS cleanup_successors,
         CASE WHEN row_number() OVER (ORDER BY transitioned.idempotency_key)=1 THEN ${maintenanceSuccessorsSql} END AS maintenance_successors
       FROM transitioned LEFT JOIN progress ON progress.work_id = transitioned.idempotency_key
       ORDER BY transitioned.idempotency_key`,
      [
        requestedLimit,
        this.maxAttempts,
        "failure",
        "LEASE_EXPIRED",
        MAX_BACKOFF_MS,
        INITIAL_BACKOFF_MS,
        this.nextRandom(),
      ],
    );

    const exhausted = await this.client.query(
      `WITH candidates AS (
         SELECT idempotency_key
         FROM occ.controller_work AS work
         WHERE state = 'queued'
           AND attempt_count >= $2::integer
           AND NOT ${durableCleanupSql("work")}
           ${this.namespaceFilter()}
         ORDER BY available_at, created_at, idempotency_key
         FOR UPDATE SKIP LOCKED
         LIMIT $1::integer
       ), ${continuingMaintenanceSql("candidates")} ${recoveringPredecessorStopsSql(
         "candidates",
         "true",
       )} transitioned AS (
         -- A requeued row keeps its available_at: it was already queued.
         UPDATE occ.controller_work AS work
         SET state = CASE WHEN ${predecessorStop} THEN 'queued' ELSE 'failed_permanent' END,
             attempt_count = CASE
               WHEN ${predecessorStop} THEN GREATEST($2::integer - 1, 0)
               ELSE work.attempt_count
             END,
             completed_at = CASE WHEN ${predecessorStop} THEN NULL ELSE clock_timestamp() END,
             reason_code = CASE WHEN ${predecessorStop} THEN NULL ELSE $4::text END,
             result_data = NULL,
             updated_at = clock_timestamp()
         FROM candidates
         WHERE work.idempotency_key = candidates.idempotency_key
         RETURNING work.*, ${provisioningAuditAgentSql("work")}
       ), ${RECOVER_PLATFORM_CANDIDATES_SQL} ${continueMaintenanceSql("$5")} ${FAIL_EXHAUSTED_NAMESPACES_SQL},
       ${transferRepositoryCleanupSql(CONTINUING_MAINTENANCE_SOURCE_SQL, "true")}
       ${SETTLE_PROVISIONING_FAILURE_SQL}
       ${recordProgressCteSql({
         reasonCode: `CASE WHEN transitioned.state = 'queued' THEN '${PREDECESSOR_STOP_RECOVERY}' ELSE $4::text END`,
       })}
       SELECT transitioned.*, progress.reason_code AS progress_reason, progress.refusal AS progress_refusal,
         CASE WHEN row_number() OVER (ORDER BY transitioned.idempotency_key)=1 THEN ${cleanupSuccessorsSql} END AS cleanup_successors,
         CASE WHEN row_number() OVER (ORDER BY transitioned.idempotency_key)=1 THEN ${maintenanceSuccessorsSql} END AS maintenance_successors
       FROM transitioned LEFT JOIN progress ON progress.work_id = transitioned.idempotency_key
       ORDER BY transitioned.idempotency_key`,
      [requestedLimit, this.maxAttempts, "failure", "MAX_ATTEMPTS_EXHAUSTED", MAX_BACKOFF_MS],
    );

    for (const [rows, fallback] of [
      [stale.rows, "LEASE_EXPIRED"],
      [exhausted.rows, "MAX_ATTEMPTS_EXHAUSTED"],
    ] as const) {
      for (const row of rows) {
        const progress = row as { progress_reason?: string; progress_refusal?: string };
        this.observe(
          row,
          "reconcile",
          progress.progress_reason ?? fallback,
          "failure",
          progress.progress_refusal ? { details: { refusal: progress.progress_refusal } } : {},
        );
      }
    }
    this.observeSuccessors(stale.rows[0]);
    this.observeSuccessors(exhausted.rows[0]);
    const recovered = stale.rows.map(asWork);
    const exhaustedRows = exhausted.rows.map(asWork);
    const exhaustedFailed = exhaustedRows.filter(({ state }) => state === "failed_permanent");
    const failed = [
      ...recovered.filter(({ state }) => state === "failed_permanent"),
      ...exhaustedFailed,
    ];
    return Object.freeze({
      recovered: recovered.length,
      requeued:
        recovered.filter(({ state }) => state === "queued").length +
        exhaustedRows.length -
        exhaustedFailed.length,
      failedPermanent: failed.length,
      exhaustedQueued: exhaustedFailed.length,
      failed: Object.freeze(failed),
    });
  }

  private observe(
    row: unknown,
    action: string,
    reasonCode: string,
    outcome: "success" | "failure",
    extra: Pick<WorkAuditObservation, "id" | "requestId" | "details"> = {},
  ): void {
    const work = asWork(row);
    const agentId = asRow(row).provisioning_agent_id;
    try {
      this.observeAudit?.({
        work,
        action,
        reasonCode,
        outcome,
        ...(agentId == null ? {} : { provisioningAgentId: agentId }),
        ...extra,
      });
    } catch {
      /* Audit cannot alter work. */
    }
  }

  private nextRandom(): number {
    const value = this.random();
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value >= 1) {
      throw new ScopeViolationError("Controller work retry jitter must be in the range [0, 1).");
    }
    return value;
  }

  // Queued Work a worker may claim now; `maxAttempts` names the bound parameter.
  private claimablePredicate(maxAttempts: string): string {
    return `work.state = 'queued'
               AND work.available_at <= clock_timestamp()
               AND (work.attempt_count < ${maxAttempts}::integer OR ${durableCleanupSql("work")})
               ${this.namespaceFilter("work")}
               AND NOT EXISTS (
                 SELECT 1
                 FROM occ.controller_work AS in_flight
                 WHERE in_flight.state = 'claimed'
                   AND COALESCE(in_flight.agent_id, in_flight.namespace_id) =
                       COALESCE(work.agent_id, work.namespace_id)
               )`;
  }

  private namespaceFilter(alias?: string): string {
    if (this.workKind === "all") {
      return "";
    }
    const prefix = alias === undefined ? "" : `${alias}.`;
    return `AND ${prefix}namespace_target IS NOT NULL
            AND ${prefix}agent_id IS NULL
            AND ${prefix}revision_id IS NULL`;
  }
}
