import { ArchiveCapacitySamples, archiveStatus } from "../audit-archive/status.ts";
import type { AuditContentSecret, AuditEventFactory } from "@openclaw-enterprise/audit";
import type {
  AuditEvent,
  InstallationAuditCapturePolicy,
  NamespaceAuditCapturePolicy,
  OccApiRoute,
  ResourceRef,
} from "@openclaw-enterprise/contracts";
import type {
  DeployAgentAuthorization,
  OpenClawController,
  PlatformUnitOfWork,
} from "@openclaw-enterprise/occ";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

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
  readonly auditArchiveStatus:
    (() => Promise<import("../audit-archive/status.ts").ArchiveStatus>) | undefined;
  readonly auditContentSecret: AuditContentSecret | undefined;
  readonly gatewayRuntimeAuditWriter: GatewayRuntimeAuditWriter | undefined;
  readonly openShellRuntimeAudit: OpenShellRuntimeAuditOptions | undefined;
  readonly nativeAdminGatewayApiKey: (() => Promise<string>) | undefined;
  readonly setAuditReadTarget: (request: FastifyRequest, resource: ResourceRef) => void;
  readonly createPolicyEvent: (
    operation: RequestOperation,
    request: FastifyRequest,
    context: RequestContext,
    target: ResourceRef,
    kind: "access" | "mutation",
    details: Readonly<Record<string, unknown>>,
    decision: DeployAgentAuthorization,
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

interface CapturePolicyAuditPayload {
  readonly version?: string;
  readonly policy?: InstallationAuditCapturePolicy;
  readonly installationVersion?: string;
  readonly override?: {
    readonly version: string;
    readonly policy: { readonly enabled: boolean };
  } | null;
  readonly effective?: {
    readonly version: string;
    readonly enabled: boolean;
    readonly contentRetentionDays?: number;
    readonly maxItemBytes?: number;
    readonly capacityBytes?: number;
  };
}

function capturePolicyAuditDetails(
  namespace: string | undefined,
  saved: unknown,
): Readonly<Record<string, unknown>> {
  const value = saved as CapturePolicyAuditPayload;
  if (namespace === undefined) {
    return {
      policyScope: "installation",
      capturePolicyVersion: value.version,
      captureEnabled: value.policy?.enabled,
      allowNamespaceOverride: value.policy?.allowNamespaceOverride,
      allowAuditDeletion: value.policy?.allowAuditDeletion,
      ...(value.policy?.enabled
        ? {
            retentionDays: value.policy.contentRetentionDays,
            maxItemBytes: value.policy.maxItemBytes,
            capacityBytes: value.policy.capacityBytes,
          }
        : {}),
    };
  }
  const selected = value.policy ?? value.effective;
  return {
    policyScope: "namespace",
    capturePolicyVersion: value.effective?.version,
    installationPolicyVersion: value.installationVersion,
    overrideVersion: value.override?.version,
    overrideEnabled: value.override?.policy.enabled,
    captureEnabled: selected?.enabled,
    ...(value.effective?.enabled
      ? {
          retentionDays: value.effective.contentRetentionDays,
          maxItemBytes: value.effective.maxItemBytes,
          capacityBytes: value.effective.capacityBytes,
        }
      : {}),
  };
}

function prefersExtendedMonitoring(header: unknown): boolean {
  if (typeof header !== "string") {
    return false;
  }
  let quoted = false;
  let escaped = false;
  let start = 0;
  let selected = false;
  const matches = (end: number) =>
    header.slice(start, end).trim().toLowerCase() === "audit-monitoring=extended";
  for (let index = 0; index < header.length; index++) {
    const char = header[index];
    if (quoted) {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === '"') {
        quoted = false;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ",") {
      selected ||= matches(index);
      start = index + 1;
    }
  }
  return !quoted && !escaped && (selected || matches(header.length));
}

export function registerAuditRoutes(options: AuditRoutesOptions): AuditRoutes {
  const archiveSamples = new ArchiveCapacitySamples();
  const { app, auth, factory } = options;
  const auditContentSecret = options.auditContentSecret ?? options.agentAuditCursorSecret;

  if (options.agentAuditCursorSecret !== undefined) {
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
  }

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
    const extended = prefersExtendedMonitoring(request.headers.prefer);
    const storageView = (
      status: Awaited<ReturnType<OpenClawController["installationAuditStorageStatus"]>> & {
        archive: ReturnType<typeof archiveSamples.observe>;
      },
    ) => {
      if (extended) {
        return status;
      }
      const { databaseBytes: _database, archive, ...legacy } = status;
      const { state, locationId, availableBytes, totalBytes } = archive;
      return { ...legacy, archive: { state, locationId, availableBytes, totalBytes } };
    };
    const write = operation.method === "PUT";
    const namespace = operation.resourceKind === "namespace" ? params.namespaceId : undefined;
    const observe = (decision: DeployAgentAuthorization, target: ResourceRef, saved: unknown) =>
      options.createPolicyEvent(
        operation,
        request,
        context,
        target,
        write ? "mutation" : "access",
        capturePolicyAuditDetails(namespace, saved),
        decision,
      );

    try {
      const data = await auth.withSessionAuthority(admitted.session, async (): Promise<unknown> => {
        const fence = (unit: PlatformUnitOfWork) =>
          auth.holdSession(unit, admitted.session, request);
        if (operation.operationId === "getInstallationAuditStorageStatus") {
          if (options.auditArchiveStatus === undefined) {
            const initial = await controller.installationAuditStorageStatus(context.actorId, fence);
            return storageView({
              ...initial,
              archive: archiveSamples.observe(await archiveStatus(undefined), Date.now()),
            });
          }
          await controller.authorizeInstallationAuditStatus(context.actorId, fence);
          const archive = await options.auditArchiveStatus();
          // Status I/O crosses the service boundary; check the session and exact grant again.
          const current = await controller.installationAuditStorageStatus(context.actorId, fence);
          return storageView({ ...current, archive: archiveSamples.observe(archive, Date.now()) });
        }
        if (operation.operationId === "getInstallationAuditDeliveryHealth") {
          const health = await controller.installationAuditDeliveryHealth(
            context.actorId,
            fence,
            (decision, target, saved) =>
              options.createPolicyEvent(
                operation,
                request,
                context,
                target,
                "access",
                {
                  healthScope: "controller_process",
                  writerState: (saved as { writer: { state: string } }).writer.state,
                },
                decision,
              ),
          );
          if (extended) {
            return health;
          }
          const {
            oldestQueuedAt: _oldest,
            oldestQueuedAgeSeconds: _age,
            deliveredEvents: _delivered,
            observedSince: _since,
            eventsPerSecond: _rate,
            lastFailureReasonCode: _lastReason,
            lastFailureAt,
            ...writer
          } = health.writer;
          // The default shape pairs the failure times and reports them only during an incident.
          return {
            ...health,
            writer: writer.firstFailureAt ? { ...writer, lastFailureAt } : writer,
          };
        }
        if (operation.operationId === "getInstallationAuditRetentionPolicy") {
          return controller.installationAuditRetentionPolicy(
            context.actorId,
            fence,
            (decision, target, saved) =>
              options.createPolicyEvent(
                operation,
                request,
                context,
                target,
                "access",
                {
                  metadataRetentionDays: (saved as { metadata: { retentionDays: number | null } })
                    .metadata.retentionDays,
                },
                decision,
              ),
          );
        }
        return namespace === undefined
          ? controller.installationCapturePolicy(
              context.actorId,
              fence,
              write ? (body as InstallationAuditCapturePolicy) : undefined,
              observe,
            )
          : controller.namespaceCapturePolicy(
              context.actorId,
              namespace,
              fence,
              write ? (body as NamespaceAuditCapturePolicy) : undefined,
              observe,
            );
      });
      reply.header("cache-control", "no-store");
      if (
        operation.operationId === "getInstallationAuditDeliveryHealth" ||
        operation.operationId === "getInstallationAuditStorageStatus"
      ) {
        reply.header("vary", "Prefer");
        if (extended) {
          reply.header("preference-applied", "audit-monitoring=extended");
        }
      }
      reply.send({ data, meta: { requestId: request.id } });
    } catch (error) {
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
