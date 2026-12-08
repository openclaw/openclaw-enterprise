// Public transcript updates follow a commit. Storage is not delivery, and a
// conversation block is not automatically visible text.
const MAX_CANDIDATES = 64;
const MAX_SETTLED = 4096;
const keyFor = (sessionId, runId) => JSON.stringify([sessionId, runId]);
const textTypes = new Set(["text", "input_text", "output_text"]);
const attachmentTypes = new Set(["attachment", "image", "audio", "video", "file"]);
const silent = (text) => text.length <= 32 && text.trim().toUpperCase() === "NO_REPLY";

function projectVisible(content, kind) {
  if (typeof content === "string") return [{ kind, value: content }];
  if (!Array.isArray(content) || content.length > 256) return [{ kind, available: false }];
  const text = [];
  const attachments = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (textTypes.has(block.type) && typeof block.text === "string") {
      text.push({ type: block.type, text: block.text });
    } else if (attachmentTypes.has(block.type)) {
      attachments.push({
        type: block.type,
        ...(typeof block.mimeType === "string"
          ? { mimeType: block.mimeType }
          : typeof block.contentType === "string"
            ? { mimeType: block.contentType }
            : {}),
        ...(typeof block.filename === "string" ? { filename: block.filename } : {}),
      });
    }
  }
  return [
    { kind, ...(text.length ? { value: text } : { available: false }) },
    ...(attachments.length
      ? [{ kind: "attachment_details", value: { count: attachments.length, attachments } }]
      : []),
  ];
}
function replyCandidate(message) {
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
  if (typeof message.content === "string")
    return message.content.length > 0 && !silent(message.content);
  if (!Array.isArray(message.content) || message.content.length > 256) return false;
  let hasText = false;
  for (const block of message.content) {
    if (["toolCall", "toolUse", "functionCall"].includes(block?.type)) return false;
    if (!textTypes.has(block?.type) || typeof block.text !== "string") continue;
    if (silent(block.text)) return false;
    hasText ||= block.text.length > 0;
    if (typeof block.textSignature === "string" && block.textSignature.startsWith("{")) {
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

export function createTranscriptCapture(sink) {
  const candidates = new Map();
  const settled = new Map();
  function discard(item, report = false) {
    if (!item) return;
    sink.discardCapture(item.prepared);
    if (report) sink.reportCaptureDrop?.(Math.max(1, item.prepared?.length ?? 1));
  }
  function clear(key, report = false) {
    const entry = candidates.get(key);
    if (!entry) return;
    candidates.delete(key);
    discard(entry.input, report);
    discard(entry.reply, report);
  }
  function entryFor(key) {
    if (!candidates.has(key)) {
      if (candidates.size >= MAX_CANDIDATES) clear(candidates.keys().next().value, true);
      candidates.set(key, {});
    }
    return candidates.get(key);
  }
  function hold(key, slot, event, items) {
    if (settled.has(key)) {
      sink.reportCaptureDrop?.();
      return;
    }
    const entry = entryFor(key);
    discard(entry[slot]);
    const prepared = sink.prepareCapture(items, true);
    entry[slot] = prepared ? { event, prepared } : undefined;
  }
  return {
    start(sessionId, runId) {
      const key = keyFor(sessionId, runId);
      if (settled.has(key)) {
        clear(key, true);
        settled.delete(key);
      }
    },
    input(sessionId, runId, messageId, message) {
      hold(
        keyFor(sessionId, runId),
        "input",
        {
          action: "agent.message.received",
          sessionId,
          turnId: runId,
          messageId,
          provenance: "committed_user_message",
          coverage: "partial",
          occurredAt: new Date().toISOString(),
        },
        projectVisible(message.content, "message_input"),
      );
    },
    invalidateInput(sessionId, runId) {
      const entry = candidates.get(keyFor(sessionId, runId));
      if (entry?.input) {
        discard(entry.input, true);
        delete entry.input;
      }
    },
    update({ target, messageId, message, runId }) {
      if (
        !target?.sessionId ||
        !messageId ||
        !runId ||
        message?.__openclaw?.runId !== runId ||
        !replyCandidate(message)
      )
        return;
      hold(
        keyFor(target.sessionId, runId),
        "reply",
        {
          action: "agent.message.saved",
          sessionId: target.sessionId,
          turnId: runId,
          messageId,
          provenance: "committed_assistant_reply",
          coverage: "partial",
          occurredAt: new Date().toISOString(),
        },
        projectVisible(message.content, "message_output"),
      );
    },
    settle(sessionId, runId, outcome, inputStatus) {
      const key = keyFor(sessionId, runId);
      if (settled.has(key)) return;
      if (settled.size >= MAX_SETTLED) settled.delete(settled.keys().next().value);
      settled.set(key, outcome);
      const entry = candidates.get(key);
      candidates.delete(key);
      if (entry?.input) {
        if (inputStatus === "linked") sink.emitPrepared(entry.input.event, entry.input.prepared);
        else discard(entry.input, true);
      }
      if (entry?.reply) {
        if (outcome === "succeeded") sink.emitPrepared(entry.reply.event, entry.reply.prepared);
        else discard(entry.reply);
      }
    },
    close() {
      for (const key of candidates.keys()) clear(key, true);
      settled.clear();
    },
  };
}
