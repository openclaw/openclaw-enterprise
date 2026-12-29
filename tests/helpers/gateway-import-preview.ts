import { request } from "node:http";
import { authenticatedHeaders } from "./auth-session.ts";

// Ask the real listener for admission with a nonempty declared upload. Never call write/end:
// Node may automatically send 100 Continue; only the application's 103 can release a reader.
export function previewBeforeUpload({
  address,
  namespaceId,
  session,
  signal,
  metadata,
  contentType = "application/gzip",
}: {
  address: string;
  namespaceId: string;
  session: { cookie: string; origin: string };
  signal: AbortSignal;
  metadata: unknown;
  contentType?: string;
}): Promise<{ status: number; body: unknown }> {
  const url = new URL(`/namespaces/${namespaceId}/agents/import-preview`, address);
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        method: "POST",
        agent: false,
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
        headers: {
          ...authenticatedHeaders(session),
          host: new URL(session.origin).host,
          "content-type": contentType,
          "content-length": "1",
          expect: "100-continue",
          "x-occ-import-metadata": Buffer.from(JSON.stringify(metadata)).toString("base64url"),
        },
      },
      async (res) => {
        try {
          let body = "";
          for await (const part of res) {
            body += String(part);
          }
          resolve({ status: res.statusCode!, body: JSON.parse(body) as unknown });
        } catch (error) {
          reject(error);
        } finally {
          req.destroy();
        }
      },
    );
    req.on("information", (info) => {
      if (info.statusCode === 103 && info.headers["x-occ-import-ready"] !== undefined) {
        reject(new Error("Refused preview advertised archive readiness before its final reply"));
        req.destroy();
      }
    });
    req.once("error", reject);
    req.flushHeaders();
  });
}
