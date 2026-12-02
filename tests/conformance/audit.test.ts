import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer as createHttpsServer } from "node:https";
import { createRequire, registerHooks } from "node:module";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { readAgentAuditMessage } from "../../apps/controller/src/gateway/audit-message-client.ts";
import {
  AUDIT_MESSAGE_SCOPE,
  auditMessageRoute,
} from "../../apps/controller/src/gateway/audit-message-route.ts";
import {
  AuditEventFactory,
  InMemoryAuditSink,
  createRuntimeAuditReplaySigner,
  redactAuditDetails,
  runtimeAuditReference,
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
import { createAuditSink } from "../../deploy/runtime/managed-runtime-audit/sink.mjs";
import { selfSigned } from "../helpers/certificates.ts";
import { listen } from "../helpers/listen.ts";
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

test("standalone runtime audit modules stay self-contained and hash empty references", async () => {
  // deploy/runtime/Dockerfile copies these files directly into the Gateway plugin directory,
  // so any non-node external package import would fail only in the packaged runtime image.
  for (const relativePath of [
    "../../packages/audit/src/runtime-reference.ts",
    "../../packages/audit/src/runtime-replay.ts",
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
  const activeSinks: Array<{ close(): Promise<void> }> = [];
  // Close sinks and active keep-alive connections before server.close() so FIFO teardown never hangs.
  t.after(async () => {
    await Promise.all(activeSinks.map((entry) => entry.close()));
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  });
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
  activeSinks.push(sink);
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
  activeSinks.push(rotatedSink);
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

test("runtime audit sink enforces per-scope and total caps, caps held rows without starving live writes, and defers HTTP 401", async (t) => {
  const root = await temporaryDirectory(t, "runtime-audit-sink-caps-");
  const certDir = join(root, "tls");
  const queueDirectory = join(root, "queue");
  await mkdir(certDir, { mode: 0o700 });
  await mkdir(queueDirectory, { mode: 0o700 });
  await chmod(queueDirectory, 0o700);
  const material = await selfSigned(certDir, { subjectAltName: "IP:127.0.0.1" });
  const warnings: string[] = [];
  t.mock.method(process, "emitWarning", (warning: string | Error) => {
    warnings.push(typeof warning === "string" ? warning : warning.message);
  });

  let directStatus = 503;
  let replayStatus = 503;
  const deliveredDirect = new Set<string>();
  const deliveredReplay = new Set<string>();
  let attemptedAuthEvent = false;
  const server = createHttpsServer(
    { key: material.key, cert: material.cert },
    (request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<
          string,
          unknown
        >;
        if (request.url === "/internal/runtime-audit/replay") {
          if (replayStatus === 204 && typeof payload.body === "string") {
            const inner = JSON.parse(payload.body) as { eventId?: string };
            if (inner.eventId) {
              deliveredReplay.add(inner.eventId);
            }
          }
          response.writeHead(replayStatus).end();
          return;
        }
        if (directStatus === 401 && payload.sessionId === "auth-deferred") {
          attemptedAuthEvent = true;
        }
        if (directStatus === 204 && typeof payload.eventId === "string") {
          deliveredDirect.add(payload.eventId);
        }
        response.writeHead(directStatus).end();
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
  t.after(async () => {
    await Promise.all(openSinks.map((entry) => entry.close()));
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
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
    openSinks.push(sink);
    return sink;
  };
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
        const signed = signReplay({ revisionId, source: "openclaw", endpoint: endpointUrl, body });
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
    const db = new DatabaseSync(join(queueDirectory, "observations.sqlite"), { readOnly: true });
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
  sinkA.emit({ action: "openclaw.runtime.session.started", sessionId: "a-254" });
  sinkA.emit({ action: "openclaw.runtime.session.started", sessionId: "a-255" });
  assert.equal(warnings.filter((w) => w === overflowWarning).length, 0);
  sinkA.emit({ action: "openclaw.runtime.session.started", sessionId: "a-overflow" });
  assert.equal(warnings.filter((w) => w === overflowWarning).length, 1);
  assert.equal(readRows().length, 256);
  await sinkA.close();

  seedRows("rev_cap_b", tokenB, 255, null, "b");
  const sinkB = await openRevisionSink("rev_cap_b", tokenB);
  sinkB.emit({ action: "openclaw.runtime.session.started", sessionId: "b-255" });
  assert.equal(warnings.filter((w) => w === overflowWarning).length, 1);
  sinkB.emit({ action: "openclaw.runtime.session.started", sessionId: "b-overflow" });
  assert.equal(warnings.filter((w) => w === overflowWarning).length, 2);
  assert.equal(readRows().length, 512);
  await sinkB.close();

  // Total pending capacity (512) blocks a third scope until older rows drain.
  const sinkC = await openRevisionSink("rev_cap_c", tokenC);
  sinkC.emit({ action: "openclaw.runtime.session.started", sessionId: "c-overflow" });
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
  const seededHeldIds = seedRows("rev_held_cap", heldToken, 62, 400, "old-held");
  directStatus = 400;
  const heldSink = await openRevisionSink("rev_held_cap", heldToken);
  const freshBadIds: string[] = [];
  for (let i = 0; i < 6; i += 1) {
    const eventId = randomUUID();
    freshBadIds.push(eventId);
    heldSink.emit({ action: "openclaw.runtime.session.started", sessionId: `bad-${i}`, eventId });
  }
  await waitUntil("all 6 HTTP 400 rows to be held and total held rows pruned to 64", () => {
    const rows = readRows();
    return (
      rows.length === 64 &&
      rows.every((row) => row.held_status === 400) &&
      freshBadIds.every((id) => rows.some((row) => row.eventId === id))
    );
  });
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
  liveAfterHeld.emit({ action: "openclaw.runtime.session.started", sessionId: "live-257th" });
  assert.equal(warnings.filter((w) => w === overflowWarning).length, overflowBefore + 1);
  await liveAfterHeld.close();

  // Keep 3 pending rows alongside the 64 held rows and verify pending drains without touching held rows.
  const db = new DatabaseSync(join(queueDirectory, "observations.sqlite"));
  try {
    db.exec("DELETE FROM observations WHERE held_status IS NULL");
  } finally {
    db.close();
  }
  const drainLiveIds = seedRows("rev_held_cap", heldToken, 3, null, "drain-live");
  directStatus = 204;
  const drainLive = await openRevisionSink("rev_held_cap", heldToken);
  await waitUntil(
    "pending live rows to drain while 64 held rows remain",
    () => drainLiveIds.every((id) => deliveredDirect.has(id)) && readRows().length === 64,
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
  await waitUntil("receiver to answer 401 to the direct audit event", () => attemptedAuthEvent);
  const after401 = readRows().find((row) => row.eventId === authEventId);
  assert.deepEqual(after401, { eventId: authEventId, held_status: null });
  assert.equal(
    warnings.some((message) => message.includes("held for manual retry (HTTP 401)")),
    false,
  );
  await authSink.close();

  directStatus = 204;
  const recoveredSink = await openRevisionSink("rev_auth_defer", authToken);
  await waitUntil("deferred HTTP 401 row to deliver once credentials recover", () =>
    deliveredDirect.has(authEventId),
  );
  await recoveredSink.close();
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
  failed.publish({ request: reqResponses, error: new Error("late stream error") });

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

test("audit message lookup rejects non-user, truncated, oversized UTF-8, and mismatched-runId replies and enforces concurrency limit", async (t) => {
  const dir = await temporaryDirectory(t, "audit-message-client-");
  const { key, cert } = await selfSigned(dir, { subjectAltName: "IP:127.0.0.1" });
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
  const { WebSocketServer } = createRequire(controllerRequire.resolve("@openclaw/gateway-client"))(
    "ws",
  ) as {
    WebSocketServer: new (options: { server: typeof server }) => {
      clients: Set<PeerSocket>;
      on(
        event: "connection",
        handler: (
          peer: PeerSocket,
          request: { url?: string; headers: Record<string, string | undefined> },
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

  let messageHandler: (
    params: Record<string, unknown>,
  ) => Promise<Record<string, unknown>> = async () => ({
    ok: true,
    message: {
      role: "user",
      content: "hello from user",
      __openclaw: { id: messageId, runId: turnId },
    },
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
              features: { methods: ["sessions.resolve", "chat.message.get"], events: [] },
              snapshot: {},
              auth: { role: "operator", scopes: [AUDIT_MESSAGE_SCOPE] },
              policy: { maxPayload: 1048576, maxBufferedBytes: 1048576, tickIntervalMs: 30000 },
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
        peer.send(JSON.stringify({ type: "res", id: frame.id, ok: true, payload }));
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
  const oversizedUtf8 = "é".repeat(Math.floor(AGENT_AUDIT_MESSAGE_BYTES / 2) + 1);
  assert.ok(oversizedUtf8.length <= AGENT_AUDIT_MESSAGE_BYTES);
  assert.ok(Buffer.byteLength(oversizedUtf8) > AGENT_AUDIT_MESSAGE_BYTES);
  const rejectedPayloads: [string, Record<string, unknown>][] = [
    [
      "assistant role",
      {
        ok: true,
        message: {
          role: "assistant",
          content: "reply",
          __openclaw: { id: messageId, runId: turnId },
        },
      },
    ],
    [
      "system role",
      {
        ok: true,
        message: {
          role: "system",
          content: "prompt",
          __openclaw: { id: messageId, runId: turnId },
        },
      },
    ],
    [
      "truncated message",
      {
        ok: true,
        message: {
          role: "user",
          content: "partial",
          __openclaw: { id: messageId, runId: turnId, truncated: true },
        },
      },
    ],
    [
      "oversized UTF-8 text",
      {
        ok: true,
        message: {
          role: "user",
          content: oversizedUtf8,
          __openclaw: { id: messageId, runId: turnId },
        },
      },
    ],
    [
      "runId mismatch",
      {
        ok: true,
        message: {
          role: "user",
          content: "wrong turn",
          __openclaw: { id: messageId, runId: "other-turn" },
        },
      },
    ],
  ];
  for (const [label, payload] of rejectedPayloads) {
    messageHandler = async () => payload;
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
    return {
      ok: true,
      message: {
        role: "user",
        content: "concurrent ok",
        __openclaw: { id: messageId, runId: turnId },
      },
    };
  };
  const inFlight = [read(), read(), read(), read()];
  await allFourArrived.promise;
  const callsBeforeFifth = messageGetCalls;
  await assert.rejects(read(), DependencyUnavailableError);
  assert.equal(
    messageGetCalls,
    callsBeforeFifth,
    "5th concurrent read must be rejected before contacting the Gateway",
  );
  release.resolve();
  assert.deepEqual(
    await Promise.all(inFlight),
    Array.from({ length: 4 }, () => ({ role: "user", text: "concurrent ok" })),
  );
  // Active count returns to 0 after completion so subsequent reads succeed.
  assert.deepEqual(await read(), { role: "user", text: "concurrent ok" });
});
