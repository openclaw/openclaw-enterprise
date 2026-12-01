import { runtimeAuditReference } from "./runtime-reference.ts";
import { permittedRuntimeToolText, runtimeToolArgumentSummary } from "./runtime-tool-content.ts";

const toolNamePattern = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,255}$/u;
const maxLinks = 4096;
// chat.message.get displays the last 16 reviews. It uses UTF-16 code units
// for field limits and discards any review without a label and valid status.
const displayedReviewCount = 16;
const maxRationaleUnits = 2000;
const reviewStatuses = new Set(["in_progress", "approved", "denied", "timed_out", "aborted"]);

function exact(value) {
  return typeof value === "string" && value.length > 0 && runtimeAuditReference(value) === value;
}

// Only committed history can supply an address for a later authorized read.
// Do not keep the command, arguments or classifier text in memory or the queue.
export function createToolContentLinks(sink, normalizeToolName) {
  const sent = new Set();
  const accepted = new Set();
  const pending = new Map();

  function reviewKey({ sessionId, turnId, toolCallId, toolName }, approvalId) {
    return JSON.stringify([sessionId, turnId, toolCallId, toolName, approvalId]);
  }

  function emitLink(row) {
    const key = JSON.stringify([
      row.sessionId,
      row.turnId,
      row.transcriptMessageId,
      row.toolCallId,
      row.toolName,
      row.contentKind,
      row.approvalId,
    ]);
    if (sent.has(key)) {
      return;
    }
    if (sent.size >= maxLinks) {
      sent.delete(sent.keys().next().value);
    }
    sent.add(key);
    sink.emit(row);
  }

  // A transcript can arrive before its trusted decision. Retain only the
  // address of the proposed link. An unobserved child review never releases it.
  function acceptReview(identity, approvalId) {
    const key = reviewKey(identity, approvalId);
    if (accepted.size >= maxLinks) {
      accepted.delete(accepted.keys().next().value);
    }
    accepted.add(key);
    const row = pending.get(key);
    pending.delete(key);
    if (row) {
      emitLink(row);
    }
  }

  function observeTranscript({ target, messageId, message, runId, sessionId: reportedSession }) {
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

    function link(kind, id, name, approvalId) {
      if (
        !exact(id) ||
        !exact(name) ||
        !toolNamePattern.test(name) ||
        (kind === "classifierReason" && !exact(approvalId))
      ) {
        return;
      }
      const toolName = normalizeToolName(name);
      const row = {
        action: "openclaw.runtime.tool_content.linked",
        sessionId,
        turnId,
        toolCallId: id,
        toolName,
        observedBy: "runtime",
        transcriptMessageId: messageId,
        contentKind: kind,
        ...(approvalId ? { approvalId } : {}),
      };
      if (kind === "classifierReason") {
        const key = reviewKey(row, approvalId);
        if (!accepted.has(key)) {
          if (pending.has(key)) {
            // A second transcript with the same review ID is ambiguous.
            if (pending.get(key)?.transcriptMessageId !== messageId) {
              pending.set(key, null);
            }
            return;
          }
          if (pending.size >= maxLinks) {
            pending.delete(pending.keys().next().value);
          }
          pending.set(key, row);
          return;
        }
      }
      emitLink(row);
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
          block &&
          block.arguments &&
          typeof block.arguments === "object" &&
          !Array.isArray(block.arguments) &&
          runtimeToolArgumentSummary(normalizeToolName(block.name), block.arguments)
        ) {
          link("arguments", block.id, block.name);
        }
      }
      return;
    }

    if (message.role !== "toolResult" || !Array.isArray(message.details?.approvalReviews)) {
      return;
    }
    const reviews = new Map();
    for (const review of message.details.approvalReviews.slice(-displayedReviewCount)) {
      if (
        exact(review?.id) &&
        review.id.length <= 256 &&
        typeof review.label === "string" &&
        review.label.trim() &&
        reviewStatuses.has(review.status)
      ) {
        reviews.set(review.id, reviews.has(review.id) ? null : review);
      }
    }
    for (const review of reviews.values()) {
      const reason = permittedRuntimeToolText(review?.rationale);
      if (reason && reason.length <= maxRationaleUnits && reason === reason.trim()) {
        link("classifierReason", message.toolCallId, message.toolName, review.id);
      }
    }
  }

  return { observeTranscript, acceptReview };
}
