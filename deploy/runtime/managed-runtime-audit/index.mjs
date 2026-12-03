import {
  isAgentLifecycleYieldedWaiting,
  resolveAgentRunLifecycleTerminalFacts,
} from "openclaw/plugin-sdk/agent-lifecycle";
import { onInternalDiagnosticEvent } from "openclaw/plugin-sdk/diagnostic-runtime";
import { getPluginRuntimeGatewayRequestScope } from "openclaw/plugin-sdk/plugin-runtime";

import { subscribeCodexResponses } from "./codex.mjs";
import { recordDedicatedModel, subscribeDedicatedCalls } from "./dedicated.mjs";
import { registerManagedMcpAudit } from "./managed-mcp.mjs";
import { subscribeOpenClawAttempts } from "./openclaw.mjs";
import { createAuditSink, hasAuditDestination } from "./sink.mjs";
import {
  createToolAudit,
  registerCodexGuardianSubscription,
  toolAdmissionBudgetMs,
  toolAdmissionRefused,
  toolAuditStartedMessage,
  toolDiagnosticTypes,
} from "./tools.mjs";
import { isoTimestamp, remember } from "./util.mjs";

const id = "oce-runtime-audit";
const maxTrackedTurns = 4096;
const toolAdmissionHookTimeoutMs = toolAdmissionBudgetMs + 1_000;
const terminalOutcomes = {
  completed: "succeeded",
  hard_timeout: "failed",
  timed_out: "failed",
  superseded: "cancelled",
  cancelled: "cancelled",
  aborted: "cancelled",
  blocked: "blocked",
  abandoned: "unknown",
  failed: "failed",
};

// The service owns delivery. Short-lived plugin registries can register hooks for a turn.
let active;

function inputRunId(message, source) {
  const metadata = message.__openclaw;
  // Codex annotates the committed user row when it accepts the native prompt.
  if (metadata?.runId !== undefined) {
    if (
      metadata.mirrorOrigin === "codex-app-server" &&
      typeof metadata.mirrorIdentity === "string" &&
      metadata.mirrorIdentity.endsWith(":prompt")
    ) {
      return metadata.runId;
    }
    return;
  }
  // chat.send sets modelSelection on the original input. HTTP chat marks a
  // single user input with its transport when it supplies <run ID>:user.
  // Other writers can use the same suffix with an unrelated ID.
  // TODO: Use the committed input ID from lifecycle events when OpenClaw exposes it.
  const isHttpInput = source === "openclaw" && metadata?.transport?.channel === "openai-http";
  const key = message.idempotencyKey;
  if (
    (metadata?.modelSelection || isHttpInput) &&
    typeof key === "string" &&
    key.endsWith(":user")
  ) {
    return key.slice(0, -":user".length);
  }
}

function recordInput({ inputs, sink }, { target, messageId, message }) {
  if (!target?.sessionId || !messageId || message?.role !== "user") {
    return;
  }
  const runId = inputRunId(message, sink.source);
  if (!runId) {
    return;
  }
  const key = JSON.stringify([target.sessionId, runId]);
  const metadata = message.__openclaw;
  let status = "linked";
  if (message.display === false) {
    status = "input_hidden";
  } else if (metadata?.beforeAgentRunBlocked) {
    status = "input_blocked";
  } else if (metadata?.steerTargetRunId) {
    status = "steering_input";
  } else if (
    message.idempotencyKey?.startsWith("followup-collect:") ||
    (message.provenance && message.provenance.kind !== "external_user")
  ) {
    status = "internal_input";
  }
  const previous = inputs.get(key);
  if (previous?.status === "multiple_inputs") {
    status = "multiple_inputs";
  } else if (previous && previous.messageId !== messageId) {
    status = previous.status === "linked" && status === "linked" ? "multiple_inputs" : "unknown";
  } else if (previous && previous.status !== "linked") {
    status = previous.status;
  }
  remember(inputs, key, { messageId, status }, maxTrackedTurns);
}

function trackActiveRun(activeRuns, runId, sessionId, isActive) {
  if (isActive) {
    const sessions = activeRuns.get(runId) ?? new Set();
    sessions.add(sessionId);
    remember(activeRuns, runId, sessions, maxTrackedTurns);
    return;
  }
  const sessions = activeRuns.get(runId);
  if (!sessions) {
    return;
  }
  sessions.delete(sessionId);
  if (sessions.size === 0) {
    activeRuns.delete(runId);
  }
}

function recordLifecycle({ sessionId, runId, ts, data }) {
  if (!active || !sessionId || !runId) {
    return;
  }
  const started = data.phase === "start";
  // Only the execution owner can settle a turn after model fallback and recovery.
  if (!started && (data.executionSettled !== true || isAgentLifecycleYieldedWaiting(data))) {
    return;
  }
  const { turns, activeRuns, inputs, sink } = active;
  const key = JSON.stringify([sessionId, runId]);
  if (turns.get(key) === started) {
    return;
  }
  if (!turns.has(key) && turns.size >= maxTrackedTurns) {
    const evictedKey = turns.keys().next().value;
    const wasStarted = turns.get(evictedKey);
    turns.delete(evictedKey);
    if (wasStarted) {
      const [evictedSession, evictedRun] = JSON.parse(evictedKey);
      trackActiveRun(activeRuns, evictedRun, evictedSession, false);
    }
  }
  // Repeated starts share the active run. A start after settlement opens it again.
  remember(turns, key, started, maxTrackedTurns);
  trackActiveRun(activeRuns, runId, sessionId, started);
  const input = inputs.get(key);
  const occurredAt = isoTimestamp(ts);
  const identity = {
    sessionId,
    turnId: runId,
    messageLink: input?.status ?? "unknown",
    ...(input?.status === "linked" ? { messageId: input.messageId } : {}),
    ...(occurredAt ? { occurredAt } : {}),
  };
  if (started) {
    sink.emit({ action: "openclaw.runtime.turn.started", ...identity });
    return;
  }
  inputs.delete(key);
  const { reason } = resolveAgentRunLifecycleTerminalFacts({ phase: data.phase, data });
  sink.emit({
    action: "openclaw.runtime.turn.completed",
    ...identity,
    outcome: terminalOutcomes[reason] ?? "unknown",
  });
}

function recordModel(
  { sessionId, runId, callId, model, provider, outcome, failureKind, api },
  context,
) {
  if (active?.sink.source !== "openclaw" || !sessionId || !runId) {
    return;
  }
  const fields = { sessionId, turnId: runId, modelCallId: callId, model, provider };
  if (["openai-responses", "openai-completions", "anthropic-messages"].includes(api)) {
    active.embedded?.model(fields, context?.trace, outcome === undefined, api);
  }
  if (outcome === undefined) {
    active.sink.emit({ action: "openclaw.runtime.model_call.started", ...fields });
    return;
  }
  const status = outcome === "completed" ? "succeeded" : "failed";
  active.sink.emit({
    action: "openclaw.runtime.model_call.completed",
    ...fields,
    outcome: failureKind === "aborted" ? "cancelled" : status,
  });
}

function requiresAudit(config) {
  const plugins = config?.plugins;
  return (
    plugins?.entries?.[id]?.enabled === true &&
    plugins.enabled !== false &&
    !plugins.deny?.some((name) => typeof name === "string" && name.trim().toLowerCase() === id)
  );
}

function managedMcpToolNames(config) {
  const plugins = config?.plugins;
  const policyId = "oce-managed-mcp-policy";
  const policy = plugins?.entries?.[policyId];
  if (
    plugins?.enabled === false ||
    policy?.enabled !== true ||
    (Array.isArray(plugins.allow) &&
      !plugins.allow.some(
        (name) => typeof name === "string" && name.trim().toLowerCase() === policyId,
      )) ||
    plugins.deny?.some((name) => typeof name === "string" && name.trim().toLowerCase() === policyId)
  ) {
    return new Set();
  }
  return new Set(
    Object.entries(policy.config?.servers ?? {}).flatMap(([server, tools]) =>
      tools && typeof tools === "object"
        ? Object.entries(tools)
            .filter(([, mode]) => mode === "allow" || mode === "ask")
            .map(([tool]) => `${server}_${tool}`)
        : [],
    ),
  );
}

function resolveSession(activeRuns, runId) {
  const sessions = activeRuns.get(runId);
  return sessions?.size === 1 ? sessions.values().next().value : undefined;
}

function resolveToolAdmissionBudget(config) {
  const hooks = config?.plugins?.entries?.[id]?.hooks;
  const configured = hooks?.timeouts?.before_tool_call ?? hooks?.timeoutMs;
  if (Number.isSafeInteger(configured) && configured > 0) {
    return Math.min(toolAdmissionBudgetMs, Math.max(1, configured - 100));
  }
  return toolAdmissionBudgetMs;
}

function createService(runtime, config) {
  let subscriptions;
  let closeSink;
  const nativeWorker = Boolean(process.env.OPENCLAW_NATIVE_WORKER_PROFILE);
  return {
    id,
    start(context) {
      if (subscriptions) {
        return;
      }
      using setup = new DisposableStack();
      let sink;
      try {
        sink = createAuditSink();
      } catch (error) {
        // The before_tool_call hook refuses every turn-scoped tool call.
        process.emitWarning(
          `Runtime audit could not start: ${error instanceof Error ? error.message : "unknown error"} ` +
            (nativeWorker
              ? "The Gateway refuses its own tool calls until audit starts. Worker tools still run. "
              : "The Gateway refuses tool calls until audit starts. ") +
            "Gateway audit records are missing.",
        );
        return;
      }
      if (!sink) {
        if (requiresAudit(config)) {
          process.emitWarning(
            "Runtime audit destination is missing while runtime audit is enabled. " +
              (nativeWorker
                ? "The Gateway refuses its own tool calls until audit starts. Worker tools still run. "
                : "The Gateway refuses tool calls until audit starts. ") +
              "Gateway audit records are missing.",
          );
        }
        return;
      }
      let started = false;
      setup.defer(() => {
        if (!started) {
          void sink.close().catch(() => {});
        }
      });
      const inputs = new Map();
      const turns = new Map();
      const activeRuns = new Map();
      const mcpTools = sink.source === "openclaw" ? managedMcpToolNames(config) : new Set();
      const sessionFor = (runId) => resolveSession(activeRuns, runId);
      const workerRunsTools = sink.source === "openclaw" && nativeWorker;
      const tools = createToolAudit(
        sink,
        (sessionId, runId) => {
          const input = inputs.get(JSON.stringify([sessionId, runId]));
          return input?.status === "linked" ? input.messageId : undefined;
        },
        (tool) => mcpTools.has(tool),
        resolveToolAdmissionBudget(config),
        sessionFor,
        workerRunsTools,
      );
      const owner = { sink, turns, activeRuns, inputs, tools };
      setup.defer(registerManagedMcpAudit(sink, sessionFor, getPluginRuntimeGatewayRequestScope));
      setup.defer(
        onInternalDiagnosticEvent(tools.observeDiagnostic, { include: toolDiagnosticTypes }),
      );
      if (typeof runtime.events.onApprovalDecision === "function") {
        setup.defer(runtime.events.onApprovalDecision(tools.observeApprovalDecision));
      }
      setup.defer(
        runtime.events.onSessionTranscriptUpdate((update) => {
          recordInput(owner, update);
          tools.observeTranscript(update);
          if (sink.source === "openclaw" && process.env.OPENCLAW_NATIVE_WORKER_PROFILE) {
            recordDedicatedModel(sink.emit, update);
          }
        }),
      );
      if (sink.source === "openclaw") {
        if (process.env.OPENCLAW_NATIVE_WORKER_PROFILE) {
          setup.defer(subscribeDedicatedCalls(sink.emit));
        } else {
          owner.embedded = subscribeOpenClawAttempts(sink.emit);
          setup.defer(owner.embedded.close);
        }
      }
      if (sink.source === "codex") {
        setup.defer(subscribeCodexResponses(sink.emit));
      }
      active = owner;
      setup.defer(() => {
        if (active === owner) {
          active = undefined;
        }
      });
      started = true;
      closeSink = sink.close;
      subscriptions = setup.move();
      // A positive signal that the plugin loaded, and which tool calls it admits.
      context?.logger?.info?.(toolAuditStartedMessage(sink.source, workerRunsTools));
    },
    async stop() {
      const dispose = subscriptions;
      const close = closeSink;
      subscriptions = undefined;
      closeSink = undefined;
      try {
        dispose?.dispose();
      } finally {
        await close?.();
      }
    },
  };
}

export default {
  id,
  name: "Runtime audit",
  register(api) {
    if (api.registrationMode !== "full") {
      return;
    }
    api.registerService(createService(api.runtime, api.config));
    api.on("session_start", ({ sessionId, resumedFrom }) => {
      if (typeof sessionId === "string" && sessionId.length > 0 && sessionId !== resumedFrom) {
        active?.sink.emit({ action: "openclaw.runtime.session.started", sessionId });
      }
    });
    api.agent.events.registerAgentEventSubscription({
      id,
      streams: ["lifecycle"],
      phases: ["start", "end", "error"],
      payload: "metadata",
      handle: recordLifecycle,
    });
    api.agent.events.registerAgentEventSubscription({
      id: `${id}-tool-observations`,
      streams: ["tool", "approval"],
      phases: ["start", "requested", "resolved"],
      payload: "metadata",
      handle: (event) => active?.tools.observeAgentEvent(event),
    });
    api.agent.events.registerAgentEventSubscription({
      id: `${id}-native-execution`,
      streams: ["exec_audit"],
      phases: ["review", "attempt_started", "attempt_completed"],
      payload: "metadata",
      handle: (event) => active?.tools.observeNativeTool(event),
    });
    registerCodexGuardianSubscription(api, () =>
      active?.sink.source === "codex" ? active.tools : undefined,
    );
    if (hasAuditDestination() || requiresAudit(api.config)) {
      api.on(
        "before_tool_call",
        (event, context) => {
          if (active) {
            return active.tools.beforeToolCall(event, context);
          }
          if (context?.sessionId || context?.runId) {
            return toolAdmissionRefused;
          }
        },
        { timeoutMs: toolAdmissionHookTimeoutMs },
      );
    }
    api.on("session_end", ({ sessionId, reason }) => {
      if (typeof sessionId === "string" && sessionId.length > 0 && reason === "deleted") {
        active?.sink.emit({ action: "openclaw.runtime.session.ended", sessionId });
      }
    });
    api.on("model_call_started", recordModel);
    api.on("model_call_ended", recordModel);
  },
};
