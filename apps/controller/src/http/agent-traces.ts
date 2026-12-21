import { dependencyUnavailable, failure } from "./errors.ts";
import { clientDisconnectSignal } from "./request-admission.ts";
import type { RequestRateLimiter } from "./request-rate-limiter.ts";
import type { DeploymentRuntimeInput, RuntimeHandlersDeps } from "./runtime-handlers.ts";

export async function handleAgentTraces(
  {
    operation,
    context,
    request,
    reply,
    controller,
    namespaceId,
    agentId,
    params,
  }: DeploymentRuntimeInput,
  {
    agentTraceReader,
    auditSink,
    event,
  }: Pick<RuntimeHandlersDeps, "agentTraceReader" | "auditSink" | "event">,
  limiter: RequestRateLimiter,
): Promise<boolean> {
  const list = operation.operationId === "listAgentDeploymentTraces";
  if (!list && operation.operationId !== "getAgentDeploymentTrace") {
    return false;
  }
  if (agentTraceReader === undefined) {
    throw failure(501, "NOT_IMPLEMENTED", "Agent trace viewing is disabled for this Installation.");
  }
  const revision = await controller.authorizeAgentTraceRead(
    context.actorId,
    namespaceId,
    agentId,
    params.deploymentId!,
  );
  const scope = {
    namespaceId: revision.namespaceId,
    agentId: revision.agentId,
    revisionId: revision.id,
  };
  const retryAfter = limiter.consume(context.actorId);
  if (retryAfter !== undefined) {
    reply.header("retry-after", String(retryAfter));
    throw failure(429, "RATE_LIMITED", "Too many trace reads. Retry after the indicated delay.");
  }
  const signal = clientDisconnectSignal(reply);
  let data;
  try {
    if (list) {
      const query = request.query as { minutes?: string; before?: string };
      const minutes = Number(query.minutes ?? 60);
      const before = query.before === undefined ? undefined : Number(query.before);
      data = await agentTraceReader.list(scope, minutes, before, signal);
    } else {
      data = await agentTraceReader.get(scope, params.traceId!, signal);
    }
  } catch {
    throw dependencyUnavailable();
  }
  if (data === undefined) {
    throw failure(404, "NOT_FOUND", "The requested trace was not found.");
  }
  // A grant can change while Tempo is answering. Recheck before disclosing the result.
  await controller.authorizeAgentTraceRead(
    context.actorId,
    scope.namespaceId,
    scope.agentId,
    scope.revisionId,
  );
  const target = { kind: "agent" as const, id: scope.agentId, namespaceId: scope.namespaceId };
  // Write attribution before releasing the trace, without recording its fields.
  const access = event(operation, request, target, "access", context, undefined, undefined, {
    action: "read_traces",
    resource: target,
  });
  await auditSink.append({ ...access, details: { ...access.details, revisionId: revision.id } });
  reply.header("cache-control", "no-store").send({ data, meta: { requestId: request.id } });
  return true;
}
