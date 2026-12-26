// Public transcript updates follow a commit. Storage is not delivery, and a
// conversation block is not automatically visible text.

export type TranscriptCaptureItem = {
  kind: "message_input" | "message_output" | "attachment_details";
  value?: unknown;
  available?: boolean;
};

export type TranscriptPreparedHandle = { id: string };

export type TranscriptCaptureSink = {
  prepareCapture(
    items: readonly TranscriptCaptureItem[],
    owned?: boolean,
  ): TranscriptPreparedHandle | undefined;
  discardCapture(prepared: TranscriptPreparedHandle, report?: boolean): void;
  emitPrepared(event: Record<string, unknown>, prepared: TranscriptPreparedHandle): void;
  reportCaptureDrop?(count?: number): void;
};

type TranscriptContentBlock = {
  type?: unknown;
  text?: unknown;
  textSignature?: unknown;
  mimeType?: unknown;
  contentType?: unknown;
  filename?: unknown;
  [key: string]: unknown;
};

export type TranscriptMessage = {
  role?: unknown;
  display?: unknown;
  endTurn?: unknown;
  stopReason?: unknown;
  phase?: unknown;
  content?: unknown;
  openclawAsyncDelivery?: { itemId?: unknown } | null;
  openclawStreamFallback?: { source?: unknown; itemId?: unknown } | null;
  openclawDeliveryMirror?: { kind?: unknown; final?: unknown } | null;
  __openclaw?: { runId?: unknown } | null;
  [key: string]: unknown;
};

export type TranscriptUpdateInput = {
  target?: { sessionId?: string } | null;
  messageId?: string;
  message?: TranscriptMessage | null;
  runId?: string;
};

type HeldSlot = {
  event: Record<string, unknown>;
  prepared: TranscriptPreparedHandle;
};

type CandidateEntry = {
  input?: HeldSlot | undefined;
  reply?: HeldSlot | undefined;
};

const MAX_CANDIDATES = 64;
const MAX_SETTLED = 4096;
const keyFor = (sessionId: string, runId: string): string => JSON.stringify([sessionId, runId]);
const textTypes = new Set<unknown>(["text", "input_text", "output_text"]);
const attachmentTypes = new Set<unknown>(["attachment", "image", "audio", "video", "file"]);
const toolBlockTypes = new Set<unknown>(["toolCall", "toolUse", "functionCall"]);
const silent = (text: string): boolean =>
  text.length <= 32 && text.trim().toUpperCase() === "NO_REPLY";

function projectVisible(
  content: unknown,
  kind: "message_input" | "message_output",
): TranscriptCaptureItem[] {
  if (typeof content === "string") {
    return [{ kind, value: content }];
  }
  if (!Array.isArray(content) || content.length > 256) {
    return [{ kind, available: false }];
  }
  const text: Array<{ type: string; text: string }> = [];
  const attachments: Array<{ type: string; mimeType?: string; filename?: string }> = [];
  for (const rawBlock of content) {
    if (!rawBlock || typeof rawBlock !== "object") {
      continue;
    }
    const block = rawBlock as TranscriptContentBlock;
    if (
      typeof block.type === "string" &&
      textTypes.has(block.type) &&
      typeof block.text === "string"
    ) {
      text.push({ type: block.type, text: block.text });
    } else if (typeof block.type === "string" && attachmentTypes.has(block.type)) {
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
      ? [{ kind: "attachment_details" as const, value: { count: attachments.length, attachments } }]
      : []),
  ];
}

function replyCandidate(message: TranscriptMessage | null | undefined): boolean {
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
  ) {
    return false;
  }
  if (typeof message.content === "string") {
    return message.content.length > 0 && !silent(message.content);
  }
  if (!Array.isArray(message.content) || message.content.length > 256) {
    return false;
  }
  let hasText = false;
  for (const rawBlock of message.content) {
    const block =
      rawBlock && typeof rawBlock === "object" ? (rawBlock as TranscriptContentBlock) : undefined;
    if (toolBlockTypes.has(block?.type)) {
      return false;
    }
    if (!textTypes.has(block?.type) || typeof block?.text !== "string") {
      continue;
    }
    if (silent(block.text)) {
      return false;
    }
    hasText ||= block.text.length > 0;
    if (typeof block.textSignature === "string" && block.textSignature.startsWith("{")) {
      if (block.textSignature.length > 1024) {
        return false;
      }
      try {
        const parsed: unknown = JSON.parse(block.textSignature);
        if (
          parsed &&
          typeof parsed === "object" &&
          (parsed as { phase?: unknown }).phase === "commentary"
        ) {
          return false;
        }
      } catch {
        return false;
      }
    }
  }
  return hasText;
}

export function createTranscriptCapture(sink: TranscriptCaptureSink) {
  const candidates = new Map<string, CandidateEntry>();
  const settled = new Map<string, string>();

  function discard(item: HeldSlot | undefined, report = false): void {
    if (!item) {
      return;
    }
    sink.discardCapture(item.prepared, report);
  }

  function clear(key: string, report = false): void {
    const entry = candidates.get(key);
    if (!entry) {
      return;
    }
    candidates.delete(key);
    discard(entry.input, report);
    discard(entry.reply, report);
  }

  function entryFor(key: string): CandidateEntry {
    let entry = candidates.get(key);
    if (!entry) {
      if (candidates.size >= MAX_CANDIDATES) {
        const oldest = candidates.keys().next().value;
        if (oldest !== undefined) {
          clear(oldest, true);
        }
      }
      entry = {};
      candidates.set(key, entry);
    }
    return entry;
  }

  function hold(
    key: string,
    slot: "input" | "reply",
    event: Record<string, unknown>,
    items: readonly TranscriptCaptureItem[],
  ): void {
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
    start(sessionId: string, runId: string): void {
      const key = keyFor(sessionId, runId);
      if (settled.has(key)) {
        clear(key, true);
        settled.delete(key);
      }
    },
    input(sessionId: string, runId: string, messageId: string, message: TranscriptMessage): void {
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
    invalidateInput(sessionId: string, runId: string): void {
      const entry = candidates.get(keyFor(sessionId, runId));
      if (entry?.input) {
        discard(entry.input, true);
        delete entry.input;
      }
    },
    update({ target, messageId, message, runId }: TranscriptUpdateInput): void {
      if (
        !target?.sessionId ||
        !messageId ||
        !runId ||
        message?.__openclaw?.runId !== runId ||
        !replyCandidate(message)
      ) {
        return;
      }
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
    settle(sessionId: string, runId: string, outcome: string, inputStatus: string): void {
      const key = keyFor(sessionId, runId);
      if (settled.has(key)) {
        return;
      }
      if (settled.size >= MAX_SETTLED) {
        const oldest = settled.keys().next().value;
        if (oldest !== undefined) {
          settled.delete(oldest);
        }
      }
      settled.set(key, outcome);
      const entry = candidates.get(key);
      candidates.delete(key);
      if (entry?.input) {
        if (inputStatus === "linked") {
          sink.emitPrepared(entry.input.event, entry.input.prepared);
        } else {
          discard(entry.input, true);
        }
      }
      if (entry?.reply) {
        if (outcome === "succeeded") {
          sink.emitPrepared(entry.reply.event, entry.reply.prepared);
        } else {
          discard(entry.reply);
        }
      }
    },
    close(): void {
      for (const key of candidates.keys()) {
        clear(key, true);
      }
      settled.clear();
    },
  };
}
