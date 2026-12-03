import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { chmod, copyFile, mkdir, writeFile } from "node:fs/promises";
import { createServer as createHttpsServer } from "node:https";
import { createRequire, registerHooks } from "node:module";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { pathToFileURL } from "node:url";
import { readAgentAuditMessage } from "../../apps/controller/src/gateway/audit-message-client.ts";
import {
  AUDIT_MESSAGE_SCOPE,
  auditMessageRoute,
} from "../../apps/controller/src/gateway/audit-message-route.ts";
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
import {
  AGENT_AUDIT_MESSAGE_BYTES,
  type AgentRevision,
  type ComputeDriver,
} from "../../packages/contracts/src/index.ts";
import { DependencyUnavailableError } from "../../packages/occ/src/index.ts";
import { subscribeDedicatedCalls } from "../../deploy/runtime/managed-runtime-audit/dedicated.mjs";
import { registerCodexGuardianSubscription } from "../../deploy/runtime/managed-runtime-audit/guardian.mjs";
import {
  createAuditDelivery,
  createAuditSink,
} from "../../deploy/runtime/managed-runtime-audit/sink.mjs";
import { createToolAudit } from "../../deploy/runtime/managed-runtime-audit/tools.mjs";
import { selfSigned } from "../helpers/certificates.ts";
import { listen } from "../helpers/listen.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.mjs";
import { waitUntil, within } from "../helpers/wait-for.ts";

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
  assert.equal(
    factory.create({ ...base, kind: "access", outcome: "failure" }).outcome,
    "failure",
  );
});

test("audit redaction matches real GitHub token spellings", () => {
  const github = "ghp_aaaaaaaaaaaaaaaa";
  const oauth = "gho_bbbbbbbbbbbbbbbb";
  const sanitized = redactAuditDetails({ note: `used ${github} here` }) as {
    note: unknown;
  };
  assert.equal(sanitized.note, "used [REDACTED] here");
  assert.equal(redactAuditDetails(oauth), "[REDACTED]");
  assert.equal(
    redactAuditDetails("ghp-aaaaaaaaaaaaaaaa"),
    "ghp-aaaaaaaaaaaaaaaa",
  );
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
    runtimeToolArgumentSummary("exec", {
      command: `cat ${opaque.replaceAll("/", "")}`,
    }),
    undefined,
  );
  assert.equal(
    runtimeToolArgumentSummary("read", {
      path: `/workspace/${opaque.replaceAll("/", "")}`,
    }),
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
  assert.deepEqual(
    runtimeToolArgumentSummary("exec", { command: "cat notes/todo-2026.txt" }),
    {
      command: "cat notes/todo-2026.txt",
    },
  );
  // A path or a command is withheld for a credential word inside a name too.
  for (const path of [
    "/workspace/api_token.txt",
    "/workspace/dbPassword.txt",
    "ACCESS_KEY.pem",
  ]) {
    assert.equal(runtimeToolArgumentSummary("read", { path }), undefined, path);
    assert.equal(
      runtimeToolArgumentSummary("exec", { command: `cat ${path}` }),
      undefined,
      path,
    );
  }
  assert.deepEqual(
    runtimeToolArgumentSummary("exec", {
      command: "ls",
      cwd: "/workspace/my_secrets",
    }),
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
  const jwt = [
    "eyJhbGciOiJIUzI1NiJ9",
    "eyJzdWIiOiJ0ZXN0In0",
    "signature123456",
  ].join(".");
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
  for (const redacted of [
    jwt,
    awsAccessKey,
    awsSessionKey,
    googleApiKey,
    gitlabPat,
  ]) {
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
    assert.ok(
      permittedRuntimeToolText(`Denied: command uses ${flag}`) === undefined,
      flag,
    );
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
  assert.deepEqual(
    runtimeToolArgumentSummary("exec", { command, cwd: "/sandbox/work" }),
    {
      command,
      cwd: "/sandbox/work",
    },
  );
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

test("standalone runtime audit modules stay self-contained and hash empty references", async (t) => {
  // Match the package modules copied into the Gateway image's plugin directory.
  const directory = await temporaryDirectory(t, "runtime-audit-modules-");
  const modules = [
    "runtime-reference.ts",
    "runtime-replay.ts",
    "runtime-tool-content.ts",
  ];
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
  const close = subscribeDedicatedCalls((event: Record<string, unknown>) =>
    events.push(event),
  );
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

async function runtimeAuditSinkFixture(
  t: TestContext,
  respond: (path: string | undefined, body: Record<string, unknown>) => number,
) {
  const root = await temporaryDirectory(t, "runtime-audit-sink-");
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
      request.on("end", () => {
        const body = JSON.parse(
          Buffer.concat(chunks).toString("utf8"),
        ) as Record<string, unknown>;
        response.writeHead(respond(request.url, body)).end();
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
  const openSinks: Array<{ close(): Promise<void> }> = [];
  // Close sinks and keep-alive connections before waiting for the server to close.
  t.after(async () => {
    const results = await Promise.allSettled(
      openSinks.map((entry) => entry.close()),
    );
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    for (const result of results) {
      if (result.status === "rejected") {
        throw result.reason;
      }
    }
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
    openSinks.push(sink);
    return sink;
  };
  return { endpointUrl, queueDirectory, openRevisionSink };
}

test("runtime audit sink holds invalid queue rows without blocking subsequent valid observations", async (t) => {
  const received: {
    path: string | undefined;
    body: Record<string, unknown>;
  }[] = [];
  let replayStatus = 204;
  const { endpointUrl, queueDirectory, openRevisionSink } =
    await runtimeAuditSinkFixture(t, (path, body) => {
      received.push({ path, body });
      return path === "/internal/runtime-audit/replay" ? replayStatus : 204;
    });
  const revisionId = "rev_current";
  const source = "openclaw";
  const token = randomBytes(32).toString("base64url");

  // Initialize the SQLite schema through the real sink, then inject two invalid rows ahead of a valid one.
  const initializer = await openRevisionSink(revisionId, token);
  await initializer.close();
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
  const signed = signReplay({
    revisionId,
    source,
    endpoint: endpointUrl,
    body: corruptBody,
  });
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

  const sink = await openRevisionSink(revisionId, token);
  const validEventId = randomUUID();
  sink.emit({
    action: "openclaw.runtime.session.started",
    sessionId: "valid-session",
    eventId: validEventId,
  });
  const observer = new DatabaseSync(
    join(queueDirectory, "observations.sqlite"),
    {
      readOnly: true,
    },
  );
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
            entry.path === "/internal/runtime-audit" &&
            entry.body.eventId === validEventId,
        ) && stored.all().length === 2,
    );
    const rows = stored.all() as {
      revision_id: string;
      held_status: number | null;
    }[];
    assert.deepEqual(
      rows.map((row) => row.held_status),
      [400, 400],
    );
  } finally {
    observer.close();
  }
  await sink.close();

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
  const priorSigned = signReplay({
    revisionId,
    source,
    endpoint: endpointUrl,
    body: priorBody,
  });
  const rotationDb = new DatabaseSync(
    join(queueDirectory, "observations.sqlite"),
  );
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
  replayStatus = 503;
  const rotatedSink = await openRevisionSink(revisionId, rotatedToken);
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
        (entry) =>
          entry.path === "/internal/runtime-audit" &&
          entry.body.eventId === liveEventId,
      ),
  );
  assert.equal(
    received.some(
      (entry) =>
        entry.path === "/internal/runtime-audit" &&
        entry.body.eventId === priorEventId,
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
  let attemptedAuthEvent = false;
  const { endpointUrl, queueDirectory, openRevisionSink } =
    await runtimeAuditSinkFixture(t, (path, payload) => {
      if (path === "/internal/runtime-audit/replay") {
        if (replayStatus === 204 && typeof payload.body === "string") {
          const inner = JSON.parse(payload.body) as { eventId?: string };
          if (inner.eventId) {
            deliveredReplay.add(inner.eventId);
          }
        }
        return replayStatus;
      }
      if (directStatus === 401 && payload.sessionId === "auth-deferred") {
        attemptedAuthEvent = true;
      }
      if (directStatus === 204 && typeof payload.eventId === "string") {
        deliveredDirect.add(payload.eventId);
      }
      return directStatus;
    });
  const seedRows = (
    revisionId: string,
    token: string,
    count: number,
    heldStatus: number | null,
    prefix: string,
  ) => {
    const scope = createHash("sha256")
      .update(JSON.stringify(["openclaw", endpointUrl, revisionId]))
      .digest("hex");
    const signReplay = createRuntimeAuditReplaySigner(token);
    const db = new DatabaseSync(join(queueDirectory, "observations.sqlite"));
    const ids: string[] = [];
    try {
      db.exec("BEGIN");
      const insert = db.prepare(
        "INSERT INTO observations(scope, revision_id, source, endpoint, body, verifier, signature, held_status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      );
      for (let i = 0; i < count; i += 1) {
        const eventId = randomUUID();
        ids.push(eventId);
        const body = JSON.stringify({
          action: "openclaw.runtime.session.started",
          sessionId: `${prefix}-${i}`,
          eventId,
          occurredAt: new Date().toISOString(),
        });
        const signed = signReplay({
          revisionId,
          source: "openclaw",
          endpoint: endpointUrl,
          body,
        });
        insert.run(
          scope,
          revisionId,
          "openclaw",
          endpointUrl,
          body,
          signed.verifier,
          signed.signature,
          heldStatus,
        );
      }
      db.exec("COMMIT");
    } finally {
      db.close();
    }
    return ids;
  };
  const readRows = () => {
    const db = new DatabaseSync(join(queueDirectory, "observations.sqlite"), {
      readOnly: true,
    });
    try {
      return (
        db
          .prepare(
            "SELECT json_extract(body, '$.eventId') AS eventId, held_status FROM observations ORDER BY rowid",
          )
          .all() as { eventId: string; held_status: number | null }[]
      ).map(({ eventId, held_status }) => ({ eventId, held_status }));
    } finally {
      db.close();
    }
  };
  const clearRows = () => {
    const db = new DatabaseSync(join(queueDirectory, "observations.sqlite"));
    try {
      db.exec("DELETE FROM observations");
    } finally {
      db.close();
    }
  };
  const overflowWarning =
    "The Gateway could not queue a runtime audit event. The record is missing.";

  // 1. Per-scope cap (256) and total cap across scopes (512) emit overflow warnings and drain cleanly.
  const tokenA = randomBytes(32).toString("base64url");
  const tokenB = randomBytes(32).toString("base64url");
  const tokenC = randomBytes(32).toString("base64url");
  const initSink = await openRevisionSink("rev_cap_a", tokenA);
  await initSink.close();
  seedRows("rev_cap_a", tokenA, 254, null, "a");
  const sinkA = await openRevisionSink("rev_cap_a", tokenA);
  sinkA.emit({
    action: "openclaw.runtime.session.started",
    sessionId: "a-254",
  });
  sinkA.emit({
    action: "openclaw.runtime.session.started",
    sessionId: "a-255",
  });
  assert.equal(warnings.filter((w) => w === overflowWarning).length, 0);
  sinkA.emit({
    action: "openclaw.runtime.session.started",
    sessionId: "a-overflow",
  });
  assert.equal(warnings.filter((w) => w === overflowWarning).length, 1);
  assert.equal(readRows().length, 256);
  await sinkA.close();

  seedRows("rev_cap_b", tokenB, 255, null, "b");
  const sinkB = await openRevisionSink("rev_cap_b", tokenB);
  sinkB.emit({
    action: "openclaw.runtime.session.started",
    sessionId: "b-255",
  });
  assert.equal(warnings.filter((w) => w === overflowWarning).length, 1);
  sinkB.emit({
    action: "openclaw.runtime.session.started",
    sessionId: "b-overflow",
  });
  assert.equal(warnings.filter((w) => w === overflowWarning).length, 2);
  assert.equal(readRows().length, 512);
  await sinkB.close();

  // Total pending capacity (512) blocks a third scope until older rows drain.
  const sinkC = await openRevisionSink("rev_cap_c", tokenC);
  sinkC.emit({
    action: "openclaw.runtime.session.started",
    sessionId: "c-overflow",
  });
  assert.equal(warnings.filter((w) => w === overflowWarning).length, 3);
  assert.equal(readRows().length, 512);
  await sinkC.close();

  // Keep 4 replayable rows from prior scopes and confirm replay drain clears the backlog.
  clearRows();
  const replayIds = [
    ...seedRows("rev_cap_a", tokenA, 2, null, "a-drain"),
    ...seedRows("rev_cap_b", tokenB, 2, null, "b-drain"),
  ];
  directStatus = 204;
  replayStatus = 204;
  const drainer = await openRevisionSink("rev_cap_c", tokenC);
  const liveAfterDrain = randomUUID();
  drainer.emit({
    action: "openclaw.runtime.session.started",
    sessionId: "c-live",
    eventId: liveAfterDrain,
  });
  await waitUntil("prior-scope backlog and live row to drain cleanly", () => {
    return (
      replayIds.every((id) => deliveredReplay.has(id)) &&
      deliveredDirect.has(liveAfterDrain) &&
      readRows().length === 0
    );
  });
  await drainer.close();

  // 2. Held 400 rows are capped at 64 (oldest evicted) and do not starve 256 fresh pending writes.
  const heldToken = randomBytes(32).toString("base64url");
  const seededHeldIds = seedRows(
    "rev_held_cap",
    heldToken,
    62,
    400,
    "old-held",
  );
  directStatus = 400;
  const heldSink = await openRevisionSink("rev_held_cap", heldToken);
  const freshBadIds: string[] = [];
  for (let i = 0; i < 6; i += 1) {
    const eventId = randomUUID();
    freshBadIds.push(eventId);
    heldSink.emit({
      action: "openclaw.runtime.session.started",
      sessionId: `bad-${i}`,
      eventId,
    });
  }
  await waitUntil(
    "all 6 HTTP 400 rows to be held and total held rows pruned to 64",
    () => {
      const rows = readRows();
      return (
        rows.length === 64 &&
        rows.every((row) => row.held_status === 400) &&
        freshBadIds.every((id) => rows.some((row) => row.eventId === id))
      );
    },
  );
  assert.deepEqual(
    readRows().map((row) => row.eventId),
    [...seededHeldIds.slice(4), ...freshBadIds],
    "oldest held rows must be evicted when exceeding the 64-row held cap",
  );
  await heldSink.close();

  // Even with 64 held rows already in SQLite, the full 256 per-scope pending quota remains usable.
  seedRows("rev_held_cap", heldToken, 255, null, "pending-with-held");
  directStatus = 503;
  const liveAfterHeld = await openRevisionSink("rev_held_cap", heldToken);
  const overflowBefore = warnings.filter((w) => w === overflowWarning).length;
  const finalPendingId = randomUUID();
  liveAfterHeld.emit({
    action: "openclaw.runtime.session.started",
    sessionId: "live-256th",
    eventId: finalPendingId,
  });
  assert.equal(
    warnings.filter((w) => w === overflowWarning).length,
    overflowBefore,
    "held rows must not count against the 256 per-scope pending capacity",
  );
  liveAfterHeld.emit({
    action: "openclaw.runtime.session.started",
    sessionId: "live-257th",
  });
  assert.equal(
    warnings.filter((w) => w === overflowWarning).length,
    overflowBefore + 1,
  );
  await liveAfterHeld.close();

  // Keep 3 pending rows alongside the 64 held rows and verify pending drains without touching held rows.
  const db = new DatabaseSync(join(queueDirectory, "observations.sqlite"));
  try {
    db.exec("DELETE FROM observations WHERE held_status IS NULL");
  } finally {
    db.close();
  }
  const drainLiveIds = seedRows(
    "rev_held_cap",
    heldToken,
    3,
    null,
    "drain-live",
  );
  directStatus = 204;
  const drainLive = await openRevisionSink("rev_held_cap", heldToken);
  await waitUntil(
    "pending live rows to drain while 64 held rows remain",
    () =>
      drainLiveIds.every((id) => deliveredDirect.has(id)) &&
      readRows().length === 64,
  );
  await drainLive.close();

  // 3. HTTP 401 on direct /internal/runtime-audit is deferred (not permanently held) and recovers.
  directStatus = 401;
  warnings.length = 0;
  const authToken = randomBytes(32).toString("base64url");
  const authSink = await openRevisionSink("rev_auth_defer", authToken);
  const authEventId = randomUUID();
  authSink.emit({
    action: "openclaw.runtime.session.started",
    sessionId: "auth-deferred",
    eventId: authEventId,
  });
  await waitUntil(
    "receiver to answer 401 to the direct audit event",
    () => attemptedAuthEvent,
  );
  const after401 = readRows().find((row) => row.eventId === authEventId);
  assert.deepEqual(after401, { eventId: authEventId, held_status: null });
  assert.equal(
    warnings.some((message) =>
      message.includes("held for manual retry (HTTP 401)"),
    ),
    false,
  );
  await authSink.close();

  directStatus = 204;
  const recoveredSink = await openRevisionSink("rev_auth_defer", authToken);
  await waitUntil(
    "deferred HTTP 401 row to deliver once credentials recover",
    () => deliveredDirect.has(authEventId),
  );
  await recoveredSink.close();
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
    (tools.recordApproval as unknown as (arg: Record<string, unknown>) => void)(
      input,
    );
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
  const requested = emitted.filter(
    (e) => e.action === "openclaw.runtime.approval.requested",
  );
  const resolved = emitted.filter(
    (e) => e.action === "openclaw.runtime.approval.resolved",
  );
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
          registerAgentEventSubscription(sub: {
            handle: typeof handleGuardian;
          }) {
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
  assert.doesNotThrow(() =>
    handleGuardian({ sessionId: "s", runId: "r", ts: Number.NaN }),
  );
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
  const material = await selfSigned(certDir, {
    subjectAltName: "IP:127.0.0.1",
  });
  const received: Record<string, unknown>[] = [];
  const server = createHttpsServer(
    { key: material.key, cert: material.cert },
    (request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        received.push(
          JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<
            string,
            unknown
          >,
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
    (tools.recordApproval as unknown as (arg: Record<string, unknown>) => void)(
      input,
    );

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
  await waitUntil(
    "live review verdict to drain past 20 blocked review_outbox scopes",
    () => received.some((entry) => entry.approvalId === liveApproval),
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

  const { subscribeOpenClawAttempts } =
    await import("../../deploy/runtime/managed-runtime-audit/openclaw.mjs");
  const events: Record<string, unknown>[] = [];
  const subscriber = subscribeOpenClawAttempts(
    (event: Record<string, unknown>) => events.push(event),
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
  const traceparentFor = (byte: string) =>
    `00-${byte.repeat(32)}-${byte.repeat(16)}-01`;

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
  subscriber.model(
    completionsFields,
    traceFor("b"),
    true,
    "openai-completions",
  );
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
    headers: [
      "traceparent",
      traceparentFor("a"),
      "traceparent",
      traceparentFor("a"),
    ],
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
    events.map(
      ({ modelCallId, attempt, httpStatus, failureCode, modelAttemptId }) => ({
        modelCallId,
        attempt,
        httpStatus,
        failureCode,
        modelAttemptId,
      }),
    ),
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

test("audit message lookup rejects non-user, truncated, oversized UTF-8, and mismatched-runId replies and enforces concurrency limit", async (t) => {
  const dir = await temporaryDirectory(t, "audit-message-client-");
  const { key, cert } = await selfSigned(dir, {
    subjectAltName: "IP:127.0.0.1",
  });
  const previousCa = getCACertificates("default");
  setDefaultCACertificates([...previousCa, cert]);
  t.after(() => setDefaultCACertificates(previousCa));

  interface PeerSocket {
    on(event: "message", handler: (data: Buffer) => void): void;
    send(data: string): void;
    terminate(): void;
  }
  const server = createHttpsServer({ key, cert });
  const controllerRequire = createRequire(
    new URL("../../apps/controller/package.json", import.meta.url),
  );
  const { WebSocketServer } = createRequire(
    controllerRequire.resolve("@openclaw/gateway-client"),
  )("ws") as {
    WebSocketServer: new (options: { server: typeof server }) => {
      clients: Set<PeerSocket>;
      on(
        event: "connection",
        handler: (
          peer: PeerSocket,
          request: {
            url?: string;
            headers: Record<string, string | undefined>;
          },
        ) => void,
      ): void;
      close(callback: (error?: Error) => void): void;
    };
  };
  const peers = new WebSocketServer({ server });
  t.after(async () => {
    for (const peer of peers.clients) {
      peer.terminate();
    }
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      peers.close((error) => (error ? reject(error) : resolve()));
    });
  });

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
  let messageHandler: (
    params: Record<string, unknown>,
  ) => Promise<Record<string, unknown>> = async () => ({
    ok: true,
    message: userMessage,
  });
  let messageGetCalls = 0;

  peers.on("connection", (peer, request) => {
    assert.equal(request.url, expectedPath);
    assert.equal(request.headers["x-api-key"], "gateway-audit-key");
    peer.on("message", (data) => {
      const frame = JSON.parse(data.toString("utf8")) as {
        type: string;
        id: string;
        method: string;
        params?: Record<string, unknown>;
      };
      if (frame.method === "connect") {
        peer.send(
          JSON.stringify({
            type: "res",
            id: frame.id,
            ok: true,
            payload: {
              type: "hello-ok",
              protocol: 4,
              server: { version: "test", connId: "audit-msg-test" },
              features: {
                methods: ["sessions.resolve", "chat.message.get"],
                events: [],
              },
              snapshot: {},
              auth: { role: "operator", scopes: [AUDIT_MESSAGE_SCOPE] },
              policy: {
                maxPayload: 1048576,
                maxBufferedBytes: 1048576,
                tickIntervalMs: 30000,
              },
            },
          }),
        );
        return;
      }
      if (frame.method === "sessions.resolve") {
        peer.send(
          JSON.stringify({
            type: "res",
            id: frame.id,
            ok: true,
            payload: { ok: true, key: "agent:main:audit" },
          }),
        );
        return;
      }
      assert.equal(frame.method, "chat.message.get");
      messageGetCalls += 1;
      void messageHandler(frame.params ?? {}).then((payload) => {
        peer.send(
          JSON.stringify({ type: "res", id: frame.id, ok: true, payload }),
        );
      });
    });
    peer.send(
      JSON.stringify({
        type: "event",
        event: "connect.challenge",
        payload: { nonce: "audit-msg-nonce", ts: Date.now() },
      }),
    );
  });

  const port = await listen(t, server);
  const computeDriver = {
    id: "k8s-test",
    implementation: "kubernetes",
    getGatewayEndpoint: () => `wss://127.0.0.1:${port}`,
  } as unknown as ComputeDriver;
  const read = () =>
    readAgentAuditMessage({
      computeDriver,
      revision,
      gatewayApiKey: async () => "gateway-audit-key",
      sessionId,
      turnId,
      messageId,
    });

  // Valid user message succeeds.
  assert.deepEqual(await read(), { role: "user", text: "hello from user" });

  // Non-user roles, truncated flag, runId mismatch, and oversized UTF-8 text all return undefined.
  const oversizedUtf8 = "é".repeat(
    Math.floor(AGENT_AUDIT_MESSAGE_BYTES / 2) + 1,
  );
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
    messageHandler = async () => ({ ok: true, message });
    assert.equal(await read(), undefined, `expected ${label} to be rejected`);
  }

  // Concurrency cap: 4 concurrent lookups are admitted, the 5th fails closed immediately.
  let arrived = 0;
  const allFourArrived = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  messageHandler = async () => {
    arrived += 1;
    if (arrived === 4) {
      allFourArrived.resolve();
    }
    await release.promise;
    return { ok: true, message: { ...userMessage, content: "concurrent ok" } };
  };
  const inFlight = [read(), read(), read(), read()];
  const results = Promise.all(inFlight);
  void results.catch(allFourArrived.reject);
  try {
    await within(
      allFourArrived.promise,
      "waiting for four concurrent audit message lookups",
      10_000,
    );
    const callsBeforeFifth = messageGetCalls;
    await assert.rejects(read(), DependencyUnavailableError);
    assert.equal(
      messageGetCalls,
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
