interface Choice {
  readonly index: number;
  readonly parts: unknown[];
  unsupported: boolean;
}
export interface ObservedChatOutput {
  readonly available: boolean;
  readonly value: unknown;
  readonly partial?: boolean;
}
const unavailable = (): ObservedChatOutput => ({ available: false, value: undefined });

/** Bounded, transient observation of bytes actually seen by OCC's HTTP relay. */
export class ProtectedChatOutput {
  private readonly chunks: Buffer[] = [];
  private bytes = 0;
  private exceeded = false;
  private readonly limit: number;
  constructor(maxItemBytes: number) {
    this.limit = Math.min(8_388_608, maxItemBytes + 65_536);
  }
  push(chunk: Uint8Array): void {
    if (this.exceeded) {
      return;
    }
    if (chunk.byteLength > this.limit - this.bytes || this.chunks.length >= 4096) {
      this.exceeded = true;
      this.chunks.length = 0;
      return;
    }
    this.bytes += chunk.byteLength;
    this.chunks.push(Buffer.from(chunk));
  }
  finish(streaming: boolean): ObservedChatOutput {
    if (this.exceeded) {
      return unavailable();
    }
    try {
      const text = Buffer.concat(this.chunks, this.bytes).toString("utf8");
      const outputs = new Map<number, Choice>();
      const add = (index: unknown, content: unknown, unsupported: boolean): boolean => {
        if (
          typeof index !== "number" ||
          !Number.isSafeInteger(index) ||
          index < 0 ||
          (outputs.size >= 32 && !outputs.has(index))
        ) {
          return false;
        }
        const choice = outputs.get(index) ?? { index, parts: [], unsupported: false };
        if (content !== undefined && content !== null) {
          choice.parts.push(content);
        }
        choice.unsupported ||= unsupported;
        outputs.set(index, choice);
        return true;
      };
      if (!streaming) {
        const body = JSON.parse(text) as {
          choices?: {
            index?: number;
            message?: {
              content?: unknown;
              tool_calls?: unknown;
              function_call?: unknown;
              refusal?: unknown;
            };
            finish_reason?: unknown;
          }[];
        };
        if (!Array.isArray(body.choices) || body.choices.length > 32) {
          return unavailable();
        }
        const hasValue = (value: unknown) =>
          Array.isArray(value) ? value.length > 0 : Boolean(value);
        for (const [position, choice] of body.choices.entries()) {
          const message = choice.message;
          if (
            !add(
              choice.index ?? position,
              message?.content,
              !!(
                hasValue(message?.tool_calls) ||
                message?.function_call ||
                message?.refusal ||
                (choice.finish_reason != null && choice.finish_reason !== "stop")
              ),
            )
          ) {
            return unavailable();
          }
        }
      } else {
        let lines = 0;
        for (const line of text.split(/\r?\n/u)) {
          if (++lines > 10000) {
            return unavailable();
          }
          if (!line.startsWith("data:")) {
            continue;
          }
          const data = line.slice(5).trim();
          if (data === "[DONE]") {
            continue;
          }
          const frame = JSON.parse(data) as {
            choices?: {
              index?: number;
              delta?: {
                content?: unknown;
                tool_calls?: unknown;
                function_call?: unknown;
                refusal?: unknown;
              };
              finish_reason?: unknown;
            }[];
          };
          if (!Array.isArray(frame.choices) || frame.choices.length > 32) {
            return unavailable();
          }
          for (const [position, choice] of frame.choices.entries()) {
            const delta = choice.delta;
            if (
              !add(
                choice.index ?? position,
                delta?.content,
                !!(
                  (Array.isArray(delta?.tool_calls)
                    ? delta.tool_calls.length > 0
                    : Boolean(delta?.tool_calls)) ||
                  delta?.function_call ||
                  delta?.refusal ||
                  (choice.finish_reason != null && choice.finish_reason !== "stop")
                ),
              )
            ) {
              return unavailable();
            }
          }
        }
      }
      if (!outputs.size) {
        return unavailable();
      }
      const choices = [...outputs.values()]
        .sort((a, b) => a.index - b.index)
        .map((choice) => {
          const value = choice.parts.every((part) => typeof part === "string")
            ? choice.parts.join("")
            : choice.parts;
          return {
            index: choice.index,
            ...(choice.parts.length ? { content: value } : {}),
            status:
              choice.unsupported || !choice.parts.length
                ? ("unavailable" as const)
                : ("available" as const),
          };
        });
      const partial = choices.some((choice) => choice.status === "unavailable");
      if (choices.length === 1 && choices[0]!.index === 0 && !partial) {
        return { available: true, value: choices[0]!.content };
      }
      return { available: true, value: { choices }, ...(partial ? { partial: true } : {}) };
    } catch {
      return unavailable();
    } finally {
      this.chunks.length = 0;
    }
  }
}
