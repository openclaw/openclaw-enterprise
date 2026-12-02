import {
  isAgentLifecycleYieldedWaiting,
  resolveAgentRunLifecycleTerminalFacts,
} from "openclaw/plugin-sdk/agent-lifecycle";

import { subscribeCodexAttempts, subscribeCodexResponses } from "./codex.mjs";
import { recordDedicatedModel, subscribeDedicatedCalls } from "./dedicated.mjs";
import { subscribeOpenClawAttempts } from "./openclaw.mjs";
import { createAuditSink } from "./sink.mjs";

const id = "oce-runtime-audit";
const maxTrackedTurns = 4096;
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

function remember(map, key, value) {
  map.delete(key);
  if (map.size >= maxTrackedTurns) {
    map.delete(map.keys().next().value);
  }
  map.set(key, value);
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

function recordInput({ inputs, sink, attempts }, { target, messageId, message }) {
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
  remember(inputs, key, { messageId, status });
  if (attempts && metadata?.runId && metadata.mirrorOrigin === "codex-app-server") {
    const nativeTurnId = metadata.mirrorIdentity.slice(0, -":prompt".length);
    attempts.link(nativeTurnId, status === "multiple_inputs" || status === "unknown" ? null : key);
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
  const { turns, inputs, sink } = active;
  const key = JSON.stringify([sessionId, runId]);
  if (turns.get(key) === started) {
    return;
  }
  // Repeated starts share the active run. A start after settlement opens it again.
  remember(turns, key, started);
  active.attempts?.wake();
  const input = inputs.get(key);
  const occurredAt =
    Number.isFinite(ts) && Number.isFinite(new Date(ts).getTime())
      ? new Date(ts).toISOString()
      : undefined;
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

function createService(runtime) {
  let subscriptions;
  return {
    id,
    start() {
      if (subscriptions) {
        return;
      }
      using setup = new DisposableStack();
      let sink;
      try {
        sink = createAuditSink();
      } catch {
        process.emitWarning("Runtime audit could not start. Gateway audit records may be missing.");
        return;
      }
      if (!sink) {
        return;
      }
      setup.defer(sink.close);
      const inputs = new Map();
      const owner = { sink, turns: new Map(), inputs };
      setup.defer(
        runtime.events.onSessionTranscriptUpdate((update) => {
          recordInput(owner, update);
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
        if (process.env.OCE_CODEX_ATTEMPT_AUDIT === "1") {
          try {
            owner.attempts = subscribeCodexAttempts(sink.emit);
            setup.defer(owner.attempts.close);
          } catch {
            process.emitWarning("Codex HTTP attempt reporting is unavailable.");
          }
        }
      }
      active = owner;
      setup.defer(() => {
        if (active === owner) {
          active = undefined;
        }
      });
      subscriptions = setup.move();
    },
    stop() {
      subscriptions?.dispose();
      subscriptions = undefined;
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
    api.registerService(createService(api.runtime));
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
    api.on("session_end", ({ sessionId, reason }) => {
      if (typeof sessionId === "string" && sessionId.length > 0 && reason === "deleted") {
        active?.sink.emit({ action: "openclaw.runtime.session.ended", sessionId });
      }
    });
    api.on("model_call_started", recordModel);
    api.on("model_call_ended", recordModel);
  },
};
