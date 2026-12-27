import { randomUUID, scryptSync } from "node:crypto";
import { readFileSync, watchFile } from "node:fs";
import { get as httpGet } from "node:http";
import { createServer } from "node:https";
import { createRequire } from "node:module";
import { connect } from "node:net";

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
const privateHarness = process.env.PROBE_PRIVATE_MODEL_HARNESS;
const publicReadJourney = process.env.PROBE_PUBLIC_READ_JOURNEY === "1";
// Stands in for the Slack Web API and Socket Mode and for Microsoft OAuth (Teams credential check).
const channelStandIn = process.env.PROBE_CHANNEL_STANDIN === "1";
const skipperFixture =
  process.env.PROBE_SKIPPER_PREPARED_COMPUTE === "1"
    ? (await import("./skipper-prepared-compute-model.mjs")).createSkipperPreparedComputeEvents(
        "/fixture/skipper-command.json",
      )
    : undefined;
const nativePort = Number(process.env.PROBE_OBSERVE_NATIVE_PORT);
const statusPort = Number(process.env.PROBE_OBSERVE_STATUS_PORT);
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

const callerLabelCache = new Map();

function callerLabel(request) {
  if (credentialLabels === undefined) {
    return undefined;
  }
  const token =
    /^Bearer (\S+)$/i.exec(request.headers.authorization ?? "")?.[1] ??
    request.headers["x-api-key"];
  if (typeof token !== "string") {
    return null;
  }
  if (callerLabelCache.has(token)) {
    return callerLabelCache.get(token);
  }
  const hash = scryptSync(token, credentialLabels.salt, 32).toString("hex");
  const label = credentialLabels.labels.get(hash) ?? null;
  if (callerLabelCache.size < 64) {
    callerLabelCache.set(token, label);
  }
  return label;
}

function emit(event) {
  process.stdout.write(`${JSON.stringify({ ...event, at: Date.now() })}\n`);
}

function sseResponse(response, events) {
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  for (const event of events) {
    response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  }
  response.end();
}

function answerText(request) {
  if (echoPattern === undefined) {
    return "READY";
  }
  let source = request;
  try {
    const parsed = JSON.parse(request);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      // Ignore top-level metadata such as previous_response_id so an earlier turn's
      // resp_<nonce> ID cannot shadow the current turn's input nonce.
      const prompt = parsed.input ?? parsed.messages ?? parsed.response?.input;
      if (prompt !== undefined) {
        source = JSON.stringify(prompt);
      }
    }
  } catch {
    // Non-JSON callers fall back to scanning the raw request payload.
  }
  const matches = source.match(echoPattern);
  return matches?.at(-1) ?? "READY";
}

// A minimal Responses API stream: one assistant message saying READY, or the
// caller's echoed nonce.
function answerEvents(model, text, tag) {
  const candidate =
    tag ??
    (text.startsWith("OCE_SMOKE_") ||
    text.startsWith("AUDIT_TOOL_") ||
    text.startsWith("AUDIT_READ_")
      ? text
      : undefined);
  const safeTag = candidate?.replace(/[^A-Za-z0-9_-]/gu, "_");
  const id = safeTag ? `resp_${safeTag}` : "resp_runtime_probe";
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

// Keep startup checks tool-free. On the actual user turn, ask the advertised
// Harness tool to join two strings. A replay of the arguments cannot supply
// the contiguous result, and each invocation has a different call ID.
function privateModelEvents(model, { input, messages, tools }, host, caller) {
  const answer = (text, id) => (messages ? { content: text } : answerEvents(model, text, id));
  const items = Array.isArray(input) ? input : [];
  // A resumed conversation includes earlier tool results. Only this user turn can
  // complete the new command; otherwise a retained reply could hide a failed resume.
  const currentItems = items.slice(items.findLastIndex((item) => item.role === "user") + 1);
  const currentMessages = messages?.slice(
    messages.findLastIndex((item) => item.role === "user") + 1,
  );
  const result = currentMessages
    ? currentMessages.findLast(
        (item) => item.role === "tool" && item.tool_call_id?.startsWith("call_private_"),
      )
    : currentItems.findLast(
        (item) =>
          (item.type === "function_call_output" || item.type === "custom_tool_call_output") &&
          item.call_id?.startsWith("call_private_"),
      );
  if (result) {
    const callId = result.call_id ?? result.tool_call_id;
    if (JSON.stringify(result.output ?? result.content).includes(`executed-${callId}`)) {
      emit({ event: "private-result", host, callId, caller });
      return answer("PRIVATE_TOOL_COMPLETE", callId);
    }
    return answer("PRIVATE_TOOL_FAILED");
  }
  if (!JSON.stringify(messages ?? input ?? "").includes("OCE_PRIVATE_TOOL")) {
    return messages ? answer("READY") : undefined;
  }
  // The managed Codex thread exposes shell execution through code mode.
  const codex = privateHarness === "codex";
  // Responses Lite declares tools inside developer input items.
  const additional = items.flatMap((item) => (item.type === "additional_tools" ? item.tools : []));
  const offered = [...(tools ?? []), ...additional].flatMap((tool) => tool.tools ?? [tool]);
  const kind = codex ? "custom" : "function";
  if (
    !offered.some((tool) => (tool.name ?? tool.function?.name) === "exec" && tool.type === kind)
  ) {
    emit({ event: "private-tool-missing", tools: offered.map(({ name, type }) => [name, type]) });
    return answer("PRIVATE_TOOL_MISSING");
  }
  const callId = `call_private_${randomUUID()}`;
  const output = `printf '%s%s' executed- ${callId}`;
  const command = codex
    ? `${output} > .oce-private-tool-${callId}; cat .oce-private-tool-${callId}`
    : output;
  emit({ event: "private-call", host, callId, caller });
  if (messages) {
    return {
      tool_calls: [
        {
          type: "function",
          id: callId,
          function: { name: "exec", arguments: JSON.stringify({ command }) },
        },
      ],
    };
  }
  const item = { status: "completed", call_id: callId, name: "exec" };
  return toolCallEvents(
    model,
    `resp_${callId}`,
    codex
      ? {
          ...item,
          type: "custom_tool_call",
          id: `ctc_${callId}`,
          input: `text(await tools.exec_command(${JSON.stringify({ cmd: command, login: false })}));`,
        }
      : {
          ...item,
          type: "function_call",
          id: `fc_${callId}`,
          arguments: JSON.stringify({ command }),
        },
  );
}

function privateChatResponse(response, request, result) {
  const meta = {
    id: "chatcmpl-" + randomUUID(),
    created: Math.floor(Date.now() / 1000),
    model: request.model,
  };
  const finish_reason = result.tool_calls ? "tool_calls" : "stop";
  const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
  if (!request.stream) {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        ...meta,
        object: "chat.completion",
        usage,
        choices: [
          { index: 0, message: { role: "assistant", content: null, ...result }, finish_reason },
        ],
      }),
    );
    return;
  }
  response.writeHead(200, { "content-type": "text/event-stream" });
  const chunk = (choices, usage) => {
    const body = { ...meta, object: "chat.completion.chunk", choices, usage };
    response.write(`data: ${JSON.stringify(body)}\n\n`);
  };
  const delta = result.tool_calls
    ? { tool_calls: result.tool_calls.map((call, index) => ({ index, ...call })) }
    : result;
  chunk([{ index: 0, delta: { role: "assistant" }, finish_reason: null }]);
  chunk([{ index: 0, delta, finish_reason: null }]);
  chunk([{ index: 0, delta: {}, finish_reason }]);
  if (request.stream_options?.include_usage) {
    chunk([], usage);
  }
  response.end("data: [DONE]\n\n");
}

// The smoke's model stand-in requests a real Codex tool call. The command reads
// the endpoint from the managed skill; the provider-only title is never supplied
// to the model or the command before the tool output returns.
function publicReadEvents(model, request) {
  if (!publicReadJourney) {
    return undefined;
  }
  let body;
  try {
    body = JSON.parse(request);
  } catch {
    return undefined;
  }
  const input = body?.input ?? body?.response?.input;
  if (!Array.isArray(input)) {
    return undefined;
  }
  const userIndex = input.findLastIndex((item) => item.role === "user");
  const prompt = JSON.stringify(input[userIndex]?.content ?? "");
  if (userIndex !== -1 && !prompt.includes("OCE_PUBLIC_READ_JOURNEY")) {
    return undefined;
  }
  const output = input.findLast(
    (item, index) =>
      index > userIndex &&
      item.type === "function_call_output" &&
      item.call_id === "public-read-call",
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
  if (!prompt.includes("OCE_PUBLIC_READ_JOURNEY")) {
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
  const userIndex = input.findLastIndex((item) => item.role === "user");
  const prompt = JSON.stringify(input[userIndex]?.content ?? "");
  const id = /OCE_SMOKE_audit-read-([a-f0-9-]{36})/u.exec(prompt)?.[1];
  // A continuation can omit the user message. When it includes history, use
  // only the selected read result after the current user message.
  if (userIndex !== -1 && !id) {
    return undefined;
  }
  const output = input.findLast(
    (item, index) =>
      index > userIndex &&
      item.type === "function_call_output" &&
      (id
        ? item.call_id === `call_audit_read_${id}`
        : /^call_audit_read_[a-f0-9-]{36}$/u.test(item.call_id)),
  );
  if (output) {
    const result = output.output;
    const resultId = output.call_id.slice("call_audit_read_".length);
    if (result === "OpenClaw Control Plane could not record tool admission.") {
      return answerEvents(model, "AUDIT_READ_BLOCKED", `AUDIT_READ_BLOCKED_${resultId}`);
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
        if (
          failure?.status === "error" &&
          failure.tool === "read" &&
          typeof failure.error === "string" &&
          failure.error.startsWith("File not found: ") &&
          failure.error.endsWith(`/audit-probe-${resultId}.txt.`)
        ) {
          return answerEvents(
            model,
            "AUDIT_READ_FILE_MISSING",
            `AUDIT_READ_FILE_MISSING_${resultId}`,
          );
        }
      } catch {
        // An unexpected reply fails the smoke check below.
      }
    }
    return answerEvents(
      model,
      "AUDIT_READ_UNEXPECTED_RESULT",
      `AUDIT_READ_UNEXPECTED_RESULT_${resultId}`,
    );
  }
  if (!id) {
    return undefined;
  }
  if (
    !Array.isArray(tools) ||
    !tools.some((tool) => tool.type === "function" && tool.name === "read")
  ) {
    return answerEvents(model, "AUDIT_READ_TOOL_MISSING", `AUDIT_READ_TOOL_MISSING_${id}`);
  }
  return toolCallEvents(model, `resp_audit_read_${id}`, {
    id: `fc_audit_read_${id}`,
    type: "function_call",
    status: "completed",
    call_id: `call_audit_read_${id}`,
    name: "read",
    arguments: JSON.stringify({ path: `audit-probe-${id}.txt` }),
  });
}

// The replacement gets only a continuation prompt. Return a successful
// continuation answer only when the incoming request already carries the tool
// result and prior reply. The provider never asks for a second file read.
function workspaceHistoryEvents(model, request) {
  if (!workspaceHistory) {
    return undefined;
  }
  let parsed;
  try {
    parsed = JSON.parse(request);
  } catch {
    return undefined;
  }
  const { input, tools } = parsed ?? {};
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
  return toolCallEvents(model, "resp_gateway_history", item);
}

function toolCallEvents(model, id, item) {
  const slot = { item_id: item.id, output_index: 0 };
  const custom = item.type === "custom_tool_call";
  const base = { id, object: "response", model, created_at: Math.floor(Date.now() / 1000) };
  return [
    { type: "response.created", response: { ...base, status: "in_progress", output: [] } },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { ...item, [custom ? "input" : "arguments"]: "", status: "in_progress" },
    },
    ...(custom
      ? [{ type: "response.custom_tool_call_input.delta", ...slot, delta: item.input }]
      : [
          { type: "response.function_call_arguments.delta", ...slot, delta: item.arguments },
          { type: "response.function_call_arguments.done", ...slot, arguments: item.arguments },
        ]),
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { ...base, status: "completed", output: [item] } },
  ];
}

// Answer one model turn after the configured delay, unless the caller left.
function turn(transport, model, request, respond, closed, caller) {
  const text = answerText(request);
  const evidence = {
    ...(caller === undefined ? {} : { caller }),
    ...(echoPattern === undefined ? {} : { text }),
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
        publicReadEvents(model, request) ??
        fileAuditEvents(model, request, caller) ??
        workspaceHistoryEvents(model, request) ??
        answerEvents(model, text),
    );
    emit({ event: "turn-answered", transport, status: 200, ...evidence });
  }, delayMs);
}

let channelSocket;
let channelNonce;
let sendPendingMessage;
const channelPeer = "USMOKE001";
const dm = "DSMOKE001";
// Only the local smoke stand-in receives this fixture. Send once over its
// existing Socket Mode connection, after the proxy and Gateway are ready.
if (channelStandIn) {
  const file = "/fixture/smoke-slack-nonce";
  sendPendingMessage = () => {
    if (channelNonce || channelSocket?.readyState !== 1) {
      return;
    }
    let nonce;
    try {
      nonce = readFileSync(file, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") {
        return;
      }
      throw error;
    }
    if (!/^OCE_SMOKE_[a-f0-9-]{36}$/u.test(nonce)) {
      return;
    }
    channelNonce = nonce;
    const ts = (Date.now() / 1000).toFixed(6);
    channelSocket.send(
      JSON.stringify({
        type: "events_api",
        envelope_id: randomUUID(),
        accepts_response_payload: false,
        payload: {
          type: "event_callback",
          team_id: "TSMOKE",
          api_app_id: "ASMOKEA",
          event_id: "Ev" + randomUUID(),
          event_time: Math.floor(Date.now() / 1000),
          authorizations: [
            {
              enterprise_id: null,
              team_id: "TSMOKE",
              user_id: "USMOKEA",
              is_bot: true,
              is_enterprise_install: false,
            },
          ],
          event: {
            type: "message",
            ts,
            event_ts: ts,
            channel: dm,
            channel_type: "im",
            user: channelPeer,
            text: `Reply with exactly this nonce and no other text: ${nonce}`,
          },
        },
      }),
    );
    emit({ event: "slack-dm-sent", caller: "A" });
  };
  watchFile(file, { interval: 250, persistent: false }, sendPendingMessage);
}

async function acceptFixtureReply(request, response) {
  let body = "";
  for await (const chunk of request) {
    body += chunk;
    if (body.length > 65536) {
      throw new Error("unexpected fixture reply size");
    }
  }
  const reply = body.startsWith("{")
    ? JSON.parse(body)
    : Object.fromEntries(new URLSearchParams(body));
  const accepted = reply.channel === dm;
  if (accepted && reply.text === channelNonce) {
    emit({ event: "slack-dm-answered", caller: "A" });
  }
  const ts = (Date.now() / 1000).toFixed(6);
  response.writeHead(200, { "content-type": "application/json; charset=utf-8" });
  response.end(
    JSON.stringify(
      accepted
        ? { ok: true, channel: dm, ts, message: { type: "message", ts, text: reply.text } }
        : { ok: false, error: "channel_not_found" },
    ),
  );
}

function slackRequest(request, response) {
  if (!channelStandIn || request.headers.host?.split(":")[0] !== "slack.com") {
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
      app_id: `ASMOKE${suffix}`,
      user: `smoke_${suffix}`,
      user_id: `USMOKE${suffix}`,
      bot_id: `BSMOKE${suffix}`,
      url: "https://smoke.slack.com/",
      is_enterprise_install: false,
    };
  } else if (
    method === "apps.connections.open" &&
    token === `xapp-1-ASMOKE${suffix}-${suffix.toLowerCase()}`
  ) {
    result = { ok: true, url: `wss://wss-primary.slack.com/socket/${suffix}` };
  } else if (channelNonce && token === "xoxb-smoke-a" && method === "users.info") {
    result = {
      ok: true,
      user: {
        id: channelPeer,
        name: "smoke_user",
        team_id: "TSMOKE",
        is_bot: false,
        profile: { display_name: "smoke_user" },
      },
    };
  } else if (
    channelNonce &&
    token === "xoxb-smoke-a" &&
    (method === "conversations.info" || method === "conversations.open")
  ) {
    result = { ok: true, channel: { id: dm, is_im: true, user: channelPeer } };
  } else if (
    channelNonce &&
    token === "xoxb-smoke-a" &&
    (method === "chat.postMessage" || method === "chat.update")
  ) {
    void acceptFixtureReply(request, response).catch(() =>
      response.end('{"ok":false,"error":"invalid_arguments"}'),
    );
    return true;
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

// Microsoft OAuth for OCC's Teams credential check: a client-credentials token request succeeds.
function microsoftRequest(request, response) {
  if (!channelStandIn || request.headers.host?.split(":")[0] !== "login.microsoftonline.com") {
    return false;
  }
  let body = "";
  request.setEncoding("utf8");
  request.on("data", (chunk) => {
    body += chunk;
  });
  request.on("end", () => {
    const accepted =
      request.method === "POST" &&
      /^\/[^/]+\/oauth2\/v2\.0\/token$/.test(new URL(request.url, "https://x").pathname) &&
      new URLSearchParams(body).get("grant_type") === "client_credentials";
    response.writeHead(accepted ? 200 : 401, { "content-type": "application/json" });
    response.end(
      JSON.stringify(
        accepted
          ? { token_type: "Bearer", expires_in: 3600, access_token: "smoke-teams-access-token" }
          : { error: "invalid_client" },
      ),
    );
  });
  return true;
}

const server = createServer(
  { key: readFileSync("/fixture/key.pem"), cert: readFileSync("/fixture/cert.pem") },
  (request, response) => {
    if (slackRequest(request, response) || microsoftRequest(request, response)) {
      return;
    }
    const caller = callerLabel(request);
    const privateChat = privateHarness === "openclaw" && request.url === "/v1/chat/completions";
    if (privateHarness) {
      emit({
        event: "private-request",
        host: request.headers.host,
        caller,
        method: request.method,
        path: request.url,
        authenticated: !!caller && /^Bearer /i.test(request.headers.authorization ?? ""),
      });
    }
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
      if (!(request.method === "POST" && (path.endsWith("/responses") || privateChat))) {
        emit({ event: "request", method: request.method, path, turn: false });
        response.writeHead(404, { "content-type": "application/json" });
        response.end(
          JSON.stringify({ error: { message: "not found", type: "invalid_request_error" } }),
        );
        return;
      }
      let model = "unknown";
      let parsed;
      try {
        parsed = JSON.parse(body);
        model = parsed.model;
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
      if (privateHarness && parsed) {
        const events = privateModelEvents(model, parsed, request.headers.host, caller);
        if (privateChat) {
          privateChatResponse(response, parsed, events);
          return;
        }
        if (events) {
          sseResponse(response, events);
          return;
        }
      }
      response.on("close", () => emit({ event: "turn-closed", transport: "https" }));
      turn(
        "https",
        model,
        body,
        (events) => sseResponse(response, events),
        () => response.destroyed,
        caller,
      );
    });
  },
);

// Whether a caller that sent no request ever reached the provider: each TCP
// connection, completed TLS handshake and failed handshake.
server.on("connection", () => emit({ event: "connection" }));
server.on("secureConnection", () => emit({ event: "secure" }));
server.on("tlsClientError", (error, socket) =>
  emit({
    event: "tls-error",
    code: error.code ?? null,
    ...(privateHarness && { servername: socket.servername }),
  }),
);

const sockets = new WebSocketServer({ noServer: true });
server.on("upgrade", (request, socket, head) => {
  if (
    channelStandIn &&
    request.headers.host?.split(":")[0] === "wss-primary.slack.com" &&
    request.url?.startsWith("/socket/")
  ) {
    sockets.handleUpgrade(request, socket, head, (webSocket) => {
      const caller = request.url.endsWith("/B") ? "B" : "A";
      if (caller === "A") {
        channelSocket = webSocket;
      }
      emit({ event: "slack-socket", caller });
      webSocket.send(
        JSON.stringify({
          type: "hello",
          num_connections: 1,
          connection_info: { app_id: `ASMOKE${caller}` },
          debug_info: { host: "smoke" },
        }),
      );
      if (caller === "A") {
        sendPendingMessage?.();
      }
    });
    return;
  }
  const caller = callerLabel(request);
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

server.listen(privateHarness ? 8443 : 443, listenHost, () => {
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
