import { createHash, randomUUID } from "node:crypto";

import { runtimeAuditReference } from "./runtime-reference.ts";
import { permittedRuntimeToolText, runtimeToolArgumentSummary } from "./runtime-tool-content.ts";

import type {
  ReviewCandidate,
  ReviewClaim,
  ReviewStatus,
  RuntimeToolRow,
  ToolIdentity,
  ToolReviewSink,
} from "./tool-audit-types.ts";

type ResolvedApproval = {
  approvalId: string;
  decision: string;
  reviewTrigger: string | undefined;
  occurredAt: string | undefined;
};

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
const maxUnconfirmedNames = 8;
// chat.message.get displays the last 16 reviews. It uses UTF-16 code units
// for field limits and discards any review without a label and valid status.
const displayedReviewCount = 16;
const maxRationaleUnits = 2000;
const verdictStatus = new Map<string, ReviewStatus>([
  ["allow-once", "approved"],
  ["deny", "denied"],
  ["expired", "timed_out"],
  ["cancelled", "aborted"],
]);
// A request for human approval is not a terminal classifier verdict.
const reviewStatuses = new Set<unknown>([...verdictStatus.values(), "in_progress"]);

function exact(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && runtimeAuditReference(value) === value;
}

// Only committed history can supply an address for a later authorized read.
// Do not keep the command, arguments or classifier text in memory or the queue.
export function createToolContentLinks(
  sink: ToolReviewSink,
  normalizeToolName: (name: string) => string,
) {
  const sent = new Set<string>();

  function reviewScope({ sessionId, turnId, toolCallId }: ToolIdentity) {
    return [sessionId, turnId, toolCallId].map(runtimeAuditReference);
  }

  function emitLink(row: RuntimeToolRow) {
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
      const oldest = sent.keys().next();
      if (!oldest.done) {
        sent.delete(oldest.value);
      }
    }
    sent.add(key);
    sink.emit(row);
  }

  function addCandidate(claim: ReviewClaim, candidate: ReviewCandidate) {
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
  function observeReview(
    identity: ToolIdentity,
    reportedId: string,
    approval?: ResolvedApproval,
    candidate?: ReviewCandidate,
    bindPending = false,
  ) {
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
          if (toolName === undefined) {
            throw new Error("A transcript candidate requires a tool name.");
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
        let deliveryStatus: ReviewStatus | "conflict" | undefined;
        if (conflict) {
          deliveryStatus = "conflict";
        } else if (canLink && !state.ambiguous && !state.delivery && first?.eligible) {
          const verdict = state.verdicts?.[0];
          if (!verdict) {
            throw new Error("A review link requires a recorded verdict.");
          }
          if (verdictStatus.get(verdict.decision) !== first.status) {
            return;
          }
          deliveryStatus = first.status;
        } else {
          return;
        }
        state.delivery = {
          status: deliveryStatus,
          eventId: randomUUID(),
          occurredAt: new Date().toISOString(),
        };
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
        const events = verdicts.map<RuntimeToolRow>((verdict) => ({
          action: "openclaw.runtime.approval.resolved",
          ...header,
          reviewerType: "auto",
          ...verdict,
        }));
        if (delivery && canLink) {
          if (!first) {
            throw new Error("A review link requires a transcript candidate.");
          }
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

  function acceptReview(identity: ToolIdentity, approval: ResolvedApproval) {
    observeReview(identity, approval.approvalId, approval);
  }

  function bindPendingReviews(identity: ToolIdentity) {
    const callKey = JSON.stringify(reviewScope(identity));
    for (const approvalId of sink.pendingReviewIds(callKey)) {
      observeReview(identity, approvalId, undefined, undefined, true);
    }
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

    const identity = { sessionId, turnId };
    function link(
      kind: "arguments" | "classifierReason",
      id: unknown,
      name: unknown,
      approvalId?: string,
      candidate?: ReviewCandidate,
    ) {
      if (!exact(id) || !exact(name) || !toolNamePattern.test(name)) {
        return;
      }
      const toolName = normalizeToolName(name);
      const call = { ...identity, toolCallId: id, toolName };
      if (kind === "classifierReason") {
        if (exact(approvalId)) {
          observeReview(call, approvalId, undefined, candidate);
        }
        return;
      }
      emitLink({
        action: "openclaw.runtime.tool_content.linked",
        ...call,
        observedBy: "runtime",
        transcriptMessageId: messageId,
        contentKind: kind,
      });
    }

    if (message.role === "assistant" && Array.isArray(message.content)) {
      const ids = new Map<string, TranscriptBlock | null>();
      for (const block of message.content) {
        if (block?.type === "toolCall" && exact(block.id)) {
          ids.set(block.id, ids.has(block.id) ? null : block);
        }
      }
      for (const block of ids.values()) {
        if (
          block &&
          typeof block.name === "string" &&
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
    const reviews = new Map<string, { status: ReviewStatus; rationale: unknown } | null>();
    function isReviewStatus(status: unknown): status is ReviewStatus {
      return reviewStatuses.has(status);
    }
    for (const review of message.details.approvalReviews.slice(-displayedReviewCount)) {
      if (
        exact(review?.id) &&
        review.id.length <= 256 &&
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
