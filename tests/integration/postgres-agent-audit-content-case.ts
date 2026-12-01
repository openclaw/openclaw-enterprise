import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once, type EventEmitter } from "node:events";
import type { IncomingMessage } from "node:http";
import { createServer } from "node:https";
import { createRequire } from "node:module";
import type { TestContext } from "node:test";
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
  const { post, endpoint } = await startListener(t, app);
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
  const review = (id: string, rationale: string) => ({
    id,
    label: "Guardian",
    status: "denied",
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

  // Emulate persisted links from an older sender. The child shares a tool
  // and a saved message with its parent, but has no matching automatic decision.
  for (const [scope, approvalId] of [
    [call, safeId],
    [other, secretId],
    // A decision for the same review ID on a different tool call cannot
    // authorize the child link in the parent transcript.
    [other, childId],
  ] as const) {
    assert.equal(
      await post(
        {
          ...envelope(),
          ...scope,
          approvalId,
          action: "openclaw.runtime.approval.resolved",
          reviewerType: "auto",
          decision: "deny",
          reviewTrigger: "unavailable",
        },
        token,
        "codex",
      ),
      204,
    );
  }
  for (const [scope, approvalId, transcriptMessageId] of [
    [call, safeId, resultId],
    [call, childId, resultId],
    [other, secretId, privateId],
  ] as const) {
    assert.equal(
      await post(
        {
          ...envelope(),
          ...scope,
          approvalId,
          transcriptMessageId,
          contentKind: "classifierReason",
          action: "openclaw.runtime.tool_content.linked",
        },
        token,
        "codex",
      ),
      204,
    );
  }

  const auditPath = `${agentPath}/audit-events`;
  const page = await inject("GET", auditPath);
  assert.equal(page.statusCode, 200);
  assert.ok(
    !page.body.includes(approved) &&
      !page.body.includes(child) &&
      !page.body.includes("fixture-value"),
  );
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
}
