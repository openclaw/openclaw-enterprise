import { randomUUID } from "node:crypto";

import { runtimeAuditReference } from "./runtime-reference.ts";
import { createToolContentLinks } from "./tool-content.ts";
import type {
  RuntimeToolRow,
  ToolApprovalInput,
  ToolAuditSink,
  ToolIdentity,
  ToolReviewSink,
  ToolScope,
} from "./tool-audit-types.ts";
import { remember } from "./util.mjs";

type CallScope = { sessionId: string; runId: string; toolCallId: string };
type ObservedBy = "runtime" | "gateway_hook";
type ReviewerType = "auto" | "human";
type ApprovalStage = "requested" | "resolved";
type Approval = {
  approvalId: string;
  decision: string | undefined;
  occurredAt: string | undefined;
  policy: string | undefined;
  reviewerType: ReviewerType;
  reviewTrigger: string | undefined;
  reviewerId: unknown;
};

type TrackedCall = {
  identity: ToolIdentity & { toolName: string };
  request: RuntimeToolRow;
  requestQueued: boolean;
  requestAcknowledged?: boolean;
  attempts: number;
  completed: boolean;
  approvals: Map<string, Set<ApprovalStage>>;
  native?: boolean;
  attemptId?: string;
  admissionRefused?: boolean;
  auditDenyRecorded?: boolean;
  toolPolicyDenyRecorded?: boolean;
};
type PendingApprovals = Map<string, Map<ApprovalStage, Approval>>;

type AgentToolEvent = {
  sessionId?: string;
  runId?: string;
  ts?: number;
  stream?: string;
  data?: Record<string, unknown> & {
    approvalId?: unknown;
    attemptId?: unknown;
    decision?: string;
    kind?: string;
    name?: string;
    outcome?: string;
    phase?: string;
    pluginId?: string;
    resolvedAtMs?: number;
    reviewId?: unknown;
    reviewerId?: unknown;
    reviewTrigger?: string;
    status?: string;
    toolCallId?: string;
    toolName?: string;
  };
};

type ToolDiagnostic = ToolScope & {
  type: string;
  ts?: number;
  sourceTimestampMs?: number;
  toolName?: string;
  toolOwner?: string;
  toolSource?: string;
  terminalReason?: string;
  errorCode?: string;
  deniedReason?: string;
};

const maxTrackedCalls = 4096;
const maxPendingApprovals = 8;
const reference = /^[^\s\x00-\x1f\x7f-\x9f]{1,256}$/u;
const registeredToolName = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,255}$/u;
const reviewTriggers = new Set<unknown>([
  "approval-required",
  "allowlist-miss",
  "strict-inline-eval",
  "heredoc",
  "execution-plan-miss",
  "unavailable",
]);
const nativeReviewDecisions = new Map<unknown, string>([
  ["allow-once", "allow-once"],
  ["deny", "deny"],
  ["ask", "require_approval"],
]);
const nativeAttemptOutcomes = new Set<unknown>([
  "succeeded",
  "failed",
  "cancelled",
  "unknown",
  "blocked",
]);
const humanDecisions = new Set<unknown>([
  "allow-once",
  "allow-always",
  "allow-session",
  "deny",
  "expired",
  "cancelled",
  "unavailable",
]);
const autoDecisions = new Set<unknown>([
  "allow-once",
  "deny",
  "expired",
  "cancelled",
  "unavailable",
  "require_approval",
]);
export const toolAdmissionBudgetMs = 4_000;
export const toolAdmissionRefused = Object.freeze({
  block: true,
  blockReason: "OpenClaw Control Plane could not record tool admission.",
});

// A dedicated OpenClaw worker runs shell and file tools in its Sandbox. The
// pinned worker runs no Gateway hook first, so the Gateway only observes them.
export function toolAuditStartedMessage(source: string, workerRunsTools: boolean) {
  return workerRunsTools
    ? `Runtime audit started for ${source}. Gateway tool calls require audit admission. ` +
        "Worker tools run without it and are recorded after they start."
    : `Runtime audit started for ${source}. Tool calls require audit admission.`;
}

export const toolDiagnosticTypes = [
  "tool.execution.started",
  "tool.execution.completed",
  "tool.execution.error",
  "tool.execution.blocked",
];

function isReference(value: unknown): value is string {
  return typeof value === "string" && reference.test(value);
}

function isCallScope(scope: ToolScope): scope is CallScope {
  return isReference(scope.sessionId) && isReference(scope.runId) && isReference(scope.toolCallId);
}

function keyFor({ sessionId, runId, toolCallId }: CallScope) {
  return JSON.stringify([sessionId, runId, toolCallId]);
}

function nativeAttemptKey(scope: ToolScope, attemptId: string) {
  return JSON.stringify([isCallScope(scope) ? keyFor(scope) : undefined, attemptId]);
}

function approvalEntryKey(approvalId: string, reviewerType: ReviewerType) {
  return JSON.stringify([reviewerType, approvalId]);
}

function approvalStage(decision: string | undefined): ApprovalStage {
  return decision === undefined ? "requested" : "resolved";
}

function eventTime(timestamp?: number) {
  return timestamp !== undefined &&
    Number.isFinite(timestamp) &&
    timestamp > 0 &&
    timestamp < 253402300800000
    ? new Date(timestamp).toISOString()
    : new Date().toISOString();
}

function diagnosticOutcome(event: ToolDiagnostic) {
  if (event.type === "tool.execution.completed") {
    return "succeeded";
  }
  if (event.type === "tool.execution.blocked") {
    return "blocked";
  }
  if (
    event.errorCode === "tool_outcome_unknown" ||
    event.terminalReason === "timed_out" ||
    event.toolSource === "channel" ||
    event.toolSource === "mcp" ||
    event.toolOwner === "node-mcp"
  ) {
    return "unknown";
  }
  return event.terminalReason === "cancelled" ? "cancelled" : "failed";
}

export function createToolAudit(
  sink: ToolAuditSink & ToolReviewSink,
  readMessageId?: (sessionId: string, runId: string) => string | undefined,
  isManagedMcpTool: (toolName: string) => boolean = () => false,
  admissionBudgetMs = toolAdmissionBudgetMs,
  sessionFor: (runId: string | undefined) => string | undefined = () => undefined,
  workerRunsTools = false,
) {
  const calls = new Map<string, TrackedCall>();
  const pendingApprovals = new Map<string, PendingApprovals>();
  const { observeTranscript, acceptReview, bindPendingReviews } = createToolContentLinks(
    sink,
    normalizedToolName,
  );

  function scopeFor(
    sessionId: string | undefined,
    runId: string | undefined,
    toolCallId: string | undefined,
  ): ToolScope {
    const resolved = sessionId ?? sessionFor(runId);
    return { sessionId: resolved, runId, toolCallId };
  }

  function approve(call: TrackedCall, approval: Approval) {
    const { approvalId, decision, occurredAt, policy, reviewerType, reviewTrigger, reviewerId } =
      approval;
    // A different verdict for an existing review must reach the durable
    // record. An in-memory "resolved" flag would hide the conflict.
    if (decision && reviewerType === "auto") {
      acceptReview(call.identity, { ...approval, decision });
      return;
    }
    const entryKey = approvalEntryKey(approvalId, reviewerType);
    const stage = approvalStage(decision);
    let stages = call.approvals.get(entryKey);
    if (stages?.has(stage)) {
      return;
    }
    if (!stages) {
      if (call.approvals.size >= maxPendingApprovals) {
        return;
      }
      stages = new Set();
      call.approvals.set(entryKey, stages);
    }
    stages.add(stage);
    if (!decision && policy) {
      sink.emit({
        action: "openclaw.runtime.policy.decided",
        ...call.identity,
        observedBy: "runtime",
        occurredAt,
        policy,
        decision: "require_approval",
      });
    }
    sink.emit({
      action: decision
        ? "openclaw.runtime.approval.resolved"
        : "openclaw.runtime.approval.requested",
      ...call.identity,
      observedBy: "runtime",
      occurredAt,
      approvalId,
      reviewerType,
      ...(reviewerType === "auto" ? { reviewTrigger } : {}),
      ...(decision ? { decision } : {}),
      ...(decision && reviewerType === "human" && isReference(reviewerId) ? { reviewerId } : {}),
    });
  }

  function normalizedToolName(toolName: string) {
    return sink.source === "codex" && (toolName === "bash" || toolName === "exec_command")
      ? "exec"
      : toolName;
  }

  function rememberCall(
    scope: ToolScope,
    toolName: string | undefined,
    occurredAt: string | undefined,
    observedBy: ObservedBy,
    acceptAttempt?: (name: string, current: TrackedCall | undefined) => boolean | undefined,
  ) {
    if (
      !isCallScope(scope) ||
      typeof toolName !== "string" ||
      !registeredToolName.test(toolName) ||
      runtimeAuditReference(toolName) !== toolName ||
      isManagedMcpTool(toolName)
    ) {
      return;
    }
    const name = normalizedToolName(toolName);
    const key = keyFor(scope);
    const current = calls.get(key);
    if (current && current.identity.toolName !== name) {
      return;
    }
    // Check the durable attempt before emitting a request for a call that
    // has left the cache or is being replayed after a Gateway restart.
    if (acceptAttempt && !acceptAttempt(name, current)) {
      return;
    }
    if (current) {
      return current;
    }
    const messageId = readMessageId?.(scope.sessionId, scope.runId);
    // Review metadata goes to disk before the transport encodes it. A
    // message is addressable only with the original safe session and ID.
    const canLinkMessage =
      isReference(messageId) &&
      runtimeAuditReference(messageId) === messageId &&
      runtimeAuditReference(scope.sessionId) === scope.sessionId;
    const identity = {
      sessionId: scope.sessionId,
      turnId: scope.runId,
      ...(canLinkMessage ? { messageId } : {}),
      toolCallId: scope.toolCallId,
      toolName: name,
    };
    const request: RuntimeToolRow = {
      action: "openclaw.runtime.tool_call.requested",
      ...identity,
      observedBy,
      eventId: randomUUID(),
      occurredAt,
    };
    const call: TrackedCall = {
      identity,
      request,
      requestQueued: observedBy === "runtime",
      attempts: 0,
      completed: false,
      approvals: new Map(),
    };
    remember(calls, key, call, maxTrackedCalls);
    if (call.requestQueued) {
      sink.emit(request);
    }
    for (const stages of pendingApprovals.get(key)?.values() ?? []) {
      for (const approval of stages.values()) {
        approve(call, approval);
      }
    }
    pendingApprovals.delete(key);
    if (sink.source === "codex") {
      bindPendingReviews(call.identity);
    }
    return call;
  }

  function recordAdmissionRefusal(call: TrackedCall, callerSignal: AbortSignal | undefined) {
    // Stock diagnostics have no attempt ID. After a refusal their call-level
    // block could be our own, so do not report a second policy denial.
    call.admissionRefused = true;
    if (!call.requestAcknowledged && !call.requestQueued) {
      call.requestQueued = true;
      sink.emit(call.request);
    }
    if (!callerSignal?.aborted && !call.auditDenyRecorded) {
      call.auditDenyRecorded = true;
      sink.emit({
        action: "openclaw.runtime.policy.decided",
        ...call.identity,
        observedBy: "gateway_hook",
        policy: "gateway_tool_audit",
        decision: "deny",
      });
    }
  }

  function recordApproval({
    sessionId,
    runId,
    toolCallId,
    toolName,
    approvalId,
    decision,
    occurredAt,
    policy,
    reviewerType = "human",
    reviewTrigger,
    reviewerId,
  }: ToolApprovalInput) {
    const scope = scopeFor(sessionId, runId, toolCallId);
    if (
      !isCallScope(scope) ||
      !isReference(approvalId) ||
      (reviewerType !== "auto" && reviewerType !== "human") ||
      (reviewerType === "auto" && !reviewTriggers.has(reviewTrigger)) ||
      (decision !== undefined &&
        !(reviewerType === "human" ? humanDecisions : autoDecisions).has(decision))
    ) {
      return;
    }
    const key = keyFor(scope);
    const approval: Approval = {
      approvalId,
      decision,
      occurredAt,
      policy,
      reviewerType,
      reviewTrigger,
      reviewerId,
    };
    const known = calls.get(key);
    if (
      known &&
      toolName !== undefined &&
      normalizedToolName(toolName) !== known.identity.toolName
    ) {
      return;
    }
    const call = known ?? rememberCall(scope, toolName, occurredAt, "runtime");
    if (call) {
      approve(call, approval);
      return;
    }
    // A Guardian decision can arrive before its tool start, or after the
    // Gateway restarts. Keep it on disk so a future start can bind its name.
    if (reviewerType === "auto" && decision && toolName === undefined) {
      acceptReview(
        { sessionId: scope.sessionId, turnId: scope.runId, toolCallId: scope.toolCallId },
        { ...approval, decision },
      );
      return;
    }
    const pending: PendingApprovals = pendingApprovals.get(key) ?? new Map();
    const entryKey = approvalEntryKey(approvalId, reviewerType);
    const stage = approvalStage(decision);
    let stages = pending.get(entryKey);
    if (stages?.has(stage)) {
      return;
    }
    if (!stages) {
      if (pending.size >= maxPendingApprovals) {
        return;
      }
      stages = new Map();
      pending.set(entryKey, stages);
    }
    stages.set(stage, approval);
    remember(pendingApprovals, key, pending, maxTrackedCalls);
  }

  function observeNativeTool({ sessionId, runId, ts, data }: AgentToolEvent) {
    // Plugin-side event publishers attach their own ID. Native execution
    // events originate in the harness or its worker relay.
    if (sink.source !== "openclaw" || !data || data.pluginId !== undefined) {
      return;
    }
    const scope = scopeFor(sessionId, runId, data.toolCallId);
    const occurredAt = eventTime(ts);
    if (data.phase === "review") {
      const decision = nativeReviewDecisions.get(data.decision);
      if (!decision || !reviewTriggers.has(data.reviewTrigger) || data.name !== "exec") {
        return;
      }
      recordApproval({
        ...scope,
        toolName: data.name,
        approvalId: data.reviewId,
        reviewerType: "auto",
        reviewTrigger: data.reviewTrigger,
        decision,
        occurredAt,
      });
      return;
    }
    if (
      !isReference(data.attemptId) ||
      (data.phase !== "attempt_started" && data.phase !== "attempt_completed") ||
      (data.phase === "attempt_completed" && !nativeAttemptOutcomes.has(data.outcome))
    ) {
      return;
    }
    const started = data.phase === "attempt_started";
    const key = nativeAttemptKey(scope, data.attemptId);
    const call = rememberCall(scope, data.name, occurredAt, "runtime", (name) =>
      sink.recordNativeAttempt?.(key, name, started ? "started" : "completed"),
    );
    if (!call) {
      return;
    }
    // A native attempt has its own start and end. The stock wrapper outcome
    // describes the whole call and must not complete this attempt a second time.
    call.native = true;
    sink.emit({
      action: started
        ? "openclaw.runtime.tool_attempt.started"
        : "openclaw.runtime.tool_attempt.completed",
      ...call.identity,
      observedBy: "runtime",
      occurredAt,
      attemptId: data.attemptId,
      ...(started ? {} : { outcome: data.outcome }),
    });
  }

  // The runtime exposes verified human identities only through this private
  // callback. A label on a public chat progress event cannot identify the reviewer.
  function observeApprovalDecision({ sessionId, runId, ts, data }: AgentToolEvent) {
    // A late settlement can outlive its session. A reused run ID cannot identify it.
    if (
      !isReference(sessionId) ||
      data?.phase !== "resolved" ||
      (data.kind !== "exec" && data.kind !== "plugin") ||
      data.pluginId === "oce-managed-mcp-policy" ||
      !humanDecisions.has(data.decision)
    ) {
      return;
    }
    recordApproval({
      sessionId,
      runId,
      toolCallId: data.toolCallId,
      toolName: data.toolName ?? (data.kind === "exec" ? "exec" : undefined),
      approvalId: data.approvalId,
      reviewerType: "human",
      reviewerId: data.reviewerId,
      decision: data.decision,
      occurredAt: eventTime(data.resolvedAtMs ?? ts),
    });
  }

  return {
    recordApproval,
    observeTranscript,
    observeNativeTool,
    observeApprovalDecision,
    async beforeToolCall(
      event: { toolName: string; toolCallId?: string; attemptId?: string },
      context: { sessionId?: string; runId?: string; abortSignal?: AbortSignal },
    ) {
      if (isManagedMcpTool(event.toolName)) {
        return;
      }
      const scope = {
        sessionId: context.sessionId,
        runId: context.runId,
        toolCallId: event.toolCallId,
      };
      if (!scope.sessionId || !scope.runId || !scope.toolCallId) {
        // The Gateway cannot assign a turn to a direct or background caller without these IDs.
        return;
      }
      const nativeAttemptId = sink.source === "openclaw" ? event.attemptId : undefined;
      if (nativeAttemptId !== undefined && !isReference(nativeAttemptId)) {
        return toolAdmissionRefused;
      }
      const attemptId = nativeAttemptId ?? randomUUID();
      const attemptKey =
        nativeAttemptId === undefined ? undefined : nativeAttemptKey(scope, nativeAttemptId);
      let untrackedRefusal = false;
      const call = rememberCall(
        scope,
        event.toolName,
        eventTime(),
        "gateway_hook",
        attemptKey
          ? (name, current) => {
              const accepted = sink.recordNativeAttempt?.(attemptKey, name, "pending");
              if (!accepted) {
                if (current) {
                  recordAdmissionRefusal(current, context.abortSignal);
                } else {
                  untrackedRefusal = true;
                }
              }
              return accepted;
            }
          : undefined,
      );
      if (!call) {
        // After a restart or cache eviction the refused call is not in memory.
        // Track it so that the stock block diagnostic is not a tool policy denial.
        const refused =
          untrackedRefusal && rememberCall(scope, event.toolName, eventTime(), "gateway_hook");
        if (refused) {
          recordAdmissionRefusal(refused, context.abortSignal);
        }
        return toolAdmissionRefused;
      }
      if (attemptKey) {
        call.native = true;
      }
      const deadline = AbortSignal.timeout(admissionBudgetMs);
      const callerSignal = context.abortSignal;
      const signal = callerSignal ? AbortSignal.any([callerSignal, deadline]) : deadline;
      ++call.attempts;
      try {
        if (!call.requestAcknowledged) {
          await sink.requireRecord(call.request, signal);
          call.requestAcknowledged = true;
        }
        await sink.requireRecord(
          {
            action: "openclaw.runtime.tool_attempt.admitted",
            ...call.identity,
            observedBy: "gateway_hook",
            attemptId,
          },
          signal,
        );
        signal.throwIfAborted();
        if (attemptKey) {
          if (!sink.recordNativeAttempt(attemptKey, call.identity.toolName, "admitted")) {
            throw new Error("Failed to mark native attempt admitted.");
          }
        } else {
          call.attemptId = attemptId;
        }
      } catch {
        if (attemptKey) {
          sink.recordNativeAttempt(attemptKey, call.identity.toolName, "refused");
        }
        recordAdmissionRefusal(call, callerSignal);
        return toolAdmissionRefused;
      }
    },
    observeAgentEvent({ sessionId, runId, stream, data, ts }: AgentToolEvent) {
      // The first start binds the tool name to the call ID. A bundled plugin
      // must not claim that ID before the runtime reports a real approval.
      if (!data || data.pluginId !== undefined) {
        return;
      }
      const scope = scopeFor(sessionId, runId, data.toolCallId);
      const occurredAt = eventTime(ts);
      // A worker reports each tool attempt with the ID its call uses. Its tool
      // starts also include Code Mode `exec`, which wraps those calls.
      if (stream === "tool" && data.phase === "start" && !workerRunsTools) {
        rememberCall(scope, data.name, occurredAt, "runtime");
      }
      if (stream !== "approval" || sink.source !== "openclaw" || data.kind !== "exec") {
        return;
      }
      // Only the request carries an approval ID. The public resolution has no
      // approval ID and also reports timeouts as denials. Only the private
      // decision stream can record a resolution.
      if (data.phase === "requested" && data.status === "pending") {
        recordApproval({
          ...scope,
          approvalId: data.approvalId,
          occurredAt,
          policy: "exec_policy",
          reviewerType: "human",
        });
      }
    },
    observeDiagnostic(event: ToolDiagnostic, metadata: { trusted?: boolean }) {
      if (!metadata.trusted || !toolDiagnosticTypes.includes(event.type)) {
        return;
      }
      const occurredAt = eventTime(event.sourceTimestampMs ?? event.ts);
      const scope = scopeFor(event.sessionId, event.runId, event.toolCallId);
      const call = rememberCall(scope, event.toolName, occurredAt, "runtime");
      if (!call || event.type === "tool.execution.started") {
        return;
      }
      if (
        !call.admissionRefused &&
        !call.toolPolicyDenyRecorded &&
        event.type === "tool.execution.blocked" &&
        event.deniedReason === "plugin-before-tool-call"
      ) {
        call.toolPolicyDenyRecorded = true;
        sink.emit({
          action: "openclaw.runtime.policy.decided",
          ...call.identity,
          observedBy: "runtime",
          occurredAt,
          policy: "tool_policy",
          decision: "deny",
        });
      }
      // Codex reports one logical result through the stock App Server. Its
      // internal policy and sandbox attempts do not share this observation point.
      if (call.native || call.admissionRefused || call.attempts > 1 || call.completed) {
        return;
      }
      const attemptId =
        call.attemptId ??
        (sink.source === "codex" && call.attempts === 0 ? randomUUID() : undefined);
      if (!attemptId) {
        return;
      }
      call.completed = true;
      const outcome = diagnosticOutcome(event);
      sink.emit({
        action: "openclaw.runtime.tool_attempt.completed",
        ...call.identity,
        observedBy: "runtime",
        occurredAt,
        attemptId,
        // The OpenClaw exec wrapper can return approval-pending or a live process.
        outcome:
          sink.source === "openclaw" && call.identity.toolName === "exec" && outcome === "succeeded"
            ? "unknown"
            : outcome,
      });
    },
  };
}
