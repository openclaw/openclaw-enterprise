import { createHash } from "node:crypto";
import { channel } from "node:diagnostics_channel";

import { runtimeAuditReference } from "./runtime-reference.ts";
import { isoTimestamp } from "./util.mjs";

const workerCommit = /^worker-commit-[A-Za-z0-9_-]{43}$/;
const httpError = /^[45][0-9]{2}$/;

function stableId(action, sessionId, turnId, messageId) {
  const digest = createHash("sha256")
    .update(JSON.stringify([action, sessionId, turnId, messageId]))
    .digest("hex");
  const variant = ((Number.parseInt(digest[16], 16) & 3) | 8).toString(16);
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-${variant}${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}

function exactReference(value) {
  return typeof value === "string" && value.length > 0 && runtimeAuditReference(value) === value;
}

function reportingErrorCode(message) {
  if (typeof message.errorCode === "string" && httpError.test(message.errorCode)) {
    return message.errorCode;
  }
  // Some providers report the HTTP status only at the start of their error text.
  // Keep the status; never copy the text into the audit queue.
  if (typeof message.errorMessage === "string") {
    return message.errorMessage.match(/^([45][0-9]{2})(?:\s|$)/)?.[1];
  }
}

// Only Gateways with worker model observations publish this channel. Keep the
// committed transcript records independent. They identify a saved response.
export function subscribeDedicatedCalls(emit) {
  const observations = channel("openclaw.worker.model");
  let closed = false;

  function observe(event) {
    if (!event || closed) {
      return;
    }
    const { sessionId, runId, provider, model, modelCallId, stage, occurredAtMs } = event;
    const occurredAt =
      Number.isSafeInteger(occurredAtMs) && occurredAtMs >= 0 && occurredAtMs <= Date.now() + 60_000
        ? isoTimestamp(occurredAtMs)
        : undefined;
    if (
      // The sink hashes nonstandard session and run IDs just as it does for turns.
      typeof sessionId !== "string" ||
      !sessionId ||
      typeof runId !== "string" ||
      !runId ||
      ![provider, model, modelCallId].every(exactReference) ||
      provider === "codex" ||
      occurredAt === undefined
    ) {
      return;
    }
    const common = {
      sessionId,
      turnId: runId,
      modelCallId,
      provider,
      model,
      occurredAt,
    };
    let fields;
    let identity = modelCallId;
    if (stage === "attempt") {
      const { attempt, httpStatus, transportError } = event;
      const status = Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599;
      if (
        !Number.isInteger(attempt) ||
        attempt < 1 ||
        attempt > 1000 ||
        !(status
          ? transportError === undefined
          : httpStatus === undefined && transportError === true)
      ) {
        return;
      }
      identity = createHash("sha256")
        .update(JSON.stringify([sessionId, runId, modelCallId, attempt]))
        .digest("hex");
      fields = {
        action: "openclaw.runtime.model_attempt.observed",
        modelAttemptId: identity,
        attempt,
        ...(status ? { httpStatus } : { failureCode: "TRANSPORT_ERROR" }),
      };
    } else if (stage === "started") {
      fields = { action: "openclaw.runtime.model_call.started" };
    } else if (stage === "succeeded" || stage === "cancelled" || stage === "failed") {
      fields = { action: "openclaw.runtime.model_call.completed", outcome: stage };
    } else {
      return;
    }
    // Defer the disk write until the Gateway has returned from this callback.
    const eventId = stableId(fields.action, sessionId, runId, identity);
    setImmediate(() => {
      if (!closed) {
        emit({ ...common, ...fields, eventId });
      }
    });
  }

  observations.subscribe(observe);
  return () => {
    closed = true;
    observations.unsubscribe(observe);
  };
}

export function recordDedicatedModel(emit, { target, messageId, message, runId }) {
  const sessionId = target?.sessionId;
  const turnId = message?.__openclaw?.runId;
  if (
    !exactReference(sessionId) ||
    !exactReference(turnId) ||
    !exactReference(messageId) ||
    message?.role !== "assistant" ||
    !workerCommit.test(message.idempotencyKey) ||
    (runId !== undefined && runId !== turnId) ||
    !exactReference(message.provider) ||
    message.provider === "codex" ||
    !exactReference(message.model) ||
    !Number.isSafeInteger(message.timestamp) ||
    message.timestamp > Date.now() + 60_000
  ) {
    return;
  }
  const occurredAt = isoTimestamp(message.timestamp);
  if (!occurredAt) {
    return;
  }
  const fields = {
    sessionId,
    turnId,
    provider: message.provider,
    model: message.model,
    occurredAt,
  };
  function record(action, details) {
    const eventId = stableId(action, sessionId, turnId, messageId);
    setImmediate(() => emit({ action, ...fields, ...details, eventId }));
  }
  if (
    typeof message.responseId === "string" &&
    message.responseId.length > 0 &&
    message.responseId.length <= 512
  ) {
    const responseIdHash = `sha256:${createHash("sha256")
      .update(message.responseId)
      .digest("hex")
      .slice(0, 16)}`;
    record("openclaw.runtime.model_response.observed", { responseIdHash });
  }
  if (message.stopReason === "error") {
    const errorCode = reportingErrorCode(message);
    record("openclaw.runtime.model_error.observed", errorCode ? { errorCode } : {});
  }
}
