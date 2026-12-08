import type { AuditEventFactory, AuditSink } from "@openclaw-enterprise/audit";
import type {
  Agent,
  AgentRevision,
  AuthorizationEvidence,
  ComputeDriver,
  IAMDriver,
} from "@openclaw-enterprise/contracts";
import {
  NoActiveAgentRevisionError,
  QualifiedAuthorizationDeniedError,
  ResourceConflictError,
  type AuthorizationDeniedError,
  type OpenClawController,
  type NativeBrowserAccess,
} from "@openclaw-enterprise/occ";
import { isNonEmptyString } from "@openclaw-enterprise/utils";
import type { FastifyInstance, FastifyReply, FastifyRequest, FastifySchema } from "fastify";
import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import { AdmissionFailure, type AdmittedCaller } from "../admission/admission-verifier.ts";
import { hostnameMatchesSharedCookieDomain, type ControllerAuth } from "../auth/index.ts";
import {
  proxyNativeAdminWebSocket,
  proxyNativeAdminHttp as streamNativeAdminHttp,
  type NativeAdminProxyContext,
  type NativeAdminWebSocketCloseCause,
  type NativeAdminWebSocketCloseReason,
} from "../gateway/native-admin-proxy.ts";
import {
  deriveNativeAdminHost,
  nativeAdminBrowserChatTurnedOn,
  nativeAdminConfigurationSupported,
  nativeAdminGatewayHttpBase,
  nativeAdminTarget,
  normalizeNativeAdminDomain,
  type NativeAdminAccessConfig,
  type NativeAdminTarget,
} from "../gateway/native-admin.ts";
import {
  canonicalFailure,
  dependencyUnavailable,
  failure,
  isAuthorizationDenied,
  isDependencyUnavailable,
  requestFailure,
} from "./errors.ts";
import { GENERIC_DENIAL, NATIVE_ADMIN_DENIAL } from "./caller-denial.ts";
import { RequestRateLimiter } from "./request-rate-limiter.ts";
import { ensurePrivateRuntimeAuditApp } from "./runtime-audit.ts";
import type { RequestContext } from "./types.ts";
import { parse as parseDomain } from "tldts";
import {
  bridgeHeaders,
  browserCookie,
  browserSecret,
  browserSecretHash,
  hostCookie,
  landingPage,
  nativeAccessCookie,
  nativeChallengeCookie,
  nativeLandingPath,
  nativeRedemptionPath,
  redeemedPage,
  validBrowserSecret,
} from "./native-browser-bridge.ts";

interface NativeAdminOptions {
  readonly app: FastifyInstance;
  readonly installationId: string;
  readonly publicOrigin: string | undefined;
  readonly factory: AuditEventFactory;
  readonly getController: () => OpenClawController | undefined;
  readonly selectedIAMDriver: () => IAMDriver;
  readonly getContext: (request: FastifyRequest) => RequestContext | undefined;
  readonly getAdmission: (request: FastifyRequest) => AdmittedCaller | undefined;
  readonly auth: ControllerAuth;
  readonly nativeAdmin: NativeAdminAccessConfig | undefined;
  readonly nativeAdminGatewayApiKey: (() => Promise<string>) | undefined;
  readonly webSocketLeaseIntervalMs: number | undefined;
  readonly privateAutomationVerifier?: boolean;
  readonly auditSink: AuditSink;
}

interface NativeAdminProxyResolution {
  readonly mode: "admin" | "chat";
  readonly parentSessionId: string;
  readonly actorId: string;
  readonly actorIssuer: string;
  readonly actorSubject: string;
  readonly namespaceId: string;
  readonly agentId: string;
  readonly revisionId: string;
  readonly target: NativeAdminTarget;
  readonly gatewayBase: string;
  readonly trustedHeaders: Readonly<Record<string, string>>;
  readonly nativeSubject: string;
}

interface NativeAdminProxyDenial {
  readonly denied: true;
  readonly reason: NativeAdminWebSocketCloseReason;
  readonly actorId?: string;
  readonly actorIssuer?: string;
  readonly actorSubject?: string;
  readonly namespaceId?: string;
  readonly agentId?: string;
  readonly revisionId?: string;
  readonly host?: string;
  readonly actualAuthorizationDenied?: true;
  // The signed-in person has no platform identity, so no grant was checked: the JSON refusal
  // stays generic. It is decided before the host, so it tells nothing about the Agent.
  readonly unprovisioned?: true;
  // The caller's Agent access was established before its stopped or unsupported state was read.
  readonly accessEstablished?: true;
  readonly evidence?: AuthorizationEvidence;
  readonly authorization?: NonNullable<AuthorizationDeniedError["authorization"]>;
}

type NativeAdminProxyAdmission = NativeAdminProxyResolution | NativeAdminProxyDenial;
const NATIVE_ADMIN_PROXY_ADMISSION_TIMEOUT_MS = 5_000;
const NATIVE_ADMIN_WORK_DRAIN_MS = 5_000;
export const nativeAdminStatusOperation = {
  operationId: "getAgentNativeAdmin",
  method: "GET",
  path: "/namespaces/:namespaceId/agents/:agentId/native-admin",
  action: "openclaw.agents.native_admin.read",
  iamAction: "administer",
  resourceKind: "agent",
  authorizationTarget: "agent",
  summary: "Resolve native admin UI launch availability for one Agent",
  tags: ["Agents"],
} as const;
export const nativeAdminReturnOperation = {
  ...nativeAdminStatusOperation,
  operationId: "resolveAgentNativeAdminReturn",
  path: "/native-admin/return/:agentKey",
  action: "openclaw.agents.native_admin.return",
  summary: "Resolve an authorized Agent from a copied native chat link",
} as const;

const nativeAdminParamsSchema = {
  type: "object",
  additionalProperties: false,
  required: ["namespaceId", "agentId"],
  properties: {
    namespaceId: { type: "string", minLength: 1, maxLength: 200 },
    agentId: { type: "string", minLength: 1, maxLength: 200 },
  },
};
const nativeAdminMetaSchema = {
  type: "object",
  additionalProperties: false,
  required: ["requestId"],
  properties: { requestId: { type: "string" } },
};
const nativeAdminErrorSchema = { $ref: "ErrorResponse#" };
const nativeAdminStatusDataSchema = {
  type: "object",
  additionalProperties: false,
  required: ["status"],
  properties: {
    status: {
      type: "string",
      enum: ["available", "disabled", "stopped", "unavailable", "unsupported"],
    },
    host: { type: "string" },
    origin: { type: "string", format: "uri" },
    activeRevisionId: { type: "string" },
    url: { type: "string", format: "uri" },
    sessionMode: { type: "string", enum: ["shared-cookie", "host-only-exchange"] },
    mode: { type: "string", enum: ["admin", "chat"] },
    reason: { type: "string", enum: ["not-enabled", "configuration", "compute"] },
  },
};
export const nativeAdminStatusSchema = {
  operationId: nativeAdminStatusOperation.operationId,
  summary: nativeAdminStatusOperation.summary,
  description:
    "Requires a human session with operate or administer permission on the exact Agent. Operate grants chat access; administer grants full native administration. Service API keys cannot launch or inspect native admin UI access.",
  tags: [...nativeAdminStatusOperation.tags],
  security: [{ sessionCookie: [] }],
  "x-openclaw-permissions": [
    { action: "operate", resourceKind: "agent", scope: "requested", condition: "native_chat" },
    {
      action: "administer",
      resourceKind: "agent",
      scope: "requested",
      condition: "native_admin_alternative",
    },
  ],
  params: nativeAdminParamsSchema,
  response: {
    200: {
      description: "OK",
      type: "object",
      additionalProperties: false,
      required: ["data", "meta"],
      properties: { data: nativeAdminStatusDataSchema, meta: nativeAdminMetaSchema },
    },
    401: { description: "Unauthorized", ...nativeAdminErrorSchema },
    403: { description: "Forbidden", ...nativeAdminErrorSchema },
    404: { description: "Not Found", ...nativeAdminErrorSchema },
    503: { description: "Service Unavailable", ...nativeAdminErrorSchema },
  },
};

export const nativeAdminReturnSchema = {
  operationId: nativeAdminReturnOperation.operationId,
  summary: nativeAdminReturnOperation.summary,
  description:
    "Requires a human session with operate or administer permission on the exact Agent. Operate grants chat access; administer grants full native administration. Unknown and inaccessible Agents both return 404. This lookup does not launch or start the Agent.",
  tags: [...nativeAdminReturnOperation.tags],
  security: [{ sessionCookie: [] }],
  "x-openclaw-permissions": [
    { action: "operate", resourceKind: "agent", scope: "requested", condition: "native_chat" },
    {
      action: "administer",
      resourceKind: "agent",
      scope: "requested",
      condition: "native_admin_alternative",
    },
  ],
  params: {
    type: "object",
    required: ["agentKey"],
    properties: { agentKey: { type: "string", pattern: "^[0-9a-f]{32}$" } },
  },
  response: {
    ...nativeAdminStatusSchema.response,
    200: {
      description: "OK",
      type: "object",
      required: ["data", "meta"],
      properties: { data: nativeAdminParamsSchema, meta: nativeAdminMetaSchema },
    },
    400: { description: "Invalid Agent key", ...nativeAdminErrorSchema },
    429: { description: "Too many requests; wait for Retry-After", ...nativeAdminErrorSchema },
  },
} as FastifySchema;

export function limitNativeAdminReturn(
  rateLimit: RequestRateLimiter,
  key: string,
  reply: FastifyReply,
) {
  const retryAfter = rateLimit.consume(key);
  if (retryAfter !== undefined) {
    reply.header("retry-after", String(retryAfter));
    throw failure(
      429,
      "NATIVE_ADMIN_RETURN_RATE_LIMITED",
      "Too many Agent return requests. Wait before retrying.",
    );
  }
}

function escapeHtml(value: string): string {
  return value.replaceAll(/[&<>"']/g, (character) => {
    switch (character) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}

// A top-level browser page load of the native root or a copied chat link. Link unfurlers and API
// clients send no Fetch Metadata, so they never qualify. Sec-Fetch-User is checked separately:
// Safari never sends it, and other browsers omit it on navigations without user activation.
function browserDocumentNavigation(request: FastifyRequest, pathname: string): boolean {
  return (
    request.method === "GET" &&
    /^\/(?:chat\/main(?:\/[A-Za-z0-9_-]+)?\/?)?$/.test(pathname) &&
    request.headers["sec-fetch-mode"] === "navigate" &&
    request.headers["sec-fetch-dest"] === "document" &&
    acceptsHtml(request.headers.accept)
  );
}

function userActivated(request: FastifyRequest): boolean {
  return request.headers["sec-fetch-user"] === "?1";
}

function sendNativeAdminHtmlRefusal(
  request: FastifyRequest,
  reply: FastifyReply,
  title: string,
  body: string,
  status = 403,
): void {
  reply
    .header("cache-control", "no-store")
    .header("content-type", "text/html; charset=utf-8")
    .header("x-content-type-options", "nosniff")
    .header("referrer-policy", "no-referrer")
    .header("x-request-id", request.id)
    .code(status)
    .type("text/html; charset=utf-8")
    .send(
      `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`,
    );
}

function acceptsHtml(accept: string | string[] | undefined): boolean {
  const header = Array.isArray(accept) ? accept.join(",") : accept;
  return (header ?? "").split(",").some((entry) => {
    const [mediaType, ...parameters] = entry.trim().toLowerCase().split(";");
    if (mediaType?.trim() !== "text/html") {
      return false;
    }
    const quality = parameters
      .map((parameter) => parameter.trim())
      .find((parameter) => parameter.startsWith("q="));
    return (
      quality === undefined ||
      (/^q=(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(quality) && Number(quality.slice(2)) > 0)
    );
  });
}

/** Bounds the once-per-revision Compute-owner mismatch warnings kept in memory. */
const MAX_LOGGED_COMPUTE_OWNER_MISMATCHES = 1024;

export const nativeAdminLaunchOperation = {
  ...nativeAdminStatusOperation,
  operationId: "launchAgentNativeAdmin",
  method: "POST",
  path: `${nativeAdminStatusOperation.path}/launch`,
  action: "openclaw.agents.native_admin.launch",
  summary: "Create a browser-bound native Agent launch",
} as const;
export const nativeAdminConfirmOperation = {
  ...nativeAdminLaunchOperation,
  operationId: "confirmAgentNativeAdmin",
  path: `${nativeAdminStatusOperation.path}/confirm`,
  action: "openclaw.agents.native_admin.confirm",
  summary: "Confirm a native Agent browser challenge",
} as const;
export function nativeAdminLaunchSchema(confirm: boolean): FastifySchema {
  return {
    operationId: confirm
      ? nativeAdminConfirmOperation.operationId
      : nativeAdminLaunchOperation.operationId,
    summary: confirm ? nativeAdminConfirmOperation.summary : nativeAdminLaunchOperation.summary,
    description: nativeAdminStatusSchema.description,
    tags: ["Agents"],
    security: [{ sessionCookie: [] }],
    "x-openclaw-permissions": nativeAdminStatusSchema["x-openclaw-permissions"],
    params: nativeAdminParamsSchema,
    headers: {
      type: "object",
      required: ["x-occ-session-key", "origin"],
      properties: {
        "x-occ-session-key": { type: "string", pattern: "^[A-Za-z0-9_-]{43}$" },
        origin: { type: "string" },
      },
    },
    body: confirm
      ? {
          type: "object",
          additionalProperties: false,
          required: ["intentId", "challenge"],
          properties: {
            intentId: { type: "string", format: "uuid" },
            challenge: { type: "string", pattern: "^[A-Za-z0-9_-]{43}$" },
          },
        }
      : { type: "object", additionalProperties: false, properties: {} },
    response: {
      200: {
        type: "object",
        required: ["data", "meta"],
        properties: {
          data: {
            type: "object",
            required: confirm
              ? ["intentId", "exchange", "redeemUrl"]
              : ["intentId", "origin", "landingUrl"],
            properties: {
              intentId: { type: "string" },
              origin: { type: "string" },
              landingUrl: { type: "string" },
              exchange: { type: "string" },
              redeemUrl: { type: "string" },
            },
          },
          meta: nativeAdminMetaSchema,
        },
      },
      400: { description: "Bad Request", ...nativeAdminErrorSchema },
      401: { description: "Unauthorized", ...nativeAdminErrorSchema },
      403: { description: "Forbidden", ...nativeAdminErrorSchema },
      404: { description: "Not Found", ...nativeAdminErrorSchema },
      409: { description: "Conflict", ...nativeAdminErrorSchema },
      413: { description: "Payload Too Large", ...nativeAdminErrorSchema },
      415: { description: "Unsupported Media Type", ...nativeAdminErrorSchema },
      503: { description: "Service Unavailable", ...nativeAdminErrorSchema },
    },
  } as FastifySchema;
}

/** Owns native-host admission, proxy sockets and their shutdown audits. */
export function createNativeAdminAccess(options: NativeAdminOptions) {
  const {
    app,
    installationId,
    publicOrigin,
    factory,
    getController,
    selectedIAMDriver,
    getContext,
    getAdmission,
  } = options;
  const exchangeMode = options.nativeAdmin?.sessionMode === "host-only-exchange";
  const nativeBrowser = options.auth?.nativeBrowser;
  const nativeAdminDomain = normalizeNativeAdminDomain(options.nativeAdmin?.domain);
  if (options.nativeAdmin?.enabled === true) {
    if (publicOrigin === undefined) {
      throw new Error("Native admin UI access requires OCC public origin configuration.");
    }
    if (new URL(publicOrigin).protocol !== "https:") {
      throw new Error("Native admin UI access requires an HTTPS public origin.");
    }
    if (nativeAdminDomain === undefined) {
      throw new Error("Native admin UI access requires an Agent domain.");
    }
    if (exchangeMode) {
      if (
        !nativeBrowser ||
        options.auth.humanProfile !== "guarded" ||
        !options.auth.oidcEnabled ||
        options.auth.googleEnabled ||
        options.auth.sharedCookieDomain !== undefined
      ) {
        throw new Error(
          "Native admin UI host-only exchange requires guarded OIDC sign-in without shared cookies or Google.",
        );
      }
      const consoleSite = parseDomain(new URL(publicOrigin).hostname, {
        allowPrivateDomains: true,
      }).domain;
      const agentSite = parseDomain(nativeAdminDomain, { allowPrivateDomains: true }).domain;
      if (!consoleSite || consoleSite !== agentSite) {
        throw new Error("Native admin UI host-only exchange requires same-site HTTPS origins.");
      }
    } else {
      const sharedCookieDomain = options.auth.sharedCookieDomain;
      if (
        sharedCookieDomain === undefined ||
        !hostnameMatchesSharedCookieDomain(new URL(publicOrigin).hostname, sharedCookieDomain)
      ) {
        throw new Error("Native admin UI access requires a shared cookie domain containing OCC.");
      }
      if (!hostnameMatchesSharedCookieDomain(nativeAdminDomain, sharedCookieDomain)) {
        throw new Error(
          "Native admin UI access requires an Agent domain inside the shared cookie domain.",
        );
      }
    }
    if (options.nativeAdminGatewayApiKey === undefined) {
      throw new Error("Native admin UI access requires a private gateway API key.");
    }
  }

  const nativeAdminSockets = new Set<Socket>();
  const httpAdmissionReasons = new WeakMap<
    FastifyRequest,
    NativeAdminWebSocketCloseReason | "admission_unavailable" | "denial_audit_failed"
  >();
  const nativeAdminPendingWork = new Set<Promise<unknown>>();
  let nativeAdminShuttingDown = false;
  // Status polls, proxied requests and WebSocket lease renewals all re-check ownership, and a
  // Compute-owner mismatch lasts until a new deployment: warn once per revision and owner pair.
  const loggedComputeOwnerMismatches = new Set<string>();

  function warnComputeOwnerMismatch(
    revision: Readonly<AgentRevision>,
    compute: Readonly<Pick<ComputeDriver, "id" | "implementation">>,
  ): void {
    const key = JSON.stringify([
      revision.namespaceId,
      revision.agentId,
      revision.id,
      compute.id,
      compute.implementation,
    ]);
    if (loggedComputeOwnerMismatches.has(key)) {
      return;
    }
    if (loggedComputeOwnerMismatches.size >= MAX_LOGGED_COMPUTE_OWNER_MISMATCHES) {
      // A Set iterates in insertion order: forget the oldest pair, not every live one.
      const [oldest] = loggedComputeOwnerMismatches;
      if (oldest !== undefined) {
        loggedComputeOwnerMismatches.delete(oldest);
      }
    }
    loggedComputeOwnerMismatches.add(key);
    app.log.warn(
      {
        event: "native_admin.compute_owner_mismatch",
        namespaceId: revision.namespaceId,
        agentId: revision.agentId,
        revisionId: revision.id,
        revisionCompute: {
          id: revision.compute.id,
          implementation: revision.compute.implementation,
        },
        selectedCompute: { id: compute.id, implementation: compute.implementation },
      },
      "Native admin UI is refused: the active revision was recorded under another Compute Driver. Select that Compute Driver again (same ID and implementation) to restore access; OCC does not move revisions between Compute Drivers.",
    );
  }

  function requireNativeAdminHumanSession(request: FastifyRequest, context: RequestContext) {
    const admitted = getAdmission(request);
    if (admitted?.method !== "session") {
      // Depends only on how the caller authenticated, so it discloses nothing about the Agent.
      throw failure(
        403,
        "FORBIDDEN",
        "Native admin UI requires a signed-in console session; service API keys cannot open it.",
      );
    }
    const session = admitted.session;
    if (session.userId !== context.subject || Date.parse(session.expiresAt) <= Date.now()) {
      throw failure(401, "UNAUTHENTICATED", "The caller did not provide valid credentials.");
    }
    return session;
  }

  async function appendNativeAdminSocketAudit(
    eventName: "connect" | "close",
    resolution: NativeAdminProxyResolution,
    socketEvent: {
      readonly connectionId: string;
      readonly closeReason?: NativeAdminWebSocketCloseReason;
    },
  ): Promise<void> {
    await options.auditSink.append(
      factory.create({
        installationId,
        namespaceId: resolution.namespaceId,
        kind: "mutation",
        source: "occ",
        actor: {
          principalId: resolution.actorId,
          issuer: resolution.actorIssuer,
          subject: resolution.actorSubject,
        },
        iamDriverId: selectedIAMDriver().id,
        authorization: {
          principalId: resolution.actorId,
          action: resolution.mode === "admin" ? "administer" : "operate",
          resource: {
            kind: "agent",
            id: resolution.agentId,
            namespaceId: resolution.namespaceId,
          },
        },
        action: `openclaw.agents.native_admin.websocket.${eventName}`,
        resource: {
          kind: "agent",
          id: resolution.agentId,
          namespaceId: resolution.namespaceId,
        },
        outcome: "success",
        details: {
          nativeAdmin: {
            event: eventName,
            connectionId: socketEvent.connectionId,
            ...(socketEvent.closeReason === undefined
              ? {}
              : { closeReason: socketEvent.closeReason }),
            parentSessionId: resolution.parentSessionId,
            subject: resolution.nativeSubject,
            mode: resolution.mode,
            revisionId: resolution.revisionId,
            host: resolution.target.host,
          },
        },
      }),
    );
  }

  async function appendNativeAdminProxyDenialAudit(
    admission: NativeAdminProxyAdmission | undefined,
    input: { readonly action?: string; readonly requestId?: string } = {},
  ): Promise<void> {
    if (
      admission === undefined ||
      !("denied" in admission) ||
      admission.actualAuthorizationDenied !== true ||
      admission.authorization === undefined ||
      !isNonEmptyString(admission.actorId) ||
      !isNonEmptyString(admission.actorIssuer) ||
      !isNonEmptyString(admission.actorSubject) ||
      !isNonEmptyString(admission.namespaceId) ||
      !isNonEmptyString(admission.agentId)
    ) {
      return;
    }
    await options.auditSink.append(
      factory.create({
        installationId,
        namespaceId: admission.namespaceId,
        kind: "authorization_denial",
        source: "occ",
        actor: {
          principalId: admission.actorId,
          issuer: admission.actorIssuer,
          subject: admission.actorSubject,
        },
        iamDriverId: selectedIAMDriver().id,
        authorization: { principalId: admission.actorId, ...admission.authorization },
        action: input.action ?? "openclaw.agents.native_admin.proxy.authorize",
        ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
        resource: {
          kind: "agent",
          id: admission.agentId,
          namespaceId: admission.namespaceId,
        },
        outcome: "denied",
        reasonCode: admission.reason.toUpperCase(),
        ...(admission.evidence?.restrictionIds.length
          ? { decisionReason: "A matching Restriction denied the operation." }
          : {}),
        details: {
          nativeAdmin: {
            reason: admission.reason,
            ...(isNonEmptyString(admission.revisionId) ? { revisionId: admission.revisionId } : {}),
            ...(isNonEmptyString(admission.host) ? { host: admission.host } : {}),
          },
          ...(admission.evidence === undefined
            ? {}
            : {
                iamEvidence: {
                  ...(admission.evidence.identityId === undefined
                    ? {}
                    : { identityId: admission.evidence.identityId }),
                  groupIds: admission.evidence.groupIds,
                  bindingIds: admission.evidence.bindingIds,
                  roleIds: admission.evidence.roleIds,
                  restrictionIds: admission.evidence.restrictionIds,
                },
              }),
        },
      }),
    );
  }

  function nativeAdminAuthority(
    hostHeader: string | readonly string[] | undefined,
  ): string | undefined {
    if (Array.isArray(hostHeader) || !isNonEmptyString(hostHeader)) {
      return undefined;
    }
    const raw = hostHeader.trim();
    if (raw !== hostHeader) {
      return undefined;
    }
    const trimmed = raw.toLowerCase();
    if (
      trimmed.includes("/") ||
      trimmed.includes("\\") ||
      trimmed.includes("@") ||
      trimmed.includes("?") ||
      trimmed.includes("#")
    ) {
      return undefined;
    }
    try {
      const parsed = new URL(`https://${trimmed}`);
      if (parsed.username.length > 0 || parsed.password.length > 0 || parsed.pathname !== "/") {
        return undefined;
      }
      return parsed.host;
    } catch {
      return undefined;
    }
  }

  function nativeAdminHostname(
    hostHeader: string | readonly string[] | undefined,
  ): string | undefined {
    const authority = nativeAdminAuthority(hostHeader);
    if (authority === undefined) {
      return undefined;
    }
    return new URL(`https://${authority}`).hostname.toLowerCase();
  }

  function publicOriginHostname(): string | undefined {
    if (publicOrigin === undefined) {
      return undefined;
    }
    try {
      return new URL(publicOrigin).hostname.toLowerCase();
    } catch {
      return undefined;
    }
  }

  function isNativeAdminDomainHost(hostname: string | undefined): hostname is string {
    if (hostname === undefined || nativeAdminDomain === undefined) {
      return false;
    }
    return hostname !== publicOriginHostname() && hostname.endsWith(`.${nativeAdminDomain}`);
  }

  function isNativeAdminAgentHost(hostname: string | undefined): hostname is string {
    return isNativeAdminDomainHost(hostname) && hostname.startsWith("agent-");
  }

  function nativeAdminPathname(url: string | undefined): string {
    return url?.split("?", 1)[0] || "/";
  }

  function isNativeAdminReservedPrefix(url: string | undefined): boolean {
    return nativeAdminPathname(url).startsWith("/__occ/native-admin/");
  }

  async function boundedNativeAdminAdmission<T>(operation: Promise<T>): Promise<T | undefined> {
    let timeout: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        operation,
        new Promise<undefined>((resolve) => {
          const timer = setTimeout(
            () => resolve(undefined),
            NATIVE_ADMIN_PROXY_ADMISSION_TIMEOUT_MS,
          );
          timeout = timer;
          timer.unref();
        }),
      ]);
    } catch {
      return undefined;
    } finally {
      if (timeout !== undefined) {
        clearTimeout(timeout);
      }
    }
  }

  function startNativeAdminAdmission(
    request: IncomingMessage,
    hostname: string,
    kind: "http" | "websocket",
    expectedRevisionId?: string,
  ) {
    const result = nativeAdminProxyContext(request, hostname, expectedRevisionId);
    // Own the result through its audit attempt, even after the caller stops waiting.
    // Tracking one chain prevents shutdown from missing admission becoming an append.
    const audit = result.then(
      async (admission) => {
        try {
          await appendNativeAdminProxyDenialAudit(admission);
          return true;
        } catch {
          if (kind === "http") {
            app.log.warn({ event: "native_admin.http_denial_audit_failed" });
          } else {
            app.log.warn({ event: "native_admin.websocket_denial_audit_failed" });
          }
          return false;
        }
      },
      () => true,
    );
    nativeAdminPendingWork.add(audit);
    void audit.then(() => nativeAdminPendingWork.delete(audit));
    return { result, audit };
  }

  async function drainNativeAdminWork(): Promise<void> {
    if (nativeAdminPendingWork.size === 0) {
      return;
    }
    let timeout: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        (async () => {
          // A connect audit can settle after socket closure and start its close audit.
          // Drain that follow-on work under the same shutdown deadline.
          while (nativeAdminPendingWork.size > 0) {
            await Promise.allSettled([...nativeAdminPendingWork]);
          }
        })(),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, NATIVE_ADMIN_WORK_DRAIN_MS);
          timeout = timer;
          timer.unref();
        }),
      ]);
    } finally {
      if (timeout !== undefined) {
        clearTimeout(timeout);
      }
    }
    if (nativeAdminPendingWork.size > 0) {
      // This bounds shutdown waiting, not producer lifetime or durable delivery.
      // Keep ownership until settlement so a late denial still gets its attempt.
      app.log.warn({
        event: "native_admin.pending_work_unresolved",
        pending: nativeAdminPendingWork.size,
      });
    }
  }

  async function nativeAdminProxyTransportContext(
    resolution: NativeAdminProxyResolution | undefined,
  ): Promise<NativeAdminProxyContext | undefined> {
    if (resolution === undefined || options.nativeAdminGatewayApiKey === undefined) {
      return undefined;
    }
    try {
      const apiKey = await options.nativeAdminGatewayApiKey();
      if (!isNonEmptyString(apiKey)) {
        return undefined;
      }
      return {
        gatewayBase: resolution.gatewayBase,
        agentOrigin: resolution.target.origin,
        apiKey,
        trustedHeaders: resolution.trustedHeaders,
      };
    } catch {
      return undefined;
    }
  }

  type NativeAdminTargetStatus = {
    readonly mode: "admin" | "chat";
    readonly agent: Agent;
    readonly revision: AgentRevision;
    readonly target: NativeAdminTarget;
  };
  type NativeAdminAvailability =
    | { readonly status: "disabled" | "stopped" | "unavailable" }
    | ({ readonly status: "stopped" } & NativeAdminTargetStatus)
    // not-enabled: the Configuration never turned on the browser UI (Create Agent's Enable
    // browser chat sets it); configuration: another native setting refuses it; compute: the
    // Compute Driver gives no usable gateway endpoint. The console names the cause (finding 3168).
    | ({
        readonly status: "unsupported";
        readonly reason: "not-enabled" | "configuration" | "compute";
      } & NativeAdminTargetStatus)
    | ({
        readonly status: "available";
        readonly gatewayBase: string;
        readonly trustedHeaders: Readonly<Record<string, string>>;
        readonly nativeSubject: string;
        readonly automationVerifier?: true;
      } & NativeAdminTargetStatus);

  // An exclusive Compute Driver stops the active revision's workload before a newer
  // revision starts, so nothing serves until that revision activates. If it fails, the
  // Agent stays down while the old revision is still recorded as active.
  function replacesActiveWorkload(successor: Readonly<AgentRevision>): boolean {
    const controller = getController();
    let compute: ComputeDriver;
    try {
      compute = controller!.selectedDriver("compute");
    } catch {
      throw dependencyUnavailable();
    }
    return (
      successor.compute.id === compute.id &&
      successor.compute.implementation === compute.implementation &&
      compute.requiresStoppedPredecessors?.(successor) === true
    );
  }

  async function resolveNativeAdminAvailability(input: {
    readonly actorId: string;
    readonly namespaceId: string;
    readonly agentId: string;
  }): Promise<NativeAdminAvailability> {
    const controller = getController();
    if (!controller) {
      throw failure(404, "NOT_FOUND", "The requested platform resource was not found.");
    }
    if (options.nativeAdmin?.enabled !== true) {
      await controller.getAgentBrowserAccess(input.actorId, input.namespaceId, input.agentId);
      return { status: "disabled" };
    }
    if (publicOrigin === undefined || nativeAdminDomain === undefined) {
      throw dependencyUnavailable();
    }
    let selection;
    try {
      selection = await controller.getBrowserAccessibleActiveAgentRevision(
        input.actorId,
        input.namespaceId,
        input.agentId,
      );
    } catch (error) {
      // This administering lookup conflicts only when the authorized Agent is stopped without an active revision.
      if (error instanceof ResourceConflictError) {
        return { status: "stopped" };
      }
      // A running Agent still activating its first revision is a state the console shows.
      // Every other dependency failure, an IAM outage included, reaches the error handler.
      if (error instanceof NoActiveAgentRevisionError) {
        return { status: "unavailable" };
      }
      throw error;
    }
    if (nativeAdminDomain.length > 214) {
      return { status: "unavailable" };
    }
    const { agent, revision, successor, mode } = selection;
    const target = nativeAdminTarget({
      publicOrigin,
      installationId,
      agent,
      revision,
      domain: nativeAdminDomain,
    });
    if (agent.desiredRuntimeState !== "running") {
      return { status: "stopped", agent, revision, target, mode };
    }
    if (
      selection.predecessorPhase === "stopping" ||
      (selection.predecessorPhase === undefined &&
        successor !== undefined &&
        replacesActiveWorkload(successor))
    ) {
      return { status: "unavailable" };
    }
    if (!nativeAdminConfigurationSupported(revision, target.origin)) {
      const reason = nativeAdminBrowserChatTurnedOn(revision, target.origin)
        ? "configuration"
        : "not-enabled";
      return { status: "unsupported", reason, agent, revision, target, mode };
    }
    let compute: ComputeDriver;
    try {
      compute = controller.selectedDriver("compute");
    } catch {
      throw dependencyUnavailable();
    }
    if (
      compute.id !== revision.compute.id ||
      compute.implementation !== revision.compute.implementation
    ) {
      // Callers keep their generic refusals; the log names both owners and the recovery.
      warnComputeOwnerMismatch(revision, compute);
      throw dependencyUnavailable();
    }
    const transport = await compute.getGatewayBrowserRequest?.(
      revision,
      { installationId, principalId: input.actorId, mode },
      AbortSignal.timeout(NATIVE_ADMIN_PROXY_ADMISSION_TIMEOUT_MS),
    );
    const gatewayBase = nativeAdminGatewayHttpBase(transport?.endpoint ?? "");
    if (transport === undefined || gatewayBase === undefined) {
      return { status: "unsupported", reason: "compute", agent, revision, target, mode };
    }
    return {
      status: "available",
      agent,
      revision,
      target,
      gatewayBase,
      mode,
      trustedHeaders: transport.headers,
      nativeSubject: transport.subject,
      ...(transport.automationVerifier === true ? { automationVerifier: true } : {}),
    };
  }

  async function resolveNativeAdminAgentHost(
    hostname: string,
  ): Promise<Pick<Agent, "id" | "namespaceId"> | undefined> {
    const controller = getController();
    const domain = nativeAdminDomain;
    const agentKey = /^agent-([0-9a-f]{32})\./.exec(hostname)?.[1];
    if (
      !controller ||
      domain === undefined ||
      agentKey === undefined ||
      hostname !== `agent-${agentKey}.${domain}`
    ) {
      return undefined;
    }
    return controller.resolveAgentReference(
      (agent) => deriveNativeAdminHost(installationId, agent, domain) === hostname,
    );
  }

  function nativeAdminAvailabilityData(availability: NativeAdminAvailability) {
    if (!("target" in availability)) {
      return { status: availability.status };
    }
    return {
      status: availability.status,
      mode: availability.mode,
      host: availability.target.host,
      origin: availability.target.origin,
      activeRevisionId: availability.revision.id,
      url: availability.target.url,
      ...(exchangeMode ? { sessionMode: "host-only-exchange" } : {}),
      ...(availability.status === "unsupported" ? { reason: availability.reason } : {}),
    };
  }

  async function requireAvailableNativeAdminTarget(input: {
    readonly actorId: string;
    readonly namespaceId: string;
    readonly agentId: string;
    readonly expectedHost?: string;
    readonly expectedRevisionId?: string;
  }) {
    const controller = getController();
    if (!controller) {
      throw failure(403, "FORBIDDEN", GENERIC_DENIAL);
    }
    return requireAvailable(await resolveNativeAdminAvailability(input), input);
  }

  function requireAvailable(
    availability: NativeAdminAvailability,
    input: { readonly expectedHost?: string; readonly expectedRevisionId?: string },
  ) {
    if (availability.status === "disabled") {
      throw failure(403, "FORBIDDEN", GENERIC_DENIAL);
    }
    if (
      availability.status === "unsupported" &&
      input.expectedRevisionId !== undefined &&
      availability.revision.id !== input.expectedRevisionId
    ) {
      throw failure(409, "RESOURCE_CONFLICT", "The active AgentRevision changed.");
    }
    if (availability.status !== "available") {
      throw dependencyUnavailable();
    }
    if (
      input.expectedRevisionId !== undefined &&
      availability.revision.id !== input.expectedRevisionId
    ) {
      throw failure(409, "RESOURCE_CONFLICT", "The active AgentRevision changed.");
    }
    if (input.expectedHost !== undefined && availability.target.host !== input.expectedHost) {
      throw failure(403, "FORBIDDEN", GENERIC_DENIAL);
    }
    return availability;
  }

  // The lookup visits Agent references, so bound its cost per principal, independent of the key.
  const returnRateLimit = new RequestRateLimiter(6, 0.25);
  async function resolveNativeAdminReturn(
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<void> {
    const context = getContext(request);
    if (!context) {
      throw dependencyUnavailable();
    }
    requireNativeAdminHumanSession(request, context);
    limitNativeAdminReturn(returnRateLimit, context.actorId, reply);
    const missing = () =>
      failure(404, "NOT_FOUND", "The requested platform resource was not found.");
    const key = (request.params as { agentKey: string }).agentKey;
    if (
      options.nativeAdmin?.enabled !== true ||
      nativeAdminDomain === undefined ||
      publicOrigin === undefined ||
      nativeAdminAuthority(request.headers.host) !== new URL(publicOrigin).host.toLowerCase()
    ) {
      throw missing();
    }
    const hostname = `agent-${key}.${nativeAdminDomain}`;
    const agent = await resolveNativeAdminAgentHost(hostname);
    if (!agent) {
      throw missing();
    }
    try {
      const controller = getController();
      if (!controller) {
        throw dependencyUnavailable();
      }
      const { agent: authorized } = await controller.getAgentBrowserAccess(
        context.actorId,
        agent.namespaceId,
        agent.id,
      );
      if (deriveNativeAdminHost(installationId, authorized, nativeAdminDomain) !== hostname) {
        throw missing();
      }
    } catch (error) {
      if (isDependencyUnavailable(error)) {
        throw error;
      }
      if (isAuthorizationDenied(error)) {
        await appendNativeAdminProxyDenialAudit(
          nativeAdminProxyDenial("authorization_denied", {
            actorId: context.actorId,
            actorIssuer: context.issuer,
            actorSubject: context.subject,
            namespaceId: agent.namespaceId,
            agentId: agent.id,
            host: hostname,
            actualAuthorizationDenied: true,
            ...(error.evidence === undefined ? {} : { evidence: error.evidence }),
            ...(error.authorization === undefined ? {} : { authorization: error.authorization }),
          }),
          { action: "openclaw.agents.native_admin.return.authorize", requestId: request.id },
        );
        throw missing();
      }
      const mapped = requestFailure(error);
      if (mapped.status === 403 || mapped.status === 404) {
        throw missing();
      }
      throw error;
    }
    reply.header("cache-control", "no-store").send({
      data: { namespaceId: agent.namespaceId, agentId: agent.id },
      meta: { requestId: request.id },
    });
  }

  async function getNativeAdminStatus(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    const context = getContext(request);
    if (!context) {
      throw dependencyUnavailable();
    }
    const params = request.params as Record<string, string | undefined>;
    const namespaceId = params.namespaceId;
    const agentId = params.agentId;
    if (!isNonEmptyString(namespaceId) || !isNonEmptyString(agentId)) {
      throw failure(400, "INVALID_REQUEST", "The request does not match the operation contract.");
    }
    requireNativeAdminHumanSession(request, context);
    const availability = await resolveNativeAdminAvailability({
      actorId: context.actorId,
      namespaceId,
      agentId,
    }).catch((error: unknown) => {
      // With native admin off, Agent administer alone would not open it, so the caller's denial
      // says so (finding D762). The setting is the Installation's, the same for every Agent.
      throw options.nativeAdmin?.enabled === true
        ? error
        : QualifiedAuthorizationDeniedError.qualify(error, "native_admin_off");
    });
    reply.send({
      data: nativeAdminAvailabilityData(availability),
      meta: { requestId: request.id },
    });
  }

  async function nativeBrowserRequest(
    request: FastifyRequest,
    operation: (requireActive: () => void) => Promise<void>,
  ): Promise<void> {
    const requireActive = () => {
      if (nativeAdminShuttingDown || request.raw.socket.destroyed) {
        throw dependencyUnavailable();
      }
    };
    requireActive();
    // Keep transaction and audit work owned through settlement. An in-flight
    // transaction may commit during shutdown, but cannot deliver a browser secret.
    const work = operation(requireActive);
    nativeAdminPendingWork.add(work);
    try {
      await work;
    } finally {
      nativeAdminPendingWork.delete(work);
    }
  }

  function requireLaunchContext(request: FastifyRequest) {
    if (
      options.nativeAdmin?.enabled !== true ||
      !exchangeMode ||
      !nativeBrowser ||
      request.headers.origin !== publicOrigin ||
      !validBrowserSecret(request.headers["x-occ-session-key"]) ||
      (request.headers["sec-fetch-site"] !== undefined &&
        request.headers["sec-fetch-site"] !== "same-origin")
    ) {
      throw failure(403, "FORBIDDEN", "A fresh launch from the signed-in console is required.");
    }
    const context = getContext(request);
    if (!context) {
      throw dependencyUnavailable();
    }
    return { context, session: requireNativeAdminHumanSession(request, context) };
  }

  async function launch(request: FastifyRequest, reply: FastifyReply) {
    return nativeBrowserRequest(request, async (requireActive) => {
      bridgeHeaders(reply);
      const { context, session } = requireLaunchContext(request);
      const params = request.params as { namespaceId: string; agentId: string };
      const available = await requireAvailableNativeAdminTarget({
        actorId: context.actorId,
        ...params,
      });
      requireActive();
      const value = await nativeBrowser!.create({
        id: randomUUID(),
        parentSessionId: session.id,
        principalId: context.actorId,
        namespaceId: available.agent.namespaceId,
        agentId: available.agent.id,
        revisionId: available.revision.id,
        origin: available.target.origin,
      });
      requireActive();
      reply.send({
        data: {
          intentId: value.id,
          origin: value.origin,
          landingUrl: `${value.origin}${nativeLandingPath}?intent=${value.id}`,
        },
        meta: { requestId: request.id },
      });
    });
  }

  async function confirm(request: FastifyRequest, reply: FastifyReply) {
    return nativeBrowserRequest(request, async (requireActive) => {
      bridgeHeaders(reply);
      const { context, session } = requireLaunchContext(request);
      const body = request.body as { intentId: string; challenge: string };
      const params = request.params as { namespaceId: string; agentId: string };
      const value = await nativeBrowser!.read(body.intentId);
      requireActive();
      if (
        !value ||
        value.parentSessionId !== session.id ||
        value.principalId !== context.actorId ||
        value.namespaceId !== params.namespaceId ||
        value.agentId !== params.agentId
      ) {
        throw failure(403, "FORBIDDEN", "A fresh launch from the signed-in console is required.");
      }
      await requireAvailableNativeAdminTarget({
        actorId: context.actorId,
        ...params,
        expectedHost: new URL(value.origin).hostname,
        expectedRevisionId: value.revisionId,
      });
      requireActive();
      const exchange = browserSecret();
      if (
        !(await nativeBrowser!.confirm(
          value.id,
          session.id,
          browserSecretHash(body.challenge),
          browserSecretHash(exchange),
        ))
      ) {
        throw failure(403, "FORBIDDEN", "A fresh launch from the signed-in console is required.");
      }
      requireActive();
      reply.send({
        data: { intentId: value.id, exchange, redeemUrl: `${value.origin}${nativeRedemptionPath}` },
        meta: { requestId: request.id },
      });
    });
  }

  function bridgeOrigin(request: FastifyRequest): string {
    const authority = nativeAdminAuthority(request.headers.host);
    if (
      options.nativeAdmin?.enabled !== true ||
      !exchangeMode ||
      !nativeBrowser ||
      !authority ||
      !isNativeAdminAgentHost(nativeAdminHostname(request.headers.host))
    ) {
      throw failure(403, "FORBIDDEN", "A fresh launch from the signed-in console is required.");
    }
    return `https://${authority}`;
  }

  void app.register(async (bridge) => {
    bridge.addContentTypeParser(
      "application/x-www-form-urlencoded",
      { parseAs: "string", bodyLimit: 2048 },
      (_request, body, done) => {
        const values = new URLSearchParams(body as string);
        if (
          [...values.keys()].length !== 2 ||
          values.getAll("intentId").length !== 1 ||
          values.getAll("exchange").length !== 1
        ) {
          done(failure(400, "INVALID_REQUEST", "Invalid browser exchange."));
          return;
        }
        done(null, Object.fromEntries(values));
      },
    );
    bridge.get(
      nativeLandingPath,
      {
        schema: {
          hide: true,
          querystring: {
            type: "object",
            additionalProperties: false,
            required: ["intent"],
            properties: { intent: { type: "string", format: "uuid" } },
          },
        },
      },
      async (request, reply) =>
        nativeBrowserRequest(request, async (requireActive) => {
          bridgeHeaders(reply);
          const origin = bridgeOrigin(request);
          const id = (request.query as { intent: string }).intent;
          const value = await nativeBrowser!.read(id);
          if (!value || value.origin !== origin) {
            throw failure(
              403,
              "FORBIDDEN",
              "A fresh launch from the signed-in console is required.",
            );
          }
          requireActive();
          const challenge = browserSecret();
          if (!(await nativeBrowser!.bind(id, origin, browserSecretHash(challenge)))) {
            throw failure(
              403,
              "FORBIDDEN",
              "A fresh launch from the signed-in console is required.",
            );
          }
          requireActive();
          reply.header("set-cookie", hostCookie(nativeChallengeCookie(id), challenge, 60));
          landingPage(reply, publicOrigin!, id, challenge);
        }),
    );
    bridge.post(
      nativeRedemptionPath,
      {
        bodyLimit: 2048,
        schema: {
          hide: true,
          body: {
            type: "object",
            additionalProperties: false,
            required: ["intentId", "exchange"],
            properties: {
              intentId: { type: "string", format: "uuid" },
              exchange: { type: "string", pattern: "^[A-Za-z0-9_-]{43}$" },
            },
          },
        },
      },
      async (request, reply) =>
        nativeBrowserRequest(request, async (requireActive) => {
          bridgeHeaders(reply);
          const origin = bridgeOrigin(request);
          const body = request.body as { intentId: string; exchange: string };
          const challengeName = nativeChallengeCookie(body.intentId);
          const challenge = browserCookie(request.headers.cookie, challengeName);
          if (
            request.headers.origin !== publicOrigin ||
            !challenge ||
            !request.headers["content-type"]?.startsWith("application/x-www-form-urlencoded") ||
            Object.keys(request.query as object).length !== 0
          ) {
            throw failure(
              403,
              "FORBIDDEN",
              "A fresh launch from the signed-in console is required.",
            );
          }
          const value = await nativeBrowser!.read(body.intentId);
          requireActive();
          if (!value || value.origin !== origin) {
            throw failure(
              403,
              "FORBIDDEN",
              "A fresh launch from the signed-in console is required.",
            );
          }
          try {
            await requireAvailableNativeAdminTarget({
              actorId: value.principalId,
              namespaceId: value.namespaceId,
              agentId: value.agentId,
              expectedHost: new URL(origin).hostname,
              expectedRevisionId: value.revisionId,
            });
          } catch (error) {
            if (!isDependencyUnavailable(error) && isAuthorizationDenied(error)) {
              await appendNativeAdminProxyDenialAudit(
                nativeAdminProxyDenial("authorization_denied", {
                  actorId: value.principalId,
                  actorIssuer: options.auth.issuer,
                  actorSubject: value.parent.userId,
                  namespaceId: value.namespaceId,
                  agentId: value.agentId,
                  revisionId: value.revisionId,
                  host: new URL(origin).hostname,
                  actualAuthorizationDenied: true,
                  ...(error.evidence ? { evidence: error.evidence } : {}),
                  ...(error.authorization ? { authorization: error.authorization } : {}),
                }),
                { action: "openclaw.agents.native_admin.redeem.authorize", requestId: request.id },
              );
            }
            throw error;
          }
          requireActive();
          const handle = browserSecret();
          const previous = browserCookie(request.headers.cookie, nativeAccessCookie);
          if (previous === null) {
            throw failure(
              403,
              "FORBIDDEN",
              "A fresh launch from the signed-in console is required.",
            );
          }
          const access = await nativeBrowser!.redeem({
            id: value.id,
            origin,
            challengeHash: browserSecretHash(challenge),
            exchangeHash: browserSecretHash(body.exchange),
            handleHash: browserSecretHash(handle),
            ...(previous ? { previousHandleHash: browserSecretHash(previous) } : {}),
          });
          if (!access) {
            throw failure(
              403,
              "FORBIDDEN",
              "A fresh launch from the signed-in console is required.",
            );
          }
          requireActive();
          const accessCookie = access.reusedPreviousHandle ? previous : handle;
          if (!accessCookie) {
            throw dependencyUnavailable();
          }
          reply.header("set-cookie", [
            hostCookie(
              nativeAccessCookie,
              accessCookie,
              Math.max(0, Math.floor((access.parent.expiresAt.getTime() - Date.now()) / 1000)),
            ),
            hostCookie(challengeName, "", 0),
          ]);
          redeemedPage(reply);
        }),
    );
  });

  async function resolveNativeAdminActor(input: {
    readonly actorIssuer: string;
    readonly actorSubject: string;
  }): Promise<string | undefined> {
    const identity = await selectedIAMDriver().lookupIdentity({
      issuer: input.actorIssuer,
      subject: input.actorSubject,
    });
    if (
      identity?.kind !== "principal" ||
      identity.issuer !== input.actorIssuer ||
      identity.subject !== input.actorSubject
    ) {
      return undefined;
    }
    return identity.id;
  }

  function nativeAdminProxyDenial(
    reason: NativeAdminWebSocketCloseReason,
    input: Omit<NativeAdminProxyDenial, "denied" | "reason"> = {},
  ): NativeAdminProxyDenial {
    return { denied: true, reason, ...input };
  }

  function isNativeAdminProxyResolution(
    admission: NativeAdminProxyAdmission | undefined,
  ): admission is NativeAdminProxyResolution {
    return admission !== undefined && !("denied" in admission);
  }

  function nativeAdminFailureReason(error: unknown): NativeAdminWebSocketCloseReason {
    const mapped = requestFailure(error);
    if (mapped.code === "RESOURCE_CONFLICT") {
      return "revision_changed";
    }
    if (mapped.code === "DEPENDENCY_UNAVAILABLE") {
      return "agent_unavailable";
    }
    if (mapped.code === "FORBIDDEN" || mapped.code === "NOT_FOUND") {
      return options.nativeAdmin?.enabled === true ? "authorization_denied" : "disabled";
    }
    return "dependency_failure";
  }

  if (
    options.nativeAdmin?.enabled &&
    options.privateAutomationVerifier &&
    options.auth.automationRequesters
  ) {
    const privateApp = ensurePrivateRuntimeAuditApp(options.app);
    const automationRequesters = options.auth.automationRequesters;
    privateApp.post<{
      Params: { namespaceId: string; agentId: string; revisionId: string };
      Body: { requester?: unknown; subject?: unknown } | null;
    }>(
      "/runtime/automation-requester/:namespaceId/:agentId/:revisionId",
      { bodyLimit: 4096 },
      async (request, reply) => {
        const credential = request.headers.authorization?.match(
          /^Bearer ([A-Za-z0-9_-]{43})$/u,
        )?.[1];
        if (!credential) {
          return reply.code(401).send();
        }
        const { namespaceId, agentId, revisionId } = request.params;
        const reference = request.body?.requester;
        const requester =
          typeof reference === "string" ? automationRequesters.open(reference) : undefined;
        if (
          requester === undefined ||
          requester.installationId !== installationId ||
          requester.namespaceId !== namespaceId ||
          requester.agentId !== agentId ||
          requester.delegatedSubject !== request.body?.subject
        ) {
          return reply.code(403).send();
        }
        const controller = getController();
        if (!controller) {
          throw dependencyUnavailable();
        }
        const authorization = await controller.verifyAgentAutomationRequester({
          principalId: requester.principalId,
          namespaceId,
          agentId,
          revisionId,
          credential,
          signal: AbortSignal.timeout(3500),
        });
        if (authorization === undefined) {
          return reply.code(403).send();
        }
        const actorId = await resolveNativeAdminActor({
          actorIssuer: requester.issuer,
          actorSubject: requester.subject,
        });
        const allowed = authorization.decision.allowed && actorId === requester.principalId;
        await options.auditSink.append(
          factory.create({
            installationId,
            namespaceId,
            kind: allowed ? "access" : "authorization_denial",
            source: "occ",
            action: "openclaw.agents.automation.start.authorize",
            requestId: request.id,
            actor: {
              principalId: requester.principalId,
              issuer: requester.issuer,
              subject: requester.subject,
            },
            iamDriverId: authorization.decision.driverId,
            authorization: authorization.request,
            resource: { kind: "agent", id: agentId, namespaceId },
            outcome: allowed ? "success" : "denied",
            details: { revisionId },
          }),
        );
        return reply.code(allowed ? 204 : 403).send();
      },
    );
  }

  async function nativeAdminProxyContext(
    request: IncomingMessage,
    hostname: string,
    expectedRevisionId?: string,
  ): Promise<NativeAdminProxyAdmission> {
    let admitted: AdmittedCaller;
    let access: NativeBrowserAccess | undefined;
    try {
      if (exchangeMode) {
        const handle = browserCookie(request.headers.cookie, nativeAccessCookie);
        const authority = nativeAdminAuthority(request.headers.host);
        if (!handle || !authority || !nativeBrowser) {
          return nativeAdminProxyDenial("session_invalid");
        }
        access = await nativeBrowser.resolve(browserSecretHash(handle), `https://${authority}`);
        if (!access) {
          return nativeAdminProxyDenial("session_invalid");
        }
        admitted = {
          method: "session",
          decisionId: `nar_${randomUUID()}`,
          admittedScope: { installationId },
          externalIdentity: { issuer: options.auth.issuer, subject: access.parent.userId },
          session: {
            id: access.parent.id,
            userId: access.parent.userId,
            expiresAt: access.parent.expiresAt.toISOString(),
          },
        };
      } else {
        admitted = await options.auth.admissionVerifier.verify({
          requestId: `nar_${randomUUID()}`,
          method: request.method ?? "GET",
          routeId: "nativeAdminProxy",
          requestedScope: { installationId },
          transport: {
            remoteAddress: request.socket.remoteAddress ?? "127.0.0.1",
            ...(request.socket.localAddress === undefined
              ? {}
              : { localAddress: request.socket.localAddress }),
            trustProxy: false,
          },
          ...(typeof request.headers.authorization === "string"
            ? { authorizationHeader: request.headers.authorization }
            : {}),
          headers: request.headers,
        });
      }
    } catch (error) {
      if (!exchangeMode && error instanceof AdmissionFailure) {
        if (error.status === 401) {
          return nativeAdminProxyDenial("session_invalid");
        }
        if (error.status === 403) {
          return nativeAdminProxyDenial("admission_forbidden");
        }
      }
      return nativeAdminProxyDenial("dependency_failure");
    }
    if (
      admitted.method !== "session" ||
      admitted.admittedScope.installationId !== installationId ||
      !isNonEmptyString(admitted.externalIdentity.issuer) ||
      !isNonEmptyString(admitted.externalIdentity.subject)
    ) {
      return nativeAdminProxyDenial("session_invalid");
    }
    const session = admitted.session;
    if (
      session.userId !== admitted.externalIdentity.subject ||
      Date.parse(session.expiresAt) <= Date.now()
    ) {
      return nativeAdminProxyDenial("session_invalid");
    }
    const actorIssuer = admitted.externalIdentity.issuer;
    const actorSubject = admitted.externalIdentity.subject;
    let currentActor: string | undefined;
    let agent: Pick<Agent, "id" | "namespaceId"> | undefined;
    try {
      currentActor = await resolveNativeAdminActor({ actorIssuer, actorSubject });
      if (currentActor === undefined) {
        return nativeAdminProxyDenial("authorization_denied", { unprovisioned: true });
      }
      if (access && currentActor !== access.parent.principalId) {
        return nativeAdminProxyDenial("session_invalid");
      }
      agent = await resolveNativeAdminAgentHost(hostname);
      if (
        agent === undefined ||
        (access && (agent.id !== access.agentId || agent.namespaceId !== access.namespaceId))
      ) {
        return nativeAdminProxyDenial("authorization_denied");
      }
    } catch {
      return nativeAdminProxyDenial("dependency_failure");
    }
    const requiredRevisionId = access?.revisionId ?? expectedRevisionId;
    if (access && expectedRevisionId !== undefined && access.revisionId !== expectedRevisionId) {
      return nativeAdminProxyDenial("revision_changed");
    }
    try {
      const target = {
        actorId: currentActor,
        namespaceId: agent.namespaceId,
        agentId: agent.id,
        expectedHost: hostname,
        ...(requiredRevisionId === undefined ? {} : { expectedRevisionId: requiredRevisionId }),
      };
      // Resolution authorizes first, so only an authorized caller learns that a deployment is
      // replacing or activating the version. Stopped and unsupported Agents keep agent_unavailable.
      const availability = await resolveNativeAdminAvailability(target);
      if (availability.status === "unavailable") {
        return nativeAdminProxyDenial("agent_transition");
      }
      let resolved: ReturnType<typeof requireAvailable>;
      try {
        resolved = requireAvailable(availability, target);
      } catch (error) {
        const reason = nativeAdminFailureReason(error);
        return nativeAdminProxyDenial(
          reason,
          reason === "agent_unavailable" ? { accessEstablished: true } : {},
        );
      }
      const requestAuthority = nativeAdminAuthority(request.headers.host);
      if (requestAuthority !== new URL(resolved.target.origin).host.toLowerCase()) {
        return nativeAdminProxyDenial("session_invalid");
      }
      return {
        parentSessionId: session.id,
        mode: resolved.mode,
        actorId: currentActor,
        actorIssuer,
        actorSubject,
        namespaceId: resolved.agent.namespaceId,
        agentId: resolved.agent.id,
        revisionId: resolved.revision.id,
        target: resolved.target,
        gatewayBase: resolved.gatewayBase,
        trustedHeaders: {
          ...resolved.trustedHeaders,
          ...(resolved.mode === "admin" &&
          resolved.automationVerifier &&
          options.privateAutomationVerifier &&
          options.auth.automationRequesters &&
          request.headers.upgrade?.toLowerCase() === "websocket"
            ? {
                "x-occ-automation-requester": options.auth.automationRequesters.issue({
                  installationId,
                  namespaceId: resolved.agent.namespaceId,
                  agentId: resolved.agent.id,
                  principalId: currentActor,
                  issuer: actorIssuer,
                  subject: actorSubject,
                  delegatedSubject: resolved.nativeSubject,
                }),
              }
            : {}),
        },
        nativeSubject: resolved.nativeSubject,
      };
    } catch (error) {
      // A dependency outage (IAM or State) is not a denial, though its error class extends
      // AuthorizationDeniedError: close or refuse it as a dependency failure.
      if (isDependencyUnavailable(error)) {
        return nativeAdminProxyDenial("dependency_failure");
      }
      if (isAuthorizationDenied(error)) {
        return nativeAdminProxyDenial("authorization_denied", {
          actorId: currentActor,
          actorIssuer,
          actorSubject,
          namespaceId: agent.namespaceId,
          agentId: agent.id,
          ...(requiredRevisionId === undefined ? {} : { revisionId: requiredRevisionId }),
          host: hostname,
          actualAuthorizationDenied: true,
          ...(error.evidence === undefined ? {} : { evidence: error.evidence }),
          ...(error.authorization === undefined ? {} : { authorization: error.authorization }),
        });
      }
      return nativeAdminProxyDenial(nativeAdminFailureReason(error));
    }
  }

  async function interceptNativeAdminHttp(
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<boolean> {
    const hostname = nativeAdminHostname(request.headers.host);
    if (!isNativeAdminDomainHost(hostname)) {
      return false;
    }
    if (isNativeAdminReservedPrefix(request.url)) {
      bridgeHeaders(reply);
    }
    if (nativeAdminShuttingDown) {
      canonicalFailure(reply, dependencyUnavailable());
      return true;
    }
    if (
      exchangeMode &&
      isNativeAdminAgentHost(hostname) &&
      ((request.method === "GET" && nativeAdminPathname(request.url) === nativeLandingPath) ||
        (request.method === "POST" && nativeAdminPathname(request.url) === nativeRedemptionPath))
    ) {
      return false;
    }
    if (isNativeAdminReservedPrefix(request.url) || !isNativeAdminAgentHost(hostname)) {
      canonicalFailure(reply, failure(403, "FORBIDDEN", GENERIC_DENIAL));
      return true;
    }
    const operation = startNativeAdminAdmission(request.raw, hostname, "http");
    const admission = await boundedNativeAdminAdmission(operation.result);
    const agentKey = /^agent-([0-9a-f]{32})\./.exec(hostname)?.[1];
    const documentNavigation = browserDocumentNavigation(request, nativeAdminPathname(request.url));
    // The console opens this host's Agent again from its key, after sign-in when needed.
    const consoleUrl =
      agentKey !== undefined &&
      hostname === `agent-${agentKey}.${nativeAdminDomain}` &&
      publicOrigin !== undefined &&
      documentNavigation
        ? new URL(`/console/#native-agent=${agentKey}`, publicOrigin)
        : undefined;
    if (!isNativeAdminProxyResolution(admission)) {
      httpAdmissionReasons.set(request, admission?.reason ?? "admission_unavailable");
      // A deployment in progress is temporary, like an outage: the Agent UI keeps reconnecting.
      if (
        admission === undefined ||
        admission.reason === "dependency_failure" ||
        admission.reason === "agent_transition"
      ) {
        canonicalFailure(reply, dependencyUnavailable());
        return true;
      }
      if (!(await operation.audit)) {
        httpAdmissionReasons.set(request, "denial_audit_failed");
        canonicalFailure(reply, dependencyUnavailable());
        return true;
      }
      if (
        consoleUrl !== undefined &&
        admission.reason === "session_invalid" &&
        options.nativeAdmin?.enabled === true
      ) {
        if (userActivated(request)) {
          reply
            .header("cache-control", "no-store")
            .header("referrer-policy", "no-referrer")
            .header("x-request-id", request.id)
            .redirect(consoleUrl.href, 302);
          return true;
        }
        // Without user activation, stay 403 and leave sign-in to the person: no automatic redirect.
        sendNativeAdminHtmlRefusal(
          request,
          reply,
          "Sign in",
          `<p><a href="${escapeHtml(consoleUrl.href)}">Sign in</a></p>`,
        );
        return true;
      }
      // Only a caller whose Agent access was established learns that it is unavailable. The
      // sentence is the same whether it is stopped, being deleted or unsupported.
      const agentPage =
        admission.reason === "revision_changed"
          ? {
              title: "Agent version changed",
              text: "This Agent has a new version. Open it again from the console.",
            }
          : admission.reason === "agent_unavailable" && admission.accessEstablished === true
            ? {
                title: "Agent unavailable",
                text: "This Agent is not available right now. Open it from the console.",
              }
            : undefined;
      if (consoleUrl !== undefined && agentPage !== undefined) {
        sendNativeAdminHtmlRefusal(
          request,
          reply,
          agentPage.title,
          `<p>${agentPage.text}</p><p><a href="${escapeHtml(consoleUrl.href)}">Return to console</a></p>`,
        );
        return true;
      }
      // A signed-in person who cannot open this Agent (for example after Back switches
      // accounts) stays on 403. The page names no Agent and links to their Agents list.
      // API reads keep the JSON refusal.
      if (
        admission.reason === "authorization_denied" &&
        publicOrigin !== undefined &&
        documentNavigation
      ) {
        const agentsUrl = escapeHtml(new URL("/console/agents", publicOrigin).href);
        sendNativeAdminHtmlRefusal(
          request,
          reply,
          "Access denied",
          `<p>You do not have access to this gateway.</p><p><a href="${agentsUrl}">Go to your Agents</a></p>`,
        );
        return true;
      }
      // A denial names the grant but not the Agent: the Agent was resolved from the host, not
      // named by the caller, and an unknown host is denied with the same text. A person with no
      // platform identity had no grant checked and gets the generic text (finding 2589).
      canonicalFailure(
        reply,
        failure(
          403,
          "FORBIDDEN",
          admission.reason === "authorization_denied" && admission.unprovisioned !== true
            ? NATIVE_ADMIN_DENIAL
            : GENERIC_DENIAL,
        ),
      );
      return true;
    }
    if (nativeAdminShuttingDown || request.raw.socket.destroyed) {
      canonicalFailure(reply, dependencyUnavailable());
      return true;
    }
    const context = await boundedNativeAdminAdmission(nativeAdminProxyTransportContext(admission));
    if (context === undefined || nativeAdminShuttingDown || request.raw.socket.destroyed) {
      canonicalFailure(reply, dependencyUnavailable());
      return true;
    }
    if ((await streamNativeAdminHttp({ request, reply, context })) === "gateway_unavailable") {
      // Admitted, but the Gateway gave no answer: it refused or reset the connection, or timed out.
      if (consoleUrl === undefined) {
        canonicalFailure(reply, dependencyUnavailable());
      } else {
        sendNativeAdminHtmlRefusal(
          request,
          reply,
          "Agent not responding",
          `<p>This Agent is not responding right now. Try again in a moment, or open it from the console.</p><p><a href="${escapeHtml(consoleUrl.href)}">Return to console</a></p>`,
          503,
        );
      }
    }
    return true;
  }

  async function handleNativeAdminUpgrade(
    request: IncomingMessage,
    socket: Socket,
    head: Buffer,
  ): Promise<void> {
    const hostname = nativeAdminHostname(request.headers.host);
    if (
      nativeAdminShuttingDown ||
      !isNativeAdminAgentHost(hostname) ||
      isNativeAdminReservedPrefix(request.url)
    ) {
      socket.destroy();
      return;
    }
    nativeAdminSockets.add(socket);
    socket.once("close", () => nativeAdminSockets.delete(socket));
    // Admission awaits before proxyNativeAdminWebSocket attaches its listener.
    // A reset in that gap is an 'error' event, and Node exits if nobody is listening.
    socket.on("error", () => {
      socket.destroy();
    });
    const operation = startNativeAdminAdmission(request, hostname, "websocket");
    const admission = await boundedNativeAdminAdmission(operation.result);
    if (!isNativeAdminProxyResolution(admission)) {
      socket.destroy();
      return;
    }
    if (socket.destroyed || nativeAdminShuttingDown) {
      socket.destroy();
      return;
    }
    const context = await boundedNativeAdminAdmission(nativeAdminProxyTransportContext(admission));
    if (socket.destroyed || nativeAdminShuttingDown) {
      socket.destroy();
      return;
    }
    if (context === undefined) {
      socket.destroy();
      return;
    }
    const connectionId = `naws_${randomUUID()}`;
    proxyNativeAdminWebSocket({
      request,
      socket,
      head,
      context,
      connectionId,
      ...(options.webSocketLeaseIntervalMs === undefined
        ? {}
        : { leaseIntervalMs: options.webSocketLeaseIntervalMs }),
      lease: async () => {
        if (nativeAdminShuttingDown) {
          return "shutdown";
        }
        if (socket.destroyed) {
          return "client_disconnect";
        }
        const renewal = startNativeAdminAdmission(
          request,
          hostname,
          "websocket",
          admission.revisionId,
        );
        const renewed = await boundedNativeAdminAdmission(renewal.result);
        if (renewed === undefined) {
          return "dependency_timeout";
        }
        if (!isNativeAdminProxyResolution(renewed)) {
          return renewed.reason;
        }
        if (
          renewed.parentSessionId !== admission.parentSessionId ||
          renewed.actorId !== admission.actorId ||
          renewed.actorIssuer !== admission.actorIssuer ||
          renewed.actorSubject !== admission.actorSubject
        ) {
          return "session_invalid";
        }
        if (
          renewed.mode !== admission.mode ||
          renewed.agentId !== admission.agentId ||
          renewed.namespaceId !== admission.namespaceId
        ) {
          return "authorization_denied";
        }
        return undefined;
      },
      onConnect: async () => {
        const connectAudit = appendNativeAdminSocketAudit("connect", admission, { connectionId });
        nativeAdminPendingWork.add(connectAudit);
        try {
          await connectAudit;
        } finally {
          nativeAdminPendingWork.delete(connectAudit);
        }
      },
      onClose: (cause: NativeAdminWebSocketCloseCause) => {
        const closeReason = nativeAdminShuttingDown ? "shutdown" : cause.reason;
        const closeAudit = appendNativeAdminSocketAudit("close", admission, {
          connectionId: cause.connectionId,
          closeReason,
        }).catch((error) => {
          app.log.warn({
            event: "native_admin.websocket_audit_failed",
            error,
            namespaceId: admission.namespaceId,
            agentId: admission.agentId,
            revisionId: admission.revisionId,
          });
        });
        nativeAdminPendingWork.add(closeAudit);
        void closeAudit.then(() => nativeAdminPendingWork.delete(closeAudit));
      },
    });
  }

  app.server.on("upgrade", (request, socket, head) => {
    void handleNativeAdminUpgrade(request, socket as Socket, head);
  });

  app.addHook("preClose", async () => {
    nativeAdminShuttingDown = true;
    await Promise.all(
      [...nativeAdminSockets].map(
        (socket) =>
          new Promise<void>((resolve) => {
            socket.once("close", () => resolve());
            socket.destroy();
          }),
      ),
    );
    nativeAdminSockets.clear();
    await drainNativeAdminWork();
  });
  return {
    interceptHttp: interceptNativeAdminHttp,
    httpAdmissionReason: (request: FastifyRequest) => httpAdmissionReasons.get(request),
    status: getNativeAdminStatus,
    resolveReturn: resolveNativeAdminReturn,
    launch,
    confirm,
  };
}
