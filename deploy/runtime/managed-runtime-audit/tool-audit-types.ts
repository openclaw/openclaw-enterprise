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
    | "agent.tool_attempt.authorized"
    | "agent.tool_call.result_observed";
};

export type ToolAuditSink = {
  source: string;
  revisionId?: string;
  emit(row: RuntimeToolRow): void;
  requireRecord(row: RuntimeToolRow, signal?: AbortSignal): Promise<void>;
  capture?(row: RuntimeToolRow, items: readonly RuntimeCaptureItem[]): void;
  emitWithContent?(row: RuntimeToolRow, items: readonly RuntimeCaptureItem[]): void;
  prepareCapture?(items: readonly RuntimeCaptureItem[]): PreparedRuntimeCapture | undefined;
  submitCapture?(row: RuntimeToolRow, prepared: PreparedRuntimeCapture): void;
  discardCapture?(prepared: PreparedRuntimeCapture): void;
  deferCapture?(work: () => void): boolean;
};

export type RuntimeCaptureItem = {
  kind: "tool_arguments" | "tool_result";
  value?: unknown;
  available?: boolean;
};
export type PreparedRuntimeCapture = { id: string };

export type ToolContentSink = Pick<ToolAuditSink, "source" | "revisionId" | "emit">;
