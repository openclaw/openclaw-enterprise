import type { AuditContentSecret, AuditEventFactory, AuditSink } from "@openclaw-enterprise/audit";
import type {
  AgentRuntimeLogsQuery,
  OccApiRoute,
  ResourceRef,
} from "@openclaw-enterprise/contracts";
import { createRuntimeLogCursorCodec, type OpenClawController } from "@openclaw-enterprise/occ";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { AdmittedCaller } from "../admission/admission-verifier.ts";
import { relayAgentChat, validateChatRequestInputs } from "./agent-chat.ts";
import type { IdentityResolutionResult } from "./request-admission.ts";
import { dependencyUnavailable, failure } from "./errors.ts";
import {
  isRuntimeLogDownload,
  runtimeLogDownloadBody,
  runtimeLogDownloadFileName,
  RuntimeLogLimiter,
  runtimeLogPageBody,
  runtimeLogQuery,
  type AgentRuntimeLogsConfig,
} from "./runtime-logs.ts";
import type { CreateAuditEvent } from "./service-key-routes.ts";
import type { RequestContext, RequestOperation } from "./types.ts";

export interface RuntimeHandlersDeps {
  readonly installationId: string;
  readonly factory: AuditEventFactory;
  readonly auditSink: AuditSink;
  readonly auditContentSecret: AuditContentSecret | undefined;
  readonly nativeAdminGatewayApiKey: (() => Promise<string>) | undefined;
  readonly agentRuntimeLogs: AgentRuntimeLogsConfig | undefined;
  readonly getController: () => OpenClawController | undefined;
  readonly getAdmission: (request: FastifyRequest) => AdmittedCaller | undefined;
  readonly getContext: (request: FastifyRequest) => RequestContext | undefined;
  readonly chatDrain: {
    track(work: (abort: AbortController) => Promise<void>): Promise<void>;
  };
  readonly markChatCheckUnavailable: (request: FastifyRequest) => void;
  readonly logRequestAuditFailure: (
    request: FastifyRequest,
    operation: { readonly operationId: string },
    action: string,
    error: unknown,
  ) => void;
  readonly admit: (request: FastifyRequest, operation: RequestOperation) => Promise<void>;
  readonly resolveIdentityReadOnly: (
    request: FastifyRequest,
    operation: RequestOperation,
  ) => Promise<IdentityResolutionResult>;
  readonly finishResolveIdentity: (
    resolved: IdentityResolutionResult,
    request: FastifyRequest,
    operation: RequestOperation,
  ) => Promise<RequestContext>;
  readonly event: CreateAuditEvent;
}

export interface ChatDispatchInput {
  readonly operation: OccApiRoute;
  readonly context: RequestContext | undefined;
  readonly request: FastifyRequest;
  readonly reply: FastifyReply;
}

export interface DeploymentRuntimeInput {
  readonly controller: OpenClawController;
  readonly operation: OccApiRoute;
  readonly context: RequestContext;
  readonly request: FastifyRequest;
  readonly reply: FastifyReply;
  readonly params: Record<string, string>;
  readonly namespaceId: string;
  readonly agentId: string;
}

export function createRuntimeHandlers(deps: RuntimeHandlersDeps) {
  const runtimeLogLimiter = new RuntimeLogLimiter();
  const runtimeLogCursor =
    deps.agentRuntimeLogs?.enabled === true
      ? createRuntimeLogCursorCodec(deps.agentRuntimeLogs.cursorSecret)
      : undefined;

  async function handleChat({
    operation,
    context,
    request,
    reply,
  }: ChatDispatchInput): Promise<void> {
    const controller = deps.getController();
    const admission = deps.getAdmission(request);
    if (admission === undefined) {
      throw dependencyUnavailable();
    }
    if (controller === undefined) {
      if (context === undefined) {
        await deps.finishResolveIdentity(
          await deps.resolveIdentityReadOnly(request, operation),
          request,
          operation,
        );
      }
      throw dependencyUnavailable();
    }
    const activeController = controller;
    const { auditContentSecret } = deps;
    const { agentId } = request.params as { agentId: string };
    return deps.chatDrain.track((abort) =>
      relayAgentChat({
        installationId: deps.installationId,
        controller: activeController,
        request,
        reply,
        ...(context === undefined ? {} : { context }),
        admission,
        factory: deps.factory,
        auditSink: deps.auditSink,
        ...(auditContentSecret === undefined
          ? {}
          : {
              observeContent: (event, items) =>
                activeController.observeAgentAuditContent(event, items, auditContentSecret),
              captureMaximum: (namespaceId) =>
                activeController.agentAuditCaptureMaximum(namespaceId),
            }),
        gatewayApiKey: deps.nativeAdminGatewayApiKey,
        abort,
        permissionCheckUnavailable: () => deps.markChatCheckUnavailable(request),
        auditFailure: (error) =>
          deps.logRequestAuditFailure(request, operation, operation.action, error),
        ...(context === undefined
          ? {
              initialAdmission: async () => {
                const inputError = validateChatRequestInputs(request);
                const outcome = await activeController.withReadContext(async () => {
                  const idRes = await deps.resolveIdentityReadOnly(request, operation);
                  if (!idRes.ok) {
                    return { ok: false as const, idRes };
                  }
                  if (inputError !== undefined) {
                    return { ok: true as const, context: idRes.context };
                  }
                  const selection = await activeController.resolveAgentChat(
                    idRes.context.actorId,
                    agentId,
                    admission.admittedScope.namespaceId,
                  );
                  return { ok: true as const, context: idRes.context, selection };
                });
                if (!outcome.ok) {
                  await deps.finishResolveIdentity(outcome.idRes, request, operation);
                  throw dependencyUnavailable();
                }
                if (inputError !== undefined) {
                  throw inputError;
                }
                return {
                  context: outcome.context,
                  ...(outcome.selection === undefined ? {} : { selection: outcome.selection }),
                };
              },
            }
          : {}),
        recheckAdmission: async (actorId) => {
          await deps.admit(request, operation);
          const outcome = await activeController.withReadContext(async () => {
            const idRes = await deps.resolveIdentityReadOnly(request, operation);
            if (!idRes.ok) {
              return { ok: false as const, idRes };
            }
            if (idRes.context.actorId !== actorId) {
              throw dependencyUnavailable();
            }
            const selection = await activeController.resolveAgentChat(
              idRes.context.actorId,
              agentId,
              admission.admittedScope.namespaceId,
            );
            return { ok: true as const, selection };
          });
          if (!outcome.ok) {
            await deps.finishResolveIdentity(outcome.idRes, request, operation);
            throw dependencyUnavailable();
          }
          return outcome.selection;
        },
      }),
    );
  }

  async function handleDeploymentRuntime({
    controller,
    operation,
    context,
    request,
    reply,
    params,
    namespaceId,
    agentId,
  }: DeploymentRuntimeInput): Promise<boolean> {
    if (
      operation.operationId !== "getAgentDeploymentRuntime" &&
      operation.operationId !== "getAgentDeploymentRuntimeLogs"
    ) {
      return false;
    }

    if (runtimeLogCursor === undefined) {
      throw failure(
        501,
        "NOT_IMPLEMENTED",
        "Agent runtime status and logs are disabled for this Installation.",
      );
    }
    // Authorization comes first, inside the controller: a denied caller is refused (and
    // audited) without taking a token, and only authorized Driver reads are limited.
    const admitRead = <T>(read: () => Promise<T>): Promise<T> => {
      runtimeLogLimiter.admit(context.actorId, agentId);
      return runtimeLogLimiter.run(read);
    };
    // A client that disconnects cancels its Driver reads.
    const disconnected = new AbortController();
    const onClose = () => {
      if (!reply.raw.writableEnded) {
        disconnected.abort();
      }
    };
    reply.raw.once("close", onClose);
    if (request.raw.aborted || reply.raw.destroyed) {
      onClose();
    }
    try {
      if (operation.operationId === "getAgentDeploymentRuntime") {
        const description = await controller.describeAgentRuntime(
          context.actorId,
          namespaceId,
          agentId,
          params.deploymentId as string,
          disconnected.signal,
          admitRead,
        );
        reply.send({ data: description, meta: { requestId: request.id } });
        return true;
      }
      const target: ResourceRef = { kind: "agent", id: agentId, namespaceId };
      const query = request.query as AgentRuntimeLogsQuery;
      const download = isRuntimeLogDownload(query);
      // A download is a fresh snapshot; it never continues a follow view.
      if (download && query.cursor !== undefined) {
        throw failure(
          400,
          "INVALID_REQUEST",
          "The request does not match the operation contract: querystring /cursor cannot be combined with /download; a download always starts a new view.",
          [{ path: "/cursor", code: "INVALID_VALUE" }],
        );
      }
      const logQuery = runtimeLogQuery(query);
      const page = await controller.readAgentRuntimeLogs(
        context.actorId,
        namespaceId,
        agentId,
        params.deploymentId as string,
        logQuery,
        {
          codec: runtimeLogCursor,
          signal: disconnected.signal,
          admitRead,
          // Once per view or download, before the first Driver read; failure means
          // no content.
          admitView: async (admission, grant) => {
            const base = deps.event(
              operation,
              request,
              target,
              "access",
              context,
              undefined,
              undefined,
              { action: grant.action, resource: target },
            );
            await deps.auditSink.append({
              ...base,
              details: { ...base.details, runtimeLogs: { ...admission } },
            });
          },
        },
      );
      if (download) {
        reply
          .header("content-type", "text/plain; charset=utf-8")
          .header(
            "content-disposition",
            `attachment; filename="${runtimeLogDownloadFileName(page, agentId, logQuery.previous)}"`,
          )
          .send(runtimeLogDownloadBody(page, agentId, logQuery.previous));
        return true;
      }
      reply.send({ data: runtimeLogPageBody(page), meta: { requestId: request.id } });
      return true;
    } finally {
      reply.raw.off("close", onClose);
    }
  }

  return { handleChat, handleDeploymentRuntime };
}
