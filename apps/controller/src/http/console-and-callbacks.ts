import type { OpenClawController } from "@openclaw-enterprise/occ";
import type { FastifyInstance, FastifyReply, FastifyRequest, RouteGenericInterface } from "fastify";
import type { AdmittedCaller } from "../admission/admission-verifier.ts";
import type { ControllerAuth } from "../auth/index.ts";
import { CONSOLE_CONTENT_SECURITY_POLICY, readConsoleAsset } from "../console-assets.ts";
import type { ConsoleTheme } from "../console-theme.ts";
import {
  normalizeNativeAdminDomain,
  type NativeAdminAccessConfig,
} from "../gateway/native-admin.ts";
import {
  connectionCallbackOperation,
  connectionCallbackRoutes,
  createConnectionCallback,
  documentConnectionCallback,
} from "./connections.ts";
import { failure } from "./errors.ts";
import {
  type createNativeAdminAccess,
  limitNativeAdminReturn,
  nativeAdminConfirmOperation,
  nativeAdminLaunchOperation,
  nativeAdminLaunchSchema,
  nativeAdminReturnOperation,
  nativeAdminReturnSchema,
  nativeAdminStatusOperation,
  nativeAdminStatusSchema,
} from "./native-admin.ts";
import { RequestRateLimiter } from "./request-rate-limiter.ts";
import type { CreateAuditEvent, RequestAuditHooks } from "./service-key-routes.ts";
import type { RequestContext, RequestOperation } from "./types.ts";

export interface ConsoleAndCallbackRoutesDeps {
  readonly publicOrigin: string | undefined;
  readonly connectionOrigin: string | undefined;
  readonly getConsoleTheme: () => ConsoleTheme | undefined;
  readonly nativeAdminConfig: NativeAdminAccessConfig | undefined;
  readonly nativeAdmin: ReturnType<typeof createNativeAdminAccess>;
  readonly auth: ControllerAuth;
  readonly getController: () => OpenClawController | undefined;
  readonly getContext: (request: FastifyRequest) => RequestContext | undefined;
  readonly getAdmission: (request: FastifyRequest) => AdmittedCaller | undefined;
  readonly requestAuditHooks: RequestAuditHooks;
  readonly admit: (request: FastifyRequest, operation: RequestOperation) => Promise<void>;
  readonly resolveAuditedIdentity: (
    request: FastifyRequest,
    operation: RequestOperation,
  ) => Promise<void>;
  readonly event: CreateAuditEvent;
  readonly rejectedMutation: (
    operation: RequestOperation,
    request: FastifyRequest,
    context: RequestContext,
    reasonCode: string,
  ) => Promise<void>;
}

export function registerConsoleAndCallbackRoutes(
  app: FastifyInstance,
  deps: ConsoleAndCallbackRoutesDeps,
): void {
  const {
    publicOrigin,
    connectionOrigin,
    getConsoleTheme,
    nativeAdminConfig,
    nativeAdmin,
    auth,
    getController,
    getContext,
    getAdmission,
    requestAuditHooks,
    admit,
    resolveAuditedIdentity,
    event,
    rejectedMutation,
  } = deps;

  void app.register(async (routes) => {
    const nativeReturnAudit = requestAuditHooks(nativeAdminReturnOperation);
    routes.get<RouteGenericInterface, { rateLimit: RequestRateLimiter }>(
      nativeAdminReturnOperation.path,
      {
        ...nativeReturnAudit,
        schema: nativeAdminReturnSchema,
        // Bound session admission per direct peer. Proxies share this more generous budget;
        // the resolver separately limits expensive lookups by authenticated principal.
        config: { ...nativeReturnAudit.config, rateLimit: new RequestRateLimiter(60, 5) },
        onRequest: async (request, reply) => {
          limitNativeAdminReturn(request.routeOptions.config.rateLimit, request.ip, reply);
          await admit(request, nativeAdminReturnOperation);
        },
        preHandler: async (request) => resolveAuditedIdentity(request, nativeAdminReturnOperation),
      },
      nativeAdmin.resolveReturn,
    );
    const callback = createConnectionCallback({
      publicOrigin: connectionOrigin,
      withCurrentSession: (request, work) => {
        const admitted = getAdmission(request);
        if (admitted?.method !== "session") {
          throw failure(403, "FORBIDDEN", "A current browser session is required.");
        }
        return auth.withSessionAuthority(admitted.session, () =>
          work((unit) => auth.holdSession(unit, admitted.session, request)),
        );
      },
      getController,
      getContext,
      auditEvent: (request, context, target) =>
        event(
          connectionCallbackOperation,
          request,
          target,
          "mutation",
          context,
          undefined,
          undefined,
          {
            action: "create",
            // OCC supplies the saved connection after consuming and authorizing its attempt.
            resource: {
              kind: "credential_source",
              id: target.namespaceId!,
              namespaceId: target.namespaceId!,
            },
          },
        ),
      auditFailure: (request, context, reasonCode) =>
        rejectedMutation(connectionCallbackOperation, request, context, reasonCode),
    });
    const callbackLimit = new RequestRateLimiter(60, 5);
    for (const [path, schema] of connectionCallbackRoutes) {
      const callbackOperation = {
        ...connectionCallbackOperation,
        operationId: schema.operationId,
        path,
      };
      const connectionCallbackAudit = requestAuditHooks(callbackOperation);
      routes.get<RouteGenericInterface, { rateLimit: RequestRateLimiter }>(
        path,
        {
          ...connectionCallbackAudit,
          schema,
          config: {
            ...connectionCallbackAudit.config,
            rateLimit: callbackLimit,
            swaggerTransform: documentConnectionCallback,
          },
          onRequest: async (request, reply) => {
            reply.header("referrer-policy", "no-referrer").header("cache-control", "no-store");
            const retryAfter = request.routeOptions.config.rateLimit.consume(request.ip);
            if (retryAfter !== undefined) {
              reply.header("retry-after", String(retryAfter));
              throw failure(
                429,
                "RATE_LIMITED",
                "Too many OAuth callback requests. Wait before retrying.",
              );
            }
            await admit(request, callbackOperation);
          },
          preHandler: async (request) => resolveAuditedIdentity(request, callbackOperation),
        },
        callback,
      );
    }
    routes.route({
      method: "GET",
      url: nativeAdminStatusOperation.path,
      ...requestAuditHooks(nativeAdminStatusOperation),
      schema: nativeAdminStatusSchema,
      onRequest: async (request) => admit(request, nativeAdminStatusOperation),
      preHandler: async (request) => resolveAuditedIdentity(request, nativeAdminStatusOperation),
      handler: nativeAdmin.status,
    });
    for (const [operation, handler, confirm] of [
      [nativeAdminLaunchOperation, nativeAdmin.launch, false],
      [nativeAdminConfirmOperation, nativeAdmin.confirm, true],
    ] as const) {
      routes.route({
        method: "POST",
        url: operation.path,
        ...requestAuditHooks(operation),
        schema: nativeAdminLaunchSchema(confirm),
        onRequest: async (request, reply) => {
          reply.header("cache-control", "no-store");
          reply.header("referrer-policy", "no-referrer");
          await admit(request, operation);
        },
        preHandler: async (request) => resolveAuditedIdentity(request, operation),
        handler,
      });
    }
  });

  async function serveConsole(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    const pathname = request.url.split("?", 1)[0] ?? "";
    const asset = await readConsoleAsset(
      pathname,
      request.headers["accept-encoding"],
      getConsoleTheme(),
    );
    if (asset.contentType.startsWith("text/html") || pathname.startsWith("/console/theme/")) {
      reply.header("cache-control", "no-store");
    }
    const nativeFormOrigin =
      nativeAdminConfig?.enabled &&
      nativeAdminConfig.sessionMode === "host-only-exchange" &&
      publicOrigin
        ? ` https://*.${normalizeNativeAdminDomain(nativeAdminConfig.domain)}${new URL(publicOrigin).port ? `:${new URL(publicOrigin).port}` : ""}`
        : "";
    reply.header(
      "content-security-policy",
      CONSOLE_CONTENT_SECURITY_POLICY.replace(
        "form-action 'self'",
        `form-action 'self'${nativeFormOrigin}`,
      ),
    );
    reply.header("content-type", asset.contentType);
    reply.header("content-length", asset.body.length);
    if (asset.variesByEncoding) {
      reply.header("vary", "Accept-Encoding");
    }
    if (asset.contentEncoding !== undefined) {
      reply.header("content-encoding", asset.contentEncoding);
    }
    reply.status(asset.statusCode).send(request.method === "HEAD" ? undefined : asset.body);
  }

  app.route({
    method: ["GET", "HEAD"],
    url: "/",
    schema: { hide: true },
    handler: async (_request, reply) => reply.redirect("/console"),
  });
  app.route({
    method: ["GET", "HEAD"],
    url: "/console",
    handler: async (request, reply) => serveConsole(request, reply),
  });
  app.route({
    method: ["GET", "HEAD"],
    url: "/console/*",
    handler: async (request, reply) => serveConsole(request, reply),
  });
}
