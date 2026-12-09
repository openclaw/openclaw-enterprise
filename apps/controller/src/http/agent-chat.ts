import { match } from "ts-pattern";
import { createHash } from "node:crypto";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { once } from "node:events";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { AuditEventFactory, AuditSink } from "@openclaw-enterprise/audit";
import type { AuditEvent, AuditContentKind } from "@openclaw-enterprise/contracts";
import { ProtectedChatOutput } from "./protected-chat-output.ts";
import { AgentChatAccessUnavailableError, type OpenClawController } from "@openclaw-enterprise/occ";
import type { AdmittedCaller } from "../admission/admission-verifier.ts";
import type { RequestContext } from "./types.ts";
import { dependencyUnavailable, failure, requestFailure } from "./errors.ts";

export const AGENT_CHAT_BODY_LIMIT = 20 * 1024 * 1024;

/** Read only a completion's first top-level identity. Never retain response content. */
function completionIdentityHash(streaming: boolean) {
  const tokens = streaming ? ["data:", "{", '"id"', ":", '"'] : ["{", '"id"', ":", '"'];
  let token = 0;
  let offset = 0;
  let candidate = "";
  let observed = 0;
  let ended = false;

  return (chunk: Uint8Array): string | undefined => {
    if (ended) {
      return undefined;
    }
    for (const byte of chunk) {
      if (++observed > 512) {
        ended = true;
        return undefined;
      }
      const character = String.fromCharCode(byte);
      if (token < tokens.length) {
        if (offset === 0 && (byte === 0x09 || byte === 0x0a || byte === 0x0d || byte === 0x20)) {
          continue;
        }
        const current = tokens[token]!;
        if (character !== current[offset]) {
          ended = true;
          return undefined;
        }
        if (++offset === current.length) {
          token++;
          offset = 0;
        }
        continue;
      }
      if (character === '"') {
        ended = true;
        return candidate.length > 0
          ? createHash("sha256").update(`audit-chat-completion-v1:${candidate}`).digest("hex")
          : undefined;
      }
      if (candidate.length >= 256 || byte < 0x21 || byte > 0x7e || character === "\\") {
        ended = true;
        return undefined;
      }
      candidate += character;
    }
    return undefined;
  };
}

/** Checks request-level chat input rules that must fail with 400 before Agent resolution. */
export function validateChatRequestInputs(request: FastifyRequest): Error | undefined {
  if (Object.keys(request.headers).some((name) => name.startsWith("x-openclaw-"))) {
    return failure(400, "INVALID_REQUEST", "Native routing and authority headers are reserved.");
  }
  const body = request.body as Record<string, unknown> | undefined;
  if (
    body?.user !== undefined &&
    (typeof body.user !== "string" ||
      Buffer.byteLength(body.user, "utf8") < 1 ||
      Buffer.byteLength(body.user, "utf8") > 128)
  ) {
    return failure(
      400,
      "INVALID_REQUEST",
      "The conversation label must contain 1–128 UTF-8 bytes.",
    );
  }
  return undefined;
}

interface AgentChatOptions {
  readonly installationId: string;
  readonly factory: AuditEventFactory;
  readonly auditSink: AuditSink;
  readonly controller: OpenClawController;
  readonly request: FastifyRequest;
  readonly reply: FastifyReply;
  readonly context?: RequestContext;
  readonly admission: AdmittedCaller;
  readonly gatewayApiKey: (() => Promise<string>) | undefined;
  readonly initialAdmission?: () => Promise<{
    readonly context: RequestContext;
    readonly selection?: Awaited<ReturnType<OpenClawController["resolveAgentChat"]>>;
  }>;
  readonly recheckAdmission: (
    actorId: string,
  ) => Promise<Awaited<ReturnType<OpenClawController["resolveAgentChat"]>>>;
  readonly permissionCheckUnavailable: () => void;
  readonly auditFailure: (error: unknown) => void;
  readonly observeContent?: (
    event: AuditEvent,
    items: readonly {
      kind: AuditContentKind;
      value: unknown;
      available?: boolean;
      partial?: boolean;
    }[],
  ) => boolean;
  readonly captureMaximum?: (namespaceId: string) => number | undefined;
  readonly abort?: AbortController;
}

/** The wire response belongs to OpenClaw; OCC owns admission and the lifetime of its relay. */
export async function relayAgentChat(options: AgentChatOptions): Promise<void> {
  const { request, reply, controller, admission } = options;
  const abort = options.abort ?? new AbortController();
  let timedOut = false;
  let finished = false;
  let recheck: ReturnType<typeof setInterval> | undefined;
  let terminalAudit: (() => Promise<void>) | undefined;
  let result: "completed" | "interrupted" | "failed" = "interrupted";
  const recordTerminalAudit = async () => {
    const pendingAudit = terminalAudit;
    if (pendingAudit === undefined) {
      return;
    }
    terminalAudit = undefined;
    try {
      await pendingAudit();
    } catch (error) {
      options.auditFailure(error);
    }
  };
  const disconnect = () => {
    if (!finished) {
      abort.abort(failure(502, "BAD_GATEWAY", "The caller disconnected."));
    }
  };
  request.raw.once("aborted", disconnect);
  reply.raw.once("close", disconnect);
  const totalDeadline = setTimeout(() => {
    timedOut = true;
    abort.abort(failure(504, "GATEWAY_TIMEOUT", "The Agent request deadline expired."));
  }, 600_000);
  const cancelled = new Promise<never>((_, reject) => {
    if (abort.signal.aborted) {
      reject(abort.signal.reason);
      return;
    }
    abort.signal.addEventListener("abort", () => reject(abort.signal.reason), { once: true });
  });
  // The signal can fire before the first dependency returns; retain its rejection owner.
  void cancelled.catch(() => {});
  const current = <T>(work: Promise<T>): Promise<T> => Promise.race([work, cancelled]);
  if (request.raw.aborted || reply.raw.destroyed) {
    disconnect();
  }
  try {
    let checkUnavailable = false;
    function unavailable() {
      checkUnavailable = true;
      options.permissionCheckUnavailable();
    }
    let context = options.context;
    let initialSelection: Awaited<ReturnType<OpenClawController["resolveAgentChat"]>> | undefined;
    if (context === undefined) {
      if (options.initialAdmission === undefined) {
        throw dependencyUnavailable();
      }
      const admitted = await current(options.initialAdmission()).catch((error: unknown) => {
        if (
          error instanceof AgentChatAccessUnavailableError ||
          (!abort.signal.aborted && requestFailure(error).status >= 500)
        ) {
          unavailable();
        }
        throw error;
      });
      context = admitted.context;
      initialSelection = admitted.selection;
    }
    const inputError = validateChatRequestInputs(request);
    if (inputError !== undefined) {
      throw inputError;
    }
    const body = request.body as Record<string, unknown>;
    const { agentId } = request.params as { agentId: string };
    const selected =
      initialSelection ??
      (await current(
        controller.withReadContext(() =>
          controller.resolveAgentChat(
            context.actorId,
            agentId,
            admission.admittedScope.namespaceId,
          ),
        ),
      ).catch((error: unknown) => {
        if (
          error instanceof AgentChatAccessUnavailableError ||
          (!abort.signal.aborted && requestFailure(error).status >= 500)
        ) {
          unavailable();
        }
        throw error;
      }));
    const endpoint = match(selected.endpoint)
      .with({ status: "unsupported" }, () => {
        throw failure(
          501,
          "NOT_IMPLEMENTED",
          "The selected Compute Driver does not support HTTP chat for this Agent.",
        );
      })
      .with({ status: "disabled" }, { status: "unavailable" }, () => {
        throw failure(
          503,
          "DEPENDENCY_UNAVAILABLE",
          "The Agent HTTP chat endpoint is unavailable or disabled.",
        );
      })
      .with({ status: "available" }, (endpoint) => endpoint)
      .exhaustive();
    const { agent, revision } = selected;
    if (revision === undefined) {
      throw dependencyUnavailable();
    }
    const principalKind = admission.method === "api_key" ? "service_principal" : "principal";
    const upstreamBody: Record<string, unknown> = { ...body, model: endpoint.model };
    if (typeof body.user === "string") {
      upstreamBody.user = `occ-v1-${createHash("sha256")
        .update(
          JSON.stringify([
            options.installationId,
            agent.namespaceId,
            agent.id,
            principalKind,
            context.actorId,
            body.user,
          ]),
        )
        .digest("hex")}`;
    }
    const url = new URL(endpoint.url);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash) {
      throw dependencyUnavailable();
    }
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: body.stream === true ? "text/event-stream" : "application/json",
    };
    if (options.gatewayApiKey !== undefined) {
      const key = await current(options.gatewayApiKey());
      if (!key) {
        throw dependencyUnavailable();
      }
      headers["x-api-key"] = key;
    }
    const startedAt = new Date().toISOString();
    const messageCount = (body.messages as unknown[]).length;
    let completionIdHash: string | undefined;
    const maximum = options.captureMaximum?.(agent.namespaceId);
    const output = maximum === undefined ? undefined : new ProtectedChatOutput(maximum);
    let observedOutput: { available: boolean; value: unknown; partial?: boolean } = {
      available: false,
      value: undefined,
    };
    const audit = async (outcome: "admitted" | "completed" | "interrupted" | "failed") => {
      const event = options.factory.create({
        installationId: options.installationId,
        namespaceId: agent.namespaceId,
        kind: "mutation",
        source: "occ",
        actor: {
          principalId: context.actorId,
          kind: principalKind,
          issuer: context.issuer,
          subject: context.subject,
        },
        resource: { kind: "agent", id: agent.id, namespaceId: agent.namespaceId },
        authorization: {
          principalId: context.actorId,
          action: "operate",
          resource: { kind: "agent", id: agent.id, namespaceId: agent.namespaceId },
        },
        action: `openclaw.agents.chat.${outcome}`,
        outcome: outcome === "admitted" || outcome === "completed" ? "success" : "failure",
        requestId: request.id,
        ...(checkUnavailable ? { reasonCode: "PERMISSION_CHECK_UNAVAILABLE" } : {}),
        admissionDecisionId: context.admissionDecisionId,
        details: {
          revisionId: revision.id,
          authenticationMethod: admission.method,
          streaming: body.stream === true,
          messageCount,
          startedAt,
          ...(outcome === "admitted" ? {} : { finishedAt: new Date().toISOString() }),
          ...(outcome !== "admitted" && completionIdHash !== undefined ? { completionIdHash } : {}),
          ...(admission.method === "api_key" && admission.serviceKeyId !== undefined
            ? { actorServiceKeyId: admission.serviceKeyId }
            : {}),
          executionOutcome: outcome === "interrupted" ? "uncertain" : outcome,
        },
      });
      const item =
        outcome === "admitted"
          ? { kind: "http_message_list" as const, value: body.messages }
          : {
              kind: "message_output" as const,
              ...(outcome === "completed"
                ? observedOutput
                : { available: false, value: undefined }),
            };
      if (options.observeContent?.(event, [item])) {
        return;
      }
      await options.auditSink.append(event);
    };
    if (abort.signal.aborted) {
      throw abort.signal.reason;
    }
    try {
      await audit("admitted");
    } catch (error) {
      options.auditFailure(error);
    }
    terminalAudit = () => audit(result);
    if (abort.signal.aborted) {
      throw abort.signal.reason;
    }
    let inFlightCheck: Promise<void> | undefined;
    const verifyCurrentAdmission = (): Promise<void> => {
      if (inFlightCheck !== undefined) {
        return inFlightCheck;
      }
      const deadline = setTimeout(() => {
        // A disconnect or another deadline can interrupt the relay before this check expires.
        if (!abort.signal.aborted) {
          unavailable();
          abort.abort();
        }
      }, 5_000);
      inFlightCheck = (async () => {
        const latest = await current(options.recheckAdmission(context.actorId)).catch(
          (error: unknown) => {
            if (
              error instanceof AgentChatAccessUnavailableError ||
              (!abort.signal.aborted && requestFailure(error).status >= 500)
            ) {
              unavailable();
            }
            throw error;
          },
        );
        if (latest.endpoint.status !== "available" || latest.revision?.id !== revision.id) {
          throw dependencyUnavailable();
        }
      })().finally(() => {
        clearTimeout(deadline);
        inFlightCheck = undefined;
      });
      return inFlightCheck;
    };
    recheck = setInterval(() => {
      if (!abort.signal.aborted) {
        void verifyCurrentAdmission().catch(() => abort.abort());
      }
    }, 25_000);
    try {
      const response = await new Promise<IncomingMessage>((resolve, reject) => {
        const upstream = (url.protocol === "https:" ? httpsRequest : httpRequest)(
          url,
          {
            method: "POST",
            headers,
            signal: abort.signal,
          },
          resolve,
        );
        const connectionDeadline = setTimeout(() => {
          timedOut = true;
          abort.abort();
        }, 10_000);
        upstream.once("socket", (socket) => {
          if (!socket.connecting) {
            clearTimeout(connectionDeadline);
          } else {
            socket.once(url.protocol === "https:" ? "secureConnect" : "connect", () =>
              clearTimeout(connectionDeadline),
            );
          }
        });
        upstream.once("close", () => clearTimeout(connectionDeadline));
        upstream.once("error", reject);
        upstream.end(JSON.stringify(upstreamBody));
      });
      // Never follow redirects, and never expose an infrastructure redirect location.
      if ((response.statusCode ?? 502) >= 300 && (response.statusCode ?? 502) < 400) {
        response.destroy();
        throw failure(502, "BAD_GATEWAY", "The Agent returned an unexpected redirect.");
      }
      for (const [name, value] of Object.entries(reply.getHeaders())) {
        if (value !== undefined) {
          reply.raw.setHeader(name, value);
        }
      }
      reply.hijack();
      reply.raw.statusCode = response.statusCode ?? 502;
      for (const [name, value] of Object.entries(response.headers)) {
        if (
          value !== undefined &&
          (name === "content-type" ||
            name === "retry-after" ||
            /^x-ratelimit-(limit|remaining|reset)-(requests|tokens)$/.test(name))
        ) {
          reply.raw.setHeader(name, value);
        }
      }
      reply.raw.setHeader("cache-control", "no-store");
      reply.raw.flushHeaders();
      const streaming = body.stream === true && response.statusCode === 200;
      const contentType = response.headers["content-type"];
      const observeIdentity =
        response.statusCode === 200 &&
        typeof contentType === "string" &&
        contentType.toLowerCase().startsWith(streaming ? "text/event-stream" : "application/json")
          ? completionIdentityHash(streaming)
          : undefined;
      let pending: Buffer = Buffer.alloc(0);
      let eventPrefix = "";
      let nativeStreamError = false;
      for await (const chunk of response) {
        output?.push(chunk);
        if (abort.signal.aborted) {
          throw dependencyUnavailable();
        }
        completionIdHash ??= observeIdentity?.(chunk);
        if (body.stream === true) {
          const text = String(chunk);
          // Native SSE errors also end with [DONE]. Observe only each line's bounded
          // prefix so a failed turn is not audited as success, without retaining content.
          for (const line of text.split(/(?<=\n)/u)) {
            eventPrefix = (eventPrefix + line).slice(0, 256);
            if (line.endsWith("\n")) {
              nativeStreamError ||= /^data:\s*\{\s*"error"\s*:/u.test(eventPrefix);
              eventPrefix = "";
            }
          }
        }
        // Retain only the terminal suffix. A truncated upstream response must not
        // release a native success terminator before its HTTP body finishes cleanly.
        const bytes = streaming ? Buffer.concat([pending, chunk]) : chunk;
        const boundary = streaming ? Math.max(0, bytes.length - 128) : bytes.length;
        pending = streaming ? bytes.subarray(boundary) : Buffer.alloc(0);
        if (boundary > 0 && !reply.raw.write(bytes.subarray(0, boundary))) {
          await once(reply.raw, "drain", { signal: abort.signal });
        }
      }
      if (
        abort.signal.aborted ||
        (streaming && !/^data:\s*\[DONE\]\r?$/mu.test(pending.toString("utf8")))
      ) {
        throw dependencyUnavailable();
      }
      // A periodic check can predate body completion. Let it settle and clear its
      // owner, then run a fresh check before releasing the retained terminal bytes.
      if (inFlightCheck !== undefined) {
        await inFlightCheck;
      }
      await verifyCurrentAdmission();
      finished = true;
      result = response.statusCode === 200 && !nativeStreamError ? "completed" : "failed";
      if (result === "completed") {
        observedOutput = output?.finish(streaming) ?? observedOutput;
      }
      await recordTerminalAudit();
      reply.raw.end(pending);
    } catch {
      if (reply.raw.headersSent || reply.sent) {
        reply.raw.destroy();
      } else {
        throw failure(
          timedOut ? 504 : 502,
          timedOut ? "GATEWAY_TIMEOUT" : "BAD_GATEWAY",
          timedOut ? "The Agent request deadline expired." : "The Agent request was interrupted.",
        );
      }
    }
  } finally {
    clearTimeout(totalDeadline);
    clearInterval(recheck);
    request.raw.off("aborted", disconnect);
    reply.raw.off("close", disconnect);
    abort.abort();
    await recordTerminalAudit();
  }
}
