import {
  importConfigurationEffect,
  transitionImportEffect,
  importSenderStamp,
} from "../import-configuration-effect.ts";
import type { WorkClaim } from "../controller-work.ts";
import {
  GATEWAY_IMPORT_HELD,
  gatewayImportRetryExpired,
  GatewayImportDeadlineError,
  type FrozenGatewayImportPreview,
  type GatewayImportPreviewKey,
} from "../gateway-import.ts";
import { isDeepStrictEqual } from "node:util";
import { CONTROLLER_WORK_AUDIT_ACTIONS } from "@openclaw-enterprise/contracts";
import {
  PersistedStateInvalidError,
  ResourceConflictError,
  ResourceStateConflictError,
  ScopeViolationError,
  WorkClaimLostError,
} from "../errors.ts";
import type {
  AgentProvisioningCheckpoint,
  AgentProvisioningEffectSettlement,
  AgentProvisioningFailure,
  AgentProvisioningRecord,
  AgentProvisioningRepository,
  CreateAgentProvisioningRecord,
} from "../ports/agent-provisioning.ts";
import { beginProvisioningEffectProgress } from "../provisioning-effects.ts";
import {
  copyProvisioningRecord,
  phaseAtLeast,
  validateProvisioningCheckpoint,
  validateProvisioningCreate,
  validateProvisioningEffectSettlement,
  validateProvisioningFailure,
  validateProvisioningReplay,
} from "./agent-provisioning.ts";
import {
  timestamp,
  decodeQueryRows,
  jsonObject,
  optionalText,
  text,
  timestampDate,
  type PostgresRow,
} from "./postgres-row-helpers.ts";
import {
  asWork,
  type PostgresQueryClient,
  type PostgresWorkQueue,
  type WorkAuditObservation,
} from "./postgres-work-queue.ts";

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

const RESTORE_REMAINING_MS = `(1000 * extract(epoch FROM (
  (provisioning.plan->'gatewayRestore'->>'deadlineAt')::timestamptz - clock_timestamp()
)))::double precision`;

// Do not compare a retained staging deadline with the API host clock or the transaction start.
const GATEWAY_RETRY_EXPIRED = `(provisioning.plan ? 'gatewayRestore' AND
  (provisioning.plan->'gatewayRestore'->>'deadlineAt')::timestamptz <= clock_timestamp())`;

// Both rows matter: queue exhaustion after handoff can leave provisioning marked running.
// This is a plain joined read for revision workers; do not take a second claim lock.
function gatewayRestoreLifecycle(row: PostgresRow) {
  const status = text(row, "status");
  const queue = optionalText(row, "queue_state");
  const firstRevisionId = optionalText(row, "revision_id");
  const handedOff = text(row, "completed_phase") === "handoff";
  if (
    handedOff &&
    firstRevisionId &&
    status === "succeeded" &&
    queue === "succeeded" &&
    row.reason_code === "PROVISIONING_HANDOFF"
  ) {
    return { status: "released" } as const;
  }
  if (
    (status !== "running" && status !== "queued") ||
    (queue !== "claimed" && queue !== "queued") ||
    handedOff !== (firstRevisionId !== undefined) ||
    (handedOff && status !== "running")
  ) {
    throw new ResourceStateConflictError(GATEWAY_IMPORT_HELD);
  }
  const remainingMs = row.remaining_ms;
  if (typeof remainingMs !== "number" || !Number.isFinite(remainingMs)) {
    throw new PersistedStateInvalidError("The Gateway import job deadline is invalid.");
  }
  if (remainingMs <= 0) {
    throw new GatewayImportDeadlineError();
  }
  return { status: "held", remainingMs } as const;
}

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
  if (
    current.plan.gatewayRestore &&
    current.completedPhase === "admitted" &&
    (next.completedPhase !== "admitted" ||
      next.configurationId !== undefined ||
      next.agentId !== undefined)
  ) {
    const pinned = importConfigurationEffect(current);
    if (
      !pinned?.receipt ||
      current.progress.importCleanupOnly ||
      next.completedPhase !== "configuration" ||
      next.configurationId !== pinned.targetId ||
      !next.agentId
    ) {
      throw new ScopeViolationError(
        "Import Configuration recording requires its original confirmed operation.",
      );
    }
  }
  if (
    current.plan.gatewayRestore &&
    next.completedPhase === "admitted" &&
    next.progress !== undefined &&
    (!isDeepStrictEqual(next.progress.effectReceipt, current.progress.effectReceipt) ||
      !isDeepStrictEqual(next.progress.pendingEffect, current.progress.pendingEffect) ||
      next.progress.importSender !== current.progress.importSender ||
      next.progress.importCleanupOnly !== current.progress.importCleanupOnly ||
      next.progress.unrecordedConfigurationId !== current.progress.unrecordedConfigurationId)
  ) {
    throw new ScopeViolationError(
      "Import Configuration evidence can change only under its claimed recovery operation.",
    );
  }
  if (pendingEffectChanged(current.progress, next)) {
    throw new ScopeViolationError("Agent provisioning pending effects cannot be replaced.");
  }
}

export interface PostgresProvisioningDeps {
  readonly queue: PostgresWorkQueue;
  readonly requireInitialized: () => Promise<unknown>;
  readonly lockNamespace: (
    namespaceId: string,
    options?: { readonly includeDeleted?: boolean },
  ) => Promise<unknown>;
  readonly observeWorkAudit: (observation: WorkAuditObservation) => void;
}

export function postgresProvisioning(
  client: PostgresQueryClient,
  deps: PostgresProvisioningDeps,
): AgentProvisioningRepository {
  const { queue, requireInitialized, lockNamespace, observeWorkAudit } = deps;

  const findByWorkId: AgentProvisioningRepository["findByWorkId"] = async (workId) => {
    const found = decodeQueryRows(
      await client.query("SELECT * FROM occ.agent_provisioning_work WHERE work_id = $1", [workId]),
    );
    return found[0] === undefined ? undefined : provisioningRecordFromRow(found[0]);
  };

  const findByRequest: AgentProvisioningRepository["findByRequest"] = async (
    namespaceId,
    actorId,
    requestId,
  ) => {
    const found = decodeQueryRows(
      await client.query(
        `SELECT * FROM occ.agent_provisioning_work
           WHERE namespace_id = $1 AND actor_id = $2 AND request_id = $3`,
        [namespaceId, actorId, requestId],
      ),
    );
    return found[0] === undefined ? undefined : provisioningRecordFromRow(found[0]);
  };

  async function gatewayImportPreview(
    key: GatewayImportPreviewKey,
    consume: boolean,
  ): Promise<FrozenGatewayImportPreview | undefined> {
    const where = `installation_id = $1 AND namespace_id = $2 AND actor_id = $3
      AND preview_id = $4 AND consumed_at IS NULL AND expires_at > clock_timestamp()
      AND staging_retained_until > clock_timestamp() AND destination_binding_digest IS NOT NULL`;
    const fields = `expires_at, staging_retained_until, name, configuration, source_id, model_provider_id,
      compute_id, compute_implementation, restore_id, archive_digest, image_digest, inventory_digest,
      destination_binding_digest`;
    const rows = decodeQueryRows(
      await client.query(
        consume
          ? `UPDATE occ.gateway_import_previews SET consumed_at = clock_timestamp() WHERE ${where} RETURNING ${fields}`
          : `SELECT ${fields} FROM occ.gateway_import_previews WHERE ${where}`,
        [key.installationId, key.namespaceId, key.actorId, key.previewId],
      ),
    );
    const row = rows[0];
    if (!row) {
      return undefined;
    }
    const modelProviderId = optionalText(row, "model_provider_id");
    return {
      installationId: key.installationId,
      namespaceId: key.namespaceId,
      actorId: key.actorId,
      previewId: key.previewId,
      expiresAt: timestamp(row, "expires_at"),
      stagingRetainedUntil: timestamp(row, "staging_retained_until"),
      name: text(row, "name"),
      configuration: jsonObject(row.configuration),
      sourceId: text(row, "source_id"),
      ...(modelProviderId === undefined ? {} : { modelProviderId }),
      compute: { id: text(row, "compute_id"), implementation: text(row, "compute_implementation") },
      restoreId: text(row, "restore_id"),
      archiveDigest: text(row, "archive_digest"),
      imageDigest: text(row, "image_digest"),
      inventoryDigest: text(row, "inventory_digest"),
      destinationBindingDigest: text(row, "destination_binding_digest"),
    };
  }

  async function writeCheckpoint(
    claim: WorkClaim,
    checkpoint: AgentProvisioningCheckpoint,
    verifiedRestore = false,
  ) {
    const next = validateProvisioningCheckpoint(checkpoint);
    const current = await findByWorkId(claim.idempotencyKey);
    if (current === undefined) {
      throw new ResourceConflictError("The Agent provisioning record is unavailable.");
    }
    if (
      next.status === "succeeded" &&
      ((current.plan.gatewayRestore !== undefined) !== verifiedRestore ||
        (verifiedRestore && current.revisionId !== next.revisionId))
    ) {
      throw new ResourceStateConflictError(
        "Gateway import success requires verified first-revision receipts.",
      );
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
      throw new ScopeViolationError("Terminal Agent provisioning work cannot be checkpointed.");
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
                 AND (NOT (provisioning.plan ? 'gatewayRestore')
                      OR ((provisioning.plan->'gatewayRestore'->>'deadlineAt')::timestamptz > clock_timestamp()
                          AND NOT (provisioning.progress ? 'importCleanupOnly')))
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
      // If the deadline crossed during this write, the *owner* must still record failure
      // and compensate. Never grant that authority on a missing lease or changed progress.
      if (current.plan.gatewayRestore !== undefined) {
        const expired = await client.query(
          `WITH ${PROVISIONING_CLAIM_OWNER_CTE}
           SELECT 1 FROM owner JOIN occ.agent_provisioning_work AS provisioning
             ON provisioning.work_id = owner.idempotency_key
           WHERE provisioning.status NOT IN ('failed', 'succeeded', 'cancelled')
             AND provisioning.progress = $3::jsonb AND ${RESTORE_REMAINING_MS} <= 0`,
          [claim.idempotencyKey, claim.claimToken, JSON.stringify(current.progress)],
        );
        if (expired.rowCount === 1) {
          throw new GatewayImportDeadlineError();
        }
      }
      throw new WorkClaimLostError();
    }
    const completedWork = updated[0].completed_work;
    if (completedWork !== null && completedWork !== undefined) {
      const work = asWork(completedWork);
      if (work.auditAttemptId !== undefined) {
        observeWorkAudit({
          work,
          provisioningAgentId: updated[0].agent_id as string,
          action: CONTROLLER_WORK_AUDIT_ACTIONS.completed,
          reasonCode: "PROVISIONING_HANDOFF",
          outcome: "success",
        });
      }
    }
    return provisioningRecordFromRow(updated[0]);
  }

  return {
    findByWorkId,
    supportsDurableGatewayImportPreviews: async () => true,
    insertGatewayImportPreview: async (preview) => {
      await client.query(
        `INSERT INTO occ.gateway_import_previews (installation_id, namespace_id, actor_id, preview_id,
          expires_at, staging_retained_until, name, configuration, source_id, model_provider_id,
          compute_id, compute_implementation, restore_id, archive_digest, image_digest, inventory_digest,
          destination_binding_digest)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
        [
          preview.installationId,
          preview.namespaceId,
          preview.actorId,
          preview.previewId,
          preview.expiresAt,
          preview.stagingRetainedUntil,
          preview.name,
          JSON.stringify(preview.configuration),
          preview.sourceId,
          preview.modelProviderId ?? null,
          preview.compute.id,
          preview.compute.implementation,
          preview.restoreId,
          preview.archiveDigest,
          preview.imageDigest,
          preview.inventoryDigest,
          preview.destinationBindingDigest,
        ],
      );
    },
    findConsumedGatewayImportDigest: async (namespaceId, workId, sourceId) => {
      const [row] = decodeQueryRows(
        await client.query(
          `SELECT p.destination_binding_digest FROM occ.agent_provisioning_work AS job
         JOIN occ.gateway_import_previews AS p
           ON p.installation_id = (SELECT id FROM occ.installation)
          AND p.namespace_id = job.namespace_id AND p.actor_id = job.actor_id
          AND p.preview_id = job.plan->'gatewayRestore'->>'previewId'
          AND p.restore_id = job.plan->'gatewayRestore'->>'restoreId'
         WHERE job.namespace_id = $1 AND job.work_id = $2 AND p.source_id = $3
           AND p.consumed_at IS NOT NULL`,
          [namespaceId, workId, sourceId],
        ),
      );
      return row && optionalText(row, "destination_binding_digest");
    },
    findGatewayImportPreview: (key) => gatewayImportPreview(key, false),
    consumeGatewayImportPreview: (key) => gatewayImportPreview(key, true),
    findGatewayRestoreBinding: async (namespaceId, agentId) => {
      const rows = decodeQueryRows(
        await client.query(
          `SELECT provisioning.work_id, provisioning.status, provisioning.completed_phase, provisioning.revision_id,
                work.state AS queue_state, work.reason_code,
                plan->'gatewayRestore'->>'restoreId' AS restore_id,
                plan->'gatewayRestore'->>'archiveDigest' AS archive_digest,
                plan->'gatewayRestore'->>'imageDigest' AS image_digest,
                plan->'gatewayRestore'->>'workspaceManifestDigest' AS workspace_manifest_digest,
                plan->'gatewayRestore'->>'deadlineAt' AS deadline_at,
                ${RESTORE_REMAINING_MS} AS remaining_ms
         FROM occ.agent_provisioning_work AS provisioning
         LEFT JOIN occ.controller_work AS work ON work.idempotency_key = provisioning.work_id
         WHERE provisioning.namespace_id = $1 AND provisioning.agent_id = $2 AND plan ? 'gatewayRestore'`,
          [namespaceId, agentId],
        ),
      );
      const row = rows[0];
      if (row === undefined) {
        return undefined;
      }
      const firstRevisionId = optionalText(row, "revision_id");
      return {
        ...gatewayRestoreLifecycle(row),
        workId: text(row, "work_id"),
        deadlineAt: text(row, "deadline_at"),
        initialState: {
          namespaceId,
          agentId,
          restoreId: text(row, "restore_id"),
          archiveDigest: text(row, "archive_digest"),
          imageDigest: text(row, "image_digest"),
          workspaceManifestDigest: text(row, "workspace_manifest_digest"),
        },
        ...(firstRevisionId === undefined ? {} : { firstRevisionId }),
      };
    },
    findWithWork: async (workId) => {
      // One statement, one snapshot: separate reads under READ COMMITTED can pair a
      // job with a queue row from a later commit (a failed queue row, a running job).
      // PostgreSQL judges lease liveness on its own clock, as findWork does; a missing
      // queue row stays null because NULL || jsonb is NULL.
      const found = decodeQueryRows(
        await client.query(
          `SELECT provisioning.*, ${GATEWAY_RETRY_EXPIRED} AS gateway_restore_expired,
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
        ...(found[0].gateway_restore_expired === true
          ? { gatewayRestoreExpired: true as const }
          : {}),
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
             OR (provisioning.plan ? 'gatewayRestore' AND provisioning.completed_phase = 'admitted'
                 AND (provisioning.progress ? 'unrecordedConfigurationId' OR
                      provisioning.progress->'pendingEffect'->>'kind' = 'configuration'))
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
    findByRequest,
    create: async (input: CreateAgentProvisioningRecord, requestId) => {
      const record = validateProvisioningCreate(input);
      await requireInitialized();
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
      const existing = await findByRequest(record.namespaceId, record.actorId, record.requestId);
      if (existing === undefined) {
        throw new ResourceConflictError(
          "The Agent provisioning work could not be reserved with its accepted plan.",
        );
      }
      validateProvisioningReplay(existing, record);
      return Object.freeze({ record: existing, replayed: true });
    },
    beginEffect: async (claim, effect) => {
      const current = await findByWorkId(claim.idempotencyKey);
      if (current === undefined) {
        throw new ResourceConflictError("The Agent provisioning record is unavailable.");
      }
      const started = beginProvisioningEffectProgress(current, effect);
      const owner = recordValue(started.pendingEffect)?.owner;
      const progress =
        current.plan.gatewayRestore && effect.kind === "configuration" && typeof owner === "string"
          ? { ...started, importSender: importSenderStamp(claim, owner) }
          : started;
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
                 AND NOT (provisioning.plan ? 'gatewayRestore' AND provisioning.progress ? 'importCleanupOnly')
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
    checkpoint: (claim, checkpoint) => writeCheckpoint(claim, checkpoint),
    importConfigurationEffect: async (claim, operation, step) => {
      const [row] = decodeQueryRows(
        await client.query(
          `WITH ${PROVISIONING_CLAIM_OWNER_CTE}
         SELECT provisioning.* FROM owner JOIN occ.agent_provisioning_work AS provisioning
           ON provisioning.work_id = owner.idempotency_key
         WHERE provisioning.status IN ('queued','running')
           AND NOT EXISTS (SELECT 1 FROM occ.configurations AS c WHERE c.namespace_id = provisioning.namespace_id AND c.id=$3)
         FOR UPDATE OF provisioning`,
          [claim.idempotencyKey, claim.claimToken, operation.targetId],
        ),
      );
      if (!row) {
        throw new WorkClaimLostError();
      }
      const current = provisioningRecordFromRow(row);
      const progress = transitionImportEffect(current, operation, step, claim);
      if (step.kind === "inspect") {
        return current;
      }
      const [updated] = decodeQueryRows(
        await client.query(
          `WITH ${PROVISIONING_CLAIM_OWNER_CTE}
         UPDATE occ.agent_provisioning_work AS provisioning SET progress=$3::jsonb, updated_at=clock_timestamp()
         FROM owner WHERE provisioning.work_id=owner.idempotency_key RETURNING provisioning.*`,
          [claim.idempotencyKey, claim.claimToken, JSON.stringify(progress)],
        ),
      );
      if (!updated) {
        throw new WorkClaimLostError();
      }
      return provisioningRecordFromRow(updated);
    },
    requireLiveGatewayJob: async (claim) => {
      const [row] = decodeQueryRows(
        await client.query(
          `WITH ${PROVISIONING_CLAIM_OWNER_CTE}
         SELECT provisioning.status, provisioning.completed_phase, provisioning.revision_id,
                owner.state AS queue_state, owner.reason_code, ${RESTORE_REMAINING_MS} AS remaining_ms,
                (1000 * extract(epoch FROM (owner.lease_expires_at-clock_timestamp())))::double precision AS lease_ms,
                provisioning.progress ? 'importCleanupOnly' AS cleanup_only
         FROM owner JOIN occ.agent_provisioning_work AS provisioning
           ON provisioning.work_id = owner.idempotency_key
         WHERE provisioning.plan ? 'gatewayRestore'`,
          [claim.idempotencyKey, claim.claimToken],
        ),
      );
      if (!row) {
        throw new WorkClaimLostError();
      }
      const lifecycle = gatewayRestoreLifecycle(row);
      if (row.cleanup_only === true) {
        throw new ResourceStateConflictError("The Gateway import can only finish cleanup.");
      }
      if (typeof row.lease_ms !== "number" || !Number.isFinite(row.lease_ms) || row.lease_ms <= 0) {
        throw new WorkClaimLostError();
      }
      return lifecycle.status === "held" ? Math.min(row.lease_ms, lifecycle.remainingMs) : 0;
    },
    completeGatewayRestore: (claim, revisionId) =>
      writeCheckpoint(
        claim,
        {
          completedPhase: "handoff",
          status: "succeeded",
          revisionId,
          progress: {},
        },
        true,
      ),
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
      const current = await findByWorkId(claim.idempotencyKey);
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
      await lockNamespace(current.namespaceId, { includeDeleted: true });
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
                 AND NOT (provisioning.plan ? 'gatewayRestore' AND $2='configuration')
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
        throw new ResourceConflictError("The Agent provisioning effect settlement does not match.");
      }
      return provisioningRecordFromRow(settled[0]);
    },
    cancel: async (claim, error) => {
      const code = typeof error.code === "string" ? error.code : "";
      const message = typeof error.message === "string" ? error.message : "";
      if (code.length === 0 || message.length === 0) {
        throw new ScopeViolationError("Agent provisioning cancellation requires a safe reason.");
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
        throw new ScopeViolationError("Agent provisioning cancellation requires a safe reason.");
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
    retryByWorkId: async (namespaceId, workId, actorId, cleanupOnly = false) => {
      const candidate = cleanupOnly ? await findByWorkId(workId) : undefined;
      if (cleanupOnly && (!candidate || !importConfigurationEffect(candidate))) {
        throw new ResourceConflictError("No recoverable import Configuration operation.");
      }
      // Only a confirmed reservation needs a new grant while its job is active.
      // The existing failed-job transaction below owns all exhausted/ordinary retries.
      if (candidate && (candidate.status === "running" || candidate.status === "queued")) {
        const expected = importConfigurationEffect(candidate);
        if (!expected?.reservationReceipt) {
          throw new ResourceStateConflictError(
            "This active work has no confirmed reservation to clean up.",
          );
        }
        // Serialize with claiming before locking the provisioning row. Never move
        // available_at, reset attempts, or change an existing worker's claim.
        const [locked] = decodeQueryRows(
          await client.query(
            `WITH owner AS MATERIALIZED (
             SELECT idempotency_key, state FROM occ.controller_work
             WHERE idempotency_key=$2 AND namespace_id=$1 AND actor_id=$3
               AND work_kind='provisioning' AND agent_id IS NULL AND revision_id IS NULL
               AND namespace_target IS NULL AND agent_target IS NULL
             FOR UPDATE
           )
           SELECT provisioning.*, owner.state AS queue_state
           FROM owner JOIN occ.agent_provisioning_work AS provisioning
             ON provisioning.work_id=owner.idempotency_key
           WHERE provisioning.namespace_id=$1 AND provisioning.actor_id=$3
           FOR UPDATE OF provisioning`,
            [namespaceId, workId, actorId],
          ),
        );
        const current = locked && provisioningRecordFromRow(locked);
        const effect = current && importConfigurationEffect(current);
        if (
          !current ||
          !effect ||
          effect.owner !== expected.owner ||
          effect.targetId !== expected.targetId ||
          effect.reservationReceipt !== expected.reservationReceipt ||
          (current.status !== "queued" && current.status !== "running") ||
          (locked.queue_state !== "queued" && locked.queue_state !== "claimed")
        ) {
          throw new ResourceStateConflictError(
            "The provisioning job changed before cleanup could be authorized. Check its status before retrying.",
          );
        }
        if (effect.cleanupRequested) {
          return current;
        }
        if (locked.queue_state === "claimed") {
          throw new ResourceStateConflictError(
            "A worker holds this provisioning claim. Retry cleanup after the attempt finishes.",
          );
        }
        const [pinned] = decodeQueryRows(
          await client.query(
            `UPDATE occ.agent_provisioning_work
           SET progress=jsonb_set(progress,'{pendingEffect,cleanupRequested}','true'::jsonb), updated_at=clock_timestamp()
           WHERE work_id=$1 AND progress=$2::jsonb RETURNING *`,
            [workId, JSON.stringify(current.progress)],
          ),
        );
        if (!pinned) {
          throw new WorkClaimLostError();
        }
        return provisioningRecordFromRow(pinned);
      }
      const retried = decodeQueryRows(
        await client.query(
          `WITH owner AS MATERIALIZED (
               SELECT work.idempotency_key, provisioning.agent_id, provisioning.plan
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
               FOR UPDATE OF work, provisioning
             ), eligibility AS MATERIALIZED (
               SELECT provisioning.idempotency_key, provisioning.agent_id,
                      ${GATEWAY_RETRY_EXPIRED} AS expired
               FROM owner AS provisioning
             ), updated_provisioning AS (
               UPDATE occ.agent_provisioning_work AS provisioning
               SET status = 'queued',
                   updated_at = clock_timestamp()
               FROM eligibility
               WHERE provisioning.work_id = eligibility.idempotency_key AND (
                 (NOT $4::boolean AND NOT eligibility.expired AND NOT (provisioning.progress ? 'importCleanupOnly'))
                 OR ($4::boolean AND provisioning.progress=$5::jsonb AND
                       (eligibility.expired OR provisioning.progress ? 'importCleanupOnly')))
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
             SELECT updated_provisioning.*, eligibility.expired, eligibility.agent_id AS retained_agent_id
             FROM eligibility
             LEFT JOIN updated_provisioning ON updated_provisioning.work_id = eligibility.idempotency_key`,
          [
            namespaceId,
            workId,
            actorId,
            cleanupOnly,
            candidate ? JSON.stringify(candidate.progress) : null,
          ],
        ),
      );
      if (retried[0] === undefined) {
        throw new ResourceConflictError("The Agent provisioning work is not retryable.");
      }
      if (retried[0].expired === true && !retried[0].work_id) {
        throw gatewayImportRetryExpired(optionalText(retried[0], "retained_agent_id"));
      }
      if (typeof retried[0].work_id !== "string") {
        throw new PersistedStateInvalidError("The Agent provisioning retry state is invalid.");
      }
      if (cleanupOnly) {
        // The DB trigger permits failed -> queued without other changes. Pin cleanup
        // in the same transaction, before the requeued work can be claimed.
        const [pinned] = decodeQueryRows(
          await client.query(
            `UPDATE occ.agent_provisioning_work
             SET progress = (CASE WHEN (progress->'pendingEffect') ? 'reservationReceipt'
                               THEN jsonb_set(progress, '{pendingEffect,cleanupRequested}', 'true'::jsonb)
                               ELSE progress END) || '{"importCleanupOnly":true}'::jsonb
             WHERE work_id=$1 AND status='queued' RETURNING *`,
            [workId],
          ),
        );
        if (!pinned) {
          throw new WorkClaimLostError();
        }
        return provisioningRecordFromRow(pinned);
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
  };
}
