import type { AuditSink } from "@openclaw-enterprise/audit";
import type {
  AuditEvent,
  AuditEventKind,
  AuthorizationDecision,
  AuthorizationEvidence,
  IAMDriver,
  ResourceRef,
  ServicePrincipal,
} from "@openclaw-enterprise/contracts";
import {
  AuditAppendUnavailableError,
  AuthorizationDeniedError,
  PostgresCommitOutcomeUnknownError,
  type DeployAgentAuthorization,
  type OpenClawController,
} from "@openclaw-enterprise/occ";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  SERVICE_KEY_NAME_MAX_LENGTH,
  ServiceKeyNameRefused,
  type ControllerAuth,
} from "../auth/index.ts";
import { type createAuthRouteSchemas, installationAuthOperation } from "./auth-schemas.ts";
import { dependencyUnavailable, failure, unstorableTextFailure } from "./errors.ts";
import type { RequestContext, RequestOperation } from "./types.ts";

export type RequestAuditHooks = (operation: {
  readonly operationId: string;
  readonly method: string;
}) => {
  readonly config?: { readonly auditManagementRequest: true };
  readonly onSend?: (
    request: FastifyRequest,
    reply: FastifyReply,
    payload: unknown,
  ) => Promise<unknown>;
};

export type RequireInstallationAdmin = (
  request: FastifyRequest,
  operation: RequestOperation,
  context: RequestContext,
) => Promise<{
  readonly selected: IAMDriver;
  readonly target: ResourceRef;
  readonly decision: AuthorizationDecision;
}>;

export type CreateAuditEvent = (
  operation: RequestOperation,
  request: FastifyRequest,
  resource: ResourceRef,
  kind: AuditEventKind,
  context?: RequestContext,
  evidence?: AuthorizationEvidence,
  result?: {
    readonly outcome: "success" | "denied" | "failure";
    readonly reasonCode?: string;
    readonly decisionReason?: string;
    readonly details?: Readonly<Record<string, unknown>>;
  },
  authorization?: NonNullable<AuthorizationDeniedError["authorization"]>,
  validatedAuthorization?: Readonly<DeployAgentAuthorization>,
) => AuditEvent;

export const serviceKeyOperations = (
  [
    {
      operationId: "listServiceKeys",
      method: "GET",
      path: "/api/auth/service-keys",
      action: "openclaw.auth.service-keys.list",
      summary: "List service API key metadata for a ServicePrincipal",
    },
    {
      operationId: "createServiceKey",
      method: "POST",
      path: "/api/auth/service-keys",
      action: "openclaw.auth.service-keys.create",
      summary: "Issue a service API key",
    },
    {
      operationId: "revokeServiceKey",
      method: "DELETE",
      path: "/api/auth/service-keys/:keyId",
      action: "openclaw.auth.service-keys.revoke",
      summary: "Revoke a service API key",
    },
  ] as const
).map(installationAuthOperation);

export interface ServiceKeyRouteDeps {
  readonly authSchemas: ReturnType<typeof createAuthRouteSchemas>;
  readonly namespaceIdPattern: string;
  readonly auth: ControllerAuth;
  readonly auditSink: AuditSink;
  readonly getController: () => OpenClawController | undefined;
  readonly getContext: (request: FastifyRequest) => RequestContext | undefined;
  readonly requestAuditHooks: RequestAuditHooks;
  readonly admit: (request: FastifyRequest, operation: RequestOperation) => Promise<void>;
  readonly refuseUnstorableText: (request: FastifyRequest, body?: unknown) => void;
  readonly resolveAuditedIdentity: (
    request: FastifyRequest,
    operation: RequestOperation,
  ) => Promise<void>;
  readonly requireInstallationAdmin: RequireInstallationAdmin;
  readonly event: CreateAuditEvent;
}

interface ServiceKeyTarget {
  readonly servicePrincipalId: string;
  readonly namespaceId?: string;
}

type ServiceKeyQuery = Partial<ServiceKeyTarget> & { readonly offset?: string };

async function requireKeyPrincipal(
  selected: IAMDriver,
  { servicePrincipalId, namespaceId }: ServiceKeyTarget,
): Promise<ServicePrincipal> {
  let principal;
  try {
    principal = await selected.lookupIdentity({
      servicePrincipalId,
      ...(namespaceId === undefined ? {} : { namespaceId }),
    });
  } catch {
    throw dependencyUnavailable();
  }
  if (
    !principal ||
    principal.kind !== "service_principal" ||
    principal.agentId !== undefined ||
    principal.id !== servicePrincipalId ||
    principal.namespaceId !== namespaceId
  ) {
    throw failure(
      400,
      "INVALID_REQUEST",
      "An existing non-Agent ServicePrincipal in the exact scope is required.",
    );
  }
  return principal;
}

export function registerServiceKeyRoutes(routes: FastifyInstance, deps: ServiceKeyRouteDeps): void {
  for (const operation of serviceKeyOperations) {
    const creating = operation.method === "POST";
    const listing = operation.method === "GET";
    routes.route({
      method: operation.method,
      url: operation.path,
      ...deps.requestAuditHooks(operation),
      schema: deps.authSchemas.serviceKey(operation, deps.namespaceIdPattern),
      onRequest: async (request, reply) => {
        reply.header("Cache-Control", "no-store");
        await deps.admit(request, operation);
      },
      preValidation: async (request) => {
        deps.refuseUnstorableText(request);
        if (listing) {
          const invalidQuery = unstorableTextFailure("query", request.query);
          if (invalidQuery) {
            throw invalidQuery;
          }
        }
      },
      preHandler: async (request) => deps.resolveAuditedIdentity(request, operation),
      handler: async (request: FastifyRequest, reply: FastifyReply) => {
        const context = deps.getContext(request);
        if (!context) {
          throw dependencyUnavailable();
        }
        if (!deps.getController()) {
          throw failure(409, "RESOURCE_CONFLICT", "Bootstrap the Installation first.");
        }
        if (!creating && request.body !== undefined) {
          // The same wording as OCC's operations that take no body.
          throw failure(
            400,
            "INVALID_REQUEST",
            "The request does not match the operation contract: this operation accepts no request body.",
          );
        }
        const { selected, target, decision } = await deps.requireInstallationAdmin(
          request,
          operation,
          context,
        );
        // Names the key acted on by ID and its non-secret name; never the credential.
        const audit = (key: { id: string; servicePrincipalId: string; name: string }) => {
          const base = deps.event(
            operation,
            request,
            target,
            "mutation",
            context,
            decision.evidence,
          );
          return {
            ...base,
            details: {
              ...base.details,
              serviceKeyId: key.id,
              serviceKeyName: key.name,
              servicePrincipalId: key.servicePrincipalId,
            },
          };
        };
        // Issuing or revoking a key acts with every grant of its ServicePrincipal, so the
        // caller must already hold all of them; Installation administer alone is not enough.
        const requireCoverage = async (servicePrincipalId: string) => {
          let covered;
          try {
            covered =
              typeof selected.coversIdentityAccess === "function" &&
              (await selected.coversIdentityAccess({
                principalId: context.actorId,
                targetIdentityId: servicePrincipalId,
              })) === true;
          } catch {
            throw dependencyUnavailable();
          }
          if (covered) {
            return;
          }
          try {
            await deps.auditSink.append(
              deps.event(
                operation,
                request,
                target,
                "authorization_denial",
                context,
                decision.evidence,
                {
                  outcome: "denied",
                  reasonCode: "SERVICE_PRINCIPAL_GRANTS_NOT_COVERED",
                  decisionReason:
                    "The caller does not hold every grant of the target ServicePrincipal.",
                  details: {
                    servicePrincipalId,
                    ...(operation.method === "DELETE"
                      ? { serviceKeyId: (request.params as { keyId: string }).keyId }
                      : {}),
                  },
                },
              ),
            );
          } catch {
            throw dependencyUnavailable();
          }
          throw failure(
            403,
            "FORBIDDEN",
            "The caller does not hold every grant of the target ServicePrincipal.",
          );
        };
        if (listing) {
          const { servicePrincipalId, namespaceId, offset } = request.query as ServiceKeyQuery;
          const available = typeof selected.coversIdentityAccess === "function";
          if (servicePrincipalId === undefined) {
            if (namespaceId !== undefined || offset !== undefined) {
              throw failure(400, "INVALID_REQUEST", "Supply a ServicePrincipal ID to list keys.");
            }
            return reply.send({ data: { available, keys: [] }, meta: { requestId: request.id } });
          }
          const principal = await requireKeyPrincipal(selected, {
            servicePrincipalId,
            ...(namespaceId === undefined ? {} : { namespaceId }),
          });
          await requireCoverage(principal.id);
          let page;
          try {
            page = await deps.auth.listServiceKeys(principal, Number(offset ?? 0));
          } catch {
            throw dependencyUnavailable();
          }
          return reply.send({ data: { available, ...page }, meta: { requestId: request.id } });
        }
        if (creating) {
          const body = request.body as ServiceKeyTarget & { name: string; expiresIn?: number };
          const principal = await requireKeyPrincipal(selected, body);
          // A key carries all of its principal's grants; never issue beyond the caller's own.
          await requireCoverage(principal.id);
          let key;
          try {
            const input = {
              principal,
              name: body.name,
              ...(body.expiresIn === undefined ? {} : { expiresIn: body.expiresIn }),
            };
            if (deps.auth.serviceKeyMutations === undefined) {
              key = await deps.auth.createServiceKey(input);
              await deps.auditSink.append(audit(key));
            } else {
              key = await deps.auth.serviceKeyMutations.issue(input, audit);
            }
          } catch (error) {
            // The schema admitted this name, so a refusal is a contract mismatch, not an
            // outage: answer as the schema does for a name over its bound.
            if (error instanceof ServiceKeyNameRefused) {
              throw failure(
                400,
                "INVALID_REQUEST",
                `The request does not match the operation contract: body /name is too long (expected at most ${SERVICE_KEY_NAME_MAX_LENGTH} characters).`,
                [{ path: "/name", code: "TOO_LONG" }],
              );
            }
            if (
              error instanceof PostgresCommitOutcomeUnknownError ||
              error instanceof AuditAppendUnavailableError
            ) {
              throw error;
            }
            throw dependencyUnavailable();
          }
          reply.status(201).send({ data: key, meta: { requestId: request.id } });
        } else {
          const { keyId } = request.params as { keyId: string };
          let key;
          try {
            key = await deps.auth.getServiceKey(keyId);
          } catch {
            throw dependencyUnavailable();
          }
          if (!key) {
            throw failure(404, "NOT_FOUND", "The service API key was not found.");
          }
          // Revocation requires the same authority as issuance.
          await requireCoverage(key.servicePrincipalId);
          let removed = true;
          try {
            if (deps.auth.serviceKeyMutations === undefined) {
              await deps.auth.revokeServiceKey(key);
              await deps.auditSink.append(audit(key));
            } else {
              removed = await deps.auth.serviceKeyMutations.revoke(key, audit(key));
            }
          } catch (error) {
            if (
              error instanceof PostgresCommitOutcomeUnknownError ||
              error instanceof AuditAppendUnavailableError
            ) {
              throw error;
            }
            throw dependencyUnavailable();
          }
          if (!removed) {
            throw failure(404, "NOT_FOUND", "The service API key was not found.");
          }
          reply.send({ data: { id: key.id, revoked: true }, meta: { requestId: request.id } });
        }
      },
    });
  }
}
