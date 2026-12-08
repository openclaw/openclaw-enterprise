import type { OutgoingHttpHeaders } from "node:http";
import { request, type Agent } from "node:https";

export interface PostJsonRequest {
  readonly url: URL;
  readonly headers: OutgoingHttpHeaders;
  readonly agent: Agent;
  readonly body: string;
  readonly signal: AbortSignal;
  readonly maxBodyBytes?: number;
}

export interface PostJsonResponse {
  readonly status: number | undefined;
  readonly retryAfter: string | string[] | undefined;
  readonly data: string;
}

/** Wait for a promise up to `ms`, invoking `onTimeout` if the deadline elapses first. */
export async function within(
  promise: Promise<unknown> | undefined,
  ms: number,
  onTimeout?: () => void,
): Promise<void> {
  if (!promise || ms <= 0) {
    if (promise) {
      onTimeout?.();
    }
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          onTimeout?.();
          resolve();
        }, ms);
        timer.unref();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Send an HTTPS POST request with a JSON payload.
 * When `maxBodyBytes` is omitted, the response is drained and resolves on headers;
 * when provided, up to `maxBodyBytes` of the UTF-8 response body is read until `end`.
 */
export function postJson({
  url,
  headers,
  agent,
  body,
  signal,
  maxBodyBytes,
}: PostJsonRequest): Promise<PostJsonResponse> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method: "POST", headers, agent, signal }, (res) => {
      const retryAfter = res.headers["retry-after"];
      if (maxBodyBytes === undefined) {
        res.on("error", () => {});
        res.resume();
        resolve({ status: res.statusCode, retryAfter, data: "" });
        return;
      }
      const chunks: Buffer[] = [];
      let received = 0;
      res.on("data", (chunk: Buffer | string) => {
        if (received >= maxBodyBytes) {
          return;
        }
        const buffer = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
        const remaining = maxBodyBytes - received;
        chunks.push(buffer.length > remaining ? buffer.subarray(0, remaining) : buffer);
        received += Math.min(buffer.length, remaining);
      });
      res.on("end", () =>
        resolve({
          status: res.statusCode,
          retryAfter,
          data: Buffer.concat(chunks, received).toString("utf8"),
        }),
      );
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(body);
  });
}
