import type { FastifyInstance, FastifyReply, FastifyRequest, InjectOptions } from "fastify";
import { AsyncLocalStorage } from "node:async_hooks";
import { PassThrough } from "node:stream";
import type { ControllerApp } from "../index.ts";

export type PrepareFetchBody = (request: FastifyRequest, reply: FastifyReply) => Promise<void>;

export function createFetchAdapter(
  buildApp: (prepareBody: PrepareFetchBody) => FastifyInstance,
): ControllerApp {
  type Body = { source: Request; payload: PassThrough; failure?: { reason: unknown } };
  const bodies = new AsyncLocalStorage<{ body?: Body }>();
  const app = buildApp(async (request, reply) => {
    const context = bodies.getStore();
    if (!context?.body) {
      return;
    }
    // Do not retain a caller's Request in asynchronous work started by its handlers.
    const body = context.body;
    delete context.body;
    // Fastify has matched the operation, including decoded URLs. Never pass a protected
    // archive to injection: Fetch cannot deliver the interim response that releases it.
    const protectedUpload =
      request.routeOptions.schema?.operationId === "createGatewayImportPreview";
    let bytes: Buffer | undefined;
    if (!protectedUpload) {
      try {
        bytes = Buffer.from(await body.source.arrayBuffer());
      } catch (reason) {
        // A failed Fetch body rejects the caller's promise; it is not an API response.
        body.failure = { reason };
        reply.hijack();
        reply.raw.destroy();
        return;
      }
    }
    if (!Object.hasOwn(request.headers, "content-length")) {
      // Preserve ordinary buffered framing so the global length check still precedes grants.
      if (bytes !== undefined) {
        const length = String(bytes.length);
        request.raw.headers["content-length"] = length;
        request.raw.rawHeaders.push("content-length", length);
      } else if (request.headers["transfer-encoding"] === undefined) {
        request.raw.headers["transfer-encoding"] = "chunked";
        request.raw.rawHeaders.push("transfer-encoding", "chunked");
      }
    }
    body.payload.end(bytes);
  });

  return {
    async fetch(request) {
      const url = new URL(request.url);
      const headers: Record<string, string> = {};
      request.headers.forEach((value, name) => {
        headers[name] = value;
      });
      headers.host = url.host;
      const inject = async (payload?: PassThrough) =>
        app.inject({
          method: request.method as NonNullable<InjectOptions["method"]>,
          url: `${url.pathname}${url.search}`,
          headers,
          ...(payload === undefined ? {} : { payload }),
          remoteAddress: "127.0.0.1",
        });
      // Finish shared startup before entering the context for this request's body.
      await app.ready();
      const payload = request.body === null ? undefined : new PassThrough();
      const body: Body | undefined = payload && { source: request, payload };
      const result = await bodies
        .run(body ? { body } : {}, () => inject(payload))
        .finally(() => {
          payload?.destroy();
          if (request.body && !request.bodyUsed && !request.body.locked) {
            void request.body.cancel().catch(() => {});
          }
          if (body?.failure) {
            throw body.failure.reason;
          }
        });
      const convertedHeaders = new Headers();
      for (const [name, value] of Object.entries(result.headers)) {
        if (Array.isArray(value)) {
          for (const entry of value) {
            convertedHeaders.append(name, entry);
          }
        } else if (value !== undefined) {
          convertedHeaders.set(name, String(value));
        }
      }
      return new Response(result.statusCode === 204 ? null : new Uint8Array(result.rawPayload), {
        status: result.statusCode,
        headers: convertedHeaders,
      });
    },
  };
}
