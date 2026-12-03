import { runtimeAuditReference } from "./runtime-reference.ts";
import {
  normalizeRuntimeToolName,
  permittedRuntimeToolText,
  runtimeToolArgumentSummary,
} from "./runtime-tool-content.ts";
import { stableId } from "./util.mjs";

const toolNamePattern = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,255}$/u;
const maxLinks = 4096;
// chat.message.get displays the last 16 reviews. It uses UTF-16 code units
// for field limits and discards any review without a label and valid status.
const displayedReviewCount = 16;
const maxRationaleUnits = 2000;
const publicReviewStatuses = new Set(["approved", "denied", "timed_out", "aborted"]);
// A request for human approval is not a terminal classifier verdict.
const reviewStatuses = new Set([...publicReviewStatuses, "in_progress"]);

function exact(value) {
  return typeof value === "string" && value.length > 0 && runtimeAuditReference(value) === value;
}

// Only committed history can supply an address for a later authorized read.
// Do not keep the command, arguments or classifier text in memory or the queue.
// PostgreSQL eligibleReasonLink hides any classifierReason link unless exactly
// one matching automatic approval.resolved exists and no conflicting link exists.
export function createToolContentLinks(sink) {
  const sent = new Set();
  const revisionId = sink.revisionId ?? "";

  function emitLink(row) {
    if (sent.has(row.eventId)) {
      return;
    }
    if (sent.size >= maxLinks) {
      sent.delete(sent.keys().next().value);
    }
    sent.add(row.eventId);
    sink.emit(row);
  }

  /** @param {any} event */
  function observeTranscript({
    target,
    messageId,
    message,
    runId,
    sessionId: reportedSession,
  }) {
    const sessionId = target?.sessionId;
    const turnId = message?.__openclaw?.runId;
    if (
      !exact(sessionId) ||
      !exact(turnId) ||
      !exact(messageId) ||
      message?.__openclaw?.truncated === true ||
      (reportedSession !== undefined && reportedSession !== sessionId) ||
      (runId !== undefined && runId !== turnId)
    ) {
      return;
    }

    if (message.role === "assistant" && Array.isArray(message.content)) {
      const ids = new Map();
      for (const block of message.content) {
        if (block?.type === "toolCall" && exact(block.id)) {
          ids.set(block.id, ids.has(block.id) ? null : block);
        }
      }
      for (const block of ids.values()) {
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
            block.id,
            toolName,
            "arguments",
          ),
          sessionId,
          turnId,
          toolCallId: block.id,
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
    const reviews = new Map();
    for (const review of message.details.approvalReviews.slice(-displayedReviewCount)) {
      if (
        exact(review?.id) &&
        typeof review.label === "string" &&
        review.label.trim() &&
        reviewStatuses.has(review.status)
      ) {
        reviews.set(review.id, reviews.has(review.id) ? null : review);
      }
    }
    for (const [id, review] of reviews) {
      const reason = permittedRuntimeToolText(review?.rationale);
      const eligible =
        !!review &&
        publicReviewStatuses.has(review.status) &&
        !!reason &&
        reason.length <= maxRationaleUnits &&
        reason === reason.trim();
      const reviewStatus = eligible ? review.status : "conflict";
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
