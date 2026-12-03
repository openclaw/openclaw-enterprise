import { createHash } from "node:crypto";
import {
  AGENT_HTTP_CHAT_AUDIT_ACTIONS,
  AGENT_LIFECYCLE_AUDIT_ACTIONS,
  RUNTIME_AUDIT_ACTIONS,
  projectAgentHttpChatAuditDetails,
  projectAgentLifecycleAuditDetails,
  projectRuntimeAgentAuditDetails,
  type AgentAuditEntry,
} from "@openclaw-enterprise/contracts";

import { PersistedStateInvalidError } from "../errors.ts";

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
const publicColumns = `id, to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "occurredAt",
         kind, action, outcome, actor_id AS "actorId",
         details->'__occAuditMetadata'->>'requestId' AS "requestId"`;

// The reader checks the active revision after it verifies both Agent audit grants.
export const SELECT_LINKED_TURN = `
  SELECT ${publicColumns}, details AS "runtimeDetails"
  FROM occ.audit_events
  WHERE namespace_id = $1 AND resource_kind = 'agent' AND resource_id = $2 AND id = $3
    AND kind = 'runtime_activity'
    AND action IN ('openclaw.runtime.turn.started', 'openclaw.runtime.turn.completed')
    AND occurred_at <= statement_timestamp()
    AND details ? 'messageId'
`;

// Bound each source in page order before merging it with the other sources, then
// run correlated lookups only for the final page rows.
export const SELECT_AGENT_AUDIT = `
  SELECT ${publicColumns},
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
         CASE WHEN kind = 'runtime_activity' THEN details END AS "runtimeDetails",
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
      FROM occ.audit_events
      WHERE ${pageWindow}
        AND resource_kind = 'agent' AND kind = 'runtime_activity' AND resource_id = $2
        AND action IN (${runtimeActionSql})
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
      FROM occ.agent_revisions AS revision
      CROSS JOIN LATERAL (
        SELECT ${evidenceColumns}, true AS agent_lifecycle
        FROM occ.audit_events
        WHERE ${pageWindow} AND resource_kind = 'agent_revision' AND resource_id = revision.id
          AND ${lifecyclePredicate}
        ${pageOrder}
      ) AS lifecycle
      WHERE revision.namespace_id = $1 AND revision.agent_id = $2
      ORDER BY lifecycle.occurred_at DESC, lifecycle.id DESC LIMIT $7)
    ${pageOrder}
  ) AS page
  ORDER BY page.occurred_at DESC, page.id DESC
`;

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

export function projectAgentAuditRow(row: Record<string, unknown>): AgentAuditEntry {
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
    const runtime = projectRuntimeAgentAuditDetails(row.action, row.runtimeDetails);
    if (runtime === undefined) {
      throw new PersistedStateInvalidError("Persisted runtime audit event is invalid.");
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
