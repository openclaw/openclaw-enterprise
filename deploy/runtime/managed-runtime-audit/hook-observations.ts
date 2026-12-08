// Public, permission-checked OpenClaw hooks expose logical turn and channel facts.
// They do not attest physical model requests, retry attempts, or downstream delivery.

export type HookCaptureItem = {
  kind:
    | "model_request"
    | "model_response"
    | "message_input"
    | "message_output"
    | "channel_message_edit"
    | "attachment_details";
  value?: unknown;
  available?: boolean;
  partial?: boolean;
};

export type HookObservationSink = {
  emitWithContent?(event: Record<string, unknown>, items: readonly HookCaptureItem[]): void;
  reportCaptureDrop?(count?: number): void;
};

export type ModelHookEvent = {
  sessionId?: string;
  runId?: string;
  provider?: string;
  model?: string;
  prompt?: unknown;
  systemPrompt?: unknown;
  historyMessages?: unknown;
  tools?: unknown;
  imagesCount?: unknown;
  assistantTexts?: unknown;
  lastAssistant?: unknown;
};

export type ChannelHookMediaItem = {
  contentType?: unknown;
  kind?: unknown;
  [key: string]: unknown;
};

export type ChannelHookEvent = {
  runId?: unknown;
  messageId?: unknown;
  sessionKey?: unknown;
  content?: unknown;
  success?: unknown;
  providerUpdate?: { kind?: unknown; [key: string]: unknown } | null;
  media?: readonly ChannelHookMediaItem[];
  originalMedia?: readonly ChannelHookMediaItem[];
  [key: string]: unknown;
};

export type ChannelHookContext = {
  channelId?: unknown;
  runId?: unknown;
  messageId?: unknown;
  sessionKey?: unknown;
  [key: string]: unknown;
};

export function observeModelHook(
  sink: HookObservationSink | null | undefined,
  phase: "input" | "output",
  event: ModelHookEvent | null | undefined,
): void {
  if (
    !sink?.emitWithContent ||
    !event?.sessionId ||
    !event.runId ||
    !event.provider ||
    !event.model
  ) {
    return;
  }
  const input = phase === "input";
  const row = {
    action: input ? "agent.model_input.observed" : "agent.model_response.observed",
    sessionId: event.sessionId,
    turnId: event.runId,
    provider: event.provider,
    model: event.model,
    observationUnit: "turn",
    provenance: input ? "llm_input_hook" : "llm_output_hook",
    coverage: "partial",
  };
  const value = input
    ? {
        prompt: event.prompt,
        ...(event.systemPrompt !== undefined ? { systemPrompt: event.systemPrompt } : {}),
        ...(event.historyMessages !== undefined ? { historyMessages: event.historyMessages } : {}),
        ...(event.tools !== undefined ? { tools: event.tools } : {}),
        ...(event.imagesCount !== undefined ? { imagesCount: event.imagesCount } : {}),
      }
    : {
        ...(event.assistantTexts !== undefined ? { assistantTexts: event.assistantTexts } : {}),
        ...(event.lastAssistant !== undefined ? { lastAssistant: event.lastAssistant } : {}),
      };
  sink.emitWithContent(row, [
    {
      kind: input ? "model_request" : "model_response",
      value,
      available: input
        ? typeof event.prompt === "string"
        : Array.isArray(event.assistantTexts) || event.lastAssistant !== undefined,
    },
  ]);
}

export function observeChannelHook(
  sink: HookObservationSink | null | undefined,
  phase: "received" | "sent",
  event: ChannelHookEvent | null | undefined,
  context: ChannelHookContext | null | undefined,
): void {
  if (!sink?.emitWithContent || typeof context?.channelId !== "string" || !context.channelId) {
    return;
  }
  const incoming = phase === "received";
  if (!incoming && typeof event?.success !== "boolean") {
    sink.reportCaptureDrop?.();
    return;
  }
  const rawRunId = event?.runId ?? context.runId;
  const runId = typeof rawRunId === "string" && rawRunId ? rawRunId : undefined;
  const rawMessageId = event?.messageId ?? context.messageId;
  const messageId = typeof rawMessageId === "string" && rawMessageId ? rawMessageId : undefined;
  const rawSessionKey = event?.sessionKey ?? context.sessionKey;
  const sessionKey = typeof rawSessionKey === "string" && rawSessionKey ? rawSessionKey : undefined;
  const providerUpdateKind =
    typeof event?.providerUpdate?.kind === "string" && event.providerUpdate.kind
      ? event.providerUpdate.kind
      : undefined;
  const edited =
    incoming &&
    context.channelId === "telegram" &&
    (providerUpdateKind === "edited_message" || providerUpdateKind === "edited_channel_post");
  const failed = !incoming && event?.success === false;
  const row = {
    action: edited
      ? "agent.channel_message.edited"
      : incoming
        ? "agent.message.received"
        : failed
          ? "agent.channel_message.failed"
          : "agent.message.sent",
    channelId: context.channelId,
    ...(sessionKey ? { sessionKey } : {}),
    ...(runId ? { turnId: runId } : {}),
    ...(messageId ? { messageId } : {}),
    ...(incoming && providerUpdateKind ? { providerUpdateKind } : {}),
    ...(!incoming ? { sendSuccess: event?.success } : {}),
    ...(failed ? { outcome: "failed" } : {}),
    provenance: incoming ? "message_received_hook" : "message_sent_hook",
    coverage: "partial",
  };
  const items: HookCaptureItem[] = [
    {
      kind: edited ? "channel_message_edit" : incoming ? "message_input" : "message_output",
      value: event?.content,
      available: typeof event?.content === "string",
    },
  ];
  if (incoming) {
    const media = Array.isArray(event?.media)
      ? event.media
      : Array.isArray(event?.originalMedia)
        ? event.originalMedia
        : undefined;
    if (media?.length) {
      const details: Array<{ mimeType?: string; type?: string }> = [];
      for (let i = 0; i < Math.min(media.length, 256); i++) {
        const item = media[i];
        details.push({
          ...(typeof item?.contentType === "string" ? { mimeType: item.contentType } : {}),
          ...(typeof item?.kind === "string" ? { type: item.kind } : {}),
        });
      }
      items.push({
        kind: "attachment_details",
        value: { count: media.length, attachments: details },
        partial: media.length > details.length,
      });
    }
  }
  sink.emitWithContent(row, items);
}
