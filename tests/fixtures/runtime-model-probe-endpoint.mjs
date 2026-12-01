import { createHash, randomUUID, scrypt as scryptCallback } from "node:crypto";
import { readFileSync } from "node:fs";
import { get as httpGet } from "node:http";
import { createServer } from "node:https";
import { createRequire } from "node:module";
import { connect } from "node:net";
import { promisify } from "node:util";

// Runs in a container of the runtime image and stands in for the model provider
// as api.openai.com. In the runtime image tests it is a sidecar that owns the
// network namespace a runtime wrapper joins, with api.openai.com mapped to
// loopback, and it also observes the wrapper from outside: when the native
// process accepts connections, what the private runtime and plugin status
// report, and what the runtime's HTTP readiness endpoint decides. The first-Agent smoke
// (scripts/ci/first-agent-smoke.ts) runs it without observation on an address
// the cluster resolves api.openai.com to. Every line it prints is one JSON event
// with an epoch timestamp.
const mode = process.env.PROBE_ENDPOINT_MODE; // "answer" | "reject" | "hang"
const delayMs = Number(process.env.PROBE_ENDPOINT_DELAY_MS ?? 0);
const heldPrompt = process.env.PROBE_ENDPOINT_HELD_PROMPT;
const listenHost = process.env.PROBE_ENDPOINT_HOST ?? "127.0.0.1";
// When set, a turn answers with the last match of this pattern in its request
// (a caller's nonce) instead of READY, so a caller can prove its own turn arrived.
const echoPattern =
  process.env.PROBE_ENDPOINT_ECHO_PATTERN === undefined
    ? undefined
    : new RegExp(process.env.PROBE_ENDPOINT_ECHO_PATTERN, "g");
const observing = process.env.PROBE_OBSERVE_NATIVE_PORT !== undefined;
const workspaceHistory = process.env.PROBE_ENDPOINT_WORKSPACE_HISTORY === "1";
const publicReadJourney = process.env.PROBE_PUBLIC_READ_JOURNEY === "1";
const auditFailures = process.env.PROBE_AUDIT_FAILURES === "1";
const slackStandIn = process.env.PROBE_SLACK_STANDIN === "1";
const skipperFixture =
  process.env.PROBE_SKIPPER_PREPARED_COMPUTE === "1"
    ? (await import("./skipper-prepared-compute-model.mjs")).createSkipperPreparedComputeEvents(
        "/fixture/skipper-command.json",
      )
    : undefined;
const nativePort = Number(process.env.PROBE_OBSERVE_NATIVE_PORT);
const statusPort = Number(process.env.PROBE_OBSERVE_STATUS_PORT);
const scrypt = promisify(scryptCallback);
const credentialLabels = readCredentialLabels(
  process.env.PROBE_ENDPOINT_CREDENTIAL_HASHES,
  process.env.PROBE_ENDPOINT_CREDENTIAL_SALT,
);
// Codex opens the Responses API over a WebSocket first and falls back to HTTPS.
// Use the WebSocket implementation the runtime image already ships.
const { WebSocketServer } = createRequire("/app/node_modules/ws/package.json")("ws");
const rejection = JSON.stringify({
  error: {
    message: "Incorrect API key provided.",
    type: "invalid_request_error",
    code: "invalid_api_key",
  },
});

function readCredentialLabels(value, salt) {
  if (value === undefined && salt === undefined) {
    return undefined;
  }
  try {
    if (typeof salt !== "string" || !/^[0-9a-f]{32}$/.test(salt)) {
      throw new Error();
    }
    const parsed = JSON.parse(value);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error();
    }
    const entries = Object.entries(parsed);
    const labels = new Map();
    if (entries.length === 0) {
      throw new Error();
    }
    for (const [label, digest] of entries) {
      if (
        !/^[a-z][a-z0-9-]{0,63}$/.test(label) ||
        typeof digest !== "string" ||
        !/^[0-9a-f]{64}$/.test(digest) ||
        labels.has(digest)
      ) {
        throw new Error();
      }
      labels.set(digest, label);
    }
    return { salt: Buffer.from(salt, "hex"), labels };
  } catch {
    throw new Error("Invalid probe endpoint credential labels");
  }
}

async function callerLabel(request) {
  if (credentialLabels === undefined) {
    return undefined;
  }
  const token =
    /^Bearer (\S+)$/i.exec(request.headers.authorization ?? "")?.[1] ??
    request.headers["x-api-key"];
  if (typeof token !== "string") {
    return null;
  }
  try {
    const hash = await scrypt(token, credentialLabels.salt, 32);
    return credentialLabels.labels.get(hash.toString("hex")) ?? null;
  } catch {
    return null;
  }
}

function emit(event) {
  process.stdout.write(`${JSON.stringify({ ...event, at: Date.now() })}\n`);
}

const providerAttempts = new Map();

function requestAttemptId(request) {
  const trace = request.headers.traceparent;
  if (typeof trace !== "string" || !/^00-[a-f0-9]{32}-[a-f0-9]{16}-[a-f0-9]{2}$/.test(trace)) {
    return;
  }
  const attempt = (providerAttempts.get(trace) ?? 0) + 1;
  if (!providerAttempts.has(trace) && providerAttempts.size === 4096) {
    providerAttempts.delete(providerAttempts.keys().next().value);
  }
  providerAttempts.set(trace, attempt);
  return createHash("sha256").update(`${trace}:${attempt}`).digest("hex");
}

function sseResponse(response, events) {
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  for (const event of events) {
    response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  }
  response.end();
}

function completionsResponse(response, model, text, stream) {
  const base = {
    id: `chatcmpl_${randomUUID().replaceAll("-", "")}`,
    created: Math.floor(Date.now() / 1000),
    model,
  };
  if (!stream) {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        ...base,
        object: "chat.completion",
        choices: [
          { index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" },
        ],
      }),
    );
    return;
  }
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  for (const choice of [
    { index: 0, delta: { role: "assistant", content: text }, finish_reason: null },
    { index: 0, delta: {}, finish_reason: "stop" },
  ]) {
    response.write(
      `data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [choice] })}\n\n`,
    );
  }
  response.end("data: [DONE]\n\n");
}

function messagesResponse(response, model, text, stream) {
  const message = {
    id: `msg_${randomUUID().replaceAll("-", "")}`,
    type: "message",
    role: "assistant",
    model,
    content: [{ type: "text", text }],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  };
  if (!stream) {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(message));
    return;
  }
  sseResponse(response, [
    {
      type: "message_start",
      message: {
        ...message,
        content: [],
        stop_reason: null,
        usage: { input_tokens: 1, output_tokens: 0 },
      },
    },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: 1 },
    },
    { type: "message_stop" },
  ]);
}

function answerText(request) {
  const matches = echoPattern === undefined ? [] : request.match(echoPattern);
  return matches?.at(-1) ?? "READY";
}

const failedAuditNonces = new Set();
const auditToolResults = new Map();

function isActivityRecap(payload) {
  if (!Array.isArray(payload?.input) || payload.input.length !== 2) {
    return false;
  }
  const [instruction, user] = payload.input;
  const inputText = (item) => {
    const content = item?.content;
    if (typeof content === "string") {
      return content;
    }
    if (Array.isArray(content) && content.length === 1 && content[0]?.type === "input_text") {
      return content[0].text;
    }
  };
  const systemText = inputText(instruction);
  const userText = inputText(user);
  if (
    (instruction?.role !== "system" && instruction?.role !== "developer") ||
    typeof systemText !== "string" ||
    !systemText.startsWith("Write an Activity recap for someone scanning their tasks") ||
    user?.role !== "user" ||
    typeof userText !== "string"
  ) {
    return false;
  }
  try {
    const recap = JSON.parse(userText);
    return (
      typeof recap?.previousRecap === "string" &&
      Array.isArray(recap.messages) &&
      typeof recap.omittedContent === "boolean"
    );
  } catch {
    return false;
  }
}

function auditToolId(caller, text) {
  // OpenClaw preserves provider-style call IDs when it resends full history.
  return caller === "embedded" ? `call_${text.slice(-20)}` : text;
}

function auditScenario(caller, text) {
  if (!auditFailures) {
    return;
  }
  if (caller === "codex") {
    return /^OCE_SMOKE_(retry|cancel|restart|transport)-[0-9a-f-]{36}$/u.exec(text)?.[1];
  }
  if (caller === "embedded") {
    return /^OCE_SMOKE_(retry|repair|transport)-[0-9a-f]{20}$/u.exec(text)?.[1];
  }
}

function auditFault(transport, model, request, caller, attemptId) {
  const text = answerText(request);
  const fault = auditScenario(caller, text);
  if (fault === undefined) {
    return undefined;
  }
  if (fault === "retry" || fault === "repair" || fault === "transport") {
    const expected = auditToolResults.get(text);
    if (!expected) {
      return undefined;
    }
    const { input, previous_response_id } = JSON.parse(request);
    const callId = auditToolId(caller, text);
    const result = input.findLast(
      (item) => item.type === "function_call_output" && item.call_id === callId,
    );
    const retried = failedAuditNonces.has(text);
    // Only reject a real continuation. Recovery must resend history without the reference.
    const output = JSON.stringify(result?.output ?? "");
    let matches = output.includes(expected);
    if (caller === "embedded" && publicReadJourney) {
      // The read-only smoke Agent returns a marker that the prompt never contained.
      // The short digest in the nonce binds the result to this exact request.
      const marker = /AUDIT_TOOL_[a-f0-9-]{36}/u.exec(output)?.[0];
      matches =
        !!marker && createHash("sha256").update(marker).digest("hex").slice(0, 20) === expected;
    }
    const verified =
      matches && (fault !== "repair" || (retried ? !previous_response_id : !!previous_response_id));
    emit({ event: "audit-tool-result", transport, caller, text, verified, attemptId });
    if (!verified || retried) {
      return undefined;
    }
    failedAuditNonces.add(text);
    if (fault === "transport") {
      emit({ event: "audit-provider-transport", transport, caller, text, attemptId });
      return { fault };
    }
    const status = fault === "repair" ? 400 : 503;
    emit({
      event: "audit-provider-retry",
      transport,
      caller,
      text,
      status: transport === "https" ? status : undefined,
      attemptId,
    });
    return { fault: "retry", status };
  }
  emit({ event: `audit-provider-${fault}`, transport, caller, text });
  const events = answerEvents(model, text);
  const started = events[0];
  const completed = events.at(-1);
  completed.response.output = [];
  return { fault, responseId: started.response.id, started, completed };
}

const auditResponseCounts = new Map();

function nextResponseId(text) {
  if (!auditFailures || !text.startsWith("OCE_SMOKE_")) {
    return "resp_runtime_probe";
  }
  // Two requests with the same text must still get different provider response IDs.
  const count = (auditResponseCounts.get(text) ?? 0) + 1;
  auditResponseCounts.set(text, count);
  return `resp_${text}_${count}`;
}

// A minimal Responses API stream: one assistant message saying READY, or the
// caller's echoed nonce.
function answerEvents(model, text) {
  const id = nextResponseId(text);
  const message = {
    type: "message",
    id: id.replace(/^resp_/, "msg_"),
    status: "completed",
    role: "assistant",
    content: [{ type: "output_text", text, annotations: [] }],
  };
  const usage = {
    input_tokens: 1,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: 1,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 2,
  };
  const base = { id, object: "response", model, created_at: Math.floor(Date.now() / 1000) };
  return [
    { type: "response.created", response: { ...base, status: "in_progress", output: [] } },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { ...message, status: "in_progress", content: [] },
    },
    {
      type: "response.content_part.added",
      item_id: message.id,
      output_index: 0,
      content_index: 0,
      part: { type: "output_text", text: "", annotations: [] },
    },
    {
      type: "response.output_text.delta",
      item_id: message.id,
      output_index: 0,
      content_index: 0,
      delta: text,
    },
    {
      type: "response.output_text.done",
      item_id: message.id,
      output_index: 0,
      content_index: 0,
      text,
    },
    {
      type: "response.content_part.done",
      item_id: message.id,
      output_index: 0,
      content_index: 0,
      part: message.content[0],
    },
    { type: "response.output_item.done", output_index: 0, item: message },
    {
      type: "response.completed",
      response: { ...base, status: "completed", output: [message], usage },
    },
  ];
}

// A real tool must join the pieces before we refuse the next request. An error
// that echoes the command cannot pass this check. Never log the tool output.
function auditToolEvents(model, text, caller) {
  const scenario = auditScenario(caller, text);
  if (
    (scenario !== "retry" && scenario !== "repair" && scenario !== "transport") ||
    auditToolResults.has(text)
  ) {
    return undefined;
  }
  if (caller === "embedded" && publicReadJourney) {
    const digest = text.slice(-20);
    auditToolResults.set(text, digest);
    return fileReadEvents(model, {
      responseId: nextResponseId(text),
      itemId: `fc_${digest}`,
      callId: auditToolId(caller, text),
      path: `audit-retry-${digest}.txt`,
    });
  }
  const expected = randomUUID();
  auditToolResults.set(text, expected);
  if (caller === "embedded") {
    // Code Mode can join two strings without granting access to a shell or workspace.
    return functionCallEvents(model, nextResponseId(text), {
      id: `fc_${randomUUID().replaceAll("-", "")}`,
      type: "function_call",
      status: "completed",
      call_id: auditToolId(caller, text),
      name: "exec",
      arguments: JSON.stringify({
        code: `text('${expected.slice(0, 18)}' + '${expected.slice(18)}')`,
      }),
    });
  }
  const command = `printf '%s%s' '${expected.slice(0, 18)}' '${expected.slice(18)}'`;
  // A continuation can carry just the tool output. Its call ID identifies the turn.
  return execCommandEvents(model, nextResponseId(text), text, command);
}

// The smoke's model stand-in requests a real Codex tool call. The command reads
// the endpoint from the managed skill; the provider-only title is never supplied
// to the model or the command before the tool output returns.
function publicReadEvents(model, request) {
  if (!publicReadJourney) {
    return undefined;
  }
  let input;
  try {
    input = JSON.parse(request).input;
  } catch {
    return undefined;
  }
  if (!Array.isArray(input)) {
    return undefined;
  }
  const output = input.find(
    (item) => item.type === "function_call_output" && item.call_id === "public-read-call",
  );
  if (output) {
    const result = JSON.stringify(output.output);
    const title = result.match(/public-pull-[0-9a-f-]{36}/u)?.[0];
    const curlCode = result.match(/curl: \(([0-9]{1,3})\)/u)?.[1];
    emit({
      event: "public-read-tool-result",
      result: title ? "title-returned" : curlCode ? `curl-${curlCode}` : "no-title",
    });
    return answerEvents(model, title ?? "PUBLIC_READ_TOOL_FAILED");
  }
  if (!request.includes("OCE_PUBLIC_READ_JOURNEY")) {
    return undefined;
  }
  const command = [
    "set -eu",
    'test "$CODEX_NETWORK_PROXY_ACTIVE" = 1',
    'test "$CODEX_NETWORK_ALLOW_LOCAL_BINDING" = 0',
    'origin=$(grep -Eo "http://[0-9.]+:8080" /home/node/.openclaw/skills/public-github-read/SKILL.md | head -1)',
    'curl -q --proxy "$HTTP_PROXY" --noproxy "" --fail-with-body -sS --max-time 15 "$origin/repos/example/public-project/pulls/27"',
  ].join("\n");
  return execCommandEvents(model, "resp_public_read", "public-read-call", command);
}

function execCommandEvents(model, responseId, callId, command) {
  const item = {
    type: "function_call",
    call_id: callId,
    name: "exec_command",
    arguments: JSON.stringify({ cmd: command }),
  };
  const base = {
    id: responseId,
    object: "response",
    model,
    created_at: Math.floor(Date.now() / 1000),
  };
  return [
    { type: "response.created", response: { ...base, status: "in_progress", output: [] } },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { ...base, status: "completed", output: [item] } },
  ];
}

// The provider learns the marker only from a real workspace read result.
function fileAuditEvents(model, request, caller) {
  if (!publicReadJourney || caller !== "embedded") {
    return undefined;
  }
  let body;
  try {
    body = JSON.parse(request);
  } catch {
    return undefined;
  }
  const { input, tools } = body ?? {};
  if (!Array.isArray(input)) {
    return undefined;
  }
  const output = input.findLast(
    (item) =>
      item.type === "function_call_output" && /^call_audit_read_[a-f0-9-]{36}$/u.test(item.call_id),
  );
  if (output) {
    const result = output.output;
    if (result === "OpenClaw Control Plane could not record tool admission.") {
      return answerEvents(model, "AUDIT_READ_BLOCKED");
    }
    const marker = JSON.stringify(result ?? "").match(/AUDIT_TOOL_[a-f0-9-]{36}/u)?.[0];
    if (marker) {
      return answerEvents(model, marker);
    }
    // The provider receives OpenClaw's structured tool error as JSON text.
    // Check the generated path so an unrelated error cannot count as a failed read.
    if (typeof result === "string") {
      try {
        const failure = JSON.parse(result);
        const id = output.call_id.slice("call_audit_read_".length);
        if (
          failure?.status === "error" &&
          failure.tool === "read" &&
          typeof failure.error === "string" &&
          failure.error.startsWith("File not found: ") &&
          failure.error.endsWith(`/audit-probe-${id}.txt.`)
        ) {
          return answerEvents(model, "AUDIT_READ_FILE_MISSING");
        }
      } catch {
        // An unexpected reply fails the smoke check below.
      }
    }
    return answerEvents(model, "AUDIT_READ_UNEXPECTED_RESULT");
  }
  const user = input.findLast((item) => item.role === "user");
  const id = /OCE_SMOKE_audit-read-([a-f0-9-]{36})/u.exec(JSON.stringify(user?.content ?? ""))?.[1];
  if (!id) {
    return undefined;
  }
  if (
    !Array.isArray(tools) ||
    !tools.some((tool) => tool.type === "function" && tool.name === "read")
  ) {
    return answerEvents(model, "AUDIT_READ_TOOL_MISSING");
  }
  return fileReadEvents(model, {
    responseId: `resp_audit_read_${id}`,
    itemId: `fc_audit_read_${id}`,
    callId: `call_audit_read_${id}`,
    path: `audit-probe-${id}.txt`,
  });
}

function fileReadEvents(model, { responseId, itemId, callId, path }) {
  const item = {
    id: itemId,
    type: "function_call",
    status: "completed",
    call_id: callId,
    name: "read",
    arguments: JSON.stringify({ path }),
  };
  const slot = { item_id: item.id, output_index: 0 };
  const base = { id: responseId, object: "response", model, created_at: 1 };
  return [
    { type: "response.created", response: { ...base, status: "in_progress", output: [] } },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { ...item, arguments: "", status: "in_progress" },
    },
    { type: "response.function_call_arguments.delta", ...slot, delta: item.arguments },
    { type: "response.function_call_arguments.done", ...slot, arguments: item.arguments },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { ...base, status: "completed", output: [item] } },
  ];
}

// The replacement gets only a continuation prompt. Return a successful
// continuation answer only when the incoming request already carries the tool
// result and prior reply. The provider never asks for a second file read.
function workspaceHistoryEvents(model, request) {
  if (!workspaceHistory) {
    return undefined;
  }
  const { input, tools } = JSON.parse(request);
  if (!Array.isArray(input)) {
    return undefined;
  }
  const userIndex = input.findLastIndex((item) => item.role === "user");
  const prompt = JSON.stringify(input[userIndex]?.content ?? "");
  const continuation = prompt.includes("Report the retained workspace result.");
  const callId = "call_gateway_history_read";
  const marker = /workspace-history-[a-f0-9]{32}/u;
  const outputIndex = input.findIndex(
    (item) => item.type === "function_call_output" && item.call_id === callId,
  );
  const output = input[outputIndex];
  if (
    !continuation &&
    !output &&
    !prompt.includes("Read gateway-history.txt and report its value.")
  ) {
    return undefined;
  }
  const value = JSON.stringify(output?.output ?? "").match(marker)?.[0];
  if (continuation) {
    const callIndex = input.findIndex(
      (item) => item.type === "function_call" && item.call_id === callId && item.name === "read",
    );
    const replyIndex = input.findIndex(
      (item) =>
        item.role === "assistant" && JSON.stringify(item.content ?? "").includes(`Read ${value}`),
    );
    if (
      value &&
      callIndex >= 0 &&
      callIndex < outputIndex &&
      outputIndex < replyIndex &&
      replyIndex < userIndex
    ) {
      return answerEvents(model, `Retained ${value}`);
    }
    // A fresh session has no function history or leaked workspace value.
    const hasHistory =
      input.some((item) => item.type === "function_call" || item.type === "function_call_output") ||
      marker.test(JSON.stringify(input));
    return answerEvents(model, hasHistory ? "History incomplete" : "History missing");
  }
  if (output) {
    return answerEvents(model, value ? `Read ${value}` : "Workspace read failed");
  }
  if (
    !tools?.every((tool) => tool.type === "function") ||
    !tools.some((tool) => tool.name === "read")
  ) {
    emit({
      event: "workspace-history-tools",
      tools: tools?.map(({ name, type }) => ({ name, type })),
    });
    return answerEvents(model, "Ordinary workspace read tool missing");
  }
  const item = {
    id: "fc_gateway_history",
    type: "function_call",
    status: "completed",
    call_id: callId,
    name: "read",
    arguments: JSON.stringify({ path: "gateway-history.txt" }),
  };
  return functionCallEvents(model, "resp_gateway_history", item);
}

function functionCallEvents(model, id, item) {
  const slot = { item_id: item.id, output_index: 0 };
  const base = { id, object: "response", model, created_at: Math.floor(Date.now() / 1000) };
  return [
    { type: "response.created", response: { ...base, status: "in_progress", output: [] } },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { ...item, arguments: "", status: "in_progress" },
    },
    { type: "response.function_call_arguments.delta", ...slot, delta: item.arguments },
    { type: "response.function_call_arguments.done", ...slot, arguments: item.arguments },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { ...base, status: "completed", output: [item] } },
  ];
}

// Answer one model turn after the configured delay, unless the caller left.
function turn(transport, model, request, respond, closed, caller, attemptId) {
  const text = answerText(request);
  const evidence = {
    ...(caller === undefined ? {} : { caller }),
    ...(echoPattern === undefined ? {} : { text }),
    ...(attemptId === undefined ? {} : { attemptId }),
  };
  emit({ event: "request", transport, turn: true, ...evidence });
  if (heldPrompt !== undefined && request.includes(heldPrompt)) {
    emit({ event: "turn-held" });
    return;
  }
  if (mode === "hang") {
    return;
  }
  setTimeout(() => {
    if (closed()) {
      return;
    }
    respond(
      skipperFixture?.({ model, request, answerEvents, emit }) ??
        auditToolEvents(model, text, caller) ??
        publicReadEvents(model, request) ??
        fileAuditEvents(model, request, caller) ??
        workspaceHistoryEvents(model, request) ??
        answerEvents(model, text),
    );
    emit({ event: "turn-answered", transport, status: 200, ...evidence });
  }, delayMs);
}

function slackRequest(request, response) {
  if (!slackStandIn || request.headers.host?.split(":")[0] !== "slack.com") {
    return false;
  }
  const method = new URL(request.url, "https://slack.com").pathname.replace(/^\/api\//, "");
  const token = /^Bearer (\S+)$/i.exec(request.headers.authorization ?? "")?.[1] ?? "";
  const suffix = token.endsWith("-b") ? "B" : "A";
  let result;
  if (method === "auth.test" && token.startsWith("xoxb-smoke-")) {
    result = {
      ok: true,
      team: "Smoke",
      team_id: "TSMOKE",
      user: `smoke_${suffix}`,
      user_id: `USMOKE${suffix}`,
      bot_id: `BSMOKE${suffix}`,
      url: "https://smoke.slack.com/",
      is_enterprise_install: false,
    };
  } else if (method === "apps.connections.open" && token.startsWith("xapp-1-smoke-")) {
    result = { ok: true, url: `wss://wss-primary.slack.com/socket/${suffix}` };
  } else if (method === "users.list" && token.startsWith("xoxb-smoke-")) {
    result = {
      ok: true,
      members: [{ id: "USMOKEA", name: "smoke_a" }],
      response_metadata: { next_cursor: "" },
    };
  } else if (method === "conversations.list" && token.startsWith("xoxb-smoke-")) {
    result = {
      ok: true,
      channels: [{ id: "CSMOKE", name: "smoke" }],
      response_metadata: { next_cursor: "" },
    };
  } else {
    result = { ok: false, error: "invalid_auth" };
  }
  emit({
    event: "slack-api",
    method,
    ok: result.ok,
    caller: suffix,
    peer: request.socket.remoteAddress,
  });
  response.writeHead(200, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(result));
  return true;
}

const server = createServer(
  { key: readFileSync("/fixture/key.pem"), cert: readFileSync("/fixture/cert.pem") },
  async (request, response) => {
    if (slackRequest(request, response)) {
      return;
    }
    const caller = await callerLabel(request);
    if (caller === null) {
      response.writeHead(401, { "content-type": "application/json" });
      response.end(rejection);
      return;
    }
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      const path = new URL(request.url, "https://api.openai.com").pathname;
      if (
        auditFailures &&
        caller === "embedded" &&
        request.method === "POST" &&
        path.endsWith("/chat/completions")
      ) {
        const payload = JSON.parse(body);
        const text = answerText(body);
        emit({
          event: "request",
          transport: "https",
          path,
          turn: true,
          caller,
          text,
          attemptId: requestAttemptId(request),
        });
        setTimeout(() => {
          if (response.destroyed) {
            return;
          }
          completionsResponse(response, payload.model, text, payload.stream);
          emit({ event: "turn-answered", transport: "https", status: 200, caller, text });
        }, delayMs);
        return;
      }
      if (
        auditFailures &&
        caller === "embedded" &&
        request.method === "POST" &&
        path === "/v1/messages"
      ) {
        const payload = JSON.parse(body);
        const text = answerText(body);
        emit({
          event: "request",
          transport: "https",
          path,
          turn: true,
          caller,
          text,
          attemptId: requestAttemptId(request),
        });
        setTimeout(() => {
          if (response.destroyed) {
            return;
          }
          messagesResponse(response, payload.model, text, payload.stream);
          emit({ event: "turn-answered", transport: "https", status: 200, caller, text });
        }, delayMs);
        return;
      }
      if (!(request.method === "POST" && path.endsWith("/responses"))) {
        emit({ event: "request", method: request.method, path, turn: false });
        response.writeHead(404, { "content-type": "application/json" });
        response.end(
          JSON.stringify({ error: { message: "not found", type: "invalid_request_error" } }),
        );
        return;
      }
      let payload;
      let model = "unknown";
      try {
        payload = JSON.parse(body);
        model = payload.model;
      } catch {
        // A malformed body still gets an answer; the caller validates it.
      }
      // Like the provider, authenticate first, then refuse a request without a
      // model: the wrapper's upfront credential check sends exactly that.
      if (model === undefined && mode !== "reject") {
        emit({ event: "request", method: request.method, path, turn: false });
        response.writeHead(400, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            error: {
              message: "Missing required parameter: 'model'.",
              type: "invalid_request_error",
            },
          }),
        );
        return;
      }
      if (mode === "reject") {
        emit({ event: "request", transport: "https", turn: true });
        response.writeHead(401, { "content-type": "application/json" });
        response.end(rejection);
        emit({ event: "turn-answered", transport: "https", status: 401 });
        return;
      }
      const attemptId = requestAttemptId(request);
      if (auditFailures && caller === "embedded" && isActivityRecap(payload)) {
        // OpenClaw sends this separate utility request with chat text inside its JSON input.
        // It is not a chat continuation and must not enter the tool fault scenario.
        emit({ event: "activity-recap", transport: "https", caller, attemptId });
        sseResponse(response, answerEvents(model, "Activity summary ready."));
        return;
      }
      const audit = auditFault("https", model, body, caller, attemptId);
      if (audit !== undefined) {
        if (audit.fault === "transport") {
          // Close the actual TLS connection before sending response headers.
          request.socket.destroy();
          return;
        }
        if (audit.fault === "retry") {
          const error =
            audit.status === 400
              ? {
                  code: "previous_response_not_found",
                  param: "previous_response_id",
                  type: "invalid_request_error",
                  message: "Previous response not found.",
                }
              : { type: "server_error", message: "Probe temporary unavailability" };
          response.writeHead(audit.status, { "content-type": "application/json" });
          response.end(JSON.stringify({ error }));
          return;
        }
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write(`event: ${audit.started.type}\ndata: ${JSON.stringify(audit.started)}\n\n`);
        return;
      }
      response.on("close", () => emit({ event: "turn-closed", transport: "https" }));
      turn(
        "https",
        model,
        body,
        (events) => sseResponse(response, events),
        () => response.destroyed,
        caller,
        attemptId,
      );
    });
  },
);

// Whether a caller that sent no request ever reached the provider: each TCP
// connection, completed TLS handshake and failed handshake.
server.on("connection", () => emit({ event: "connection" }));
server.on("secureConnection", () => emit({ event: "secure" }));
server.on("tlsClientError", (error) => emit({ event: "tls-error", code: error.code ?? null }));

const sockets = new WebSocketServer({ noServer: true });
server.on("upgrade", async (request, socket, head) => {
  if (
    slackStandIn &&
    request.headers.host?.split(":")[0] === "wss-primary.slack.com" &&
    request.url?.startsWith("/socket/")
  ) {
    sockets.handleUpgrade(request, socket, head, (webSocket) => {
      const caller = request.url.endsWith("/B") ? "B" : "A";
      emit({ event: "slack-socket", caller });
      webSocket.send(
        JSON.stringify({
          type: "hello",
          num_connections: 1,
          connection_info: { app_id: `ASMOKE${caller}` },
          debug_info: { host: "smoke" },
        }),
      );
    });
    return;
  }
  const caller = await callerLabel(request);
  if (caller === null || mode === "reject") {
    emit({ event: "request", transport: "websocket", turn: true });
    socket.end(
      "HTTP/1.1 401 Unauthorized\r\ncontent-type: application/json\r\n" +
        `content-length: ${Buffer.byteLength(rejection)}\r\nconnection: close\r\n\r\n${rejection}`,
    );
    emit({ event: "turn-answered", transport: "websocket", status: 401 });
    return;
  }
  sockets.handleUpgrade(request, socket, head, (webSocket) => {
    let open = true;
    let heldAudit;
    webSocket.on("close", () => {
      open = false;
      emit({ event: "turn-closed", transport: "websocket" });
    });
    webSocket.on("message", (data) => {
      let message;
      try {
        message = JSON.parse(String(data));
      } catch {
        return;
      }
      if (
        heldAudit?.fault === "cancel" &&
        message.type === "response.interrupt" &&
        message.response_id === heldAudit.responseId
      ) {
        webSocket.send(
          JSON.stringify({
            type: "response.interrupt.accepted",
            response_id: heldAudit.responseId,
          }),
        );
        webSocket.send(JSON.stringify(heldAudit.completed));
        heldAudit = undefined;
        return;
      }
      if (message.type !== "response.create") {
        return;
      }
      // A prewarm (generate: false) primes the connection and is answered at
      // once, as the provider does; only model turns take the configured time.
      if (message.generate === false) {
        const base = { id: "resp_runtime_prewarm", object: "response", model: message.model };
        webSocket.send(
          JSON.stringify({
            type: "response.created",
            response: { ...base, status: "in_progress", output: [] },
          }),
        );
        webSocket.send(
          JSON.stringify({
            type: "response.completed",
            response: { ...base, status: "completed", output: [] },
          }),
        );
        emit({ event: "prewarm", transport: "websocket" });
        return;
      }
      const audit = auditFault("websocket", message.model ?? "unknown", String(data), caller);
      if (audit !== undefined) {
        if (audit.fault === "retry" || audit.fault === "transport") {
          // Fail an actual Responses request after the upgrade and before a result.
          webSocket.terminate();
        } else {
          heldAudit = audit;
          webSocket.send(JSON.stringify(audit.started));
        }
        return;
      }
      turn(
        "websocket",
        message.model ?? "unknown",
        String(data),
        (events) => {
          for (const event of events) {
            webSocket.send(JSON.stringify(event));
          }
        },
        () => !open,
        caller,
      );
    });
  });
});

function nativeListening() {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port: nativePort });
    socket.setTimeout(500);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
    socket.once("timeout", () => {
      socket.destroy();
      resolve(false);
    });
  });
}

function readStatus(path) {
  return new Promise((resolve) => {
    const request = httpGet(
      { host: "127.0.0.1", port: statusPort, path, timeout: 1000 },
      (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => {
          body += chunk;
        });
        response.on("end", () => {
          try {
            resolve(JSON.parse(body));
          } catch {
            resolve(undefined);
          }
        });
      },
    );
    request.on("error", () => resolve(undefined));
    request.on("timeout", () => request.destroy());
  });
}

function ready() {
  return new Promise((resolve) => {
    let settled = false;
    const settle = (value) => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(value);
    };
    const request = httpGet(
      { host: "127.0.0.1", port: statusPort, path: "/readyz", timeout: 1_000 },
      (response) => {
        response.resume();
        response.once("end", () => settle({ ready: response.statusCode === 200 }));
      },
    );
    request.on("error", () => settle({ ready: false }));
    request.on("timeout", () => request.destroy());
  });
}

const last = {};
function observe(key, value) {
  if (last[key] === value) {
    return;
  }
  last[key] = value;
  emit({ event: "observe", key, value });
}

server.listen(443, listenHost, () => {
  emit({ event: "listening" });
  if (!observing) {
    return;
  }
  (async () => {
    for (;;) {
      const [listening, runtime, plugin, readiness] = await Promise.all([
        nativeListening(),
        readStatus("/openclaw/runtime/status"),
        readStatus("/openclaw/plugin-runtime/status"),
        ready(),
      ]);
      observe("native", listening);
      observe("startup", runtime?.startup ?? null);
      observe("runtimeFailure", runtime?.runtimeFailure?.code ?? null);
      observe("plugin", plugin?.phase ?? null);
      observe("ready", readiness.ready);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  })();
});
