import { Type } from "typebox";
import { Check } from "typebox/value";

import {
  linkedMessagePageEntry,
  linkedToolEntries,
  linkedTurnEntry,
  runtimeAuditPageEntry,
  RuntimeAuditReference,
} from "../runtime-audit.ts";
import { AGENT_AUDIT_ACTIONS, AuditContentDescriptorSchema } from "../audit-content.ts";
import {
  AgentId,
  AuditId,
  Meta,
  Name,
  NamespaceId,
  PermissionActionSchema,
  RequestId,
  ResourceKindSchema,
  RevisionId,
  Timestamp,
} from "./common.ts";

export const AGENT_AUDIT_PAGE_LIMIT = 100;
/** Existing clients and unexpired cursors continue to use v5 unless they opt in. */
export const AGENT_AUDIT_PROJECTION_VERSION = 5;
export const AGENT_AUDIT_LATEST_PROJECTION_VERSION = 6;

export const AGENT_HTTP_CHAT_AUDIT_ACTIONS = [
  "openclaw.agents.chat.admitted",
  "openclaw.agents.chat.completed",
  "openclaw.agents.chat.failed",
  "openclaw.agents.chat.interrupted",
] as const;

export const AGENT_LIFECYCLE_AUDIT_ACTIONS = {
  agent: [
    "openclaw.agents.create",
    "openclaw.agents.update",
    "openclaw.agents.stop",
    "openclaw.agents.lifecycle.stop",
    "openclaw.agents.provision.checkpoint",
  ],
  revision: [
    "openclaw.agents.deploy",
    "openclaw.agents.lifecycle.activate",
    "openclaw.agents.lifecycle.supersede",
  ],
  provisioningFailure: "openclaw.agents.provision.failure",
} as const;

const AgentAuditCursor = Type.String({
  minLength: 1,
  maxLength: 1024,
  pattern: "^[A-Za-z0-9_-]+$",
  description: "Continuation from the preceding page for the same Agent and session.",
});
export const AgentAuditQuery = Type.Object(
  {
    limit: Type.Optional(
      Type.String({
        pattern: "^(?:[1-9][0-9]?|100)$",
        description: "Number of records per page, from 1 to 100. The default is 50.",
      }),
    ),
    cursor: Type.Optional(AgentAuditCursor),
    projectionVersion: Type.Optional(Type.Enum(["5", "6"])),
    end: Type.Optional({
      ...Timestamp,
      description:
        "UTC end of the 24-hour period. The default is the current time. Use this only on the first page.",
    }),
  },
  { additionalProperties: false },
);

const DeletedAgentCursor = Type.String({
  minLength: 1,
  maxLength: 1024,
  pattern: "^[A-Za-z0-9_-]+$",
  description: "Opaque continuation for this Namespace and session.",
});
export const DeletedAgentQuery = Type.Object(
  {
    limit: Type.Optional(Type.String({ pattern: "^(?:[1-9][0-9]?|100)$" })),
    cursor: Type.Optional(DeletedAgentCursor),
  },
  { additionalProperties: false },
);

const DeletedAgentView = Type.Object(
  {
    agentId: AgentId,
    namespaceId: NamespaceId,
    name: Name,
    deletedByActorId: Type.String({ pattern: "^(prn|spn)_[a-f0-9-]{36}$" }),
    deletedAt: Timestamp,
    auditDisposition: Type.Enum(["keep", "delete_requested", "deleted"]),
    auditHistoryCoverage: Type.Enum(["complete", "legacy_incomplete"]),
  },
  { additionalProperties: false },
);
export const DeletedAgentResponse = Type.Object(
  { data: DeletedAgentView, meta: Meta },
  { additionalProperties: false },
);
export const DeletedAgentListResponse = Type.Object(
  {
    data: Type.Object(
      {
        agents: Type.Array(DeletedAgentView, { maxItems: 100 }),
        nextCursor: Type.Union([DeletedAgentCursor, Type.Null()]),
      },
      { additionalProperties: false },
    ),
    meta: Meta,
  },
  { additionalProperties: false },
);

const auditEntryFields = {
  id: AuditId,
  occurredAt: Type.String({
    format: "date-time",
    pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{6}Z$",
  }),
  outcome: Type.Enum(["success", "denied", "failure"]),
  actorId: Type.Optional(Type.String({ pattern: "^(prn|spn)_[a-f0-9-]{36}$" })),
  requestId: Type.Optional(RequestId),
};

const ControlPlaneAgentAuditEntry = Type.Object(
  {
    ...auditEntryFields,
    event: Type.Enum([
      "api_request",
      "work_queued",
      "work_claimed",
      "work_deferred",
      "work_completed",
      "work_result",
    ]),
    operationId: Type.Optional(Type.Literal("getAgent")),
    workId: Type.Optional(Type.String({ pattern: "^work_[0-9a-f]{64}$" })),
    attemptId: Type.Optional(AuditId),
    workState: Type.Optional(
      Type.Enum(["queued", "claimed", "succeeded", "failed_permanent", "superseded"]),
    ),
  },
  { additionalProperties: false },
);

const AgentLifecycleAuditDetails = Type.Object(
  {
    event: Type.Literal("agent_lifecycle"),
    action: Type.Enum([
      ...AGENT_LIFECYCLE_AUDIT_ACTIONS.agent,
      ...AGENT_LIFECYCLE_AUDIT_ACTIONS.revision,
      AGENT_LIFECYCLE_AUDIT_ACTIONS.provisioningFailure,
    ]),
    agentRevisionId: Type.Optional(RevisionId),
    provisioningPhase: Type.Optional(
      Type.Enum(["admitted", "configuration", "transport", "handoff"]),
    ),
  },
  { additionalProperties: false },
);

const AgentLifecycleAuditEntry = Type.Object(
  { ...auditEntryFields, ...AgentLifecycleAuditDetails.properties },
  { additionalProperties: false },
);

const AgentHttpChatAuditDetails = Type.Object(
  {
    event: Type.Literal("http_chat"),
    action: Type.Enum(AGENT_HTTP_CHAT_AUDIT_ACTIONS),
    agentRevisionId: RevisionId,
    messageCount: Type.Integer({ minimum: 0 }),
    completionIdHash: Type.Optional(Type.String({ pattern: "^[a-f0-9]{64}$" })),
    turnId: Type.Optional(RuntimeAuditReference),
    provenance: Type.Optional(Type.Literal("occ_http_relay")),
    content: Type.Optional(Type.Array(AuditContentDescriptorSchema, { maxItems: 16 })),
  },
  { additionalProperties: false },
);

const AgentHttpChatAuditEntry = Type.Object(
  { ...auditEntryFields, ...AgentHttpChatAuditDetails.properties },
  { additionalProperties: false },
);

export function projectAgentHttpChatAuditDetails(
  action: unknown,
  agentRevisionId: unknown,
  messageCount: unknown,
  completionIdHash: unknown,
  turnId: unknown,
  content?: unknown,
): Type.Static<typeof AgentHttpChatAuditDetails> | undefined {
  const projected = {
    event: "http_chat",
    action,
    agentRevisionId,
    ...(messageCount == null ? {} : { messageCount }),
    ...(completionIdHash == null ? {} : { completionIdHash }),
    ...(turnId == null ? {} : { turnId }),
    ...(content == null ? {} : { provenance: "occ_http_relay", content }),
  };
  return Check(AgentHttpChatAuditDetails, projected) ? projected : undefined;
}

export function projectAgentLifecycleAuditDetails(
  action: unknown,
  agentRevisionId: unknown,
  provisioningPhase: unknown,
): Type.Static<typeof AgentLifecycleAuditDetails> | undefined {
  const projected = {
    event: "agent_lifecycle",
    action,
    ...(agentRevisionId == null ? {} : { agentRevisionId }),
    ...(provisioningPhase == null ? {} : { provisioningPhase }),
  };
  return Check(AgentLifecycleAuditDetails, projected) ? projected : undefined;
}

const genericReference = Type.String({
  minLength: 1,
  maxLength: 256,
  pattern: "^[A-Za-z0-9._:@/-]+$",
});
const genericFields = {
  agentRevisionId: Type.Optional(RevisionId),
  sessionId: Type.Optional(RuntimeAuditReference),
  sessionKey: Type.Optional(RuntimeAuditReference),
  channelId: Type.Optional(genericReference),
  providerUpdateKind: Type.Optional(genericReference),
  sendSuccess: Type.Optional(Type.Boolean()),
  provenance: Type.Optional(
    Type.Enum([
      "llm_input_hook",
      "llm_output_hook",
      "message_received_hook",
      "message_sent_hook",
      "after_tool_call_hook",
      "committed_user_message",
      "committed_assistant_reply",
    ]),
  ),
  turnId: Type.Optional(RuntimeAuditReference),
  messageId: Type.Optional(RuntimeAuditReference),
  modelCallId: Type.Optional(RuntimeAuditReference),
  attemptId: Type.Optional(RuntimeAuditReference),
  toolCallId: Type.Optional(RuntimeAuditReference),
  toolName: Type.Optional(Type.String({ pattern: "^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,255}$" })),
  provider: Type.Optional(genericReference),
  model: Type.Optional(genericReference),
  observationUnit: Type.Optional(Type.Enum(["logical_call", "physical_request", "turn"])),
  coverage: Type.Optional(Type.Enum(["complete", "partial", "unsupported", "unknown"])),
  outcome: Type.Optional(Type.Enum(["succeeded", "failed", "cancelled", "blocked", "unknown"])),
  reasonCode: Type.Optional(Type.String({ pattern: "^[A-Z][A-Z0-9_]{0,63}$" })),
  requestedByActorId: Type.Optional(Type.String({ pattern: "^(prn|spn)_[a-f0-9-]{36}$" })),
  deletedAgentId: Type.Optional(AgentId),
  deletedAt: Type.Optional(Timestamp),
  auditDisposition: Type.Optional(Type.Enum(["keep", "delete_requested", "deleted"])),
  accessBindingsRemoved: Type.Optional(
    Type.Array(
      Type.Object(
        {
          id: genericReference,
          subjectKind: Type.Enum(["identity", "group"]),
          subjectId: genericReference,
          roleId: genericReference,
          resourceKind: Type.Optional(ResourceKindSchema),
          resourceId: Type.Optional(genericReference),
        },
        { additionalProperties: false },
      ),
      { maxItems: 256 },
    ),
  ),
  restrictionsRemoved: Type.Optional(
    Type.Array(
      Type.Object(
        {
          id: genericReference,
          namespaceId: Type.Optional(genericReference),
          action: PermissionActionSchema,
          resourceKind: ResourceKindSchema,
          resourceId: Type.Optional(genericReference),
          effect: Type.Literal("deny"),
        },
        { additionalProperties: false },
      ),
      { maxItems: 256 },
    ),
  ),
  removedBindingCount: Type.Optional(Type.Integer({ minimum: 0 })),
  removedRestrictionCount: Type.Optional(Type.Integer({ minimum: 0 })),
  attemptCount: Type.Optional(Type.Integer({ minimum: 0 })),
  workId: Type.Optional(genericReference),
  auditAttemptId: Type.Optional(genericReference),
  policy: Type.Optional(
    Type.Enum([
      "tool_policy",
      "gateway_tool_audit",
      "exec_policy",
      "codex_guardian",
      "managed_mcp_policy",
      "network_policy",
      "repository_send",
      "egress_send",
    ]),
  ),
  decision: Type.Optional(
    Type.Enum([
      "allow",
      "allow-once",
      "allow-always",
      "allow-session",
      "deny",
      "require_approval",
      "expired",
      "cancelled",
      "unavailable",
    ]),
  ),
  approvalId: Type.Optional(RuntimeAuditReference),
  reviewerType: Type.Optional(Type.Enum(["auto", "human"])),
  reviewerId: Type.Optional(genericReference),
  observedBy: Type.Optional(Type.Enum(["gateway_hook", "runtime", "managed_mcp"])),
};
const actionSpecificFields: Record<string, readonly string[]> = {
  sessionKey: [
    "agent.message.received",
    "agent.message.sent",
    "agent.channel_message.edited",
    "agent.channel_message.failed",
  ],
  channelId: [
    "agent.message.received",
    "agent.message.sent",
    "agent.channel_message.edited",
    "agent.channel_message.failed",
  ],
  providerUpdateKind: ["agent.message.received", "agent.channel_message.edited"],
  sendSuccess: ["agent.message.sent", "agent.channel_message.failed"],
  provenance: [
    "agent.model_input.observed",
    "agent.model_response.observed",
    "agent.message.received",
    "agent.message.sent",
    "agent.message.saved",
    "agent.channel_message.edited",
    "agent.channel_message.failed",
    "agent.tool_call.result_observed",
  ],
  deletedAgentId: ["agent.deletion.completed"],
  accessBindingsRemoved: ["agent.deletion.completed"],
  restrictionsRemoved: ["agent.deletion.completed"],
  removedBindingCount: ["agent.deletion.completed"],
  removedRestrictionCount: ["agent.deletion.completed"],
  policy: ["agent.policy.decided"],
  decision: ["agent.policy.decided", "agent.approval.resolved"],
  approvalId: [
    "agent.approval.requested",
    "agent.approval.resolved",
    "agent.tool_attempt.authorized",
  ],
  reviewerType: ["agent.approval.requested", "agent.approval.resolved"],
  reviewerId: ["agent.approval.resolved"],
  observedBy: [
    "agent.policy.decided",
    "agent.approval.requested",
    "agent.approval.resolved",
    "agent.tool_attempt.authorized",
    "agent.tool_call.requested",
    "agent.tool_attempt.started",
    "agent.tool_attempt.completed",
  ],
};
const genericDetails = Type.Object(genericFields, { additionalProperties: false });
const GenericAgentAuditEntry = Type.Object(
  {
    ...auditEntryFields,
    event: Type.Literal("agent_activity"),
    schemaVersion: Type.Literal(2),
    source: Type.Enum(["occ", "openclaw", "codex", "openshell"]),
    action: Type.Enum(AGENT_AUDIT_ACTIONS),
    details: genericDetails,
    content: Type.Array(AuditContentDescriptorSchema, { maxItems: 16 }),
  },
  { additionalProperties: false },
);

const genericProjection = Type.Object(
  {
    event: Type.Literal("agent_activity"),
    schemaVersion: Type.Literal(2),
    source: GenericAgentAuditEntry.properties.source,
    action: GenericAgentAuditEntry.properties.action,
    details: genericDetails,
    content: GenericAgentAuditEntry.properties.content,
  },
  { additionalProperties: false },
);

/** Project only typed metadata. Protected content never enters this object. */
export function projectGenericAgentAuditDetails(
  action: unknown,
  source: unknown,
  details: unknown,
  content: unknown,
) {
  if (typeof details !== "object" || details === null || Array.isArray(details)) {
    return undefined;
  }
  const projected: Record<string, unknown> = {};
  for (const [key, schema] of Object.entries(genericFields)) {
    if (actionSpecificFields[key] && !actionSpecificFields[key].includes(String(action))) {
      continue;
    }
    const value = (details as Record<string, unknown>)[key];
    if (value !== undefined && Check(schema, value)) {
      projected[key] = value;
    }
  }
  const result = {
    event: "agent_activity",
    schemaVersion: 2,
    source,
    action,
    details: projected,
    content,
  };
  return Check(genericProjection, result) ? result : undefined;
}

export const AgentAuditContentResponse = Type.Object(
  {
    data: Type.Object(
      {
        descriptor: AuditContentDescriptorSchema,
        mediaType: Type.Enum(["text/plain", "application/json"]),
        content: Type.String({ maxLength: 8388608 }),
      },
      { additionalProperties: false },
    ),
    meta: Meta,
  },
  { additionalProperties: false },
);

export const AgentAuditDeletionResponse = Type.Object(
  {
    data: Type.Object(
      {
        agentId: AgentId,
        namespaceId: genericReference,
        requestedBy: genericReference,
        policyVersion: Type.String({ format: "uuid" }),
        requestedAt: Timestamp,
        completedAt: Type.Union([Timestamp, Type.Null()]),
        blockedReason: Type.Union([
          Type.Literal("LEGACY_HISTORY_INCOMPLETE"),
          Type.Literal("AUDIT_ARCHIVE_NOT_SETTLED"),
          Type.Null(),
        ]),
        previouslyReportedCompletedAt: Type.Union([Timestamp, Type.Null()]),
      },
      { additionalProperties: false },
    ),
    meta: Meta,
  },
  { additionalProperties: false },
);

const AgentAuditEntry = Type.Union([
  GenericAgentAuditEntry,
  ControlPlaneAgentAuditEntry,
  AgentLifecycleAuditEntry,
  AgentHttpChatAuditEntry,
  runtimeAuditPageEntry({
    ...auditEntryFields,
    content: Type.Optional(Type.Array(AuditContentDescriptorSchema, { maxItems: 16 })),
  }),
]);

const AgentAuditPage = Type.Object(
  {
    projectionVersion: Type.Enum([
      AGENT_AUDIT_PROJECTION_VERSION,
      AGENT_AUDIT_LATEST_PROJECTION_VERSION,
    ]),
    historyCoverage: Type.Optional(Type.Enum(["complete", "legacy_incomplete"])),
    window: Type.Object({ start: Timestamp, end: Timestamp }, { additionalProperties: false }),
    events: Type.Array(AgentAuditEntry, { maxItems: AGENT_AUDIT_PAGE_LIMIT }),
    nextCursor: Type.Union([AgentAuditCursor, Type.Null()]),
  },
  { additionalProperties: false },
);
export const AgentAuditResponse = Type.Object(
  { data: AgentAuditPage, meta: Meta },
  { additionalProperties: false },
);

export type AgentAuditEntry = Type.Static<typeof AgentAuditEntry>;
export type AgentAuditPage = Type.Static<typeof AgentAuditPage>;
export type AgentAuditQuery = Type.Static<typeof AgentAuditQuery>;

const AgentAuditLinkedTurn = linkedTurnEntry(auditEntryFields);
export type AgentAuditLinkedTurn = Type.Static<typeof AgentAuditLinkedTurn>;

const [AgentAuditArgumentLink, AgentAuditReasonLink] = linkedToolEntries(auditEntryFields);
const AgentAuditMessageLink = Type.Union([
  AgentAuditLinkedTurn,
  AgentAuditArgumentLink,
  AgentAuditReasonLink,
]);
export type AgentAuditMessageLink = Type.Static<typeof AgentAuditMessageLink>;

export function isAgentAuditMessageLink(entry: AgentAuditEntry): entry is AgentAuditMessageLink {
  return Check(AgentAuditMessageLink, entry);
}

export const AGENT_AUDIT_MESSAGE_BYTES = 64 * 1024;
const AgentAuditMessage = Type.Object(
  { role: Type.Literal("user"), text: Type.String({ maxLength: AGENT_AUDIT_MESSAGE_BYTES }) },
  { additionalProperties: false },
);
export type AgentAuditMessage = Type.Static<typeof AgentAuditMessage>;
const privateToolText = Type.String({ minLength: 1, maxLength: 4096 });
const toolArguments = Type.Object(
  {
    path: Type.Optional(privateToolText),
    command: Type.Optional(privateToolText),
    cwd: Type.Optional(privateToolText),
  },
  { minProperties: 1, additionalProperties: false },
);
const toolRequest = Type.Object(
  {
    role: Type.Literal("assistant"),
    arguments: toolArguments,
  },
  { additionalProperties: false },
);
const toolReview = Type.Object(
  {
    role: Type.Literal("toolResult"),
    classifierReason: privateToolText,
  },
  { additionalProperties: false },
);

type AgentAuditMessageData =
  | { event: AgentAuditLinkedTurn; message: AgentAuditMessage }
  | { event: Type.Static<typeof AgentAuditArgumentLink>; message: Type.Static<typeof toolRequest> }
  | { event: Type.Static<typeof AgentAuditReasonLink>; message: Type.Static<typeof toolReview> };

export const AgentAuditMessageResponse = Type.Unsafe<{
  data: AgentAuditMessageData;
  meta: Type.Static<typeof Meta>;
}>(
  Type.Object(
    {
      data: Type.Object(
        {
          event: linkedMessagePageEntry(auditEntryFields),
          message: Type.Union([AgentAuditMessage, toolRequest, toolReview]),
        },
        { additionalProperties: false },
      ),
      meta: Meta,
    },
    { additionalProperties: false },
  ),
);
