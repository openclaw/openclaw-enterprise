import type { AuditSink } from "@openclaw-enterprise/audit";
import type { OccApiRoute, PermissionAction, ResourceRef } from "@openclaw-enterprise/contracts";
import type {
  HarnessResolver,
  OpenClawController,
  PlatformUnitOfWork,
} from "@openclaw-enterprise/occ";
import { match } from "ts-pattern";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { AdmittedCaller } from "../admission/admission-verifier.ts";
import type { ControllerAuth } from "../auth/index.ts";
import { discoverMcpAuthorization } from "../connections/mcp-discovery.ts";
import { isAgentAutomationOperation, relayAgentAutomation } from "./agent-automations.ts";
import { isAuditOperation, type AuditRoutes } from "./audit-routes.ts";
import { connectionTemplateHandlers } from "./connection-templates.ts";
import {
  extraJsonDepthBelow,
  validateConfiguration,
  type createDiscoveryHandlers,
} from "./discovery-handlers.ts";
import { jsonPointer } from "./error-details.ts";
import { dependencyUnavailable, failure } from "./errors.ts";
import type { createInstallationHandlers } from "./installation-handlers.ts";
import type { createNamespaceHandlers } from "./namespace-handlers.ts";
import { permissionAdvice } from "./permission-advice.ts";
import { clientAgent } from "./agents.ts";
import type { IdentityResolutionResult } from "./request-admission.ts";
import type { createRuntimeHandlers } from "./runtime-handlers.ts";
import type { CreateAuditEvent } from "./service-key-routes.ts";
import type { RequestContext, ResourceHandlers } from "./types.ts";

export interface OperationDispatcherDeps {
  readonly installationId: string;
  readonly connectionOrigin: string | undefined;
  readonly auth: ControllerAuth;
  readonly resolveHarness: HarnessResolver;
  readonly auditSink: AuditSink;
  readonly getDiscoverMcpAuthorization: () => typeof discoverMcpAuthorization | undefined;
  readonly nativeAdminGatewayApiKey: (() => Promise<string>) | undefined;
  readonly getController: () => OpenClawController | undefined;
  readonly getContext: (request: FastifyRequest) => RequestContext | undefined;
  readonly resolveIdentityReadOnly: (
    request: FastifyRequest,
    operation: OccApiRoute,
  ) => Promise<IdentityResolutionResult>;
  readonly finishResolveIdentity: (
    resolved: IdentityResolutionResult,
    request: FastifyRequest,
    operation: OccApiRoute,
  ) => Promise<RequestContext>;
  readonly getAdmission: (request: FastifyRequest) => AdmittedCaller | undefined;
  readonly callerMay: (
    actorId: string,
    action: PermissionAction,
    resource: ResourceRef,
  ) => Promise<boolean>;
  readonly callerDecision: (
    actorId: string,
    action: PermissionAction,
    resource: ResourceRef,
  ) => Promise<{ readonly allowed: boolean; readonly restricted: boolean }>;
  readonly setAuditReadTarget: (request: FastifyRequest, resource: ResourceRef) => void;
  readonly event: CreateAuditEvent;
  readonly auditRoutes: AuditRoutes;
  readonly installationHandlers: ReturnType<typeof createInstallationHandlers>;
  readonly namespaceHandlers: ReturnType<typeof createNamespaceHandlers>;
  readonly discoveryHandlers: ReturnType<typeof createDiscoveryHandlers>;
  readonly runtimeHandlers: ReturnType<typeof createRuntimeHandlers>;
  readonly resourceHandlers: ResourceHandlers;
}

export type PureDbReadContextOperationId = Extract<
  OccApiRoute["operationId"],
  "listNamespaces" | "getNamespace" | "listAgents" | "getAgent"
>;

const PURE_DB_READ_CONTEXT_OPERATIONS: ReadonlySet<PureDbReadContextOperationId> =
  new Set<PureDbReadContextOperationId>([
    "listNamespaces",
    "getNamespace",
    "listAgents",
    "getAgent",
  ]);

export function isPureDbReadContextOperation(
  operationId: OccApiRoute["operationId"],
): operationId is PureDbReadContextOperationId {
  return PURE_DB_READ_CONTEXT_OPERATIONS.has(operationId as PureDbReadContextOperationId);
}

async function executePureDbRead(
  activeController: OpenClawController,
  actorId: string,
  params: Record<string, string>,
  operationId: PureDbReadContextOperationId,
): Promise<{ readonly data: unknown; readonly auditTarget?: ResourceRef }> {
  return match(operationId)
    .with("listNamespaces", async () => ({
      data: await activeController.listNamespaces(actorId),
    }))
    .with("getNamespace", async () => {
      const namespaceId = params.namespaceId;
      if (!namespaceId) {
        throw failure(400, "INVALID_REQUEST", "The request does not match the operation contract.");
      }
      const namespace = await activeController.getNamespace(actorId, namespaceId);
      return {
        data: namespace,
        auditTarget: {
          kind: "namespace" as const,
          id: namespace.id,
          namespaceId: namespace.id,
        },
      };
    })
    .with("listAgents", async () => {
      const namespaceId = params.namespaceId;
      if (!namespaceId) {
        throw failure(400, "INVALID_REQUEST", "The request does not match the operation contract.");
      }
      const agents = await activeController.listAgents(actorId, namespaceId);
      return { data: agents.map(clientAgent) };
    })
    .with("getAgent", async () => {
      const namespaceId = params.namespaceId;
      const agentId = params.agentId;
      if (!namespaceId || !agentId) {
        throw failure(400, "INVALID_REQUEST", "The request does not match the operation contract.");
      }
      const agent = await activeController.getAgentForBrowsing(actorId, namespaceId, agentId);
      return {
        data: clientAgent(agent),
        auditTarget: {
          kind: "agent" as const,
          id: agent.id,
          namespaceId: agent.namespaceId,
        },
      };
    })
    .exhaustive();
}

export function createOperationDispatcher(deps: OperationDispatcherDeps) {
  const {
    installationId,
    connectionOrigin,
    auth,
    resolveHarness,
    auditSink,
    nativeAdminGatewayApiKey,
    getController,
    getContext,
    resolveIdentityReadOnly,
    finishResolveIdentity,
    getAdmission,
    callerMay,
    callerDecision,
    setAuditReadTarget,
    event,
    auditRoutes,
    installationHandlers,
    namespaceHandlers,
    discoveryHandlers,
    runtimeHandlers,
    resourceHandlers,
  } = deps;

  return async function perform(
    request: FastifyRequest,
    reply: FastifyReply,
    operation: OccApiRoute,
  ): Promise<void> {
    const context = getContext(request);
    if (operation.operationId === "chatWithAgent") {
      return runtimeHandlers.handleChat({ operation, context, request, reply });
    }
    const params = request.params as Record<string, string>;
    if (isPureDbReadContextOperation(operation.operationId)) {
      const activeController = getController();
      if (!activeController) {
        if (context === undefined) {
          await finishResolveIdentity(
            await resolveIdentityReadOnly(request, operation),
            request,
            operation,
          );
        }
        throw failure(404, "NOT_FOUND", "The requested platform resource was not found.");
      }
      const pureOp = operation.operationId;
      if (context === undefined) {
        const outcome = await activeController.withReadContext(async () => {
          const idRes = await resolveIdentityReadOnly(request, operation);
          if (!idRes.ok) {
            return { ok: false as const, idRes };
          }
          const readResult = await executePureDbRead(
            activeController,
            idRes.context.actorId,
            params,
            pureOp,
          );
          return { ok: true as const, readResult };
        });
        if (!outcome.ok) {
          await finishResolveIdentity(outcome.idRes, request, operation);
          return;
        }
        if (outcome.readResult.auditTarget !== undefined) {
          setAuditReadTarget(request, outcome.readResult.auditTarget);
        }
        reply.send({ data: outcome.readResult.data, meta: { requestId: request.id } });
        return;
      }
      const readResult = await activeController.withReadContext(() =>
        executePureDbRead(activeController, context.actorId, params, pureOp),
      );
      if (readResult.auditTarget !== undefined) {
        setAuditReadTarget(request, readResult.auditTarget);
      }
      reply.send({ data: readResult.data, meta: { requestId: request.id } });
      return;
    }
    if (!context) {
      throw dependencyUnavailable();
    }
    const body = request.body as Record<string, unknown> | undefined;
    if (body !== undefined) {
      const extraLevelBelow = extraJsonDepthBelow(operation.operationId);
      validateConfiguration(
        body,
        extraLevelBelow === undefined
          ? undefined
          : `/${extraLevelBelow.map(jsonPointer).join("/")}`,
      );
    }

    // TODO(RFC-0034): Remove this guard when the ModelProvider implementation is available.
    if (
      (body &&
        "modelProviderId" in body &&
        ["createAgent", "provisionAgent", "validateAgentCreate", "updateAgent"].includes(
          operation.operationId,
        )) ||
      [
        "listModelProviders",
        "getModelProvider",
        "createModelProvider",
        "updateModelProvider",
        "listUsableModelProviders",
      ].includes(operation.operationId)
    ) {
      throw failure(
        501,
        "NOT_IMPLEMENTED",
        "Named model providers are unavailable on this controller.",
      );
    }

    if (operation.operationId === "bootstrapInstallation") {
      return installationHandlers.bootstrapInstallation({
        operation,
        context,
        request,
        reply,
        body,
      });
    }

    const controller = getController();
    if (!controller) {
      throw failure(404, "NOT_FOUND", "The requested platform resource was not found.");
    }

    if (await installationHandlers.handle({ controller, operation, context, request, reply })) {
      return;
    }

    const templateHandler = connectionTemplateHandlers[operation.operationId];
    if (templateHandler) {
      const admitted = getAdmission(request);
      if (!admitted) {
        throw failure(503, "DEPENDENCY_UNAVAILABLE", "The request admission is unavailable.");
      }
      const session = admitted.method === "session" ? admitted.session : undefined;
      const run = () =>
        templateHandler({
          ...(session && {
            holdSession: (unit: PlatformUnitOfWork) => auth.holdSession(unit, session, request),
          }),
          publicOrigin: connectionOrigin,
          meta: { requestId: request.id },
          discover: deps.getDiscoverMcpAuthorization() ?? discoverMcpAuthorization,
          controller,
          actorId: context.actorId,
          request,
          reply,
          mutationEvent: (details) =>
            event(
              operation,
              request,
              { kind: "installation", id: installationId },
              "mutation",
              context,
              undefined,
              { outcome: "success", details },
            ),
        });
      if (
        session &&
        operation.method !== "GET" &&
        operation.operationId !== "discoverConnectionTemplate"
      ) {
        await auth.withSessionAuthority(session, run);
      } else {
        await run();
      }
      return;
    }

    if (isAuditOperation(operation.operationId)) {
      return auditRoutes.handle({
        controller,
        operation,
        context,
        admitted: getAdmission(request),
        request,
        reply,
        params,
        body,
      });
    }

    if (
      await namespaceHandlers.handleCollection({
        controller,
        operation,
        context,
        request,
        reply,
        body,
      })
    ) {
      return;
    }

    const namespaceId = params.namespaceId;
    if (!namespaceId) {
      throw failure(400, "INVALID_REQUEST", "The request does not match the operation contract.");
    }

    if (
      await namespaceHandlers.handleNamespace({
        controller,
        operation,
        context,
        request,
        reply,
        namespaceId,
      })
    ) {
      return;
    }

    if (operation.operationId === "getNamespaceCallerPermissions") {
      const data = await permissionAdvice[operation.operationId]({
        controller,
        actorId: context.actorId,
        namespaceId,
        installationId,
        callerMay,
      });
      reply.send({ data, meta: { requestId: request.id } });
      return;
    }

    if (
      await discoveryHandlers.handle({
        controller,
        operation,
        context,
        request,
        reply,
        params,
        body,
        namespaceId,
      })
    ) {
      return;
    }

    const resourceHandler = resourceHandlers[operation.operationId];
    if (resourceHandler) {
      await resourceHandler({
        controller,
        resolveHarness,
        context,
        request,
        reply,
        params,
        body,
        namespaceId,
        setAuditReadTarget: (resource) => setAuditReadTarget(request, resource),
        callerMay: (action, resource) => callerMay(context.actorId, action, resource),
        transactIAM: async (work) => {
          const admitted = getAdmission(request);
          if (admitted === undefined) {
            throw failure(503, "DEPENDENCY_UNAVAILABLE", "The request admission is unavailable.");
          }
          if (admitted.method !== "session") {
            return controller.transact(work);
          }
          return auth.withSessionAuthority(admitted.session, () =>
            controller.transact(async (unit) => {
              await auth.holdSession(unit, admitted.session, request);
              const result = await work(unit);
              // Recheck the session after the protected policy and audit work.
              await auth.holdSession(unit, admitted.session, request);
              return result;
            }),
          );
        },
        mutationEvent: (resource, details, authorization, failure) => {
          const recorded = event(
            operation,
            request,
            resource,
            "mutation",
            context,
            undefined,
            failure === undefined
              ? undefined
              : { outcome: "failure", reasonCode: failure.reasonCode },
            undefined,
            authorization,
          );
          return details === undefined
            ? recorded
            : { ...recorded, details: { ...recorded.details, ...details } };
        },
      });
      return;
    }

    const agentId = params.agentId;
    if (!agentId) {
      throw failure(400, "INVALID_REQUEST", "The request does not match the operation contract.");
    }

    if (isAgentAutomationOperation(operation.operationId)) {
      if (getAdmission(request)?.method !== "session") {
        throw failure(403, "FORBIDDEN", "Agent automations require a human controller session.");
      }
      await relayAgentAutomation({
        controller,
        actorId: context.actorId,
        operation,
        request,
        reply,
        gatewayApiKey: nativeAdminGatewayApiKey,
        auditMutation: async (reason) => {
          await auditSink.append(
            event(
              operation,
              request,
              { kind: "agent", id: agentId, namespaceId },
              "mutation",
              context,
              undefined,
              reason === undefined ? undefined : { outcome: "failure", reasonCode: reason },
            ),
          );
        },
      });
      return;
    }

    if (operation.operationId === "getAgentCallerPermissions") {
      const data = await permissionAdvice[operation.operationId]({
        controller,
        actorId: context.actorId,
        namespaceId,
        agentId,
        callerDecision,
        callerMay,
      });
      reply.send({ data, meta: { requestId: request.id } });
      return;
    }

    if (
      await runtimeHandlers.handleDeploymentRuntime({
        controller,
        operation,
        context,
        request,
        reply,
        params,
        namespaceId,
        agentId,
      })
    ) {
      return;
    }

    throw failure(404, "NOT_FOUND", "The requested platform resource was not found.");
  };
}
