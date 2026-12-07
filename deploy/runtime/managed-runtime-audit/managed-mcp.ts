import { randomUUID } from "node:crypto";

import type { ToolDelivery } from "./tool-delivery.ts";
import { runtimeAuditReference } from "./runtime-reference.ts";
import type { RuntimeToolRow, ToolAuditAction, ToolAuditSink } from "./tool-audit-types.ts";

type ManagedToolContext = { runId?: string; toolCallId?: unknown };
type RuntimeIdentity = {
  operationalRunInstance?: { runId?: string };
  delegatedAuthority?: { turnClaim?: { runId: string; sessionId: string } };
};
type RequestScope = {
  client?: { internal?: { agentRuntimeIdentity?: RuntimeIdentity } };
  context?: { validateAgentRuntimeApprovalAuthority?(identity: RuntimeIdentity): boolean };
  signal?: AbortSignal;
};
type ResolveSession = (turnId: string) => string | undefined;
type ReviewResult = { id?: unknown; reviewerId?: unknown; decision: string };
type InvokeResult = { ok: boolean; payload?: { isError?: unknown; content?: unknown } };
type PolicyDecision = "allow" | "deny" | "require_approval";

// The two OCE plugins load from separate directories and share the Gateway process.
// Expose only a recorder for the managed policy's own invocation.
const recorder = Symbol.for("oce.runtime-audit.managed-mcp");
const registry: typeof globalThis & { [recorder]?: unknown } = globalThis;

function invocationScope(
  request: RequestScope | undefined,
  resolveSession: ResolveSession,
): { turnId?: string; sessionId?: string } {
  // The Gateway sets internal identity on the authenticated client. Neither
  // node.invoke parameters nor a caller's idempotency key establish turn scope.
  const identity = request?.client?.internal?.agentRuntimeIdentity;
  const turnId = identity?.operationalRunInstance?.runId;
  if (
    !identity ||
    !turnId ||
    request?.context?.validateAgentRuntimeApprovalAuthority?.(identity) !== true
  ) {
    return {};
  }
  const claim = identity.delegatedAuthority?.turnClaim;
  const sessionId = claim?.runId === turnId ? claim.sessionId : resolveSession(turnId);
  return { turnId, ...(sessionId ? { sessionId } : {}) };
}

function exactReference(value: unknown): value is string {
  return typeof value === "string" && !!value && runtimeAuditReference(value) === value;
}

function mcpOutcome(result: InvokeResult) {
  if (!result.ok) {
    // The policy SDK does not expose whether the transport failed before or after dispatch.
    return "unknown";
  }
  if (result.payload?.isError === true) {
    return "failed";
  }
  return Array.isArray(result.payload?.content) ? "succeeded" : "unknown";
}

export function registerManagedMcpAudit(
  sink: Pick<ToolAuditSink, "emit" | "requireRecord">,
  resolveSession: ResolveSession,
  getRequestScope: () => RequestScope | undefined,
  delivery: Exclude<ToolDelivery, "none"> = "require_ack",
) {
  let warned = false;
  function observe(row: RuntimeToolRow) {
    try {
      sink.emit(row);
    } catch {
      if (!warned) {
        warned = true;
        process.emitWarning(
          "Managed MCP could not queue an audit observation. Records are missing.",
        );
      }
    }
  }

  function begin(toolName: string, context: ManagedToolContext | undefined) {
    const request = getRequestScope();
    const scope = invocationScope(request, resolveSession);
    // Only the native policy context can supply a verified tool reference.
    // A caller-controlled idempotency key or MCP argument cannot bind an audit record.
    const nativeId =
      scope.turnId && context?.runId === scope.turnId && exactReference(context?.toolCallId)
        ? context.toolCallId
        : undefined;
    const fields = {
      observedBy: "managed_mcp",
      ...scope,
      toolName,
      toolCallId: nativeId ?? `local-${randomUUID()}`,
    };
    const event = (action: ToolAuditAction, details?: Record<string, unknown>): RuntimeToolRow => ({
      action:
        action === "tool_attempt.authorized"
          ? "agent.tool_attempt.authorized"
          : `openclaw.runtime.${action}`,
      ...fields,
      ...details,
    });
    const save = async (row: RuntimeToolRow) => {
      if (delivery === "async") {
        observe(row);
        request?.signal?.throwIfAborted();
        return;
      }
      try {
        await sink.requireRecord(row, request?.signal);
        request?.signal?.throwIfAborted();
      } catch {
        throw new Error("The control plane could not record the managed tool audit event.");
      }
    };
    let approvalId: string | undefined;
    return {
      async decide(decision: PolicyDecision) {
        const requested = event("tool_call.requested");
        const decided = event("policy.decided", { policy: "managed_mcp_policy", decision });
        if (decision === "deny") {
          observe(requested);
          observe(decided);
          return;
        }
        await save(requested);
        await save(decided);
      },
      async review<Result extends ReviewResult>(openReview: () => Promise<Result>) {
        // Own one stable reference before opening the native approval dialog.
        // The SDK supplies its internal record ID only after that dialog closes.
        approvalId = randomUUID();
        await save(event("approval.requested", { approvalId, reviewerType: "human" }));
        let result: Result | undefined;
        try {
          request?.signal?.throwIfAborted();
          result = await openReview();
        } finally {
          const decision = result?.decision;
          const row = event("approval.resolved", {
            approvalId,
            reviewerType: "human",
            ...(exactReference(result?.id) ? { nativeApprovalId: result.id } : {}),
            ...(exactReference(result?.reviewerId) ? { reviewerId: result.reviewerId } : {}),
            decision: decision === "allow-once" || decision === "deny" ? decision : "unavailable",
          });
          if (decision === "allow-once") {
            await save(row);
          } else {
            observe(row);
          }
        }
        return result;
      },
      async dispatch<Result extends InvokeResult>(invoke: () => Promise<Result>) {
        request?.signal?.throwIfAborted();
        const attemptId = randomUUID();
        const attempt = { attemptId, ...(approvalId && { approvalId }) };
        // Only the managed policy reaches dispatch after granting permission. Its
        // observation cannot stand in for the control plane's strict admission.
        observe(event("tool_attempt.authorized", attempt));
        if (delivery === "require_ack") {
          await save(event("tool_attempt.admitted", attempt));
        }
        request?.signal?.throwIfAborted();
        let outcome = "unknown";
        observe(event("tool_attempt.started", { attemptId }));
        try {
          request?.signal?.throwIfAborted();
          const result = await invoke();
          outcome = mcpOutcome(result);
          return result;
        } finally {
          observe(event("tool_attempt.completed", { attemptId, outcome }));
        }
      },
    };
  }
  registry[recorder] = begin;
  return () => {
    if (registry[recorder] === begin) {
      delete registry[recorder];
    }
  };
}
