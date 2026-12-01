import { createHash, randomUUID } from "node:crypto";

import { runtimeAuditReference } from "./runtime-reference.ts";
import { permittedRuntimeToolText, runtimeToolArgumentSummary } from "./runtime-tool-content.ts";

const toolNamePattern = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,255}$/u;
const maxLinks = 4096;
const maxUnconfirmedNames = 8;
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

  function reviewScope({ sessionId, turnId, toolCallId }) {
    return [sessionId, turnId, toolCallId].map(runtimeAuditReference);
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

  function addCandidate(claim, candidate) {
    const first = claim.first;
    if (
      candidate.ambiguous ||
      (first && (first.messageId !== candidate.messageId || first.status !== candidate.status))
    ) {
      claim.ambiguous = true;
    }
    claim.first ??= candidate;
  }

  // The sink hashes the review key before persistence. Until the runtime
  // supplies a verified tool name, keep transcript addresses separate by
  // name hash. An orphan cannot supply the identity for an approval.
  function observeReview(identity, reportedId, approval, candidate, bindPending = false) {
    const { sessionId, turnId, toolCallId, toolName } = identity;
    // Only the pending index returns a projected ID. Project incoming IDs
    // exactly once. An input that looks like a digest must get its own hash.
    const approvalId = bindPending ? reportedId : runtimeAuditReference(reportedId);
    const scope = reviewScope(identity);
    const key = JSON.stringify([...scope, approvalId]);
    const canLink = scope.every(exact) && exact(approvalId);
    const messageId =
      exact(identity.messageId) && exact(sessionId) ? identity.messageId : undefined;
    sink.updateReview(
      key,
      (state) => {
        if (state.toolName && toolName && state.toolName !== toolName) {
          return false;
        }
        if (candidate && !state.toolName) {
          if (state.ambiguous) {
            return false;
          }
          const hash = createHash("sha256").update(toolName).digest("hex");
          const names = (state.pending ??= {});
          if (!names[hash] && Object.keys(names).length >= maxUnconfirmedNames) {
            // A dropped address could be the only evidence that a later
            // address conflicts. Never issue a link after this overflow.
            state.ambiguous = true;
            delete state.pending;
            return;
          }
          addCandidate((names[hash] ??= {}), candidate);
          return;
        }
        if (approval || bindPending) {
          if (bindPending && (!state.verdicts?.length || state.toolName)) {
            return false;
          }
          if (!state.toolName && toolName) {
            state.toolName = toolName;
            const hash = createHash("sha256").update(toolName).digest("hex");
            const claim = state.pending?.[hash];
            if (claim) {
              state.first = claim.first;
              state.ambiguous ||= claim.ambiguous;
            }
            delete state.pending;
            if (messageId) {
              for (const verdict of state.verdicts ?? []) {
                verdict.messageId = messageId;
              }
            }
          }
          const verdicts = (state.verdicts ??= []);
          if (approval && !verdicts.some(({ decision }) => decision === approval.decision)) {
            verdicts.push({
              decision: approval.decision,
              reviewTrigger: approval.reviewTrigger,
              ...(messageId ? { messageId } : {}),
              eventId: randomUUID(),
              occurredAt: approval.occurredAt ?? new Date().toISOString(),
            });
          }
          if (verdicts.length > 1) {
            state.ambiguous = true;
          }
          // A verified decision is durable even before its tool name is
          // known. The sink indexes that decision for a later tool start.
          if (!state.toolName) {
            return;
          }
        }
        if (candidate) {
          addCandidate(state, candidate);
        }
        const first = state.first;
        // Revoke an already issued link even if a second message contains
        // only redacted text or a status different from the verified verdict.
        const conflict = state.ambiguous && state.delivery && state.delivery.status !== "conflict";
        const ready =
          canLink &&
          !state.ambiguous &&
          !state.delivery &&
          first?.eligible &&
          verdictStatus.get(state.verdicts[0].decision) === first.status;
        if (conflict || ready) {
          state.delivery = {
            status: conflict ? "conflict" : first.status,
            eventId: randomUUID(),
            occurredAt: new Date().toISOString(),
          };
        }
      },
      ({ toolName: verifiedName, verdicts = [], first, delivery }) => {
        if (!verifiedName) {
          return [];
        }
        const header = {
          sessionId,
          turnId,
          toolCallId,
          toolName: verifiedName,
          observedBy: "runtime",
          approvalId,
        };
        const events = verdicts.map((verdict) => ({
          action: "openclaw.runtime.approval.resolved",
          ...header,
          reviewerType: "auto",
          ...verdict,
        }));
        if (delivery && canLink) {
          events.push({
            action: "openclaw.runtime.tool_content.linked",
            ...header,
            transcriptMessageId: first.messageId,
            contentKind: "classifierReason",
            reviewStatus: delivery.status,
            eventId: delivery.eventId,
            occurredAt: delivery.occurredAt,
          });
        }
        return events;
      },
      approval && !toolName ? { callKey: JSON.stringify(scope), approvalId } : undefined,
    );
  }

  function acceptReview(identity, approval) {
    observeReview(identity, approval.approvalId, approval);
  }

  function bindPendingReviews(identity) {
    const callKey = JSON.stringify(reviewScope(identity));
    for (const approvalId of sink.pendingReviewIds(callKey)) {
      observeReview(identity, approvalId, undefined, undefined, true);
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

  return { observeTranscript, acceptReview, bindPendingReviews };
}
