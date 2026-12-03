import { Type, type Static, type TProperties, type TSchema } from "typebox";
import { Check } from "typebox/value";

import { RevisionId } from "./api/common.ts";

const source = Type.Enum(["openclaw", "codex"]);
export const RuntimeAuditReference = Type.String({
  minLength: 1,
  maxLength: 256,
  pattern: "^[^\\s\\x00-\\x1f\\x7f-\\x9f]+$",
});
const reference = RuntimeAuditReference;
const session = { sessionId: reference, nativeSessionId: Type.Optional(reference) };
const turn = {
  sessionId: reference,
  turnId: reference,
  messageId: Type.Optional(reference),
};
export const RUNTIME_AUDIT_MESSAGE_LINK_VALUES = [
  "linked",
  "unknown",
  "input_hidden",
  "input_blocked",
  "steering_input",
  "internal_input",
  "multiple_inputs",
  "invalid_reference",
] as const;
const messageLink = Type.Enum(RUNTIME_AUDIT_MESSAGE_LINK_VALUES);
const model = {
  ...turn,
  modelCallId: reference,
  model: reference,
  provider: reference,
};
const outcome = Type.Enum(["succeeded", "failed", "cancelled", "unknown"]);
const digest = Type.String({ pattern: "^[a-f0-9]{64}$" });
const toolFields = {
  toolCallId: reference,
  toolName: Type.String({ pattern: "^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,255}$" }),
};
const gatewayToolPolicy = Type.Enum([
  "tool_policy",
  "gateway_tool_audit",
  "exec_policy",
  "codex_guardian",
]);

function runtimeEvent<
  const Action extends string,
  Fields extends TProperties,
  Source extends TSchema = typeof source,
>(action: Action, fields: Fields, constraints: Record<string, unknown> = {}, producer?: Source) {
  const closed = { additionalProperties: false };
  const observation = Type.Object(
    {
      action: Type.Literal(action),
      eventId: Type.String({
        pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$",
      }),
      occurredAt: Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$" }),
      ...fields,
    },
    { ...closed, ...constraints },
  );
  const details = Type.Object(
    { agentRevisionId: RevisionId, runtimeSource: (producer ?? source) as Source, ...fields },
    { ...closed, ...constraints },
  );
  const projection = Type.Object(
    {
      event: Type.Literal("runtime_activity"),
      action: Type.Literal(action),
      details,
    },
    closed,
  );
  return {
    action,
    observation,
    projection,
    pageEntry<Common extends TProperties>(common: Common) {
      return Type.Object({ ...common, ...projection.properties }, closed);
    },
  };
}

function turnSchemas<Fields extends TProperties>(fields: Fields) {
  const constraints = {
    if: { type: "object", properties: { messageLink: { const: "linked" } } },
    then: { type: "object", required: ["messageId"] },
    else: { not: { type: "object", required: ["messageId"] } },
  };
  return [
    runtimeEvent("openclaw.runtime.turn.started", fields, constraints),
    runtimeEvent(
      "openclaw.runtime.turn.completed",
      { ...fields, outcome: Type.Union([outcome, Type.Literal("blocked")]) },
      constraints,
    ),
  ] as const;
}

export function linkedTurnEntry<Common extends TProperties>(common: Common) {
  const linked = turnSchemas({
    ...turn,
    messageId: reference,
    messageLink: Type.Literal("linked"),
  });
  return schemaUnion(linked.map((schema) => schema.pageEntry(common)));
}

const reviewTrigger = Type.Enum([
  "approval-required",
  "allowlist-miss",
  "strict-inline-eval",
  "heredoc",
  "execution-plan-miss",
  "unavailable",
]);

// A human decision has no classifier trigger. Every automatic review names the
// trigger or explicitly records that the reviewer did not expose one.
function approvalSchemas<Fields extends TProperties>(fields: Fields) {
  const automatic = { ...fields, reviewerType: Type.Literal("auto"), reviewTrigger };
  const human = { ...fields, reviewerType: Type.Literal("human") };
  return [
    runtimeEvent("openclaw.runtime.approval.requested", automatic),
    runtimeEvent("openclaw.runtime.approval.resolved", {
      ...automatic,
      decision: Type.Enum([
        "allow-once",
        "deny",
        "require_approval",
        "expired",
        "cancelled",
        "unavailable",
      ]),
    }),
    runtimeEvent("openclaw.runtime.approval.requested", human),
    runtimeEvent("openclaw.runtime.approval.resolved", {
      ...human,
      decision: Type.Enum([
        "allow-once",
        "allow-always",
        "allow-session",
        "deny",
        "expired",
        "cancelled",
        "unavailable",
      ]),
      reviewerId: Type.Optional(reference),
      nativeApprovalId: Type.Optional(reference),
    }),
  ] as const;
}

function toolSchemas<Fields extends TProperties, Policy extends TSchema>(
  tool: Fields,
  policy: Policy,
) {
  const attempt = { ...tool, attemptId: reference };
  return [
    runtimeEvent("openclaw.runtime.tool_call.requested", tool),
    runtimeEvent("openclaw.runtime.policy.decided", {
      ...tool,
      policy,
      decision: Type.Enum(["allow", "deny", "require_approval"]),
    }),
    ...approvalSchemas({ ...tool, approvalId: reference }),
    runtimeEvent("openclaw.runtime.tool_attempt.admitted", {
      ...attempt,
      approvalId: Type.Optional(reference),
    }),
    runtimeEvent("openclaw.runtime.tool_attempt.started", attempt),
    runtimeEvent("openclaw.runtime.tool_attempt.completed", {
      ...attempt,
      outcome: Type.Union([outcome, Type.Literal("blocked")]),
    }),
  ] as const;
}

const transcriptLink = {
  sessionId: reference,
  turnId: reference,
  ...toolFields,
  observedBy: Type.Literal("runtime"),
  transcriptMessageId: reference,
};
const argumentLink = runtimeEvent("openclaw.runtime.tool_content.linked", {
  ...transcriptLink,
  contentKind: Type.Literal("arguments"),
});
const publicReviewStatuses = ["approved", "denied", "timed_out", "aborted"] as const;
const reasonLinkFields = {
  ...transcriptLink,
  contentKind: Type.Literal("classifierReason"),
  approvalId: reference,
};
const reasonLinkObservation = runtimeEvent("openclaw.runtime.tool_content.linked", {
  ...reasonLinkFields,
  // A conflict is internal evidence. Ingestion accepts it to invalidate an
  // earlier link, while the public projection and OpenAPI schema exclude it.
  reviewStatus: Type.Enum([...publicReviewStatuses, "conflict"]),
});
const reasonLink = runtimeEvent("openclaw.runtime.tool_content.linked", {
  ...reasonLinkFields,
  reviewStatus: Type.Enum(publicReviewStatuses),
});

export function linkedToolEntries<Common extends TProperties>(common: Common) {
  return [argumentLink.pageEntry(common), reasonLink.pageEntry(common)] as const;
}

const commonGatewaySchemas = [
  runtimeEvent("openclaw.runtime.session.started", session),
  runtimeEvent("openclaw.runtime.session.ended", session),
  ...turnSchemas({ ...turn, messageLink }),
  runtimeEvent("openclaw.runtime.model_call.started", model),
  runtimeEvent("openclaw.runtime.model_call.completed", { ...model, outcome }),
  runtimeEvent(
    "openclaw.runtime.model_attempt.observed",
    {
      sessionId: reference,
      turnId: reference,
      model: reference,
      provider: reference,
      modelCallId: reference,
      modelAttemptId: digest,
      attempt: Type.Integer({ minimum: 1, maximum: 1000 }),
      httpStatus: Type.Optional(Type.Integer({ minimum: 100, maximum: 599 })),
      failureCode: Type.Optional(Type.Literal("TRANSPORT_ERROR")),
    },
    {
      oneOf: [
        { type: "object", required: ["httpStatus"] },
        { type: "object", required: ["failureCode"] },
      ],
    },
  ),
  runtimeEvent("openclaw.runtime.model_response.observed", {
    ...turn,
    model: reference,
    provider: reference,
    responseIdHash: Type.String({ pattern: "^sha256:[0-9a-f]{16}$" }),
  }),
  runtimeEvent("openclaw.runtime.model_error.observed", {
    sessionId: reference,
    turnId: reference,
    model: reference,
    provider: reference,
    errorCode: Type.Optional(Type.String({ pattern: "^[45][0-9]{2}$" })),
  }),
  ...toolSchemas(
    { ...turn, ...toolFields, observedBy: Type.Enum(["gateway_hook", "runtime"]) },
    gatewayToolPolicy,
  ),
  ...toolSchemas(
    {
      ...toolFields,
      observedBy: Type.Literal("managed_mcp"),
      sessionId: Type.Optional(reference),
      turnId: Type.Optional(reference),
    },
    Type.Literal("managed_mcp_policy"),
  ),
];

const network = runtimeEvent(
  "openclaw.runtime.policy.decided",
  {
    policy: Type.Literal("network_policy"),
    decision: Type.Enum(["allow", "deny"]),
    sandboxId: reference,
  },
  {},
  Type.Literal("openshell"),
);
const repository = runtimeEvent(
  "openclaw.runtime.policy.decided",
  {
    policy: Type.Literal("repository_send"),
    decision: Type.Literal("allow"),
    receiptId: reference,
    operationId: Type.Optional(reference),
  },
  {},
  Type.Literal("occ"),
);
const egress = runtimeEvent(
  "openclaw.runtime.policy.decided",
  {
    policy: Type.Literal("egress_send"),
    decision: Type.Literal("allow"),
    senderId: reference,
    senderGeneration: Type.Integer({ minimum: 1 }),
    instanceId: reference,
    useId: reference,
    attemptId: reference,
  },
  {},
  Type.Literal("occ"),
);
const gatewayObservationSchemas = [argumentLink, reasonLinkObservation, ...commonGatewaySchemas];
const gatewaySchemas = [argumentLink, reasonLink, ...commonGatewaySchemas];
const schemas = [...gatewaySchemas, network, repository, egress];

// TypeBox infers unions from tuples. Preserve the union of the individual
// schemas when the variants come from a mapped array.
function schemaUnion<Schema extends TSchema>(variants: Schema[]) {
  return Type.Unsafe<Static<Schema>>(Type.Union(variants));
}

export const RUNTIME_AUDIT_ACTIONS = Object.freeze([
  ...new Set(schemas.map((schema) => schema.action)),
]);
export const RuntimeAuditObservationSchema = schemaUnion(
  gatewayObservationSchemas.map((schema) => schema.observation),
);
export type RuntimeAuditObservation =
  Static<typeof RuntimeAuditObservationSchema> | Static<typeof network.observation>;
export type RuntimeAuditSource = Static<typeof source> | "openshell";

export function runtimeAuditPageEntry<Common extends TProperties>(common: Common) {
  return schemaUnion(schemas.map((schema) => schema.pageEntry(common)));
}

export function projectRuntimeAgentAuditDetails(action: unknown, details: unknown) {
  if (details === null || typeof details !== "object" || Array.isArray(details)) {
    return undefined;
  }
  for (const schema of schemas) {
    if (schema.action !== action) {
      continue;
    }
    const fields = schema.projection.properties.details.properties;
    const projection = {
      event: "runtime_activity",
      action,
      details: Object.fromEntries(
        Object.entries(details).filter(([key]) => Object.hasOwn(fields, key)),
      ),
    };
    if (Check(schema.projection, projection)) {
      return projection;
    }
  }
  return undefined;
}
