// The public transcript event is emitted after a row commits. A saved row is
// evidence of storage, not of channel delivery or a physical model request.
const MAX_CANDIDATES = 64;
const MAX_SETTLED = 4096;
const keyFor = (sessionId, runId) => JSON.stringify([sessionId, runId]);

function textCandidate(message) {
  if (
    message?.role !== "assistant" ||
    message.display === false ||
    message.endTurn === false ||
    message.stopReason !== "stop" ||
    message.phase === "commentary" ||
    message.openclawAsyncDelivery?.itemId ||
    (message.openclawStreamFallback?.source === "segment" &&
      message.openclawStreamFallback.itemId) ||
    (message.openclawDeliveryMirror &&
      (message.openclawDeliveryMirror.kind === "model-fallback" ||
        message.openclawDeliveryMirror.final !== true))
  )
    return false;
  if (Array.isArray(message.content)) {
    if (message.content.length > 256) return false;
    let hasText = false;
    for (const block of message.content.slice(0, 256)) {
      if (["toolCall", "toolUse", "functionCall"].includes(block?.type)) return false;
      if (
        ["text", "input_text", "output_text"].includes(block?.type) &&
        typeof block.text === "string"
      ) {
        if (block.text.length <= 32 && block.text.trim().toUpperCase() === "NO_REPLY") return false;
        hasText ||= block.text.length > 0;
      }
      if (typeof block?.textSignature === "string" && block.textSignature.startsWith("{")) {
        if (block.textSignature.length > 1024) return false;
        try {
          if (JSON.parse(block.textSignature)?.phase === "commentary") return false;
        } catch {
          return false;
        }
      }
    }
    return hasText;
  }
  return (
    typeof message.content === "string" &&
    message.content.length > 0 &&
    !(message.content.length <= 32 && message.content.trim().toUpperCase() === "NO_REPLY")
  );
}

export function createTranscriptCapture(sink) {
  const candidates = new Map();
  const settled = new Map();
  const emitted = new Set();
  function dropCandidate(key, report = false) {
    const candidate = candidates.get(key);
    if (!candidate) return;
    candidates.delete(key);
    sink.discardCapture(candidate.prepared);
    if (report) sink.reportCaptureDrop?.();
  }
  function publish(key) {
    const candidate = candidates.get(key);
    if (!candidate || settled.get(key) !== "succeeded" || emitted.has(key)) return;
    candidates.delete(key);
    emitted.add(key);
    sink.emitPrepared(candidate.event, candidate.prepared);
  }
  return {
    input(sessionId, runId, messageId, message) {
      sink.emitWithContent(
        {
          action: "agent.message.received",
          sessionId,
          turnId: runId,
          messageId,
          provenance: "committed_user_message",
          coverage: "partial",
        },
        [
          {
            kind: "message_input",
            value: message.content,
            available: typeof message.content === "string" || Array.isArray(message.content),
          },
        ],
      );
    },
    update({ target, messageId, message, runId }) {
      if (
        !target?.sessionId ||
        !messageId ||
        !runId ||
        message?.__openclaw?.runId !== runId ||
        !textCandidate(message)
      )
        return;
      const key = keyFor(target.sessionId, runId);
      if (emitted.has(key) || (settled.has(key) && settled.get(key) !== "succeeded")) return;
      dropCandidate(key);
      if (candidates.size >= MAX_CANDIDATES) dropCandidate(candidates.keys().next().value, true);
      const prepared = sink.prepareCapture([{ kind: "message_output", value: message.content }]);
      if (!prepared) return;
      candidates.set(key, {
        prepared,
        event: {
          action: "agent.message.saved",
          sessionId: target.sessionId,
          turnId: runId,
          messageId,
          provenance: "committed_assistant_reply",
          coverage: "partial",
          occurredAt: new Date().toISOString(),
        },
      });
      publish(key);
    },
    settle(sessionId, runId, outcome) {
      const key = keyFor(sessionId, runId);
      if (!settled.has(key) && settled.size >= MAX_SETTLED) {
        const oldest = settled.keys().next().value;
        settled.delete(oldest);
        emitted.delete(oldest);
        dropCandidate(oldest, true);
      }
      settled.set(key, outcome);
      if (outcome === "succeeded") publish(key);
      else dropCandidate(key);
    },
    close() {
      for (const key of candidates.keys()) dropCandidate(key, true);
      settled.clear();
      emitted.clear();
    },
  };
}
