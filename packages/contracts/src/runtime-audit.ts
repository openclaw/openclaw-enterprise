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
const outcomeValues = ["succeeded", "failed", "cancelled", "unknown"] as const;
const outcome = Type.Enum(outcomeValues);
const outcomeWithBlocked = Type.Enum([...outcomeValues, "blocked"]);
const digest = Type.String({ pattern: "^[a-f0-9]{64}$" });
const toolFields = {
  toolCallId: reference,
  toolName: Type.String({ pattern: "^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,255}$" }),
};
const gatewayToolPolicyValues = [
  "tool_policy",
  "gateway_tool_audit",
  "exec_policy",
  "codex_guardian",
] as const;
const toolPolicy = Type.Enum([...gatewayToolPolicyValues, "managed_mcp_policy"]);

function runtimeEvent<
  const Action extends string,
  Fields extends TProperties,
  Source extends TSchema = typeof source,
>(
  action: Action,
  fields: Fields,
  constraints: Record<string, unknown> = {},
  producer?: Source,
  detailConstraints: Record<string, unknown> = constraints,
) {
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
    { ...closed, ...detailConstraints },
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
    details,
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
      { ...fields, outcome: outcomeWithBlocked },
      constraints,
    ),
  ] as const;
}

const linkedTurnFields = {
  ...turn,
  messageId: reference,
  messageLink: Type.Literal("linked"),
};
const linkedTurns = [
  runtimeEvent("openclaw.runtime.turn.started", linkedTurnFields),
  runtimeEvent("openclaw.runtime.turn.completed", {
    ...linkedTurnFields,
    outcome: outcomeWithBlocked,
  }),
] as const;

export function linkedTurnEntry<Common extends TProperties>(common: Common) {
  return schemaUnion(linkedTurns.map((schema) => schema.pageEntry(common)));
}

const reviewTrigger = Type.Enum([
  "approval-required",
  "allowlist-miss",
  "strict-inline-eval",
  "heredoc",
  "execution-plan-miss",
  "unavailable",
]);

function toolObserverConstraints(options: {
  readonly pinRuntimeSource: boolean;
  readonly constrainPolicy?: boolean;
}) {
  const thenProperties: Record<string, unknown> = {};
  if (options.pinRuntimeSource) {
    thenProperties.runtimeSource = { const: "openclaw" };
  }
  if (options.constrainPolicy) {
    thenProperties.policy = { const: "managed_mcp_policy" };
  }
  return {
    if: {
      type: "object",
      required: ["observedBy"],
      properties: { observedBy: { const: "managed_mcp" } },
    },
    then: {
      type: "object",
      ...(Object.keys(thenProperties).length > 0 ? { properties: thenProperties } : {}),
      not: { type: "object", required: ["messageId"] },
    },
    else: {
      type: "object",
      required: ["sessionId", "turnId"],
      ...(options.constrainPolicy
        ? { properties: { policy: { enum: [...gatewayToolPolicyValues] } } }
        : {}),
    },
  };
}

function toolSchemas() {
  const tool = {
    ...toolFields,
    observedBy: Type.Enum(["gateway_hook", "runtime", "managed_mcp"]),
    sessionId: Type.Optional(reference),
    turnId: Type.Optional(reference),
    messageId: Type.Optional(reference),
  };
  const attempt = { ...tool, attemptId: reference };
  const obsConstraint = toolObserverConstraints({ pinRuntimeSource: false });
  const detailConstraint = toolObserverConstraints({ pinRuntimeSource: true });
  const policyObsConstraint = toolObserverConstraints({
    pinRuntimeSource: false,
    constrainPolicy: true,
  });
  const policyDetailConstraint = toolObserverConstraints({
    pinRuntimeSource: true,
    constrainPolicy: true,
  });
  // Only runtime observers emit automatic reviews; gateway_hook and managed_mcp
  // are restricted to human approvals. Every automatic review names its trigger
  // or records that the reviewer did not expose one.
  const automatic = {
    ...turn,
    ...toolFields,
    observedBy: Type.Literal("runtime"),
    approvalId: reference,
    reviewerType: Type.Literal("auto"),
    reviewTrigger,
  };
  const human = { ...tool, approvalId: reference, reviewerType: Type.Literal("human") };
  return [
    runtimeEvent(
      "openclaw.runtime.tool_call.requested",
      tool,
      obsConstraint,
      undefined,
      detailConstraint,
    ),
    runtimeEvent(
      "openclaw.runtime.policy.decided",
      {
        ...tool,
        policy: toolPolicy,
        decision: Type.Enum(["allow", "deny", "require_approval"]),
      },
      policyObsConstraint,
      undefined,
      policyDetailConstraint,
    ),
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
    runtimeEvent(
      "openclaw.runtime.approval.requested",
      human,
      obsConstraint,
      undefined,
      detailConstraint,
    ),
    runtimeEvent(
      "openclaw.runtime.approval.resolved",
      {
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
      },
      obsConstraint,
      undefined,
      detailConstraint,
    ),
    runtimeEvent(
      "agent.tool_attempt.authorized",
      { ...attempt, observedBy: Type.Literal("managed_mcp"), approvalId: Type.Optional(reference) },
      obsConstraint,
      undefined,
      detailConstraint,
    ),
    runtimeEvent(
      "openclaw.runtime.tool_attempt.admitted",
      {
        ...attempt,
        approvalId: Type.Optional(reference),
      },
      obsConstraint,
      undefined,
      detailConstraint,
    ),
    runtimeEvent(
      "openclaw.runtime.tool_attempt.started",
      attempt,
      obsConstraint,
      undefined,
      detailConstraint,
    ),
    runtimeEvent(
      "openclaw.runtime.tool_attempt.completed",
      {
        ...attempt,
        outcome: outcomeWithBlocked,
      },
      obsConstraint,
      undefined,
      detailConstraint,
    ),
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
  ...toolSchemas(),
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
// New hook observations are v6-only. Keep the v5 runtime action set and validators frozen.
const hookModel = {
  sessionId: reference,
  turnId: reference,
  provider: reference,
  model: reference,
  observationUnit: Type.Literal("turn"),
  provenance: Type.Enum(["llm_input_hook", "llm_output_hook"]),
  coverage: Type.Literal("partial"),
};
const hookMessage = {
  channelId: reference,
  sessionKey: Type.Optional(reference),
  turnId: Type.Optional(reference),
  messageId: Type.Optional(reference),
  provenance: Type.Enum(["message_received_hook", "message_sent_hook"]),
  providerUpdateKind: Type.Optional(reference),
  sendSuccess: Type.Optional(Type.Boolean()),
  coverage: Type.Enum(["complete", "partial"]),
};
const hookSchemas = [
  runtimeEvent("agent.model_input.observed", {
    ...hookModel,
    provenance: Type.Literal("llm_input_hook"),
  }),
  runtimeEvent("agent.model_response.observed", {
    ...hookModel,
    provenance: Type.Literal("llm_output_hook"),
  }),
  runtimeEvent("agent.message.received", {
    ...hookMessage,
    provenance: Type.Literal("message_received_hook"),
  }),
  runtimeEvent("agent.message.received", {
    ...turn,
    messageId: reference,
    provenance: Type.Literal("committed_user_message"),
    coverage: Type.Literal("partial"),
  }),
  runtimeEvent("agent.message.saved", {
    ...turn,
    messageId: reference,
    provenance: Type.Literal("committed_assistant_reply"),
    coverage: Type.Literal("partial"),
  }),
  runtimeEvent("agent.message.sent", {
    ...hookMessage,
    provenance: Type.Literal("message_sent_hook"),
    sendSuccess: Type.Literal(true),
  }),
  runtimeEvent("agent.channel_message.edited", {
    ...hookMessage,
    channelId: Type.Literal("telegram"),
    provenance: Type.Literal("message_received_hook"),
    providerUpdateKind: Type.Enum(["edited_message", "edited_channel_post"]),
  }),
  runtimeEvent("agent.channel_message.failed", {
    ...hookMessage,
    provenance: Type.Literal("message_sent_hook"),
    sendSuccess: Type.Literal(false),
    outcome: Type.Literal("failed"),
  }),
  runtimeEvent("agent.tool_call.result_observed", {
    sessionId: reference,
    turnId: reference,
    ...toolFields,
    messageId: Type.Optional(reference),
    provenance: Type.Literal("after_tool_call_hook"),
    coverage: Type.Literal("partial"),
  }),
];
export const GatewayRuntimeObservationSchema = schemaUnion([
  ...gatewayObservationSchemas.map((schema) => schema.observation),
  ...hookSchemas.map((schema) => schema.observation),
]);
export type GatewayRuntimeObservation = Static<typeof GatewayRuntimeObservationSchema>;
export type RuntimeAuditObservation =
  Static<typeof RuntimeAuditObservationSchema> | Static<typeof network.observation>;
export type RuntimeAuditSource = Static<typeof source> | "openshell";

type RuntimeSchema = (typeof schemas)[number];

type PageEntryUnion<
  Common extends TProperties,
  Schema extends { readonly projection: TSchema },
> = Schema extends { readonly projection: infer Projection extends TSchema }
  ? Static<ReturnType<typeof Type.Object<Common>>> & Static<Projection>
  : never;

function uniqueSchemas<Schema extends TSchema>(variants: readonly Schema[]): Schema[] {
  const seen = new Set<string>();
  const unique: Schema[] = [];
  for (const variant of variants) {
    const key = JSON.stringify(variant);
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(variant);
    }
  }
  return unique;
}

function hoistedPageEntry<
  Common extends TProperties,
  Schema extends {
    readonly action: string;
    readonly details: TSchema;
    readonly projection: TSchema;
  },
>(common: Common, variants: readonly Schema[]) {
  return Type.Unsafe<PageEntryUnion<Common, Schema>>(
    Type.Object(
      {
        ...common,
        event: Type.Literal("runtime_activity"),
        action: Type.Enum([...new Set(variants.map((schema) => schema.action))]),
        details: Type.Union(uniqueSchemas(variants.map((schema) => schema.details))),
      },
      { additionalProperties: false },
    ),
  );
}

const schemasByAction = new Map<string, RuntimeSchema[]>();
for (const schema of schemas) {
  const group = schemasByAction.get(schema.action);
  if (group === undefined) {
    schemasByAction.set(schema.action, [schema]);
  } else {
    group.push(schema);
  }
}

export function runtimeAuditPageEntry<Common extends TProperties>(common: Common) {
  return hoistedPageEntry(common, schemas);
}

export function linkedMessagePageEntry<Common extends TProperties>(common: Common) {
  return hoistedPageEntry(common, [...linkedTurns, argumentLink, reasonLink] as const);
}

export function projectRuntimeAgentAuditDetails(action: unknown, details: unknown) {
  if (
    typeof action !== "string" ||
    details === null ||
    typeof details !== "object" ||
    Array.isArray(details)
  ) {
    return undefined;
  }
  const candidates = schemasByAction.get(action);
  if (candidates === undefined) {
    return undefined;
  }
  const entries = Object.entries(details);
  for (const schema of candidates) {
    const fields = schema.details.properties;
    const projectedDetails: Record<string, unknown> = {};
    for (const [key, value] of entries) {
      if (Object.hasOwn(fields, key)) {
        projectedDetails[key] = value;
      }
    }
    const projection = {
      event: "runtime_activity",
      action,
      details: projectedDetails,
    };
    if (Check(schema.projection, projection)) {
      return projection;
    }
  }
  return undefined;
}
