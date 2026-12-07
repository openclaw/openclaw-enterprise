import { randomUUID } from "node:crypto";

import { runtimeAuditReference } from "./runtime-reference.ts";
import { normalizeRuntimeToolName } from "./runtime-tool-content.ts";
import type {
  RuntimeToolRow,
  ToolApprovalInput,
  ToolAuditSink,
  ToolIdentity,
  ToolScope,
} from "./tool-audit-types.ts";
import type { ToolDelivery } from "./tool-delivery.ts";
import { createToolContentLinks } from "./tool-content.ts";
import { remember, stableId } from "./util.mjs";

type CallScope = { sessionId: string; runId: string; toolCallId: string };
type ObservedBy = "runtime" | "gateway_hook";
type ReviewerType = "auto" | "human";
type NativeAttemptPhase = "pending" | "refused" | "released" | "started" | "completed";
type NativeAttempt = { toolName: string; phase: NativeAttemptPhase };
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
  identity: ToolIdentity;
  request: RuntimeToolRow;
  requestQueued: boolean;
  requestAcknowledged?: boolean;
  attempts: number;
  completed: boolean;
  approvals: Map<string, Map<string, boolean>>;
  native?: boolean;
  attemptId?: string;
  refused?: boolean;
  auditDenyRecorded?: boolean;
  toolPolicyDenyRecorded?: boolean;
  requestContentQueued?: boolean;
  completion?: RuntimeToolRow;
  nativeAttemptIds?: Set<string>;
  nativeCompletions?: Map<string, RuntimeToolRow>;
  resultObserved?: boolean;
  unavailableResults?: Set<string>;
};

type PendingApprovals = Map<string, Map<string, Approval>>;

export type GuardianEvent = {
  sessionId?: string;
  runId?: string;
  ts?: number;
  data?: Record<string, unknown> & {
    phase?: string;
    method?: string;
    status?: unknown;
    actionType?: unknown;
    pluginId?: string;
    reviewId?: unknown;
    targetItemId?: string;
  };
};

type GuardianApi = {
  agent: {
    events: {
      registerAgentEventSubscription(subscription: {
        id: string;
        streams: string[];
        phases: string[];
        payload: "metadata";
        handle(event: GuardianEvent): void;
      }): void;
    };
  };
};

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
const minEventTimeMs = Date.UTC(2020, 0, 1);
const maxFutureSkewMs = 60_000;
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
const guardianActionTypes = new Set<unknown>(["command", "applyPatch", "mcpToolCall"]);
const guardianDecisions = new Map<unknown, "allow-once" | "deny" | "expired" | "cancelled">([
  ["approved", "allow-once"],
  ["denied", "deny"],
  ["timedOut", "expired"],
  ["aborted", "cancelled"],
]);
const duplicateRefused = Object.freeze({
  block: true,
  blockReason: "Duplicate tool attempt.",
});

export const toolAdmissionBudgetMs = 4_000;
export const toolAdmissionRefused = Object.freeze({
  block: true,
  blockReason: "OpenClaw Control Plane could not record tool admission.",
});

// A dedicated OpenClaw worker runs shell and file tools in its Sandbox. The
// pinned worker runs no Gateway hook first, so the Gateway only observes them.
export function toolAuditStartedMessage(
  source: string,
  workerRunsTools: boolean,
  delivery: ToolDelivery = "require_ack",
) {
  if (delivery === "none") {
    return `Runtime audit started for ${source}. Tool audit is off.`;
  }
  if (delivery === "async") {
    return `Runtime audit started for ${source}. Tool audit uses the local queue without waiting for a control plane receipt.`;
  }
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

function hasId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isReference(value: unknown): value is string {
  return typeof value === "string" && reference.test(value);
}

function isCallScope(scope: ToolScope): scope is CallScope {
  return hasId(scope.sessionId) && hasId(scope.runId) && hasId(scope.toolCallId);
}

function keyFor({ sessionId, runId, toolCallId }: CallScope) {
  return JSON.stringify([
    runtimeAuditReference(sessionId),
    runtimeAuditReference(runId),
    runtimeAuditReference(toolCallId),
  ]);
}

function nativeAttemptKey(scope: ToolScope, attemptId: string) {
  return isCallScope(scope) ? JSON.stringify([keyFor(scope), attemptId]) : undefined;
}

function approvalEntryKey(approvalId: string, reviewerType: ReviewerType) {
  return JSON.stringify([reviewerType, approvalId]);
}

function approvalStage(reviewerType: ReviewerType, decision: string | undefined) {
  if (decision === undefined) {
    return "requested";
  }
  // A different automatic verdict for an existing review must reach PostgreSQL
  // so eligibleReasonLink detects the conflict instead of masking it in memory.
  return reviewerType === "auto" ? `resolved:${decision}` : "resolved";
}

function trackApprovalStage<Value>(
  approvals: Map<string, Map<string, Value>>,
  entryKey: string,
  stage: string,
  value: Value,
) {
  let stages = approvals.get(entryKey);
  if (stages?.has(stage)) {
    return false;
  }
  if (!stages) {
    if (approvals.size >= maxPendingApprovals) {
      return false;
    }
    stages = new Map();
    approvals.set(entryKey, stages);
  }
  stages.set(stage, value);
  return true;
}

function eventTime(timestamp?: number) {
  const now = Date.now();
  return timestamp !== undefined &&
    Number.isFinite(timestamp) &&
    timestamp >= minEventTimeMs &&
    timestamp <= now + maxFutureSkewMs
    ? new Date(timestamp).toISOString()
    : new Date(now).toISOString();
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

export function registerCodexGuardianSubscription(
  api: GuardianApi,
  getToolAudit: () => { recordApproval(approval: ToolApprovalInput): void } | undefined,
) {
  api.agent.events.registerAgentEventSubscription({
    id: "oce-runtime-audit-guardian",
    streams: ["codex_app_server.guardian"],
    phases: ["started", "completed"],
    payload: "metadata",
    handle({ sessionId, runId, ts, data }) {
      if (!data) {
        return;
      }
      const { phase, method, status, actionType, reviewId, targetItemId } = data;
      // A stdin or execve review can target its parent command. A network
      // review has no target item. Only link reviews for the tool itself.
      if (
        (data.pluginId !== undefined && data.pluginId !== "codex") ||
        !guardianActionTypes.has(actionType)
      ) {
        return;
      }
      const started =
        phase === "started" &&
        method === "item/autoApprovalReview/started" &&
        status === "inProgress";
      const decision =
        phase === "completed" && method === "item/autoApprovalReview/completed"
          ? guardianDecisions.get(status)
          : undefined;
      if (!started && !decision) {
        return;
      }
      // A command type identifies the action, not the rule that required review.
      return getToolAudit()?.recordApproval({
        sessionId,
        runId,
        toolCallId: targetItemId,
        approvalId: reviewId,
        decision,
        policy: "codex_guardian",
        reviewerType: "auto",
        reviewTrigger: "unavailable",
        occurredAt: eventTime(ts),
      });
    },
  });
}

export function createToolAudit(
  recording: ToolAuditSink,
  {
    readMessageId,
    isManagedMcpTool = () => false,
    admissionBudgetMs = toolAdmissionBudgetMs,
    sessionFor = () => undefined,
    workerRunsTools = false,
    delivery = "require_ack",
  }: {
    readMessageId?: (sessionId: string, runId: string) => string | undefined;
    isManagedMcpTool?: (toolName: string) => boolean;
    admissionBudgetMs?: number | (() => number);
    sessionFor?: (runId: string) => string | undefined;
    workerRunsTools?: boolean;
    delivery?: ToolDelivery;
  } = {},
) {
  // Keep duplicate and scope checks active. A disabled tool recorder exposes
  // neither content capture nor transcript linking, even when other hooks use them.
  const sink: Pick<ToolAuditSink, "source" | "emit" | "capture" | "emitWithContent"> =
    delivery === "none" ? { source: recording.source, emit() {} } : recording;
  const revisionId = recording.revisionId ?? "";
  const calls = new Map<string, TrackedCall>();
  const pendingApprovals = new Map<string, PendingApprovals>();
  const nativeAttempts = new Map<string, NativeAttempt>();
  const emit = (row: RuntimeToolRow) => {
    try {
      sink.emit(row);
    } catch {
      /* A missing observation cannot stop a tool. */
    }
  };
  const unavailable = (call: TrackedCall, row: RuntimeToolRow) => {
    const id = String(row.eventId ?? row.attemptId);
    const seen = (call.unavailableResults ??= new Set());
    if (seen.has(id)) return;
    seen.add(id);
    try {
      sink.capture?.(row, [{ kind: "tool_result", available: false }]);
    } catch {
      /* Optional content cannot change dispatch. */
    }
  };
  const completion = (call: TrackedCall, row: RuntimeToolRow) => {
    emit(row);
    if (call.native) {
      const entries = (call.nativeCompletions ??= new Map());
      if (entries.size < 64) entries.set(String(row.attemptId), row);
    }
    if (!call.completion) call.completion = row;
    if (call.resultObserved && ((call.nativeAttemptIds?.size ?? 0) > 1 || call.attempts > 1))
      unavailable(call, row);
  };
  const observeTranscript =
    delivery === "none"
      ? () => {}
      : createToolContentLinks({ ...recording, emit }).observeTranscript;

  function normalizedToolName(toolName: string) {
    return normalizeRuntimeToolName(sink.source, toolName);
  }

  function scopeFor(
    sessionId: string | undefined,
    runId: string | undefined,
    toolCallId: string | undefined,
  ): ToolScope {
    const resolved = hasId(sessionId) ? sessionId : hasId(runId) ? sessionFor(runId) : undefined;
    return { sessionId: resolved, runId, toolCallId };
  }

  function recordNativeAttempt(
    key: string | undefined,
    toolName: string,
    phase: NativeAttemptPhase,
  ) {
    if (sink.source !== "openclaw" || !key) {
      return false;
    }
    const existing = nativeAttempts.get(key);
    if (phase === "pending") {
      if (existing) {
        return false;
      }
      remember(nativeAttempts, key, { toolName, phase }, maxTrackedCalls);
      return true;
    }
    if (phase === "released" || phase === "refused") {
      if (!existing || existing.toolName !== toolName || existing.phase !== "pending") {
        return false;
      }
      remember(nativeAttempts, key, { toolName, phase }, maxTrackedCalls);
      return true;
    }
    // A dedicated worker can report an attempt without calling the Gateway hook.
    // Never treat a known pending or refused attempt as a new worker observation.
    if (!existing) {
      remember(nativeAttempts, key, { toolName, phase }, maxTrackedCalls);
      return true;
    }
    if (existing.toolName !== toolName) {
      return false;
    }
    const allowed =
      (existing.phase === "released" && (phase === "started" || phase === "completed")) ||
      (existing.phase === "started" && phase === "completed");
    if (!allowed) {
      return false;
    }
    remember(nativeAttempts, key, { toolName, phase }, maxTrackedCalls);
    return true;
  }

  function approve(call: TrackedCall, approval: Approval) {
    const { approvalId, decision, occurredAt, policy, reviewerType, reviewTrigger, reviewerId } =
      approval;
    const entryKey = approvalEntryKey(approvalId, reviewerType);
    const stage = approvalStage(reviewerType, decision);
    if (!trackApprovalStage(call.approvals, entryKey, stage, true)) {
      return;
    }
    if (!decision && policy) {
      emit({
        action: "openclaw.runtime.policy.decided",
        ...call.identity,
        observedBy: "runtime",
        occurredAt,
        policy,
        decision: "require_approval",
      });
    }
    emit({
      action: decision
        ? "openclaw.runtime.approval.resolved"
        : "openclaw.runtime.approval.requested",
      ...(decision
        ? {
            eventId: stableId(
              "approval.resolved",
              revisionId,
              call.identity.sessionId,
              call.identity.turnId,
              call.identity.messageId ?? "",
              call.identity.toolCallId,
              call.identity.toolName,
              approvalId,
              reviewerType,
              decision,
              reviewerType === "auto" ? (reviewTrigger ?? "") : "",
              reviewerType === "human" && isReference(reviewerId) ? reviewerId : "",
            ),
          }
        : {}),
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
    if (acceptAttempt && !acceptAttempt(name, current)) {
      return;
    }
    if (current) {
      return current;
    }
    const messageId = readMessageId?.(scope.sessionId, scope.runId);
    // A message is addressable only with the original safe session and ID.
    const canLinkMessage =
      hasId(messageId) &&
      runtimeAuditReference(messageId) === messageId &&
      runtimeAuditReference(scope.sessionId) === scope.sessionId;
    const identity: ToolIdentity = {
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
      eventId: stableId(
        "tool_call.requested",
        revisionId,
        identity.sessionId,
        identity.turnId,
        identity.messageId ?? "",
        identity.toolCallId,
        identity.toolName,
        observedBy,
      ),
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
      emit(request);
    }
    for (const stages of pendingApprovals.get(key)?.values() ?? []) {
      for (const approval of stages.values()) {
        approve(call, approval);
      }
    }
    pendingApprovals.delete(key);
    return call;
  }

  function recordRefusal(call: TrackedCall) {
    // A later block diagnostic or result has no attempt ID. Do not attribute
    // it to policy or to another invocation of this call.
    call.refused = true;
    if (!call.requestAcknowledged && !call.requestQueued) {
      call.requestQueued = true;
      emit(call.request);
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
    const call =
      known ??
      (toolName !== undefined ? rememberCall(scope, toolName, occurredAt, "runtime") : undefined);
    if (call) {
      approve(call, approval);
      return;
    }
    if (toolName !== undefined) {
      return;
    }
    const pending: PendingApprovals = pendingApprovals.get(key) ?? new Map();
    const entryKey = approvalEntryKey(approvalId, reviewerType);
    const stage = approvalStage(reviewerType, decision);
    if (!trackApprovalStage(pending, entryKey, stage, approval)) {
      return;
    }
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
    const attemptId = data.attemptId;
    if (
      !isReference(attemptId) ||
      (data.phase !== "attempt_started" && data.phase !== "attempt_completed") ||
      (data.phase === "attempt_completed" && !nativeAttemptOutcomes.has(data.outcome))
    ) {
      return;
    }
    const started = data.phase === "attempt_started";
    const key = nativeAttemptKey(scope, attemptId);
    const call = rememberCall(scope, data.name, occurredAt, "runtime", (name) =>
      recordNativeAttempt(key, name, started ? "started" : "completed"),
    );
    if (!call) {
      return;
    }
    // A native attempt has its own start and end. The stock wrapper outcome
    // describes the whole call and must not complete this attempt a second time.
    call.native = true;
    const ids = (call.nativeAttemptIds ??= new Set());
    if (ids.size < 65) ids.add(attemptId);
    if (ids.size > 1 && call.resultObserved) {
      for (const completed of call.nativeCompletions?.values() ?? []) unavailable(call, completed);
    }
    const row: RuntimeToolRow = {
      action: started
        ? "openclaw.runtime.tool_attempt.started"
        : "openclaw.runtime.tool_attempt.completed",
      eventId: stableId(
        started ? "tool_attempt.started" : "tool_attempt.completed",
        revisionId,
        call.identity.sessionId,
        call.identity.turnId,
        call.identity.messageId ?? "",
        call.identity.toolCallId,
        call.identity.toolName,
        attemptId,
        started ? "" : data.outcome,
      ),
      ...call.identity,
      observedBy: "runtime",
      occurredAt,
      attemptId,
      ...(started ? {} : { outcome: data.outcome }),
    };
    if (started) emit(row);
    else completion(call, row);
  }

  // The runtime exposes verified human identities only through this private
  // callback. A label on a public chat progress event cannot identify the reviewer.
  function observeApprovalDecision({ sessionId, runId, ts, data }: AgentToolEvent) {
    // A late settlement can outlive its session. A reused run ID cannot identify it.
    if (
      !hasId(sessionId) ||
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
      event:
        | { toolName?: string; toolCallId?: string; attemptId?: string; params?: unknown }
        | undefined,
      context: { sessionId?: string; runId?: string; abortSignal?: AbortSignal } | undefined,
    ) {
      if (typeof event?.toolName === "string" && isManagedMcpTool(event.toolName)) {
        return;
      }
      const scope = scopeFor(context?.sessionId, context?.runId, event?.toolCallId);
      if (!scope.sessionId && !scope.runId) {
        // The Gateway cannot assign a turn to a direct or background caller without turn IDs.
        return;
      }
      if (!isCallScope(scope)) {
        return toolAdmissionRefused;
      }
      const nativeAttemptId = sink.source === "openclaw" ? event?.attemptId : undefined;
      if (nativeAttemptId !== undefined && !isReference(nativeAttemptId)) {
        return toolAdmissionRefused;
      }
      const attemptId = nativeAttemptId ?? randomUUID();
      const attemptKey =
        nativeAttemptId === undefined ? undefined : nativeAttemptKey(scope, nativeAttemptId);
      let untrackedRefusal = false;
      const call = rememberCall(
        scope,
        event?.toolName,
        eventTime(),
        "gateway_hook",
        attemptKey
          ? (name, current) => {
              const accepted = recordNativeAttempt(attemptKey, name, "pending");
              if (!accepted) {
                untrackedRefusal = true;
                if (current) {
                  recordRefusal(current);
                }
              }
              return accepted;
            }
          : undefined,
      );
      if (!call) {
        // After cache eviction the refused call is not in memory. Track it so
        // that the stock block diagnostic is not reported as a tool policy denial.
        const refused =
          untrackedRefusal && rememberCall(scope, event?.toolName, eventTime(), "gateway_hook");
        if (refused) {
          recordRefusal(refused);
        }
        return untrackedRefusal ? duplicateRefused : toolAdmissionRefused;
      }
      if (attemptKey) {
        call.native = true;
      }
      const deadline = AbortSignal.timeout(
        typeof admissionBudgetMs === "function" ? admissionBudgetMs() : admissionBudgetMs,
      );
      const callerSignal = context?.abortSignal;
      const signal = callerSignal ? AbortSignal.any([callerSignal, deadline]) : deadline;
      ++call.attempts;
      try {
        if (delivery === "require_ack") {
          if (!call.requestAcknowledged) {
            await recording.requireRecord(call.request, signal);
            call.requestAcknowledged = true;
          }
          await recording.requireRecord(
            {
              action: "openclaw.runtime.tool_attempt.admitted",
              eventId: stableId(
                "tool_attempt.admitted",
                revisionId,
                call.identity.sessionId,
                call.identity.turnId,
                call.identity.messageId ?? "",
                call.identity.toolCallId,
                call.identity.toolName,
                attemptId,
              ),
              ...call.identity,
              observedBy: "gateway_hook",
              attemptId,
            },
            signal,
          );
        } else {
          if (!call.requestQueued) {
            call.requestQueued = true;
            emit(call.request);
          }
          if (!signal.aborted) {
            emit({
              action: "openclaw.runtime.policy.decided",
              ...call.identity,
              observedBy: "gateway_hook",
              policy: "gateway_tool_audit",
              decision: "allow",
            });
          }
        }
        if (!call.requestContentQueued) {
          call.requestContentQueued = true;
          try {
            sink.capture?.(call.request, [
              {
                kind: "tool_arguments",
                value: event?.params,
                available: event?.params !== undefined,
              },
            ]);
          } catch {
            /* Optional content cannot change dispatch. */
          }
        }
        signal.throwIfAborted();
        if (attemptKey) {
          if (!recordNativeAttempt(attemptKey, call.identity.toolName, "released")) {
            throw new Error("Failed to release native attempt.");
          }
        } else {
          call.attemptId = attemptId;
        }
      } catch {
        if (attemptKey) {
          recordNativeAttempt(attemptKey, call.identity.toolName, "refused");
        }
        recordRefusal(call);
        if (delivery === "require_ack" && !callerSignal?.aborted && !call.auditDenyRecorded) {
          call.auditDenyRecorded = true;
          emit({
            action: "openclaw.runtime.policy.decided",
            ...call.identity,
            observedBy: "gateway_hook",
            policy: "gateway_tool_audit",
            decision: "deny",
          });
        }
        return toolAdmissionRefused;
      }
    },
    afterToolCall(
      event:
        | {
            toolName?: string;
            toolCallId?: string;
            runId?: string;
            result?: unknown;
            error?: string;
          }
        | undefined,
      context: { sessionId?: string; runId?: string; toolCallId?: string } | undefined,
    ) {
      if (delivery === "none") {
        return;
      }
      const scope = scopeFor(
        context?.sessionId,
        event?.runId ?? context?.runId,
        event?.toolCallId ?? context?.toolCallId,
      );
      if (!isCallScope(scope)) return;
      const call = calls.get(keyFor(scope));
      if (
        !call ||
        call.identity.toolName !== normalizedToolName(event?.toolName ?? "") ||
        call.refused
      )
        return;
      const value =
        event?.result !== undefined
          ? event.result
          : event?.error !== undefined
            ? { error: event.error }
            : undefined;
      if (call.resultObserved) return;
      call.resultObserved = true;
      // The public result hook identifies the logical call, not a native attempt.
      // Native notifications may arrive later, so event-loop timing cannot establish one.
      if ((call.nativeAttemptIds?.size ?? 0) > 1 || call.attempts > 1) {
        for (const completed of call.nativeCompletions?.values() ?? [])
          unavailable(call, completed);
        if (!call.native && call.completion) unavailable(call, call.completion);
      }
      const row: RuntimeToolRow = {
        action: "agent.tool_call.result_observed",
        eventId: stableId(
          "tool_call.result_observed",
          revisionId,
          call.identity.sessionId,
          call.identity.turnId,
          call.identity.toolCallId,
          call.identity.toolName,
        ),
        ...call.identity,
        provenance: "after_tool_call_hook",
        coverage: "partial",
        occurredAt: eventTime(),
      };
      try {
        if (sink.emitWithContent) {
          sink.emitWithContent(row, [
            { kind: "tool_result", value, available: value !== undefined },
          ]);
        } else emit(row);
      } catch {
        /* Optional content cannot change dispatch. */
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
          toolName: "exec",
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
        !call.refused &&
        !call.toolPolicyDenyRecorded &&
        event.type === "tool.execution.blocked" &&
        event.deniedReason === "plugin-before-tool-call"
      ) {
        call.toolPolicyDenyRecorded = true;
        emit({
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
      if (call.native || call.refused || call.attempts > 1 || call.completed) {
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
      const finalOutcome =
        sink.source === "openclaw" && call.identity.toolName === "exec" && outcome === "succeeded"
          ? "unknown"
          : outcome;
      completion(call, {
        action: "openclaw.runtime.tool_attempt.completed",
        eventId: stableId(
          "tool_attempt.completed",
          revisionId,
          call.identity.sessionId,
          call.identity.turnId,
          call.identity.messageId ?? "",
          call.identity.toolCallId,
          call.identity.toolName,
          attemptId,
          finalOutcome,
        ),
        ...call.identity,
        observedBy: "runtime",
        occurredAt,
        attemptId,
        // The OpenClaw exec wrapper can return approval-pending or a live process.
        outcome: finalOutcome,
      });
    },
  };
}
