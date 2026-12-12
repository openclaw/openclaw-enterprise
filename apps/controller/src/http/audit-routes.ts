import type { AuditContentSecret, AuditEventFactory } from "@openclaw-enterprise/audit";
import {
  InstallationAuditCapturePolicySchema,
  NamespaceAuditCapturePolicySchema,
  UpdateAuditMetadataRetentionSchema,
  type AuditEvent,
  type InstallationAuditCapturePolicy,
  type NamespaceAuditCapturePolicy,
  type OccApiRoute,
  type ResourceRef,
} from "@openclaw-enterprise/contracts";
import {
  AuditAppendUnavailableError,
  type AuditPolicyRecord,
  type DeployAgentAuthorization,
  type NamespaceAuditPolicyView,
  type OpenClawController,
  type PlatformUnitOfWork,
} from "@openclaw-enterprise/occ";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { Check } from "typebox/value";

import type { AdmittedCaller } from "../admission/admission-verifier.ts";
import type { ControllerAuth } from "../auth/index.ts";
import {
  createAgentAuditReader,
  getAgentAuditEventContent,
  getAgentAuditEventMessage,
} from "./agent-audit.ts";
import { createDeletedAgentReader } from "./deleted-agent-audit.ts";
import { failure } from "./errors.ts";
import {
  registerOpenShellRuntimeAudit,
  type OpenShellRuntimeAuditOptions,
} from "./openshell-runtime-audit.ts";
import { registerGatewayRuntimeAudit, type GatewayRuntimeAuditWriter } from "./runtime-audit.ts";
import type { RequestContext, RequestOperation } from "./types.ts";

const AUDIT_POLICY_OPERATIONS = new Set<string>([
  "getInstallationAuditDeliveryHealth",
  "getInstallationAuditRetentionPolicy",
  "updateInstallationAuditRetentionPolicy",
  "getInstallationAuditStorageStatus",
  "getInstallationAuditCapturePolicy",
  "updateInstallationAuditCapturePolicy",
  "getNamespaceAuditCapturePolicy",
  "updateNamespaceAuditCapturePolicy",
]);

const AGENT_AUDIT_OPERATIONS = new Set<string>([
  "listAgentAuditEvents",
  "getAgentAuditEventMessage",
  "getAgentAuditEventContent",
  "requestAgentAuditDeletion",
  "getAgentAuditDeletion",
  "listDeletedAgents",
  "getDeletedAgent",
]);

export function isAuditPolicyOperation(operationId: string): boolean {
  return AUDIT_POLICY_OPERATIONS.has(operationId);
}

export function isAgentAuditOperation(operationId: string): boolean {
  return AGENT_AUDIT_OPERATIONS.has(operationId);
}

export function isAuditOperation(operationId: string): boolean {
  return isAuditPolicyOperation(operationId) || isAgentAuditOperation(operationId);
}

export interface AuditRoutesOptions {
  readonly app: FastifyInstance;
  readonly getController: () => OpenClawController | undefined;
  readonly auth: ControllerAuth;
  readonly factory: AuditEventFactory;
  readonly agentAuditCursorSecret: string | undefined;
  readonly auditContentSecret: AuditContentSecret | undefined;
  readonly gatewayRuntimeAuditWriter: GatewayRuntimeAuditWriter | undefined;
  readonly openShellRuntimeAudit: OpenShellRuntimeAuditOptions | undefined;
  readonly nativeAdminGatewayApiKey: (() => Promise<string>) | undefined;
  readonly setAuditReadTarget: (request: FastifyRequest, resource: ResourceRef) => void;
  readonly logRequestAuditFailure: (
    request: FastifyRequest,
    operation: { readonly operationId: string },
    action: string,
    error: unknown,
  ) => void;
  readonly createPolicyEvent: (
    operation: RequestOperation,
    request: FastifyRequest,
    context: RequestContext,
    target: ResourceRef,
    kind: "access" | "mutation",
    details: Readonly<Record<string, unknown>>,
    decision: DeployAgentAuthorization,
    id?: string,
  ) => AuditEvent;
}

export interface AuditRouteDispatchInput {
  readonly controller: OpenClawController;
  readonly operation: OccApiRoute;
  readonly context: RequestContext;
  readonly admitted: AdmittedCaller | undefined;
  readonly request: FastifyRequest;
  readonly reply: FastifyReply;
  readonly params: Record<string, string>;
  readonly body: Record<string, unknown> | undefined;
}

export interface AuditRoutes {
  readonly auditContentSecret: AuditContentSecret | undefined;
  handle(input: AuditRouteDispatchInput): Promise<void>;
}

function installationCapturePolicyAuditDetails(
  saved: AuditPolicyRecord<InstallationAuditCapturePolicy>,
): Readonly<Record<string, unknown>> {
  return {
    policyScope: "installation",
    capturePolicyVersion: saved.version,
    captureEnabled: saved.policy.enabled,
    allowNamespaceOverride: saved.policy.allowNamespaceOverride,
    allowAuditDeletion: saved.policy.allowAuditDeletion,
    ...(saved.policy.enabled
      ? {
          retentionDays: saved.policy.contentRetentionDays,
          maxItemBytes: saved.policy.maxItemBytes,
          capacityBytes: saved.policy.capacityBytes,
        }
      : {}),
  };
}

function namespaceCapturePolicyAuditDetails(
  saved: NamespaceAuditPolicyView,
): Readonly<Record<string, unknown>> {
  return {
    policyScope: "namespace",
    capturePolicyVersion: saved.effective.version,
    installationPolicyVersion: saved.installationVersion,
    overrideVersion: saved.override?.version,
    overrideEnabled: saved.override?.policy.enabled,
    captureEnabled: saved.effective.enabled,
    ...(saved.effective.enabled
      ? {
          retentionDays: saved.effective.contentRetentionDays,
          maxItemBytes: saved.effective.maxItemBytes,
          capacityBytes: saved.effective.capacityBytes,
        }
      : {}),
  };
}

export function registerAuditRoutes(options: AuditRoutesOptions): AuditRoutes {
  const { app, auth, factory } = options;
  const auditContentSecret = options.auditContentSecret ?? options.agentAuditCursorSecret;

  app.addHook("onClose", async () => {
    try {
      options.getController()?.stopAgentAuditCapturePolicyRefresh();
    } catch {
      /* Refresh shutdown is independent of work. */
    }
  });
  app.addHook("onReady", async () => {
    try {
      await options.getController()?.prewarmAgentAuditCapturePolicy();
    } catch {
      /* Startup remains available if audit policy cannot be loaded. */
    }
  });

  if (options.gatewayRuntimeAuditWriter !== undefined) {
    registerGatewayRuntimeAudit(app, options.gatewayRuntimeAuditWriter, auditContentSecret);
  }
  if (options.openShellRuntimeAudit !== undefined) {
    registerOpenShellRuntimeAudit(app, options.openShellRuntimeAudit);
  }

  const readAgentAudit =
    options.agentAuditCursorSecret === undefined
      ? undefined
      : createAgentAuditReader(options.agentAuditCursorSecret);
  const readDeletedAgents =
    options.agentAuditCursorSecret === undefined
      ? undefined
      : createDeletedAgentReader(options.agentAuditCursorSecret);

  async function handleAuditPolicyOperation(input: AuditRouteDispatchInput): Promise<void> {
    const { controller, operation, context, admitted, request, reply, params, body } = input;
    if (admitted?.method !== "session" || !auth) {
      throw failure(401, "UNAUTHENTICATED", "A human controller session is required.");
    }
    const kind = operation.method === "PUT" ? "mutation" : "access";
    const policyEvent = (
      decision: DeployAgentAuthorization,
      target: ResourceRef,
      details: Readonly<Record<string, unknown>>,
      id?: string,
    ) =>
      options.createPolicyEvent(operation, request, context, target, kind, details, decision, id);

    try {
      const data = await auth.withSessionAuthority(admitted.session, async (): Promise<unknown> => {
        const fence = (unit: PlatformUnitOfWork) =>
          auth.holdSession(unit, admitted.session, request);
        switch (operation.operationId) {
          case "getInstallationAuditStorageStatus":
            return controller.installationAuditStorageStatus(context.actorId, fence);
          case "getInstallationAuditDeliveryHealth":
            return controller.installationAuditDeliveryHealth(
              context.actorId,
              fence,
              (decision, target, saved) =>
                policyEvent(decision, target, {
                  healthScope: "controller_process",
                  writerState: saved.writer.state,
                }),
            );
          case "getInstallationAuditRetentionPolicy":
            return controller.installationAuditRetentionPolicy(
              context.actorId,
              fence,
              (decision, target, saved) =>
                policyEvent(decision, target, {
                  metadataRetentionDays: saved.metadata.retentionDays,
                }),
            );
          case "updateInstallationAuditRetentionPolicy":
            if (!Check(UpdateAuditMetadataRetentionSchema, body)) {
              throw failure(
                400,
                "INVALID_REQUEST",
                "The request does not match the operation contract.",
              );
            }
            return controller.updateInstallationAuditRetentionPolicy(
              context.actorId,
              fence,
              body,
              (decision, target, previous, saved, id) =>
                policyEvent(
                  decision,
                  target,
                  {
                    previousMetadataRetentionDays: previous.retentionDays,
                    previousMetadataRetentionVersion: previous.version,
                    metadataRetentionDays: saved.retentionDays,
                    metadataRetentionVersion: saved.version,
                  },
                  id,
                ),
            );
          case "getInstallationAuditCapturePolicy":
            return controller.installationCapturePolicy(
              context.actorId,
              fence,
              undefined,
              (decision, target, saved) =>
                policyEvent(decision, target, installationCapturePolicyAuditDetails(saved)),
            );
          case "updateInstallationAuditCapturePolicy":
            if (!Check(InstallationAuditCapturePolicySchema, body)) {
              throw failure(
                400,
                "INVALID_REQUEST",
                "The request does not match the operation contract.",
              );
            }
            return controller.installationCapturePolicy(
              context.actorId,
              fence,
              body,
              (decision, target, saved) =>
                policyEvent(decision, target, installationCapturePolicyAuditDetails(saved)),
            );
          case "getNamespaceAuditCapturePolicy":
          case "updateNamespaceAuditCapturePolicy": {
            const namespaceId = params.namespaceId;
            if (!namespaceId) {
              throw failure(
                400,
                "INVALID_REQUEST",
                "The request does not match the operation contract.",
              );
            }
            let policy: NamespaceAuditCapturePolicy | undefined;
            if (operation.operationId === "updateNamespaceAuditCapturePolicy") {
              if (!Check(NamespaceAuditCapturePolicySchema, body)) {
                throw failure(
                  400,
                  "INVALID_REQUEST",
                  "The request does not match the operation contract.",
                );
              }
              policy = body;
            }
            return controller.namespaceCapturePolicy(
              context.actorId,
              namespaceId,
              fence,
              policy,
              (decision, target, saved) =>
                policyEvent(decision, target, namespaceCapturePolicyAuditDetails(saved)),
            );
          }
          default:
            throw failure(
              400,
              "INVALID_REQUEST",
              "The request does not match the operation contract.",
            );
        }
      });
      reply.header("cache-control", "no-store");
      reply.send({ data, meta: { requestId: request.id } });
    } catch (error) {
      if (
        operation.operationId === "updateInstallationAuditRetentionPolicy" &&
        error instanceof AuditAppendUnavailableError &&
        error.reasonCode === "AUDIT_CAPACITY_EXCEEDED"
      ) {
        options.logRequestAuditFailure(request, operation, operation.action, error);
        throw failure(
          503,
          error.reasonCode,
          "Retention was not changed. Check database disk space and the audit storage budget before retrying.",
        );
      }
      if (error instanceof RangeError) {
        throw failure(400, "INVALID_REQUEST", error.message);
      }
      throw error;
    }
  }

  async function handleAgentAuditOperation(input: AuditRouteDispatchInput): Promise<void> {
    const { controller, operation, context, admitted, request, reply, params } = input;
    const namespaceId = params.namespaceId;
    if (!namespaceId) {
      throw failure(400, "INVALID_REQUEST", "The request does not match the operation contract.");
    }
    if (operation.operationId === "listDeletedAgents") {
      if (admitted?.method !== "session") {
        throw failure(401, "UNAUTHENTICATED", "A human controller session is required.");
      }
      if (readDeletedAgents === undefined) {
        throw failure(501, "NOT_IMPLEMENTED", "Agent audit is disabled.");
      }
      options.setAuditReadTarget(request, { kind: "namespace", id: namespaceId, namespaceId });
      return readDeletedAgents({
        controller,
        auth,
        session: admitted.session,
        actorId: context.actorId,
        namespaceId,
        request,
        reply,
      });
    }

    const agentId = params.agentId;
    if (!agentId) {
      throw failure(400, "INVALID_REQUEST", "The request does not match the operation contract.");
    }
    if (admitted?.method !== "session") {
      throw failure(401, "UNAUTHENTICATED", "A human controller session is required.");
    }
    if (readAgentAudit === undefined) {
      throw failure(501, "NOT_IMPLEMENTED", "Agent audit is disabled.");
    }
    if (operation.operationId === "getDeletedAgent") {
      const data = await auth.withSessionAuthority(admitted.session, () =>
        controller.getDeletedAgent(context.actorId, namespaceId, agentId, (unit) =>
          auth.holdSession(unit, admitted.session, request),
        ),
      );
      options.setAuditReadTarget(request, { kind: "namespace", id: namespaceId, namespaceId });
      reply.header("cache-control", "no-store");
      reply.send({ data, meta: { requestId: request.id } });
      return;
    }
    if (
      operation.operationId === "requestAgentAuditDeletion" ||
      operation.operationId === "getAgentAuditDeletion"
    ) {
      const isRequest = operation.operationId === "requestAgentAuditDeletion";
      const data = await auth.withSessionAuthority(admitted.session, () =>
        controller.agentAuditDeletion(
          context.actorId,
          namespaceId,
          agentId,
          (unit) => auth.holdSession(unit, admitted.session, request),
          isRequest,
          isRequest
            ? (decision, job) =>
                factory.create({
                  kind: "mutation",
                  installationId: controller.installation.id,
                  resource: { kind: "installation", id: controller.installation.id },
                  actor: { principalId: context.actorId, kind: "principal" },
                  action: "audit.agent.deletion.requested",
                  requestId: request.id,
                  admissionDecisionId: admitted.decisionId,
                  iamDriverId: decision.decision.driverId,
                  authorization: decision.request,
                  details: {
                    targetAgentId: job.agentId,
                    targetNamespaceId: job.namespaceId,
                    policyVersion: job.policyVersion,
                    requestedAt: job.requestedAt,
                  },
                })
            : undefined,
        ),
      );
      reply.header("cache-control", "no-store");
      reply.status(isRequest ? 202 : 200).send({ data, meta: { requestId: request.id } });
      return;
    }

    const auditRead = {
      controller,
      auth,
      session: admitted.session,
      factory,
      actorId: context.actorId,
      admissionDecisionId: admitted.decisionId,
      namespaceId,
      agentId,
      request,
      reply,
    };
    if (operation.operationId === "getAgentAuditEventContent") {
      return getAgentAuditEventContent(
        auditRead,
        params.auditEventId!,
        params.ref!,
        auditContentSecret!,
      );
    }
    if (operation.operationId === "getAgentAuditEventMessage") {
      if (!options.gatewayRuntimeAuditWriter) {
        throw failure(501, "NOT_IMPLEMENTED", "Gateway runtime audit is disabled.");
      }
      return getAgentAuditEventMessage(
        auditRead,
        params.auditEventId!,
        options.nativeAdminGatewayApiKey,
      );
    }
    return readAgentAudit(auditRead);
  }

  return {
    auditContentSecret,
    handle(input: AuditRouteDispatchInput): Promise<void> {
      if (isAuditPolicyOperation(input.operation.operationId)) {
        return handleAuditPolicyOperation(input);
      }
      return handleAgentAuditOperation(input);
    },
  };
}
