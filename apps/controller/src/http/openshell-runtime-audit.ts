import { timingSafeEqual } from "node:crypto";

import { AuditAppendUnavailableError, type PostgresPlatformState } from "@openclaw-enterprise/occ";
import type { FastifyInstance, FastifyRequest } from "fastify";

import {
  createOpenShellAuditDecoder,
  OPENSHELL_AUDIT_BYTES,
  OpenShellAuditBatchError,
} from "./openshell-network-audit.ts";
import { failure, requestFailure } from "./errors.ts";
import { auditEvidence, ensurePrivateRuntimeAuditApp } from "./runtime-audit.ts";

export interface OpenShellRuntimeAuditOptions {
  readonly headers: string;
  readonly writer: Pick<PostgresPlatformState, "appendSandboxRuntimeAudit">;
}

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
    receiver.removeAllContentTypeParsers();
    receiver.addContentTypeParser(
      protobuf,
      { parseAs: "buffer", bodyLimit: OPENSHELL_AUDIT_BYTES },
      (_request, body, done) => done(null, body),
    );
    receiver.post<{ Body: Buffer }>(
      "/internal/openshell-audit/v1/logs",
      {
        bodyLimit: OPENSHELL_AUDIT_BYTES,
        onRequest: async (request, reply) => {
          const supplied = Buffer.from(request.headers.authorization ?? "");
          if (supplied.length !== expected.length || !timingSafeEqual(expected, supplied)) {
            rejected({ status: 401, reason: "unauthenticated" });
            throw failure(401, "UNAUTHENTICATED", "An OpenShell exporter credential is required.");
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
        if (batch.dropped > 0) {
          app.log.warn({
            event: "openshell_audit.records_dropped",
            sandboxId,
            dropped: batch.dropped,
            since: new Date(batch.droppedSince ?? 0).toISOString(),
          });
        }
        if (sandboxId !== undefined && observations.length > 0) {
          if (active?.request !== request) {
            return;
          }
          // A disconnected exporter cannot start another batch while this append still runs.
          active.writing = true;
          let bound;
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
        // An empty protobuf ExportLogsServiceResponse acknowledges the batch.
        return reply.type(protobuf).send(Buffer.alloc(0));
      },
    );
  });
}
