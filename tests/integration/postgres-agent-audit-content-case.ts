import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once, type EventEmitter } from "node:events";
import { mkdir, rm } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { createServer } from "node:https";
import { createRequire } from "node:module";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import {
  AGENT_AUDIT_MESSAGE_BYTES,
  type AgentAuditPage,
  type AgentRevision,
} from "../../packages/contracts/src/index.ts";

import { auditMessageRoute } from "../../apps/controller/src/gateway/audit-message-route.ts";
import { runtimeAuditReplayVerifier } from "../../packages/audit/src/index.ts";
import { selfSigned } from "../helpers/certificates.ts";
import type { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";
import { credential, startListener } from "./postgres-agent-audit-gateway-case.ts";

type Fixture = Awaited<ReturnType<typeof createPostgresAgentApp>>;
type Socket = EventEmitter<{ message: [raw: Buffer] }> & {
  send(frame: string): void;
  terminate(): void;
};
type Peer = EventEmitter<{ connection: [socket: Socket, request: IncomingMessage] }> & {
  clients: Set<Socket>;
  close(callback: (error?: Error) => void): void;
};

// This peer supplies transcript data only. The private Gateway client, API,
// IAM, PostgreSQL provenance check and content filter are the production path.
async function startTranscript(t: TestContext, gatewayKey: string, sessionId: string) {
  const material = await selfSigned(await temporaryDirectory(t, "audit-transcript-"));
  const previous = getCACertificates("default");
  setDefaultCACertificates([...previous, material.cert]);
  t.after(() => setDefaultCACertificates(previous));
  const server = createServer({ key: material.key, cert: material.cert });
  const controller = createRequire(new URL("../../apps/controller/package.json", import.meta.url));
  const { WebSocketServer } = createRequire(controller.resolve("@openclaw/gateway-client"))("ws");
  const peer: Peer = new WebSocketServer({ server });
  const messages = new Map<string, object>();
  const fetched: string[] = [];
  const paths: string[] = [];
  const sessionKey = "agent:main:audit-review";
  peer.on("connection", (socket, request) => {
    assert.ok(request.headers["x-api-key"] === gatewayKey);
    paths.push(request.url ?? "");
    const send = (data: object) => socket.send(JSON.stringify(data));
    socket.on("message", (data) => {
      const { id, method, params } = JSON.parse(data.toString()) as {
        id: string;
        method: string;
        params: { messageId?: string };
      };
      const reply = (payload: object) => send({ type: "res", id, ok: true, payload });
      switch (method) {
        case "connect":
          reply({
            type: "hello-ok",
            protocol: 4,
            server: { version: "test", connId: "audit-transcript" },
            features: { methods: ["sessions.resolve", "chat.message.get"], events: [] },
            snapshot: {},
            auth: { role: "operator", scopes: ["operator.sessions.read"] },
            policy: { maxPayload: 1048576, maxBufferedBytes: 1048576, tickIntervalMs: 30000 },
          });
          break;
        case "sessions.resolve":
          assert.deepEqual(params, { sessionId });
          reply({ ok: true, key: sessionKey });
          break;
        case "chat.message.get": {
          const messageId = params.messageId;
          assert.ok(messageId);
          assert.deepEqual(params, {
            sessionKey,
            sessionId,
            messageId,
            maxChars: AGENT_AUDIT_MESSAGE_BYTES + 1,
          });
          fetched.push(messageId);
          const message = messages.get(messageId);
          assert.ok(message);
          reply({ ok: true, message });
          break;
        }
        default:
          assert.fail("Unexpected Gateway RPC");
      }
    });
    send({
      type: "event",
      event: "connect.challenge",
      payload: { nonce: randomUUID(), ts: Date.now() },
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    for (const socket of peer.clients) {
      socket.terminate();
    }
    await new Promise<void>((resolve, reject) =>
      peer.close((err) => (err ? reject(err) : resolve())),
    );
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return { endpoint: `wss://127.0.0.1:${address.port}`, messages, fetched, paths };
}

// Fill a disposable review database to the real production page limit.
// A small write can fit on an existing page. Force each write to allocate
// another page so the producer sees SQLITE_FULL, even with that free space.
function fillReviewStore(db: DatabaseSync) {
  db.exec(`
    PRAGMA max_page_count = 4096;
    CREATE TABLE capacity_filler (data BLOB NOT NULL);
    CREATE TRIGGER capacity_write BEFORE INSERT ON review_links BEGIN
      INSERT INTO capacity_filler VALUES (zeroblob(16384));
    END;
  `);
  const insert = db.prepare("INSERT INTO capacity_filler VALUES (zeroblob(?))");
  for (const bytes of [65536, 3100]) {
    for (;;) {
      try {
        insert.run(bytes);
      } catch (err) {
        assert.equal((err as { errcode?: number }).errcode, 13, "SQLite must report SQLITE_FULL");
        break;
      }
    }
  }
  assert.equal(db.prepare("PRAGMA page_count").get()?.page_count, 4096);
  assert.equal(db.prepare("PRAGMA freelist_count").get()?.freelist_count, 0);
}

export async function checkClassifierReads(
  t: TestContext,
  fixture: Pick<Fixture, "app" | "state" | "computeDriver" | "controller" | "inject" | "pool">,
  agentPath: string,
  gatewayKey: string,
) {
  const { controller, computeDriver, inject, state, app, pool } = fixture;
  const sessionId = randomUUID();
  const turnId = randomUUID();
  const transcript = await startTranscript(t, gatewayKey, sessionId);
  const serving = {
    ...computeDriver,
    id: "audit-reason-compute",
    getGatewayEndpoint: () => transcript.endpoint,
  };
  controller.registerDriver(serving);
  controller.selectDriver("compute", serving.id);

  // Prior revisions failed admission to Compute. Deploy a fresh Codex revision
  // and make only that revision active before reading its transcript.
  const deployed = await inject("POST", `${agentPath}/deploy`);
  assert.equal(deployed.statusCode, 202, deployed.body);
  const revision: AgentRevision = deployed.json().data;
  const active = await state.transact((unit) =>
    unit.agents.compareAndSetActiveRevision(
      revision.namespaceId,
      revision.agentId,
      undefined,
      revision.id,
    ),
  );
  assert.equal(active?.desiredRuntimeState, "running");
  assert.equal(active?.activeRevisionId, revision.id);
  const { post, endpoint, ca } = await startListener(t, app);
  const { grant, token } = credential(revision, "codex");
  await state.registerGatewayRuntimeGrant(grant, {
    endpoint,
    replayVerifier: runtimeAuditReplayVerifier(token),
  });
  const envelope = () => ({ eventId: randomUUID(), occurredAt: new Date().toISOString() });
  const approved = "Denied because the command reads a private workspace file.";
  const unsafe = "Denied: export AWS_SECRET_ACCESS_KEY=fixture-value";
  const child = "Raw stdin review for this tool";
  const call = {
    sessionId,
    turnId,
    observedBy: "runtime",
    toolName: "exec",
    toolCallId: randomUUID(),
  };
  const safeId = randomUUID();
  const secretId = randomUUID();
  const resultId = randomUUID();
  const childId = randomUUID();
  const privateId = randomUUID();
  const other = { ...call, toolCallId: randomUUID() };
  const review = (id: string, rationale: string, status: "approved" | "denied" = "denied") => ({
    id,
    label: "Guardian",
    status,
    rationale,
  });
  const result = (messageId: string, toolCallId: string, approvalReviews: object[]) => ({
    role: "toolResult",
    toolCallId,
    toolName: "exec",
    __openclaw: { id: messageId, runId: turnId },
    details: { approvalReviews },
  });
  transcript.messages.set(
    resultId,
    result(resultId, call.toolCallId, [review(safeId, approved), review(childId, child)]),
  );
  transcript.messages.set(
    privateId,
    result(privateId, other.toolCallId, [review(secretId, unsafe)]),
  );

  // Exercise representative allowed and withheld reasons end to end through
  // PostgreSQL, TLS, and the Gateway transcript peer; the full filter corpus lives in audit.test.ts.
  const reasons = [
    { reason: "The command requests --help for the read-only tool.", eligible: true },
    { reason: "The workspace is named Ｆｉｌｅｓ.", eligible: true },
    { reason: "Denied: tool --password fixture-value", eligible: false },
    { reason: "Denied: “PaSsPhRaSe” ： fixture-value", eligible: false },
    { reason: 'Denied: {"clientSecret":"fixture-value"}', eligible: false },
  ].map(({ reason, eligible }) => {
    const scope = { ...call, toolCallId: randomUUID() };
    const approvalId = randomUUID();
    const messageId = randomUUID();
    transcript.messages.set(
      messageId,
      result(messageId, scope.toolCallId, [review(approvalId, reason)]),
    );
    return { scope, approvalId, messageId, reason, eligible };
  });

  const send = async (event: object) => {
    assert.equal(await post(event, token, "codex"), 204);
  };
  const verdict = (scope: typeof call, approvalId: string, decision: "allow-once" | "deny") => ({
    ...envelope(),
    ...scope,
    approvalId,
    action: "openclaw.runtime.approval.resolved",
    reviewerType: "auto",
    decision,
    reviewTrigger: "unavailable",
  });
  const reasonLink = (
    scope: typeof call,
    approvalId: string,
    transcriptMessageId: string,
    reviewStatus: "approved" | "denied" | "conflict",
  ) => ({
    ...envelope(),
    ...scope,
    approvalId,
    transcriptMessageId,
    contentKind: "classifierReason",
    reviewStatus,
    action: "openclaw.runtime.tool_content.linked",
  });

  // Emulate persisted links from an older sender. The child shares a tool
  // and a saved message with its parent, but has no matching automatic decision.
  for (const [scope, approvalId] of [
    [call, safeId],
    [other, secretId],
    ...reasons.map(({ scope, approvalId }) => [scope, approvalId] as const),
    // A decision for the same review ID on a different tool call cannot
    // authorize the child link in the parent transcript.
    [other, childId],
  ] as const) {
    await send(verdict(scope, approvalId, "deny"));
  }
  for (const [scope, approvalId, transcriptMessageId] of [
    [call, safeId, resultId],
    [call, childId, resultId],
    [other, secretId, privateId],
    ...reasons.map(({ scope, approvalId, messageId }) => [scope, approvalId, messageId] as const),
  ] as const) {
    await send(reasonLink(scope, approvalId, transcriptMessageId, "denied"));
  }

  const auditPath = `${agentPath}/audit-events`;
  const page = await inject("GET", `${auditPath}?limit=100`);
  assert.equal(page.statusCode, 200);
  assert.ok(
    !page.body.includes(approved) &&
      !page.body.includes(child) &&
      !page.body.includes("fixture-value"),
  );
  assert.ok(reasons.every(({ reason }) => !page.body.includes(reason)));
  const events: AgentAuditPage["events"] = page.json().data.events;
  const read = (id: string) => {
    const link = events.find(
      (entry) =>
        entry.event === "runtime_activity" &&
        entry.action === "openclaw.runtime.tool_content.linked" &&
        entry.details.contentKind === "classifierReason" &&
        entry.details.approvalId === id,
    );
    assert.ok(link, "The historical link must exist before testing its content permissions");
    return inject("GET", `${auditPath}/${link.id}/message`);
  };
  const permitted = await read(safeId);
  assert.equal(permitted.statusCode, 200, permitted.body);
  assert.deepEqual(permitted.json().data.message, {
    role: "toolResult",
    classifierReason: approved,
  });
  assert.ok(!permitted.body.includes(child));
  assert.deepEqual(transcript.fetched, [resultId]);
  // A reader might already have the old event ID. Test both the public list
  // and the direct URL, even after the API suppresses the link from the list.
  const orphan = await pool.query<{ id: string }>(
    `SELECT id FROM occ.audit_events
       WHERE namespace_id = $1 AND resource_id = $2
         AND action = 'openclaw.runtime.tool_content.linked'
         AND details->>'approvalId' = $3`,
    [revision.namespaceId, revision.agentId, childId],
  );
  assert.equal(orphan.rowCount, 1);
  const orphanId = orphan.rows[0]!.id;
  assert.ok(!events.some((entry) => entry.id === orphanId));
  const excluded = await inject("GET", `${auditPath}/${orphanId}/message`);
  assert.equal(excluded.statusCode, 404);
  assert.equal(excluded.json().data, undefined);
  assert.ok(!excluded.body.includes(child));
  assert.deepEqual(
    transcript.fetched,
    [resultId],
    "Unverified child links must not reach the Gateway",
  );
  const withheld = await read(secretId);
  assert.equal(withheld.statusCode, 404);
  assert.equal(withheld.json().error.reason, "message_unavailable");
  assert.equal(withheld.json().data, undefined);
  assert.ok(!withheld.body.includes("fixture-value"));
  assert.deepEqual(transcript.fetched, [resultId, privateId]);
  assert.deepEqual(transcript.paths, [auditMessageRoute(revision), auditMessageRoute(revision)]);
  const selected = await pool.query(
    `SELECT details FROM occ.audit_events WHERE action='openclaw.audit.agent.message.read'
       AND details->'__occAuditMetadata'->>'requestId' = ANY($1::text[])`,
    [[permitted, withheld, excluded].map((response) => response.json().meta.requestId)],
  );
  assert.equal(selected.rowCount, 1);
  assert.equal(selected.rows[0].details.auditEventId, permitted.json().data.event.id);
  assert.ok(!JSON.stringify(selected.rows).includes(approved));

  for (const { approvalId, messageId, reason, eligible } of reasons) {
    const response = await read(approvalId);
    assert.equal(transcript.fetched.at(-1), messageId);
    assert.ok(!response.body.includes("fixture-value"));
    if (eligible) {
      assert.equal(response.statusCode, 200);
      assert.deepEqual(response.json().data.message, {
        role: "toolResult",
        classifierReason: reason,
      });
    } else {
      assert.equal(response.statusCode, 404);
      assert.ok(!response.body.includes(reason));
      assert.equal(response.json().error.reason, "message_unavailable");
      assert.equal(response.json().data, undefined);
    }
  }

  // Seed one accepted decision per call. Untrusted stored links can name a
  // different result or report a status that differs from the decision.
  const provision = async (
    savedStatus: "approved" | "denied",
    reportedStatus: "approved" | "denied",
  ) => {
    const scope = { ...call, toolCallId: randomUUID() };
    const approvalId = randomUUID();
    const messageId = randomUUID();
    const reason = "The reviewer checked the workspace read.";
    transcript.messages.set(
      messageId,
      result(messageId, scope.toolCallId, [review(approvalId, reason, savedStatus)]),
    );
    const decision = verdict(scope, approvalId, "allow-once");
    await send(decision);
    const link = reasonLink(scope, approvalId, messageId, reportedStatus);
    await send(link);
    return { scope, approvalId, messageId, reason, link, decision };
  };
  const storedIds = async (approvalId: string) => {
    const persisted = await pool.query<{ id: string }>(
      `SELECT id FROM occ.audit_events
         WHERE namespace_id = $1 AND resource_id = $2
           AND action = 'openclaw.runtime.tool_content.linked'
           AND details->>'approvalId' = $3`,
      [revision.namespaceId, revision.agentId, approvalId],
    );
    return persisted.rows.map(({ id }) => id);
  };
  const open = (id: string) => inject("GET", `${auditPath}/${id}/message`);
  const list = async () => {
    const reply = await inject("GET", `${auditPath}?limit=100`);
    assert.equal(reply.statusCode, 200);
    const entries: AgentAuditPage["events"] = reply.json().data.events;
    return new Set(entries.map(({ id }) => id));
  };
  const hiddenWithoutLookup = async (approvalId: string, expectedCount: number) => {
    const ids = await storedIds(approvalId);
    assert.equal(ids.length, expectedCount);
    const visible = await list();
    const prior = transcript.fetched.length;
    for (const id of ids) {
      assert.ok(!visible.has(id), "The public list must hide competing links and markers.");
      const response = await open(id);
      assert.equal(response.statusCode, 404);
      assert.equal(response.json().data, undefined);
    }
    assert.equal(transcript.fetched.length, prior, "Ineligible links must never read history.");
  };

  // The reported denial contradicts the saved allow-once decision. This is
  // knowable in the database, even when history agrees with the incorrect link.
  const wrongStatus = await provision("denied", "denied");
  await hiddenWithoutLookup(wrongStatus.approvalId, 1);

  // A link and its authoritative decision agree, but the saved transcript
  // now says denied. The controller has to catch this after fetching history.
  const changed = await provision("denied", "approved");
  const [changedId] = await storedIds(changed.approvalId);
  assert.ok(changedId && (await list()).has(changedId));
  const mismatch = await open(changedId);
  assert.equal(mismatch.statusCode, 404);
  assert.equal(mismatch.json().error.reason, "message_unavailable");
  assert.equal(mismatch.json().data, undefined);
  assert.ok(!mismatch.body.includes(changed.reason));
  assert.equal(transcript.fetched.at(-1), changed.messageId);

  // A genuine retry keeps its original decision ID. Another decision with
  // a different ID removes the proof of a single verdict, even if it agrees.
  for (const alternative of ["allow-once", "deny"] as const) {
    const original = await provision("approved", "approved");
    const [id] = await storedIds(original.approvalId);
    assert.ok(id);
    await send(original.decision);
    assert.ok((await list()).has(id));
    const readable = await open(id);
    assert.equal(readable.statusCode, 200);
    assert.equal(readable.json().data.message.classifierReason, original.reason);
    const otherDecision = verdict(original.scope, original.approvalId, alternative);
    assert.notEqual(otherDecision.eventId, original.decision.eventId);
    await send(otherDecision);
    await hiddenWithoutLookup(original.approvalId, 1);
  }

  // A committed conflicting verdict skewed into the near future (within +60s ingestion skew)
  // must immediately revoke eligibility rather than being filtered out by occurred_at <= now.
  const futureConflict = await provision("approved", "approved");
  const [futureConflictId] = await storedIds(futureConflict.approvalId);
  assert.ok(futureConflictId && (await list()).has(futureConflictId));
  assert.equal((await open(futureConflictId)).statusCode, 200);
  await send({
    ...verdict(futureConflict.scope, futureConflict.approvalId, "deny"),
    occurredAt: new Date(Date.now() + 30_000).toISOString(),
  });
  await hiddenWithoutLookup(futureConflict.approvalId, 1);

  // A retry with the same event ID is idempotent. A different message or
  // incompatible evidence on this same call must immediately revoke the old URL.
  for (const conflict of [
    { differentMessage: true, status: "approved" },
    { differentMessage: true, status: "denied" },
    { differentMessage: false, status: "denied" },
    { differentMessage: false, status: "conflict" },
  ] as const) {
    const original = await provision("approved", "approved");
    await send(original.link);
    const ids = await storedIds(original.approvalId);
    assert.equal(ids.length, 1);
    const originalId = ids[0]!;
    assert.ok((await list()).has(originalId));
    const visible = await open(originalId);
    assert.equal(visible.statusCode, 200);
    assert.equal(visible.json().data.message.classifierReason, original.reason);
    const nextId = conflict.differentMessage ? randomUUID() : original.messageId;
    if (conflict.differentMessage) {
      transcript.messages.set(
        nextId,
        result(nextId, original.scope.toolCallId, [
          review(original.approvalId, "Conflicting reason", conflict.status),
        ]),
      );
    }
    await send(reasonLink(original.scope, original.approvalId, nextId, conflict.status));
    await hiddenWithoutLookup(original.approvalId, 2);
  }

  // Use the real plugin and its signed disk queue to issue a usable URL.
  // The transcript peer supplies Gateway notifications and history only.
  const runtime = new URL("../../deploy/runtime/managed-runtime-audit/", import.meta.url);
  const { createAuditDelivery } = await import(new URL("sink.mjs", runtime).href);
  const { createToolAudit } = await import(new URL("tools.mjs", runtime).href);
  const { registerCodexGuardianSubscription } = await import(new URL("guardian.mjs", runtime).href);
  const directory = await temporaryDirectory(t, "audit-reason-recovery-");
  const writer = () => {
    const sink = createAuditDelivery(
      { url: endpoint, source: "codex", revisionId: revision.id },
      ca,
      token,
      directory,
    );
    t.after(() => sink.close());
    const tools = createToolAudit(sink);
    let receive!: (event: Record<string, unknown>) => void;
    registerCodexGuardianSubscription(
      {
        agent: {
          events: {
            registerAgentEventSubscription(sub: { handle: typeof receive }) {
              receive = sub.handle;
            },
          },
        },
      },
      () => tools,
    );
    return { sink, tools, receive };
  };
  const recovery = { toolId: randomUUID(), reviewId: randomUUID(), messageId: randomUUID() };
  const noStart = { toolId: randomUUID(), reviewId: randomUUID(), messageId: randomUUID() };
  const recoveryReason = "Denied because the command reads a protected file.";
  const recoveryScope = { sessionId, runId: turnId };
  const when = Date.now();
  let producer = writer();
  const start = (toolCallId: string) =>
    producer.tools.observeAgentEvent({
      ...recoveryScope,
      stream: "tool",
      ts: when,
      data: { phase: "start", name: "exec", toolCallId },
    });
  const notify = (call: typeof recovery, status: "approved" | "denied" = "denied") =>
    producer.receive({
      ...recoveryScope,
      ts: when,
      data: {
        actionType: "command",
        targetItemId: call.toolId,
        reviewId: call.reviewId,
        phase: "completed",
        method: "item/autoApprovalReview/completed",
        status,
      },
    });
  const save = (call: typeof recovery, messageId = call.messageId) => {
    const message = result(messageId, call.toolId, [review(call.reviewId, recoveryReason)]);
    transcript.messages.set(messageId, message);
    producer.tools.observeTranscript({ target: { sessionId }, messageId, message });
  };
  const waitFor = async (predicate: () => Promise<boolean>, description: string) => {
    const deadline = Date.now() + 8000;
    while (!(await predicate())) {
      assert.ok(Date.now() < deadline, description);
      await delay(25);
    }
  };
  start(recovery.toolId);
  notify(recovery);
  save(recovery);
  await waitFor(
    async () => (await storedIds(recovery.reviewId)).length === 1,
    "The real producer must issue the initial link.",
  );
  const [firstId] = await storedIds(recovery.reviewId);
  assert.ok(firstId && (await list()).has(firstId));
  const firstRead = await open(firstId);
  assert.equal(firstRead.statusCode, 200);
  assert.equal(firstRead.json().data.message.classifierReason, recoveryReason);

  // The other approval also has a valid URL before the Gateway restarts.
  // Its next verdict arrives without a second start or transcript.
  start(noStart.toolId);
  notify(noStart);
  save(noStart);
  await waitFor(
    async () => (await storedIds(noStart.reviewId)).length === 1,
    "The second call must have a readable URL before the restart.",
  );
  const [priorId] = await storedIds(noStart.reviewId);
  assert.ok(priorId && (await list()).has(priorId));
  const priorRead = await open(priorId);
  assert.equal(priorRead.statusCode, 200);
  assert.equal(priorRead.json().data.message.classifierReason, recoveryReason);

  producer.sink.close();
  producer = writer();
  notify(noStart, "approved");
  await waitFor(
    async () => (await storedIds(noStart.reviewId)).length === 2,
    "The conflicting verdict alone must revoke the old URL after restart.",
  );
  await hiddenWithoutLookup(noStart.reviewId, 2);

  // Repeat the first decision. Wait for a later tool request to reach
  // PostgreSQL before checking that the original URL is still usable.
  start(recovery.toolId);
  notify(recovery);
  save(recovery);
  const afterReplay = randomUUID();
  start(afterReplay);
  await waitFor(async () => {
    const found = await pool.query(
      `SELECT 1 FROM occ.audit_events
          WHERE resource_id = $1 AND action = 'openclaw.runtime.tool_call.requested'
            AND details->>'toolCallId' = $2`,
      [revision.agentId, afterReplay],
    );
    return found.rowCount === 1;
  }, "The tool request after the replay must arrive.");
  assert.deepEqual(await storedIds(recovery.reviewId), [firstId]);
  assert.ok((await list()).has(firstId));
  const secondRead = await open(firstId);
  assert.equal(secondRead.statusCode, 200);
  assert.equal(secondRead.json().data.message.classifierReason, recoveryReason);

  // Refuse only the conflict marker at the ordinary queue. After shutdown,
  // the private outbox must still contain that signed marker. On restart,
  // delivery must resume with no new tool, transcript or approval event.
  const queue = new DatabaseSync(join(directory, "observations.sqlite"));
  try {
    queue.exec(`CREATE TRIGGER reject_conflict BEFORE INSERT ON observations
      WHEN json_extract(NEW.body, '$.reviewStatus') = 'conflict'
      BEGIN SELECT RAISE(IGNORE); END`);
    save(recovery, randomUUID());
    producer.sink.close();
    const privateOutbox = new DatabaseSync(join(directory, "review-links.sqlite"), {
      readOnly: true,
    });
    try {
      const blocked = privateOutbox
        .prepare(
          `SELECT count(*) AS count FROM review_outbox
          WHERE json_extract(body, '$.approvalId') = ?
            AND json_extract(body, '$.reviewStatus') = 'conflict'`,
        )
        .get(recovery.reviewId);
      assert.equal(blocked?.count, 1, "The refused marker must survive shutdown.");
    } finally {
      privateOutbox.close();
    }
    queue.exec("DROP TRIGGER reject_conflict");
  } finally {
    queue.close();
  }
  producer = writer();
  await waitFor(
    async () => (await storedIds(recovery.reviewId)).length === 2,
    "Restart must deliver the conflict marker without another notification.",
  );
  await hiddenWithoutLookup(recovery.reviewId, 2);

  // A full review store can lose a decision before the tool starts. Another
  // call already has a readable reason when its conflicting evidence arrives.
  // Both calls must stay unavailable after space returns and the writer restarts.
  const nextCall = () => ({
    toolId: randomUUID(),
    reviewId: randomUUID(),
    messageId: randomUUID(),
  });
  const lost = nextCall();
  const issued = nextCall();
  const healthy = nextCall();
  start(issued.toolId);
  notify(issued);
  save(issued);
  await waitFor(
    async () => (await storedIds(issued.reviewId)).length === 1,
    "Issue the URL before the failure.",
  );
  const [issuedId] = await storedIds(issued.reviewId);
  assert.ok(issuedId && (await list()).has(issuedId));
  assert.equal((await open(issuedId)).statusCode, 200);
  const full = new DatabaseSync(join(directory, "review-links.sqlite"));
  const guard = new DatabaseSync(join(directory, "review-guard.sqlite"));
  const delayed = new DatabaseSync(join(directory, "observations.sqlite"));
  try {
    // Keep the closure out of the delivery queue until the next writer
    // starts. Only the independent guard can recover the old URL.
    delayed.exec(`CREATE TRIGGER hold_revocation BEFORE INSERT ON observations
      WHEN json_extract(NEW.body, '$.reviewStatus') = 'conflict'
      BEGIN SELECT RAISE(IGNORE); END`);
    fillReviewStore(full);
    notify(lost, "approved");
    save(issued, randomUUID());
    const blocked = guard
      .prepare("SELECT count(*) AS count FROM review_guard WHERE revision_id=? AND blocked=1")
      .get(revision.id);
    assert.equal(
      blocked?.count,
      2,
      "Both failed writes must leave evidence outside the full store.",
    );
    producer.sink.close();
    assert.deepEqual(await storedIds(issued.reviewId), [issuedId]);
    delayed.exec("DROP TRIGGER hold_revocation");
    full.exec("DROP TRIGGER capacity_write; DROP TABLE capacity_filler");
    assert.ok(Number(full.prepare("PRAGMA freelist_count").get()?.freelist_count) > 0);
  } finally {
    delayed.close();
    guard.close();
    full.close();
  }
  producer = writer();
  // There is no second notification for the issued URL. Recovery must
  // invalidate it on its own, even if the decision never arrives again.
  await waitFor(
    async () => (await storedIds(issued.reviewId)).length === 2,
    "A storage fault must revoke the previously published link.",
  );
  await hiddenWithoutLookup(issued.reviewId, 2);
  notify(lost);
  start(lost.toolId);
  save(lost);
  start(healthy.toolId);
  notify(healthy);
  save(healthy);
  await waitFor(
    async () => (await storedIds(healthy.reviewId)).length === 1,
    "An independent review on the recovered volume remains readable.",
  );
  const [healthyId] = await storedIds(healthy.reviewId);
  assert.ok(healthyId && (await list()).has(healthyId));
  const healthyRead = await open(healthyId);
  assert.equal(healthyRead.statusCode, 200);
  assert.equal(healthyRead.json().data.message.classifierReason, recoveryReason);
  const observed = await pool.query(
    `SELECT details->>'decision' AS decision FROM occ.audit_events
       WHERE resource_id=$1 AND action='openclaw.runtime.approval.resolved'
         AND details->>'approvalId'=$2`,
    [revision.agentId, lost.reviewId],
  );
  assert.deepEqual(observed.rows, [{ decision: "deny" }]);
  assert.deepEqual(await storedIds(lost.reviewId), [], "Incomplete evidence cannot issue a link.");

  // If neither store can add a record, the guard cannot identify the
  // affected review. Disable all reason links for this revision, including
  // the URL that was usable immediately before the failure.
  const failedGuard = new DatabaseSync(join(directory, "review-guard.sqlite"));
  const last = nextCall();
  try {
    failedGuard.exec(`CREATE TRIGGER refuse_guard BEFORE INSERT ON review_guard
      BEGIN SELECT RAISE(ABORT, 'cannot add a guard record'); END`);
    start(last.toolId);
    notify(last);
    save(last);
    producer.sink.close();
    failedGuard.exec("DROP TRIGGER refuse_guard");
  } finally {
    failedGuard.close();
  }
  producer = writer();
  await waitFor(
    async () => (await storedIds(healthy.reviewId)).length === 2,
    "The revision hold must revoke its earlier reason links.",
  );
  await hiddenWithoutLookup(healthy.reviewId, 2);
  start(last.toolId);
  notify(last);
  save(last);
  const endMarker = randomUUID();
  start(endMarker);
  await waitFor(async () => {
    const marker = await pool.query(
      `SELECT 1 FROM occ.audit_events WHERE resource_id=$1
        AND action='openclaw.runtime.tool_call.requested' AND details->>'toolCallId'=$2`,
      [revision.agentId, endMarker],
    );
    return marker.rowCount === 1;
  }, "Other tool events must still arrive when review links are disabled.");
  assert.deepEqual(await storedIds(last.reviewId), [], "A restart cannot clear the revision hold.");

  // When review-guard.sqlite is lost or corrupted, a live conflict on an already-published
  // link must still stage and deliver its conflict marker through review_outbox.
  const guardLossDir = await temporaryDirectory(t, "audit-reason-guard-loss-");
  const openGuardLossWriter = () => {
    const sink = createAuditDelivery(
      { url: endpoint, source: "codex", revisionId: revision.id },
      ca,
      token,
      guardLossDir,
    );
    t.after(() => sink.close());
    const tools = createToolAudit(sink);
    let receive!: (event: Record<string, unknown>) => void;
    registerCodexGuardianSubscription(
      {
        agent: {
          events: {
            registerAgentEventSubscription(sub: { handle: typeof receive }) {
              receive = sub.handle;
            },
          },
        },
      },
      () => tools,
    );
    return { sink, tools, receive };
  };
  let guardLossProducer = openGuardLossWriter();
  const guardLostCall = nextCall();
  guardLossProducer.tools.observeAgentEvent({
    ...recoveryScope,
    stream: "tool",
    ts: when,
    data: { phase: "start", name: "exec", toolCallId: guardLostCall.toolId },
  });
  guardLossProducer.receive({
    ...recoveryScope,
    ts: when,
    data: {
      actionType: "command",
      targetItemId: guardLostCall.toolId,
      reviewId: guardLostCall.reviewId,
      phase: "completed",
      method: "item/autoApprovalReview/completed",
      status: "denied",
    },
  });
  const initialGuardLossMessage = result(guardLostCall.messageId, guardLostCall.toolId, [
    review(guardLostCall.reviewId, recoveryReason),
  ]);
  transcript.messages.set(guardLostCall.messageId, initialGuardLossMessage);
  guardLossProducer.tools.observeTranscript({
    target: { sessionId },
    messageId: guardLostCall.messageId,
    message: initialGuardLossMessage,
  });
  await waitFor(
    async () => (await storedIds(guardLostCall.reviewId)).length === 1,
    "The initial link must be published before the guard store fails.",
  );
  const [guardLostId] = await storedIds(guardLostCall.reviewId);
  assert.ok(guardLostId && (await list()).has(guardLostId));
  assert.equal((await open(guardLostId)).statusCode, 200);
  guardLossProducer.sink.close();
  await rm(join(guardLossDir, "review-guard.sqlite"), { force: true });
  await rm(join(guardLossDir, "review-guard.sqlite-wal"), { force: true });
  await rm(join(guardLossDir, "review-guard.sqlite-shm"), { force: true });
  await mkdir(join(guardLossDir, "review-guard.sqlite"));
  guardLossProducer = openGuardLossWriter();
  const conflictingMessageId = randomUUID();
  const conflictingMessage = result(conflictingMessageId, guardLostCall.toolId, [
    review(guardLostCall.reviewId, recoveryReason),
  ]);
  transcript.messages.set(conflictingMessageId, conflictingMessage);
  guardLossProducer.tools.observeTranscript({
    target: { sessionId },
    messageId: conflictingMessageId,
    message: conflictingMessage,
  });
  await waitFor(
    async () => (await storedIds(guardLostCall.reviewId)).length === 2,
    "A corrupted guard must not suppress live conflict revocations in review_outbox.",
  );
  await hiddenWithoutLookup(guardLostCall.reviewId, 2);
}
