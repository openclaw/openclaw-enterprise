import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { chmod, copyFile, mkdir, rename, writeFile } from "node:fs/promises";
import { createServer as createHttpsServer } from "node:https";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { readAgentAuditMessage } from "../../apps/controller/src/gateway/audit-message-client.ts";
import { auditMessageRoute } from "../../apps/controller/src/gateway/audit-message-route.ts";
import {
  createOpenShellAuditDecoder,
  OpenShellAuditBatchError,
} from "../../apps/controller/src/http/openshell-network-audit.ts";
import {
  AuditEventFactory,
  AuditWriteFailure,
  BackgroundAuditDelivery,
  InMemoryAuditSink,
  createRuntimeAuditReplaySigner,
  normalizeRuntimeToolName,
  permittedRuntimeToolText,
  redactAuditDetails,
  runtimeAuditReference,
  runtimeToolArgumentSummary,
  type AuditEventCreationInput,
  type AuditEventInput,
  type AuditEventKind,
} from "../../packages/audit/src/index.ts";
import {
  AGENT_AUDIT_MESSAGE_BYTES,
  type AgentRevision,
  type AuditEvent,
  type ComputeDriver,
} from "../../packages/contracts/src/index.ts";
import { DependencyUnavailableError, PostgresPlatformState } from "../../packages/occ/src/index.ts";
import managedMcpPolicyPlugin from "../../deploy/runtime/managed-mcp-policy/index.mjs";
import { subscribeDedicatedCalls } from "../../deploy/runtime/managed-runtime-audit/dedicated.mjs";
import { registerManagedMcpAudit } from "../../deploy/runtime/managed-runtime-audit/managed-mcp.ts";
import { createAuditSink } from "../../deploy/runtime/managed-runtime-audit/sink.mjs";
import { createToolContentLinks } from "../../deploy/runtime/managed-runtime-audit/tool-content.ts";
import {
  createToolAudit,
  registerCodexGuardianSubscription,
  type GuardianEvent,
} from "../../deploy/runtime/managed-runtime-audit/tools.ts";
import { startAuditTranscriptPeer } from "../helpers/audit-transcript-peer.ts";
import { selfSigned } from "../helpers/certificates.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.mjs";
import { waitFor, waitUntil, within } from "../helpers/wait-for.ts";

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
    actor: {
      principalId: "service-principal-deployer",
      kind: "service_principal",
    },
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
  assert.deepEqual((sanitized as Record<string, unknown>).validTurn, {
    messageLink: "linked",
  });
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
  const factory = new AuditEventFactory({
    clock: () => "2026-09-30T12:00:00.000Z",
  });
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
  const sanitized = redactAuditDetails({ note: `used ${github} here` }) as {
    note: unknown;
  };
  assert.equal(sanitized.note, "used [REDACTED] here");
  assert.equal(redactAuditDetails(oauth), "[REDACTED]");
  assert.equal(redactAuditDetails("ghp-aaaaaaaaaaaaaaaa"), "ghp-aaaaaaaaaaaaaaaa");
});

test("tool content filter enforces assignments, structured data, labels, opaque secrets, hex, flags, and token redaction", () => {
  const opaque = ["wJalrXUtnFEMI", "K7MDENG", "bPxRfiCYEXAMPLEKEY"].join("/");
  const compactOpaque = opaque.replaceAll("/", "");
  const jwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiJ0ZXN0In0", "signature123456"].join(".");
  const awsAccessKey = ["AKIA", "0123456789ABCDEF"].join("");
  const awsSessionKey = ["ASIA", "FEDCBA9876543210"].join("");
  const googleApiKey = ["AIza", "SyFixtureExampleKey12345"].join("");
  const gitlabPat = ["glpat-", "fixtureToken1234"].join("");
  const basic = Buffer.from("user:secret").toString("base64");
  const hex32 = "a1b2c3d4".repeat(4);
  const hex64 = "deadbeef01234567".repeat(4);

  const allowed = [
    "Denied because the command reads AWS_SECRET_ACCESS_KEY.",
    "Denied: reading /workspace/notes.txt would expose private data.",
    "The command uses the clientSecret and accessToken variable names.",
    "/workspace/reports/check-in-2026.txt",
    "/workspace/MyProject1/src/MainActivity2.java",
    "./MyProject1/src/MainActivityExampleLongName.java",
    "../MyProject1/src/MainActivityExampleLongName.java",
    "a1B2/c3D4/e5F6/g7H8i9J0/k1L2m3N4o5P6",
    "The user requested an operation that requires a pin or passphrase.",
    "Run pwd in the workspace.",
    "A workspace named Ｆｉｌｅｓ was requested.",
    "The command only requests --help for the read-only tool.",
    "The command only requests --version.",
    "Allowed — workspace check-in only.",
    `Denied: count ${"1".repeat(32)} exceeded limit`,
    `Denied: marker ${"a".repeat(32)} rejected`,
    `Denied: short ${hex32.slice(0, 31)} rejected`,
    `Denied: long ${hex64}0 rejected`,
  ];
  for (const value of allowed) {
    assert.equal(permittedRuntimeToolText(value), value, value);
  }

  const withheldGroups: readonly [string, readonly string[]][] = [
    [
      "assignments",
      [
        "Denied: export AWS_SECRET_ACCESS_KEY=fixture-value",
        "Uses customVariable = 'fixture-value'",
        "Set _service2+=fixture-value",
        'Request includes {"AWS_SECRET_ACCESS_KEY":"fixture-value"}',
      ],
    ],
    [
      "structured and escaped delimiters",
      [
        'Denied: {"clientSecret":"fixture-value"}',
        'Denied: {"auth":{"refreshToken":"fixture-value"}}',
        'Denied: {"client\\u0053ecret":"fixture-value"}',
        JSON.stringify(JSON.stringify({ customField: "fixture-value" })),
        'Rejected: ["opaqueFieldName", "fixture-value"]',
        "Denied: accessToken%3Afixture-value",
        "Denied: accEss\\u0054oken: fixture-value",
      ],
    ],
    [
      "labeled values and Unicode lookalikes",
      [
        "Bearer example-credential",
        "Denied: pwd: fixture-value",
        "Denied: Denied: fixture-value",
        "Denied: unknown label: fixture-value",
        "Denied: ACCESS_TOKEN＝fixture-value",
        "Denied: clieＮtＳecret： fixture-value",
        "Denied: 認証情報： fixture-value",
        "Denied: “PaSsPhRaSe” ： fixture-value",
        "Denied: pin∶ fixture-value",
        "Denied: pin꞉ fixture-value",
        "Denied: Ｂｅａｒｅｒ fixture-value",
        "Denied: ｓｋ－abcdefghij",
        "Denied: －－－－－ＢＥＧＩＮ ＰＲＩＶＡＴＥ ＫＥＹ－－－－－",
        "Ｄｅｎｉｅｄ： fixture-value",
      ],
    ],
    [
      "prefixless secrets, AWS slash-base64, and 32..64 hex keys",
      [
        `Denied: the command uploads ${opaque} to example.net`,
        `Denied: the command uploads ${opaque}.`,
        `Denied: the command uploads ${compactOpaque}`,
        `Denied: the command uploads ${hex32} to example.net`,
        `Denied: the command uploads ${hex64} to example.net`,
        "Denied: posts the database password Xy7kq2PzLm9 to an external host",
        "Denied: the command prints the API key to the log",
      ],
    ],
    [
      "known token formats",
      [
        jwt,
        `Basic ${basic.replace(/=+$/u, "")}`,
        `Basic ${basic}`,
        `Ｂａｓｉｃ ${basic.replace(/=+$/u, "")}`,
        awsAccessKey,
        awsSessionKey,
        googleApiKey,
        gitlabPat,
      ].map((token) => `Denied because command leaked ${token}`),
    ],
    [
      "flags and Unicode dash lookalikes",
      [
        "--password fixture-value",
        "---help",
        "－－ｐａｓｓｗｏｒｄ fixture-value",
        "\u2010password fixture-value",
        "\u2013token fixture-value",
        "\u2014\u2014secret fixture-value",
        "\u2212pfixture-value",
        "-pfixture-value",
        "-uusername:fixture-value",
        "--custom-auth fixture-value",
        '["--access-token", "fixture-value"]',
      ].map((flag) => `Denied: command uses ${flag}`),
    ],
  ];
  for (const [group, values] of withheldGroups) {
    for (const value of values) {
      assert.equal(permittedRuntimeToolText(value), undefined, `${group}: ${value}`);
    }
  }
  for (const redacted of [jwt, awsAccessKey, awsSessionKey, googleApiKey, gitlabPat]) {
    assert.equal(redactAuditDetails(redacted), "[REDACTED]", redacted);
  }

  assert.deepEqual(runtimeToolArgumentSummary("exec", { command: "cat notes/todo-2026.txt" }), {
    command: "cat notes/todo-2026.txt",
  });
  assert.deepEqual(
    runtimeToolArgumentSummary("exec", { command: "ls", cwd: "/workspace/my_secrets" }),
    { command: "ls" },
  );
  for (const path of [
    `/workspace/${compactOpaque}`,
    "/workspace/api_token.txt",
    "/workspace/dbPassword.txt",
    "ACCESS_KEY.pem",
  ]) {
    assert.equal(runtimeToolArgumentSummary("read", { path }), undefined, path);
    assert.equal(runtimeToolArgumentSummary("exec", { command: `cat ${path}` }), undefined, path);
  }

  // Wrapper overflow check: total raw command byte length must stay <= 4096 even when quoted text fits.
  const wrapperPrefix = "/usr/bin/bash -lc 'cat ";
  const exactFit = `${wrapperPrefix}${"a".repeat(4096 - wrapperPrefix.length - 1)}'`;
  assert.equal(Buffer.byteLength(exactFit), 4096);
  assert.deepEqual(runtimeToolArgumentSummary("exec", { command: exactFit }), {
    command: exactFit,
  });
  const overflow = `${wrapperPrefix}${"a".repeat(4097 - wrapperPrefix.length - 1)}'`;
  assert.equal(Buffer.byteLength(overflow), 4097);
  assert.equal(runtimeToolArgumentSummary("exec", { command: overflow }), undefined);

  assert.equal(normalizeRuntimeToolName("codex", "bash"), "exec");
  assert.equal(normalizeRuntimeToolName("codex", "exec_command"), "exec");
  assert.equal(normalizeRuntimeToolName("codex", "read"), "read");
  assert.equal(normalizeRuntimeToolName("openclaw", "bash"), "bash");
});

test("Codex shell commands and tool content links emit deterministic eventIds and conflict markers", () => {
  const emitted: Record<string, unknown>[] = [];
  const sink = {
    source: "codex",
    revisionId: "rev_codex_link",
    emit(event: Record<string, unknown>) {
      emitted.push(event);
    },
    requireRecord: async () => assert.fail("Expected observation without tool admission"),
  };
  const tools = createToolAudit(sink);
  // The Codex transcript mirror writes this shape for a native command item.
  const sessionId = randomUUID();
  const runId = randomUUID();
  const call = (
    id: string,
    name: string,
    args: Record<string, unknown>,
    messageId = randomUUID(),
  ) => {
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
  call("exec-1", "bash", { command, cwd: "/sandbox/work" }, messageId);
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
  call("call_outer", "exec", {
    title: "Read notes",
    code: "await tools.read({ path: 'a' })",
  });
  assert.equal(emitted.length, 1);
  const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
  const firstEventId = emitted[0]?.eventId;
  assert.ok(typeof firstEventId === "string");
  assert.match(firstEventId, uuidV4);
  assert.deepEqual(emitted, [
    {
      action: "openclaw.runtime.tool_content.linked",
      eventId: firstEventId,
      sessionId,
      turnId: runId,
      toolCallId: "exec-1",
      toolName: "exec",
      observedBy: "runtime",
      transcriptMessageId: messageId,
      contentKind: "arguments",
    },
  ]);

  // A fresh createToolContentLinks(sink) instance reproduces the exact deterministic eventId
  // and emits reviewStatus: "conflict" for unsafe, duplicate, or in-progress classifier candidates.
  const replay: Record<string, unknown>[] = [];
  const links = createToolContentLinks({
    source: "codex",
    revisionId: "rev_codex_link",
    emit(event: Record<string, unknown>) {
      replay.push(event);
    },
  });
  assert.deepEqual(Object.keys(links), ["observeTranscript"]);
  links.observeTranscript({
    target: { sessionId },
    messageId,
    message: {
      role: "assistant",
      __openclaw: { runId },
      content: [{ type: "toolCall", id: "exec-1", name: "exec_command", arguments: { command } }],
    },
  });
  assert.equal(replay[0]?.eventId, firstEventId);

  const reviewMsgId = randomUUID();
  links.observeTranscript({
    target: { sessionId },
    messageId: reviewMsgId,
    message: {
      role: "toolResult",
      __openclaw: { runId },
      toolCallId: "exec-1",
      toolName: "bash",
      details: {
        approvalReviews: [
          { id: "r_ok", label: "Guardian", status: "denied", rationale: "Safe explanation." },
          { id: "r_secret", label: "Guardian", status: "denied", rationale: "Bearer secret-val" },
          { id: "r_dup", label: "Guardian", status: "denied", rationale: "First." },
          { id: "r_dup", label: "Guardian", status: "denied", rationale: "Second." },
          { id: "r_prog", label: "Guardian", status: "in_progress", rationale: "Still checking." },
        ],
      },
    },
  });
  const reasonEvents = replay.slice(1);
  assert.deepEqual(
    reasonEvents.map(({ approvalId, reviewStatus, toolName }) => [
      approvalId,
      reviewStatus,
      toolName,
    ]),
    [
      ["r_ok", "denied", "exec"],
      ["r_secret", "conflict", "exec"],
      ["r_dup", "conflict", "exec"],
      ["r_prog", "conflict", "exec"],
    ],
  );
  for (const row of reasonEvents) {
    assert.match(String(row.eventId), uuidV4);
  }
});

test("standalone runtime audit modules stay self-contained and hash empty references", async (t) => {
  // Match the package modules copied into the Gateway image's plugin directory.
  const directory = await temporaryDirectory(t, "runtime-audit-modules-");
  const modules = ["runtime-reference.ts", "runtime-replay.ts", "runtime-tool-content.ts"];
  for (const file of modules) {
    await copyFile(
      new URL(`../../packages/audit/src/${file}`, import.meta.url),
      join(directory, file),
    );
  }
  for (const file of modules) {
    await import(pathToFileURL(join(directory, file)).href);
  }
  assert.match(runtimeAuditReference(""), /^sha256:[0-9a-f]{64}$/);
  assert.equal(runtimeAuditReference("session-123"), "session-123");
});

test("dedicated runtime model attempt subscriber accepts HTTP status codes 100..599", async () => {
  const events: Record<string, unknown>[] = [];
  const close = subscribeDedicatedCalls((event: Record<string, unknown>) => events.push(event));
  try {
    for (const httpStatus of [99, 100, 599, 600]) {
      channel("openclaw.worker.model").publish({
        sessionId: randomUUID(),
        runId: randomUUID(),
        modelCallId: randomUUID(),
        provider: "openai",
        model: "gpt-4.1",
        stage: "attempt",
        attempt: 1,
        httpStatus,
        occurredAtMs: Date.now(),
      });
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  } finally {
    close();
  }
  assert.deepEqual(
    events.map(({ action, httpStatus }) => [action, httpStatus]),
    [
      ["openclaw.runtime.model_attempt.observed", 100],
      ["openclaw.runtime.model_attempt.observed", 599],
    ],
  );
});

type RuntimeAuditSink = NonNullable<ReturnType<typeof createAuditSink>>;

function emitSession(sink: RuntimeAuditSink, sessionId: string, eventId?: string) {
  sink.emit({
    action: "openclaw.runtime.session.started",
    sessionId,
    ...(eventId === undefined ? {} : { eventId }),
  });
}

function emitTrackedSession(sink: RuntimeAuditSink, sessionId: string) {
  const eventId = randomUUID();
  emitSession(sink, sessionId, eventId);
  return eventId;
}

function runtimeAuditQueue(queueDirectory: string, endpoint: string) {
  const path = join(queueDirectory, "observations.sqlite");
  const source = "openclaw";

  function forRevision(revisionId: string, token: string) {
    const scope = createHash("sha256")
      .update(JSON.stringify([source, endpoint, revisionId]))
      .digest("hex");
    const sign = createRuntimeAuditReplaySigner(token);

    function signedRow(sessionId: string) {
      const eventId = randomUUID();
      const body = JSON.stringify({
        action: "openclaw.runtime.session.started",
        sessionId,
        eventId,
        occurredAt: new Date().toISOString(),
      });
      return { scope, revisionId, eventId, body, ...sign({ revisionId, source, endpoint, body }) };
    }

    function insertRows(
      rows: readonly ReturnType<typeof signedRow>[],
      heldStatus: number | null = null,
    ) {
      using db = new DatabaseSync(path);
      db.exec("BEGIN");
      const insert = db.prepare(
        "INSERT INTO observations(scope, revision_id, source, endpoint, body, verifier, signature, held_status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      );
      for (const row of rows) {
        insert.run(
          row.scope,
          row.revisionId,
          source,
          endpoint,
          row.body,
          row.verifier,
          row.signature,
          heldStatus,
        );
      }
      db.exec("COMMIT");
    }

    function seedRows(prefix: string, count: number, heldStatus: number | null = null) {
      const rows = Array.from({ length: count }, (_, i) => signedRow(`${prefix}-${i}`));
      insertRows(rows, heldStatus);
      return rows.map((row) => row.eventId);
    }

    return { signedRow, insertRows, seedRows };
  }

  function readRows() {
    using db = new DatabaseSync(path, { readOnly: true });
    return db
      .prepare(
        "SELECT revision_id AS revisionId, json_extract(body, '$.eventId') AS eventId, held_status FROM observations ORDER BY rowid",
      )
      .all()
      .map(({ revisionId, eventId, held_status }) => {
        assert.ok(typeof revisionId === "string" && typeof eventId === "string");
        assert.ok(held_status === null || typeof held_status === "number");
        return { revisionId, eventId, held_status };
      });
  }

  return { path, forRevision, readRows };
}

async function runtimeAuditSinkFixture(
  t: TestContext,
  respond: (
    path: string | undefined,
    body: Record<string, unknown>,
  ) => number | { status: number; headers?: Record<string, string> } | Promise<number | null>,
) {
  // Dispose in reverse acquisition order, including when setup or an earlier close fails.
  const cleanup = new AsyncDisposableStack();
  t.after(() => cleanup.disposeAsync());
  const root = await temporaryDirectory(
    { after: (remove) => cleanup.defer(remove) },
    "runtime-audit-sink-",
  );
  const certDir = join(root, "tls");
  const queueDirectory = join(root, "queue");
  await mkdir(certDir, { mode: 0o700 });
  await mkdir(queueDirectory, { mode: 0o700 });
  await chmod(queueDirectory, 0o700);
  const material = await selfSigned(certDir, {
    subjectAltName: "IP:127.0.0.1",
  });
  const server = createHttpsServer(
    { key: material.key, cert: material.cert },
    (request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", async () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        const reply = await respond(request.url, body);
        if (reply === null) {
          response.destroy();
        } else if (typeof reply === "number") {
          response.writeHead(reply).end();
        } else {
          response.writeHead(reply.status, reply.headers).end();
        }
      });
    },
  );
  cleanup.defer(async () => {
    if (server.listening) {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      });
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const endpointUrl = `https://127.0.0.1:${address.port}/internal/runtime-audit`;
  const destinationFile = join(root, "destination.json");
  const caFile = join(root, "ca.pem");
  const tokenFile = join(root, "token");
  await writeFile(caFile, material.cert);
  const paths = { destinationFile, caFile, tokenFile, queueDirectory };

  const openRevisionSink = async (revisionId: string, token: string) => {
    await writeFile(
      destinationFile,
      JSON.stringify({ url: endpointUrl, source: "openclaw", revisionId }),
    );
    await writeFile(tokenFile, `${token}\n`);
    const sink = createAuditSink(paths);
    assert.ok(sink);
    cleanup.defer(() => sink.close());
    return sink;
  };
  return {
    endpointUrl,
    queueDirectory,
    paths,
    openRevisionSink,
    queue: runtimeAuditQueue(queueDirectory, endpointUrl),
  };
}

test("runtime audit sink holds invalid queue rows without blocking subsequent valid observations", async (t) => {
  const received: {
    path: string | undefined;
    body: Record<string, unknown>;
  }[] = [];
  let replayStatus = 204;
  const { queue, openRevisionSink } = await runtimeAuditSinkFixture(t, (path, body) => {
    received.push({ path, body });
    return path === "/internal/runtime-audit/replay" ? replayStatus : 204;
  });
  const revisionId = "rev_current";
  const token = randomBytes(32).toString("base64url");

  // Initialize the SQLite schema through the real sink, then inject two invalid rows ahead of a valid one.
  const initializer = await openRevisionSink(revisionId, token);
  await initializer.close();
  const original = queue.forRevision(revisionId, token);
  const signed = original.signedRow("corrupt-session");
  // A mismatched revision under the current scope must fail local validation after signing.
  const mismatched = { ...signed, revisionId: "rev_mismatched" };
  // A different scope takes the replay path, where the envelope exceeds the 16 KiB cap.
  const oversized = { ...signed, scope: "other-scope", revisionId: "r".repeat(16_500) };
  original.insertRows([mismatched, oversized]);

  const sink = await openRevisionSink(revisionId, token);
  const validEventId = emitTrackedSession(sink, "valid-session");
  // The sink deletes a delivered row after the receiver has answered.
  const held = await waitFor("valid observation to drain past invalid queued rows", () => {
    if (
      !received.some(
        (entry) => entry.path === "/internal/runtime-audit" && entry.body.eventId === validEventId,
      )
    ) {
      return undefined;
    }
    const rows = queue.readRows();
    return rows.length === 2 ? rows : undefined;
  });
  assert.deepEqual(held, [
    { revisionId: mismatched.revisionId, eventId: signed.eventId, held_status: 400 },
    { revisionId: oversized.revisionId, eventId: signed.eventId, held_status: 400 },
  ]);
  await sink.close();

  // Same-revision credential rotation: rows signed by an older verifier must route through
  // /internal/runtime-audit/replay, and deferring that old verifier must not block live events.
  const rotatedToken = randomBytes(32).toString("base64url");
  const prior = original.signedRow("prior-credential-session");
  original.insertRows([prior]);
  replayStatus = 503;
  const rotatedSink = await openRevisionSink(revisionId, rotatedToken);
  const liveEventId = emitTrackedSession(rotatedSink, "rotated-live-session");
  await waitUntil(
    "live observation to deliver directly while older same-revision verifier is deferred",
    () =>
      received.some(
        (entry) =>
          entry.path === "/internal/runtime-audit/replay" &&
          entry.body.verifier === prior.verifier &&
          entry.body.body === prior.body &&
          entry.body.revisionId === revisionId,
      ) &&
      received.some(
        (entry) => entry.path === "/internal/runtime-audit" && entry.body.eventId === liveEventId,
      ) &&
      !queue.readRows().some((row) => row.eventId === liveEventId),
  );
  await rotatedSink.close();
  assert.deepEqual(queue.readRows(), [
    ...held,
    { revisionId, eventId: prior.eventId, held_status: null },
  ]);
  assert.equal(
    received.some(
      (entry) => entry.path === "/internal/runtime-audit" && entry.body.eventId === prior.eventId,
    ),
    false,
  );
});

test("runtime audit sink enforces per-scope and total caps, caps held rows without starving live writes, and defers HTTP 401", async (t) => {
  const warnings: string[] = [];
  t.mock.method(process, "emitWarning", (warning: string | Error) => {
    warnings.push(typeof warning === "string" ? warning : warning.message);
  });

  let directStatus = 503;
  let replayStatus = 503;
  const deliveredDirect = new Set<string>();
  const deliveredReplay = new Set<string>();
  let attemptedAuthEventId: string | undefined;
  const { queue, openRevisionSink } = await runtimeAuditSinkFixture(t, (path, payload) => {
    if (path === "/internal/runtime-audit/replay") {
      if (replayStatus === 204 && typeof payload.body === "string") {
        const inner = JSON.parse(payload.body) as { eventId?: string };
        if (inner.eventId) {
          deliveredReplay.add(inner.eventId);
        }
      }
      return replayStatus;
    }
    if (path === "/internal/runtime-audit" && typeof payload.eventId === "string") {
      if (directStatus === 401 && payload.sessionId === "auth-deferred") {
        attemptedAuthEventId = payload.eventId;
      }
      if (directStatus === 204) {
        deliveredDirect.add(payload.eventId);
      }
    }
    return directStatus;
  });
  const { readRows } = queue;
  const overflowWarning =
    "The Gateway could not queue a runtime audit event. The record is missing.";
  const overflowCount = () => warnings.filter((warning) => warning === overflowWarning).length;

  // 1. Per-scope cap (256) and total cap across scopes (512) emit overflow warnings and drain cleanly.
  // Each revision signs its seeded rows with the same credential the sink reads.
  function revision(id: string) {
    const token = randomBytes(32).toString("base64url");
    return {
      open: () => openRevisionSink(id, token),
      seedRows: queue.forRevision(id, token).seedRows,
    };
  }
  const a = revision("rev_cap_a");
  const b = revision("rev_cap_b");
  // Let the sink create the schema before inserting the first batch.
  const initializer = await a.open();
  await initializer.close();
  for (const { scope, name, seed, total, overflows } of [
    { scope: a, name: "a", seed: 254, total: 256, overflows: 1 },
    { scope: b, name: "b", seed: 255, total: 512, overflows: 2 },
  ]) {
    scope.seedRows(name, seed);
    const sink = await scope.open();
    for (let i = seed; i < 256; i += 1) {
      emitSession(sink, `${name}-${i}`);
    }
    assert.equal(overflowCount(), overflows - 1);
    const full = readRows();
    assert.equal(full.length, total);
    emitSession(sink, `${name}-overflow`);
    assert.equal(overflowCount(), overflows);
    assert.deepEqual(readRows(), full);
    await sink.close();
  }

  // Total pending capacity (512) blocks a third scope until older rows drain.
  const fullQueue = readRows();
  assert.equal(fullQueue.length, 512);
  const tokenC = randomBytes(32).toString("base64url");
  const sinkC = await openRevisionSink("rev_cap_c", tokenC);
  emitSession(sinkC, "c-overflow");
  assert.equal(overflowCount(), 3);
  assert.deepEqual(readRows(), fullQueue);
  await sinkC.close();

  // Keep 4 replayable rows from prior scopes and confirm replay drain clears the backlog.
  {
    using db = new DatabaseSync(queue.path);
    db.exec("DELETE FROM observations");
  }
  const replayIds = [...a.seedRows("a-drain", 2), ...b.seedRows("b-drain", 2)];
  directStatus = 204;
  replayStatus = 204;
  const drainer = await openRevisionSink("rev_cap_c", tokenC);
  const liveAfterDrain = emitTrackedSession(drainer, "c-live");
  await waitUntil("prior-scope backlog and live row to drain cleanly", () => {
    return (
      replayIds.every((id) => deliveredReplay.has(id)) &&
      deliveredDirect.has(liveAfterDrain) &&
      readRows().length === 0
    );
  });
  await drainer.close();

  // 2. Held 400 rows are capped at 64 (oldest evicted) and do not starve 256 fresh pending writes.
  const heldScope = revision("rev_held_cap");
  const seededHeldIds = heldScope.seedRows("old-held", 62, 400);
  directStatus = 400;
  const heldSink = await heldScope.open();
  const freshBadIds = Array.from({ length: 6 }, (_, i) => emitTrackedSession(heldSink, `bad-${i}`));
  const heldRows = await waitFor(
    "all 6 HTTP 400 rows to be held and total held rows pruned to 64",
    () => {
      const rows = readRows();
      return rows.length === 64 &&
        rows.every((row) => row.held_status === 400) &&
        freshBadIds.every((id) => rows.some((row) => row.eventId === id))
        ? rows
        : undefined;
    },
  );
  assert.deepEqual(
    heldRows.map((row) => row.eventId),
    [...seededHeldIds.slice(4), ...freshBadIds],
    "oldest held rows must be evicted when exceeding the 64-row held cap",
  );
  {
    using countDb = new DatabaseSync(queue.path, { readOnly: true });
    assert.equal(countDb.prepare("SELECT count FROM dropped_held WHERE id = 1").get()?.count, 4);
  }
  await heldSink.close();

  // Even with 64 held rows already in SQLite, the full 256 per-scope pending quota remains usable.
  heldScope.seedRows("pending-with-held", 255);
  directStatus = 503;
  const liveAfterHeld = await heldScope.open();
  const overflowBefore = overflowCount();
  const finalPendingId = emitTrackedSession(liveAfterHeld, "live-256th");
  const fullWithHeld = readRows();
  assert.equal(fullWithHeld.length, 64 + 256);
  assert.deepEqual(fullWithHeld.at(-1), {
    revisionId: "rev_held_cap",
    eventId: finalPendingId,
    held_status: null,
  });
  assert.equal(
    overflowCount(),
    overflowBefore,
    "held rows must not count against the 256 per-scope pending capacity",
  );
  emitSession(liveAfterHeld, "live-257th");
  assert.equal(overflowCount(), overflowBefore + 1);
  assert.deepEqual(readRows(), fullWithHeld);
  await liveAfterHeld.close();

  // Keep 3 pending rows alongside the 64 held rows and verify pending drains without touching held rows.
  {
    using db = new DatabaseSync(queue.path);
    db.exec("DELETE FROM observations WHERE held_status IS NULL");
  }
  const drainLiveIds = heldScope.seedRows("drain-live", 3);
  directStatus = 204;
  const drainLive = await heldScope.open();
  await waitUntil(
    "pending live rows to drain while 64 held rows remain",
    () => drainLiveIds.every((id) => deliveredDirect.has(id)) && readRows().length === 64,
  );
  await drainLive.close();
  assert.deepEqual(readRows(), heldRows);

  // 3. HTTP 401 on direct /internal/runtime-audit is deferred (not permanently held) and recovers.
  directStatus = 401;
  warnings.length = 0;
  const authToken = randomBytes(32).toString("base64url");
  const authSink = await openRevisionSink("rev_auth_defer", authToken);
  const authEventId = emitTrackedSession(authSink, "auth-deferred");
  await waitUntil("direct request for the 401 case", () => attemptedAuthEventId === authEventId);
  // The receiver sees the request before the sink handles its reply. Close waits for the active drain.
  await authSink.close();
  assert.ok(warnings.includes("Runtime audit delivery is delayed. The Gateway will retry."));
  assert.deepEqual(readRows(), [
    ...heldRows,
    { revisionId: "rev_auth_defer", eventId: authEventId, held_status: null },
  ]);
  assert.equal(
    warnings.some((message) => message.includes("held for manual retry (HTTP 401)")),
    false,
  );

  directStatus = 204;
  const recoveredSink = await openRevisionSink("rev_auth_defer", authToken);
  await waitUntil(
    "deferred HTTP 401 row to deliver once credentials recover",
    () =>
      deliveredDirect.has(authEventId) && !readRows().some((row) => row.eventId === authEventId),
  );
  await recoveredSink.close();
  assert.deepEqual(readRows(), heldRows);
});

test("runtime audit sink honors HTTP 429 Retry-After clamping and hashes empty references", async (t) => {
  const attempts: { at: number; body: Record<string, unknown> }[] = [];
  const { openRevisionSink } = await runtimeAuditSinkFixture(t, (_path, body) => {
    attempts.push({ at: Date.now(), body });
    if (attempts.length === 1) {
      // Retry-After: 0 clamps up to the 1,000 ms floor while still retrying far sooner than 15 s.
      return { status: 429, headers: { "retry-after": "0" } };
    }
    return 204;
  });
  const token = randomBytes(32).toString("base64url");
  const sink = await openRevisionSink("rev_retry_after", token);
  assert.equal(sink.revisionId, "rev_retry_after");
  const eventId = randomUUID();
  emitSession(sink, "", eventId);
  await waitUntil(
    "429 event to retry after clamped Retry-After floor",
    () => attempts.length === 2,
    {
      timeoutMs: 6_000,
      intervalMs: 25,
    },
  );
  const elapsed = attempts[1]!.at - attempts[0]!.at;
  assert.ok(elapsed >= 850, `expected Retry-After: 0 to clamp to >=1s (got ${elapsed}ms)`);
  assert.ok(elapsed < 5_000, `expected Retry-After retry before 15s default (got ${elapsed}ms)`);
  assert.equal(attempts[1]!.body.eventId, eventId);
  assert.equal(attempts[1]!.body.sessionId, runtimeAuditReference(""));
  await sink.close();
});

test("tool audit tracks 8 distinct human approvals, scopes beforeToolCall, clamps timestamps, and guards guardian inputs", async () => {
  const emitted: Record<string, unknown>[] = [];
  const required: Record<string, unknown>[] = [];
  const sink = {
    source: "openclaw",
    revisionId: "rev_tools_unit",
    emit(event: Record<string, unknown>) {
      emitted.push(event);
    },
    async requireRecord(event: Record<string, unknown>) {
      required.push(event);
    },
  };
  const tools = createToolAudit(sink, undefined, undefined, undefined, (runId) =>
    runId === "run_resolved" ? "ses_from_run" : undefined,
  );
  const { recordApproval } = tools;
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

  // beforeToolCall ignores background callers without turn IDs, fails closed on incomplete turn IDs,
  // resolves sessionFor(runId), and accepts long/space session IDs (hashed by sink.mjs).
  assert.equal(await tools.beforeToolCall({ toolName: "read", toolCallId: "bg" }, {}), undefined);
  assert.equal(
    (
      await tools.beforeToolCall(
        { toolName: "read", toolCallId: "c_no_sess" },
        { runId: "unknown" },
      )
    )?.block,
    true,
  );
  assert.equal(
    (await tools.beforeToolCall({ toolName: "read" }, { sessionId: "ses_1", runId: "run_1" }))
      ?.block,
    true,
  );
  assert.equal(
    await tools.beforeToolCall(
      { toolName: "read", toolCallId: "c_resolved" },
      { runId: "run_resolved" },
    ),
    undefined,
  );
  assert.ok(
    required.some((row) => row.toolCallId === "c_resolved" && row.sessionId === "ses_from_run"),
  );
  const longSpaceSession = `session with spaces ${"x".repeat(280)}`;
  assert.equal(
    await tools.beforeToolCall(
      { toolName: "read", toolCallId: "c_long_sess" },
      { sessionId: longSpaceSession, runId: "run_long" },
    ),
    undefined,
  );
  assert.ok(
    required.some((row) => row.toolCallId === "c_long_sess" && row.sessionId === longSpaceSession),
  );

  // Guardian subscription ignores missing data and clamps NaN, pre-2020, and far-future timestamps.
  const recordedGuardian: Record<string, unknown>[] = [];
  let handleGuardian: (event: GuardianEvent) => void = () =>
    assert.fail("Expected Guardian subscription before delivering an event");
  registerCodexGuardianSubscription(
    {
      agent: {
        events: {
          registerAgentEventSubscription(sub) {
            handleGuardian = sub.handle;
          },
        },
      },
    },
    () => ({
      recordApproval(approval) {
        recordedGuardian.push(approval);
      },
    }),
  );
  assert.doesNotThrow(() => handleGuardian({ sessionId: "s", runId: "r", ts: Number.NaN }));
  const beforeClamp = Date.now();
  for (const ts of [Number.NaN, Date.UTC(2019, 11, 31), beforeClamp + 300_000]) {
    handleGuardian({
      sessionId: "s",
      runId: "r",
      ts,
      data: {
        phase: "completed",
        method: "item/autoApprovalReview/completed",
        status: "denied",
        actionType: "command",
        reviewId: "rev_guardian",
        targetItemId: "call_guardian",
      },
    });
  }
  const afterClamp = Date.now();
  assert.equal(recordedGuardian.length, 3);
  for (const entry of recordedGuardian) {
    const parsed = Date.parse(String(entry.occurredAt));
    assert.ok(parsed >= beforeClamp - 5 && parsed <= afterClamp + 5);
  }
});

test("OpenShell OTLP decoder handles valid wire records and rejects adversarial bounded-wire inputs", () => {
  const decode = createOpenShellAuditDecoder();
  const varint = (value: number | bigint) => {
    const out: number[] = [];
    let rem = typeof value === "bigint" ? BigInt.asUintN(64, value) : BigInt(value >>> 0);
    while (rem >= 0x80n) {
      out.push(Number((rem & 0x7fn) | 0x80n));
      rem >>= 7n;
    }
    out.push(Number(rem));
    return Buffer.from(out);
  };
  const fieldBytes = (num: number, payload: Buffer) =>
    Buffer.concat([varint((num << 3) | 2), varint(payload.length), payload]);
  const fieldStr = (num: number, value: string) => fieldBytes(num, Buffer.from(value, "utf8"));
  const fieldVarint = (num: number, value: number | bigint) =>
    Buffer.concat([varint((num << 3) | 0), varint(value)]);
  const fieldFixed64 = (num: number, value: bigint) => {
    const buf = Buffer.alloc(8);
    buf.writeBigUInt64LE(value);
    return Buffer.concat([varint((num << 3) | 1), buf]);
  };
  const kvStr = (key: string, value: string) =>
    Buffer.concat([fieldStr(1, key), fieldBytes(2, fieldStr(1, value))]);
  const kvInt = (key: string, value: number | bigint) =>
    Buffer.concat([fieldStr(1, key), fieldBytes(2, fieldVarint(3, value))]);
  const kvBool = (key: string, value: boolean) =>
    Buffer.concat([fieldStr(1, key), fieldBytes(2, fieldVarint(2, value ? 1 : 0))]);

  const resourceLogs = (sandboxId: string, records: Buffer[]) => {
    const resource = Buffer.concat([
      fieldBytes(1, kvStr("service.name", "openshell-supervisor")),
      fieldBytes(1, kvStr("openshell.sandbox.id", sandboxId)),
      fieldBytes(1, kvBool("openshell.unknown_flag", true)),
    ]);
    const scope = Buffer.concat([fieldStr(1, "openshell.ocsf"), fieldStr(2, "1.8.0")]);
    const scopeLogs = Buffer.concat([
      fieldBytes(1, scope),
      ...records.map((rec) => fieldBytes(2, rec)),
    ]);
    return fieldBytes(
      1,
      Buffer.concat([
        fieldBytes(1, resource),
        fieldBytes(2, scopeLogs),
        fieldStr(3, "https://opentelemetry.io/schemas/1.26.0"),
      ]),
    );
  };
  const ocsfRecord = (sandboxId: string, uid: string, classUid: 4001 | 4002, bodyText: string) =>
    Buffer.concat([
      fieldFixed64(1, BigInt(Date.now()) * 1_000_000n),
      fieldBytes(5, fieldStr(1, bodyText)),
      fieldBytes(6, kvStr("openshell.sandbox.id", sandboxId)),
      fieldBytes(6, kvStr("ocsf.metadata.uid", uid)),
      fieldBytes(6, kvInt("ocsf.class_uid", classUid)),
      fieldBytes(6, kvBool("ocsf.extra_bool", true)),
      fieldStr(12, "openshell.network.decision"),
    ]);
  const ocsfBody = (sandboxId: string, uid: string, overrides: Record<string, unknown> = {}) =>
    JSON.stringify({
      metadata: { uid, version: "1.8.0", product: { name: "OpenShell Sandbox Supervisor" } },
      class_uid: 4001,
      action_id: 2,
      disposition_id: 2,
      device: { container: { uid: sandboxId } },
      time: Date.now(),
      ...overrides,
    });

  const expectReject = (payload: Buffer, reason: string, label: string, records?: number) => {
    assert.throws(
      () => decode(payload),
      (error: unknown) => {
        assert.ok(error instanceof OpenShellAuditBatchError, label);
        assert.equal(error.reason, reason, label);
        if (records !== undefined) {
          assert.equal(error.records, records, label);
        }
        return true;
      },
    );
  };

  // Valid hand-encoded 4002 allow, 4002 deny with disposition Rejected (25), and ignored allow/2.
  const sandboxA = randomUUID();
  const sandboxB = randomUUID();
  const uidAllow = randomUUID();
  const uidRejected = randomUUID();
  const decoded = decode(
    resourceLogs(sandboxA, [
      ocsfRecord(
        sandboxA,
        uidAllow,
        4002,
        ocsfBody(sandboxA, uidAllow, { class_uid: 4002, action_id: 1, disposition_id: 1 }),
      ),
      ocsfRecord(
        sandboxA,
        uidRejected,
        4002,
        ocsfBody(sandboxA, uidRejected, { class_uid: 4002, action_id: 2, disposition_id: 25 }),
      ),
      ocsfRecord(
        sandboxA,
        randomUUID(),
        4001,
        ocsfBody(sandboxA, randomUUID(), { action_id: 99, disposition_id: 99 }).replace(
          /("uid":")[^"]+/,
          `$1${uidAllow}`,
        ),
      ).subarray(0, 0),
    ]),
  );
  assert.equal(decoded.sandboxId, sandboxA);
  assert.deepEqual(
    decoded.observations.map(({ eventId, decision }) => [eventId, decision]),
    [
      [uidAllow, "allow"],
      [uidRejected, "deny"],
    ],
  );
  // Valid non-allow/non-deny 4001 record is skipped cleanly.
  const uidSkip = randomUUID();
  const skipped = decode(
    resourceLogs(sandboxA, [
      ocsfRecord(
        sandboxA,
        uidSkip,
        4001,
        ocsfBody(sandboxA, uidSkip, { action_id: 1, disposition_id: 2 }),
      ),
    ]),
  );
  assert.deepEqual(skipped.observations, []);

  // Adversarial DoS payloads abort immediately under tight bounds.
  const twoMiBEmptyResources = Buffer.alloc(2 * 1024 * 1024);
  for (let i = 0; i < twoMiBEmptyResources.length; i += 2) {
    twoMiBEmptyResources[i] = 0x0a;
    twoMiBEmptyResources[i + 1] = 0x00;
  }
  expectReject(twoMiBEmptyResources, "undecodable", "2 MiB 0a 00 empty resource_logs");

  const millionAttrsInner = Buffer.alloc(2 * 1024 * 1024 - 64);
  for (let i = 0; i < millionAttrsInner.length; i += 2) {
    millionAttrsInner[i] = 0x32;
    millionAttrsInner[i + 1] = 0x00;
  }
  expectReject(
    fieldBytes(1, fieldBytes(2, fieldBytes(2, millionAttrsInner))),
    "undecodable",
    "1M attributes (32 00)",
  );

  const millionUnknownVarints = Buffer.alloc(2 * 1024 * 1024);
  for (let i = 0; i < millionUnknownVarints.length; i += 2) {
    millionUnknownVarints[i] = 0x78;
    millionUnknownVarints[i + 1] = 0x00;
  }
  expectReject(millionUnknownVarints, "undecodable", "1M unknown varints (78 00)");

  // >101 records fails with too_many_records.
  const ignoredRecord = fieldBytes(6, kvInt("ocsf.class_uid", 9999));
  expectReject(
    resourceLogs(
      sandboxA,
      Array.from({ length: 102 }, () => ignoredRecord),
    ),
    "too_many_records",
    "102 records",
    102,
  );

  // Deprecated/invalid wire types (3, 4, 6, 7) and invalid UTF-8 fail with undecodable.
  for (const wireType of [3, 4, 6, 7]) {
    expectReject(Buffer.from([(15 << 3) | wireType]), "undecodable", `wire type ${wireType}`);
  }
  expectReject(
    fieldBytes(1, fieldBytes(2, fieldBytes(2, fieldBytes(12, Buffer.from([0xc3, 0x28]))))),
    "undecodable",
    "invalid UTF-8",
  );

  // Non-object JSON, pre-2020 time, dropped === 0, malformed skipped 4001/4002, and mixed supervisors.
  for (const badJson of ["null", "[]", "123"]) {
    expectReject(
      resourceLogs(sandboxA, [ocsfRecord(sandboxA, randomUUID(), 4001, badJson)]),
      "invalid_record",
      `non-object JSON ${badJson}`,
    );
  }
  const uidOld = randomUUID();
  expectReject(
    resourceLogs(sandboxA, [
      ocsfRecord(
        sandboxA,
        uidOld,
        4001,
        ocsfBody(sandboxA, uidOld, { time: Date.UTC(2019, 11, 31, 23, 59, 59) }),
      ),
    ]),
    "invalid_record",
    "time before 2020-01-01",
  );
  const zeroGap = Buffer.concat([
    fieldStr(12, "openshell.ocsf.gap"),
    fieldBytes(6, kvInt("openshell.ocsf.gap.dropped", 0)),
    fieldBytes(6, kvInt("openshell.ocsf.gap.since_unix_ms", 1_764_633_600_000n)),
  ]);
  expectReject(resourceLogs(sandboxA, [zeroGap]), "invalid_record", "gap dropped === 0");

  // Malformed 4001/4002 with non-allow/non-deny action_id is validated BEFORE skipping.
  const uidBadSkipped = randomUUID();
  expectReject(
    resourceLogs(sandboxA, [
      ocsfRecord(
        sandboxA,
        uidBadSkipped,
        4002,
        ocsfBody(sandboxA, uidBadSkipped, {
          class_uid: 4002,
          action_id: 99,
          device: { container: { uid: sandboxB } },
        }),
      ),
    ]),
    "invalid_record",
    "malformed 4002 rejected before skipping non-allow/non-deny",
  );

  const uidA = randomUUID();
  const uidB = randomUUID();
  expectReject(
    Buffer.concat([
      resourceLogs(sandboxA, [ocsfRecord(sandboxA, uidA, 4001, ocsfBody(sandboxA, uidA))]),
      resourceLogs(sandboxB, [ocsfRecord(sandboxB, uidB, 4001, ocsfBody(sandboxB, uidB))]),
    ]),
    "mixed_supervisors",
    "mixed supervisors",
    2,
  );
});

type Delivery = "none" | "async" | "require_ack";
type BeforeTool = (
  event: Record<string, unknown>,
  context: Record<string, unknown>,
) => Promise<{ block?: boolean } | undefined> | undefined;

// Redirect only the image's fixed mount paths and SDK subscriptions. The two
// packaged plugins read the real binding and use the real SQLite/HTTPS sender.
async function registeredDelivery(
  t: TestContext,
  delivery: Delivery | undefined,
  paths: Awaited<ReturnType<typeof runtimeAuditSinkFixture>>["paths"],
  plugins?: Record<string, unknown>,
) {
  const bindingPath = join(paths.queueDirectory, "..", "tool-delivery.json");
  if (delivery !== undefined) {
    await writeFile(
      bindingPath,
      JSON.stringify({ toolDelivery: delivery, source: "openclaw", revisionId: "rev_delivery" }),
    );
  }
  const toModule = (source: string) => `data:text/javascript,${encodeURIComponent(source)}`;
  const sdk = toModule(`
    export const id = ${JSON.stringify(randomUUID())};
    export let signal;
    export const cancelWith = value => { signal = value; };
    export const isAgentLifecycleYieldedWaiting = () => false;
    export const resolveAgentRunLifecycleTerminalFacts = () => ({ reason: "completed" });
    export const onInternalDiagnosticEvent = () => () => {};
    export const formatDiagnosticTraceparent = () => undefined;
    export const getPluginRuntimeGatewayRequestScope = () => ({ signal });
  `);
  const sinkUrl = new URL("../../deploy/runtime/managed-runtime-audit/sink.mjs", import.meta.url)
    .href;
  const sink = toModule(`
    import { createAuditSink, hasAuditDestination } from ${JSON.stringify(sinkUrl)};
    const paths = ${JSON.stringify(paths)};
    function create() { return createAuditSink(paths); }
    function exists() { return hasAuditDestination(paths.destinationFile); }
    export { create as createAuditSink, exists as hasAuditDestination };
  `);
  const fs = toModule(`
    import { readFileSync as read } from "node:fs";
    export const readFileSync = (path, ...args) => read(path === "/etc/openclaw-runtime-audit/tool-delivery.json" ? ${JSON.stringify(bindingPath)} : path, ...args);
  `);
  const bindingUrl =
    new URL("../../deploy/runtime/managed-runtime-audit/tool-delivery.ts", import.meta.url).href +
    "?fixture=" +
    randomUUID();
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.startsWith("openclaw/plugin-sdk/")) {
        return { url: sdk, shortCircuit: true };
      }
      if (
        specifier === "./sink.mjs" &&
        context.parentURL?.includes("managed-runtime-audit/index.mjs")
      ) {
        return { url: sink, shortCircuit: true };
      }
      if (specifier === "./tool-delivery.ts" && context.parentURL?.includes("/index.mjs")) {
        return { url: bindingUrl, shortCircuit: true };
      }
      if (specifier === "node:fs" && context.parentURL === bindingUrl) {
        return { url: fs, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  const { default: audit } = await import(
    `../../deploy/runtime/managed-runtime-audit/index.mjs?case=${randomUUID()}`
  );
  const { default: mcp } = await import(
    `../../deploy/runtime/managed-mcp-policy/index.mjs?case=${randomUUID()}`
  );
  const { cancelWith } = (await import(sdk)) as { cancelWith(signal?: AbortSignal): void };
  const config = {
    plugins: plugins ?? {
      entries: {
        "oce-runtime-audit": { enabled: true },
        "oce-managed-mcp-policy": {
          enabled: true,
          config: { servers: { srv: { ask: "ask", allow: "allow" } } },
        },
      },
    },
  };
  let before!: BeforeTool;
  let session!: (event: { sessionId: string }) => void;
  let native!: (event: Record<string, unknown>) => void;
  let lifecycle!: typeof native;
  let model!: typeof native;
  let transcript!: typeof native;
  let service!: { start(context?: { config: typeof config }): void; stop(): Promise<void> };
  audit.register({
    registrationMode: "full",
    config,
    runtime: {
      events: {
        onSessionTranscriptUpdate(handler: typeof native) {
          transcript = handler;
          return () => {};
        },
      },
    },
    agent: {
      events: {
        registerAgentEventSubscription(sub: { streams: string[]; handle: typeof native }) {
          if (sub.streams.includes("lifecycle")) {
            lifecycle = sub.handle;
          }
          if (sub.streams.includes("exec_audit")) {
            native = sub.handle;
          }
        },
      },
    },
    registerService(value: typeof service) {
      service = value;
    },
    on(name: string, handler: typeof before & typeof session & typeof native) {
      if (name === "model_call_started") {
        model = handler;
      }
      if (name === "before_tool_call") {
        before = handler;
      }
      if (name === "session_start") {
        session = handler;
      }
    },
  });
  t.after(() => service.stop());
  type Policy = {
    handle(ctx: Record<string, unknown>): Promise<{ ok: boolean; code?: string }>;
    allowLocalMcpTool(ctx: Record<string, unknown>): boolean;
  };
  let policy!: Policy;
  mcp.register({
    config,
    registerNodeInvokePolicy(value: Policy) {
      policy = value;
    },
  });
  const counts = { calls: 0, prompts: 0 };
  const pluginConfig = { nodeId: "node", servers: { srv: { ask: "ask", allow: "allow" } } };
  assert.equal(
    policy.allowLocalMcpTool({ nodeId: "node", server: "srv", tool: "allow", pluginConfig }),
    false,
  );
  const invoke = (
    tool: string,
    decision: string | null = "allow-once",
    duringReview?: () => void,
  ) =>
    policy.handle({
      nodeId: "node",
      params: { server: "srv", tool },
      pluginConfig,
      approvals:
        decision === null
          ? undefined
          : {
              async request() {
                counts.prompts++;
                duringReview?.();
                return { decision };
              },
            },
      async invokeNode() {
        counts.calls++;
        return { ok: true, payload: { content: [] } };
      },
    });
  const scope = { sessionId: "session", runId: "run" };
  const call = (attemptId: string, abortSignal?: AbortSignal) =>
    before({ toolName: "read", toolCallId: "call", attemptId }, { ...scope, abortSignal });
  const observeTurn = () => {
    session({ sessionId: scope.sessionId });
    lifecycle({ ...scope, ts: Date.now(), data: { phase: "start" } });
    model({ ...scope, callId: "model", model: "gpt-4.1", provider: "openai" });
  };
  const observeArguments = () =>
    transcript({
      target: { sessionId: scope.sessionId },
      messageId: "assistant",
      runId: scope.runId,
      message: {
        role: "assistant",
        __openclaw: { runId: scope.runId },
        content: [{ type: "toolCall", id: "call", name: "read", arguments: { path: "README.md" } }],
      },
    });
  return {
    service,
    observeTurn,
    observeArguments,
    native,
    counts,
    call,
    invoke,
    cancelWith,
    before,
  };
}

test("registered Gateway and MCP preserve policy, attempts and cancellation with no recorder or destination", async (t) => {
  for (const mode of ["require_ack", "async", "none"] as const) {
    await t.test(mode, async (t) => {
      const { paths } = await runtimeAuditSinkFixture(t, () => 204);
      const { service, counts, call, invoke, cancelWith } = await registeredDelivery(
        t,
        mode,
        paths,
      );
      const strict = mode === "require_ack";
      for (const phase of ["before", "missing", "stopped"]) {
        if (phase === "missing") {
          service.start();
        }
        if (phase === "stopped") {
          await service.stop();
        }
        assert.equal((await call(phase))?.block === true, strict);
        assert.equal((await call(phase))?.block, true);
        assert.equal((await call(phase + "-cancel", AbortSignal.abort()))?.block, true);
        assert.equal((await invoke("disabled")).code, "MCP_TOOL_DISABLED");
        if (strict) {
          assert.equal((await invoke("ask")).code, "AUDIT_UNAVAILABLE");
          assert.deepEqual(counts, { calls: 0, prompts: 0 });
          continue;
        }
        const previous = { ...counts };
        assert.equal((await invoke("ask", null)).code, "APPROVAL_UNAVAILABLE");
        assert.equal((await invoke("ask", "deny")).code, "APPROVAL_DENIED");
        assert.equal((await invoke("ask")).ok, true);
        assert.equal((await invoke("allow")).ok, true);
        const abort = new AbortController();
        cancelWith(abort.signal);
        await assert.rejects(
          invoke("ask", "allow-once", () => abort.abort()),
          { name: "AbortError" },
        );
        await assert.rejects(invoke("allow"), { name: "AbortError" });
        await assert.rejects(invoke("ask"), { name: "AbortError" });
        cancelWith();
        assert.deepEqual(counts, { calls: previous.calls + 2, prompts: previous.prompts + 3 });
      }
      if (mode !== "none") {
        // A failing local observation cannot replace policy or change a strict receipt.
        const previous = { ...counts };
        const unregister = registerManagedMcpAudit(
          {
            emit() {
              throw new Error("local recorder unavailable");
            },
            async requireRecord() {
              throw new Error("strict receipt unavailable");
            },
          },
          () => undefined,
          () => undefined,
          mode,
        );
        try {
          assert.equal((await invoke("disabled")).code, "MCP_TOOL_DISABLED");
          if (mode === "async") {
            assert.equal((await invoke("ask", "deny")).code, "APPROVAL_DENIED");
            assert.equal((await invoke("ask")).ok, true);
            assert.deepEqual(counts, { calls: previous.calls + 1, prompts: previous.prompts + 2 });
          } else {
            await assert.rejects(invoke("allow"), /could not record/);
            assert.deepEqual(counts, previous);
          }
        } finally {
          unregister();
        }
      }
      // A change in recorder availability does not forget the first native attempt.
      assert.equal((await call("before"))?.block, true);
    });
  }
});

test("strict Gateway retains native attempt identity across service reload and recorder loss", async (t) => {
  for (const delivery of [undefined, "require_ack"] as const) {
    await t.test(delivery ?? "omitted", async (t) => {
      const { paths, openRevisionSink } = await runtimeAuditSinkFixture(t, () => 204);
      const initial = await openRevisionSink("rev_delivery", randomBytes(32).toString("base64url"));
      await initial.close();
      const managed = { enabled: true, config: { servers: { srv: { ask: "ask" } } } };
      const entries = { "oce-runtime-audit": { enabled: true }, "oce-managed-mcp-policy": managed };
      const { service, call, before } = await registeredDelivery(t, delivery, paths, { entries });
      const mcpWithoutCallId = () =>
        before({ toolName: "srv_ask" }, { sessionId: "session", runId: "run" });
      service.start();
      assert.equal(await call("original"), undefined);
      assert.equal(await mcpWithoutCallId(), undefined);
      await service.stop();
      assert.equal((await call("stopped"))?.block, true);
      const reloaded = { ...entries, "oce-managed-mcp-policy": { ...managed, enabled: false } };
      service.start({ config: { plugins: { entries: reloaded } } });
      assert.equal(
        (await mcpWithoutCallId())?.block,
        true,
        "the reloaded policy no longer owns this tool",
      );
      assert.equal((await call("original"))?.block, true);
      assert.equal(await call("different"), undefined);
      await service.stop();
      await rename(paths.destinationFile, paths.destinationFile + ".held");
      service.start();
      assert.equal((await call("unavailable"))?.block, true);
      await service.stop();
      await rename(paths.destinationFile + ".held", paths.destinationFile);
      service.start();
      assert.equal((await call("different"))?.block, true);
      assert.equal(await call("after-recovery"), undefined);
      await service.stop();
      const next = await openRevisionSink("rev_next", randomBytes(32).toString("base64url"));
      await next.close();
      if (delivery === undefined) {
        service.start();
        assert.equal(await call("original"), undefined, "a different revision owns its attempts");
      } else {
        assert.throws(() => service.start(), /does not match the deployed revision/);
        assert.equal((await call("wrong-revision"))?.block, true);
      }
    });
  }
});

test("tool delivery with the HTTPS receipt withheld preserves effects and evidence", async (t) => {
  for (const mode of ["require_ack", "async", "none"] as const) {
    await t.test(mode, async (t) => {
      const rows: Record<string, unknown>[] = [];
      const held = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const { paths, queue, openRevisionSink } = await runtimeAuditSinkFixture(
        t,
        async (_path, row) => {
          rows.push(row);
          if (mode !== "require_ack" || row.action === "openclaw.runtime.tool_attempt.admitted") {
            held.resolve();
            await release.promise;
          }
          // The strict sender cannot distinguish a lost reply after receipt from a failed write.
          if (mode === "require_ack" && row.action === "openclaw.runtime.tool_attempt.admitted") {
            return null;
          }
          return 204;
        },
      );
      t.after(() => release.resolve());
      const initial = await openRevisionSink("rev_delivery", randomBytes(32).toString("base64url"));
      await initial.close();
      const { service, observeTurn, observeArguments, native, call, invoke, counts } =
        await registeredDelivery(t, mode, paths);
      service.start();
      let allowed = 0;
      const run = async () => {
        if (!(await call("attempt"))?.block) {
          allowed++;
          for (const phase of ["attempt_started", "attempt_completed"]) {
            native({
              sessionId: "session",
              runId: "run",
              data: {
                name: "read",
                toolCallId: "call",
                attemptId: "attempt",
                phase,
                outcome: "succeeded",
              },
            });
          }
        }
      };
      if (mode !== "require_ack") {
        observeTurn();
        observeArguments();
      }
      const gateway = run();
      const mcp = invoke("ask");
      await within(held.promise, "no request reached the collector");
      assert.equal((await call("attempt"))?.block, true);
      if (mode === "require_ack") {
        assert.equal(allowed, 0);
        assert.equal(counts.calls, 0);
        release.resolve();
        await Promise.all([gateway, assert.rejects(mcp, /could not record/)]);
        assert.equal(allowed, 0);
        assert.equal(counts.calls, 0);
      } else {
        await within(Promise.all([gateway, mcp]), "eligible tools waited for the held receipt");
        assert.equal(allowed, 1);
        assert.deepEqual(counts, { calls: 1, prompts: 1 });
        const queued = queue.readRows().map(({ eventId }) => eventId);
        assert.equal(rows.length, 1);
        assert.equal(rows[0]?.action, "openclaw.runtime.session.started");
        release.resolve();
        await waitUntil(
          "the exact queued observations to drain",
          () => queue.readRows().length === 0,
        );
        assert.deepEqual(
          rows.map((row) => row.eventId),
          queued,
        );
        assert.equal(
          rows.some((row) => row.action === "openclaw.runtime.tool_attempt.admitted"),
          false,
        );
        const turnActions = [
          "openclaw.runtime.session.started",
          "openclaw.runtime.turn.started",
          "openclaw.runtime.model_call.started",
        ];
        if (mode === "none") {
          assert.deepEqual(
            rows.map((row) => row.action),
            turnActions,
          );
        } else {
          assert.deepEqual(
            rows.slice(0, 3).map((row) => row.action),
            turnActions,
          );
          assert.ok(rows.some((row) => row.action === "openclaw.runtime.tool_content.linked"));
          assert.deepEqual(
            rows.filter((row) => row.observedBy === "managed_mcp").map((row) => row.action),
            [
              "openclaw.runtime.tool_call.requested",
              "openclaw.runtime.policy.decided",
              "openclaw.runtime.approval.requested",
              "openclaw.runtime.approval.resolved",
              "agent.tool_attempt.authorized",
              "openclaw.runtime.tool_attempt.started",
              "openclaw.runtime.tool_attempt.completed",
            ],
          );
          const managedAttempts = rows.filter(
            (row) => row.observedBy === "managed_mcp" && row.attemptId !== undefined,
          );
          assert.equal(managedAttempts.length, 3);
          assert.equal(new Set(managedAttempts.map((row) => row.attemptId)).size, 1);
          assert.ok(
            rows.some((row) => row.policy === "gateway_tool_audit" && row.decision === "allow"),
          );
          assert.deepEqual(
            rows
              .filter(
                (row) =>
                  row.observedBy === "runtime" && String(row.action).includes("tool_attempt."),
              )
              .map((row) => row.action),
            ["openclaw.runtime.tool_attempt.started", "openclaw.runtime.tool_attempt.completed"],
          );
        }
        assert.equal(counts.calls, 1);
      }
    });
  }
});

test("a full async queue reports a gap without retrying or refusing the tool", async (t) => {
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const { paths, queue, openRevisionSink } = await runtimeAuditSinkFixture(t, async () => {
    held.resolve();
    await release.promise;
    return 503;
  });
  t.after(() => release.resolve());
  const token = randomBytes(32).toString("base64url");
  const initial = await openRevisionSink("rev_delivery", token);
  await initial.close();
  queue.forRevision("rev_delivery", token).seedRows("full", 256);
  const warnings: string[] = [];
  const capture = (warning: Error) => {
    warnings.push(warning.message);
  };
  process.on("warning", capture);
  t.after(() => {
    process.off("warning", capture);
  });
  const { service, call, invoke, counts } = await registeredDelivery(t, "async", paths);
  service.start();
  await within(held.promise, "expected the full queue to start draining");
  assert.equal(await call("attempt"), undefined);
  assert.equal((await invoke("ask")).ok, true);
  assert.deepEqual(counts, { calls: 1, prompts: 1 });
  assert.equal(queue.readRows().length, 256);
  await waitUntil("a visible gap warning", () =>
    warnings.some((message) => message.includes("record is missing")),
  );
  release.resolve();
});

test("a successor replays the original async tool events without invoking the node again", async (t) => {
  const replayed: Record<string, unknown>[] = [];
  const { paths, queue, openRevisionSink } = await runtimeAuditSinkFixture(t, (path, row) => {
    if (path?.endsWith("/replay")) {
      replayed.push(JSON.parse(String(row.body)) as Record<string, unknown>);
      return 204;
    }
    return 503;
  });
  const initial = await openRevisionSink("rev_delivery", randomBytes(32).toString("base64url"));
  await initial.close();
  const { service, invoke, counts } = await registeredDelivery(t, "async", paths);
  service.start();
  assert.equal((await invoke("allow")).ok, true);
  await service.stop();
  const original = queue.readRows().map((row) => row.eventId);
  assert.equal(original.length, 5);
  await openRevisionSink("rev_successor", randomBytes(32).toString("base64url"));
  await waitUntil(
    "signed replay of the original tool records",
    () => queue.readRows().length === 0,
  );
  assert.deepEqual(
    replayed.map((row) => row.eventId),
    original,
  );
  assert.equal(replayed.filter((row) => row.action === "agent.tool_attempt.authorized").length, 1);
  assert.deepEqual(counts, { calls: 1, prompts: 0 });
});

test("managed MCP policy covers allow, deny, thrown invoke, outcomes, fail-closed missing ctx.config, and plugins.allow exclusion", async (t) => {
  type Policy = {
    allowLocalMcpTool(input: Record<string, unknown>): boolean;
    handle(ctx: Record<string, unknown>): Promise<Record<string, unknown>>;
  };
  const registerPolicy = (apiConfig?: Record<string, unknown>) => {
    let registered!: Policy;
    managedMcpPolicyPlugin.register({
      config: apiConfig,
      registerNodeInvokePolicy(policy: Policy) {
        registered = policy;
      },
    });
    return registered;
  };
  const auditEnabled = { plugins: { entries: { "oce-runtime-audit": { enabled: true } } } };
  const pluginConfig = {
    nodeId: "node-1",
    servers: { srv: { ok_tool: "allow", blocked_tool: "deny" } },
  };

  // Without a registered recorder, missing ctx.config must still fail closed when api.config enables audit.
  const failClosedPolicy = registerPolicy(auditEnabled);
  assert.equal(
    failClosedPolicy.allowLocalMcpTool({
      nodeId: "node-1",
      server: "srv",
      tool: "ok_tool",
      pluginConfig,
    }),
    false,
  );
  assert.deepEqual(
    await failClosedPolicy.handle({
      nodeId: "node-1",
      params: { server: "srv", tool: "ok_tool" },
      pluginConfig,
      invokeNode: async () => assert.fail("must not invoke when audit recorder is absent"),
    }),
    {
      ok: false,
      code: "AUDIT_UNAVAILABLE",
      message: "The managed tool audit recorder is unavailable.",
    },
  );

  // With recorder active, cover allow (succeeded, isError -> failed, missing content -> unknown, throw -> unknown) and deny.
  const events: Record<string, unknown>[] = [];
  const sink = {
    source: "openclaw",
    emit(event: Record<string, unknown>) {
      events.push(event);
    },
    async requireRecord(event: Record<string, unknown>) {
      events.push(event);
    },
  };
  const release = registerManagedMcpAudit(
    sink,
    () => undefined,
    () => undefined,
  );
  t.after(release);

  const denied = await failClosedPolicy.handle({
    nodeId: "node-1",
    params: { server: "srv", tool: "blocked_tool" },
    pluginConfig,
    invokeNode: async () => assert.fail("denied tool must not invoke"),
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.code, "MCP_TOOL_DISABLED");
  assert.deepEqual(
    events.map(({ action, toolName, decision }) => [action, toolName, decision]),
    [
      ["openclaw.runtime.tool_call.requested", "mcp.tools.call.v1", undefined],
      ["openclaw.runtime.policy.decided", "mcp.tools.call.v1", "deny"],
    ],
  );

  for (const [reply, expectedOutcome] of [
    [{ ok: true, payload: { content: [{ type: "text", text: "ok" }] } }, "succeeded"],
    [{ ok: true, payload: { isError: true, content: [] } }, "failed"],
    [{ ok: true, payload: {} }, "unknown"],
    [{ ok: false, message: "lost" }, "unknown"],
  ] as const) {
    events.length = 0;
    const response = await failClosedPolicy.handle({
      nodeId: "node-1",
      params: { server: "srv", tool: "ok_tool" },
      pluginConfig,
      invokeNode: async () => reply,
    });
    assert.deepEqual(response, reply);
    assert.equal(
      events.find((e) => e.action === "openclaw.runtime.policy.decided")?.decision,
      "allow",
    );
    assert.equal(
      events.find((e) => e.action === "openclaw.runtime.tool_attempt.completed")?.outcome,
      expectedOutcome,
    );
  }

  // An invoke() throw still records tool_attempt.completed with outcome: "unknown" and rethrows.
  events.length = 0;
  await assert.rejects(
    failClosedPolicy.handle({
      nodeId: "node-1",
      params: { server: "srv", tool: "ok_tool" },
      pluginConfig,
      invokeNode: async () => {
        throw new Error("transport exploded");
      },
    }),
    /transport exploded/,
  );
  assert.equal(
    events.find((e) => e.action === "openclaw.runtime.tool_attempt.completed")?.outcome,
    "unknown",
  );

  const { openRevisionSink, paths } = await runtimeAuditSinkFixture(t, () => 204);
  const initSink = await openRevisionSink("rev_mcp_allow", randomBytes(32).toString("base64url"));
  await initSink.close();
  const runBeforeHook = async (allow: string[], toolName: string) => {
    const { service, before } = await registeredDelivery(t, undefined, paths, {
      allow,
      entries: {
        "oce-runtime-audit": { enabled: true },
        "oce-managed-mcp-policy": { enabled: true, config: pluginConfig },
      },
    });
    service.start();
    try {
      // Missing toolCallId fails closed only when the tool is not managed by MCP.
      return await before({ toolName }, { sessionId: "s1", runId: "r1" });
    } finally {
      await service.stop();
    }
  };
  // When allowed via plugins.allow, "allow" tool skips gateway before_tool_call, "deny" tool does NOT skip.
  assert.equal(
    await runBeforeHook(["oce-runtime-audit", "oce-managed-mcp-policy"], "srv_ok_tool"),
    undefined,
  );
  assert.equal(
    (
      (await runBeforeHook(["oce-runtime-audit", "oce-managed-mcp-policy"], "srv_blocked_tool")) as
        { block?: boolean } | undefined
    )?.block,
    true,
  );
  // When oce-managed-mcp-policy is excluded from plugins.allow, even "allow" tool is NOT skipped.
  assert.equal(
    ((await runBeforeHook(["oce-runtime-audit"], "srv_ok_tool")) as { block?: boolean } | undefined)
      ?.block,
    true,
  );
});

test("openclaw attempt subscriber tracks all three model APIs, suppresses ambiguous traceparents, and emits once per request", async (t) => {
  const diagnosticModuleUrl = `data:text/javascript,${encodeURIComponent(`
    export function formatDiagnosticTraceparent(trace) {
      if (!trace || typeof trace.traceId !== "string" || typeof trace.spanId !== "string") {
        return undefined;
      }
      if (!/^[a-f0-9]{32}$/.test(trace.traceId) || !/^[a-f0-9]{16}$/.test(trace.spanId)) {
        return undefined;
      }
      const flags = typeof trace.traceFlags === "string" && /^[a-f0-9]{2}$/.test(trace.traceFlags)
        ? trace.traceFlags
        : "01";
      return "00-" + trace.traceId + "-" + trace.spanId + "-" + flags;
    }
  `)}`;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "openclaw/plugin-sdk/diagnostic-runtime") {
        return { url: diagnosticModuleUrl, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });
  t.after(() => hooks.deregister());

  const openclawUrl = new URL(
    "../../deploy/runtime/managed-runtime-audit/openclaw.mjs?traceparent-test",
    import.meta.url,
  ).href;
  const { subscribeOpenClawAttempts } = await import(openclawUrl);
  const events: Record<string, unknown>[] = [];
  const subscriber = subscribeOpenClawAttempts((event: Record<string, unknown>) =>
    events.push(event),
  );
  t.after(() => subscriber.close());

  const created = channel("undici:request:create");
  const received = channel("undici:request:headers");
  const failed = channel("undici:request:error");
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

  const traceFor = (byte: string) => ({
    traceId: byte.repeat(32),
    spanId: byte.repeat(16),
    traceFlags: "01",
  });
  const traceparentFor = (byte: string) => `00-${byte.repeat(32)}-${byte.repeat(16)}-01`;

  const responsesFields = {
    sessionId: "sess-1",
    turnId: "turn-1",
    modelCallId: "call-responses",
    provider: "openai",
    model: "gpt-4.1",
  };
  const completionsFields = {
    sessionId: "sess-1",
    turnId: "turn-1",
    modelCallId: "call-completions",
    provider: "compatible",
    model: "gpt-4.1",
  };
  const messagesFields = {
    sessionId: "sess-1",
    turnId: "turn-1",
    modelCallId: "call-messages",
    provider: "anthropic",
    model: "claude-sonnet-4-5",
  };

  subscriber.model(responsesFields, traceFor("a"), true, "openai-responses");
  subscriber.model(completionsFields, traceFor("b"), true, "openai-completions");
  subscriber.model(messagesFields, traceFor("c"), true, "anthropic-messages");

  // 1. /responses with query string: headers followed by stream error emits ONLY the HTTP status once.
  const reqResponses = {
    method: "POST",
    path: "/v1/responses?stream=true",
    headers: ["TraceParent", traceparentFor("a")],
  };
  created.publish({ request: reqResponses });
  received.publish({ request: reqResponses, response: { statusCode: 200 } });
  failed.publish({
    request: reqResponses,
    error: new Error("late stream error"),
  });

  // 2. /chat/completions: HTTP 503 then retry HTTP 200 increments attempt 1 -> 2.
  const reqComp1 = {
    method: "POST",
    path: "/v1/chat/completions",
    headers: ["traceparent", traceparentFor("b")],
  };
  const reqComp2 = {
    method: "POST",
    path: "/v1/chat/completions",
    headers: ["traceparent", traceparentFor("b")],
  };
  created.publish({ request: reqComp1 });
  received.publish({ request: reqComp1, response: { statusCode: 503 } });
  created.publish({ request: reqComp2 });
  received.publish({ request: reqComp2, response: { statusCode: 200 } });

  // 3. /messages: transport error before headers emits failureCode TRANSPORT_ERROR.
  const reqMessages = {
    method: "POST",
    path: "/v1/messages",
    headers: ["traceparent", traceparentFor("c")],
  };
  created.publish({ request: reqMessages });
  failed.publish({ request: reqMessages, error: new Error("ECONNRESET") });

  // 4. Duplicate traceparent across two concurrent model calls suppresses tracking as ambiguous.
  const ambiguousTrace = traceFor("d");
  subscriber.model(
    { ...responsesFields, modelCallId: "call-ambiguous-1" },
    ambiguousTrace,
    true,
    "openai-responses",
  );
  subscriber.model(
    { ...responsesFields, modelCallId: "call-ambiguous-2" },
    ambiguousTrace,
    true,
    "openai-responses",
  );
  const reqAmbiguous = {
    method: "POST",
    path: "/v1/responses",
    headers: ["traceparent", traceparentFor("d")],
  };
  created.publish({ request: reqAmbiguous });
  received.publish({ request: reqAmbiguous, response: { statusCode: 200 } });

  // 5. Duplicate traceparent headers on one request, wrong path, or ended call are ignored.
  const reqDupHeader = {
    method: "POST",
    path: "/v1/responses",
    headers: ["traceparent", traceparentFor("a"), "traceparent", traceparentFor("a")],
  };
  created.publish({ request: reqDupHeader });
  received.publish({ request: reqDupHeader, response: { statusCode: 200 } });
  subscriber.model(responsesFields, traceFor("a"), false, "openai-responses");
  const reqAfterEnd = {
    method: "POST",
    path: "/v1/responses",
    headers: ["traceparent", traceparentFor("a")],
  };
  created.publish({ request: reqAfterEnd });
  received.publish({ request: reqAfterEnd, response: { statusCode: 200 } });

  await flush();
  assert.equal(events.length, 4);
  assert.deepEqual(
    events.map(({ modelCallId, attempt, httpStatus, failureCode, modelAttemptId }) => ({
      modelCallId,
      attempt,
      httpStatus,
      failureCode,
      modelAttemptId,
    })),
    [
      {
        modelCallId: "call-responses",
        attempt: 1,
        httpStatus: 200,
        failureCode: undefined,
        modelAttemptId: createHash("sha256")
          .update(`${traceparentFor("a")}:1`)
          .digest("hex"),
      },
      {
        modelCallId: "call-completions",
        attempt: 1,
        httpStatus: 503,
        failureCode: undefined,
        modelAttemptId: createHash("sha256")
          .update(`${traceparentFor("b")}:1`)
          .digest("hex"),
      },
      {
        modelCallId: "call-completions",
        attempt: 2,
        httpStatus: 200,
        failureCode: undefined,
        modelAttemptId: createHash("sha256")
          .update(`${traceparentFor("b")}:2`)
          .digest("hex"),
      },
      {
        modelCallId: "call-messages",
        attempt: 1,
        httpStatus: undefined,
        failureCode: "TRANSPORT_ERROR",
        modelAttemptId: createHash("sha256")
          .update(`${traceparentFor("c")}:1`)
          .digest("hex"),
      },
    ],
  );
});

test("audit message lookup validates user and toolLink projections, truncation rules, and concurrency cap", async (t) => {
  const revision = {
    id: `rev_${randomUUID()}`,
    namespaceId: `ns_${randomUUID()}`,
    agentId: `agt_${randomUUID()}`,
    compute: { id: "k8s-test", implementation: "kubernetes" },
  } as unknown as AgentRevision;
  const expectedPath = auditMessageRoute(revision);
  const sessionId = "sess-audit-msg";
  const turnId = "turn-audit-msg";
  const messageId = "msg-audit-1";

  const userMessage = {
    role: "user",
    content: "hello from user",
    __openclaw: { id: messageId, runId: turnId },
  };
  const peer = await startAuditTranscriptPeer(t, {
    gatewayKey: "gateway-audit-key",
    sessionId,
    sessionKey: "agent:main:audit",
    expectedPath,
    onMessageGet: () => ({ ok: true, message: userMessage }),
  });

  const computeDriver = {
    id: "k8s-test",
    implementation: "kubernetes",
    getGatewayEndpoint: () => peer.endpoint,
  } as unknown as ComputeDriver;
  const read = (toolLink?: Parameters<typeof readAgentAuditMessage>[0]["toolLink"]) =>
    readAgentAuditMessage({
      computeDriver,
      revision,
      gatewayApiKey: async () => "gateway-audit-key",
      sessionId,
      turnId,
      messageId,
      toolLink,
    });

  // Valid user message succeeds.
  assert.deepEqual(await read(), { role: "user", text: "hello from user" });

  // Non-user roles, truncated flag, runId mismatch, and oversized UTF-8 text all return undefined.
  const oversizedUtf8 = "é".repeat(Math.floor(AGENT_AUDIT_MESSAGE_BYTES / 2) + 1);
  assert.ok(oversizedUtf8.length <= AGENT_AUDIT_MESSAGE_BYTES);
  assert.ok(Buffer.byteLength(oversizedUtf8) > AGENT_AUDIT_MESSAGE_BYTES);
  const rejectedMessages = [
    ["assistant role", { ...userMessage, role: "assistant" }],
    ["system role", { ...userMessage, role: "system" }],
    [
      "truncated message",
      {
        ...userMessage,
        __openclaw: { ...userMessage.__openclaw, truncated: true },
      },
    ],
    ["oversized UTF-8 text", { ...userMessage, content: oversizedUtf8 }],
    [
      "runId mismatch",
      {
        ...userMessage,
        __openclaw: { ...userMessage.__openclaw, runId: "other-turn" },
      },
    ],
  ] as const;
  for (const [label, message] of rejectedMessages) {
    peer.setMessageHandler(() => ({ ok: true, message }));
    assert.equal(await read(), undefined, `expected ${label} to be rejected`);
  }

  // Tool links allow __openclaw.truncated: true (sibling text/diff truncation), normalize Codex names,
  // and still reject duplicate toolCall IDs and runId mismatches.
  const argLink = {
    agentRevisionId: revision.id,
    runtimeSource: "codex" as const,
    sessionId,
    turnId,
    toolCallId: "call-1",
    toolName: "exec",
    observedBy: "runtime" as const,
    transcriptMessageId: messageId,
    contentKind: "arguments" as const,
  };
  for (const rawName of ["bash", "exec_command"]) {
    peer.setMessageHandler(() => ({
      ok: true,
      message: {
        role: "assistant",
        __openclaw: { id: messageId, runId: turnId, truncated: true },
        content: [
          {
            type: "toolCall",
            id: "call-1",
            name: rawName,
            arguments: { command: "/usr/bin/bash -c 'cat notes.txt'", cwd: "/work" },
          },
        ],
      },
    }));
    assert.deepEqual(await read(argLink), {
      role: "assistant",
      arguments: { command: "/usr/bin/bash -c 'cat notes.txt'", cwd: "/work" },
    });
  }
  const duplicateBlock = {
    type: "toolCall",
    id: "call-1",
    name: "bash",
    arguments: { command: "ls" },
  };
  for (const badToolMsg of [
    {
      role: "assistant",
      __openclaw: { id: messageId, runId: turnId },
      content: [duplicateBlock, duplicateBlock],
    },
    {
      role: "assistant",
      __openclaw: { id: messageId, runId: "other-turn" },
      content: [duplicateBlock],
    },
  ]) {
    peer.setMessageHandler(() => ({ ok: true, message: badToolMsg }));
    assert.equal(await read(argLink), undefined);
  }
  peer.setMessageHandler(() => ({
    ok: true,
    message: {
      role: "toolResult",
      toolCallId: "call-1",
      toolName: "exec_command",
      __openclaw: { id: messageId, runId: turnId, truncated: true },
      details: {
        approvalReviews: [
          { id: "rev-1", label: "Guardian", status: "denied", rationale: "Protected path." },
        ],
      },
    },
  }));
  assert.deepEqual(
    await read({
      ...argLink,
      contentKind: "classifierReason",
      approvalId: "rev-1",
      reviewStatus: "denied",
    }),
    { role: "toolResult", classifierReason: "Protected path." },
  );

  // Concurrency cap: 4 concurrent lookups are admitted, the 5th fails closed immediately.
  let arrived = 0;
  const allFourArrived = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  peer.setMessageHandler(async () => {
    arrived += 1;
    if (arrived === 4) {
      allFourArrived.resolve();
    }
    await release.promise;
    return { ok: true, message: { ...userMessage, content: "concurrent ok" } };
  });
  const inFlight = [read(), read(), read(), read()];
  const results = Promise.all(inFlight);
  void results.catch(allFourArrived.reject);
  try {
    await within(
      allFourArrived.promise,
      "waiting for four concurrent audit message lookups",
      10_000,
    );
    const callsBeforeFifth = peer.fetched.length;
    await assert.rejects(read(), DependencyUnavailableError);
    assert.equal(
      peer.fetched.length,
      callsBeforeFifth,
      "5th concurrent read must be rejected before contacting the Gateway",
    );
  } finally {
    release.resolve();
    await Promise.allSettled(inFlight);
  }
  assert.deepEqual(
    await results,
    Array.from({ length: 4 }, () => ({ role: "user", text: "concurrent ok" })),
  );
  // Active count returns to 0 after completion so subsequent reads succeed.
  assert.deepEqual(await read(), { role: "user", text: "concurrent ok" });
});

function deliveryEvent(id: string): AuditEvent {
  return {
    id,
    installationId: "ins_test",
    occurredAt: new Date().toISOString(),
    kind: "mutation",
    actorId: "unresolved",
    action: "agent.test",
    resource: { kind: "installation", id: "ins_test" },
    outcome: "success",
  };
}

test("audit shutdown bounds an active writer and never retries after closure", async () => {
  let rejectWrite: ((error: Error) => void) | undefined;
  let attempts = 0;
  let aborted = false;
  const queue = new BackgroundAuditDelivery({
    maxEvents: 2,
    retryDelayMs: 5,
    write: async (_event, signal) => {
      attempts++;
      signal.addEventListener("abort", () => {
        aborted = true;
      });
      await new Promise<void>((_resolve, reject) => {
        rejectWrite = reject;
      });
    },
  });
  queue.enqueue(deliveryEvent("active"));
  queue.enqueue(deliveryEvent("queued"));
  queue.enqueue(deliveryEvent("overflow"));
  await queue.close(25);
  assert.equal(aborted, true);
  assert.equal(queue.health().lostEvents, 2);
  assert.equal(queue.health().unconfirmedEvents, 1);
  assert.equal(queue.health().queuedEvents, 0);
  assert.equal(queue.health().queuedBytes, 0);
  rejectWrite?.(new Error("late rejection"));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(attempts, 1);
});

test("audit gaps distinguish rejected writes from uncertain acknowledgements and reset incident details", async () => {
  const written: AuditEvent[] = [];
  const queue = new BackgroundAuditDelivery({
    maxAttempts: 1,
    write: async (event) => {
      if (event.id === "uncertain") {
        throw new AuditWriteFailure("AUDIT_COMMIT_UNCONFIRMED", "unconfirmed");
      }
      if (event.id === "rejected") {
        throw new AuditWriteFailure("AUDIT_CAPACITY_EXCEEDED", "rejected");
      }
      written.push(event);
    },
  });
  queue.enqueue(deliveryEvent("uncertain"));
  await waitFor("unconfirmed audit write", () =>
    queue.health().unconfirmedEvents === 1 ? true : undefined,
  );
  queue.enqueue(deliveryEvent("recovery-1"));
  await waitFor("first incident", () =>
    written.filter((e) => e.action === "audit.collection_gap.observed").length === 1
      ? true
      : undefined,
  );
  queue.enqueue(deliveryEvent("rejected"));
  await waitFor("rejected audit write", () => (queue.health().lostEvents === 1 ? true : undefined));
  queue.enqueue(deliveryEvent("recovery-2"));
  await waitFor("second incident", () =>
    written.filter((e) => e.action === "audit.collection_gap.observed").length === 2
      ? true
      : undefined,
  );
  const [first, second] = written.filter((e) => e.action === "audit.collection_gap.observed");
  assert.equal(first?.details?.unconfirmedEventCount, 1);
  assert.equal(first?.details?.lostEventCount, undefined);
  assert.equal(first?.details?.countAccuracy, "unknown");
  assert.deepEqual(first?.details?.reasonCodes, ["AUDIT_COMMIT_UNCONFIRMED"]);
  assert.equal(second?.details?.lostEventCount, 1);
  assert.equal(second?.details?.unconfirmedEventCount, undefined);
  assert.equal(second?.details?.countAccuracy, "exact");
  assert.deepEqual(second?.details?.reasonCodes, ["AUDIT_CAPACITY_EXCEEDED"]);
  assert.ok(String(second?.details?.firstObservedAt) >= String(first?.details?.lastObservedAt));
  await queue.close();
});

test("a gap with a lost acknowledgement reuses the original evidence ID and payload", async () => {
  const gaps: AuditEvent[] = [];
  let gapAttempts = 0;
  const queue = new BackgroundAuditDelivery({
    maxAttempts: 1,
    write: async (event) => {
      if (event.action === "audit.collection_gap.observed") {
        gaps.push(event);
        if (++gapAttempts === 1) {
          throw new AuditWriteFailure("AUDIT_COMMIT_UNCONFIRMED", "unconfirmed");
        }
      }
    },
  });
  queue.recordLoss("AUDIT_QUEUE_FULL");
  queue.enqueue(deliveryEvent("recovery-first"));
  await waitFor("gap acknowledgement loss", () =>
    gaps.length === 1 && queue.health().queuedEvents === 0 ? true : undefined,
  );
  queue.enqueue(deliveryEvent("recovery-again"));
  await waitFor("gap redelivery", () => (gaps.length === 2 ? true : undefined));
  assert.deepEqual(
    gaps[1],
    gaps[0],
    "a committed gap must not gain a new ID or count the loss twice",
  );
  assert.equal(gaps[0]?.details?.lostEventCount, 1);
  await queue.close();
});

test("transaction-local audit overflow follows rollback, unknown commit, and confirmed commit", async () => {
  let commit: "ok" | "unknown" = "ok";
  const client = {
    async query(statement: string) {
      if (statement === "COMMIT" && commit === "unknown") {
        throw new Error("lost COMMIT reply");
      }
      return { rows: [], rowCount: 0, command: statement.split(" ")[0] };
    },
    release() {},
  };
  const state = new PostgresPlatformState({ connect: async () => client, end: async () => {} });
  const oversized = {
    ...deliveryEvent("oversized"),
    details: { marker: "x".repeat(8 * 1024 * 1024) },
  };
  await assert.rejects(
    state.transact(async (unit) => {
      await unit.audit.append(oversized);
      throw new Error("business rollback");
    }),
    /business rollback/,
  );
  assert.equal(
    state.auditDelivery.health().lostEvents,
    0,
    "rolled-back changes generate no exact loss",
  );
  commit = "unknown";
  await assert.rejects(
    state.transact((unit) => unit.audit.append(oversized)),
    /outcome is unknown/,
  );
  assert.equal(state.auditDelivery.health().lostEvents, 0);
  assert.equal(state.auditDelivery.health().unconfirmedEvents, 1);
  commit = "ok";
  await state.transact((unit) => unit.audit.append(oversized));
  assert.equal(
    state.auditDelivery.health().lostEvents,
    1,
    "a confirmed commit establishes the dropped observation",
  );
  await state.close();
});
