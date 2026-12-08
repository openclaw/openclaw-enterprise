import {
  AuditEventFactory,
  AuditWriteFailure,
  BackgroundAuditDelivery,
  redactAuditDetails,
  type BackgroundAuditDeliveryOptions,
  type SealedAuditContent,
} from "@openclaw-enterprise/audit";
import {
  CONTROLLER_WORK_AUDIT_ACTIONS,
  RESOURCE_KINDS as PLATFORM_RESOURCE_KINDS,
  projectAgentHttpChatAuditDetails,
  projectGenericAgentAuditDetails,
  projectRuntimeAgentAuditDetails,
  type AuditEvent,
} from "@openclaw-enterprise/contracts";
import { immutableCopy } from "@openclaw-enterprise/utils";
import { AuditCaptureObserver } from "../audit-capture-observer.ts";
import {
  AuditAppendUnavailableError,
  PersistedStateInvalidError,
  ResourceConflictError,
  ScopeViolationError,
} from "../errors.ts";
import { repositoryCleanupRevisionId } from "../repository-withdrawal.ts";
import {
  capLocalTimeoutsMs,
  decodeQueryRows,
  jsonObject,
  optionalText,
  text,
  timestamp,
  withAuditClient,
  type PostgresPool,
  type PostgresRow,
} from "./postgres-audit-client.ts";
import { appendProtectedAuditContent } from "./postgres-audit-content.ts";
import { loadCaptureStartup, loadEffectiveCapturePolicy } from "./postgres-audit-policy.ts";
import type {
  AgentDeletionResultRow,
  PostgresQueryClient,
  WorkAuditObservation,
} from "./postgres-work-queue.ts";

const AUDIT_METADATA_KEY = "__occAuditMetadata";
const RESOURCE_KINDS = new Set<string>(PLATFORM_RESOURCE_KINDS);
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

export interface CreateBackgroundAuditDeliveryOptions {
  readonly auditPool: PostgresPool;
  readonly auditWriteTimeoutMs?: number | undefined;
  readonly deliveryOptions?: Omit<BackgroundAuditDeliveryOptions, "write"> | undefined;
  readonly mapDatabaseError: (error: unknown) => Error;
  readonly queryAbandonedByClient: (error: unknown) => boolean;
  readonly commitOutcomeUnknown: (error: unknown) => boolean;
}

export interface AgentDeletionAuditClaim {
  readonly namespaceId: string;
  readonly agentId?: string;
  readonly actorId: string;
  readonly attemptCount: number;
  readonly auditAttemptId?: string;
  readonly idempotencyKey: string;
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

export async function appendAuditRow(
  client: PostgresQueryClient,
  event: AuditEvent,
  mapDatabaseError: (error: unknown) => Error,
  matchOccurredAt = true,
): Promise<boolean> {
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
    const mapped = mapDatabaseError(error);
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

export async function appendAuditRows(
  client: PostgresQueryClient,
  events: readonly AuditEvent[],
  mapDatabaseError: (error: unknown) => Error,
): Promise<void> {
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
    const mapped = mapDatabaseError(error);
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

/** Build an observation after the receipt owner has authorized the send. */
export function receiptAuthorizationEvent(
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

export function auditFromRow(row: PostgresRow, installationId: string): Readonly<AuditEvent> {
  const namespaceId = optionalText(row, "namespace_id");
  const resourceKind = text(row, "resource_kind");
  const outcome = text(row, "outcome");
  const kind = text(row, "kind");
  if (
    (resourceKind !== "secret" && !RESOURCE_KINDS.has(resourceKind)) ||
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

export function createBackgroundAuditDelivery(
  options: CreateBackgroundAuditDeliveryOptions,
): BackgroundAuditDelivery {
  const { auditPool, auditWriteTimeoutMs, deliveryOptions } = options;
  const uncertainContentWrites = new Set<string>();
  const delivery = new BackgroundAuditDelivery({
    ...deliveryOptions,
    onDisposition: (event, outcome) => {
      uncertainContentWrites.delete(event.id);
      deliveryOptions?.onDisposition?.(event, outcome);
    },
    write: async (event, signal, content, replayRefs) => {
      return withAuditClient(
        auditPool,
        signal,
        async (lease) => {
          const { client } = lease;
          let committing = false;
          let lostContent = 0;
          try {
            await client.query("BEGIN");
            await capLocalTimeoutsMs(
              (statement, parameters) => client.query(statement, parameters),
              [
                ["statement_timeout", auditWriteTimeoutMs ?? 2_000],
                ["lock_timeout", auditWriteTimeoutMs ?? 2_000],
              ],
            );
            const installation = await client.query(
              "SELECT id FROM occ.installation WHERE id = $1",
              [event.installationId],
            );
            if (installation.rowCount !== 1 || event.resource.namespaceId !== event.namespaceId) {
              throw new ScopeViolationError("The audit event scope does not match.");
            }
            const evidence = event;
            const matchOccurredAt = evidence.source !== "openclaw" && evidence.source !== "codex";
            const retained = await appendAuditRow(
              client,
              evidence,
              options.mapDatabaseError,
              matchOccurredAt,
            );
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
              delivery.recordContentLoss("AUDIT_CONTENT_UNAVAILABLE");
            }
            return retained ? undefined : ("suppressed" as const);
          } catch (error) {
            const transportError = lease.transportError();
            const uncertain =
              committing && (transportError !== undefined || options.commitOutcomeUnknown(error));
            if (uncertain && lostContent > 0) {
              uncertainContentWrites.add(event.id);
            }
            if (
              transportError !== undefined ||
              options.queryAbandonedByClient(error) ||
              committing
            ) {
              lease.markBroken();
            }
            if (!lease.isBroken() && !lease.isReleased()) {
              try {
                await client.query("ROLLBACK");
              } catch {
                lease.markBroken();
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
          }
        },
        {
          onCheckoutError: () => {
            throw new AuditWriteFailure("AUDIT_WRITER_UNAVAILABLE", "rejected");
          },
          onAborted: () => {
            throw new AuditWriteFailure("AUDIT_WRITER_UNAVAILABLE", "rejected");
          },
          abortedMessage: "Audit writer closed",
        },
      );
    },
  });
  return delivery;
}

/** Metadata and sealed sidecars are bounded and delivered independently of work. */
export function observeProtectedAudit(
  auditDelivery: BackgroundAuditDelivery,
  event: AuditEvent,
  content: readonly SealedAuditContent[],
): void {
  const source = event.source ?? "occ";
  const metadata = projectGenericAgentAuditDetails(
    event.action,
    source,
    event.details ?? {},
    event.content ?? [],
  );
  if ((event.schemaVersion !== undefined && event.schemaVersion !== 2) || !metadata) {
    auditDelivery.recordLoss("AUDIT_EVENT_INVALID");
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
  auditDelivery.enqueue(
    { ...event, schemaVersion: 2, source, details: redacted?.details ?? {} },
    content,
  );
}

export function createAuditCaptureObserver(options: {
  readonly auditPool: PostgresPool;
  readonly auditDelivery: BackgroundAuditDelivery;
  readonly observeProtected: (event: AuditEvent, content: readonly SealedAuditContent[]) => void;
}): AuditCaptureObserver {
  const { auditPool, auditDelivery, observeProtected } = options;
  return new AuditCaptureObserver({
    load: (installationId, namespaceId, signal) =>
      loadEffectiveCapturePolicy(auditPool, installationId, namespaceId, signal),
    startup: (installationId, signal, recentNamespaceIds) =>
      loadCaptureStartup(auditPool, installationId, signal, recentNamespaceIds),
    failure: (reason) => auditDelivery.recordFailure(reason),
    deliver: (event, content) => {
      if (
        event.kind === "runtime_activity" &&
        (event.source === "openclaw" || event.source === "codex") &&
        projectRuntimeAgentAuditDetails(event.action, event.details)
      ) {
        auditDelivery.enqueue(event, content);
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
          auditDelivery.recordLoss("AUDIT_EVENT_INVALID");
          return;
        }
        auditDelivery.enqueue(event, content);
      } else {
        observeProtected(event, content);
      }
    },
    loss: (reason) => auditDelivery.recordContentLoss(reason),
  });
}

/** Called after the finalizer's business transaction commits. Observation failures cannot undo deletion. */
export function observeAgentDeletionCompletion(
  auditDelivery: BackgroundAuditDelivery,
  installationId: string,
  claim: AgentDeletionAuditClaim,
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
    auditDelivery.enqueue({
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
                ...(row.restriction_resource_id ? { resourceId: row.restriction_resource_id } : {}),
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
      auditDelivery.recordLoss("AUDIT_EVENT_TRUNCATED");
    }
  } catch {
    auditDelivery.recordLoss("AUDIT_EVENT_INVALID");
  }
}

export function observeReceiptAuthorization(
  auditDelivery: BackgroundAuditDelivery,
  scope: ReceiptAuditScope,
  receipt: ReceiptAuditDetails,
): void {
  try {
    const event = receiptAuthorizationEvent(scope, receipt);
    if (event) {
      auditDelivery.enqueue(event);
    } else {
      auditDelivery.recordLoss("AUDIT_EVENT_INVALID");
    }
  } catch {
    auditDelivery.recordLoss("AUDIT_EVENT_INVALID");
  }
}

export function createWorkAuditEvent(
  installationId: string,
  observation: WorkAuditObservation,
): AuditEvent {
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
  return {
    ...created,
    occurredAt: work.updatedAt.toISOString(),
    ...(observation.id === undefined ? {} : { id: observation.id }),
  };
}
