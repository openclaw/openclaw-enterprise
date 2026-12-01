import assert from "node:assert/strict";
import test from "node:test";
import {
  AuditEventFactory,
  InMemoryAuditSink,
  permittedRuntimeToolText,
  redactAuditDetails,
  type AuditEventCreationInput,
  type AuditEventInput,
  type AuditEventKind,
} from "../../packages/audit/src/index.ts";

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
    'Denied: {"opaqueFieldName":"fixture-value"}',
    JSON.stringify(JSON.stringify({ clientSecret: "fixture-value" })),
    'Request: "accessToken": "fixture-value"',
    "Denied: ClIeNtSeCrEt: fixture-value",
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
    'Rejected: ["opaqueFieldName", "fixture-value"]',
  ]) {
    assert.ok(permittedRuntimeToolText(value) === undefined);
  }
});

test("tool content withholds all labeled values, including in a denial explanation", () => {
  for (const value of [
    "passphrase: fixture-value",
    "pwd: fixture-value",
    "pin: fixture-value",
    "Denied: pwd: fixture-value",
    "Denied: Denied: fixture-value",
    "Denied: customer defined label = fixture-value",
    "Denied: 認証情報： fixture-value",
    "Denied: “PaSsPhRaSe” : fixture-value",
    "Denied: ｐｗｄ＝fixture-value",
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

test("tool content withholds credential flags and retains safe flag explanations", () => {
  const safe = "The command only requests --help for the read-only tool.";
  assert.equal(permittedRuntimeToolText(safe), safe);
  for (const flag of [
    "--password fixture-value",
    "－－ｐａｓｓｗｏｒｄ fixture-value",
    "--token fixture-value",
    "--client-secret 'fixture-value'",
    "-password fixture-value",
    "-pfixture-value",
    "-uusername:fixture-value",
    "-H 'X-Api-Key: fixture-value'",
    "--custom-auth fixture-value",
    '["--access-token", "fixture-value"]',
  ]) {
    assert.ok(permittedRuntimeToolText(`Denied: command uses ${flag}`) === undefined);
  }
});
