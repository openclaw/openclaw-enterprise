import { randomUUID } from "node:crypto";

import { runtimeAuditReference } from "./runtime-reference.ts";
import { permittedRuntimeToolText, runtimeToolArgumentSummary } from "./runtime-tool-content.ts";

const toolNamePattern = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,255}$/u;
const maxLinks = 4096;
// chat.message.get displays the last 16 reviews. It uses UTF-16 code units
// for field limits and discards any review without a label and valid status.
const displayedReviewCount = 16;
const maxRationaleUnits = 2000;
const verdictStatus = new Map([
  ["allow-once", "approved"],
  ["deny", "denied"],
  ["expired", "timed_out"],
  ["cancelled", "aborted"],
]);
// A request for human approval is not a terminal classifier verdict.
const reviewStatuses = new Set([...verdictStatus.values(), "in_progress"]);

function exact(value) {
  return typeof value === "string" && value.length > 0 && runtimeAuditReference(value) === value;
}

// Only committed history can supply an address for a later authorized read.
// Do not keep the command, arguments or classifier text in memory or the queue.
export function createToolContentLinks(sink, normalizeToolName) {
  const sent = new Set();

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

  // Store only the hash of the review key and the first candidate address.
  // A candidate can arrive before a trusted decision, even across restarts.
  // Neither raw text nor the ID of an unconfirmed review enters the queue.
  function observeReview(identity, approvalId, decision, candidate) {
    const { sessionId, turnId, toolCallId, toolName } = identity;
    const key = reviewKey(identity, approvalId);
    sink.updateReview?.(
      key,
      (state) => {
        if (decision) {
          if (state.decision && state.decision !== decision) {
            state.ambiguous = true;
          }
          state.decision ??= decision;
        }
        if (candidate) {
          const first = state.first;
          if (
            candidate.ambiguous ||
            (first &&
              (first.messageId !== candidate.messageId || first.status !== candidate.status))
          ) {
            state.ambiguous = true;
          }
          state.first ??= candidate;
        }
        const first = state.first;
        // Revoke an already issued link even if a second message contains
        // only redacted text or a status different from the verified verdict.
        const conflict = state.ambiguous && state.delivery && state.delivery.status !== "conflict";
        const ready =
          !state.ambiguous &&
          !state.delivery &&
          first?.eligible &&
          verdictStatus.get(state.decision) === first.status;
        if (conflict || ready) {
          state.delivery = {
            status: conflict ? "conflict" : first.status,
            eventId: randomUUID(),
            occurredAt: new Date().toISOString(),
          };
        }
      },
      ({ first, delivery }) => ({
        action: "openclaw.runtime.tool_content.linked",
        sessionId,
        turnId,
        toolCallId,
        toolName,
        observedBy: "runtime",
        transcriptMessageId: first.messageId,
        contentKind: "classifierReason",
        approvalId,
        reviewStatus: delivery.status,
        eventId: delivery.eventId,
        occurredAt: delivery.occurredAt,
      }),
    );
  }

  function acceptReview(identity, approvalId, decision) {
    observeReview(identity, approvalId, decision);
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

    function link(kind, id, name, approvalId, candidate) {
      if (
        !exact(id) ||
        !exact(name) ||
        !toolNamePattern.test(name) ||
        (kind === "classifierReason" && !exact(approvalId))
      ) {
        return;
      }
      const toolName = normalizeToolName(name);
      const identity = { sessionId, turnId, toolCallId: id, toolName };
      if (kind === "classifierReason") {
        observeReview(identity, approvalId, undefined, candidate);
        return;
      }
      emitLink({
        action: "openclaw.runtime.tool_content.linked",
        ...identity,
        observedBy: "runtime",
        transcriptMessageId: messageId,
        contentKind: kind,
      });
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
    for (const [id, review] of reviews) {
      const reason = permittedRuntimeToolText(review?.rationale);
      // Even an unreadable second candidate can invalidate a previously
      // published reason. An ambiguous or unsafe candidate cannot be opened.
      link("classifierReason", message.toolCallId, message.toolName, id, {
        messageId,
        status: review?.status,
        eligible: !!reason && reason.length <= maxRationaleUnits && reason === reason.trim(),
        ambiguous: !review,
      });
    }
  }

  return { observeTranscript, acceptReview };
}
