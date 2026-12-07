import {
  isAgentLifecycleYieldedWaiting,
  resolveAgentRunLifecycleTerminalFacts,
} from "openclaw/plugin-sdk/agent-lifecycle";
import { onInternalDiagnosticEvent } from "openclaw/plugin-sdk/diagnostic-runtime";
import { getPluginRuntimeGatewayRequestScope } from "openclaw/plugin-sdk/plugin-runtime";

import { subscribeCodexResponses } from "./codex.mjs";
import { recordDedicatedModel, subscribeDedicatedCalls } from "./dedicated.mjs";
import { registerManagedMcpAudit } from "./managed-mcp.ts";
import { subscribeOpenClawAttempts } from "./openclaw.mjs";
import { observeChannelHook, observeModelHook } from "./hook-observations.mjs";
import { createTranscriptCapture } from "./transcript-observations.mjs";
import { createAuditSink, hasAuditDestination } from "./sink.mjs";
import {
  createToolAudit,
  registerCodexGuardianSubscription,
  toolAdmissionBudgetMs,
  toolAdmissionRefused,
  toolAuditStartedMessage,
  toolDiagnosticTypes,
} from "./tools.ts";
import { readToolDelivery } from "./tool-delivery.ts";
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
let retained;

// A service reload can detach its transport without changing the loaded revision.
// Never carry a previous revision's attempts or delivery policy into a new one.
function matchesOwner(identity) {
  return (
    retained?.sink.source === identity.source &&
    retained.sink.revisionId === identity.revisionId &&
    retained.delivery === (identity.toolDelivery ?? "require_ack")
  );
}

function ownerFor(config, identity) {
  if (!matchesOwner(identity)) {
    retained = createOwner(config, identity);
  }
  return retained;
}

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

function recordInput({ inputs, sink, transcript }, { target, messageId, message }) {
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
  if (!previous && status === "linked") {
    transcript?.input(target.sessionId, runId, messageId, message);
  } else if (status !== "linked") {
    transcript?.invalidateInput(target.sessionId, runId);
  }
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

function recordLifecycle(active, { sessionId, runId, ts, data }) {
  if (!active || !sessionId || !runId) {
    return;
  }
  const started = data.phase === "start";
  // Only the execution owner can settle a turn after model fallback and recovery.
  if (!started && (data.executionSettled !== true || isAgentLifecycleYieldedWaiting(data))) {
    return;
  }
  const { turns, activeRuns, inputs, sink, transcript } = active;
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
    transcript?.start(sessionId, runId);
    sink.emit({ action: "openclaw.runtime.turn.started", ...identity });
    return;
  }
  inputs.delete(key);
  const { reason } = resolveAgentRunLifecycleTerminalFacts({ phase: data.phase, data });
  const outcome = terminalOutcomes[reason] ?? "unknown";
  sink.emit({
    action: "openclaw.runtime.turn.completed",
    ...identity,
    outcome,
  });
  transcript?.settle(sessionId, runId, outcome, input?.status);
}

function recordModel(
  active,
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

// A loaded revision has one tracker, including while its recorder is starting,
// unavailable or stopped. Switching the transport must not forget an attempt.
function createOwner(config, { source, revisionId, toolDelivery = "require_ack" }) {
  const inputs = new Map();
  const turns = new Map();
  const activeRuns = new Map();
  const selectedTools = (settings) =>
    source === "openclaw" ? managedMcpToolNames(settings) : new Set();
  let mcpTools = selectedTools(config);
  let budget = resolveToolAdmissionBudget(config);
  const sessionFor = (runId) => resolveSession(activeRuns, runId);
  const workerRunsTools =
    source === "openclaw" && Boolean(process.env.OPENCLAW_NATIVE_WORKER_PROFILE);
  let transport;
  let warned = false;
  const sink = {
    source,
    revisionId,
    emit(row) {
      if (transport) {
        transport.emit(row);
      } else if (!warned) {
        warned = true;
        process.emitWarning(
          "Runtime audit recorder is unavailable. Gateway audit records are missing.",
        );
      }
    },
    capture(row, items) {
      transport?.capture(row, items);
    },
    emitWithContent(row, items) {
      transport?.emitWithContent(row, items);
    },
    requireRecord(row, signal) {
      if (!transport) {
        throw new Error("Runtime audit recorder is unavailable.");
      }
      return transport.requireRecord(row, signal);
    },
  };
  const tools = createToolAudit(sink, {
    readMessageId(sessionId, runId) {
      const input = inputs.get(JSON.stringify([sessionId, runId]));
      return input?.status === "linked" ? input.messageId : undefined;
    },
    isManagedMcpTool: (tool) => mcpTools.has(tool),
    admissionBudgetMs: () => budget,
    sessionFor,
    workerRunsTools,
    delivery: toolDelivery,
  });
  return {
    sink,
    delivery: toolDelivery,
    get transport() {
      return transport;
    },
    get available() {
      return toolDelivery !== "require_ack" || transport !== undefined;
    },
    turns,
    activeRuns,
    inputs,
    tools,
    sessionFor,
    workerRunsTools,
    setTransport(value, settings) {
      // A config-only reload may change which tools the separate MCP policy owns.
      if (settings) {
        mcpTools = selectedTools(settings);
        budget = resolveToolAdmissionBudget(settings);
      }
      transport = value;
      warned = false;
    },
  };
}

function createService(runtime, config, binding) {
  const delivery = binding?.toolDelivery ?? "require_ack";
  let subscriptions;
  let closeSink;
  return {
    id,
    start(context) {
      if (subscriptions) {
        return;
      }
      const settings = context?.config ?? config;
      using setup = new DisposableStack();
      let transport;
      try {
        transport = createAuditSink(undefined, delivery);
      } catch {
        // Opening the destination, signing key or local queue can fail. Do not
        // include credentials or storage errors in the operator warning.
      }
      let started = false;
      setup.defer(() => {
        if (!started) {
          void transport?.close().catch(() => {});
        }
      });
      if (
        transport &&
        binding &&
        (transport.source !== binding.source || transport.revisionId !== binding.revisionId)
      ) {
        throw new Error("Runtime audit destination does not match the deployed revision.");
      }
      if (!transport && delivery === "require_ack") {
        if (binding || hasAuditDestination() || requiresAudit(settings)) {
          process.emitWarning(
            "Runtime audit could not start. The Gateway refuses its own tool calls. Gateway audit records are missing.",
          );
        }
        return;
      }
      const owner = ownerFor(settings, binding ?? transport);
      const { sink, tools, sessionFor, workerRunsTools } = owner;
      owner.setTransport(transport, settings);
      setup.defer(() => owner.setTransport(undefined));
      // Held transcript items belong to the transport that prepared them.
      if (transport && settings?.plugins?.entries?.[id]?.hooks?.allowConversationAccess === true) {
        const transcript = createTranscriptCapture(transport);
        owner.transcript = transcript;
        setup.defer(() => {
          owner.transcript = undefined;
          transcript.close();
        });
      }
      if (delivery !== "none") {
        setup.defer(
          registerManagedMcpAudit(sink, sessionFor, getPluginRuntimeGatewayRequestScope, delivery),
        );
      }
      setup.defer(
        onInternalDiagnosticEvent(tools.observeDiagnostic, { include: toolDiagnosticTypes }),
      );
      if (typeof runtime.events.onApprovalDecision === "function") {
        setup.defer(runtime.events.onApprovalDecision(tools.observeApprovalDecision));
      }
      setup.defer(
        runtime.events.onSessionTranscriptUpdate((update) => {
          recordInput(owner, update);
          owner.transcript?.update(update);
          tools.observeTranscript(update);
          if (workerRunsTools) {
            recordDedicatedModel(sink.emit, update);
          }
        }),
      );
      if (sink.source === "openclaw") {
        if (workerRunsTools) {
          setup.defer(subscribeDedicatedCalls(sink.emit));
        } else {
          owner.embedded = subscribeOpenClawAttempts(sink.emit);
          setup.defer(owner.embedded.close);
        }
      }
      if (sink.source === "codex") {
        setup.defer(subscribeCodexResponses(sink.emit));
      }
      setup.defer(() => {
        owner.embedded = undefined;
      });
      started = true;
      closeSink = transport?.close;
      subscriptions = setup.move();
      // A positive signal that the plugin loaded, and which tool calls it admits.
      if (transport) {
        context?.logger?.info?.(toolAuditStartedMessage(sink.source, workerRunsTools, delivery));
      } else {
        process.emitWarning(
          `Runtime audit could not start. Tool delivery remains ${delivery}. Gateway audit records are missing.`,
        );
      }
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
    const binding = readToolDelivery();
    if (binding) {
      ownerFor(api.config, binding);
    }
    // Short-lived registries can register before service startup. Resolve the
    // matching owner at callback time, and keep strict calls closed when detached.
    const current = () => {
      if (!retained?.available) {
        return undefined;
      }
      if (binding ? !matchesOwner(binding) : retained.delivery !== "require_ack") {
        return undefined;
      }
      return retained;
    };
    api.registerService(createService(api.runtime, api.config, binding));
    api.on("session_start", ({ sessionId, resumedFrom }) => {
      if (typeof sessionId === "string" && sessionId.length > 0 && sessionId !== resumedFrom) {
        current()?.sink.emit({ action: "openclaw.runtime.session.started", sessionId });
      }
    });
    api.agent.events.registerAgentEventSubscription({
      id,
      streams: ["lifecycle"],
      phases: ["start", "end", "error"],
      payload: "metadata",
      handle: (event) => recordLifecycle(current(), event),
    });
    api.agent.events.registerAgentEventSubscription({
      id: `${id}-tool-observations`,
      streams: ["tool", "approval"],
      phases: ["start", "requested", "resolved"],
      payload: "metadata",
      handle: (event) => current()?.tools.observeAgentEvent(event),
    });
    api.agent.events.registerAgentEventSubscription({
      id: `${id}-native-execution`,
      streams: ["exec_audit"],
      phases: ["review", "attempt_started", "attempt_completed"],
      payload: "metadata",
      handle: (event) => current()?.tools.observeNativeTool(event),
    });
    registerCodexGuardianSubscription(api, () => {
      const active = current();
      return active?.sink.source === "codex" ? active.tools : undefined;
    });
    if (binding || hasAuditDestination() || requiresAudit(api.config)) {
      api.on(
        "before_tool_call",
        (event, context) => {
          const active = current();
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
    api.on("after_tool_call", (event, context) => current()?.tools.afterToolCall(event, context));
    if (api.config?.plugins?.entries?.[id]?.hooks?.allowConversationAccess === true) {
      const modelSink = () => {
        const owner = current();
        return owner?.transcript ? owner.transport : undefined;
      };
      api.on("llm_input", (event) => observeModelHook(modelSink(), "input", event));
      api.on("llm_output", (event) => observeModelHook(modelSink(), "output", event));
    }
    api.on("message_received", (event, context) =>
      observeChannelHook(current()?.transport, "received", event, context),
    );
    api.on("message_sent", (event, context) =>
      observeChannelHook(current()?.transport, "sent", event, context),
    );
    api.on("session_end", ({ sessionId, reason }) => {
      if (typeof sessionId === "string" && sessionId.length > 0 && reason === "deleted") {
        current()?.sink.emit({ action: "openclaw.runtime.session.ended", sessionId });
      }
    });
    const onModel = (event, context) => recordModel(current(), event, context);
    api.on("model_call_started", onModel);
    api.on("model_call_ended", onModel);
  },
};
