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
  toolName?: string;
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
  | "tool_attempt.started"
  | "tool_attempt.completed"
  | "policy.decided"
  | "approval.requested"
  | "approval.resolved"
  | "tool_content.linked";

export type RuntimeToolRow = Record<string, unknown> & {
  action: `openclaw.runtime.${ToolAuditAction}`;
};

export type ToolAuditSink = {
  source: string;
  emit(row: RuntimeToolRow): void;
  requireRecord(row: RuntimeToolRow, signal?: AbortSignal): Promise<void>;
  recordNativeAttempt(
    key: string,
    toolName: string,
    phase: "pending" | "admitted" | "refused" | "started" | "completed",
  ): boolean;
};

export type ReviewStatus = "approved" | "denied" | "timed_out" | "aborted" | "in_progress";

export type ReviewCandidate = {
  messageId: string;
  status: ReviewStatus | undefined;
  eligible: boolean;
  ambiguous: boolean;
};

export type ReviewClaim = {
  first?: ReviewCandidate | undefined;
  ambiguous?: boolean | undefined;
};

type ReviewVerdict = {
  decision: string;
  reviewTrigger: string | undefined;
  messageId?: string;
  eventId: string;
  occurredAt: string;
};

type ReviewState = ReviewClaim & {
  toolName?: string;
  pending?: Record<string, ReviewClaim>;
  verdicts?: ReviewVerdict[];
  delivery?: {
    status: ReviewStatus | "conflict" | undefined;
    eventId: string;
    occurredAt: string;
  };
};

export type ToolReviewSink = Pick<ToolAuditSink, "emit"> & {
  pendingReviewIds(callKey: string): Iterable<string>;
  updateReview(
    key: string,
    fold: (state: ReviewState) => false | void,
    eventsFor: (state: ReviewState) => RuntimeToolRow[],
    trusted?: { callKey: string; approvalId: string },
  ): void;
};
