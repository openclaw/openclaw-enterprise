import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpsServer } from "node:https";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  AuditEventFactory,
  InMemoryAuditSink,
  createRuntimeAuditReplaySigner,
  permittedRuntimeToolText,
  redactAuditDetails,
  runtimeAuditReference,
  runtimeToolArgumentSummary,
  type AuditEventCreationInput,
  type AuditEventInput,
  type AuditEventKind,
} from "../../packages/audit/src/index.ts";
import { API_REQUEST_AUDIT_ACTIONS } from "../../packages/contracts/src/index.ts";
import {
  AuditAppendUnavailableError,
  ResourceConflictError,
  ScopeViolationError,
} from "../../packages/occ/src/index.ts";
import { startHttpChatAuditQueue } from "../../packages/occ/src/state/http-chat-audit-queue.ts";
import {
  configureServingAudit,
  mergeNoProxy,
} from "../../deploy/runtime/managed-runtime-audit/codex-worker.mjs";
import { subscribeDedicatedCalls } from "../../deploy/runtime/managed-runtime-audit/dedicated.mjs";
import { registerCodexGuardianSubscription } from "../../deploy/runtime/managed-runtime-audit/guardian.mjs";
import {
  createAuditDelivery,
  createAuditSink,
} from "../../deploy/runtime/managed-runtime-audit/sink.mjs";
import { createToolAudit } from "../../deploy/runtime/managed-runtime-audit/tools.mjs";
import { selfSigned } from "../helpers/certificates.ts";
import { withEnvironment } from "../helpers/environment.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.mjs";
import { waitUntil } from "../helpers/wait-for.ts";

// Production callers create an event with the factory, then append it to the sink.
async function record(sink: InMemoryAuditSink, input: AuditEventCreationInput) {
  const event = new AuditEventFactory().create(input);
  await sink.append(event);
  return event;
}

function resource(id = "agent-a"): AuditEventInput["resource"] {
  return {
    kind: "agent",
    id,
    namespaceId: "namespace-a",
  };
}

test("platform mutations create attributable, scoped, immutable audit evidence", async () => {
  const sink = new InMemoryAuditSink();
  const event = await record(sink, {
    installationId: "installation-a",
    namespaceId: "namespace-a",
    actorId: "principal-admin",
    actor: { principalId: "principal-admin", kind: "principal" },
    action: "agents.create",
    resource: resource(),
    details: { driverId: "native-iam", operationId: "operation-a" },
  });

  assert.equal(event.kind, "mutation");
  assert.equal(event.outcome, "success");
  assert.equal(event.installationId, "installation-a");
  assert.equal(event.namespaceId, "namespace-a");
  assert.equal(event.actorId, "principal-admin");
  assert.equal(event.actor?.kind, "principal");
  assert.equal(event.action, "agents.create");
  assert.deepEqual(event.resource, resource());
  assert.equal(typeof event.id, "string");
  assert.ok(event.id.length > 0);
  assert.equal(Number.isNaN(Date.parse(event.occurredAt)), false);
  assert.equal(sink.events.length, 1);
  assert.deepEqual(sink.events[0], event);
  assert.equal(Object.isFrozen(event), true);
  assert.equal(Object.isFrozen(event.resource), true);
});

test("audit records attribute service principal operations to their platform identities", async () => {
  const sink = new InMemoryAuditSink();
  const event = await record(sink, {
    installationId: "installation-a",
    namespaceId: "namespace-a",
    actorId: "service-principal-deployer",
    actor: { principalId: "service-principal-deployer", kind: "service_principal" },
    action: "agents.create",
    resource: resource(),
    details: { messageId: "operation-message-001" },
  });

  assert.equal(event.actorId, "service-principal-deployer");
  assert.equal(event.actor?.kind, "service_principal");
  assert.equal(event.details?.messageId, "operation-message-001");
});

test("authorization denials are attributable and never record credentials or message contents", async () => {
  const sink = new InMemoryAuditSink();
  const confidential = [
    "session-cookie-secret-value",
    "provider-secret-value",
    "nested-token-value",
    "api-key-value",
    "private-customer-message",
  ] as const;

  const event = await record(sink, {
    kind: "authorization_denial",
    installationId: "installation-a",
    namespaceId: "namespace-a",
    actorId: "principal-unbound",
    action: "agents.deploy",
    resource: resource(),
    details: {
      driverId: "native-iam",
      cookie: `better-auth.session_token=${confidential[0]}`,
      providerCredential: confidential[1],
      nested: {
        accessToken: confidential[2],
        attempts: [{ apiKey: confidential[3] }],
        messages: [{ content: confidential[4] }],
      },
    },
  });

  assert.equal(event.kind, "authorization_denial");
  assert.equal(event.outcome, "denied");
  assert.equal(event.actorId, "principal-unbound");
  assert.equal(event.action, "agents.deploy");
  assert.equal(event.details?.driverId, "native-iam");
  assert.equal(sink.events.length, 1);

  const serialized = JSON.stringify(event);
  for (const secret of confidential) {
    assert.ok(!serialized.includes(secret));
  }
  assert.equal(Object.isFrozen(event.details), true);
});

test("audit rejects infrastructure actor identities", async () => {
  const sink = new InMemoryAuditSink();
  const event: AuditEventInput = {
    installationId: "installation-a",
    namespaceId: "namespace-a",
    actorId: "principal-admin",
    action: "agents.create",
    resource: resource(),
  };

  await assert.rejects(
    record(sink, {
      ...event,
      // @ts-expect-error Exercise runtime rejection of an infrastructure actor.
      actor: { principalId: "principal-admin", kind: "workload_identity" },
    }),
    /actors must be human or service principals/,
  );
  assert.equal(sink.events.length, 0);
});

test("audit sanitization retains operational evidence while removing nested sensitive values", () => {
  const sanitized = redactAuditDetails({
    namespaceId: "namespace-a",
    driver: { id: "gateway-local", password: "nested-password-value" },
    attempts: [{ secret: "nested-secret-value", result: "denied" }],
    body: "private-request-body-value",
    validTurn: { messageLink: "linked" },
    invalidTurn: { messageLink: "private-user-message-value" },
  });

  const serialized = JSON.stringify(sanitized);
  assert.ok(serialized.includes("namespace-a"));
  assert.ok(serialized.includes("gateway-local"));
  assert.ok(serialized.includes("denied"));
  assert.deepEqual((sanitized as Record<string, unknown>).validTurn, { messageLink: "linked" });
  assert.deepEqual((sanitized as Record<string, unknown>).invalidTurn, {
    messageLink: "[REDACTED]",
  });
  assert.ok(!serialized.includes("nested-password-value"));
  assert.ok(!serialized.includes("nested-secret-value"));
  assert.ok(!serialized.includes("private-request-body-value"));
  assert.ok(!serialized.includes("private-user-message-value"));
});

test("audit evidence retains Installation identity and rejects another Namespace", async () => {
  const sink = new InMemoryAuditSink();
  const event = await record(sink, {
    installationId: "installation-a",
    namespaceId: "namespace-a",
    actorId: "principal-admin",
    action: "agents.create",
    resource: resource(),
  });
  assert.equal(event.installationId, "installation-a");
  assert.equal(Object.hasOwn(event.resource, "installationId"), false);

  await assert.rejects(
    record(sink, {
      installationId: "installation-a",
      namespaceId: "namespace-b",
      actorId: "principal-admin",
      action: "agents.create",
      resource: resource(),
    }),
    /Audit event and resource scopes must match exactly/,
  );
  assert.equal(sink.events.length, 1);
});

test("audit event kinds default to their own outcome", () => {
  const factory = new AuditEventFactory({ clock: () => "2026-09-30T12:00:00.000Z" });
  const base: AuditEventCreationInput = {
    installationId: "installation-a",
    namespaceId: "namespace-a",
    actorId: "principal-admin",
    action: "openclaw.agents.runtime_logs.view",
    resource: resource(),
  };
  const kinds: readonly AuditEventKind[] = [
    "bootstrap",
    "mutation",
    "access",
    "authorization_denial",
  ];
  assert.deepEqual(
    kinds.map((kind) => factory.create({ ...base, kind }).outcome),
    ["success", "success", "success", "denied"],
  );
  assert.equal(factory.create({ ...base, kind: "access", outcome: "failure" }).outcome, "failure");
});

test("audit redaction matches real GitHub token spellings", () => {
  const github = "ghp_aaaaaaaaaaaaaaaa";
  const oauth = "gho_bbbbbbbbbbbbbbbb";
  const sanitized = redactAuditDetails({ note: `used ${github} here` }) as { note: unknown };
  assert.equal(sanitized.note, "used [REDACTED] here");
  assert.equal(redactAuditDetails(oauth), "[REDACTED]");
  assert.equal(redactAuditDetails("ghp-aaaaaaaaaaaaaaaa"), "ghp-aaaaaaaaaaaaaaaa");
});

test("tool content withholds assignments but keeps a reason that names a variable", () => {
  const safe = "Denied because the command reads AWS_SECRET_ACCESS_KEY.";
  assert.equal(permittedRuntimeToolText(safe), safe);

  // Environment variable names are caller-controlled, including harmless-looking aliases.
  for (const reason of [
    "Denied: export AWS_SECRET_ACCESS_KEY=fixture-value",
    "Uses customVariable = 'fixture-value'",
    "Set _service2+=fixture-value",
    'Request includes {"AWS_SECRET_ACCESS_KEY":"fixture-value"}',
  ]) {
    assert.ok(permittedRuntimeToolText(reason) === undefined);
  }
});

test("tool content withholds structured data and credential labels but keeps ordinary reasons", () => {
  for (const value of [
    "Denied: reading /workspace/notes.txt would expose private data.",
    "The command uses the clientSecret and accessToken variable names.",
    "/workspace/reports/check-in.txt",
    "The process can read files in /workspace.",
  ]) {
    assert.equal(permittedRuntimeToolText(value), value);
  }

  // Different tools can serialize the same credential as a JSON object,
  // escaped text, a header, or an unquoted field in the review reason.
  for (const value of [
    'Denied: {"clientSecret":"fixture-value"}',
    'Denied: {"accessToken":"fixture-value"}',
    'Denied: {"client_secret":"fixture-value"}',
    'Denied: {"auth":{"refreshToken":"fixture-value"}}',
    'Denied: {"client\\u0053ecret":"fixture-value"}',
    'Denied: {"opaqueFieldName":"fixture-value"}',
    JSON.stringify(JSON.stringify({ clientSecret: "fixture-value" })),
    JSON.stringify(JSON.stringify({ customField: "fixture-value" })),
    'Request: "accessToken": "fixture-value"',
    "Denied: ClIeNtSeCrEt: fixture-value",
    "Denied: ClIeNt SeCrEt: fixture-value",
    "Denied: namedField: fixture-value",
    "Denied: custom_field: fixture-value",
    "Denied: auth: fixture-value",
    "Denied: ACCESS_TOKEN＝fixture-value",
    "Rejected: client.secret: fixture-value",
    "Denied: access_token: fixture-value",
    "Denied: X-Access-Token: fixture-value",
    "Denied: client secret: fixture-value",
    "Denied: accessTokenValue: fixture-value",
    "Denied: accessToken%3Afixture-value",
    "Denied: clieＮtＳecret： fixture-value",
    "Rejected: client\\u0053ecret: fixture-value",
    "Denied: accEss\\u0054oken: fixture-value",
    'Rejected: ["opaqueFieldName", "fixture-value"]',
  ]) {
    assert.ok(permittedRuntimeToolText(value) === undefined);
  }
});

test("tool content withholds all labeled values, including in a denial explanation", () => {
  for (const value of [
    "Bearer example-credential",
    "passphrase: fixture-value",
    "pass phrase = fixture-value",
    "pwd: fixture-value",
    "pin: fixture-value",
    "Denied: pwd: fixture-value",
    "Denied: pIn: fixture-value",
    "Denied: Denied: fixture-value",
    "Denied: customer defined label = fixture-value",
    "Denied: unknown label: fixture-value",
    "either label: fixture-value",
    "Denied: 認証情報： fixture-value",
    "Denied: “PaSsPhRaSe” : fixture-value",
    "Denied: “PaSsPhRaSe” ： fixture-value",
    "Denied: ｐｗｄ＝fixture-value",
    "ＰＷＤ： fixture-value",
    "Denied: ＰＩＮ： fixture-value",
    "Denied: pin∶ fixture-value",
    "Denied: pin꞉ fixture-value",
    "Denied: 'unrecognized' = fixture-value",
    "Denied: Ｂｅａｒｅｒ fixture-value",
    "Denied: ｓｋ－abcdefghij",
    "Denied: －－－－－ＢＥＧＩＮ ＰＲＩＶＡＴＥ ＫＥＹ－－－－－",
    "Ｄｅｎｉｅｄ： fixture-value",
    "label: fixture-value",
  ]) {
    assert.ok(permittedRuntimeToolText(value) === undefined);
  }
  for (const value of [
    "Denied: reading the file requires approval.",
    "The user requested an operation that requires a pin or passphrase.",
    "Run pwd in the workspace.",
    "A workspace named Ｆｉｌｅｓ was requested.",
  ]) {
    assert.equal(permittedRuntimeToolText(value), value);
  }
});

test("tool content withholds secrets that have no known prefix", () => {
  // A reviewer often quotes the value it refuses to send. Neither value below has a token
  // prefix, a label delimiter, or a flag, so only the credential word or the opaque run shows it.
  const opaque = ["wJalrXUtnFEMI", "K7MDENG", "bPxRfiCYEXAMPLEKEY"].join("/");
  for (const value of [
    `Denied: the command sends the AWS secret key ${opaque} to example.net`,
    "Denied: posts the database password Xy7kq2PzLm9 to an external host",
    "Denied: the command prints the API key to the log",
    `Denied: the command uploads ${opaque.replaceAll("/", "")}`,
  ]) {
    assert.equal(permittedRuntimeToolText(value), undefined, value);
  }
  assert.equal(
    runtimeToolArgumentSummary("exec", { command: `cat ${opaque.replaceAll("/", "")}` }),
    undefined,
  );
  assert.equal(
    runtimeToolArgumentSummary("read", { path: `/workspace/${opaque.replaceAll("/", "")}` }),
    undefined,
  );

  // Ordinary reasons, variable names, and plain paths stay readable.
  for (const value of [
    "Denied because the command reads AWS_SECRET_ACCESS_KEY.",
    "The command uses the clientSecret and accessToken variable names.",
    "/workspace/reports/check-in-2026.txt",
    "/workspace/MyProject1/src/MainActivity2.java",
    "Denied: the command deletes 3 files in the workspace.",
  ]) {
    assert.equal(permittedRuntimeToolText(value), value);
  }
  assert.deepEqual(runtimeToolArgumentSummary("exec", { command: "cat notes/todo-2026.txt" }), {
    command: "cat notes/todo-2026.txt",
  });
  // A path or a command is withheld for a credential word inside a name too.
  for (const path of ["/workspace/api_token.txt", "/workspace/dbPassword.txt", "ACCESS_KEY.pem"]) {
    assert.equal(runtimeToolArgumentSummary("read", { path }), undefined, path);
    assert.equal(runtimeToolArgumentSummary("exec", { command: `cat ${path}` }), undefined, path);
  }
  assert.deepEqual(
    runtimeToolArgumentSummary("exec", { command: "ls", cwd: "/workspace/my_secrets" }),
    { command: "ls" },
  );
});

test("tool content withholds credential flags, token formats, and Unicode dash lookalikes", () => {
  for (const safe of [
    "The command only requests --help for the read-only tool.",
    "The command only requests --version.",
    "Allowed — workspace check-in only.",
  ]) {
    assert.equal(permittedRuntimeToolText(safe), safe);
  }
  const jwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiJ0ZXN0In0", "signature123456"].join(".");
  const awsAccessKey = ["AKIA", "0123456789ABCDEF"].join("");
  const awsSessionKey = ["ASIA", "FEDCBA9876543210"].join("");
  const googleApiKey = ["AIza", "SyFixtureExampleKey12345"].join("");
  const gitlabPat = ["glpat-", "fixtureToken1234"].join("");
  for (const token of [
    jwt,
    `Basic ${Buffer.from("user:secret").toString("base64").replace(/=+$/u, "")}`,
    `Basic ${Buffer.from("user:secret").toString("base64")}`,
    `Ｂａｓｉｃ ${Buffer.from("user:secret").toString("base64").replace(/=+$/u, "")}`,
    awsAccessKey,
    awsSessionKey,
    googleApiKey,
    gitlabPat,
  ]) {
    assert.equal(
      permittedRuntimeToolText(`Denied because command leaked ${token}`),
      undefined,
      token,
    );
  }
  for (const redacted of [jwt, awsAccessKey, awsSessionKey, googleApiKey, gitlabPat]) {
    assert.equal(redactAuditDetails(redacted), "[REDACTED]", redacted);
  }
  for (const flag of [
    "--password fixture-value",
    "---password fixture-value",
    "---help",
    "－－ｐａｓｓｗｏｒｄ fixture-value",
    "\u2010password fixture-value",
    "\u2013token fixture-value",
    "\u2014\u2014secret fixture-value",
    "\u2212pfixture-value",
    "--token fixture-value",
    "--client-secret 'fixture-value'",
    "-password fixture-value",
    "-pfixture-value",
    "-uusername:fixture-value",
    "-H 'X-Api-Key: fixture-value'",
    "--custom-auth fixture-value",
    '["--access-token", "fixture-value"]',
  ]) {
    assert.ok(permittedRuntimeToolText(`Denied: command uses ${flag}`) === undefined, flag);
  }
});

test("Codex shell commands link their arguments only for a simple file command", () => {
  const emitted: Record<string, unknown>[] = [];
  const tools = createToolAudit({
    source: "codex",
    emit(event: Record<string, unknown>) {
      emitted.push(event);
    },
    pendingReviewIds: () => [],
    updateReview: () => {},
  });
  // The Codex transcript mirror writes this shape for a native command item.
  const sessionId = randomUUID();
  const runId = randomUUID();
  const call = (id: string, name: string, args: Record<string, unknown>) => {
    const messageId = randomUUID();
    tools.observeTranscript({
      target: { sessionId },
      sessionId,
      runId,
      messageId,
      message: {
        role: "assistant",
        __openclaw: { runId },
        content: [{ type: "toolCall", id, name, arguments: args }],
      },
    });
    return messageId;
  };
  const command = "/usr/bin/bash -c 'cat AuditDir/ReadMe-Notes.txt'";
  const messageId = call("exec-1", "bash", { command, cwd: "/sandbox/work" });
  assert.deepEqual(runtimeToolArgumentSummary("exec", { command, cwd: "/sandbox/work" }), {
    command,
    cwd: "/sandbox/work",
  });
  // A script, a second command, nested quotes, another interpreter, or a
  // credential word in the quoted text stays closed.
  for (const unsupported of [
    "/usr/bin/bash -c 'curl https://example.invalid'",
    "/usr/bin/bash -c 'cat a; rm b'",
    "/usr/bin/bash -c 'cat a' && rm b",
    "/usr/bin/bash -c 'cat a'\\''b'",
    "/usr/bin/bash -c 'cat token-file'",
    "/usr/bin/bash -c 'cat AuditDir/api_token.txt'",
    "/usr/bin/bash -c 'cat AuditDir/apiToken.json'",
    "/usr/bin/bash -c 'cat .aws/credentials'",
    "/usr/bin/python3 -c 'cat a'",
    "/usr/bin/bash -x -c 'cat a'",
  ]) {
    assert.equal(
      runtimeToolArgumentSummary("exec", { command: unsupported }),
      undefined,
      unsupported,
    );
    call(`exec-${randomUUID()}`, "bash", { command: unsupported });
  }
  // A Code Mode script names no call it makes, so it gets no link.
  call("call_outer", "exec", { title: "Read notes", code: "await tools.read({ path: 'a' })" });
  assert.deepEqual(emitted, [
    {
      action: "openclaw.runtime.tool_content.linked",
      sessionId,
      turnId: runId,
      toolCallId: "exec-1",
      toolName: "exec",
      observedBy: "runtime",
      transcriptMessageId: messageId,
      contentKind: "arguments",
    },
  ]);
});

test("standalone runtime audit modules stay self-contained and hash empty references", async () => {
  // deploy/runtime/Dockerfile copies these files directly into the Gateway plugin directory,
  // so any non-node external package import would fail only in the packaged runtime image.
  for (const relativePath of [
    "../../packages/audit/src/runtime-reference.ts",
    "../../packages/audit/src/runtime-replay.ts",
    "../../packages/audit/src/runtime-tool-content.ts",
  ]) {
    const source = await readFile(new URL(relativePath, import.meta.url), "utf8");
    const specifiers = [
      ...source.matchAll(/\b(?:import|export)\s+[^'"]*?\bfrom\s+["']([^"']+)["']/gu),
    ].map((match) => match[1]!);
    assert.ok(specifiers.length > 0, relativePath);
    for (const specifier of specifiers) {
      assert.ok(
        specifier.startsWith("node:") || specifier.startsWith("./") || specifier.startsWith("../"),
        `${relativePath} must only import node:* or relative modules (found ${specifier})`,
      );
    }
  }
  assert.match(runtimeAuditReference(""), /^sha256:[0-9a-f]{64}$/);
  assert.equal(runtimeAuditReference("session-123"), "session-123");
});

test("codex serving audit merges NO_PROXY and no_proxy for loopback trace export", async () => {
  assert.equal(
    mergeNoProxy("10.0.0.1, .cluster.local ", "internal.svc, 10.0.0.1", "", undefined),
    "10.0.0.1,.cluster.local,internal.svc,127.0.0.1",
  );
  const servingEnvironment: Record<string, string> = {
    OTEL_EXPORTER_OTLP_ENDPOINT: "https://untrusted.example.invalid",
    NO_PROXY: "10.0.0.1, .cluster.local",
    no_proxy: "internal.svc, 10.0.0.1",
  };
  const nativeArguments = ["--existing", "serve"];
  await withEnvironment(
    {
      APP_SERVER_TOKEN: randomBytes(32).toString("base64url"),
      OPENCLAW_AGENT_REVISION_ID: "rev_test_codex_worker",
      OPENCLAW_HARNESS_MODEL: "codex/gpt-4.1",
      NO_PROXY: "env-upper.local",
      no_proxy: "env-lower.local, internal.svc",
    },
    async () => {
      await configureServingAudit(servingEnvironment, nativeArguments);
    },
  );
  const expectedNoProxy =
    "10.0.0.1,.cluster.local,internal.svc,env-upper.local,env-lower.local,127.0.0.1";
  assert.equal(servingEnvironment.NO_PROXY, expectedNoProxy);
  assert.equal(servingEnvironment.no_proxy, expectedNoProxy);
  assert.equal(servingEnvironment.OTEL_EXPORTER_OTLP_ENDPOINT, undefined);
  assert.match(
    servingEnvironment.OTEL_EXPORTER_OTLP_TRACES_HEADERS ?? "",
    /^authorization=Bearer /,
  );
});

test("dedicated runtime model attempt subscriber accepts HTTP status codes 100..599", async () => {
  const events: Record<string, unknown>[] = [];
  const close = subscribeDedicatedCalls((event: Record<string, unknown>) => events.push(event));
  try {
    channel("openclaw.worker.model").publish({
      sessionId: randomUUID(),
      runId: randomUUID(),
      modelCallId: randomUUID(),
      provider: "openai",
      model: "gpt-4.1",
      stage: "attempt",
      attempt: 1,
      httpStatus: 100,
      occurredAtMs: Date.now(),
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
  } finally {
    close();
  }
  assert.equal(events.length, 1);
  assert.equal(events[0]?.action, "openclaw.runtime.model_attempt.observed");
  assert.equal(events[0]?.httpStatus, 100);
});

test("runtime audit sink holds invalid queue rows without blocking subsequent valid observations", async (t) => {
  const root = await temporaryDirectory(t, "runtime-audit-sink-");
  const certDir = join(root, "tls");
  const queueDirectory = join(root, "queue");
  await mkdir(certDir, { mode: 0o700 });
  await mkdir(queueDirectory, { mode: 0o700 });
  await chmod(queueDirectory, 0o700);
  const material = await selfSigned(certDir, { subjectAltName: "IP:127.0.0.1" });
  const received: { path: string | undefined; body: Record<string, unknown> }[] = [];
  let replayStatus = 204;
  const server = createHttpsServer(
    { key: material.key, cert: material.cert },
    (request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        received.push({
          path: request.url,
          body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>,
        });
        response
          .writeHead(request.url === "/internal/runtime-audit/replay" ? replayStatus : 204)
          .end();
      });
    },
  );
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  t.after(
    () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  );
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const endpointUrl = `https://127.0.0.1:${address.port}/internal/runtime-audit`;
  const revisionId = "rev_current";
  const source = "openclaw";
  const token = randomBytes(32).toString("base64url");
  const destinationFile = join(root, "destination.json");
  const caFile = join(root, "ca.pem");
  const tokenFile = join(root, "token");
  await writeFile(destinationFile, JSON.stringify({ url: endpointUrl, source, revisionId }));
  await writeFile(caFile, material.cert);
  await writeFile(tokenFile, `${token}\n`);
  const paths = { destinationFile, caFile, tokenFile, queueDirectory };

  // Initialize the SQLite schema through the real sink, then inject two invalid rows ahead of a valid one.
  const initializer = createAuditSink(paths);
  assert.ok(initializer);
  initializer.close();
  const scope = createHash("sha256")
    .update(JSON.stringify([source, endpointUrl, revisionId]))
    .digest("hex");
  const signReplay = createRuntimeAuditReplaySigner(token);
  const corruptBody = JSON.stringify({
    action: "openclaw.runtime.session.started",
    sessionId: "corrupt-session",
    eventId: randomUUID(),
    occurredAt: new Date().toISOString(),
  });
  const signed = signReplay({ revisionId, source, endpoint: endpointUrl, body: corruptBody });
  const db = new DatabaseSync(join(queueDirectory, "observations.sqlite"));
  try {
    const insert = db.prepare(
      "INSERT INTO observations(scope, revision_id, source, endpoint, body, verifier, signature) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    // Same scope with mismatched revisionId fails local scope validation.
    insert.run(
      scope,
      "rev_mismatched",
      source,
      endpointUrl,
      corruptBody,
      signed.verifier,
      signed.signature,
    );
    // Different scope with an oversized revisionId pushes the replay envelope past the 16 KiB cap.
    insert.run(
      "other-scope",
      "r".repeat(16_500),
      source,
      endpointUrl,
      corruptBody,
      signed.verifier,
      signed.signature,
    );
  } finally {
    db.close();
  }

  const sink = createAuditSink(paths);
  assert.ok(sink);
  t.after(() => sink.close());
  const validEventId = randomUUID();
  sink.emit({
    action: "openclaw.runtime.session.started",
    sessionId: "valid-session",
    eventId: validEventId,
  });
  const observer = new DatabaseSync(join(queueDirectory, "observations.sqlite"), {
    readOnly: true,
  });
  try {
    const stored = observer.prepare(
      "SELECT revision_id, held_status FROM observations ORDER BY rowid",
    );
    // The sink deletes a delivered row after the receiver has answered.
    await waitUntil(
      "valid observation to drain past invalid queued rows",
      () =>
        received.some(
          (entry) =>
            entry.path === "/internal/runtime-audit" && entry.body.eventId === validEventId,
        ) && stored.all().length === 2,
    );
    const rows = stored.all() as { revision_id: string; held_status: number | null }[];
    assert.deepEqual(
      rows.map((row) => row.held_status),
      [400, 400],
    );
  } finally {
    observer.close();
  }
  sink.close();

  // Same-revision credential rotation: rows signed by an older verifier must route through
  // /internal/runtime-audit/replay, and deferring that old verifier must not block live events.
  const rotatedToken = randomBytes(32).toString("base64url");
  const priorEventId = randomUUID();
  const priorBody = JSON.stringify({
    action: "openclaw.runtime.session.started",
    sessionId: "prior-credential-session",
    eventId: priorEventId,
    occurredAt: new Date().toISOString(),
  });
  const priorSigned = signReplay({ revisionId, source, endpoint: endpointUrl, body: priorBody });
  const rotationDb = new DatabaseSync(join(queueDirectory, "observations.sqlite"));
  try {
    rotationDb
      .prepare(
        "INSERT INTO observations(scope, revision_id, source, endpoint, body, verifier, signature) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        scope,
        revisionId,
        source,
        endpointUrl,
        priorBody,
        priorSigned.verifier,
        priorSigned.signature,
      );
  } finally {
    rotationDb.close();
  }
  await writeFile(tokenFile, `${rotatedToken}\n`);
  replayStatus = 503;
  const rotatedSink = createAuditSink(paths);
  assert.ok(rotatedSink);
  t.after(() => rotatedSink.close());
  const liveEventId = randomUUID();
  rotatedSink.emit({
    action: "openclaw.runtime.session.started",
    sessionId: "rotated-live-session",
    eventId: liveEventId,
  });
  await waitUntil(
    "live observation to deliver directly while older same-revision verifier is deferred",
    () =>
      received.some(
        (entry) =>
          entry.path === "/internal/runtime-audit/replay" &&
          entry.body.verifier === priorSigned.verifier &&
          entry.body.revisionId === revisionId,
      ) &&
      received.some(
        (entry) => entry.path === "/internal/runtime-audit" && entry.body.eventId === liveEventId,
      ),
  );
  assert.equal(
    received.some(
      (entry) => entry.path === "/internal/runtime-audit" && entry.body.eventId === priorEventId,
    ),
    false,
  );
});

test("HTTP chat audit queue scopes capacity, initializes retry_at to 0, holds permanent errors, and closes idempotently", async (t) => {
  const queueDir = await temporaryDirectory(t, "http-chat-audit-queue-");
  await chmod(queueDir, 0o700);
  const installation = {
    id: `ins_${randomUUID()}`,
    name: "Queue hardening",
    createdAt: "2026-12-01T00:00:00.000Z",
  };
  const factory = new AuditEventFactory({ clock: () => "2026-12-01T00:01:00.000Z" });
  const chatEvent = (actorId: string) =>
    factory.create({
      installationId: installation.id,
      kind: "api_request",
      source: "occ",
      actorId,
      action: API_REQUEST_AUDIT_ACTIONS.received,
      resource: { kind: "installation", id: installation.id },
      outcome: "success",
      details: { operationId: "chatWithAgent", method: "POST" },
    });

  // Pre-seed 4096 rows from a prior installation on the same kept PVC; they must not starve the new one.
  const seed = startHttpChatAuditQueue(
    { ...installation, createdAt: "2026-11-01T00:00:00.000Z" },
    "development",
    async () => {
      throw new Error("seed does not deliver");
    },
    queueDir,
  );
  const seedEvent = chatEvent("prn_old");
  assert.equal(await seed.enqueue(seedEvent), true);
  await seed.close();
  const db = new DatabaseSync(join(queueDir, "events.sqlite"));
  try {
    db.exec("BEGIN");
    const insert = db.prepare(
      "INSERT INTO events (id, installation_id, installation_created_at, payload, retry_at) VALUES (?, ?, ?, ?, ?)",
    );
    const placeholder = JSON.stringify(seedEvent);
    for (let i = 0; i < 4095; i += 1) {
      insert.run(`aud_old_${i}`, installation.id, "2026-11-01T00:00:00.000Z", placeholder, 0);
    }
    db.exec("COMMIT");
  } finally {
    db.close();
  }

  const conflictEvent = chatEvent("prn_conflict");
  const scopeEvent = chatEvent("prn_scope");
  const okEvent = chatEvent("prn_ok");
  const delivered: string[] = [];
  const gate = Promise.withResolvers<void>();
  const queue = startHttpChatAuditQueue(
    installation,
    "development",
    async (event) => {
      await gate.promise;
      if (event.id === conflictEvent.id) {
        throw new ResourceConflictError("already exists with different evidence");
      }
      if (event.id === scopeEvent.id) {
        throw new ScopeViolationError("invalid scope");
      }
      delivered.push(event.id);
    },
    queueDir,
  );
  t.after(() => queue.close());

  assert.equal(await queue.enqueue(conflictEvent), true);
  assert.equal(await queue.enqueue(scopeEvent), true);
  assert.equal(await queue.enqueue(okEvent), true);

  // Confirm newly enqueued rows start with retry_at = 0 before commit completes.
  const beforeCommit = new DatabaseSync(join(queueDir, "events.sqlite"), { readOnly: true });
  try {
    const rows = (
      beforeCommit
        .prepare(
          "SELECT id, retry_at FROM events WHERE installation_id=? AND installation_created_at=? ORDER BY rowid",
        )
        .all(installation.id, installation.createdAt) as { id: string; retry_at: number }[]
    ).map((row) => ({ id: row.id, retry_at: row.retry_at }));
    assert.deepEqual(rows, [
      { id: conflictEvent.id, retry_at: 0 },
      { id: scopeEvent.id, retry_at: 0 },
      { id: okEvent.id, retry_at: 0 },
    ]);
  } finally {
    beforeCommit.close();
  }

  gate.resolve();
  const afterCommit = new DatabaseSync(join(queueDir, "events.sqlite"), { readOnly: true });
  try {
    const rows = () =>
      (
        afterCommit
          .prepare(
            "SELECT id, retry_at FROM events WHERE installation_id=? AND installation_created_at=? ORDER BY rowid",
          )
          .all(installation.id, installation.createdAt) as { id: string; retry_at: number }[]
      ).map((row) => ({ id: row.id, retry_at: row.retry_at }));
    // The queue's worker thread deletes a delivered row after the delivery callback returns.
    await waitUntil(
      "valid chat audit event to drain past permanently rejected rows",
      () => delivered.includes(okEvent.id) && rows().length === 2,
    );
    assert.deepEqual(rows(), [
      { id: conflictEvent.id, retry_at: Number.MAX_SAFE_INTEGER },
      { id: scopeEvent.id, retry_at: Number.MAX_SAFE_INTEGER },
    ]);
  } finally {
    afterCommit.close();
  }
  await Promise.all([queue.close(), queue.close()]);
  await queue.close();
});

test("tool audit tracks 8 distinct human approvals without dropping resolutions and guardian guards invalid inputs", () => {
  const emitted: Record<string, unknown>[] = [];
  const sink = {
    source: "openclaw",
    emit(event: Record<string, unknown>) {
      emitted.push(event);
    },
    pendingReviewIds: () => [],
    updateReview: () => {},
  };
  const tools = createToolAudit(sink);
  const recordApproval = (input: Record<string, unknown>) =>
    (tools.recordApproval as unknown as (arg: Record<string, unknown>) => void)(input);
  const scope = { sessionId: "ses_1", runId: "run_1", toolCallId: "call_1" };
  tools.observeAgentEvent({
    ...scope,
    stream: "tool",
    ts: Date.now(),
    data: { phase: "start", name: "exec", toolCallId: scope.toolCallId },
  });
  // Request 8 distinct human approvals, then resolve all 8: none of the resolutions may be dropped.
  for (let i = 0; i < 8; i += 1) {
    recordApproval({
      ...scope,
      approvalId: `apr_${i}`,
      reviewerType: "human",
      occurredAt: new Date().toISOString(),
    });
  }
  // A 9th distinct approval is capped, while resolutions for all 8 tracked approvals still emit.
  recordApproval({
    ...scope,
    approvalId: "apr_overflow",
    reviewerType: "human",
    occurredAt: new Date().toISOString(),
  });
  for (let i = 0; i < 8; i += 1) {
    recordApproval({
      ...scope,
      approvalId: `apr_${i}`,
      reviewerType: "human",
      decision: "allow-once",
      reviewerId: "usr_reviewer",
      occurredAt: new Date().toISOString(),
    });
  }
  const requested = emitted.filter((e) => e.action === "openclaw.runtime.approval.requested");
  const resolved = emitted.filter((e) => e.action === "openclaw.runtime.approval.resolved");
  assert.equal(requested.length, 8);
  assert.equal(resolved.length, 8);
  assert.deepEqual(
    resolved.map((e) => e.approvalId),
    Array.from({ length: 8 }, (_, i) => `apr_${i}`),
  );

  // Guardian subscription must ignore missing data and normalize invalid timestamps safely.
  const recordedGuardian: Record<string, unknown>[] = [];
  let handleGuardian!: (event: Record<string, unknown>) => void;
  registerCodexGuardianSubscription(
    {
      agent: {
        events: {
          registerAgentEventSubscription(sub: { handle: typeof handleGuardian }) {
            handleGuardian = sub.handle;
          },
        },
      },
    },
    () => ({
      recordApproval(approval: Record<string, unknown>) {
        recordedGuardian.push(approval);
      },
    }),
  );
  assert.doesNotThrow(() => handleGuardian({ sessionId: "s", runId: "r", ts: Number.NaN }));
  assert.doesNotThrow(() =>
    handleGuardian({
      sessionId: "s",
      runId: "r",
      ts: Number.NaN,
      data: {
        phase: "completed",
        method: "item/autoApprovalReview/completed",
        status: "denied",
        actionType: "command",
        reviewId: "rev_guardian",
        targetItemId: "call_guardian",
      },
    }),
  );
  assert.equal(recordedGuardian.length, 1);
  assert.match(
    String(recordedGuardian[0]?.occurredAt),
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
  );
});

test("review_outbox rotates across more than 16 blocked scopes without starving the live revision", async (t) => {
  const root = await temporaryDirectory(t, "review-outbox-fairness-");
  const certDir = join(root, "tls");
  const queueDirectory = join(root, "queue");
  await mkdir(certDir, { mode: 0o700 });
  await mkdir(queueDirectory, { mode: 0o700 });
  await chmod(queueDirectory, 0o700);
  const material = await selfSigned(certDir, { subjectAltName: "IP:127.0.0.1" });
  const received: Record<string, unknown>[] = [];
  const server = createHttpsServer(
    { key: material.key, cert: material.cert },
    (request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        received.push(
          JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>,
        );
        response.writeHead(204).end();
      });
    },
  );
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const endpointUrl = `https://127.0.0.1:${address.port}/internal/runtime-audit`;
  const liveRevision = "rev_live_fairness";
  const token = randomBytes(32).toString("base64url");
  const sink = createAuditDelivery(
    { url: endpointUrl, source: "codex", revisionId: liveRevision },
    material.cert,
    token,
    queueDirectory,
  );
  t.after(() => sink.close());
  const tools = createToolAudit(sink);
  const recordApproval = (input: Record<string, unknown>) =>
    (tools.recordApproval as unknown as (arg: Record<string, unknown>) => void)(input);

  // Trigger review-links.sqlite creation, then pre-seed 20 blocked scopes ahead of liveRevision.
  const warmupCall = randomUUID();
  const warmupApproval = randomUUID();
  tools.observeAgentEvent({
    sessionId: "ses_fair",
    runId: "run_fair",
    stream: "tool",
    ts: Date.now(),
    data: { phase: "start", name: "bash", toolCallId: warmupCall },
  });
  recordApproval({
    sessionId: "ses_fair",
    runId: "run_fair",
    toolCallId: warmupCall,
    approvalId: warmupApproval,
    reviewerType: "auto",
    decision: "deny",
    reviewTrigger: "unavailable",
    occurredAt: new Date().toISOString(),
  });
  await waitUntil("warmup verdict to deliver", () =>
    received.some((entry) => entry.approvalId === warmupApproval),
  );

  const obsDb = new DatabaseSync(join(queueDirectory, "observations.sqlite"));
  const linksDb = new DatabaseSync(join(queueDirectory, "review-links.sqlite"));
  try {
    // Reject inserts for the 20 synthetic blocked scopes so they always fail enqueue.
    obsDb.exec(`CREATE TRIGGER block_old_scopes BEFORE INSERT ON observations
      WHEN NEW.scope LIKE '0000_blocked_%' BEGIN SELECT RAISE(IGNORE); END`);
    const insertOutbox = linksDb.prepare(`
      INSERT INTO review_outbox
        (scope, revision_id, review_hash, source, endpoint, body, verifier, signature)
      VALUES (?, ?, ?, 'codex', ?, ?, ?, ?)
    `);
    const dummyVerifier = "A".repeat(43);
    const dummySignature = "B".repeat(86);
    for (let i = 0; i < 20; i += 1) {
      const blockedScope = `0000_blocked_${String(i).padStart(2, "0")}`;
      const body = JSON.stringify({
        action: "openclaw.runtime.approval.resolved",
        eventId: randomUUID(),
        occurredAt: new Date().toISOString(),
      });
      insertOutbox.run(
        blockedScope,
        `rev_old_${i}`,
        createHash("sha256").update(`blocked-${i}`).digest(),
        endpointUrl,
        body,
        dummyVerifier,
        dummySignature,
      );
    }
  } finally {
    linksDb.close();
    obsDb.close();
  }

  // A new live review must still reach the HTTPS endpoint despite 20 blocked older scopes.
  const liveCall = randomUUID();
  const liveApproval = randomUUID();
  tools.observeAgentEvent({
    sessionId: "ses_fair",
    runId: "run_fair",
    stream: "tool",
    ts: Date.now(),
    data: { phase: "start", name: "bash", toolCallId: liveCall },
  });
  recordApproval({
    sessionId: "ses_fair",
    runId: "run_fair",
    toolCallId: liveCall,
    approvalId: liveApproval,
    reviewerType: "auto",
    decision: "deny",
    reviewTrigger: "unavailable",
    occurredAt: new Date().toISOString(),
  });
  await waitUntil("live review verdict to drain past 20 blocked review_outbox scopes", () =>
    received.some((entry) => entry.approvalId === liveApproval),
  );
});

test("HTTP chat audit queue keeps SQLite off the caller's thread and commits before it answers", async (t) => {
  const parent = await temporaryDirectory(t, "http-chat-audit-worker-");
  await chmod(parent, 0o700);
  const queueDir = join(parent, "pending");
  const installation = {
    id: `ins_${randomUUID()}`,
    name: "Queue worker",
    createdAt: "2026-12-02T00:00:00.000Z",
  };
  const factory = new AuditEventFactory({ clock: () => "2026-12-02T00:01:00.000Z" });
  const chatEvent = (actorId: string) =>
    factory.create({
      installationId: installation.id,
      kind: "api_request",
      source: "occ",
      actorId,
      action: API_REQUEST_AUDIT_ACTIONS.received,
      resource: { kind: "installation", id: installation.id },
      outcome: "success",
      details: { operationId: "chatWithAgent", method: "POST" },
    });
  const delivered = new Set<string>();
  const queue = startHttpChatAuditQueue(
    installation,
    "development",
    async (event) => {
      delivered.add(event.id);
    },
    queueDir,
  );
  t.after(() => queue.close());

  // A failed open is not sticky: once the directory is usable, the next write succeeds.
  await writeFile(queueDir, "");
  await assert.rejects(queue.enqueue(chatEvent("prn_open")), AuditAppendUnavailableError);
  await rm(queueDir);
  const first = chatEvent("prn_first");
  assert.equal(await queue.enqueue(first), true);

  // Another process holds the queue's write lock. The caller's event loop keeps
  // turning while the write waits, and the write fails closed after the busy timeout.
  const lock = new DatabaseSync(join(queueDir, "events.sqlite"));
  lock.exec("BEGIN IMMEDIATE");
  let settled = false;
  const blocked = queue.enqueue(chatEvent("prn_blocked"));
  blocked.then(
    () => (settled = true),
    () => (settled = true),
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  await assert.rejects(blocked, AuditAppendUnavailableError);
  lock.exec("ROLLBACK");
  lock.close();

  // Writes that arrive together share one transaction and each resolves after it commits.
  const together = Array.from({ length: 8 }, (_, i) => chatEvent(`prn_group_${i}`));
  assert.deepEqual(
    await Promise.all(together.map((event) => queue.enqueue(event))),
    together.map(() => true),
  );
  // The queue's worker thread deletes a delivered row after the delivery callback returns.
  const drained = new DatabaseSync(join(queueDir, "events.sqlite"), { readOnly: true });
  try {
    const stored = drained.prepare("SELECT count(*) AS n FROM events");
    await waitUntil(
      "grouped chat audit events to drain",
      () =>
        [first, ...together].every((event) => delivered.has(event.id)) &&
        (stored.get() as { n: number }).n === 0,
    );
  } finally {
    drained.close();
  }

  // Close lets a write already sent finish before the database closes.
  const last = chatEvent("prn_last");
  const pending = queue.enqueue(last);
  await queue.close();
  assert.equal(await pending, true);
  await assert.rejects(queue.enqueue(chatEvent("prn_closed")), AuditAppendUnavailableError);
  const saved = new DatabaseSync(join(queueDir, "events.sqlite"), { readOnly: true });
  try {
    assert.deepEqual(
      saved
        .prepare("SELECT id FROM events")
        .all()
        .map(({ id }) => id),
      [last.id],
    );
  } finally {
    saved.close();
  }
});
