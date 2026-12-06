import { timingSafeEqual } from "node:crypto";

import { AuditAppendUnavailableError, type PostgresPlatformState } from "@openclaw-enterprise/occ";
import type { FastifyInstance, FastifyRequest } from "fastify";

import {
  createOpenShellAuditDecoder,
  OPENSHELL_AUDIT_BYTES,
  OpenShellAuditBatchError,
} from "./openshell-network-audit.ts";
import { canonicalFailure, failure, requestFailure } from "./errors.ts";
import { RequestRateLimiter } from "./request-rate-limiter.ts";
import { auditEvidence, ensurePrivateRuntimeAuditApp } from "./runtime-audit.ts";

export interface OpenShellRuntimeAuditOptions {
  readonly headers: string;
  readonly writer: Pick<PostgresPlatformState, "appendSandboxRuntimeAudit">;
}

const OPENSHELL_RATE_BURST = 60;
const OPENSHELL_RATE_PER_SECOND = 30;

export function registerOpenShellRuntimeAudit(
  app: FastifyInstance,
  options: OpenShellRuntimeAuditOptions,
) {
  const authorization = /^authorization=(Bearer [A-Za-z0-9_-]{43})\n?$/.exec(options.headers)?.[1];
  if (authorization === undefined) {
    throw new Error("The OpenShell audit exporter headers file is invalid.");
  }
  const expected = Buffer.from(authorization);
  const decode = createOpenShellAuditDecoder();
  const protobuf = "application/x-protobuf";
  const privateApp = ensurePrivateRuntimeAuditApp(app);
  const rateLimit = new RequestRateLimiter(OPENSHELL_RATE_BURST, OPENSHELL_RATE_PER_SECOND);
  // Asynchronous exports share the API pool with synchronous requests. Admit at most one
  // batch at a time so exporter traffic alone cannot fill a multi-connection pool.
  let active: { request: FastifyRequest; writing: boolean } | undefined;
  // OpenShell retries a refused batch, then drops it. Say what was lost: counts, the Sandbox ID
  // and a reason code only, never record contents.
  const rejected = (fields: {
    readonly status: number;
    readonly reason: string;
    readonly records?: number | undefined;
    readonly sandboxId?: string | undefined;
  }) => app.log.warn({ event: "openshell_audit.batch_rejected", ...fields });
  privateApp.register(async (receiver) => {
    receiver.addHook("onError", async (_request, _reply, error) => {
      // The body parser rejects these requests before the batch handler runs.
      if (error.code?.startsWith("FST_ERR_CTP_")) {
        const { status, code } = requestFailure(error);
        rejected({ status, reason: code });
      }
    });
    receiver.setErrorHandler((error, request, reply) => {
      const mapped =
        error instanceof Error &&
        (error as { readonly code?: unknown }).code === "FST_ERR_CTP_INVALID_MEDIA_TYPE"
          ? failure(415, "UNSUPPORTED_MEDIA_TYPE", `Requests must use ${protobuf}.`)
          : requestFailure(error);
      if (mapped.code === "INTERNAL_ERROR") {
        app.log.error({
          event: "http.unexpected_error",
          requestId: request.id,
          method: request.method,
          route: request.routeOptions.url ?? "unmatched",
          status: mapped.status,
          code: mapped.code,
        });
      }
      canonicalFailure(reply, mapped);
    });
    receiver.removeAllContentTypeParsers();
    receiver.addContentTypeParser(
      protobuf,
      { parseAs: "buffer", bodyLimit: OPENSHELL_AUDIT_BYTES },
      (_request, body, done) => done(null, body),
    );
    receiver.post<{ Body: Buffer }>(
      "/internal/openshell-audit/v1/logs",
      {
        onRequest: async (request, reply) => {
          const supplied = Buffer.from(request.headers.authorization ?? "");
          if (supplied.length !== expected.length || !timingSafeEqual(expected, supplied)) {
            rejected({ status: 401, reason: "unauthenticated" });
            throw failure(401, "UNAUTHENTICATED", "An OpenShell exporter credential is required.");
          }
          const retryAfter = rateLimit.consume("openshell");
          if (retryAfter !== undefined) {
            reply.header("retry-after", String(retryAfter));
            rejected({ status: 429, reason: "RATE_LIMITED" });
            throw failure(
              429,
              "RATE_LIMITED",
              "Too many OpenShell audit requests. Wait before retrying.",
            );
          }
          if (active !== undefined) {
            rejected({ status: 503, reason: "receiver_busy" });
            throw failure(503, "DEPENDENCY_UNAVAILABLE", "The OpenShell audit receiver is busy.");
          }
          const batch = { request, writing: false };
          active = batch;
          const release = () => {
            if (active === batch && !batch.writing) {
              active = undefined;
            }
          };
          reply.raw.once("finish", release);
          reply.raw.once("close", release);
        },
      },
      async (request, reply) => {
        let batch;
        try {
          batch = decode(request.body);
        } catch (error) {
          rejected({
            status: 400,
            ...(error instanceof OpenShellAuditBatchError
              ? { reason: error.reason, records: error.records, sandboxId: error.sandboxId }
              : { reason: "invalid_batch" }),
          });
          throw failure(400, "INVALID_REQUEST", "The OpenShell audit batch is invalid.");
        }
        const { sandboxId, records, observations } = batch;
        let bound = true;
        if (sandboxId !== undefined && observations.length > 0) {
          if (active?.request !== request) {
            return;
          }
          // A disconnected exporter cannot start another batch while this append still runs.
          active.writing = true;
          try {
            bound = await options.writer.appendSandboxRuntimeAudit(
              sandboxId,
              (installationId, owner) =>
                observations.map((event) =>
                  auditEvidence(installationId, { ...owner, runtimeSource: "openshell" }, event),
                ),
            );
          } catch (error) {
            // At 75 % of the audit storage limit the OpenShell tier refuses the batch (503).
            // OpenShell retries, then drops it and reports the loss in a later batch.
            const mapped = requestFailure(error);
            const reason =
              error instanceof AuditAppendUnavailableError && error.reasonCode !== undefined
                ? error.reasonCode
                : mapped.code;
            rejected({ status: mapped.status, reason, records, sandboxId });
            throw error;
          } finally {
            active = undefined;
          }
          if (!bound) {
            // Accepted so OpenShell does not retry: no Agent revision owns this Sandbox now.
            app.log.warn({
              event: "openshell_audit.sandbox_unbound",
              sandboxId,
              records: observations.length,
            });
          }
        }
        if (bound && batch.dropped > 0 && sandboxId !== undefined) {
          app.log.warn({
            event: "openshell_audit.records_dropped",
            sandboxId,
            dropped: batch.dropped,
            since: new Date(batch.droppedSince ?? 0).toISOString(),
          });
        }
        // An empty protobuf ExportLogsServiceResponse acknowledges the batch.
        return reply.type(protobuf).send(Buffer.alloc(0));
      },
    );
  });
}
