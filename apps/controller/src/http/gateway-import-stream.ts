import { on } from "node:events";
import type { ServerResponse } from "node:http";
import type { Readable } from "node:stream";

/** Pull only after reservation. Cancel the wait, not the HTTP socket that carries the refusal. */
export async function* readReservedArchive(
  source: Readable,
  signal: AbortSignal,
  response: ServerResponse,
  namespaceId: string,
): AsyncGenerator<Buffer> {
  signal.throwIfAborted();
  if (source.destroyed && !source.readableEnded) {
    throw new Error("Gateway import upload closed.");
  }
  response.writeEarlyHints({
    link: `</namespaces/${encodeURIComponent(namespaceId)}/agents/import-preview>; rel="self"`,
    "x-occ-import-ready": "reserved",
  });
  if (source.readableEnded) {
    return;
  }
  const ready = on(source, "readable", { signal, close: ["close", "end"] });
  try {
    while (!(await ready.next()).done) {
      signal.throwIfAborted();
      const chunk: Buffer | null = source.read();
      if (chunk !== null) {
        yield chunk;
      }
    }
    signal.throwIfAborted();
    if (!source.readableEnded) {
      throw new Error("Gateway import upload closed.");
    }
  } finally {
    await ready.return?.();
  }
}
