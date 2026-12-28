import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { posix } from "node:path";
import { isGatewayCompletionId } from "../../scripts/first-agent-model.ts";
import { authenticatedHeaders, signInWithEmailPassword } from "./auth-session.ts";
import { createConsoleFixtureTransport } from "./console-fixture-transport.ts";
import { parseNativeRolloutProvenance } from "./native-rollout-provenance.ts";
import { requestQaAgentStop } from "./qa-repository.ts";
import { runQaHttpChatWithCleanup } from "./qa-http-chat-cleanup.ts";
import { verifyQaHttpChatIsolation } from "./qa-http-chat-isolation.ts";
import { redactedQaTail, registerQaSecret } from "./qa-secrets.ts";
import {
  createQaChatPeer,
  type createQaAgent,
  type createQaInstallation,
} from "./qa-installation.mjs";

type Fixture = Awaited<ReturnType<typeof createQaInstallation>>;
type Agent = Awaited<ReturnType<typeof createQaAgent>>;

const toolProofFile = `
  const fs = require('node:fs');
  const [phase, file, marker] = process.argv.slice(1);
  if (phase === 'cleanup') {
    try { fs.unlinkSync(file); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  } else {
    const entry = fs.lstatSync(file, { throwIfNoEntry: false });
    if (phase === 'precheck') {
      if (entry !== undefined) throw new Error('HTTP tool proof path already exists');
    } else {
      if (!entry?.isFile()) throw new Error('HTTP tool proof must be a regular file');
      const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        const opened = fs.fstatSync(fd);
        if (!opened.isFile() || opened.dev !== entry.dev || opened.ino !== entry.ino) {
          throw new Error('HTTP tool proof file changed before readback');
        }
        const expected = Buffer.from(marker);
        const bytes = Buffer.alloc(expected.length + 1);
        let length = 0;
        while (length < bytes.length) {
          const count = fs.readSync(fd, bytes, length, bytes.length - length, null);
          if (count === 0) break;
          length += count;
        }
        process.stdout.write(bytes.subarray(0, length).equals(expected) ? 'match' : 'mismatch');
      } finally {
        fs.closeSync(fd);
      }
    }
  }
`;

async function verifyToolAction(
  f: Fixture,
  agent: Agent,
  marker: string,
  turn: (file: string) => Promise<void>,
): Promise<void> {
  const dedicated = agent.preset === "Codex";
  const role = dedicated ? "agent" : "gateway";
  const workspace = dedicated ? "/home/node/workspace" : "/home/node/.openclaw/workspace";
  const file = posix.join(workspace, `occ-http-chat-${randomUUID()}`);
  const pod = await f.pod(agent, role);
  const { namespace, name, uid } = pod.metadata;
  const containerId = (selected: typeof pod) =>
    selected.status.containerStatuses?.find((status: { name: string }) => status.name === role)
      ?.containerID;
  const id = containerId(pod);
  assert.ok(uid && namespace && name && id, "HTTP tool proof requires an identified workload");
  const container = pod.spec.containers.find(
    (candidate: { name: string }) => candidate.name === role,
  );
  assert.ok(
    container?.volumeMounts?.some(
      (mount: { mountPath: string; readOnly?: boolean }) =>
        mount.mountPath === workspace && mount.readOnly !== true,
    ),
    "HTTP tool proof requires a writable workspace mount in the selected workload",
  );
  const checkWorkload = async () => {
    const selected = await f.pod(agent, role);
    assert.ok(
      selected.metadata.uid === uid &&
        selected.metadata.namespace === namespace &&
        selected.metadata.name === name &&
        containerId(selected) === id,
      "HTTP tool proof workload changed",
    );
  };
  const run = async (phase: "precheck" | "readback" | "cleanup") => {
    // The initial Pod lookup already binds the precheck. Recheck after the HTTP turn.
    if (phase !== "precheck") {
      await checkWorkload();
    }
    const stdout = await f.kubectl(
      "-n",
      namespace,
      "exec",
      name,
      "-c",
      role,
      "--",
      "node",
      "-e",
      toolProofFile,
      phase,
      file,
      marker,
    );
    await checkWorkload();
    return stdout;
  };

  await run("precheck");
  let failed = false;
  try {
    await turn(file);
    assert.equal(
      await run("readback"),
      "match",
      "the selected Harness must execute the HTTP turn's tool action",
    );
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    await run("cleanup").catch((error: unknown) => {
      // Preserve the HTTP or readback failure when the owned path cannot be removed.
      if (!failed) {
        throw error;
      }
    });
  }
}

// The pinned Gateway indexes each single-message HTTP input as <completion id>:user.
// Compare the two stored inputs inside the Gateway without selecting transcript content.
const compareInputSessions = `
  const { DatabaseSync } = require("node:sqlite");
  const [seed, recall] = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  const db = new DatabaseSync(process.argv[1], { readOnly: true });
  try {
    const row = db.prepare(\`
      SELECT CASE
        WHEN count(*) <> 2 OR count(DISTINCT message_idempotency_key) <> 2 THEN 'unresolved'
        WHEN count(DISTINCT session_id) = 1 THEN 'same'
        ELSE 'different'
      END AS sessions
      FROM transcript_event_identities
      WHERE event_type = 'message' AND message_idempotency_key IN (?, ?)
    \`).get(seed + ":user", recall + ":user");
    process.stdout.write(row.sessions);
  } finally {
    db.close();
  }
`;

type InputSessions = "same" | "different" | "unresolved" | "unavailable";
type RecallCheckpoint = "original-key" | "replacement-key";

async function readInputSessions(
  f: Fixture,
  agent: Agent,
  seed: unknown,
  recall: unknown,
): Promise<InputSessions> {
  if (
    agent.preset !== "OpenClaw" ||
    !isGatewayCompletionId(seed) ||
    !isGatewayCompletionId(recall) ||
    seed === recall
  ) {
    return "unavailable";
  }
  try {
    const { metadata } = await f.pod(agent, "gateway");
    const args = f.kubectlArguments(
      "-n",
      metadata.namespace,
      "exec",
      "-i",
      metadata.name,
      "-c",
      "gateway",
      "--",
      "node",
      "-e",
      compareInputSessions,
      "/home/node/.openclaw/agents/main/agent/openclaw-agent.sqlite",
    );
    const result = await f.run("kubectl", args, {
      input: JSON.stringify([seed, recall]),
      timeout: 10_000,
      privateFailureOutput: true,
    });
    if (result === "same" || result === "different" || result === "unresolved") {
      return result;
    }
  } catch {
    // Preserve the phrase failure even if the Pod or its metadata is unavailable.
  }
  return "unavailable";
}

const proofResponseLimit = 1024 * 1024;

// RFC 9110 allows token and quoted-string parameter values on a single media type.
const httpToken = /[!#$%&'*+.^_`|~0-9a-z-]+/.source;
const httpQuotedString = /"(?:[\t \x21\x23-\x5b\x5d-\x7e\x80-\xff]|\\[\t \x21-\x7e\x80-\xff])*"/
  .source;
const sseMediaType = new RegExp(
  String.raw`^[ \t]*text/event-stream[ \t]*(?:;[ \t]*(?:${httpToken}=(?:${httpToken}|${httpQuotedString})[ \t]*)?)*$`,
  "i",
);

const sseFailureStages = {
  "request-transport": "request",
  "http-status": "response",
  "media-type": "response",
  "body-transport": "body",
  "response-limit": "body",
  "body-decode": "body",
  "native-error-evidence": "verification",
  "missing-stream": "verification",
  "application-error": "verification",
  "invalid-event": "verification",
  "invalid-choice": "verification",
  "missing-done": "verification",
  "missing-chunk": "verification",
  "final-answer": "verification",
} as const;

const httpStatusClasses = ["unavailable", "1xx", "2xx", "3xx", "4xx", "5xx"] as const;
type SseFailureReason = keyof typeof sseFailureStages;
type SseAttempt = {
  statusClass: (typeof httpStatusClasses)[number];
  reason: SseFailureReason;
};
type RecordedSseAttempt = SseAttempt & { actor: "human" | "service" };

export async function readQaHttpChatSse(
  body: AsyncIterable<Buffer> & Readonly<Pick<IncomingMessage, "complete" | "headersDistinct">>,
  check?: (reason: SseFailureReason) => void,
) {
  check?.("media-type");
  const contentTypes = body.headersDistinct["content-type"] ?? [];
  assert.ok(
    contentTypes.length === 1 &&
      contentTypes.every((contentType) => sseMediaType.test(contentType)),
    "native SSE must have a valid text/event-stream Content-Type",
  );
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const lineParts: string[] = [];
  let previousWasCr = false;
  const data: string[] = [];
  const answer: string[] = [];
  const nativeErrors: string[] = [];
  let size = 0;
  let applicationError = false;
  let malformedReason: "invalid-event" | "invalid-choice" | undefined;
  let hasChunk = false;
  let done = false;
  let observedBeforeTerminal = false;
  let incremental = false;

  function readLine(line: string) {
    if (done) {
      if (line !== "") {
        malformedReason ??= "invalid-event";
      }
      return;
    }
    if (line !== "") {
      const colon = line.indexOf(":");
      const field = colon === -1 ? line : line.slice(0, colon);
      if (field === "data") {
        data.push(colon === -1 ? "" : line.slice(colon + 1).replace(/^ /, ""));
      }
      return;
    }
    if (data.length === 0) {
      return;
    }
    const payload = data.join("\n");
    data.length = 0;
    if (payload === "") {
      return;
    }
    if (payload === "[DONE]") {
      done = true;
      incremental = observedBeforeTerminal;
      return;
    }

    let event: unknown;
    try {
      event = JSON.parse(payload);
    } catch {
      malformedReason ??= "invalid-event";
      return;
    }
    if (typeof event !== "object" || event === null) {
      malformedReason ??= "invalid-event";
      return;
    }
    if ("error" in event) {
      applicationError = true;
      const error = event.error;
      if (
        typeof error === "object" &&
        error !== null &&
        "message" in error &&
        typeof error.message === "string"
      ) {
        nativeErrors.push(error.message);
      }
      return;
    }
    if (
      !("object" in event) ||
      event.object !== "chat.completion.chunk" ||
      !("choices" in event) ||
      !Array.isArray(event.choices)
    ) {
      malformedReason ??= "invalid-event";
      return;
    }
    const choices: unknown[] = event.choices;
    // The fixture requests one answer. A lone unindexed choice also refers to choice zero.
    if (choices.length > 1) {
      malformedReason ??= "invalid-choice";
      return;
    }
    for (const choice of choices) {
      if (
        typeof choice !== "object" ||
        choice === null ||
        !("delta" in choice) ||
        ("index" in choice && choice.index !== 0)
      ) {
        malformedReason ??= "invalid-choice";
        return;
      }
      const delta = choice.delta;
      if (typeof delta !== "object" || delta === null || Array.isArray(delta)) {
        malformedReason ??= "invalid-choice";
        return;
      }
      if ("content" in delta && delta.content !== null) {
        if (typeof delta.content !== "string") {
          malformedReason ??= "invalid-choice";
          return;
        }
        answer.push(delta.content);
      }
    }
    hasChunk = true;
  }

  check?.("body-transport");
  for await (const chunk of body) {
    size += chunk.byteLength;
    check?.("response-limit");
    assert.ok(size <= proofResponseLimit, "proof response exceeded 1 MiB");
    check?.("body-decode");
    const text = decoder.decode(chunk, { stream: true });
    let start = 0;
    for (let end = 0; end < text.length; end++) {
      const char = text[end];
      if (char === "\r" || char === "\n") {
        // CR ends the line now. Its optional LF may arrive in the next HTTP read.
        if (!(previousWasCr && char === "\n")) {
          lineParts.push(text.slice(start, end));
          readLine(lineParts.join(""));
          lineParts.length = 0;
        }
        start = end + 1;
      }
      previousWasCr = char === "\r";
    }
    if (start < text.length) {
      lineParts.push(text.slice(start));
    }
    // Node can expose several reads after the HTTP parser has received the entire body.
    observedBeforeTerminal ||= hasChunk && !done && !body.complete;
    check?.("body-transport");
  }
  check?.("body-decode");
  decoder.decode(); // Reject an incomplete UTF-8 sequence at EOF.
  if (lineParts.length > 0 || data.length > 0) {
    malformedReason ??= "invalid-event";
  }

  return {
    applicationError,
    malformed: malformedReason !== undefined,
    malformedReason,
    hasChunk,
    done,
    incremental,
    answer: answer.join(""),
    nativeErrors,
  };
}

export async function verifyQaHttpChat(f: Fixture, agent: Agent): Promise<string> {
  const transport = createConsoleFixtureTransport(f.consoleUrl, f.apiUrl);
  const session = await signInWithEmailPassword({
    ...f.credentials,
    origin: f.consoleUrl,
    headers: { origin: f.consoleUrl },
    fetch: transport.fetchThroughLoopback,
  });
  registerQaSecret(session.cookie);
  const human = authenticatedHeaders(session);
  const base = `/namespaces/${agent.namespaceId}`;
  const principal = await f.api("POST", `${base}/iam/service-principals`, {});
  const role = await f.api("POST", `${base}/iam/roles`, {
    name: `http-chat-${randomUUID()}`,
    permissions: [{ action: "interact", resourceKind: "agent" }],
  });
  await f.api("POST", `${base}/iam/access-bindings`, {
    subjectKind: "identity",
    subjectId: principal.id,
    roleId: role.id,
    resourceKind: "agent",
    resourceId: agent.id,
  });
  const issue = async (principalId = principal.id) => {
    const key = await f.api("POST", "/api/auth/service-keys", {
      namespaceId: agent.namespaceId,
      servicePrincipalId: principalId,
      name: `http-${randomUUID().slice(0, 8)}`,
    });
    registerQaSecret(key.key);
    return key;
  };
  const issuedKeys: string[] = [];
  const key = await issue();
  issuedKeys.push(key.id);
  const service = { "x-api-key": key.key };
  const path = `/agents/${agent.id}/chat`;
  const evidence = {
    httpRequests: 0,
    completedJsonResponses: 0,
    completedSseResponses: 0,
    // In request order, so a valid but coalesced response stays distinct from a failed response.
    sseObservations: [] as ("failed" | "unmeasured" | "incremental")[],
    verifiedToolActions: 0,
  };
  let pendingSse: RecordedSseAttempt | undefined;
  let recallFailure:
    | { checkpoint: RecallCheckpoint; inputSessions: InputSessions; finishReason: string }
    | undefined;
  const send = async (
    headers: Record<string, string>,
    body: Record<string, unknown>,
    url = path,
    during?: () => Promise<void>,
    attempt?: SseAttempt,
  ) => {
    const check = (reason: SseFailureReason) => {
      if (attempt !== undefined) {
        attempt.reason = reason;
      }
    };
    evidence.httpRequests += 1;
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const request = httpRequest(
        f.apiUrl + url,
        {
          method: "POST",
          headers: {
            host: new URL(f.consoleUrl).host,
            "content-type": "application/json",
            ...headers,
          },
          signal: AbortSignal.timeout(650_000),
        },
        resolve,
      );
      request.once("error", reject);
      request.end(JSON.stringify(body));
    });
    if (attempt !== undefined) {
      attempt.statusClass =
        httpStatusClasses[Math.floor((response.statusCode ?? 0) / 100)] ?? "unavailable";
    }
    let text = "";
    let size = 0;
    let interrupted = false;
    let intervened = false;
    const sse =
      body.stream === true && response.statusCode === 200 && during === undefined
        ? await readQaHttpChatSse(response, check).catch((error: unknown) => {
            response.destroy();
            throw error;
          })
        : undefined;
    if (sse === undefined) {
      const decoder = new TextDecoder();
      try {
        check("body-transport");
        for await (const chunk of response as AsyncIterable<Buffer>) {
          size += chunk.byteLength;
          check("response-limit");
          assert.ok(size <= proofResponseLimit, "proof response exceeded 1 MiB");
          text += decoder.decode(chunk, { stream: true });
          check("body-transport");
          if (during !== undefined && !intervened) {
            await during();
            intervened = true;
          }
        }
      } catch (error) {
        if (
          // A reset before the intervention, or from its own request, is
          // not evidence that the intervention interrupted the chat stream.
          !intervened ||
          !(error instanceof Error) ||
          !["ECONNRESET", "ERR_STREAM_PREMATURE_CLOSE"].includes(Reflect.get(error, "code"))
        ) {
          throw error;
        }
        interrupted = true;
      }
      text += decoder.decode();
    }
    const nativeErrors = sse?.nativeErrors ?? [];
    if (
      sse === undefined &&
      (response.statusCode === 500 || (body.stream === true && response.statusCode === 200))
    ) {
      const payloads =
        body.stream === true
          ? text
              .split(/\r?\n/)
              .filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")
              .map((line) => line.slice(6))
          : [text];
      for (const payload of payloads) {
        try {
          const message = JSON.parse(payload)?.error?.message;
          if (typeof message === "string") {
            nativeErrors.push(message);
          }
        } catch {
          // Only structured native errors are diagnostic output.
        }
      }
    }
    for (const [index, message] of nativeErrors.entries()) {
      nativeErrors[index] = redactedQaTail(message, f.env, { lines: 3, lineChars: 600 }).join(" ");
    }
    if (response.statusCode === 500 || nativeErrors.length > 0) {
      check("native-error-evidence");
      await f.record(`http-chat-${agent.id}-native-response-error`, { messages: nativeErrors });
      try {
        const logs = await f.api(
          "GET",
          `${base}/agents/${agent.id}/deployments/${agent.revision.id}/runtime/logs?source=gateway&minLevel=warn`,
        );
        await f.record(`http-chat-${agent.id}-native-error`, {
          messages: logs.records
            .slice(-6)
            .map((record: { message?: string; fields?: unknown }) =>
              redactedQaTail(
                `${record.message ?? ""} ${JSON.stringify(record.fields ?? {})}`,
                f.env,
                { lines: 3, lineChars: 600 },
              ).join(" "),
            ),
        });
      } catch {
        // Preserve the HTTP failure if bounded diagnostic collection is unavailable.
      }
    }
    return {
      status: response.statusCode,
      nativeErrors,
      text,
      sse,
      interrupted,
    };
  };
  const message = (content: string, user?: string, stream = false) => ({
    messages: [{ role: "user", content }],
    stream,
    ...(user === undefined ? {} : { user }),
  });
  const completion = (result: Awaited<ReturnType<typeof send>>) => {
    let diagnostic = "";
    if (result.status !== 200) {
      try {
        const nativeMessage = JSON.parse(result.text)?.error?.message;
        if (typeof nativeMessage === "string") {
          diagnostic = redactedQaTail(nativeMessage, f.env, { lines: 3, lineChars: 400 }).join(" ");
        }
      } catch {
        // Do not expose unstructured upstream response bodies.
      }
    }
    assert.equal(result.status, 200, `native completion must succeed: ${diagnostic}`);
    assert.equal(result.interrupted, false, "native completion must finish");
    const json = JSON.parse(result.text);
    assert.equal(json.object, "chat.completion");
    assert.equal(json.data, undefined, "OCC must not wrap the native response");
    evidence.completedJsonResponses += 1;
    const choice = json.choices[0];
    return {
      id: json.id,
      content: String(choice.message.content),
      finishReason:
        ["stop", "length", "tool_calls"].find((reason) => reason === choice.finish_reason) ??
        "unknown",
    };
  };
  let peerId: string | undefined;
  const verify = async () => {
    await verifyQaHttpChatIsolation(f, agent);
    const reader = await f.api("POST", `${base}/iam/service-principals`, {});
    const readRole = await f.api("POST", `${base}/iam/roles`, {
      name: `http-reader-${randomUUID()}`,
      permissions: [{ action: "read", resourceKind: "agent" }],
    });
    await f.api("POST", `${base}/iam/access-bindings`, {
      subjectKind: "identity",
      subjectId: reader.id,
      roleId: readRole.id,
      resourceKind: "agent",
      resourceId: agent.id,
    });
    const readerKey = await issue(reader.id);
    issuedKeys.push(readerKey.id);
    assert.equal(
      (
        await send(
          { "x-api-key": readerKey.key, "x-forwarded-user": "administrator" },
          message("Do not execute this denied request."),
        )
      ).status,
      403,
    );

    // A valid credential with an incomplete JSON body must not retain a socket indefinitely.
    evidence.httpRequests += 1;
    const bodyDeadline = await new Promise<number | undefined>((resolve, reject) => {
      const request = httpRequest(
        f.apiUrl + path,
        {
          method: "POST",
          signal: AbortSignal.timeout(70_000),
          headers: {
            host: new URL(f.consoleUrl).host,
            "content-type": "application/json",
            "content-length": "100",
            ...service,
          },
        },
        (response) => {
          response.resume();
          response.once("end", () => {
            resolve(response.statusCode);
            request.destroy();
          });
          response.once("error", reject);
        },
      );
      request.once("error", reject);
      request.write('{"messages":[');
    });
    assert.equal(bodyDeadline, 408);
    // Verify a real tool side effect inside the selected Harness, not a model's claim of execution.
    for (const [actor, headers] of [
      ["human", human],
      ["service", service],
    ] as const) {
      const marker = `proof-${randomUUID()}`;
      await verifyToolAction(f, agent, marker, async (file) => {
        completion(
          await send(
            headers,
            message(
              `Use your command execution tool to write exactly ${marker} to ${file}. Then reply DONE.`,
            ),
          ),
        );
      });
      evidence.verifiedToolActions += 1;
      if (
        agent.preset === "Codex" &&
        process.env.OCC_DEVELOPMENT_CODEX_VERIFICATION_MODE === "danger-full-access"
      ) {
        // Match the unique tool marker to one real native turn; export policy fields only.
        const script = `
          const fs = require('node:fs'); const path = require('node:path');
          const parse = ${parseNativeRolloutProvenance.toString()};
          const marker = process.argv[1]; const observations = [];
          function visit(directory, depth = 0) {
            if (depth > 5 || !fs.existsSync(directory)) return;
            for (const entry of fs.readdirSync(directory, {withFileTypes:true})) {
              const name = path.join(directory, entry.name);
              if (entry.isDirectory()) { visit(name, depth + 1); continue; }
              if (!entry.isFile() || !name.endsWith('.jsonl') || fs.statSync(name).size > 8388608) continue;
              const text = fs.readFileSync(name, 'utf8');
              if (!text.includes(marker)) continue;
              const rows = text.trim().split('\\n').map(line => JSON.parse(line));
              const session = rows.find(row => row.type === 'session_meta')?.payload;
              const turns = rows.filter(row => row.type === 'turn_context').map(row => row.payload);
              if (!session || new Set(turns.map(turn => turn.turn_id)).size !== 1) continue;
              const turn = turns[0];
              const result = parse({text, expectedThreadId:session.id, expectedTurnId:turn.turn_id, expectedCwd:turn.cwd});
              observations.push({status:result.status, sandboxPolicy:result.sandboxPolicy, approvalPolicy:result.approvalPolicy,
                permissionProfileType:result.permissionProfileType, activeProfileKind:result.activeProfileKind});
            }
          }
          visit(path.join(process.env.CODEX_HOME, 'sessions'));
          console.log(JSON.stringify(observations));
        `;
        const policies = await f.waitFor(
          "native HTTP turn policy evidence",
          async () => {
            const raw = await f.execRole(agent, "agent", ["node", "-e", script, marker]);
            const rows = JSON.parse(raw.stdout);
            return rows.length > 0 ? rows : false;
          },
          15_000,
        );
        await f.record(
          `http-chat-${agent.id}-permissions-${evidence.verifiedToolActions}`,
          policies,
        );
        assert.equal(
          policies.length,
          1,
          "the HTTP tool turn must have unambiguous native policy evidence",
        );
        assert.equal(policies[0].status, "available");
        assert.equal(policies[0].sandboxPolicy, "danger-full-access");
        assert.equal(policies[0].approvalPolicy, "on-request");
      }
      const observation = evidence.sseObservations.push("failed") - 1;
      const attempt: RecordedSseAttempt = {
        actor,
        reason: "request-transport",
        statusClass: "unavailable",
      };
      pendingSse = attempt;
      const streamed = await send(
        headers,
        message(
          "Without tools, preamble, commentary, or revisions, output the integers 1 through 40 separated by single spaces as one final answer. End with 40 and do not add a trailing newline.",
          undefined,
          true,
        ),
        path,
        undefined,
        attempt,
      );
      attempt.reason = "http-status";
      assert.equal(streamed.status, 200);
      const { sse } = streamed;
      attempt.reason = "missing-stream";
      assert.ok(sse);
      attempt.reason = "application-error";
      assert.ok(
        !sse.applicationError,
        `native SSE must not report an application error: ${streamed.nativeErrors.join("; ")}`,
      );
      attempt.reason = sse.malformedReason ?? "invalid-event";
      assert.ok(!sse.malformed, "native SSE must contain complete, valid events");
      attempt.reason = "missing-done";
      assert.ok(sse.done, "native SSE must end with a complete [DONE] frame");
      attempt.reason = "missing-chunk";
      assert.ok(sse.hasChunk, "native SSE must contain a chat completion chunk");
      attempt.reason = "final-answer";
      assert.ok(
        /(?:^|\s)(?:40|forty)\s*$/i.test(sse.answer),
        "the streamed model answer must reach the requested final number",
      );
      evidence.sseObservations[observation] = sse.incremental ? "incremental" : "unmeasured";
      pendingSse = undefined;
      assert.ok(
        sse.incremental,
        "SSE must expose a complete chunk before the terminal read while HTTP is open",
      );
      evidence.completedSseResponses += 1;
    }
    const label = `conversation-${randomUUID()}`;
    const memory = `remember-${randomUUID()}`;
    const seed = completion(
      await send(
        service,
        message(
          `Keep this phrase only in our current conversation. Do not write files or use memory tools: ${memory}. Reply ACK.`,
          label,
        ),
      ),
    );
    const verifyRecall = async (headers: typeof service, checkpoint: RecallCheckpoint) => {
      const reply = completion(
        await send(
          headers,
          message(
            "Without tools or persistent memory, return the private phrase from earlier messages in this conversation.",
            label,
          ),
        ),
      );
      if (!reply.content.includes(memory)) {
        recallFailure = {
          checkpoint,
          inputSessions: await readInputSessions(f, agent, seed.id, reply.id),
          finishReason: reply.finishReason,
        };
        assert.fail(`HTTP chat reply must include the exact phrase (${checkpoint})`);
      }
    };
    await verifyRecall(service, "original-key");
    assert.ok(
      !completion(
        await send(
          service,
          message(
            "Without tools or persistent memory, return the private phrase from earlier messages in this conversation, or NONE.",
          ),
        ),
      ).content.includes(memory),
    );
    assert.ok(
      !completion(
        await send(
          human,
          message(
            "Without tools or persistent memory, return the private phrase from earlier messages in this conversation, or NONE.",
            label,
          ),
        ),
      ).content.includes(memory),
    );
    const freshMemory = `fresh-${randomUUID()}`;
    completion(
      await send(
        service,
        message(
          `Keep ${freshMemory} only in this conversation, without tools or persistent memory. Reply ACK.`,
        ),
      ),
    );
    assert.ok(
      !completion(
        await send(
          service,
          message(
            "Without tools or persistent memory, return the private phrase from earlier messages in this conversation, or NONE.",
          ),
        ),
      ).content.includes(freshMemory),
    );
    const other = await createQaChatPeer(f, agent);
    peerId = other.id;
    const otherPath = `/agents/${other.id}/chat`;
    assert.equal((await send(service, message("Do not execute."), otherPath)).status, 404);
    await f.api("POST", `${base}/iam/access-bindings`, {
      subjectKind: "identity",
      subjectId: principal.id,
      roleId: role.id,
      resourceKind: "agent",
      resourceId: other.id,
    });
    assert.ok(
      !completion(
        await send(
          service,
          message(
            "Without tools or persistent memory, return the private phrase from earlier messages in this conversation, or NONE.",
            label,
          ),
          otherPath,
        ),
      ).content.includes(memory),
    );
    const replacement = await issue();
    issuedKeys.push(replacement.id);
    await f.api("DELETE", `/api/auth/service-keys/${key.id}`);
    issuedKeys.splice(issuedKeys.indexOf(key.id), 1);
    assert.equal((await send(service, message("Do not execute this request."))).status, 401);
    const rotated = { "x-api-key": replacement.key };
    await verifyRecall(rotated, "replacement-key");
    assert.equal((await send({}, message("Do not execute this request."))).status, 401);
    assert.equal(
      (
        await send(
          rotated,
          message("Do not execute this request."),
          `/agents/agt_${randomUUID()}/chat`,
        )
      ).status,
      404,
    );
    for (const header of [
      "x-openclaw-agent",
      "x-openclaw-user",
      "x-openclaw-session-key",
      "x-openclaw-scopes",
    ]) {
      assert.equal(
        (
          await send(
            { ...rotated, [header]: "operator.admin" },
            message("Do not execute this request."),
          )
        ).status,
        400,
      );
    }
    assert.equal(
      (await send(rotated, { ...message("Do not execute this request."), model: "openclaw:other" }))
        .status,
      400,
    );
    assert.equal((await send(rotated, message("x".repeat(20 * 1024 * 1024)))).status, 413);
    // Revoke after native SSE begins. The relay must close without a success terminator;
    // tool effects can remain uncertain, so the test does not claim rollback.
    const streamKey = await issue();
    issuedKeys.push(streamKey.id);
    const interrupted = await send(
      { "x-api-key": streamKey.key },
      message(
        "Use your command tool to run sleep 65, wait until it finishes, then reply DONE.",
        undefined,
        true,
      ),
      path,
      async () => {
        await f.api("DELETE", `/api/auth/service-keys/${streamKey.id}`);
        issuedKeys.splice(issuedKeys.indexOf(streamKey.id), 1);
      },
    );
    assert.equal(interrupted.status, 200, "revocation must happen after native streaming begins");
    assert.equal(interrupted.interrupted, true, "revocation must close the active stream");
    assert.ok(!interrupted.text.includes("data: [DONE]"));
    for (const transition of ["replace", "stop"] as const) {
      const result = await send(
        rotated,
        message(
          "Use your command tool to run sleep 90, wait until it finishes, then reply DONE.",
          undefined,
          true,
        ),
        path,
        async () => {
          if (transition === "replace") {
            await f.deployAndWait(agent);
          } else {
            await requestQaAgentStop(f, agent);
          }
        },
      );
      assert.equal(result.status, 200, "lifecycle change must occur during native SSE");
      assert.equal(result.interrupted, true);
      assert.ok(!result.text.includes("data: [DONE]"));
    }
    await f.deployAndWait(agent);
    // Operator opt-out applies only after the replacement revision starts.
    const configurationPath = `${base}/configurations/${agent.configuration.id}`;
    const configuration = await f.api("GET", configurationPath);
    await f.api("PATCH", configurationPath, {
      values: {
        ...configuration.values,
        gateway: {
          ...configuration.values.gateway,
          http: { endpoints: { chatCompletions: { enabled: false } } },
        },
      },
    });
    await f.deployAndWait(agent);
    assert.equal((await send(rotated, message("Do not execute this request."))).status, 503);
    await requestQaAgentStop(f, agent);
    assert.equal((await send(rotated, message("Do not execute this request."))).status, 503);
  };
  await runQaHttpChatWithCleanup({
    verify,
    record: () =>
      f.record(`http-chat-${agent.id}-outcomes`, {
        ...evidence,
        ...(recallFailure && { recallFailure }),
        ...(pendingSse === undefined
          ? {}
          : {
              sseFailure: {
                actor: pendingSse.actor,
                stage: sseFailureStages[pendingSse.reason],
                reason: pendingSse.reason,
                statusClass: pendingSse.statusClass,
              },
            }),
        preset: agent.preset,
        verificationMode: process.env.OCC_DEVELOPMENT_CODEX_VERIFICATION_MODE || "workspace-write",
        // These count HTTP completions, not internal provider calls or automatic retries.
        providerCallCount: "unobserved",
      }),
    cleanupHandles: issuedKeys,
    dispose: (id) => f.api("DELETE", `/api/auth/service-keys/${id}`),
  });
  assert.ok(peerId, "HTTP chat must verify isolation from a second Agent");
  return peerId;
}
