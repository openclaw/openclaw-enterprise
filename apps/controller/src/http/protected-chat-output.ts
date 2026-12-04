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
    if (this.exceeded) {return;}
    if (chunk.byteLength > this.limit - this.bytes || this.chunks.length >= 4096) {
      this.exceeded = true;
      this.chunks.length = 0;
      return;
    }
    this.bytes += chunk.byteLength;
    this.chunks.push(Buffer.from(chunk));
  }
  finish(streaming: boolean): { available: boolean; value: unknown } {
    if (this.exceeded) {return { available: false, value: undefined };}
    try {
      const text = Buffer.concat(this.chunks, this.bytes).toString("utf8");
      if (!streaming) {
        const body = JSON.parse(text) as { choices?: { message?: { content?: unknown } }[] };
        const values = body.choices?.map((choice) => choice.message?.content);
        if (!values?.length || values.some((v) => v === undefined))
          {return { available: false, value: undefined };}
        return { available: true, value: values.length === 1 ? values[0] : values };
      }
      const outputs = new Map<number, unknown[]>();
      for (const line of text.split(/\r?\n/u)) {
        if (!line.startsWith("data:")) {continue;}
        const data = line.slice(5).trim();
        if (data === "[DONE]") {continue;}
        const body = JSON.parse(data) as {
          choices?: { index?: number; delta?: { content?: unknown } }[];
        };
        for (const choice of body.choices ?? []) {
          if (choice.delta?.content === undefined || choice.delta.content === null) {continue;}
          const index = choice.index ?? 0;
          if (
            !Number.isSafeInteger(index) ||
            index < 0 ||
            (outputs.size >= 32 && !outputs.has(index))
          )
            {return { available: false, value: undefined };}
          const values = outputs.get(index) ?? [];
          values.push(choice.delta.content);
          outputs.set(index, values);
        }
      }
      if (!outputs.size) {return { available: false, value: undefined };}
      const values = [...outputs.entries()]
        .sort(([a], [b]) => a - b)
        .map(([, parts]) => (parts.every((p) => typeof p === "string") ? parts.join("") : parts));
      return { available: true, value: values.length === 1 ? values[0] : values };
    } catch {
      return { available: false, value: undefined };
    } finally {
      this.chunks.length = 0;
    }
  }
}
