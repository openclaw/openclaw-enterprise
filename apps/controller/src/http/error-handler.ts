import {
  occApiRoutes,
  type PermissionAction,
  type ResourceRef,
} from "@openclaw-enterprise/contracts";
import {
  AgentPrincipalAuthorizationError,
  ComputeProvisioningRefusedError,
  CredentialDeliveryFailedError,
  DeletionRetryOwnedError,
  DeviceAuthorizationScopeMismatchError,
  DeviceAuthorizationStartError,
  RuntimeCredentialsForbiddenByClusterError,
  RuntimeLogsError,
} from "@openclaw-enterprise/occ";
import type {
  FastifyBaseLogger,
  FastifyError,
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
} from "fastify";
import type { OccMetrics } from "../metrics/index.ts";
import {
  AccountPrincipalAccessDeniedError,
  type RecordAuthorizationDenial,
} from "./auth-routes.ts";
import { requestedValues } from "./caller-denial.ts";
import {
  canonicalFailure,
  dependencyUnavailableLogFields,
  failure,
  isAuthorizationDenied,
  isDependencyUnavailable,
  requestFailure,
} from "./errors.ts";
import type { RequestContext } from "./types.ts";

export interface FrameworkErrorHandlerDeps {
  readonly getMetrics: () => OccMetrics | undefined;
  readonly logger: FastifyBaseLogger | undefined;
}

export function createFrameworkErrorHandler(
  deps: FrameworkErrorHandlerDeps,
): (error: FastifyError, request: FastifyRequest, reply: FastifyReply) => void {
  // Router failures happen before routing, so no hook or error handler runs; without this
  // Fastify answers its own body (echoing the path) with no request ID or security headers.
  return (error, request, reply) => {
    const mapped =
      error.code === "FST_ERR_BAD_URL"
        ? failure(400, "INVALID_REQUEST", "The request path has a malformed percent-encoding.")
        : error.code === "FST_ERR_MAX_PARAM_LENGTH"
          ? failure(
              400,
              "INVALID_REQUEST",
              "The request does not match the operation contract: a path parameter is too long.",
            )
          : // FST_ERR_ASYNC_CONSTRAINT; this app registers no async route constraints.
            failure(500, "INTERNAL_ERROR", "The platform request could not be completed.");
    // No hook runs for these, so record them as the onResponse hook records other requests,
    // with no measured duration.
    deps.getMetrics()?.observeHttp("unmatched", request.method, mapped.status, 0);
    deps.logger?.info({
      event: "http.completed",
      requestId: request.id,
      method: request.method,
      route: "unmatched",
      status: mapped.status,
    });
    canonicalFailure(reply, mapped);
  };
}

export interface ErrorHandlerDeps {
  readonly installationId: string;
  readonly getContext: (request: FastifyRequest) => RequestContext | undefined;
  readonly callerMay: (
    actorId: string,
    action: PermissionAction,
    resource: ResourceRef,
  ) => Promise<boolean>;
  readonly denial: RecordAuthorizationDenial;
  readonly recordRequestError: (request: FastifyRequest, error: unknown) => void;
}

/**
 * The records a route's path names that bind other resources, for `nameableIds`: an Agent, a
 * Configuration (its Secret bindings) or a credential source (its Secrets).
 */
function routeOwners(request: FastifyRequest): ResourceRef[] {
  const params = request.params as Record<string, unknown> | undefined;
  const namespaceId = params?.namespaceId;
  if (typeof namespaceId !== "string") {
    return [];
  }
  return (
    [
      ["agentId", "agent"],
      ["configurationId", "configuration"],
      ["credentialSourceId", "credential_source"],
    ] as const
  ).flatMap(([param, kind]) => {
    const id = params?.[param];
    return typeof id === "string" ? [{ kind, id, namespaceId }] : [];
  });
}

export function registerErrorHandlers(app: FastifyInstance, deps: ErrorHandlerDeps): void {
  const { installationId, getContext, callerMay, denial, recordRequestError } = deps;

  // Route patterns are fixed for this app; retain contract order for the Allow header.
  const methodRoutes = occApiRoutes.map(({ method, path }) => ({
    method,
    pattern: new RegExp(`^${path.replace(/:[^/]+/g, "[^/]+")}$`),
  }));
  app.setNotFoundHandler(async (request, reply) => {
    const pathname = request.url.split("?", 1)[0] ?? "";
    const allowed = methodRoutes
      .filter(({ pattern }) => pattern.test(pathname))
      .map(({ method }) => method);
    if (allowed.length > 0) {
      reply.header("allow", [...new Set(allowed)].join(", "));
      canonicalFailure(
        reply,
        failure(405, "METHOD_NOT_ALLOWED", "The requested HTTP method is not supported."),
      );
      return;
    }
    // No route has this path's shape, so the answer says that rather than "resource not found"
    // (finding D764). It reads only the path, never stored state, so it is the same for every ID.
    const trimmed = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
    canonicalFailure(
      reply,
      failure(
        404,
        "NOT_FOUND",
        trimmed !== pathname && methodRoutes.some(({ pattern }) => pattern.test(trimmed))
          ? "No API route has this path: remove the trailing slash."
          : "No API route has this path. Check it against the API reference.",
      ),
    );
  });

  /**
   * Which IDs a caller's own denial may name: those the request carried and, for a resource read
   * from stored state, such as a Secret an Agent or Configuration binds, that resource when the
   * caller may already read it (finding 2594) and may read every record the route's path names,
   * such as that Agent or Configuration: the binding is part of that record (finding 2614). Only the
   * caller's own denial of an action other than read or create asks; an IAM failure while asking
   * only hides the ID.
   */
  async function nameableIds(
    error: unknown,
    actorId: string | undefined,
    sent: (value: string) => boolean,
    owners: readonly ResourceRef[],
  ): Promise<(value: string) => boolean> {
    if (
      actorId === undefined ||
      !isAuthorizationDenied(error) ||
      isDependencyUnavailable(error) ||
      error instanceof AgentPrincipalAuthorizationError ||
      error.authorization === undefined ||
      error.checkedPrincipalId !== actorId
    ) {
      return sent;
    }
    const { action, resource } = error.authorization;
    if (
      action === "read" ||
      action === "create" ||
      resource.kind === "installation" ||
      sent(resource.id)
    ) {
      return sent;
    }
    for (const reference of [...owners, resource]) {
      if (!(await callerMay(actorId, "read", reference).catch(() => false))) {
        return sent;
      }
    }
    return (value) => value === resource.id || sent(value);
  }

  /**
   * Whether `error` is the caller's own create denial, by a Restriction, while the caller
   * administers the Installation: only then does the text name the Restriction (finding D769).
   * Administration is the non-auditing check the Namespace permission answer makes; a failed
   * check keeps the plain text.
   */
  async function administratorRestricted(error: unknown, actorId: string | undefined) {
    if (
      actorId === undefined ||
      !isAuthorizationDenied(error) ||
      isDependencyUnavailable(error) ||
      error.checkedPrincipalId !== actorId ||
      error.authorization?.action !== "create" ||
      error.authorization.resource.kind === "namespace" ||
      (error.evidence?.restrictionIds.length ?? 0) === 0
    ) {
      return false;
    }
    return callerMay(actorId, "administer", { kind: "installation", id: installationId }).catch(
      () => false,
    );
  }

  app.setErrorHandler(async (error, request, reply) => {
    // A caller's own denial names a resource ID only when this request carried it or the caller
    // may already read that resource.
    const requestContext = getContext(request);
    const actorId = requestContext?.actorId;
    const credentialRetry = requestContext?.operation.operationId === "pushAgentCredentials";
    const sent = requestedValues(request);
    const sources = credentialRetry
      ? (request.body as { readonly sources?: unknown } | undefined)?.sources
      : undefined;
    // This operation's explicit Source selection is a reference list. "all" does not name IDs.
    const requested = Array.isArray(sources)
      ? (value: string) => sent(value) || sources.includes(value)
      : sent;
    let mapped = requestFailure(error, {
      requested: await nameableIds(error, actorId, requested, routeOwners(request)),
      ...(actorId === undefined ? {} : { actorId }),
      ...(credentialRetry ? { agentPrincipalRecovery: "retry_credential_delivery" as const } : {}),
      ...((await administratorRestricted(error, actorId)) ? { administratorRestricted: true } : {}),
    });
    if (error instanceof RuntimeLogsError && error.retryAfterSeconds !== undefined) {
      reply.header("retry-after", String(error.retryAfterSeconds));
    }
    if (error instanceof DeviceAuthorizationScopeMismatchError) {
      const context = getContext(request);
      if (
        context &&
        (context.operation.operationId === "pollAgentDeviceAuthorization" ||
          context.operation.operationId === "pollSavedAgentDeviceAuthorization" ||
          context.operation.operationId === "cancelAgentDeviceAuthorization" ||
          context.operation.operationId === "cancelSavedAgentDeviceAuthorization")
      ) {
        try {
          await denial(
            context.operation,
            request,
            "authorization_denial",
            context,
            undefined,
            undefined,
            {
              decisionReason: "The device login does not belong to the requested scope.",
              reasonCode: "DEVICE_AUTHORIZATION_SCOPE_MISMATCH",
              details: {},
              requireAuditWrite: true,
            },
          );
        } catch (auditError) {
          mapped = requestFailure(auditError);
        }
      }
    }
    if (isAuthorizationDenied(error) && !isDependencyUnavailable(error)) {
      const context = getContext(request);
      if (context) {
        try {
          if (error instanceof AgentPrincipalAuthorizationError) {
            // The caller's own grants passed; the Agent's service principal was denied. Record
            // the caller's request and name that principal, its grant and its evidence, so the
            // event never reads as the caller lacking the grant.
            await denial(
              context.operation,
              request,
              "authorization_denial",
              context,
              undefined,
              undefined,
              {
                decisionReason: credentialRetry
                  ? "Grant the Agent service principal credential_source:operate on the Source, then retry credential delivery."
                  : error.message,
                reasonCode: "AGENT_PRINCIPAL_NOT_AUTHORIZED",
                details: {
                  servicePrincipalId: error.principalId,
                  action: error.authorization.action,
                  resource: error.authorization.resource,
                  ...(error.evidence === undefined
                    ? {}
                    : { servicePrincipalEvidence: error.evidence }),
                },
              },
            );
          } else {
            let explanation: Parameters<typeof denial>[6];
            if (error instanceof DeletionRetryOwnedError) {
              explanation = {
                decisionReason:
                  "A deletion can be retried only by its initiating actor while it holds delete.",
                details: { initiatingActorId: error.initiatingActorId },
              };
            }
            if (error instanceof AccountPrincipalAccessDeniedError) {
              explanation = {
                decisionReason: error.message,
                reasonCode: "ACCOUNT_PRINCIPAL_GRANTS_NOT_COVERED",
                details: { userId: error.userId, principalId: error.principalId },
              };
            }
            await denial(
              context.operation,
              request,
              "authorization_denial",
              context,
              error.evidence,
              error.authorization,
              explanation,
            );
          }
        } catch (auditError) {
          mapped = requestFailure(auditError);
        }
      }
    }
    if (error instanceof RuntimeCredentialsForbiddenByClusterError) {
      // The response names the RoleBinding; the log names the exact denied call.
      app.log.warn({
        event: "agent_runtime_credentials.cluster_denied",
        requestId: request.id,
        route: request.routeOptions.url ?? "unmatched",
        verb: error.verb,
        resource: error.resource,
        kubernetesNamespace: error.kubernetesNamespace,
        plane: error.plane,
        kubernetesStatus: error.status,
      });
    }
    if (error instanceof ComputeProvisioningRefusedError) {
      // The response keeps fixed text, because the Compute Driver's reason can name
      // Installation gateway or routing settings; the operator finds it here by request ID.
      app.log.warn({
        event: "agent_provisioning.compute_refused",
        requestId: request.id,
        route: request.routeOptions.url ?? "unmatched",
        reason: error.reason,
      });
    }
    if (error instanceof DeviceAuthorizationStartError) {
      app.log.warn({
        event: "device_authorization.start_failed",
        requestId: request.id,
        route: request.routeOptions.url ?? "unmatched",
        boundary: "token_service",
        reason: error.reason,
        failure: error.failure,
      });
    }
    if (error instanceof CredentialDeliveryFailedError) {
      const params = request.params as { namespaceId?: string; credentialSourceId?: string };
      app.log.warn({
        event: "credential.delivery_failed",
        requestId: request.id,
        namespaceId: params.namespaceId,
        credentialSourceId: params.credentialSourceId,
        code: "CREDENTIAL_DELIVERY_FAILED",
      });
    } else if (
      mapped.status === 503 &&
      mapped.code === "DEPENDENCY_UNAVAILABLE" &&
      error instanceof Error &&
      isDependencyUnavailable(error)
    ) {
      // The response keeps its text (the caller learns nothing more); the operator finds the
      // cause here by request ID. Reading the error must never change the response.
      let fields: ReturnType<typeof dependencyUnavailableLogFields> = {};
      try {
        fields = dependencyUnavailableLogFields(error);
      } catch {
        // An error whose fields cannot be read is logged without them.
      }
      app.log.warn({
        event: "http.dependency_unavailable",
        requestId: request.id,
        method: request.method,
        route: request.routeOptions.url ?? "unmatched",
        ...fields,
      });
    }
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
    recordRequestError(request, error);
    canonicalFailure(reply, mapped);
    return reply;
  });
}
