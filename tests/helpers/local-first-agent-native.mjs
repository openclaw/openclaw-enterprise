import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as crypto from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  nativeFirstAgentProofDiagnostic,
  nativeTurnErrorFields,
} from "../../scripts/ci/reporter.ts";
import {
  nativePlacementReadRetryable,
  nativeWorkerPlacementObservation,
  nativeWorkerSessionPlacement,
} from "./local-first-agent-native-placement.ts";
import {
  nativeWorkerHistoryEvidence,
  nativeWorkerProofProgram,
} from "./native-worker-history-proof.ts";

export {
  nativePlacementReadRetryable,
  nativeWorkerPlacementObservation,
  nativeWorkerSessionPlacement,
};

import {
  openShellConfinementProgram,
  assertOpenShellReclaim,
} from "./openshell-native-lifetime.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const proofPrefix = "OCE_NATIVE_FIRST_AGENT_PROOF ";
export const nativeFirstAgentProofTimeout = 10 * 60_000;

// Classify only the selected turn. Error text and transcript bytes stay in the controller.
export function nativeWorkerTurnObservation({ outcome, error, messages, runId, historyLookup }) {
  const category = (value, values) =>
    value == null ? "absent" : values.includes(value) ? value : "other";
  const classify = (value) => {
    if (value == null) {
      return "absent";
    }
    if (typeof value !== "string") {
      return "other";
    }
    const detail = value.slice(0, 4096);
    const patterns = [
      ["workspace-discovery", /Remote workspace skill discovery failed/],
      ["worker-model-output", /Runtime-local inference failed its output boundary/],
      [
        "worker-model-setup",
        /(?:Invalid node-local inference startup configuration|Node-local inference (?:startup|workspace binding)|Native runtime (?:credential is unavailable|model selection is not configured|requires the exact selected local model|workspace does not match)|Worker-local inference cannot use)/,
      ],
      [
        "worker-transcript-authority",
        /Cloud worker (?:transcript (?:identity|authority)|placement authority changed)/,
      ],
      ["worker-turn-failed", /^(?:Error: )?(?:Cloud worker turn failed|Worker turn failed)$/i],
      [
        "session-read-changed",
        /^(?:Error: )?Session changed while preparing its description; retry the request$/,
      ],
      [
        "session-binding-changed",
        /^(?:Error: )?Session repository binding changed while preparing its description$/,
      ],
      [
        "model-authentication",
        /invalid.api.key|incorrect.api.key|authentication_error|No API key/i,
      ],
      ["model-rate-or-quota", /rate.limit|insufficient_quota|quota.exceeded|too many requests/i],
      [
        "model-unavailable",
        /model.not.found|unknown model|model.*does not exist|Worker model is not approved|missing from the Gateway model catalog/i,
      ],
      [
        "tool-policy",
        /approval required|exec denied|execution denied|not allowed by|host.*not allowed|security policy/i,
      ],
      [
        "filesystem-permission",
        /\bEACCES\b|\bEPERM\b|\bEROFS\b|permission denied|read.only file system/i,
      ],
      [
        "file-or-command-missing",
        /\bENOENT\b|command not found|Cannot find module|ERR_MODULE_NOT_FOUND/i,
      ],
      [
        "tls-validation",
        /certificate verify failed|unable to get local issuer|self.signed certificate|CERT_HAS_EXPIRED|ERR_TLS_CERT_ALTNAME_INVALID/i,
      ],
      [
        "network-connection",
        /\bENOTFOUND\b|\bECONNREFUSED\b|\bECONNRESET\b|fetch failed|connection refused|connection timed out/i,
      ],
      [
        "worker-authority",
        /Worker turn.*authority|Worker tool surface owner changed|worker credential handoff failed/i,
      ],
      [
        "worker-transport",
        /Worker tunnel does not support worker turns|worker transport limit|Worker node.*lost|worker.*disconnected/i,
      ],
      [
        "worker-provider-replay",
        /^(?:Error: )?Cloud worker could not preserve authoritative provider replay\. Stop or reclaim the cloud worker, then retry locally\./,
      ],
      [
        "worker-transcript-settlement",
        /^(?:Error: )?Cloud worker (?:result does not match its committed transcript acknowledgement \(|completed without a terminal assistant transcript message$)/,
      ],
      ["http-unauthorized", /(?:^|\bHTTP(?: status)? )401\b/i],
      ["http-forbidden", /(?:^|\bHTTP(?: status)? )403\b/i],
      ["http-rate-limit", /(?:^|\bHTTP(?: status)? )429\b/i],
    ];
    return patterns.find(([, pattern]) => pattern.test(detail))?.[0] ?? "other";
  };
  const selected =
    typeof runId === "string" && runId.length > 0 && Array.isArray(messages)
      ? messages.slice(-30).filter((message) => message?.__openclaw?.runId === runId)
      : [];
  const assistant = selected.filter((message) => message.role === "assistant").at(-1);
  const results = selected.filter(
    (message) => message.role === "toolResult" && message.toolName === "exec",
  );
  const failed = results.filter((message) => message.isError === true);
  const failedText = failed.at(-1)?.content;
  let execError;
  if (typeof failedText === "string") {
    execError = failedText;
  } else if (Array.isArray(failedText)) {
    execError = failedText.find(
      (part) => part?.type === "text" && typeof part.text === "string",
    )?.text;
  }
  return {
    turnStatus: category(outcome?.status, ["ok", "error", "timeout", "pending"]),
    turnError: classify(outcome?.error),
    proofError: classify(error?.message),
    turnStopReason: category(outcome?.stopReason, [
      "stop",
      "length",
      "toolUse",
      "error",
      "aborted",
    ]),
    providerStarted:
      typeof outcome?.providerStarted === "boolean" ? outcome.providerStarted : undefined,
    historyLookup: category(historyLookup, ["found", "unavailable", "invalid", "absent"]),
    assistantStopReason: category(assistant?.stopReason, [
      "stop",
      "length",
      "toolUse",
      "error",
      "aborted",
    ]),
    assistantError: classify(assistant?.errorMessage),
    execError: classify(execError),
    execResultCount: results.length,
    execFailureCount: failed.length,
  };
}

// The Gateway remaps events to the chat source's run ID. Keep only owner-published
// facts for that run and session, and disregard retryable attempt errors.
export function nativeWorkerTurnEventObservation(event, selectedTurn) {
  const payload = event?.payload;
  if (
    !selectedTurn ||
    !payload ||
    payload.runId !== selectedTurn.runId ||
    payload.sessionKey !== selectedTurn.key
  ) {
    return undefined;
  }
  if (event.event === "chat" && payload.state === "status") {
    const phase = payload.phase;
    return [
      "provisioning_environment",
      "preparing_workspace",
      "preparing_context",
      "starting_model",
    ].includes(phase)
      ? { turnStartupPhase: phase }
      : undefined;
  }
  const data = payload.data;
  const chatError = event.event === "chat" && payload.state === "error";
  const detail = chatError ? payload.errorDetail : data?.errorObservation;
  const terminalFields = () =>
    nativeTurnErrorFields({
      turnChatErrorKind: chatError ? payload.errorKind : data?.errorKind,
      turnFailoverReason: detail?.failoverReason,
      turnProviderFailureKind: detail?.providerRuntimeFailureKind,
      turnProviderHttpStatus: detail?.httpStatus,
    });
  if (chatError) {
    return terminalFields();
  }
  if (
    event.event !== "agent" ||
    payload.stream !== "lifecycle" ||
    data?.executionSettled !== true ||
    (data.phase !== "end" && data.phase !== "error")
  ) {
    return undefined;
  }
  const terminal = nativeWorkerTurnObservation({ outcome: data });
  return {
    ...(data.phase === "error" ? terminalFields() : {}),
    turnLifecyclePhase: data.phase,
    turnLifecycleError: terminal.turnError,
    providerStarted: terminal.providerStarted,
  };
}

// Keep reads within one budget and project the current session owner when a turn moved it.
// Like the projector, this collector is serialized into the trusted controller.
export async function collectNativeWorkerFailure({
  request,
  session,
  lastPlacement,
  expectedNodeId,
  elapsedMs,
  runId,
  outcome,
  turnEvents = {},
  error,
  placementReadResponse = false,
}) {
  const signal = AbortSignal.timeout(5_000);
  const read = async (method, params) => {
    try {
      return {
        status: "fulfilled",
        value: await request(method, params, { signal, timeoutMs: 5_000 }),
      };
    } catch {
      return { status: "rejected" };
    }
  };
  // Observe nodes concurrently without letting their latency delay the environment lookup.
  const nodeObservation = read("node.list", {});
  const historyObservation =
    typeof runId === "string" && runId.length > 0 && typeof session?.key === "string"
      ? read("chat.history", { sessionKey: session.key, limit: 30 })
      : undefined;
  let placement = lastPlacement;
  let placementLookup = placement === undefined ? "absent" : "fallback";
  if (
    typeof session?.key === "string" &&
    session.key.length > 0 &&
    typeof session.sessionId === "string" &&
    session.sessionId.length > 0
  ) {
    const described = await read("sessions.describe", { key: session.key, agentId: "main" });
    if (
      described.status === "fulfilled" &&
      described.value?.session?.sessionId === session.sessionId
    ) {
      placement = described.value.session.placement;
      placementLookup = "fresh";
    }
  }
  const environmentId = placement?.environmentId;
  let environment;
  let environmentLookup = "absent";
  if (typeof environmentId === "string" && environmentId.length > 0) {
    const result = await read("environments.status", { environmentId });
    environmentLookup = "unavailable";
    if (result.status === "fulfilled") {
      environmentLookup = result.value?.id === environmentId ? "found" : "mismatch";
      if (environmentLookup === "found") {
        environment = result.value;
      }
    }
  }
  const nodeResult = await nodeObservation;
  const nodes = nodeResult.status === "fulfilled" ? nodeResult.value?.nodes : undefined;
  let nodeLookup = "unavailable";
  if (nodeResult.status === "fulfilled") {
    nodeLookup = Array.isArray(nodes) ? "found" : "invalid";
  }
  const worker = nativeWorkerPlacementObservation({
    placement,
    placementLookup,
    environment,
    nodes,
    expectedNodeId,
    sessionId: session?.sessionId,
    environmentLookup,
    nodeLookup,
    elapsedMs,
  });
  if (placementReadResponse && error?.code === "UNAVAILABLE") {
    // The Gateway can reject this read before dispatch or while preparing its model catalog.
    // Project only the two pinned signals; the message and details can contain private data.
    worker.placementReadFailure = "other";
    if (error.retryable === true && error.details?.reason === "request-start-timeout") {
      worker.placementReadFailure = "request-start-timeout";
    } else if (
      error.message === "Error: Session model catalog is unavailable; refresh and try again."
    ) {
      worker.placementReadFailure = "session-model-catalog-unavailable";
    }
  }
  if (runId === undefined) {
    return error === undefined
      ? worker
      : { ...worker, proofError: nativeWorkerTurnObservation({ error }).proofError };
  }
  const history = await historyObservation;
  let historyLookup = "unavailable";
  if (history?.status === "fulfilled") {
    historyLookup = Array.isArray(history.value?.messages) ? "found" : "invalid";
  }
  const turn = nativeWorkerTurnObservation({
    outcome,
    error,
    runId,
    messages: history?.value?.messages,
    historyLookup,
  });
  // A queued observation can predate the settled lifecycle event.
  const providerStarted =
    outcome?.status === "pending"
      ? (turnEvents.providerStarted ?? turn.providerStarted)
      : (turn.providerStarted ?? turnEvents.providerStarted);
  return {
    ...worker,
    ...turn,
    ...turnEvents,
    providerStarted,
  };
}

// The owned fixture issues one turn for this source and revision in the window.
// A missing row leaves provider dispatch unresolved.
async function queryCredentialProxyRefusal({
  namespaceId,
  credentialProxyScope,
  sentAt,
  failedAt,
}) {
  const databaseUrl = process.env.OCC_DATABASE_URL;
  let pool;
  try {
    const { createRequire } = await import("node:module");
    const { resolve } = await import("node:path");
    const { pathToFileURL } = await import("node:url");
    const require = createRequire(resolve("apps/controller/package.json"));
    const { createPostgresPool } = await import(
      pathToFileURL(require.resolve("@openclaw-enterprise/occ"))
    );
    pool = await createPostgresPool(databaseUrl, {
      max: 1,
      connectionTimeoutMillis: 2_000,
      statement_timeout: 2_000,
      query_timeout: 2_500,
      options: "-c default_transaction_read_only=on",
    });
    const { actorId, sourceId, revisionId } = credentialProxyScope;
    const { rows } = await pool.query(
      `SELECT DISTINCT details->'classificationRule' AS rule
         FROM occ.audit_events
         WHERE namespace_id = $1 AND actor_id = $2 AND resource_id = $3
           AND resource_kind = 'credential_source'
           AND action = 'openclaw.egress.authorize' AND outcome = 'denied'
           AND details->>'revisionId' = $4
           AND occurred_at BETWEEN $5::timestamptz AND $6::timestamptz
           AND details->>'code' = 'unsupported_operation'
           AND details->>'phase' = 'before_access'
         LIMIT 2`,
      [namespaceId, actorId, sourceId, revisionId, sentAt, failedAt],
    );
    if (rows.length === 0) {
      return { credentialProxyAudit: "not-observed" };
    }
    if (rows.length > 1) {
      return { credentialProxyAudit: "ambiguous" };
    }
    const { rule } = rows[0];
    return {
      credentialProxyAudit: "unsupported-operation",
      ...(Number.isSafeInteger(rule) && rule > 0 && rule <= 255
        ? { credentialProxyRule: rule }
        : {}),
    };
  } finally {
    await pool?.end();
  }
}

// Run in the existing trusted controller: it already has the private route key,
// cluster DNS and CA. Native admin sign-in is neither enabled nor required.
// Runs only inside the existing controller-side authenticated Gateway client.
// The public reclaim response is accepted only for the exact observed owner.
async function completeOpenShellLifetime({
  call,
  client,
  signal,
  before,
  expectedNodeId,
  expectedHostname,
}) {
  const assert = (await import("node:assert/strict")).default;
  const { randomUUID } = await import("node:crypto");
  const { setTimeout: delay } = await import("node:timers/promises");
  assert.ok(expectedNodeId && before.environmentId);
  assert.ok(Number.isSafeInteger(before.activeOwnerEpoch));
  const key = `agent:main:openshell-lifetime-${randomUUID()}`;
  const session = await call("sessions.create", {
    key,
    agentId: "main",
    message: "",
    displayName: "OpenShell lifetime proof",
    worktree: true,
    worktreeSource: "empty",
  });
  assert.equal(session.key, key);
  assert.ok(session.sessionId);
  let ownedPlacement;
  let reclaimAttempted = false;
  try {
    while (!signal.aborted) {
      const described = await call("sessions.describe", { key, agentId: "main" });
      assert.equal(described.session.sessionId, session.sessionId);
      const placement = described.session.placement;
      if (placement.state === "active") {
        ownedPlacement = placement;
        break;
      }
      assert.ok(!["failed", "reclaimed", "local"].includes(placement.state));
      await delay(250, undefined, { signal });
    }
    signal.throwIfAborted();
    assert.equal(ownedPlacement.profileId, before.profileId);
    assert.equal(ownedPlacement.providerId, before.providerId);
    assert.equal(ownedPlacement.inference, "worker");
    const refusals = [];
    for (const command of ["system.run", "system.run.prepare"]) {
      let refused = false;
      try {
        await call("node.invoke", {
          nodeId: expectedNodeId,
          command,
          params: { command: ["/usr/bin/true"], sessionKey: session.key },
          idempotencyKey: randomUUID(),
          sessionKey: session.key,
          timeoutMs: 10_000,
        });
      } catch (error) {
        assert.match(String(error?.message ?? ""), /SYSTEM_RUN_DISABLED: security=deny/);
        refused = true;
        refusals.push({ command, reason: "security=deny" });
      }
      assert.equal(refused, true, "Unrestricted node execution was admitted");
    }
    const token = randomUUID().replaceAll("-", "");
    const prefix = `OPENSHELL_LIFETIME_${token} `;
    const childProgram = "setInterval(()=>{},1000)";
    const program = `const fs=require("node:fs");const cp=require("node:child_process");const started=p=>fs.readFileSync("/proc/"+p+"/stat","utf8").split(") ").at(-1).split(" ")[19];const child=cp.spawn(process.execPath,["-e",${JSON.stringify(childProgram)}],{stdio:"ignore"});child.once("spawn",()=>console.log(${JSON.stringify(prefix)}+JSON.stringify({bootId:fs.readFileSync("/proc/sys/kernel/random/boot_id","utf8").trim(),hostname:require("node:os").hostname(),uid:process.getuid(),parentStart:started(process.pid),childStart:started(child.pid)})));setInterval(()=>{},1000);`;
    const command = `node -e '${program.replaceAll("'", "'\\''")}'`;
    const marker = `OPENSHELL_BACKGROUND_${randomUUID()}`;
    const sent = await call("sessions.send", {
      key: session.key,
      agentId: "main",
      idempotencyKey: randomUUID(),
      message: `Use exec with background=true and timeoutSeconds=120 to run exactly this command:\n${command}\nAfter it starts, reply with exactly ${marker}. Do not run any other command or print credentials.`,
    });
    assert.ok(sent.runId);
    let outcome;
    while (!signal.aborted) {
      outcome = await call("agent.wait", { runId: sent.runId, timeoutMs: 3_000 });
      assert.equal(outcome.runId, sent.runId);
      if (["ok", "error"].includes(outcome.status) || outcome.endedAt !== undefined) {
        break;
      }
    }
    signal.throwIfAborted();
    assert.equal(outcome.status, "ok");
    const history = await call("chat.history", { sessionKey: session.key, limit: 30 });
    const messages = history.messages.filter((row) => row?.__openclaw?.runId === sent.runId);
    const calls = messages
      .flatMap((row) => (row.role === "assistant" && Array.isArray(row.content) ? row.content : []))
      .filter(
        (part) =>
          part?.type === "toolCall" &&
          part.name === "exec" &&
          part.arguments?.command === command &&
          part.arguments?.background === true,
      );
    assert.equal(calls.length, 1, "Exact background exec was not authenticated");
    assert.ok(
      messages.some(
        (row) =>
          row.role === "toolResult" &&
          row.toolName === "exec" &&
          row.toolCallId === calls[0].id &&
          row.isError === false,
      ),
    );
    let process;
    while (!signal.aborted) {
      const observed = await call("sessions.processes.list", { key: session.key, agentId: "main" });
      assert.equal(observed.sessionId, session.sessionId);
      assert.equal(observed.truncated, false);
      const matching = observed.processes.filter((row) =>
        row.tail.split(/\r?\n/).some((line) => line.startsWith(prefix)),
      );
      assert.ok(matching.length <= 1);
      if (matching.length === 1) {
        process = matching[0];
        break;
      }
      await delay(250, undefined, { signal });
    }
    signal.throwIfAborted();
    assert.ok(process && process.canStop);
    const kernel = JSON.parse(
      process.tail
        .split(/\r?\n/)
        .find((line) => line.startsWith(prefix))
        .slice(prefix.length),
    );
    assert.equal(kernel.uid, 10001);
    assert.equal(kernel.hostname, expectedHostname);
    assert.match(kernel.bootId, /^[a-f0-9-]{36}$/);
    assert.match(kernel.parentStart, /^\d+$/);
    assert.match(kernel.childStart, /^\d+$/);
    const current = await call("sessions.describe", { key: session.key, agentId: "main" });
    assert.equal(current.session.sessionId, session.sessionId);
    assert.equal(current.session.placement.environmentId, ownedPlacement.environmentId);
    assert.equal(current.session.placement.activeOwnerEpoch, ownedPlacement.activeOwnerEpoch);
    assert.equal(current.session.placement.state, "active");
    reclaimAttempted = true;
    const response = await client.request(
      "sessions.reclaim",
      { key: session.key, agentId: "main" },
      { signal, timeoutMs: 120_000 },
    );
    const proof = assertOpenShellReclaim({
      sessionId: session.sessionId,
      before: current.session.placement,
      process,
      response,
    });
    return { ...proof, kernel, refusals, runId: sent.runId };
  } catch (error) {
    if (!reclaimAttempted && ownedPlacement) {
      try {
        const fresh = await client.request(
          "sessions.describe",
          { key, agentId: "main" },
          { timeoutMs: 10_000 },
        );
        assert.equal(fresh.session.sessionId, session.sessionId);
        assert.equal(fresh.session.placement.environmentId, ownedPlacement.environmentId);
        assert.equal(fresh.session.placement.activeOwnerEpoch, ownedPlacement.activeOwnerEpoch);
        await client.request("sessions.reclaim", { key, agentId: "main" }, { timeoutMs: 120_000 });
      } catch (cleanup) {
        throw new AggregateError(
          [error, cleanup],
          "OpenShell lifetime failure and exact-owner cleanup outcome",
          { cause: cleanup },
        );
      }
    }
    throw error;
  }
}

async function nativeWorkerProof({
  namespaceId,
  agentId,
  timeout,
  plainChat,
  workspaceFile,
  expectedNodeId,
  session: existingSession,
  sessionFile: retainedSessionFile,
  credentialProxyScope,
  openShellProgram,
}) {
  const assert = (await import("node:assert/strict")).default;
  const { execFile } = await import("node:child_process");
  const { createHash, randomUUID } = await import("node:crypto");
  const { readFile } = await import("node:fs/promises");
  const { createRequire } = await import("node:module");
  const { resolve } = await import("node:path");
  const { setTimeout: delay } = await import("node:timers/promises");
  const { pathToFileURL } = await import("node:url");
  const require = createRequire(resolve("apps/controller/package.json"));
  const { GatewayClient, isGatewayProtocolResponseError } = await import(
    pathToFileURL(require.resolve("@openclaw/gateway-client"))
  );
  assert.equal(
    typeof isGatewayProtocolResponseError,
    "function",
    "The controller SDK must recognize correlated Gateway errors",
  );
  const { loadYaml } = await import(pathToFileURL(require.resolve("@kubernetes/client-node")));
  let stage = "startup";
  let client;
  let helloTimer;
  let collectFailure;
  let lastPlacement;
  let runId;
  let selectedTurn;
  let sentAt;
  let outcome;
  const turnEvents = {};
  let historyPredicates;
  let historySignal;
  let placementReadRetries = 0;
  const proofStarted = performance.now();
  const emit = (data) =>
    process.stdout.write("OCE_NATIVE_FIRST_AGENT_PROOF " + JSON.stringify(data) + "\n");
  async function observeCredentialProxyRefusal(failedAt) {
    const unavailable = { credentialProxyAudit: "unavailable" };
    if (!process.env.OCC_DATABASE_URL) {
      return unavailable;
    }
    const auditTimeout = 5_000;
    const args = JSON.stringify({ namespaceId, credentialProxyScope, sentAt, failedAt });
    const program = `
      setTimeout(() => process.exit(1), ${auditTimeout}).unref();
      const outcome = await (${queryCredentialProxyRefusal.toString()})(${args})
        .catch(() => ({ credentialProxyAudit: "unavailable" }));
      process.stdout.write(JSON.stringify(outcome));
    `;
    // Bound connection, query and teardown together. Killing this process also
    // closes its database socket if the server never completes teardown.
    return new Promise((resolve) => {
      const child = execFile(
        process.execPath,
        ["--input-type=module", "-"],
        { timeout: auditTimeout, killSignal: "SIGKILL", maxBuffer: 1_024 },
        (error, stdout) => {
          if (error) {
            resolve(unavailable);
            return;
          }
          try {
            resolve(JSON.parse(stdout));
          } catch {
            resolve(unavailable);
          }
        },
      );
      child.stdin.on("error", () => undefined);
      child.stdin.end(program);
    }).catch(() => unavailable);
  }
  try {
    const startup = loadYaml(await readFile(process.env.OCC_CONFIG_PATH, "utf8"));
    assert.equal(startup.runtime?.nativeWorkerSupport, undefined);
    assert.equal(startup.occ?.runtime?.nativeWorkerSupport, undefined);
    const { effectiveComputeSelection } = await import(
      pathToFileURL(require.resolve("./src/composition/gateway-routing.ts"))
    );
    const { gatewayRouting: routing } = effectiveComputeSelection(
      startup.drivers.compute,
      true,
      process.env.OCC_CHART_GATEWAY_ROUTING,
    ).configuration;
    assert.ok(routing.hostname, "The selected OpenShell route must advertise its hostname");
    assert.ok(!routing.hostname.includes("*"), "Local Setup must provide one literal Gateway host");
    const authority =
      routing.endpointPort && routing.endpointPort !== 443
        ? `${routing.hostname}:${routing.endpointPort}`
        : routing.hostname;
    const apiKey = await readFile(process.env.OCC_GATEWAY_API_KEY_PATH, "utf8");
    assert.ok(apiKey && /^[\x21-\x7e]+$/.test(apiKey));
    const connected = Promise.withResolvers();
    const signal = AbortSignal.timeout(timeout);
    client = new GatewayClient({
      url: `wss://${authority}/namespaces/${namespaceId}/agents/${agentId}`,
      clientName: "gateway-client",
      mode: "backend",
      role: "operator",
      scopes: [],
      deviceIdentity: null,
      minProtocol: 4,
      maxProtocol: 4,
      edgeAuthHeaders: { "x-api-key": apiKey },
      onHelloOk: connected.resolve,
      onConnectError: connected.reject,
      onEvent: (event) => {
        Object.assign(turnEvents, nativeWorkerTurnEventObservation(event, selectedTurn));
      },
    });
    const call = (method, params) => client.request(method, params, { signal, timeoutMs: 30_000 });
    helloTimer = setTimeout(() => connected.reject(new Error("Gateway hello timeout")), 15_000);
    stage = "connect";
    client.start();
    const hello = await connected.promise;
    clearTimeout(helloTimer);
    assert.equal(hello.auth.role, "operator");
    assert.ok(hello.auth.scopes.includes("operator.admin"));
    assert.equal(hello.auth.deviceToken, undefined);
    const agents = await call("agents.list", { includeSessionPlacement: true });
    const required = agents.sessionPlacement?.requiredProfile;
    assert.ok(required?.id && required.providerId);
    assert.equal(required.inference, "worker");
    assert.ok(required.executionModes.includes("worker-turn"));
    let session = existingSession;
    collectFailure = async (error) => {
      const proofRpcResponse = isGatewayProtocolResponseError(error);
      let proofRpcCode = "other";
      if (error?.code == null) {
        proofRpcCode = "absent";
      } else if (
        ["UNAVAILABLE", "INVALID_REQUEST", "NOT_FOUND", "UNAUTHORIZED", "FORBIDDEN"].includes(
          error.code,
        )
      ) {
        proofRpcCode = error.code;
      }
      return {
        ...(await collectNativeWorkerFailure({
          request: (method, params, options) => client.request(method, params, options),
          session,
          lastPlacement,
          expectedNodeId,
          elapsedMs: Math.round(performance.now() - proofStarted),
          runId,
          outcome,
          turnEvents: runId === selectedTurn?.runId ? turnEvents : undefined,
          error,
          placementReadResponse:
            stage === "required-placement-describe-rejected" && proofRpcResponse,
        })),
        ...historyPredicates,
        historySettleExpired: historySignal?.aborted === true,
        proofRpcCode,
        proofRpcResponse,
        placementReadRetries,
      };
    };
    if (session === undefined) {
      stage = "create";
      const key = `agent:main:first-agent-native-${randomUUID()}`;
      const created = await call("sessions.create", {
        key,
        agentId: "main",
        message: "",
        displayName: "First Agent native worker proof",
        worktree: true,
        worktreeSource: "empty",
      });
      assert.equal(created.key, key);
      stage = "create-session-id-missing";
      const { sessionId } = created;
      assert.ok(typeof sessionId === "string" && sessionId.trim().length > 0);
      session = { key, sessionId };
      stage = "required-placement";
      let consecutiveFailures = 0;
      while (!signal.aborted) {
        let described;
        try {
          described = await call("sessions.describe", { key, agentId: "main" });
        } catch (error) {
          stage = "required-placement-describe-rejected";
          consecutiveFailures++;
          if (
            !nativePlacementReadRetryable(error, isGatewayProtocolResponseError(error), {
              placementState: lastPlacement?.state,
              consecutiveFailures,
              proofError: nativeWorkerTurnObservation({ error }).proofError,
            })
          ) {
            throw error;
          }
          placementReadRetries++;
          await delay(500, undefined, { signal });
          continue;
        }
        stage = "session-identity";
        lastPlacement = nativeWorkerSessionPlacement(described, session.sessionId);
        consecutiveFailures = 0;
        stage = "required-placement";
        const state = lastPlacement?.state;
        if (state === "active") {
          break;
        }
        if (["failed", "reclaimed", "local"].includes(state)) {
          stage = `required-placement-terminal-${state}`;
          assert.fail();
        }
        await delay(500, undefined, { signal });
      }
      signal.throwIfAborted();
    }
    assert.ok(session.key && session.sessionId);
    const { key } = session;
    stage = "session-identity";
    const described = await call("sessions.describe", { key, agentId: "main" });
    lastPlacement = nativeWorkerSessionPlacement(described, session.sessionId);

    // Code Mode can parse the shell command as a JavaScript string first.
    // Keep the generated source free of newline escapes for both parsers.
    const sessionFileContent = `FIRST_AGENT_SESSION_${randomUUID()}`;
    const sessionFile = retainedSessionFile ?? {
      path: `.first-agent-native-${randomUUID()}.txt`,
      sha256: createHash("sha256").update(sessionFileContent).digest("hex"),
    };
    assert.match(sessionFile?.path ?? "", /^\.first-agent-native-[a-z0-9-]+\.txt$/);
    assert.match(sessionFile.sha256, /^[a-f0-9]{64}$/);
    const marker = `FIRST_AGENT_NATIVE_${randomUUID()}`;
    const toolPrefix = "FIRST_AGENT_NATIVE_TOOL ";
    let command;
    let message = `Reply with exactly ${marker}. Do not use tools.`;
    if (!plainChat) {
      const program = nativeWorkerProofProgram({
        sessionFile,
        sessionFileContent,
        workspaceFile,
        toolPrefix,
        createSessionFile: retainedSessionFile === undefined,
        openShellProgram,
      });
      command = `node -e '${program.replaceAll("'", "'\\''")}'`;
      message = `Use exec to run exactly this command:\n${command}\nAfter exec succeeds, reply with exactly ${marker}. Do not print environment values or credentials.`;
    }
    stage = "send";
    selectedTurn = { key, runId: randomUUID() };
    sentAt = new Date().toISOString();
    const sent = await call(plainChat ? "chat.send" : "sessions.send", {
      ...(plainChat ? { sessionKey: key } : { key }),
      agentId: "main",
      idempotencyKey: selectedTurn.runId,
      message,
    });
    assert.ok(sent.runId);
    runId = sent.runId;
    assert.ok(!["error", "timeout"].includes(sent.status));
    stage = "model-and-exec";
    while (!signal.aborted) {
      const observation = await call("agent.wait", { runId, timeoutMs: 3_000 });
      assert.equal(observation.runId, runId);
      outcome = observation;
      if (["ok", "error"].includes(outcome.status) || outcome.endedAt !== undefined) {
        break;
      }
    }
    signal.throwIfAborted();
    stage = "model-outcome";
    if (!plainChat) {
      assert.equal(outcome.status, "ok");
    }
    // The model turn is already terminal. Allow history delivery to settle,
    // but do not spend the remaining model-execution budget on a missing proof.
    historySignal = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
    while (!historySignal.aborted) {
      stage = "model-history";
      const history = await client.request(
        "chat.history",
        { sessionKey: key, limit: 30 },
        { signal: historySignal, timeoutMs: 30_000 },
      );
      const evidence = nativeWorkerHistoryEvidence({
        messages: history.messages,
        runId: sent.runId,
        toolPrefix,
        marker,
        command,
      });
      historyPredicates = evidence.observation;
      const { tool, final, messages } = evidence;
      // A failed model can still leave the submitted user message in history.
      // Return its ID for the audit check. The caller checks the reply separately.
      if (plainChat ? final || outcome.status !== "ok" : final && tool) {
        // A retained placement can recover during this turn. Check its current directory.
        stage = "current-placement";
        const current = await call("sessions.describe", { key, agentId: "main" });
        assert.equal(current.session?.sessionId, session.sessionId);
        const placement = current.session?.placement;
        assert.equal(placement?.state, "active");
        assert.equal(placement.profileId, required.id);
        assert.equal(placement.providerId, required.providerId);
        assert.equal(placement.inference, "worker");
        assert.ok(placement.environmentId && placement.remoteWorkspaceDir);
        const verified = {
          verified: true,
          runId: sent.runId,
          profileId: required.id,
          providerId: required.providerId,
          environmentId: placement.environmentId,
          session,
        };
        if (plainChat) {
          const input = history.messages.find(
            (entry) => entry.role === "user" && entry.idempotencyKey === `${sent.runId}:user`,
          );
          const messageId = input?.__openclaw?.id;
          assert.ok(typeof messageId === "string" && messageId.length > 0);
          emit({
            ...verified,
            replied: outcome.status === "ok" && Boolean(final),
            source: { messageId, text: message },
          });
          return;
        }
        stage = "exec-proof";
        const output = evidence.output;
        const line = output.split(/\r?\n/).find((line) => line.startsWith(toolPrefix));
        assert.ok(line);
        const proof = JSON.parse(line.slice(toolPrefix.length));
        assert.ok(typeof proof.hostname === "string" && proof.hostname.length > 0);
        assert.equal(proof.cwd, placement.remoteWorkspaceDir);
        assert.equal(proof.modelCredentialPresent, false);
        assert.equal(proof.sessionFileSha256, sessionFile.sha256);
        if (workspaceFile !== undefined) {
          assert.equal(
            proof.workspaceFileSha256,
            createHash("sha256").update(workspaceFile.content).digest("hex"),
          );
        }
        let lifetime;
        if (openShellProgram !== undefined) {
          assert.ok(proof.openShell && proof.openShell.cwd === proof.cwd);
          assert.equal(proof.openShell.uid, 10001);
          assert.ok(proof.openShell.abi >= 3);
          assert.match(proof.openShell.launcherSha256, /^[a-f0-9]{64}$/);
          if (retainedSessionFile === undefined) {
            stage = "openshell-lifetime";
            lifetime = await completeOpenShellLifetime({
              call,
              client,
              signal,
              session,
              before: placement,
              expectedNodeId,
              expectedHostname: proof.hostname,
            });
          }
        }
        emit({
          ...verified,
          hostname: proof.hostname,
          sessionFile,
          ...(openShellProgram === undefined ? {} : { confinement: proof.openShell, lifetime }),
        });
        return;
      }
      assert.ok(
        !messages.some((message) => message.role === "assistant" && message.stopReason === "error"),
      );
      await delay(500, undefined, { signal: historySignal });
    }
    historySignal.throwIfAborted();
  } catch (error) {
    // Dependency/RPC errors can include private headers. Preserve the failing
    // stage, never raw exceptions, keys, transcripts or controller output.
    const audit =
      stage === "model-outcome" && runId && credentialProxyScope
        ? await observeCredentialProxyRefusal(new Date().toISOString())
        : undefined;
    const worker = await collectFailure?.(error).catch(() => undefined);
    emit({ verified: false, stage, worker: audit ? { ...worker, ...audit } : worker });
    process.exitCode = 1;
  } finally {
    clearTimeout(helloTimer);
    client?.stop();
    await client?.stopAndWait({ timeoutMs: 1_000 }).catch(() => undefined);
  }
}

export async function assertNativeWorkerProofInController(
  context,
  {
    stateDirectory,
    state,
    environment,
    namespaceId,
    agentId,
    plainChat = false,
    workspaceFile,
    expectedNodeId,
    session,
    sessionFile,
    credentialProxyScope,
    openShellLifetime = false,
  },
) {
  context.signal.throwIfAborted();
  const safeEnvironment = {
    ...environment,
    COMPOSE_DISABLE_ENV_FILE: "1",
    DOCKER_HOST: state.dockerHost,
  };
  delete safeEnvironment.OPENAI_API_KEY;
  delete safeEnvironment.OPENAI_API_KEY_FILE;
  delete safeEnvironment.CODEX_ACCESS_TOKEN;
  delete safeEnvironment.CODEX_ACCESS_TOKEN_FILE;
  const openShellProgram = openShellLifetime
    ? openShellConfinementProgram(crypto.randomUUID().replaceAll("-", ""))
    : undefined;
  const input = `const assert = (await import("node:assert/strict")).default;\nconst assertOpenShellReclaim = (${assertOpenShellReclaim.toString()});\nconst completeOpenShellLifetime = (${completeOpenShellLifetime.toString()});\nconst nativePlacementReadRetryable = (${nativePlacementReadRetryable.toString()});\nconst queryCredentialProxyRefusal = (${queryCredentialProxyRefusal.toString()});\nconst nativeWorkerProofProgram = (${nativeWorkerProofProgram.toString()});\nconst nativeWorkerHistoryEvidence = (${nativeWorkerHistoryEvidence.toString()});\nconst nativeWorkerSessionPlacement = (${nativeWorkerSessionPlacement.toString()});\nconst nativeWorkerPlacementObservation = (${nativeWorkerPlacementObservation.toString()});\nconst nativeWorkerTurnObservation = (${nativeWorkerTurnObservation.toString()});\nconst nativeTurnErrorFields = (${nativeTurnErrorFields.toString()});\nconst nativeWorkerTurnEventObservation = (${nativeWorkerTurnEventObservation.toString()});\nconst collectNativeWorkerFailure = (${collectNativeWorkerFailure.toString()});\nawait (${nativeWorkerProof.toString()})(${JSON.stringify({ namespaceId, agentId, timeout: plainChat ? 3 * 60_000 : nativeFirstAgentProofTimeout, plainChat, workspaceFile, expectedNodeId, session, sessionFile, credentialProxyScope, openShellProgram })});`;
  const command = state.deploymentMode === "k3d" ? "kubectl" : state.containerEngine;
  const args =
    state.deploymentMode === "k3d"
      ? [
          "--kubeconfig",
          join(stateDirectory, "kubeconfig"),
          "--context",
          `k3d-${state.cluster}`,
          "exec",
          "-i",
          "--namespace",
          state.platformNamespace,
          "deployment/openclaw-enterprise-api",
          "-c",
          "api",
          "--",
          "node",
          "--input-type=module",
          "-",
        ]
      : [
          "compose",
          "--project-directory",
          state.repository,
          "--project-name",
          state.composeProject,
          "-f",
          join(stateDirectory, "compose.yaml"),
          "exec",
          "-T",
          "controller",
          "node",
          "--input-type=module",
          "-",
        ];
  const result = await new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: root,
      env: safeEnvironment,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      output = (output + chunk).slice(-16_384);
    });
    child.stderr.resume();
    const stop = () => child.kill("SIGKILL");
    const timer = setTimeout(
      stop,
      nativeFirstAgentProofTimeout + (openShellLifetime ? 150_000 : 30_000),
    );
    context.signal.addEventListener("abort", stop, { once: true });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
    child.once("error", () => {
      clearTimeout(timer);
      context.signal.removeEventListener("abort", stop);
      reject(new Error("Could not start the native first-Agent proof in the selected controller"));
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      context.signal.removeEventListener("abort", stop);
      const line = output.split(/\r?\n/).find((line) => line.startsWith(proofPrefix));
      try {
        resolve({ code, proof: line ? JSON.parse(line.slice(proofPrefix.length)) : undefined });
      } catch {
        reject(new Error("The native first-Agent proof returned invalid evidence"));
      }
    });
  });
  if (result.code !== 0) {
    // Only the proof's explicit failure record and exit 1 identify its stage.
    // A controller exit without that evidence leaves the stage unknown.
    const modelPhase = session === undefined ? "initial" : "resumed";
    const diagnostic =
      result.code === 1 && result.proof?.verified === false
        ? nativeFirstAgentProofDiagnostic(
            result.proof.stage,
            result.proof.worker,
            state.deploymentMode === "k3d" ? undefined : modelPhase,
          )
        : undefined;
    const at = diagnostic
      ? `during ${diagnostic.failureStage}`
      : "without a recognized failure stage";
    throw Object.assign(new Error(`Native first-Agent proof failed ${at}; raw output withheld`), {
      openclawCiDiagnostic: diagnostic,
    });
  }
  assert.equal(result.proof?.verified, true);
  assert.ok(result.proof.profileId && result.proof.providerId && result.proof.environmentId);
  assert.ok(result.proof.session?.key && result.proof.session.sessionId);
  if (!plainChat) {
    assert.ok(typeof result.proof.hostname === "string" && result.proof.hostname.length > 0);
    assert.ok(result.proof.sessionFile?.path && result.proof.sessionFile.sha256);
  }
  return result.proof;
}
