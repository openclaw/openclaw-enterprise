import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:https";

import { AuditEventFactory, verifyRuntimeAuditReplay } from "@openclaw-enterprise/audit";
import {
  RuntimeAuditObservationSchema,
  type RuntimeAuditObservation,
  type RuntimeAuditSource,
} from "@openclaw-enterprise/contracts";
import type { GatewayRuntimeAuditGrant, PostgresPlatformState } from "@openclaw-enterprise/occ";
import Fastify, { type FastifyInstance, type FastifyReply } from "fastify";
import { Type, type Static } from "typebox";
import { Check } from "typebox/value";

import { canonicalFailure, failure, requestFailure, unstorableTextFailure } from "./errors.ts";
import { RequestRateLimiter } from "./request-rate-limiter.ts";

type RuntimeGrant = Omit<GatewayRuntimeAuditGrant, "runtimeSource"> & {
  runtimeSource: RuntimeAuditSource;
};
type Collection = "off" | "none" | "async" | "require_ack";
type GatewayObservation = Static<typeof RuntimeAuditObservationSchema>;

export interface GatewayRuntimeAuditWriter {
  readonly state: Pick<
    PostgresPlatformState,
    "appendGatewayRuntimeAudit" | "appendGatewayRuntimeAuditReplay"
  >;
  readonly collection: (admission: string | undefined) => Collection;
}

// Only Gateway observations pass this schema. Network and Repository policy
// records have their own producers and do not go through this listener.
const observationKind = {
  "openclaw.runtime.session.started": "runtime",
  "openclaw.runtime.session.ended": "runtime",
  "openclaw.runtime.turn.started": "runtime",
  "openclaw.runtime.turn.completed": "runtime",
  "openclaw.runtime.model_call.started": "runtime",
  "openclaw.runtime.model_call.completed": "runtime",
  "openclaw.runtime.model_attempt.observed": "runtime",
  "openclaw.runtime.model_response.observed": "runtime",
  "openclaw.runtime.model_error.observed": "runtime",
  "openclaw.runtime.tool_call.requested": "tool",
  "openclaw.runtime.policy.decided": "tool",
  "openclaw.runtime.approval.requested": "tool",
  "openclaw.runtime.approval.resolved": "tool",
  "openclaw.runtime.tool_attempt.started": "tool",
  "openclaw.runtime.tool_attempt.completed": "tool",
  "openclaw.runtime.tool_content.linked": "tool",
  "openclaw.runtime.tool_attempt.admitted": "admission",
} satisfies Record<GatewayObservation["action"], "runtime" | "tool" | "admission">;

const MIN_OCCURRED_AT_MS = Date.UTC(2020, 0, 1);
const MAX_ACTIVE_INGEST = 16;
const INGEST_RATE_BURST = 120;
const INGEST_RATE_PER_SECOND = 120;

const ReplayEnvelopeSchema = Type.Object(
  {
    version: Type.Literal(1),
    revisionId: Type.String({ maxLength: 200 }),
    source: Type.Enum(["openclaw", "codex"]),
    endpoint: Type.String({ maxLength: 2048 }),
    body: Type.String({ maxLength: 4096 }),
    verifier: Type.String({ pattern: "^[A-Za-z0-9_-]{43}$" }),
    signature: Type.String({ pattern: "^[A-Za-z0-9_-]{86}$" }),
  },
  { additionalProperties: false },
);

type ReplayEnvelope = Static<typeof ReplayEnvelopeSchema>;

function parseReplayEnvelope(value: unknown): ReplayEnvelope {
  if (
    unstorableTextFailure("body", value) !== undefined ||
    !Check(ReplayEnvelopeSchema, value) ||
    Buffer.byteLength(value.body) > 4096
  ) {
    throw failure(400, "INVALID_REQUEST", "The runtime audit replay is invalid.");
  }
  return value;
}

function credentialDigest(authorization: string | undefined): string {
  const token = authorization?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1];
  if (token === undefined) {
    throw failure(401, "UNAUTHENTICATED", "A runtime audit credential is required.");
  }
  return createHash("sha256").update(token).digest("hex");
}

function parseObservation(body: unknown): GatewayObservation {
  if (
    unstorableTextFailure("body", body) !== undefined ||
    !Check(RuntimeAuditObservationSchema, body)
  ) {
    throw failure(400, "INVALID_REQUEST", "The runtime audit event is invalid.");
  }
  const time = new Date(body.occurredAt);
  if (
    !Number.isFinite(time.getTime()) ||
    time.toISOString() !== body.occurredAt ||
    time.getTime() < MIN_OCCURRED_AT_MS ||
    time.getTime() > Date.now() + 60_000
  ) {
    throw failure(400, "INVALID_REQUEST", "The runtime audit timestamp is invalid.");
  }
  return body;
}

// Separate each producer's IDs so a producer cannot reserve an ID for another revision.
function auditId(installationId: string, grant: RuntimeGrant, eventId: string): string {
  const digest = createHash("sha256")
    .update(JSON.stringify([installationId, grant.agentRevisionId, grant.runtimeSource, eventId]))
    .digest("hex");
  const variant = ((Number.parseInt(digest[16]!, 16) & 3) | 8).toString(16);
  return `aud_${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-${variant}${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}

function eventOutcome(event: RuntimeAuditObservation) {
  if ("decision" in event) {
    if (event.decision === "deny") {
      return "denied";
    }
    if (
      event.decision === "expired" ||
      event.decision === "cancelled" ||
      event.decision === "unavailable"
    ) {
      return "failure";
    }
  }
  if (event.action === "openclaw.runtime.model_attempt.observed") {
    // HTTP headers describe this request only. The turn has its own result.
    return event.failureCode !== undefined || event.httpStatus! >= 400 ? "failure" : "success";
  }
  if (event.action === "openclaw.runtime.model_error.observed") {
    return "failure";
  }
  if (!("outcome" in event) || event.outcome === "succeeded") {
    return "success";
  }
  return event.outcome === "blocked" ? "denied" : "failure";
}

function checkSourceRole(grant: GatewayRuntimeAuditGrant, event: RuntimeAuditObservation) {
  if (
    ("policy" in event &&
      ((event.policy === "codex_guardian" && grant.runtimeSource !== "codex") ||
        (event.policy === "exec_policy" && grant.runtimeSource !== "openclaw"))) ||
    ("observedBy" in event &&
      event.observedBy === "managed_mcp" &&
      grant.runtimeSource !== "openclaw") ||
    ("reviewerType" in event &&
      event.reviewerType === "auto" &&
      (event.observedBy !== "runtime" ||
        (grant.runtimeSource === "codex" && event.reviewTrigger !== "unavailable")))
  ) {
    throw failure(403, "FORBIDDEN", "The runtime source cannot report this review.");
  }
  if (
    ((event.action === "openclaw.runtime.model_response.observed" ||
      event.action === "openclaw.runtime.model_attempt.observed" ||
      event.action === "openclaw.runtime.model_call.started") &&
      (grant.runtimeSource === "codex") !== (event.provider === "codex")) ||
    ((event.action === "openclaw.runtime.model_error.observed" ||
      event.action === "openclaw.runtime.model_call.completed") &&
      (grant.runtimeSource !== "openclaw" || event.provider === "codex"))
  ) {
    throw failure(403, "FORBIDDEN", "The runtime source cannot report this model event.");
  }
  if (
    (event.action === "openclaw.runtime.model_attempt.observed" ||
      event.action === "openclaw.runtime.model_call.started") &&
    event.provider === "codex" &&
    !/^[0-9a-f]{64}$/u.test(event.modelCallId)
  ) {
    throw failure(400, "INVALID_REQUEST", "The Codex model call ID is invalid.");
  }
}

export function auditEvidence(
  installationId: string,
  grant: RuntimeGrant,
  event: RuntimeAuditObservation,
) {
  const { action, eventId, occurredAt, ...details } = event;
  // Repeated trace exports and queue retries refer to the same HTTP attempt.
  const identity =
    event.action === "openclaw.runtime.model_attempt.observed" ? event.modelAttemptId : eventId;
  const factory = new AuditEventFactory({
    clock: () => occurredAt,
    idGenerator: () => auditId(installationId, grant, identity),
  });
  const evidence = factory.create({
    installationId,
    namespaceId: grant.namespaceId,
    kind: "runtime_activity",
    source: grant.runtimeSource,
    action,
    actor: { unresolved: true },
    resource: {
      kind: "agent",
      id: grant.agentId,
      namespaceId: grant.namespaceId,
    },
    outcome: eventOutcome(event),
    details: {
      ...details,
      agentRevisionId: grant.agentRevisionId,
      runtimeSource: grant.runtimeSource,
    },
  });
  // A redacted identifier cannot link this observation to the correct execution.
  if (Object.entries(details).some(([key, value]) => evidence.details?.[key] !== value)) {
    throw failure(400, "INVALID_REQUEST", "The runtime audit metadata is invalid.");
  }
  return evidence;
}

function gatewayAuditEvidence(
  installationId: string,
  grant: GatewayRuntimeAuditGrant,
  collection: Collection,
  body: unknown,
) {
  const event = parseObservation(body);
  checkSourceRole(grant, event);
  const kind = observationKind[event.action];
  if (
    collection === "off" ||
    (collection === "none" && kind !== "runtime") ||
    (collection === "async" && kind === "admission")
  ) {
    throw failure(403, "FORBIDDEN", "The revision cannot report this runtime audit event.");
  }
  return auditEvidence(installationId, grant, event);
}

const privateRuntimeAuditApps = new WeakMap<FastifyInstance, FastifyInstance>();

/** Dedicated Fastify instance for internal runtime-audit routes, isolated from public hooks. */
export function ensurePrivateRuntimeAuditApp(app: FastifyInstance): FastifyInstance {
  const existing = privateRuntimeAuditApps.get(app);
  if (existing !== undefined) {
    return existing;
  }
  const privateApp = Fastify({
    trustProxy: false,
    requestIdHeader: false,
    genReqId: () => `req_${randomUUID()}`,
  });
  privateApp.removeContentTypeParser("text/plain");
  privateApp.setNotFoundHandler((_request, reply) => {
    canonicalFailure(
      reply,
      failure(404, "NOT_FOUND", "The audit endpoint is unavailable on this listener."),
    );
  });
  privateApp.setErrorHandler((error, request, reply) => {
    const mapped = requestFailure(error);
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
  privateRuntimeAuditApps.set(app, privateApp);
  // Register onClose inside a child scope so privateApp closes before root State cleanup.
  void app.register(async (scope) => {
    scope.addHook("onClose", async () => {
      await privateApp.close();
    });
  });
  return privateApp;
}

export async function startGatewayRuntimeAuditListener(
  app: FastifyInstance,
  options: {
    readonly host: string;
    readonly port: number;
    readonly loadTls: () => Promise<{
      readonly key: Buffer;
      readonly cert: Buffer;
    }>;
    readonly onTlsReloadError: () => void;
  },
) {
  const privateApp = privateRuntimeAuditApps.get(app);
  if (privateApp === undefined) {
    throw new Error("Private runtime audit routes are not registered on this controller app.");
  }
  await privateApp.ready();
  let tls = await options.loadTls();
  const server = createServer(
    {
      ...tls,
      requestTimeout: 5_000,
      headersTimeout: 5_000,
      connectionsCheckingInterval: 1_000,
    },
    (request, response) => {
      if (request.method !== "POST" || !request.url || request.url.includes("?")) {
        response.writeHead(404).end();
        return;
      }
      privateApp.routing(request, response);
    },
  );
  server.setTimeout(5_000, (socket) => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  // Kubernetes replaces the mounted files when cert-manager renews the leaf.
  let refreshing = false;
  const refresh = setInterval(() => {
    if (refreshing) {
      return;
    }
    refreshing = true;
    void options
      .loadTls()
      .then((next) => {
        if (!next.key.equals(tls.key) || !next.cert.equals(tls.cert)) {
          server.setSecureContext(next);
          tls = next;
        }
      })
      .catch(options.onTlsReloadError)
      .finally(() => {
        refreshing = false;
      });
  }, 60_000).unref();
  server.once("close", () => clearInterval(refresh));
  return server;
}

export function registerGatewayRuntimeAudit(
  app: FastifyInstance,
  writer: GatewayRuntimeAuditWriter,
): void {
  const privateApp = ensurePrivateRuntimeAuditApp(app);
  const rateLimit = new RequestRateLimiter(INGEST_RATE_BURST, INGEST_RATE_PER_SECOND);
  let activeIngest = 0;

  async function withIngestGuard<T>(
    digest: string,
    reply: FastifyReply,
    work: () => Promise<T>,
  ): Promise<T> {
    const retryAfter = rateLimit.consume(digest);
    if (retryAfter !== undefined) {
      reply.header("retry-after", String(retryAfter));
      throw failure(429, "RATE_LIMITED", "Too many runtime audit requests. Wait before retrying.");
    }
    if (activeIngest >= MAX_ACTIVE_INGEST) {
      throw failure(503, "DEPENDENCY_UNAVAILABLE", "Runtime audit ingestion is busy.");
    }
    activeIngest += 1;
    try {
      return await work();
    } finally {
      activeIngest -= 1;
    }
  }

  privateApp.post("/internal/runtime-audit", { bodyLimit: 4096 }, async (request, reply) => {
    const digest = credentialDigest(request.headers.authorization);
    const saved = await withIngestGuard(digest, reply, () =>
      writer.state.appendGatewayRuntimeAudit(digest, (installationId, grant, admission) => {
        if (request.headers["x-openclaw-runtime-audit-source"] !== grant.runtimeSource) {
          throw failure(
            403,
            "FORBIDDEN",
            "The runtime audit credential does not match the source.",
          );
        }
        return gatewayAuditEvidence(
          installationId,
          grant,
          writer.collection(admission),
          request.body,
        );
      }),
    );
    if (!saved) {
      throw failure(401, "UNAUTHENTICATED", "A runtime audit credential is required.");
    }
    return reply.code(204).send();
  });
  privateApp.post(
    "/internal/runtime-audit/replay",
    { bodyLimit: 16 * 1024 },
    async (request, reply) => {
      const digest = credentialDigest(request.headers.authorization);
      const saved = await withIngestGuard(digest, reply, () => {
        const replay = parseReplayEnvelope(request.body);
        const sourceHeader = request.headers["x-openclaw-runtime-audit-source"];
        return writer.state.appendGatewayRuntimeAuditReplay(
          digest,
          typeof sourceHeader === "string" ? sourceHeader : undefined,
          replay,
          () => verifyRuntimeAuditReplay(replay, replay.verifier, replay.signature),
          (installationId, original, admission) => {
            let decoded: unknown;
            try {
              decoded = JSON.parse(replay.body);
            } catch {
              throw failure(400, "INVALID_REQUEST", "The runtime audit event is invalid.");
            }
            return gatewayAuditEvidence(
              installationId,
              original,
              writer.collection(admission),
              decoded,
            );
          },
        );
      });
      if (saved === "unauthenticated") {
        throw failure(401, "UNAUTHENTICATED", "A runtime audit credential is required.");
      }
      if (saved === "forbidden") {
        throw failure(403, "FORBIDDEN", "The runtime audit replay is invalid.");
      }
      return reply.code(204).send();
    },
  );
}
