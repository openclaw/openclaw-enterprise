import { createHash } from "node:crypto";
import {
  AGENT_AUDIT_PAGE_LIMIT,
  AGENT_HTTP_CHAT_AUDIT_ACTIONS,
  AGENT_LIFECYCLE_AUDIT_ACTIONS,
  RUNTIME_AUDIT_ACTIONS,
  projectAgentHttpChatAuditDetails,
  projectAgentLifecycleAuditDetails,
  projectRuntimeAgentAuditDetails,
  type AgentAuditEntry,
} from "@openclaw-enterprise/contracts";

import { PersistedStateInvalidError } from "../errors.ts";
import type {
  AgentAuditMaterialization,
  AgentAuditRead,
  AgentScope,
  RuntimeEvidence,
  RuntimeEvidenceStore,
} from "../ports/agent-audit.ts";
import {
  localRuntimeEvidenceStore,
  sha256,
  unavailable,
  type RuntimeBinding,
} from "./local-runtime-evidence.ts";

function sqlStringList(actions: readonly string[]): string {
  return actions.map((action) => `'${action}'`).join(", ");
}

const runtimeActionSql = sqlStringList(RUNTIME_AUDIT_ACTIONS);
const httpChatActionSql = sqlStringList(AGENT_HTTP_CHAT_AUDIT_ACTIONS);
const agentLifecycleActionSql = sqlStringList(AGENT_LIFECYCLE_AUDIT_ACTIONS.agent);
const revisionLifecycleActionSql = sqlStringList(AGENT_LIFECYCLE_AUDIT_ACTIONS.revision);
const lifecyclePredicate = `kind = 'mutation' AND (
    (resource_kind = 'agent' AND (
      (outcome = 'success' AND action IN (${agentLifecycleActionSql}))
      OR (outcome = 'failure' AND action = '${AGENT_LIFECYCLE_AUDIT_ACTIONS.provisioningFailure}')
    )) OR (resource_kind = 'agent_revision' AND outcome = 'success'
      AND action IN (${revisionLifecycleActionSql}))
  )`;

const pageWindow = `namespace_id = $1
    AND occurred_at >= $3::timestamptz AND occurred_at <= $4::timestamptz
    AND ($5::timestamptz IS NULL OR (occurred_at, id) < ($5::timestamptz, $6::text))`;
const pageOrder = "ORDER BY occurred_at DESC, id DESC LIMIT $7";
const evidenceColumns =
  "id, occurred_at, kind, action, outcome, actor_id, details, resource_kind, resource_id";
const publicColumns = `id, occurred_at AS sort_time, to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "occurredAt",
         kind, action, outcome, actor_id AS "actorId",
         details->'__occAuditMetadata'->>'requestId' AS "requestId"`;

// Delivery can reorder a transcript and its decision. Neither a saved reason
// link nor the transcript alone establishes which action was reviewed. Apply
// this check before listing a link and again when opening it. The partial
// audit_events_auto_review_idx index narrows each lookup to the Agent and review.
const verdictJoin = `LEFT JOIN LATERAL (
      SELECT min(verdict.id) AS verdict_id
      FROM occ.audit_events AS verdict
      WHERE candidate.action = 'openclaw.runtime.tool_content.linked'
        AND candidate.details->>'contentKind' = 'classifierReason'
        AND verdict.namespace_id = candidate.namespace_id
        AND verdict.resource_kind = 'agent' AND verdict.resource_id = candidate.resource_id
        AND verdict.kind = 'runtime_activity'
        AND verdict.action = 'openclaw.runtime.approval.resolved'
        AND verdict.details->>'observedBy' = 'runtime'
        AND verdict.details->>'reviewerType' = 'auto'
        AND verdict.details->>'agentRevisionId' = candidate.details->>'agentRevisionId'
        AND verdict.details->>'approvalId' = candidate.details->>'approvalId'
        AND verdict.details->>'runtimeSource' = candidate.details->>'runtimeSource'
        AND verdict.details->>'sessionId' = candidate.details->>'sessionId'
        AND verdict.details->>'turnId' = candidate.details->>'turnId'
        AND verdict.details->>'toolCallId' = candidate.details->>'toolCallId'
        AND verdict.details->>'toolName' = candidate.details->>'toolName'
      HAVING count(*) = 1 AND bool_and(
        verdict.occurred_at <= statement_timestamp()
        AND candidate.details->>'reviewStatus' = CASE verdict.details->>'decision'
          WHEN 'allow-once' THEN 'approved'
          WHEN 'deny' THEN 'denied'
          WHEN 'expired' THEN 'timed_out'
          WHEN 'cancelled' THEN 'aborted'
        END
      )
    ) AS review ON true`;

const eligibleReasonLink = `(
    candidate.action <> 'openclaw.runtime.tool_content.linked'
    OR candidate.details->>'contentKind' = 'arguments'
    OR (review.verdict_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM occ.audit_events AS other
      WHERE other.namespace_id = candidate.namespace_id
        AND other.resource_kind = 'agent' AND other.resource_id = candidate.resource_id
        AND other.kind = 'runtime_activity'
        AND other.action = 'openclaw.runtime.tool_content.linked'
        AND other.details->>'contentKind' = 'classifierReason'
        AND other.details->>'agentRevisionId' = candidate.details->>'agentRevisionId'
        AND other.details->>'approvalId' = candidate.details->>'approvalId'
        AND other.details->>'runtimeSource' = candidate.details->>'runtimeSource'
        AND other.details->>'sessionId' = candidate.details->>'sessionId'
        AND other.details->>'turnId' = candidate.details->>'turnId'
        AND other.details->>'toolCallId' = candidate.details->>'toolCallId'
        AND other.details->>'toolName' = candidate.details->>'toolName'
        AND (other.details->>'transcriptMessageId' IS DISTINCT FROM candidate.details->>'transcriptMessageId'
          OR other.details->>'reviewStatus' IS DISTINCT FROM candidate.details->>'reviewStatus')
    ))
  )`;

// Join only the bounded selection. A binding must remain visible even when its
// batch is retired or damaged, so it can never turn back into an SQL-only row.
function evidenceJoin(alias: "candidate" | "page" | "support") {
  return `LEFT JOIN LATERAL (
    SELECT binding.event_id AS bound_id, jsonb_build_object(
      'batch', binding.batch_id, 'record', binding.record_sha256, 'source', binding.source_sha256,
      'currentSource', encode(sha256(convert_to(${alias}.details::text, 'UTF8')), 'hex'),
      'installationId', batch.installation_id, 'namespaceId', batch.namespace_id, 'agentId', batch.agent_id,
      'segment', batch.segment_sha256, 'membership', batch.membership_sha256, 'retired', batch.retired
    ) AS binding
    FROM occ.runtime_evidence_bindings binding
    LEFT JOIN occ.runtime_evidence_batches batch ON batch.id = binding.batch_id
    WHERE binding.event_id = ${alias}.id
  ) AS evidence ON true`;
}

// Allow one maximum page of additional published records. Keep them separate
// from pagination and disclosure counts, but in the same statement snapshot.
const maxSupportingEvents = AGENT_AUDIT_PAGE_LIMIT;

function withSupportingEvidence(selection: string) {
  return `WITH selected AS (${selection}), required AS (
      SELECT verdict_id AS id FROM selected
      UNION
      SELECT jsonb_array_elements_text(correlation->'bound') FROM selected
    ), extra AS (
      SELECT support.id, support.kind, support.action, evidence.binding, true AS supporting
      FROM required JOIN occ.audit_events AS support ON support.id = required.id
      ${evidenceJoin("support")}
      WHERE support.namespace_id = $1 AND support.resource_kind = 'agent' AND support.resource_id = $2
        AND support.kind = 'runtime_activity' AND evidence.bound_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM selected WHERE selected.id = support.id)
      LIMIT ${maxSupportingEvents + 1}
    )
    SELECT event FROM (
      SELECT to_jsonb(selected) - 'sort_time' AS event, sort_time, id FROM selected
      UNION ALL
      SELECT to_jsonb(extra), NULL, id FROM extra
    ) AS records
    ORDER BY sort_time DESC NULLS LAST, id DESC`;
}

// The reader checks the active revision after it verifies both Agent audit grants.
export const SELECT_LINKED_AUDIT_MESSAGE = withSupportingEvidence(`
  SELECT ${publicColumns}, verdict_id, NULL::jsonb AS correlation,
         details->>'agentRevisionId' AS "linkedRevisionId",
         CASE WHEN evidence.bound_id IS NULL THEN details END AS "runtimeDetails", evidence.binding
  FROM occ.audit_events AS candidate
  ${verdictJoin}
  ${evidenceJoin("candidate")}
  WHERE namespace_id = $1 AND resource_kind = 'agent' AND resource_id = $2 AND id = $3
    AND ${eligibleReasonLink}
    AND kind = 'runtime_activity'
    AND occurred_at <= statement_timestamp()
    AND ((action IN ('openclaw.runtime.turn.started', 'openclaw.runtime.turn.completed')
          AND details ? 'messageId')
      OR (action = 'openclaw.runtime.tool_content.linked' AND details ? 'transcriptMessageId'))
`);

// Bound each source in page order before merging it with the other sources, then
// run correlated lookups only for the final page rows.
export const SELECT_AGENT_AUDIT = withSupportingEvidence(`
  SELECT ${publicColumns}, verdict_id,
         details->>'operationId' AS "operationId",
         details->>'workId' AS "workId", details->>'attemptId' AS "attemptId",
         details->>'workState' AS "workState",
         details->>'revisionId' AS "chatRevisionId",
         details->'messageCount' AS "messageCount", details->>'completionIdHash' AS "completionIdHash",
         CASE WHEN kind = 'mutation'
           AND action IN ('openclaw.agents.chat.completed', 'openclaw.agents.chat.failed',
                          'openclaw.agents.chat.interrupted')
           AND details->>'completionIdHash' ~ '^[a-f0-9]{64}$'
           AND details->>'startedAt' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$'
           AND details->>'finishedAt' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$'
           AND pg_input_is_valid(details->>'startedAt', 'timestamp with time zone')
           AND pg_input_is_valid(details->>'finishedAt', 'timestamp with time zone') THEN (
           WITH matches AS (
             SELECT turn.details->>'sessionId' AS session_id, turn.details->>'turnId' AS turn_id,
                    binding.event_id AS bound_id
             FROM occ.audit_events AS turn
             LEFT JOIN occ.runtime_evidence_bindings AS binding ON binding.event_id = turn.id
             WHERE turn.namespace_id = $1 AND turn.resource_kind = 'agent' AND turn.resource_id = $2
               AND turn.kind = 'runtime_activity'
               AND turn.action IN ('openclaw.runtime.turn.started', 'openclaw.runtime.turn.completed')
               AND turn.details->>'agentRevisionId' = page.details->>'revisionId'
               AND turn.details->>'sessionId' IS NOT NULL
               AND turn.occurred_at BETWEEN (page.details->>'startedAt')::timestamptz - interval '5 seconds'
                                        AND (page.details->>'finishedAt')::timestamptz + interval '5 seconds'
               AND turn.occurred_at <= statement_timestamp()
               AND encode(sha256(convert_to('audit-chat-completion-v1:' || (turn.details->>'turnId'), 'UTF8')), 'hex')
                 = page.details->>'completionIdHash'
           )
           -- Count every session before limiting bound IDs. At most $7 IDs
           -- can already be on the page. Keep one more to detect overflow.
           SELECT CASE WHEN count(DISTINCT ROW(session_id, turn_id)) = 1 THEN
             jsonb_build_object(
               'turnId', CASE WHEN count(bound_id) = 0 THEN min(turn_id) END,
               'bound', ARRAY(SELECT bound_id FROM matches WHERE bound_id IS NOT NULL
                              ORDER BY bound_id LIMIT $7::bigint + ${maxSupportingEvents + 1})
             ) END
           FROM matches
         ) END AS correlation,
         CASE WHEN kind = 'runtime_activity' AND evidence.bound_id IS NULL THEN details END AS "runtimeDetails", evidence.binding,
         agent_lifecycle AS "agentLifecycle",
         CASE WHEN agent_lifecycle AND resource_kind = 'agent_revision' THEN resource_id
           WHEN agent_lifecycle AND action IN ('openclaw.agents.provision.checkpoint',
                                               'openclaw.agents.provision.failure') THEN (
             SELECT revision.id FROM occ.agent_revisions AS revision
             WHERE revision.namespace_id = $1 AND revision.agent_id = $2
               AND revision.id = page.details->>'revisionId'
           ) END AS "agentRevisionId",
         CASE WHEN agent_lifecycle AND action IN ('openclaw.agents.provision.checkpoint',
                                                  'openclaw.agents.provision.failure')
           THEN details->>'phase' END AS "provisioningPhase"
  FROM (
    (SELECT ${evidenceColumns}, false AS agent_lifecycle, NULL::text AS verdict_id
      FROM occ.audit_events
      WHERE ${pageWindow}
        AND (CASE WHEN resource_kind = 'agent' THEN resource_id ELSE details->>'agentId' END) = $2
        AND ((resource_kind = 'agent' AND kind = 'api_request'
            AND action = 'openclaw.api.request.result' AND outcome = 'success')
          OR (resource_kind IN ('agent','agent_revision') AND kind = 'mutation'
            AND details->>'agentId' IS NOT NULL
            AND (action IN ('openclaw.controller_work.queued','openclaw.controller_work.claimed')
              OR (action IN ('reconcile','openclaw.controller_work.deferred','openclaw.controller_work.completed')
                AND details->>'attemptId' IS NOT NULL))))
      ${pageOrder})
    UNION ALL
    (SELECT ${evidenceColumns}, false AS agent_lifecycle, verdict_id
      FROM occ.audit_events AS candidate
      ${verdictJoin}
      WHERE ${pageWindow}
        AND resource_kind = 'agent' AND kind = 'runtime_activity' AND resource_id = $2
        AND action IN (${runtimeActionSql})
        AND ${eligibleReasonLink}
      ${pageOrder})
    UNION ALL
    (SELECT ${evidenceColumns}, false AS agent_lifecycle, NULL::text AS verdict_id
      FROM occ.audit_events
      WHERE ${pageWindow} AND resource_kind = 'agent' AND resource_id = $2
        AND kind = 'mutation' AND action IN (${httpChatActionSql})
      ${pageOrder})
    UNION ALL
    (SELECT ${evidenceColumns}, true AS agent_lifecycle, NULL::text AS verdict_id
      FROM occ.audit_events
      WHERE ${pageWindow} AND resource_kind = 'agent' AND resource_id = $2
        AND ${lifecyclePredicate}
      ${pageOrder})
    UNION ALL
    (SELECT lifecycle.*
      FROM occ.agent_revisions AS revision
      CROSS JOIN LATERAL (
        SELECT ${evidenceColumns}, true AS agent_lifecycle, NULL::text AS verdict_id
        FROM occ.audit_events
        WHERE ${pageWindow} AND resource_kind = 'agent_revision' AND resource_id = revision.id
          AND ${lifecyclePredicate}
        ${pageOrder}
      ) AS lifecycle
      WHERE revision.namespace_id = $1 AND revision.agent_id = $2
      ORDER BY lifecycle.occurred_at DESC, lifecycle.id DESC LIMIT $7)
    ${pageOrder}
  ) AS page
  ${evidenceJoin("page")}
`);

type ControlPlaneEntry = Exclude<
  AgentAuditEntry,
  { event: "agent_lifecycle" | "runtime_activity" | "http_chat" }
>;
type ControlPlaneEvent = ControlPlaneEntry["event"];
const events = new Map<string, ControlPlaneEvent>([
  ["openclaw.api.request.result", "api_request"],
  ["openclaw.controller_work.queued", "work_queued"],
  ["openclaw.controller_work.claimed", "work_claimed"],
  ["openclaw.controller_work.deferred", "work_deferred"],
  ["openclaw.controller_work.completed", "work_completed"],
  ["reconcile", "work_result"],
]);
const allowedWorkStates = new Set<unknown>([
  "queued",
  "claimed",
  "succeeded",
  "failed_permanent",
  "superseded",
]);
const httpChatActions = new Set<unknown>(AGENT_HTTP_CHAT_AUDIT_ACTIONS);

const UUID_V4 = "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const actorIdPattern = new RegExp(`^(prn|spn)_${UUID_V4}$`);
const requestIdPattern = new RegExp(`^req_${UUID_V4}$`);
const auditIdPattern = new RegExp(`^aud_${UUID_V4}$`);
// Controller-owned keys only. A digest lets readers join a job's records without exposing
// a key that embeds Revision identity, an operation reference, or a provisioning key.
const workIdPattern =
  /^(?:agent-provisioning|agent|agent_revision):[A-Za-z0-9:_-]{1,180}(?![\s\S])/;

function invalidEvidence(): never {
  throw new PersistedStateInvalidError("Persisted runtime audit event is invalid.");
}

/** Bind just the runtime payloads from one scoped SELECT, preserving its statement snapshot. */
export function postgresRuntimeEvidenceStore(
  scope: AgentScope,
  rows: readonly Record<string, unknown>[],
): RuntimeEvidenceStore {
  const records = new Map<string, RuntimeEvidence>();
  for (const row of rows) {
    if (row.kind !== "runtime_activity") {
      continue;
    }
    const { id, action, runtimeDetails } = row;
    if (
      typeof id !== "string" ||
      records.has(id) ||
      typeof action !== "string" ||
      runtimeDetails === null ||
      typeof runtimeDetails !== "object" ||
      Array.isArray(runtimeDetails)
    ) {
      return invalidEvidence();
    }
    records.set(id, { id, action, details: runtimeDetails as Record<string, unknown> });
  }
  return {
    async read(request, eventIds) {
      if (
        request.installationId !== scope.installationId ||
        request.namespaceId !== scope.namespaceId ||
        request.agentId !== scope.agentId ||
        new Set(eventIds).size !== eventIds.length
      ) {
        return invalidEvidence();
      }
      return eventIds.map((id) => records.get(id) ?? invalidEvidence());
    },
  };
}

function selectedBinding(scope: AgentScope, row: Record<string, unknown>): RuntimeBinding {
  const value = row.binding;
  if (value === null || typeof value !== "object") {
    return unavailable();
  }
  const b = value as Record<string, unknown>;
  if (
    row.kind !== "runtime_activity" ||
    typeof row.id !== "string" ||
    typeof row.action !== "string" ||
    b.installationId !== scope.installationId ||
    b.namespaceId !== scope.namespaceId ||
    b.agentId !== scope.agentId ||
    b.retired !== false ||
    typeof b.source !== "string" ||
    b.currentSource !== b.source ||
    typeof b.segment !== "string" ||
    typeof b.membership !== "string" ||
    typeof b.record !== "string"
  ) {
    return unavailable();
  }
  return {
    id: row.id,
    action: row.action,
    record: b.record,
    segment: b.segment,
    membership: b.membership,
  };
}

function correlatedTurn(
  row: Record<string, unknown>,
  records: ReadonlyMap<string, RuntimeEvidence>,
) {
  const correlation = row.correlation;
  if (correlation === null) {
    return undefined;
  }
  if (
    typeof correlation !== "object" ||
    !("bound" in correlation) ||
    !Array.isArray(correlation.bound)
  ) {
    return unavailable();
  }
  if (correlation.bound.length === 0) {
    return "turnId" in correlation ? correlation.turnId : unavailable();
  }
  let turnId: string | undefined;
  let sessionId: string | undefined;
  for (const id of correlation.bound) {
    const record = records.get(id);
    if (
      record?.details === undefined ||
      (record.action !== "openclaw.runtime.turn.started" &&
        record.action !== "openclaw.runtime.turn.completed") ||
      record.details.agentRevisionId !== row.chatRevisionId ||
      typeof record.details.turnId !== "string" ||
      typeof record.details.sessionId !== "string" ||
      (turnId !== undefined && turnId !== record.details.turnId) ||
      (sessionId !== undefined && sessionId !== record.details.sessionId)
    ) {
      return unavailable();
    }
    turnId = record.details.turnId;
    sessionId = record.details.sessionId;
  }
  if (sha256(`audit-chat-completion-v1:${turnId}`) !== row.completionIdHash) {
    return unavailable();
  }
  return turnId;
}

export async function selectRuntimeEvidence(
  scope: AgentScope,
  rows: readonly Record<string, unknown>[],
  directory: string | undefined,
  materialized?: AgentAuditMaterialization,
): Promise<AgentAuditRead<AgentAuditEntry[]>> {
  const selected = rows.filter((row) => row.supporting !== true);
  if (rows.length - selected.length > maxSupportingEvents) {
    return unavailable();
  }
  // Recheck the ordered page, lookahead, enrichment and every binding,
  // including the verdict behind a link after the Gateway responds.
  const identity = sha256(JSON.stringify([scope, rows]));
  if (materialized !== undefined && materialized.identity !== identity) {
    return unavailable();
  }
  const bindings = rows
    .filter((row) => row.binding !== null)
    .map((row) => selectedBinding(scope, row));
  if (bindings.length > 0 && materialized === undefined) {
    if (directory === undefined) {
      return unavailable();
    }
    const store = localRuntimeEvidenceStore(directory, scope, bindings);
    return {
      kind: "load",
      load: async () => ({
        identity,
        records: await store.read(
          scope,
          bindings.map((b) => b.id),
        ),
      }),
    };
  }
  const records = materialized?.records ?? [];
  if (records.length !== bindings.length) {
    return unavailable();
  }
  // SQL owns link eligibility. The publisher binds the source digest used by
  // that decision to the projected record digest checked by the file reader.
  const verified = new Map<string, RuntimeEvidence>();
  for (const [index, binding] of bindings.entries()) {
    const record = records[index];
    if (
      record === undefined ||
      record.id !== binding.id ||
      record.action !== binding.action ||
      projectRuntimeAgentAuditDetails(record.action, record.details) === undefined
    ) {
      return unavailable();
    }
    verified.set(record.id, record);
  }
  const resolved = selected.map((row) => ({
    ...row,
    turnId: correlatedTurn(row, verified),
    runtimeDetails:
      row.binding === null
        ? row.runtimeDetails
        : (verified.get(row.id as string) ?? unavailable()).details,
  }));
  return {
    kind: "ready",
    identity,
    value: await projectAgentAuditRows(
      scope,
      resolved,
      postgresRuntimeEvidenceStore(scope, resolved),
    ),
  };
}

export async function projectAgentAuditRows(
  scope: AgentScope,
  rows: readonly Record<string, unknown>[],
  store: RuntimeEvidenceStore,
): Promise<AgentAuditEntry[]> {
  const ids = rows.filter((row) => row.kind === "runtime_activity").map((row) => row.id as string);
  const records = await store.read(scope, ids);
  if (records.length !== ids.length) {
    return invalidEvidence();
  }
  let next = 0;
  return rows.map((row) =>
    projectAgentAuditRow(row, row.kind === "runtime_activity" ? records[next++] : undefined),
  );
}

function projectAgentAuditRow(
  row: Record<string, unknown>,
  evidence: RuntimeEvidence | undefined,
): AgentAuditEntry {
  const common = {
    id: row.id as string,
    occurredAt: row.occurredAt as string,
    outcome: row.outcome as AgentAuditEntry["outcome"],
    ...(typeof row.actorId === "string" && actorIdPattern.test(row.actorId)
      ? { actorId: row.actorId }
      : {}),
    ...(typeof row.requestId === "string" && requestIdPattern.test(row.requestId)
      ? { requestId: row.requestId }
      : {}),
  };
  if (row.kind === "runtime_activity") {
    if (evidence === undefined || evidence.id !== row.id || evidence.action !== row.action) {
      return invalidEvidence();
    }
    const runtime = projectRuntimeAgentAuditDetails(evidence.action, evidence.details);
    if (runtime === undefined) {
      return invalidEvidence();
    }
    return { ...common, ...runtime };
  }
  if (row.agentLifecycle === true) {
    const lifecycle = projectAgentLifecycleAuditDetails(
      row.action,
      row.agentRevisionId,
      row.provisioningPhase,
    );
    if (lifecycle === undefined) {
      throw new PersistedStateInvalidError("Persisted Agent lifecycle audit event is invalid.");
    }
    return { ...common, ...lifecycle };
  }

  if (httpChatActions.has(row.action)) {
    const chat = projectAgentHttpChatAuditDetails(
      row.action,
      row.chatRevisionId,
      row.messageCount,
      row.completionIdHash,
      row.turnId,
    );
    if (chat === undefined) {
      throw new PersistedStateInvalidError("Persisted HTTP chat audit event is invalid.");
    }
    return { ...common, ...chat };
  }

  const event = events.get(row.action as string);
  if (event === undefined) {
    throw new PersistedStateInvalidError("Persisted control-plane audit event is invalid.");
  }
  if (event === "api_request") {
    return {
      ...common,
      event,
      ...(row.operationId === "getAgent" ? { operationId: row.operationId } : {}),
    };
  }
  return {
    ...common,
    event,
    ...(typeof row.workId === "string" && workIdPattern.test(row.workId)
      ? { workId: `work_${createHash("sha256").update(row.workId).digest("hex")}` }
      : {}),
    ...(typeof row.attemptId === "string" && auditIdPattern.test(row.attemptId)
      ? { attemptId: row.attemptId }
      : {}),
    ...(allowedWorkStates.has(row.workState)
      ? { workState: row.workState as NonNullable<ControlPlaneEntry["workState"]> }
      : {}),
  };
}
