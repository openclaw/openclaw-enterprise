import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { chmod, copyFile, mkdir, rename, writeFile } from "node:fs/promises";
import { createServer as createHttpsServer } from "node:https";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { Check } from "typebox/value";
import { pathToFileURL } from "node:url";
import { readAgentAuditMessage } from "../../apps/controller/src/gateway/audit-message-client.ts";
import { auditMessageRoute } from "../../apps/controller/src/gateway/audit-message-route.ts";
import { prepareRuntimeAuditContent } from "../../packages/audit/src/protected-content.ts";
import {
  createOpenShellAuditDecoder,
  OpenShellAuditBatchError,
} from "../../apps/controller/src/http/openshell-network-audit.ts";
import {
  AuditEventFactory,
  AuditWriteFailure,
  BackgroundAuditDelivery,
  auditContentCipher,
  effectiveCapturePolicy,
  validateInstallationAuditCapturePolicy,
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
  AuditContentDescriptorSchema,
  InstallationAuditCapturePolicySchema,
  type AgentRevision,
  type AuditEvent,
  type ComputeDriver,
} from "../../packages/contracts/src/index.ts";
import {
  DependencyUnavailableError,
  PersistedStateInvalidError,
  PostgresPlatformState,
} from "../../packages/occ/src/index.ts";
import {
  postgresRuntimeEvidenceStore,
  projectAgentAuditRows,
} from "../../packages/occ/src/state/postgres-agent-audit.ts";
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
import { createTranscriptCapture } from "../../deploy/runtime/managed-runtime-audit/transcript-observations.mjs";
import { selfSigned } from "../helpers/certificates.ts";
import { setEnvironment } from "../helpers/environment.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.mjs";
import { syntheticCredentialUrl } from "../fixtures/synthetic-credential-url.mjs";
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

test("projection 6 checks the selected runtime evidence before returning generic fields", async () => {
  const scope = {
    installationId: `ins_${randomUUID()}`,
    namespaceId: `ns_${randomUUID()}`,
    agentId: `agt_${randomUUID()}`,
  };
  const selected = {
    id: `aud_${randomUUID()}`,
    occurredAt: new Date().toISOString(),
    kind: "runtime_activity",
    action: "agent.message.received",
    schemaVersion: "2",
    outcome: "success",
    source: "occ",
    content: [],
  };
  const agentRevisionId = `rev_${randomUUID()}`;
  const row = { ...selected, runtimeDetails: { agentRevisionId } };
  const store = postgresRuntimeEvidenceStore(scope, [row]);

  // A valid inline payload must not hide an action mismatch in the evidence store.
  const mismatched = postgresRuntimeEvidenceStore(scope, [
    { ...row, action: "openclaw.runtime.turn.started" },
  ]);
  await assert.rejects(projectAgentAuditRows(scope, [row], mismatched), PersistedStateInvalidError);
  await assert.rejects(
    projectAgentAuditRows({ ...scope, agentId: `agt_${randomUUID()}` }, [row], store),
    PersistedStateInvalidError,
  );
  const [event] = await projectAgentAuditRows(scope, [selected], store);
  assert.ok(event?.event === "agent_activity");
  assert.deepEqual(event.details, { agentRevisionId });
});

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
  ) =>
    | number
    | Promise<number | null>
    | {
        status: number;
        headers?: Record<string, string>;
        dropResponse?: boolean;
        holdResponse?: boolean;
      },
  capturePolicy: { version: string; enabled: boolean; maxItemBytes?: number } = {
    version: "off",
    enabled: false,
  },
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
        if (request.url === "/internal/runtime-audit/capture-policy") {
          response
            .writeHead(200, { "content-type": "application/json" })
            .end(JSON.stringify(capturePolicy));
          return;
        }
        const reply = await respond(request.url, body);
        if (reply === null) {
          response.destroy();
        } else if (typeof reply === "number") {
          response.writeHead(reply).end();
        } else if (reply.holdResponse) {
          return;
        } else if (reply.dropResponse) {
          response.destroy();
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

test("an unqualified result cannot be assigned when a tool call has two native attempts", async () => {
  const links: unknown[] = [];
  for (const timing of ["before", "after", "late"]) {
    const completed: unknown[] = [];
    const unavailable: unknown[] = [];
    const tracker = createToolAudit(
      {
        source: "openclaw",
        revisionId: "rev_tool_retry",
        async requireRecord() {
          assert.fail("async observation must not require admission");
        },
        emit(row) {
          if (row.action === "openclaw.runtime.tool_attempt.completed") {
            completed.push(row.attemptId);
          }
        },
        capture(row, items) {
          if (items.some((item) => item.kind === "tool_result" && item.available === false)) {
            unavailable.push(row.attemptId);
          }
        },
        emitWithContent(row, items) {
          links.push({
            action: row.action,
            attemptId: row.attemptId,
            toolCallId: row.toolCallId,
            value: items[0]?.value,
          });
        },
      },
      { delivery: "async" },
    );
    const scope = { sessionId: randomUUID(), runId: randomUUID(), toolCallId: randomUUID() };
    const tool = { toolName: "read", toolCallId: scope.toolCallId };
    const first = randomUUID();
    const second = randomUUID();
    const native = (attemptId: string, outcome?: "succeeded" | "failed") =>
      tracker.observeNativeTool({
        ...scope,
        stream: "exec_audit",
        ts: Date.now(),
        data: {
          phase: outcome ? "attempt_completed" : "attempt_started",
          name: "read",
          toolCallId: scope.toolCallId,
          attemptId,
          ...(outcome ? { outcome } : {}),
        },
      });
    const result = () => tracker.afterToolCall({ ...tool, result: "retry result" }, scope);
    assert.equal(await tracker.beforeToolCall(tool, scope), undefined);
    native(first);
    native(first, "failed");
    if (timing === "late") {
      result();
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    native(second);
    if (timing === "before") {
      result();
    }
    native(second, "succeeded");
    if (timing === "after") {
      result();
    }
    assert.deepEqual(completed, [first, second]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(
      unavailable,
      [first, second],
      "both attempts retain an honest unavailable descriptor",
    );
    assert.deepEqual(links.at(-1), {
      action: "agent.tool_call.result_observed",
      attemptId: undefined,
      toolCallId: scope.toolCallId,
      value: "retry result",
    });
  }
  assert.equal(links.length, 3, "each result is observed once at call granularity");
});

test("transcript capture fences reopened runs and excludes ambiguous linked input", () => {
  const held = new Map<string, unknown>();
  const emitted: { event: Record<string, unknown>; items: unknown }[] = [];
  let drops = 0;
  const capture = createTranscriptCapture({
    prepareCapture(items: unknown) {
      const id = randomUUID();
      held.set(id, items);
      return { id };
    },
    discardCapture(handle: { id: string }) {
      held.delete(handle.id);
    },
    emitPrepared(event: Record<string, unknown>, handle: { id: string }) {
      emitted.push({ event, items: held.get(handle.id) });
      held.delete(handle.id);
    },
    reportCaptureDrop() {
      drops++;
    },
  });
  const sessionId = randomUUID();
  const runId = randomUUID();
  const reply = (id: string) =>
    capture.update({
      target: { sessionId },
      runId,
      messageId: id,
      message: { role: "assistant", stopReason: "stop", content: id, __openclaw: { runId } },
    });
  capture.start(sessionId, runId);
  reply("failed-generation");
  capture.settle(sessionId, runId, "failed", "unknown");
  capture.start(sessionId, runId);
  capture.input(sessionId, runId, "ambiguous-user", { content: "must not publish" });
  capture.invalidateInput(sessionId, runId);
  reply("successful-generation");
  capture.settle(sessionId, runId, "succeeded", "multiple_inputs");
  capture.start(sessionId, runId);
  reply("failed-after-success");
  capture.settle(sessionId, runId, "failed", "unknown");
  assert.deepEqual(
    emitted.map(({ event }) => [event.action, event.messageId]),
    [["agent.message.saved", "successful-generation"]],
  );
  assert.equal(held.size, 0);
  const beforeEviction = drops;
  for (let i = 0; i < 65; i++) {
    capture.input(sessionId, randomUUID(), `question-${i}`, { content: "bounded" });
  }
  assert.equal(held.size, 64);
  assert.equal(drops, beforeEviction + 1, "forced eviction reports the lost question");
  capture.close();
});

test("runtime delivery removes credential values and private attachment locations", async (t) => {
  const maxItemBytes = 4096;
  const credentialUrl = (password: string) =>
    syntheticCredentialUrl({ username: "alice", password, host: "example.test" });
  const report = new URL("https://example.test/report");
  report.searchParams.set("access_token", "private-oauth");
  const deliveries: Record<string, unknown>[] = [];
  const { openRevisionSink } = await runtimeAuditSinkFixture(
    t,
    (path, body) => {
      if (path === "/internal/runtime-audit/content") {
        deliveries.push(body);
        return 202;
      }
      return 204;
    },
    { version: randomUUID(), enabled: true, maxItemBytes },
  );
  const sink = await openRevisionSink("rev_filtered", randomBytes(32).toString("base64url"));
  await waitUntil("runtime capture policy", () => sink.captureStatus()?.enabled === true);
  const transcript = createTranscriptCapture(sink);
  const sessionId = randomUUID();
  const runId = randomUUID();
  transcript.start(sessionId, runId);
  transcript.input(sessionId, runId, "question", {
    content: [
      {
        type: "text",
        text: 'Cookie: id=private-first; session=private-second\r\npassword="private \\"quoted\\" private-tail" visible',
      },
      {
        type: "text",
        text: JSON.stringify({
          line: JSON.stringify("password='head\\' private-tail'"),
          // Filtering the embedded assignment first used to erase @ and expose the prefix.
          link: "before " + credentialUrl("private-prefix-token='tail'") + " after",
          "API Key": "private-api",
          report: `see ${report} for details`,
          byUrl: {
            "https://example.test/report?token=private-key": 1,
            [report.href]: 3,
            public: 2,
          },
          attachment: { filename: "sample.bin", file: [65, 66, 67, 68], size: 4 },
        }),
      },
      { type: "file", filename: "report.pdf", mimeType: "application/pdf" },
      {
        type: "file",
        filename: "/private-dir/report.pdf",
        mimeType: "https://example.test/private-type",
      },
    ],
  });
  transcript.settle(sessionId, runId, "succeeded", "linked");
  await waitUntil("filtered transcript delivery", () => deliveries.length === 1);
  const wire = JSON.stringify(deliveries[0]?.items);
  assert.match(wire, /visible/u);
  assert.match(wire, /report\.pdf/u);
  assert.match(wire, /application\/pdf/u);
  assert.match(wire, /"filename":"sample\.bin"/u);
  assert.match(wire, /"size":4/u);
  assert.match(wire, /"file":\[\]/u);
  transcript.close();

  // The header shrinks enough to fit a leaked password. Cut inside it, before @,
  // and immediately after @, when the filter still cannot see the host.
  const tail = "\nvisible " + credentialUrl("private-password");
  for (const offset of [-2, 0, 1]) {
    const value = "Cookie: ".padEnd(maxItemBytes - tail.indexOf("@") - offset, "x") + tail;
    sink.capture({ action: "agent.tool_call.result_observed", eventId: randomUUID() }, [
      { kind: "tool_result", value },
    ]);
  }
  await waitUntil("bounded tool deliveries", () => deliveries.length === 4);
  assert.doesNotMatch(JSON.stringify(deliveries), /private|quoted/u);
  assert.match(wire, /before \[REDACTED\] after/u);
  assert.match(wire, /"API Key":"\[REDACTED\]"/u);
  assert.match(wire, /see \[REDACTED\] for details/u);
  assert.match(wire, /"byUrl":\{"public":2\}/u);
  for (const delivery of deliveries.slice(1)) {
    const item = JSON.stringify(delivery.items);
    assert.match(item, /visible/u);
    assert.match(item, /"partial":true/u);
    assert.match(item, /"redacted":true/u);
  }
  await sink.close();
});

test("an actively owned encrypted question survives a long turn under the runtime queue bounds", async (t) => {
  const deliveries: Record<string, unknown>[] = [];
  const { openRevisionSink } = await runtimeAuditSinkFixture(
    t,
    (path, body) => {
      if (path === "/internal/runtime-audit/content") {
        deliveries.push(body);
        return 202;
      }
      return 204;
    },
    { version: randomUUID(), enabled: true, maxItemBytes: 4096 },
  );
  const sink = await openRevisionSink("rev_long_turn", randomBytes(32).toString("base64url"));
  await waitUntil("initial runtime policy", () => sink.captureStatus()?.enabled === true);
  const transcript = createTranscriptCapture(sink);
  const sessionId = randomUUID();
  const runId = randomUUID();
  transcript.start(sessionId, runId);
  transcript.input(sessionId, runId, "question", { content: "long turn question" });
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  t.mock.timers.tick(31_000);
  const ticker = setInterval(() => t.mock.timers.tick(100), 100);
  t.after(() => clearInterval(ticker));
  assert.equal(sink.captureStatus(), undefined);
  await waitUntil(
    "policy refresh after thirty seconds",
    () => sink.captureStatus()?.enabled === true,
    { timeoutMs: 8_000 },
  );
  transcript.settle(sessionId, runId, "succeeded", "linked");
  await waitUntil("held question delivery", () => deliveries.length === 1);
  assert.deepEqual((deliveries[0]?.items as { kind: string; value: string }[])[0], {
    kind: "message_input",
    value: "long turn question",
  });
  clearInterval(ticker);
  t.mock.timers.reset();
  transcript.close();
  await sink.close();
});

test("runtime shutdown retries the same gap batch after its HTTPS acknowledgement is lost", async (t) => {
  const batches: Record<string, unknown>[] = [];
  const { openRevisionSink } = await runtimeAuditSinkFixture(
    t,
    (path, body) => {
      if (path === "/internal/runtime-audit/content-gap") {
        batches.push(body);
        return batches.length === 1 ? { status: 204, dropResponse: true } : 204;
      }
      return 204;
    },
    { version: randomUUID(), enabled: true, maxItemBytes: 4096 },
  );
  const sink = await openRevisionSink("rev_shutdown_gap", randomBytes(32).toString("base64url"));
  await waitUntil("initial runtime policy", () => sink.captureStatus()?.enabled === true);
  assert.ok(sink.prepareCapture([{ kind: "message_input", value: "never leave in a gap" }], true));
  const began = performance.now();
  await sink.close();
  assert.ok(performance.now() - began < 2000);
  assert.equal(batches.length, 2);
  assert.deepEqual(batches[0], batches[1]);
  assert.equal(batches[0]?.count, 1);
  assert.equal(batches[0]?.disposition, "lost");
  assert.match(String(batches[0]?.batchId), /^[a-f0-9-]{36}$/u);
  assert.doesNotMatch(JSON.stringify(batches), /never leave in a gap/u);
});

test("a singleton runtime-side content outage reports only its scoped event identity", async (t) => {
  const batches: Record<string, unknown>[] = [];
  let contentRequests = 0;
  const { openRevisionSink } = await runtimeAuditSinkFixture(
    t,
    (path, body) => {
      if (path === "/internal/runtime-audit/content") {
        contentRequests++;
        return 503;
      }
      if (path === "/internal/runtime-audit/content-gap") {
        batches.push(body);
      }
      return 204;
    },
    { version: randomUUID(), enabled: true, maxItemBytes: 4096 },
  );
  const sink = await openRevisionSink("rev_content_outage", randomBytes(32).toString("base64url"));
  await waitUntil("initial runtime policy", () => sink.captureStatus()?.enabled === true);
  const eventId = randomUUID();
  sink.capture({ action: "openclaw.runtime.tool_call.requested", eventId }, [
    { kind: "tool_arguments", value: { path: "/tmp/sensitive" } },
  ]);
  await waitUntil("first failed content request", () => contentRequests === 1);
  await sink.close();
  assert.equal(contentRequests, 3);
  assert.equal(batches.length, 1);
  assert.equal(batches[0]?.eventId, eventId);
  assert.equal(batches[0]?.count, 1);
  assert.doesNotMatch(JSON.stringify(batches), /sensitive/u);
});

test("lost HTTPS acknowledgements and interrupted in-flight shutdown report unconfirmed content", async (t) => {
  for (const interrupted of [false, true]) {
    const saved = new Set<string>();
    const batches: Record<string, unknown>[] = [];
    let requests = 0;
    const { openRevisionSink } = await runtimeAuditSinkFixture(
      t,
      (path, body) => {
        if (path === "/internal/runtime-audit/content") {
          requests++;
          saved.add(String((body.event as { eventId: string }).eventId));
          return interrupted
            ? { status: 202, holdResponse: true }
            : { status: 202, dropResponse: true };
        }
        if (path === "/internal/runtime-audit/content-gap") {
          batches.push(body);
        }
        return 204;
      },
      { version: randomUUID(), enabled: true, maxItemBytes: 4096 },
    );
    const sink = await openRevisionSink(
      `rev_uncertain_${interrupted}`,
      randomBytes(32).toString("base64url"),
    );
    await waitUntil("initial policy", () => sink.captureStatus()?.enabled === true);
    const eventId = randomUUID();
    sink.capture({ action: "openclaw.runtime.tool_call.requested", eventId }, [
      { kind: "tool_arguments", value: "saved once" },
    ]);
    await waitUntil("receiver acceptance without acknowledgement", () => requests >= 1);
    await sink.close();
    assert.equal(saved.size, 1);
    assert.equal(requests, interrupted ? 1 : 3);
    assert.equal(batches.length, 1);
    assert.equal(batches[0]?.eventId, eventId);
    assert.equal(batches[0]?.disposition, "unconfirmed");
    assert.equal(batches[0]?.count, 1);
  }
});

test("runtime preparation keeps a short prompt when model history exceeds the serialized budget", () => {
  const item = prepareRuntimeAuditContent(
    "model_request",
    { prompt: "short prompt", historyMessages: ["x".repeat(100000)] },
    128,
  );
  assert.ok(item);
  assert.equal((item.value as { prompt: string }).prompt, "short prompt");
  assert.equal(item.partial, true);
  assert.ok(Buffer.byteLength(JSON.stringify(item.value)) <= 128);
});

test("a full protected runtime queue rejects content before traversing model history", async (t) => {
  const { openRevisionSink } = await runtimeAuditSinkFixture(t, () => 503, {
    version: randomUUID(),
    enabled: true,
    maxItemBytes: 4096,
  });
  const sink = await openRevisionSink("rev_queue_preflight", randomBytes(32).toString("base64url"));
  await waitUntil("runtime capture policy", () => sink.captureStatus()?.enabled === true);
  const handles = [];
  for (let i = 0; i < 64; i++) {
    const handle = sink.prepareCapture([{ kind: "tool_result", value: "small" }]);
    assert.ok(handle);
    handles.push(handle);
  }
  let traversals = 0;
  const history = new Proxy(
    { text: "x".repeat(100000) },
    {
      ownKeys(target) {
        traversals++;
        return Reflect.ownKeys(target);
      },
    },
  );
  assert.equal(
    sink.prepareCapture([{ kind: "tool_result", value: { prompt: "short", history } }]),
    undefined,
  );
  assert.equal(traversals, 0);
  for (const handle of handles) {
    sink.discardCapture(handle);
  }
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
  const tools = createToolAudit(sink, {
    sessionFor: (runId) => (runId === "run_resolved" ? "ses_from_run" : undefined),
  });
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
    let transport;
    function create(_paths, delivery) { return transport = createAuditSink(paths, delivery); }
    export function capturing() { return transport?.captureStatus()?.enabled === true; }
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
  const hooksByName = new Map<string, typeof native & typeof before>();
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
      hooksByName.set(name, handler);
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
  const observeArguments = (
    tool: { name: string; arguments: Record<string, string> } = {
      name: "read",
      arguments: { path: "README.md" },
    },
  ) =>
    transcript({
      target: { sessionId: scope.sessionId },
      messageId: "assistant",
      runId: scope.runId,
      message: {
        role: "assistant",
        __openclaw: { runId: scope.runId },
        content: [{ type: "toolCall", id: "call", ...tool }],
      },
    });
  const { capturing } = (await import(sink)) as { capturing(): boolean };
  return {
    service,
    capturing,
    hooksByName,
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
        async (path, row) => {
          // Protected descriptors use their own endpoint and never acknowledge admission.
          if (path?.endsWith("/content")) {
            return 202;
          }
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

test("a queued response or timeout cannot release strict Gateway or MCP dispatch", async (t) => {
  for (const reply of ["queued", "timeout"] as const) {
    await t.test(reply, async (t) => {
      const admissions: unknown[] = [];
      const { paths, openRevisionSink } = await runtimeAuditSinkFixture(t, (path, row) => {
        if (path?.endsWith("/content")) {
          return 202;
        }
        if (row.action !== "openclaw.runtime.tool_attempt.admitted") {
          return 204;
        }
        admissions.push(row.observedBy);
        return reply === "queued" ? 202 : { status: 204, holdResponse: true };
      });
      const initial = await openRevisionSink("rev_delivery", randomBytes(32).toString("base64url"));
      await initial.close();
      // Omitted delivery on an already audited Gateway must remain strict.
      const { service, call, invoke, counts } = await registeredDelivery(t, undefined, paths);
      service.start();
      const [gateway] = await Promise.all([
        call("attempt"),
        assert.rejects(invoke("allow"), /could not record/),
      ]);
      assert.equal(gateway?.block, true);
      assert.equal(counts.calls, 0);
      assert.deepEqual(admissions.sort(), ["gateway_hook", "managed_mcp"]);
    });
  }
});

test("registered hooks preserve eligible protected content across a service restart", async (t) => {
  for (const mode of ["require_ack", "async", "none"] as const) {
    await t.test(mode, async (t) => {
      const facts: Record<string, unknown>[] = [];
      const content: {
        event: Record<string, unknown>;
        items: { kind: string; value?: unknown }[];
      }[] = [];
      const { paths, queue, openRevisionSink } = await runtimeAuditSinkFixture(
        t,
        (path, body) => {
          if (path?.endsWith("/content")) {
            content.push(body as (typeof content)[number]);
            return 202;
          }
          facts.push(body);
          return 204;
        },
        { version: randomUUID(), enabled: true, maxItemBytes: 4096 },
      );
      const initial = await openRevisionSink("rev_delivery", randomBytes(32).toString("base64url"));
      await initial.close();
      const registered = await registeredDelivery(t, mode, paths, {
        entries: {
          "oce-runtime-audit": { enabled: true, hooks: { allowConversationAccess: true } },
        },
      });
      const { service, capturing, hooksByName, before, observeArguments } = registered;
      const scope = { sessionId: "session", runId: "run" };
      const tool = {
        toolName: "read",
        toolCallId: "call",
        attemptId: "attempt",
        params: { path: "private-arguments" },
      };
      const model = { ...scope, provider: "openai", model: "fixture" };
      const toolCall = { type: "toolCall", arguments: tool.params };
      for (const restarted of [false, true]) {
        service.start();
        await waitUntil("the registered recorder to receive policy", capturing);
        const result = await before(tool, scope);
        if (restarted) {
          assert.equal(result?.block, true, "a restart must not release the same attempt");
        } else {
          assert.equal(result, undefined);
          observeArguments();
          hooksByName.get("after_tool_call")!({ ...tool, result: "private-result" }, scope);
        }
        hooksByName.get("message_sent")!(
          { content: "ordinary chat", success: true, messageId: randomUUID() },
          { channelId: "fixture", sessionKey: "channel:fixture" },
        );
        hooksByName.get("llm_input")!({
          ...model,
          prompt: "ordinary prompt",
          systemPrompt: "instructions",
          tools: [{ name: "private-tool" }],
          historyMessages: [{ role: "toolResult", content: "private-result" }],
        });
        hooksByName.get("llm_output")!({
          ...model,
          assistantTexts: ["ordinary answer", JSON.stringify(JSON.stringify(toolCall))],
          lastAssistant: { content: [toolCall] },
        });
        await waitUntil(
          "protected model observations from the attached recorder",
          () =>
            content.filter(({ event }) => event.action === "agent.model_response.observed")
              .length === (restarted ? 2 : 1) && queue.readRows().length === 0,
        );
        await service.stop();
      }
      const items = content.flatMap((row) => row.items);
      const requests = items.filter((item) => item.kind === "model_request");
      assert.equal(requests.length, 2);
      assert.match(JSON.stringify(requests), /ordinary prompt/u);
      assert.match(JSON.stringify(items), /ordinary answer/u);
      assert.deepEqual(
        items.filter((item) => item.kind === "message_output").map((item) => item.value),
        ["ordinary chat", "ordinary chat"],
      );
      if (mode === "none") {
        assert.deepEqual([...new Set(facts.map((row) => row.action))].sort(), [
          "agent.message.sent",
          "agent.model_input.observed",
          "agent.model_response.observed",
        ]);
        assert.deepEqual([...new Set(items.map((item) => item.kind))].sort(), [
          "message_output",
          "model_request",
          "model_response",
        ]);
        assert.doesNotMatch(
          JSON.stringify(content),
          /private-|historyMessages|lastAssistant|"tools"/u,
        );
      } else {
        assert.match(JSON.stringify(requests), /private-tool/u);
        assert.ok(
          items.some(
            (item) =>
              item.kind === "tool_arguments" &&
              JSON.stringify(item.value).includes("private-arguments"),
          ),
        );
        assert.ok(
          items.some((item) => item.kind === "tool_result" && item.value === "private-result"),
        );
        assert.equal(
          facts.filter((row) => row.action === "openclaw.runtime.tool_attempt.admitted").length,
          mode === "require_ack" ? 1 : 0,
        );
        assert.ok(
          !facts.some((row) => row.decision === "deny"),
          "a duplicate is not a policy denial",
        );
      }
    });
  }
});

test("dedicated worker calls without a Gateway hook follow tool delivery", async (t) => {
  setEnvironment(t, { OPENCLAW_NATIVE_WORKER_PROFILE: "dedicated-native" });
  for (const mode of ["async", "none"] as const) {
    await t.test(mode, async (t) => {
      const actions: unknown[] = [];
      const { paths, queue, openRevisionSink } = await runtimeAuditSinkFixture(t, (_path, row) => {
        actions.push(row.action);
        return 204;
      });
      const initial = await openRevisionSink("rev_delivery", randomBytes(32).toString("base64url"));
      await initial.close();
      const { service, native, observeArguments } = await registeredDelivery(t, mode, paths);
      service.start();

      // The worker relays its review and attempt without a Gateway admission.
      const scope = { sessionId: "session", runId: "run" };
      const call = { name: "exec", toolCallId: "call" };
      native({
        ...scope,
        data: {
          ...call,
          phase: "review",
          reviewId: "review",
          reviewTrigger: "allowlist-miss",
          decision: "allow-once",
        },
      });
      const attempt = { ...call, attemptId: "attempt" };
      native({ ...scope, data: { ...attempt, phase: "attempt_started" } });
      native({ ...scope, data: { ...attempt, phase: "attempt_completed", outcome: "succeeded" } });
      observeArguments({ name: "exec", arguments: { command: "cat README.md" } });

      // Wait for a later worker observation in both modes before checking for missing rows.
      channel("openclaw.worker.model").publish({
        ...scope,
        modelCallId: "model",
        provider: "openai",
        model: "gpt-4.1",
        stage: "started",
        occurredAtMs: Date.now(),
      });
      const model = "openclaw.runtime.model_call.started";
      await waitUntil(
        "worker observations to drain",
        () => actions.includes(model) && queue.readRows().length === 0,
      );
      assert.deepEqual(
        actions,
        mode === "none"
          ? [model]
          : [
              "openclaw.runtime.tool_call.requested",
              "openclaw.runtime.approval.resolved",
              "openclaw.runtime.tool_attempt.started",
              "openclaw.runtime.tool_attempt.completed",
              "openclaw.runtime.tool_content.linked",
              model,
            ],
      );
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
  const dispositions: Array<[string, string]> = [];
  const queue = new BackgroundAuditDelivery({
    onDisposition: (event, outcome) => dispositions.push([event.id, outcome]),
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
  queue.enqueue(deliveryEvent("after-close"));
  assert.deepEqual(dispositions, [
    ["overflow", "lost"],
    ["active", "unconfirmed"],
    ["queued", "lost"],
    ["after-close", "lost"],
  ]);
});

test("audit gaps distinguish rejected writes from uncertain acknowledgements and reset incident details", async () => {
  const written: AuditEvent[] = [];
  const uncertainId = `aud_${randomUUID()}`;
  const aggregatedIds = new Set([`aud_${randomUUID()}`, `aud_${randomUUID()}`]);
  const queue = new BackgroundAuditDelivery({
    maxAttempts: 1,
    write: async (event) => {
      if (event.id === uncertainId) {
        throw new AuditWriteFailure("AUDIT_COMMIT_UNCONFIRMED", "unconfirmed");
      }
      if (event.id === "rejected" || aggregatedIds.has(event.id)) {
        throw new AuditWriteFailure("AUDIT_CAPACITY_EXCEEDED", "rejected");
      }
      written.push(event);
    },
  });
  queue.enqueue(deliveryEvent(uncertainId));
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
  assert.equal(first?.details?.affectedEventId, uncertainId);
  assert.deepEqual(first?.details?.reasonCodes, ["AUDIT_COMMIT_UNCONFIRMED"]);
  assert.equal(second?.details?.lostEventCount, 1);
  assert.equal(second?.details?.unconfirmedEventCount, undefined);
  assert.equal(second?.details?.countAccuracy, "exact");
  assert.equal(second?.details?.affectedEventId, undefined, "arbitrary IDs must not be disclosed");
  assert.deepEqual(second?.details?.reasonCodes, ["AUDIT_CAPACITY_EXCEEDED"]);
  assert.ok(String(second?.details?.firstObservedAt) >= String(first?.details?.lastObservedAt));
  for (const id of aggregatedIds) {
    queue.enqueue(deliveryEvent(id));
  }
  await waitFor("two rejected writes", () => (queue.health().lostEvents === 3 ? true : undefined));
  queue.enqueue(deliveryEvent("recovery-3"));
  await waitFor("aggregate incident", () =>
    written.filter((e) => e.action === "audit.collection_gap.observed").length === 3
      ? true
      : undefined,
  );
  const aggregate = written.filter((e) => e.action === "audit.collection_gap.observed")[2];
  assert.equal(aggregate?.details?.lostEventCount, 2);
  assert.equal(aggregate?.details?.affectedEventId, undefined);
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
    gaps.length === 1 && queue.health().queuedEvents === 1 ? true : undefined,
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

test("gap-only failures back off independently while healthy events continue", async () => {
  const gaps: AuditEvent[] = [];
  const gapTimes: number[] = [];
  const healthy: string[] = [];
  let rejectGaps = true;
  const queue = new BackgroundAuditDelivery({
    retryDelayMs: 200,
    write: async (event) => {
      if (event.action === "audit.collection_gap.observed") {
        gaps.push(event);
        gapTimes.push(Date.now());
        if (rejectGaps) {
          throw new AuditWriteFailure("AUDIT_CAPACITY_EXCEEDED", "rejected");
        }
      } else {
        healthy.push(event.id);
      }
    },
  });
  queue.recordLoss("AUDIT_QUEUE_FULL");
  queue.enqueue(deliveryEvent("first"));
  await waitFor("first failed gap", () => (gaps.length === 1 ? true : undefined));
  for (let i = 0; i < 64; i++) {
    queue.enqueue(deliveryEvent(`healthy-${i}`));
  }
  await waitFor("healthy rows delivered", () => (healthy.length === 65 ? true : undefined));
  assert.ok(gaps.length <= 2, "gap retries must remain bounded while healthy rows proceed");
  if (gapTimes.length > 1) {
    assert.ok(gapTimes[1]! - gapTimes[0]! >= 190, "healthy rows cannot bypass gap backoff");
  }
  rejectGaps = false;
  const attemptsBeforeRecovery = gaps.length;
  await waitFor("gap timer recovery", () =>
    gaps.length > attemptsBeforeRecovery ? true : undefined,
  );
  assert.deepEqual(gaps.at(-1), gaps[0]);
  await queue.close();
});

test("oversized sealed sidecars preserve metadata without serializing content", async () => {
  const written: AuditEvent[] = [];
  const queue = new BackgroundAuditDelivery({
    maxBytes: 4096,
    write: async (event) => {
      written.push(event);
    },
  });
  const descriptor = (kind: "message_input" | "tool_result") => ({
    kind,
    status: "captured" as const,
    capturePolicyVersion: "v1",
    ref: randomUUID(),
  });
  const descriptors = [descriptor("message_input"), descriptor("tool_result")];
  const sidecars = descriptors.map((item) => ({
    descriptor: item,
    keyId: "key",
    sealed: "A".repeat(8_000_000),
    expiresAt: "2030-01-01T00:00:00.000Z",
    mediaType: "text/plain" as const,
    toJSON() {
      throw new Error("oversized sidecar must not be serialized");
    },
  }));
  queue.enqueue({ ...deliveryEvent("content-overflow"), content: descriptors }, sidecars);
  await queue.close();
  assert.deepEqual(
    written.find((event) => event.id === "content-overflow")?.content,
    descriptors.map(({ kind, capturePolicyVersion }) => ({
      kind,
      capturePolicyVersion,
      status: "unavailable",
    })),
  );
  assert.equal(queue.health().lostContentItems, 2);
  assert.equal(queue.health().lostEvents, 0);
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

test("protected audit content descriptors and opt-in policy require explicit, coherent state", () => {
  const policy = { enabled: false, allowNamespaceOverride: false, allowAuditDeletion: false };
  assert.equal(Check(InstallationAuditCapturePolicySchema, policy), true);
  assert.equal(Check(InstallationAuditCapturePolicySchema, { ...policy, enabled: true }), false);
  assert.equal(
    Check(InstallationAuditCapturePolicySchema, {
      ...policy,
      enabled: true,
      contentRetentionDays: 7,
      maxItemBytes: 65536,
      capacityBytes: 1048576,
    }),
    true,
  );
  assert.equal(
    Check(InstallationAuditCapturePolicySchema, { ...policy, prompts: true }),
    false,
    "content kinds cannot be enabled independently",
  );
  const descriptor = { kind: "tool_result", capturePolicyVersion: "policy-1", status: "captured" };
  assert.equal(Check(AuditContentDescriptorSchema, descriptor), false);
  assert.equal(Check(AuditContentDescriptorSchema, { ...descriptor, ref: randomUUID() }), true);
  assert.equal(Check(AuditContentDescriptorSchema, { ...descriptor, status: "disabled" }), true);
  assert.equal(
    Check(AuditContentDescriptorSchema, { ...descriptor, status: "disabled", ref: randomUUID() }),
    false,
  );
});

test("protected content stays off by default, respects the Installation ceiling, and seals credential-filtered content to its exact scope", () => {
  const cipher = auditContentCipher("test-only-secret-for-protected-audit-content-12345");
  const scope = {
    installationId: "ins_a",
    namespaceId: "ns_a",
    agentId: "agt_a",
    eventId: "aud_a",
  };
  const off = effectiveCapturePolicy();
  assert.deepEqual(cipher.protect(scope, "message_input", "private prompt", off), {
    descriptor: { kind: "message_input", status: "disabled", capturePolicyVersion: "off" },
  });
  const installation = {
    version: "install-1",
    policy: {
      enabled: true as const,
      allowNamespaceOverride: true,
      allowAuditDeletion: false,
      contentRetentionDays: 3,
      maxItemBytes: 1024,
      capacityBytes: 4096,
    },
  };
  assert.equal(
    effectiveCapturePolicy(installation, { version: "ns-1", policy: { enabled: false } }).enabled,
    false,
  );
  assert.equal(
    effectiveCapturePolicy(
      {
        version: "off-1",
        policy: { enabled: false, allowNamespaceOverride: true, allowAuditDeletion: false },
      },
      { version: "ns-1", policy: { enabled: true } },
    ).enabled,
    false,
  );
  const policy = effectiveCapturePolicy(installation);
  const protectedResult = cipher.protect(
    scope,
    "tool_result",
    { output: "hello", authorization: "Bearer abcdefghijklmnop", password: "test-secret" },
    policy,
    new Date("2026-01-01T00:00:00Z"),
  );
  assert.equal(protectedResult.descriptor.status, "redacted");
  assert.ok(protectedResult.payload);
  assert.equal(JSON.stringify(protectedResult).includes("test-secret"), false);
  assert.equal(protectedResult.payload.expiresAt, "2026-01-04T00:00:00.000Z");
  assert.deepEqual(JSON.parse(cipher.open(scope, protectedResult.payload)), {
    output: "hello",
    authorization: "[REDACTED]",
    password: "[REDACTED]",
  });
  assert.throws(() => cipher.open({ ...scope, agentId: "agt_other" }, protectedResult.payload!), {
    message: /authenticate data|bad decrypt/iu,
  });
  const attachment = cipher.protect(
    scope,
    "attachment_details",
    {
      filename: "document.pdf",
      size: 10,
      downloadUrl: "https://secret.example/token",
      bytes: "binary",
    },
    policy,
  );
  assert.ok(attachment.payload);
  assert.deepEqual(JSON.parse(cipher.open(scope, attachment.payload)), {
    filename: "document.pdf",
    size: 10,
  });
  const tiny = { ...policy, maxItemBytes: 5 };
  const truncated = cipher.protect(scope, "message_output", "hi 🌻 there", tiny);
  assert.equal(truncated.descriptor.status, "truncated");
  assert.ok(truncated.payload);
  assert.equal(cipher.open(scope, truncated.payload), "hi ");
});

test("protected text removes complete headers and quoted secrets even at the capture boundary", () => {
  // A header inside a quoted value must not consume the closing delimiter
  // and expose the next assignment. Escaped quotes can arrive as serialized text.
  const adjacent = 'password="Cookie: private-cookie"\ntoken="private first private-tail" visible';
  const quoted = 'password="private first private-tail"';
  for (const value of [
    adjacent,
    'password="token=head" private-tail"',
    'Cookie: password="private first\nprivate-tail"',
    JSON.stringify(quoted),
    JSON.stringify(JSON.stringify(quoted)),
    JSON.stringify("password='head\\' private-tail'"),
    "password='head'' private-tail'",
    "password='head'\\'' private-tail'",
    "password=head' private-tail'",
    "\"pass\\u0077ord=\\n'head private-tail'\"",
    'log {"token":"head \\" private-tail"}',
    "log " + JSON.stringify({ value: "password='head\\' private-tail'" }),
  ]) {
    const item = prepareRuntimeAuditContent("message_input", value, 4096);
    assert.ok(item?.redacted);
    assert.doesNotMatch(String(item.value), /private/u);
    if (value === adjacent) {
      assert.match(String(item.value), /visible/u);
    }
  }
  const input = [
    "keep this line",
    "sEt-CoOkIe: session=private-cookie; Path=/private-path",
    "\tprivate-folded",
    "Authorization: Custom private-auth",
    "authorization=Bearer private-bearer",
    "https://example.test/private-url?token=private-query",
    "ReFrEsH_ToKeN=private-refresh ID-Token: private-id clientSecret='private value'",
    "Access Key=private-access Private_Key=private-signing",
    "password='private first; private last' keep this suffix",
    'token="private first\nprivate continuation that crosses the budget"',
  ].join("\n");
  const budget = input.indexOf(" that crosses");
  const prepared = prepareRuntimeAuditContent("message_input", input, budget);
  assert.ok(prepared?.partial && prepared.redacted);
  assert.match(String(prepared.value), /keep this line/u);
  assert.match(String(prepared.value), /Access Key=\[REDACTED\] Private_Key=\[REDACTED\]/u);
  assert.match(String(prepared.value), /keep this suffix/u);
  assert.doesNotMatch(String(prepared.value), /private/u);
});

test("protected maps omit sensitive keys without overwriting ordinary entries", () => {
  const value = {
    "[REDACTED]": "keep",
    '"pass\\u0077ord=private-value"': "omit",
    "https://example.test/report?sig=private-key": "omit",
  };
  const item = prepareRuntimeAuditContent("tool_result", value, 4096);
  assert.ok(item?.redacted);
  assert.ok(item.value && typeof item.value === "object");
  assert.deepEqual(Object.entries(item.value), [["[REDACTED]", "keep"]]);
});

test("nested attachments expose details only across message, model, and tool content", () => {
  const cipher = auditContentCipher("test-only-secret-for-protected-audit-content-12345");
  const scope = {
    installationId: "ins_a",
    namespaceId: "ns_a",
    agentId: "agt_a",
    eventId: "aud_nested",
  };
  const policy = {
    version: "v1",
    enabled: true,
    contentRetentionDays: 1,
    maxItemBytes: 4096,
    capacityBytes: 8192,
  };
  const value = {
    messages: [
      {
        content: [
          { type: "text", text: "hello" },
          {
            type: "input_image",
            filename: "photo.png",
            image_url: { url: "https://example.test/private" },
            data: "attachment-bytes",
          },
          { nested: { file_data: "untyped-file-bytes", image_url: "https://example.test/image" } },
        ],
        attachments: [
          {
            filename: "report.pdf",
            size: 14,
            downloadUrl: "https://example.test/download",
            bytes: "raw-file-bytes",
            file: [65, true, { filename: "page.pdf", sizeBytes: 0 }],
            metadata: { mimeType: "application/pdf", count: 1, signedUrl: "signed-link" },
          },
          { filename: "/private-path/report.pdf", size: "private-size", count: -1 },
          { file_name: "C:\\private-path\\report.pdf", type: "https://example.test/private-type" },
          { name: "https://example.test/download", mime_type: "private-type" },
        ],
      },
    ],
  };
  for (const kind of ["message_input", "model_request", "tool_arguments", "tool_result"] as const) {
    const result = cipher.protect(scope, kind, value, policy);
    assert.equal(result.descriptor.status, "redacted");
    assert.ok(result.payload);
    const opened = cipher.open(scope, result.payload);
    assert.deepEqual(JSON.parse(opened).messages[0].attachments, [
      {
        filename: "report.pdf",
        size: 14,
        file: [{ filename: "page.pdf", sizeBytes: 0 }],
        metadata: { mimeType: "application/pdf", count: 1 },
      },
      {},
      {},
      {},
    ]);
    assert.ok(opened.includes("photo.png"));
    for (const forbidden of [
      "attachment-bytes",
      "private-path",
      "private-size",
      "private-type",
      "raw-file-bytes",
      "untyped-file-bytes",
      "https://",
      "signed-link",
      "image_url",
      "downloadUrl",
    ]) {
      assert.equal(opened.includes(forbidden), false, forbidden);
    }
    const serialized = cipher.protect(scope, kind, JSON.stringify(value), policy);
    assert.ok(serialized.payload);
    assert.deepEqual(JSON.parse(cipher.open(scope, serialized.payload)), JSON.parse(opened));
    const doubleEncoded = cipher.protect(
      scope,
      kind,
      JSON.stringify(JSON.stringify(value)),
      policy,
    );
    assert.ok(doubleEncoded.payload);
    assert.deepEqual(JSON.parse(cipher.open(scope, doubleEncoded.payload)), JSON.parse(opened));
    for (const spaced of [
      " ".repeat(256) + JSON.stringify(value),
      JSON.stringify(" ".repeat(256) + JSON.stringify(value)),
      " ".repeat(128) + JSON.stringify(" ".repeat(128) + JSON.stringify(value)),
    ]) {
      const normalized = cipher.protect(scope, kind, spaced, policy);
      assert.ok(normalized.payload);
      assert.deepEqual(JSON.parse(cipher.open(scope, normalized.payload)), JSON.parse(opened));
    }
  }
  const quoted = cipher.protect(scope, "message_input", '"hello"', policy);
  assert.equal(quoted.descriptor.status, "captured");
  assert.ok(quoted.payload);
  assert.equal(cipher.open(scope, quoted.payload), '"hello"');
  const oversized = cipher.protect(
    scope,
    "tool_arguments",
    '{"attachments":[{"data":"' + "x".repeat(5000) + '"}]}',
    policy,
  );
  assert.equal(oversized.descriptor.status, "truncated");
  assert.ok(oversized.payload);
  assert.equal(cipher.open(scope, oversized.payload).includes("xxxxx"), false);
});

test("retention respects supported ISO timestamps and oversized inputs are bounded before traversal", () => {
  const now = new Date("9999-01-01T00:00:00.000Z");
  const policy = {
    enabled: true as const,
    allowNamespaceOverride: false,
    allowAuditDeletion: false,
    contentRetentionDays: 364,
    maxItemBytes: 128,
    capacityBytes: 1024,
  };
  validateInstallationAuditCapturePolicy(policy, now);
  assert.throws(
    () => validateInstallationAuditCapturePolicy({ ...policy, contentRetentionDays: 365 }, now),
    RangeError,
  );
  assert.equal(
    Check(InstallationAuditCapturePolicySchema, { ...policy, contentRetentionDays: 2147483647 }),
    false,
  );
  const cipher = auditContentCipher("test-only-secret-for-protected-audit-content-12345");
  const scope = {
    installationId: "ins_a",
    namespaceId: "ns_a",
    agentId: "agt_a",
    eventId: "aud_boundary",
  };
  const unsupported = cipher.protect(
    scope,
    "message_input",
    "hello",
    { version: "v1", ...policy, contentRetentionDays: 365 },
    now,
  );
  assert.equal(unsupported.descriptor.status, "unavailable");
  const huge = cipher.protect(scope, "message_output", "x".repeat(10_000_000), {
    version: "v1",
    ...policy,
  });
  assert.equal(huge.descriptor.status, "truncated");
  assert.ok(huge.payload);
  assert.ok(Buffer.byteLength(cipher.open(scope, huge.payload)) <= 128);
  let evaluated = false;
  const input = Object.defineProperty({ filename: "safe.txt" }, "data", {
    enumerable: true,
    get() {
      evaluated = true;
      throw new Error("must not traverse");
    },
  });
  const attachment = cipher.protect(
    scope,
    "tool_result",
    { attachments: [input] },
    { version: "v1", ...policy },
  );
  assert.equal(evaluated, false);
  assert.ok(attachment.payload);
  assert.equal(cipher.open(scope, attachment.payload).includes("safe.txt"), true);
});
