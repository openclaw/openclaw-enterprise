import { runtimeAuditReference } from "./runtime-reference.ts";
import {
  normalizeRuntimeToolName,
  permittedRuntimeToolText,
  runtimeToolArgumentSummary,
} from "./runtime-tool-content.ts";
import type { RuntimeToolRow, ToolContentSink } from "./tool-audit-types.ts";
import { stableId } from "./util.mjs";

type PublicReviewStatus = "approved" | "denied" | "timed_out" | "aborted";
type ReviewStatus = PublicReviewStatus | "in_progress";

type TranscriptBlock = {
  type?: string;
  id?: unknown;
  name?: unknown;
  arguments?: Record<string, unknown>;
};

type TranscriptReview = {
  id?: unknown;
  label?: unknown;
  status?: unknown;
  rationale?: unknown;
};

type TranscriptCommit = {
  target?: { sessionId?: string };
  messageId?: string;
  runId?: string;
  sessionId?: string;
  message?: {
    __openclaw?: { runId?: string; truncated?: boolean };
    role?: string;
    content?: string | (TranscriptBlock | null)[];
    details?: { approvalReviews?: (TranscriptReview | null)[] };
    toolCallId?: unknown;
    toolName?: unknown;
  };
};

const toolNamePattern = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,255}$/u;
const maxLinks = 4096;
// chat.message.get displays the last 16 reviews. It uses UTF-16 code units
// for field limits and discards any review without a label and valid status.
const displayedReviewCount = 16;
const maxRationaleUnits = 2000;
const publicReviewStatuses = new Set<unknown>(["approved", "denied", "timed_out", "aborted"]);
// A request for human approval is not a terminal classifier verdict.
const reviewStatuses = new Set<unknown>([...publicReviewStatuses, "in_progress"]);

function exact(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && runtimeAuditReference(value) === value;
}

function isPublicReviewStatus(status: unknown): status is PublicReviewStatus {
  return publicReviewStatuses.has(status);
}

function isReviewStatus(status: unknown): status is ReviewStatus {
  return reviewStatuses.has(status);
}

// Only committed history can supply an address for a later authorized read.
// Do not keep the command, arguments or classifier text in memory or the queue.
// PostgreSQL eligibleReasonLink hides any classifierReason link unless exactly
// one matching automatic approval.resolved exists and no conflicting link exists.
export function createToolContentLinks(sink: ToolContentSink) {
  const sent = new Set<string>();
  const revisionId = sink.revisionId ?? "";

  function emitLink(row: RuntimeToolRow & { eventId: string }) {
    if (sent.has(row.eventId)) {
      return;
    }
    if (sent.size >= maxLinks) {
      const oldest = sent.keys().next();
      if (!oldest.done) {
        sent.delete(oldest.value);
      }
    }
    sent.add(row.eventId);
    sink.emit(row);
  }

  function observeTranscript({
    target,
    messageId,
    message,
    runId,
    sessionId: reportedSession,
  }: TranscriptCommit) {
    const sessionId = target?.sessionId;
    const turnId = message?.__openclaw?.runId;
    if (
      !exact(sessionId) ||
      !exact(turnId) ||
      !exact(messageId) ||
      !message ||
      message.__openclaw?.truncated === true ||
      (reportedSession !== undefined && reportedSession !== sessionId) ||
      (runId !== undefined && runId !== turnId)
    ) {
      return;
    }

    if (message.role === "assistant" && Array.isArray(message.content)) {
      const ids = new Map<string, TranscriptBlock | null>();
      for (const block of message.content) {
        if (block?.type === "toolCall" && exact(block.id)) {
          ids.set(block.id, ids.has(block.id) ? null : block);
        }
      }
      for (const [blockId, block] of ids) {
        if (
          !block ||
          !exact(block.name) ||
          !toolNamePattern.test(block.name) ||
          !block.arguments ||
          typeof block.arguments !== "object" ||
          Array.isArray(block.arguments)
        ) {
          continue;
        }
        const toolName = normalizeRuntimeToolName(sink.source, block.name);
        if (!runtimeToolArgumentSummary(toolName, block.arguments)) {
          continue;
        }
        emitLink({
          action: "openclaw.runtime.tool_content.linked",
          eventId: stableId(
            "tool_content.linked",
            revisionId,
            sessionId,
            turnId,
            messageId,
            blockId,
            toolName,
            "arguments",
          ),
          sessionId,
          turnId,
          toolCallId: blockId,
          toolName,
          observedBy: "runtime",
          transcriptMessageId: messageId,
          contentKind: "arguments",
        });
      }
      return;
    }

    if (
      message.role !== "toolResult" ||
      !Array.isArray(message.details?.approvalReviews) ||
      !exact(message.toolCallId) ||
      !exact(message.toolName) ||
      !toolNamePattern.test(message.toolName)
    ) {
      return;
    }
    const toolName = normalizeRuntimeToolName(sink.source, message.toolName);
    const reviews = new Map<string, { status: ReviewStatus; rationale: unknown } | null>();
    for (const review of message.details.approvalReviews.slice(-displayedReviewCount)) {
      if (
        exact(review?.id) &&
        typeof review.label === "string" &&
        review.label.trim() &&
        isReviewStatus(review.status)
      ) {
        reviews.set(
          review.id,
          reviews.has(review.id) ? null : { status: review.status, rationale: review.rationale },
        );
      }
    }
    for (const [id, review] of reviews) {
      const reason = permittedRuntimeToolText(review?.rationale);
      const reviewStatus: PublicReviewStatus | "conflict" =
        review &&
        isPublicReviewStatus(review.status) &&
        !!reason &&
        reason.length <= maxRationaleUnits &&
        reason === reason.trim()
          ? review.status
          : "conflict";
      // Even an unreadable or duplicate candidate emits a conflict marker so
      // PostgreSQL invalidates any earlier link for the same review.
      emitLink({
        action: "openclaw.runtime.tool_content.linked",
        eventId: stableId(
          "tool_content.linked",
          revisionId,
          sessionId,
          turnId,
          message.toolCallId,
          toolName,
          id,
          messageId,
          reviewStatus,
        ),
        sessionId,
        turnId,
        toolCallId: message.toolCallId,
        toolName,
        observedBy: "runtime",
        transcriptMessageId: messageId,
        contentKind: "classifierReason",
        approvalId: id,
        reviewStatus,
      });
    }
  }

  return { observeTranscript };
}
