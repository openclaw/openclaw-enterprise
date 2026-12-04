import { Type, type Static } from "typebox";

/** One switch covers every content kind the selected runtime can actually observe. */
export const AUDIT_CONTENT_KINDS = [
  "message_input",
  "message_output",
  "http_message_list",
  "model_request",
  "model_response",
  "model_error",
  "tool_arguments",
  "tool_result",
  "review_explanation",
  "channel_message_edit",
  "attachment_details",
] as const;
export type AuditContentKind = (typeof AUDIT_CONTENT_KINDS)[number];

const base = {
  kind: Type.Enum(AUDIT_CONTENT_KINDS),
  capturePolicyVersion: Type.String({ minLength: 1, maxLength: 100 }),
};
const ref = Type.String({
  pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$",
});
const closed = { additionalProperties: false };
export const AuditContentDescriptorSchema = Type.Union([
  Type.Object({ ...base, status: Type.Enum(["captured", "truncated"]), ref }, closed),
  Type.Object({ ...base, status: Type.Literal("redacted"), ref: Type.Optional(ref) }, closed),
  Type.Object({ ...base, status: Type.Enum(["disabled", "expired", "unavailable"]) }, closed),
]);
export type AuditContentDescriptor = Static<typeof AuditContentDescriptorSchema>;

// Absolute span of four-digit ISO years. Policy saves also check the expiry from
// the current instant, which is necessarily a tighter bound.
export const MAX_AUDIT_CONTENT_RETENTION_DAYS = 3652424;
const bounds = {
  contentRetentionDays: Type.Integer({ minimum: 1, maximum: MAX_AUDIT_CONTENT_RETENTION_DAYS }),
  maxItemBytes: Type.Integer({ minimum: 1, maximum: 8388608 }),
  capacityBytes: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
};
export const InstallationAuditCapturePolicySchema = Type.Union([
  Type.Object(
    {
      enabled: Type.Literal(false),
      allowNamespaceOverride: Type.Boolean(),
      allowAuditDeletion: Type.Boolean(),
    },
    closed,
  ),
  Type.Object(
    {
      enabled: Type.Literal(true),
      allowNamespaceOverride: Type.Boolean(),
      allowAuditDeletion: Type.Boolean(),
      ...bounds,
    },
    closed,
  ),
]);
export type InstallationAuditCapturePolicy = Static<typeof InstallationAuditCapturePolicySchema>;
export const NamespaceAuditCapturePolicySchema = Type.Object({ enabled: Type.Boolean() }, closed);
export type NamespaceAuditCapturePolicy = Static<typeof NamespaceAuditCapturePolicySchema>;

export const AGENT_AUDIT_ACTIONS = [
  "agent.session.started",
  "agent.session.ended",
  "agent.turn.started",
  "agent.turn.completed",
  "agent.message.received",
  "agent.message.sent",
  "agent.message.saved",
  "agent.model_call.started",
  "agent.model_call.completed",
  "agent.model_attempt.started",
  "agent.model_attempt.completed",
  "agent.model_attempt.observed",
  "agent.model_input.observed",
  "agent.model_response.observed",
  "agent.model_error.observed",
  "agent.tool_call.requested",
  "agent.tool_call.result_observed",
  "agent.tool_attempt.authorized",
  "agent.tool_attempt.started",
  "agent.tool_attempt.completed",
  "agent.policy.decided",
  "agent.approval.requested",
  "agent.approval.resolved",
  "agent.tool_content.linked",
  "agent.channel_message.acknowledged",
  "agent.channel_message.edited",
  "agent.channel_message.deleted",
  "agent.channel_message.failed",
  "agent.deletion.completed",
] as const;
export type AgentAuditAction = (typeof AGENT_AUDIT_ACTIONS)[number];

/** A turn observation must never be interpreted as a physical model request or retry. */
export type ModelObservationUnit = "logical_call" | "physical_request" | "turn";
