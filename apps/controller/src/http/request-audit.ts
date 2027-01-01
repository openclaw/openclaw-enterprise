import {
  BackgroundAuditDelivery,
  type AuditEventFactory,
  type AuditSink,
} from "@openclaw-enterprise/audit";
import {
  API_REQUEST_AUDIT_ACTIONS,
  type AgentRuntimeLogsQuery,
  type ApiRequestAuditObservation,
  type AuditEvent,
  type AuditEventKind,
  type AuthorizationEvidence,
  type IAMDriver,
  type ResourceRef,
} from "@openclaw-enterprise/contracts";
import {
  AuditAppendUnavailableError,
  AuthorizationDeniedError,
  PostgresCommitOutcomeUnknownError,
  type DeployAgentAuthorization,
  type OpenClawController,
} from "@openclaw-enterprise/occ";
import type { FastifyBaseLogger, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AdmittedCaller } from "../admission/admission-verifier.ts";
import { isAuthCommitOutcomeUnknown } from "../auth/index.ts";
import type { RecordAuthorizationDenial } from "./auth-routes.ts";
import { dependencyUnavailable, failure } from "./errors.ts";
import { operationTarget } from "./request-admission.ts";
import { isRuntimeLogDownload, RUNTIME_LOG_DOWNLOAD_ACTION } from "./runtime-logs.ts";
import type { CreateAuditEvent, RequestAuditHooks } from "./service-key-routes.ts";
import type { RequestContext, RequestOperation } from "./types.ts";

declare module "fastify" {
  interface FastifyContextConfig {
    auditManagementRequest?: true;
  }
}

// Fastify closes the listener before this child hook runs. Disconnected handlers and
// in-flight result audits can still need State. Keep it alive until they settle.
function requestAuditDrain(routes: FastifyInstance) {
  const pending = new Map<string, string>();
  type Uncertain = "COMMIT_OUTCOME_UNKNOWN" | "AUDIT_RESULT_UNCONFIRMED";
  let closing:
    | {
        done: () => void;
        finished: boolean;
        started: number;
        reconcile?: { requestId: string; code: Uncertain };
      }
    | undefined;
  let announced = false;
  let reported = false;

  function report(level: "info" | "warn", event: Record<string, unknown>) {
    try {
      routes.log[level](event);
    } catch {
      // A failed diagnostic must neither skip the wait nor prevent State cleanup.
    }
  }
  void routes.register(async (scope) => {
    scope.addHook("onClose", (_instance, done) => {
      const first = pending.entries().next();
      if (first.done) {
        closing = { done, finished: true, started: performance.now() };
        done();
        return;
      }
      closing = { done, finished: false, started: performance.now() };
      const [requestId, operationId] = first.value;
      announced = true;
      report("info", {
        event: "http.audit_drain_started",
        pending: pending.size,
        requestId,
        operationId,
      });
    });
  });

  return {
    start(requestId: string, operationId: string) {
      if (closing !== undefined) {
        if (!closing.finished) {
          // Fastify still runs onSend for this 503 response. Hold State open until
          // its result audit settles so it cannot race State cleanup.
          pending.set(requestId, operationId);
        }
        throw dependencyUnavailable();
      }
      // Chat can hijack the response and bypass onSend.
      if (operationId !== "chatWithAgent") {
        pending.set(requestId, operationId);
      }
    },
    beginResult(requestId: string, operationId: string) {
      if (!closing?.finished) {
        pending.set(requestId, operationId);
      }
    },
    finish(requestId: string, saved: boolean, commitUnknown: boolean) {
      if (!pending.delete(requestId) || closing === undefined || closing.finished) {
        return;
      }
      if (commitUnknown || !saved) {
        closing.reconcile ??= {
          requestId,
          code: commitUnknown ? "COMMIT_OUTCOME_UNKNOWN" : "AUDIT_RESULT_UNCONFIRMED",
        };
      }
      if (pending.size === 0) {
        closing.finished = true;
        closing.done();
      }
    },
    backgroundStart(event: AuditEvent | undefined, count: number) {
      if (!announced && closing && event && count > 0) {
        announced = true;
        report("info", {
          event: "http.audit_drain_started",
          pending: count,
          requestId: event.requestId,
          operationId: event.details?.operationId,
        });
      }
    },
    backgroundFinish(
      disposition: { event: AuditEvent; outcome: "lost" | "unconfirmed" } | undefined,
    ) {
      if (!announced || !closing || reported) {
        return;
      }
      reported = true;
      const event = {
        event: "http.audit_drain_finished",
        durationMs: Math.round(performance.now() - closing.started),
      };
      const reconcile =
        closing.reconcile ??
        (disposition
          ? {
              requestId: disposition.event.requestId,
              code:
                disposition.outcome === "lost" ? "AUDIT_RESULT_LOST" : "AUDIT_RESULT_UNCONFIRMED",
            }
          : undefined);
      if (reconcile) {
        report("warn", { ...event, outcome: "reconcile", ...reconcile });
      } else {
        report("info", { ...event, outcome: "queued" });
      }
    },
  };
}

// Fastify does not wait for hijacked chat relays on close. Abort active relays and hold State
// open briefly so each relay's terminal audit can finish before root onClose ends the pool.
function agentChatDrain(routes: FastifyInstance) {
  const active = new Set<{ readonly abort: AbortController; readonly done: Promise<void> }>();
  let closing = false;
  void routes.register(async (scope) => {
    scope.addHook("onClose", async () => {
      closing = true;
      if (active.size === 0) {
        return;
      }
      const pending: Promise<void>[] = [];
      for (const entry of active) {
        if (!entry.abort.signal.aborted) {
          entry.abort.abort(
            failure(503, "DEPENDENCY_UNAVAILABLE", "The controller is shutting down."),
          );
        }
        pending.push(entry.done);
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.allSettled(pending),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 5_000);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    });
  });

  return {
    track(work: (abort: AbortController) => Promise<void>): Promise<void> {
      if (closing) {
        throw dependencyUnavailable();
      }
      const abort = new AbortController();
      let resolveDone!: () => void;
      const done = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });
      const entry = { abort, done };
      active.add(entry);
      return work(abort).finally(() => {
        active.delete(entry);
        resolveDone();
      });
    },
  };
}

/** Log views and downloads share a route and permissions but not an audit action. */
export function auditAction(operation: RequestOperation, request: FastifyRequest): string {
  return operation.operationId === "getAgentDeploymentRuntimeLogs" &&
    isRuntimeLogDownload(request.query as AgentRuntimeLogsQuery)
    ? RUNTIME_LOG_DOWNLOAD_ACTION
    : operation.action;
}

export interface RequestAuditDeps {
  readonly app: FastifyInstance;
  readonly installationId: string;
  readonly factory: AuditEventFactory;
  readonly auditSink: AuditSink;
  readonly durableRequestAuditSink: AuditSink | undefined;
  readonly logger: FastifyBaseLogger | undefined;
  readonly getController: () => OpenClawController | undefined;
  readonly selectedIAMDriver: () => IAMDriver;
  readonly getAdmission: (request: FastifyRequest) => AdmittedCaller | undefined;
  readonly getContext: (request: FastifyRequest) => RequestContext | undefined;
  readonly resolveIdentity: (request: FastifyRequest, operation: RequestOperation) => Promise<void>;
}

export interface RequestAudit {
  readonly auditSink: AuditSink;
  readonly requestAuditSink: AuditSink | undefined;
  readonly chatDrain: {
    track(work: (abort: AbortController) => Promise<void>): Promise<void>;
  };
  readonly event: CreateAuditEvent;
  readonly auditAction: (operation: RequestOperation, request: FastifyRequest) => string;
  readonly denial: RecordAuthorizationDenial;
  readonly rejectedMutation: (
    operation: RequestOperation,
    request: FastifyRequest,
    context: RequestContext,
    reasonCode: string,
  ) => Promise<void>;
  readonly logRequestAuditFailure: (
    request: FastifyRequest,
    operation: { readonly operationId: string },
    action: string,
    error: unknown,
  ) => void;
  readonly appendRequestAudit: (
    sink: AuditSink,
    request: FastifyRequest,
    operation: { readonly operationId: string; readonly method: string },
    observation: ApiRequestAuditObservation,
  ) => Promise<boolean>;
  readonly setAuditReadTarget: (request: FastifyRequest, resource: ResourceRef) => void;
  readonly markChatCheckUnavailable: (request: FastifyRequest) => void;
  readonly requireRequestAuditAdmission: (
    request: FastifyRequest,
    operation: { readonly operationId: string; readonly method: string },
  ) => Promise<void>;
  readonly resolveAuditedIdentity: (
    request: FastifyRequest,
    operation: RequestOperation,
  ) => Promise<void>;
  readonly requestAuditHooks: RequestAuditHooks;
  readonly beginRequest: (request: FastifyRequest) => void;
  readonly isAuditManaged: (request: FastifyRequest) => boolean;
  readonly recordRequestError: (request: FastifyRequest, error: unknown) => void;
}

export function createRequestAudit(deps: RequestAuditDeps): RequestAudit {
  const { app, installationId, factory } = deps;
  const deliveries = new Map<AuditSink, BackgroundAuditDelivery>();
  const pendingResults = new Map<string, AuditEvent>();
  let drainingDeliveries = false;
  let drainDisposition: { event: AuditEvent; outcome: "lost" | "unconfirmed" } | undefined;

  const backgroundSink = (sink: AuditSink): AuditSink => {
    let delivery = deliveries.get(sink);
    if (delivery === undefined) {
      delivery = new BackgroundAuditDelivery({
        write: async (event) => {
          await sink.append(event);
        },
        onDisposition: (event, outcome) => {
          const result = pendingResults.get(event.id);
          pendingResults.delete(event.id);
          if (
            drainingDeliveries &&
            event.action === API_REQUEST_AUDIT_ACTIONS.result &&
            outcome !== "delivered"
          ) {
            drainDisposition ??= { event: result ?? event, outcome };
          }
        },
        report: (health) => {
          try {
            deps.logger?.warn({ event: "audit.delivery_health", ...health });
          } catch {
            /* Independent diagnostic. */
          }
        },
      });
      deliveries.set(sink, delivery);
    }
    return {
      append: async (event) => {
        if (event.action === API_REQUEST_AUDIT_ACTIONS.result && pendingResults.size < 1024) {
          pendingResults.set(event.id, event);
        }
        delivery.enqueue(event);
      },
    };
  };

  const auditSink = backgroundSink(deps.auditSink);
  const requestAuditSink =
    deps.durableRequestAuditSink === undefined
      ? undefined
      : backgroundSink(deps.durableRequestAuditSink);

  // Child scopes close before composition's root State hook. Register this child
  // before the request/chat drains so producers finish before their queues close.
  void app.register(async (scope) => {
    scope.addHook("onClose", async () => {
      drain?.backgroundStart(
        pendingResults.values().next().value ?? drainDisposition?.event,
        pendingResults.size || (drainDisposition ? 1 : 0),
      );
      await Promise.all([...deliveries.values()].map((delivery) => delivery.close()));
      drain?.backgroundFinish(drainDisposition);
    });
  });
  app.addHook("preClose", async () => {
    // Result delivery can fail while request producers are still draining,
    // before the delivery child receives onClose.
    drainingDeliveries = true;
  });

  const drain = requestAuditSink === undefined ? undefined : requestAuditDrain(app);
  const chatDrain = agentChatDrain(app);

  const requestAuditState = new WeakMap<
    FastifyRequest,
    {
      denialObserved: boolean;
      resultSelected: boolean;
      readTarget?: ResourceRef;
      reasonCode?: "COMMIT_OUTCOME_UNKNOWN" | "PERMISSION_CHECK_UNAVAILABLE";
    }
  >();

  app.addHook("onRoute", (route) => {
    if (route.config?.auditManagementRequest !== true) {
      return;
    }
    const handle = route.handler;
    route.handler = async function (request, reply) {
      // Wait for the asynchronous onSend audit when a handler called reply.send().
      const payload: unknown = await handle.call(this, request, reply);
      return payload === undefined ? reply : payload;
    };
  });

  function workloadAttribution(request: FastifyRequest, context?: RequestContext) {
    const admitted = deps.getAdmission(request);
    return context && admitted?.method === "agent_workload"
      ? { actorWorkload: admitted.workload }
      : undefined;
  }

  function event(
    operation: RequestOperation,
    request: FastifyRequest,
    resource: ResourceRef,
    kind: AuditEventKind,
    context?: RequestContext,
    evidence?: AuthorizationEvidence,
    result?: {
      readonly id?: string;
      readonly outcome: "success" | "denied" | "failure";
      readonly reasonCode?: string;
      // A route's own denial explanation. It passes through the factory with the rest of the
      // event, so its reason is redacted and capped and its details are redacted.
      readonly decisionReason?: string;
      readonly details?: Readonly<Record<string, unknown>>;
    },
    authorization?: NonNullable<AuthorizationDeniedError["authorization"]>,
    validatedAuthorization?: Readonly<DeployAgentAuthorization>,
  ): AuditEvent {
    const authorizationEvidence = validatedAuthorization?.decision.evidence ?? evidence;
    const outcome = result?.outcome ?? (kind === "authorization_denial" ? "denied" : "success");
    const evidenceDetails =
      context === undefined || authorizationEvidence === undefined
        ? undefined
        : {
            iamEvidence: {
              ...(authorizationEvidence.identityId === undefined
                ? {}
                : { identityId: authorizationEvidence.identityId }),
              groupIds: authorizationEvidence.groupIds,
              bindingIds: authorizationEvidence.bindingIds,
              roleIds: authorizationEvidence.roleIds,
              restrictionIds: authorizationEvidence.restrictionIds,
            },
          };
    // A request admitted by a service key names that key (its non-secret ID), so an
    // administrator can tell which of a ServicePrincipal's keys acted. `serviceKeyId` stays
    // the key a key-management event acts on.
    const admitted = deps.getAdmission(request);
    const actorDetails =
      admitted?.method === "api_key" && admitted.serviceKeyId !== undefined
        ? { actorServiceKeyId: admitted.serviceKeyId }
        : workloadAttribution(request, context);
    const details =
      result?.details === undefined && actorDetails === undefined
        ? evidenceDetails
        : { ...evidenceDetails, ...result?.details, ...actorDetails };
    return factory.create({
      ...(result?.id === undefined ? {} : { id: result.id }),
      installationId,
      ...(resource.namespaceId === undefined ? {} : { namespaceId: resource.namespaceId }),
      kind,
      source: "occ",
      requestId: request.id,
      ...(context === undefined
        ? { actor: { unresolved: true } }
        : {
            actor: {
              principalId: context.actorId,
              issuer: context.issuer,
              subject: context.subject,
            },
            admissionDecisionId: context.admissionDecisionId,
            iamDriverId: validatedAuthorization?.decision.driverId ?? deps.selectedIAMDriver().id,
            authorization: validatedAuthorization?.request ?? {
              principalId: context.actorId,
              action: authorization?.action ?? operation.iamAction,
              // Namespace IAM policy routes are admitted by administer on the
              // Installation (plus reads), never by a Namespace administer check.
              resource:
                authorization?.resource ??
                (operation.authorizationTarget === "namespace_iam"
                  ? { kind: "installation", id: installationId }
                  : operationTarget(
                      operation,
                      installationId,
                      request.params as Record<string, unknown>,
                    )),
            },
            ...(authorizationEvidence === undefined
              ? {}
              : {
                  ...(outcome === "denied" && authorizationEvidence.restrictionIds.length > 0
                    ? { decisionReason: "A matching Restriction denied the operation." }
                    : {}),
                }),
          }),
      ...(result?.decisionReason === undefined ? {} : { decisionReason: result.decisionReason }),
      ...(details === undefined ? {} : { details }),
      action: auditAction(operation, request),
      resource,
      outcome,
      ...(result?.reasonCode === undefined
        ? kind === "authorization_denial"
          ? { reasonCode: "AUTHORIZATION_DENIED" }
          : {}
        : { reasonCode: result.reasonCode }),
    });
  }

  async function denial(
    operation: RequestOperation,
    request: FastifyRequest,
    kind: "authorization_denial",
    context?: RequestContext,
    evidence?: AuthorizationEvidence,
    authorization?: NonNullable<AuthorizationDeniedError["authorization"]>,
    explanation?: {
      readonly decisionReason: string;
      readonly reasonCode?: string;
      readonly details: Readonly<Record<string, unknown>>;
      readonly requireAuditWrite?: true;
    },
  ): Promise<void> {
    const audit = requestAuditState.get(request);
    if (audit !== undefined) {
      audit.denialObserved = true;
    }
    try {
      // Chat has no Namespace path input, so it needs the stored Agent target.
      // Other operations keep the requested audit target, separate from enforcement.
      await auditSink.append(
        event(
          operation,
          request,
          operation.operationId === "chatWithAgent" && authorization !== undefined
            ? authorization.resource
            : operationTarget(operation, installationId, request.params as Record<string, unknown>),
          kind,
          context,
          evidence,
          explanation === undefined ? undefined : { outcome: "denied", ...explanation },
          authorization,
        ),
      );
    } catch (error) {
      logRequestAuditFailure(request, operation, auditAction(operation, request), error);
    }
  }

  async function rejectedMutation(
    operation: RequestOperation,
    request: FastifyRequest,
    context: RequestContext,
    reasonCode: string,
  ): Promise<void> {
    try {
      await auditSink.append(
        event(
          operation,
          request,
          operationTarget(operation, installationId, request.params as Record<string, unknown>),
          "mutation",
          context,
          undefined,
          { outcome: "failure", reasonCode },
        ),
      );
    } catch (error) {
      logRequestAuditFailure(request, operation, auditAction(operation, request), error);
    }
  }

  function logRequestAuditFailure(
    request: FastifyRequest,
    operation: { readonly operationId: string },
    action: string,
    error: unknown,
  ): void {
    let code = "AUDIT_WRITE_FAILED";
    if (error instanceof PostgresCommitOutcomeUnknownError) {
      code = "AUDIT_COMMIT_OUTCOME_UNKNOWN";
    } else if (error instanceof AuditAppendUnavailableError && error.reasonCode !== undefined) {
      code = error.reasonCode;
    }
    app.log.error({
      event: "http.audit_append_failed",
      requestId: request.id,
      action,
      operationId: operation.operationId,
      code,
    });
  }

  async function appendRequestAudit(
    sink: AuditSink,
    request: FastifyRequest,
    operation: { readonly operationId: string; readonly method: string },
    observation: ApiRequestAuditObservation,
  ): Promise<boolean> {
    const context = deps.getContext(request);
    const resource: ResourceRef =
      ("readTarget" in observation ? observation.readTarget : undefined) ??
      (context && deps.getAdmission(request)?.method === "agent_workload"
        ? operationTarget(
            context.operation,
            installationId,
            request.params as Record<string, unknown>,
          )
        : { kind: "installation", id: installationId });
    try {
      await sink.append(
        factory.create({
          installationId,
          ...(resource.namespaceId === undefined ? {} : { namespaceId: resource.namespaceId }),
          kind: "api_request",
          action: observation.action,
          outcome: observation.outcome,
          resource,
          actor: context === undefined ? { unresolved: true } : { principalId: context.actorId },
          requestId: request.id,
          ...(context === undefined ? {} : { admissionDecisionId: context.admissionDecisionId }),
          ...("reasonCode" in observation ? { reasonCode: observation.reasonCode } : {}),
          details: {
            ...workloadAttribution(request, context),
            operationId: operation.operationId,
            method: request.method === "HEAD" ? "HEAD" : operation.method,
            ...("statusCode" in observation ? { statusCode: observation.statusCode } : {}),
          },
        }),
      );
      return true;
    } catch (error) {
      logRequestAuditFailure(request, operation, observation.action, error);
      return false;
    }
  }

  function setAuditReadTarget(request: FastifyRequest, resource: ResourceRef): void {
    const audit = requestAuditState.get(request);
    if (audit !== undefined) {
      audit.readTarget = resource;
    }
  }

  function markChatCheckUnavailable(request: FastifyRequest): void {
    const audit = requestAuditState.get(request);
    if (audit !== undefined) {
      audit.reasonCode = "PERMISSION_CHECK_UNAVAILABLE";
    }
  }

  async function requireRequestAuditAdmission(
    request: FastifyRequest,
    operation: { readonly operationId: string; readonly method: string },
  ): Promise<void> {
    const audit = requestAuditState.get(request);
    if (
      requestAuditSink !== undefined &&
      deps.getController() !== undefined &&
      audit !== undefined &&
      !audit.resultSelected
    ) {
      drain?.start(request.id, operation.operationId);
      await appendRequestAudit(requestAuditSink, request, operation, {
        action: API_REQUEST_AUDIT_ACTIONS.admitted,
        outcome: "success",
      });
    }
  }

  async function resolveAuditedIdentity(request: FastifyRequest, operation: RequestOperation) {
    await deps.resolveIdentity(request, operation);
    await requireRequestAuditAdmission(request, operation);
  }

  function requestAuditHooks(operation: { readonly operationId: string; readonly method: string }) {
    if (requestAuditSink === undefined) {
      return {};
    }
    return {
      config: { auditManagementRequest: true as const },
      onSend: async (request: FastifyRequest, reply: FastifyReply, payload: unknown) => {
        const audit = requestAuditState.get(request);
        if (audit === undefined || audit.resultSelected || deps.getController() === undefined) {
          return payload;
        }
        // Record the first selected response once, even if a transport error re-enters onSend.
        audit.resultSelected = true;
        if (isAuthCommitOutcomeUnknown(request)) {
          audit.reasonCode = "COMMIT_OUTCOME_UNKNOWN";
        }
        const statusCode = reply.statusCode;
        let outcome: "success" | "denied" | "failure" = "success";
        if (
          statusCode < 500 &&
          (audit.denialObserved || statusCode === 401 || statusCode === 403)
        ) {
          outcome = "denied";
        } else if (statusCode >= 400) {
          outcome = "failure";
        }
        const readTarget =
          outcome === "success" && statusCode === 200 ? audit.readTarget : undefined;
        // Audit delivery must preserve the response already selected.
        let saved = false;
        drain?.beginResult(request.id, operation.operationId);
        try {
          saved = await appendRequestAudit(requestAuditSink, request, operation, {
            action: API_REQUEST_AUDIT_ACTIONS.result,
            outcome,
            statusCode,
            ...(readTarget === undefined ? {} : { readTarget }),
            ...(audit.reasonCode === undefined ? {} : { reasonCode: audit.reasonCode }),
          });
        } finally {
          drain?.finish(request.id, saved, audit.reasonCode === "COMMIT_OUTCOME_UNKNOWN");
        }
        return payload;
      },
    };
  }

  function beginRequest(request: FastifyRequest): void {
    if (request.routeOptions.config.auditManagementRequest === true) {
      requestAuditState.set(request, { denialObserved: false, resultSelected: false });
    }
  }

  function isAuditManaged(request: FastifyRequest): boolean {
    return requestAuditState.has(request);
  }

  function recordRequestError(request: FastifyRequest, error: unknown): void {
    const operation = deps.getContext(request)?.operation;
    const audit = requestAuditState.get(request);
    if (audit !== undefined && operation !== undefined) {
      if (error instanceof AuditAppendUnavailableError) {
        logRequestAuditFailure(request, operation, auditAction(operation, request), error);
      } else if (error instanceof PostgresCommitOutcomeUnknownError) {
        audit.reasonCode = "COMMIT_OUTCOME_UNKNOWN";
        app.log.error({
          event: "http.commit_outcome_unknown",
          requestId: request.id,
          operationId: operation.operationId,
          code: "COMMIT_OUTCOME_UNKNOWN",
        });
      }
    }
  }

  return {
    auditSink,
    requestAuditSink,
    chatDrain,
    event,
    auditAction,
    denial,
    rejectedMutation,
    logRequestAuditFailure,
    appendRequestAudit,
    setAuditReadTarget,
    markChatCheckUnavailable,
    requireRequestAuditAdmission,
    resolveAuditedIdentity,
    requestAuditHooks,
    beginRequest,
    isAuditManaged,
    recordRequestError,
  };
}
