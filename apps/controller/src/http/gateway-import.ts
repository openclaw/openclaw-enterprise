import {
  GATEWAY_IMPORT_METADATA_HEADER,
  GatewayImportTarget,
  isName,
  validateConfiguration,
} from "@openclaw-enterprise/contracts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ServerResponse } from "node:http";
import type { Readable } from "node:stream";
import { readReservedArchive } from "./gateway-import-stream.ts";
import { failure } from "./errors.ts";
import { pluginDiscoveryRequestSignal } from "./request-admission.ts";
import type { ResourceHandlers } from "./types.ts";

const archives = new WeakMap<FastifyRequest, Readable>();

/** Register only in the upload route's encapsulation. Generic validation, audit and errors
 * see an empty binary marker, never an IncomingMessage or the archive. No parseAs buffering. */
export function registerGatewayImportParser(route: FastifyInstance) {
  route.addHook("onSend", async (request, reply, payload) => {
    if (!request.raw.complete && reply.statusCode >= 400) {
      reply.header("connection", "close");
    }
    return payload;
  });
  route.removeAllContentTypeParsers();
  route.addContentTypeParser("application/gzip", (request, payload, done) => {
    archives.set(request, payload);
    done(null, "");
  });
}

function target(request: FastifyRequest): GatewayImportTarget {
  const encoded = request.headers[GATEWAY_IMPORT_METADATA_HEADER];
  if (typeof encoded === "string" && encoded.length <= 4096 && /^[A-Za-z0-9_-]+$/u.test(encoded)) {
    try {
      const bytes = Buffer.from(encoded, "base64url");
      if (bytes.toString("base64url") === encoded) {
        const json: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
        if (
          validateConfiguration({ ...GatewayImportTarget }, json).success &&
          isName((json as GatewayImportTarget).name)
        ) {
          return json as GatewayImportTarget;
        }
      }
    } catch {
      /* Malformed metadata must never enter diagnostics. */
    }
  }
  throw failure(
    400,
    "INVALID_REQUEST",
    "Supply the encoded Gateway import name, model and Source ID.",
  );
}

export function gatewayImportHandlers(
  isListenerResponse: (response: ServerResponse) => boolean,
): ResourceHandlers {
  return {
    async createGatewayImportPreview({
      controller,
      context,
      namespaceId,
      mutationEvent,
      request,
      reply,
    }) {
      const archive = archives.get(request);
      archives.delete(request);
      if (!archive) {
        throw failure(400, "INVALID_REQUEST", "A gzip archive is required.");
      }
      const metadata = target(request);
      const length = request.headers["content-length"];
      const signal = pluginDiscoveryRequestSignal(reply);
      // Clients hold their file reader closed until this application-level signal.
      // Node or a proxy may send 100 Continue merely on receiving the headers.
      // No hint is sent until OCC has authorized the target and reserved custody
      // and the selected Compute has requested the first byte.
      const data = await controller.createGatewayImportPreview(
        context.actorId,
        namespaceId,
        metadata,
        () => {
          // Only a listener request has a peer that can receive the reserved HTTP 103.
          if (!isListenerResponse(reply.raw)) {
            throw failure(
              400,
              "INVALID_REQUEST",
              "This transport cannot deliver HTTP 103 Early Hints. Send the backup to the controller HTTP listener and wait for the reserved hint before uploading.",
            );
          }
          return (active) => readReservedArchive(archive, active, reply.raw, namespaceId);
        },
        signal,
        (previewId) =>
          mutationEvent({ kind: "namespace", id: namespaceId, namespaceId }, { previewId }),
        length === undefined ? undefined : Number(length),
        request.routeOptions.bodyLimit,
      );
      reply
        .header("cache-control", "no-store")
        .status(201)
        .send({ data, meta: { requestId: request.id } });
    },
    async getGatewayImportPreview({
      controller,
      context,
      namespaceId,
      params,
      request,
      reply,
      setAuditReadTarget,
    }) {
      const data = await controller.getGatewayImportPreview(
        context.actorId,
        namespaceId,
        params.previewId!,
        pluginDiscoveryRequestSignal(reply),
      );
      setAuditReadTarget({ kind: "namespace", id: namespaceId, namespaceId });
      reply.header("cache-control", "no-store").send({ data, meta: { requestId: request.id } });
    },
  };
}
