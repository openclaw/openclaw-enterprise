export type ToolScope = {
  sessionId?: string | undefined;
  runId?: string | undefined;
  toolCallId?: string | undefined;
};

export type ToolIdentity = {
  sessionId: string;
  turnId: string;
  toolCallId: string;
  messageId?: string;
  toolName: string;
};

export type ToolApprovalInput = ToolScope & {
  approvalId?: unknown;
  toolName?: string | undefined;
  reviewerType?: string;
  decision?: string | undefined;
  occurredAt?: string | undefined;
  policy?: string | undefined;
  reviewTrigger?: string | undefined;
  reviewerId?: unknown;
};

export type ToolAuditAction =
  | "tool_call.requested"
  | "tool_attempt.admitted"
  | "tool_attempt.authorized"
  | "tool_attempt.started"
  | "tool_attempt.completed"
  | "policy.decided"
  | "approval.requested"
  | "approval.resolved"
  | "tool_content.linked";

export type RuntimeToolRow = Record<string, unknown> & {
  action:
    | `openclaw.runtime.${Exclude<ToolAuditAction, "tool_attempt.authorized">}`
    | "agent.tool_attempt.authorized";
};

export type ToolAuditSink = {
  source: string;
  revisionId?: string;
  emit(row: RuntimeToolRow): void;
  requireRecord(row: RuntimeToolRow, signal?: AbortSignal): Promise<void>;
};

export type ToolContentSink = Pick<ToolAuditSink, "source" | "revisionId" | "emit">;
