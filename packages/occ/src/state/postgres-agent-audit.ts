import { createHash } from "node:crypto";
import {
  AGENT_HTTP_CHAT_AUDIT_ACTIONS,
  AGENT_AUDIT_ACTIONS,
  projectGenericAgentAuditDetails,
  AGENT_LIFECYCLE_AUDIT_ACTIONS,
  RUNTIME_AUDIT_ACTIONS,
  projectAgentHttpChatAuditDetails,
  projectAgentLifecycleAuditDetails,
  projectRuntimeAgentAuditDetails,
  type AgentAuditEntry,
  type AuditContentDescriptor,
} from "@openclaw-enterprise/contracts";

import { PersistedStateInvalidError } from "../errors.ts";
import type { AgentScope, RuntimeEvidence, RuntimeEvidenceStore } from "../ports/agent-audit.ts";

function sqlStringList(actions: readonly string[]): string {
  return actions.map((action) => `'${action}'`).join(", ");
}

const genericActionSql = sqlStringList(AGENT_AUDIT_ACTIONS);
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
const publicColumns = `id, to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "occurredAt",
         kind, action, outcome, actor_id AS "actorId",
         details->'__occAuditMetadata'->>'requestId' AS "requestId"`;

// Delivery can reorder a transcript and its decision. Neither a saved reason
// link nor the transcript alone establishes which action was reviewed. Apply
// this check before listing a link and again when opening it. The partial
// audit_events_auto_review_idx index narrows each lookup to the Agent and review.
const eligibleReasonLink = `(
    candidate.action <> 'openclaw.runtime.tool_content.linked'
    OR candidate.details->>'contentKind' = 'arguments'
    OR (candidate.details->>'contentKind' = 'classifierReason' AND NOT EXISTS (
      SELECT 1 FROM occ.audit_review_withholding hidden
      WHERE hidden.namespace_id = candidate.namespace_id AND hidden.agent_id = candidate.resource_id
        AND hidden.identity_sha256 = occ.audit_review_identity(candidate.details)
    ) AND (
      SELECT count(*) = 1 AND bool_and(
        verdict.occurred_at <= statement_timestamp()
        AND candidate.details->>'reviewStatus' = CASE verdict.details->>'decision'
          WHEN 'allow-once' THEN 'approved'
          WHEN 'deny' THEN 'denied'
          WHEN 'expired' THEN 'timed_out'
          WHEN 'cancelled' THEN 'aborted'
        END
      )
      FROM occ.audit_events AS verdict
      WHERE verdict.namespace_id = candidate.namespace_id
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
    ) AND NOT EXISTS (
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

// The reader checks the active revision after it verifies both Agent audit grants.
export const SELECT_LINKED_AUDIT_MESSAGE = `
  SELECT ${publicColumns}, details AS "runtimeDetails"
  FROM occ.audit_events AS candidate
  WHERE namespace_id = $1 AND resource_kind = 'agent' AND resource_id = $2 AND id = $3
    AND ${eligibleReasonLink}
    AND kind = 'runtime_activity'
    AND occurred_at <= statement_timestamp()
    AND ((action IN ('openclaw.runtime.turn.started', 'openclaw.runtime.turn.completed')
          AND details ? 'messageId')
      OR (action = 'openclaw.runtime.tool_content.linked' AND details ? 'transcriptMessageId'))
`;

// Bound each source in page order before merging it with the other sources, then
// run correlated lookups only for the final page rows.
export const SELECT_AGENT_AUDIT = `
  SELECT ${publicColumns},
         details->'__occAuditMetadata'->>'schemaVersion' AS "schemaVersion",
         details->'__occAuditMetadata'->>'source' AS "source",
         CASE WHEN $8::integer=6 AND (action IN (${genericActionSql}) OR action IN (${httpChatActionSql}) OR action IN (${runtimeActionSql})) THEN (
           SELECT coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
             'kind', d.kind, 'capturePolicyVersion', d.policy_version,
             'status', CASE WHEN d.removal_reason = 'deleted' THEN 'unavailable'
               WHEN d.removal_reason = 'expired' OR d.expires_at <= statement_timestamp() THEN 'expired'
               ELSE d.original_status END,
             'ref', CASE WHEN d.removed_at IS NULL AND (d.expires_at IS NULL OR d.expires_at > statement_timestamp()) THEN d.ref::text END
           )) ORDER BY d.ordinal), '[]'::jsonb)
           FROM occ.audit_content_descriptors d WHERE d.event_id=page.id AND d.namespace_id=$1 AND d.agent_id=$2
         ) END AS "content",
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
           SELECT CASE WHEN count(DISTINCT ROW(turn.details->>'sessionId', turn.details->>'turnId')) = 1
             THEN min(turn.details->>'turnId') END
           FROM occ.audit_events AS turn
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
         ) END AS "turnId",
         CASE WHEN kind = 'runtime_activity' OR action IN (${genericActionSql}) THEN details END AS "runtimeDetails",
         agent_lifecycle AS "agentLifecycle",
         CASE WHEN agent_lifecycle AND resource_kind = 'agent_revision' THEN resource_id
           WHEN agent_lifecycle AND action IN ('openclaw.agents.provision.checkpoint',
                                               'openclaw.agents.provision.failure') THEN (
             SELECT revision.id FROM (SELECT id FROM occ.agent_revisions WHERE namespace_id=$1 AND agent_id=$2
               UNION ALL SELECT revision_id AS id FROM occ.deleted_agent_revisions WHERE namespace_id=$1 AND agent_id=$2) revision
             WHERE revision.id = page.details->>'revisionId'
           ) END AS "agentRevisionId",
         CASE WHEN agent_lifecycle AND action IN ('openclaw.agents.provision.checkpoint',
                                                  'openclaw.agents.provision.failure')
           THEN details->>'phase' END AS "provisioningPhase"
  FROM (
    (SELECT ${evidenceColumns}, false AS agent_lifecycle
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
    (SELECT ${evidenceColumns}, false AS agent_lifecycle
      FROM occ.audit_events AS candidate
      WHERE ${pageWindow}
        AND resource_kind = 'agent' AND kind = 'runtime_activity' AND resource_id = $2
        AND action IN (${runtimeActionSql})
        -- Managed authorization is new in v6. Exclude it before LIMIT and lookahead
        -- for v5, while preserving historical tool_attempt.admitted records.
        AND (action <> 'agent.tool_attempt.authorized' OR ($8::integer=6 AND details ? 'runtimeSource'))
        AND ${eligibleReasonLink}
      ${pageOrder})
    UNION ALL
    (SELECT ${evidenceColumns}, false AS agent_lifecycle
      FROM occ.audit_events
      WHERE $8::integer=6 AND ${pageWindow} AND resource_kind='agent' AND resource_id=$2
        AND kind IN ('runtime_activity','mutation') AND action IN (${genericActionSql})
        AND details->'__occAuditMetadata'->>'schemaVersion'='2'
        AND (action <> 'agent.tool_attempt.authorized' OR NOT (details ? 'runtimeSource'))
      ${pageOrder})
    UNION ALL
    (SELECT ${evidenceColumns}, false AS agent_lifecycle
      FROM occ.audit_events
      WHERE ${pageWindow} AND resource_kind = 'agent' AND resource_id = $2
        AND kind = 'mutation' AND action IN (${httpChatActionSql})
      ${pageOrder})
    UNION ALL
    (SELECT ${evidenceColumns}, true AS agent_lifecycle
      FROM occ.audit_events
      WHERE ${pageWindow} AND resource_kind = 'agent' AND resource_id = $2
        AND ${lifecyclePredicate}
      ${pageOrder})
    UNION ALL
    (SELECT lifecycle.*
      FROM (SELECT id FROM occ.agent_revisions WHERE namespace_id=$1 AND agent_id=$2
            UNION ALL SELECT revision_id AS id FROM occ.deleted_agent_revisions WHERE namespace_id=$1 AND agent_id=$2) AS revision
      CROSS JOIN LATERAL (
        SELECT ${evidenceColumns}, true AS agent_lifecycle
        FROM occ.audit_events
        WHERE ${pageWindow} AND resource_kind = 'agent_revision' AND resource_id = revision.id
          AND ${lifecyclePredicate}
        ${pageOrder}
      ) AS lifecycle
      ORDER BY lifecycle.occurred_at DESC, lifecycle.id DESC LIMIT $7)
    ${pageOrder}
  ) AS page
  ORDER BY page.occurred_at DESC, page.id DESC
`;

type ControlPlaneEntry = Exclude<
  AgentAuditEntry,
  { event: "agent_lifecycle" | "runtime_activity" | "http_chat" | "agent_activity" }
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
  return rows.map((row) => {
    if (row.kind !== "runtime_activity") {
      return projectAgentAuditRow(row, row.runtimeDetails);
    }
    // Both projections must use the checked evidence, including the pagination lookahead.
    const evidence = records[next++];
    if (!evidence?.details || evidence.id !== row.id || evidence.action !== row.action) {
      return invalidEvidence();
    }
    return projectAgentAuditRow(row, evidence.details);
  });
}

function projectAgentAuditRow(
  row: Record<string, unknown>,
  runtimeDetails: unknown,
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
  if (
    typeof row.action === "string" &&
    AGENT_AUDIT_ACTIONS.includes(row.action as (typeof AGENT_AUDIT_ACTIONS)[number]) &&
    row.schemaVersion === "2" &&
    !(
      row.action === "agent.tool_attempt.authorized" &&
      typeof (runtimeDetails as Record<string, unknown> | undefined)?.runtimeSource === "string"
    )
  ) {
    const generic = projectGenericAgentAuditDetails(
      row.action,
      row.source,
      runtimeDetails ?? {},
      row.content ?? [],
    );
    if (!generic) {
      throw new PersistedStateInvalidError("Persisted generic Agent audit event is invalid.");
    }
    return { ...common, ...generic };
  }
  if (row.kind === "runtime_activity") {
    const runtime = projectRuntimeAgentAuditDetails(row.action, runtimeDetails);
    if (runtime === undefined) {
      return invalidEvidence();
    }
    if (
      Array.isArray(row.content) &&
      (row.action === "openclaw.runtime.tool_call.requested" ||
        row.action === "openclaw.runtime.tool_attempt.completed")
    ) {
      const action = row.action.replace("openclaw.runtime.", "agent.");
      const generic = projectGenericAgentAuditDetails(
        action,
        row.source ?? runtime.details.runtimeSource,
        runtime.details,
        row.content,
      );
      if (!generic) {
        throw new PersistedStateInvalidError("Persisted protected runtime audit event is invalid.");
      }
      return { ...common, ...generic };
    }
    return {
      ...common,
      ...runtime,
      ...(Array.isArray(row.content) && row.content.length
        ? { content: row.content as AuditContentDescriptor[] }
        : {}),
    };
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
      row.content,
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
