import { randomUUID } from "node:crypto";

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
  sink: Pick<ToolAuditSink, "emit">,
  resolveSession: ResolveSession,
  getRequestScope: () => RequestScope | undefined,
) {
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
    const save = (row: RuntimeToolRow) => {
      try {
        sink.emit(row);
      } catch {
        /* Recording cannot change the policy decision or tool effect. */
      }
    };
    let approvalId: string | undefined;
    let attemptId: string | undefined;
    return {
      decide(decision: PolicyDecision) {
        save(event("tool_call.requested"));
        save(event("policy.decided", { policy: "managed_mcp_policy", decision }));
      },
      reviewRequested() {
        approvalId = randomUUID();
        save(event("approval.requested", { approvalId, reviewerType: "human" }));
      },
      reviewResolved(result: ReviewResult | undefined) {
        if (!approvalId) return;
        const decision = result?.decision;
        save(
          event("approval.resolved", {
            approvalId,
            reviewerType: "human",
            ...(exactReference(result?.id) ? { nativeApprovalId: result.id } : {}),
            ...(exactReference(result?.reviewerId) ? { reviewerId: result.reviewerId } : {}),
            decision: decision === "allow-once" || decision === "deny" ? decision : "unavailable",
          }),
        );
      },
      attemptStarted() {
        attemptId = randomUUID();
        save(event("tool_attempt.authorized", { attemptId, ...(approvalId && { approvalId }) }));
        save(event("tool_attempt.started", { attemptId }));
      },
      attemptCompleted(result: InvokeResult | undefined) {
        if (attemptId)
          save(
            event("tool_attempt.completed", {
              attemptId,
              outcome: result ? mcpOutcome(result) : "unknown",
            }),
          );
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
