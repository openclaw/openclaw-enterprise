import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import type { AgentAuditPage, AgentRevision } from "../../packages/contracts/src/index.ts";

import Fastify from "../../apps/controller/node_modules/fastify/fastify.js";
import { registerGatewayRuntimeAudit } from "../../apps/controller/src/http/runtime-audit.ts";
import { PostgresPlatformState } from "../../packages/occ/src/index.ts";
import { auditMessageRoute } from "../../apps/controller/src/gateway/audit-message-route.ts";
import {
  createRuntimeAuditReplaySigner,
  runtimeAuditReplayVerifier,
} from "../../packages/audit/src/index.ts";
import { startAuditTranscriptPeer } from "../helpers/audit-transcript-peer.ts";
import type { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { withPool } from "../helpers/postgres-database.mjs";
import { createRuntimeAuditHarness, readAllAuditEvents } from "../helpers/runtime-audit-harness.ts";
import { waitUntil } from "../helpers/wait-for.ts";
import type { CheckDisclosure } from "./postgres-agent-audit-disclosure-case.ts";
import { credential, startListener } from "./postgres-agent-audit-gateway-case.ts";

type Fixture = Awaited<ReturnType<typeof createPostgresAgentApp>>;

async function classifierGateway(
  t: TestContext,
  app: Fixture["app"],
  state: PostgresPlatformState,
  revision: Pick<AgentRevision, "id" | "namespaceId" | "agentId">,
) {
  const { post, endpoint, ca } = await startListener(t, app);
  const { token, grant } = credential(revision, "codex");
  await state.registerGatewayRuntimeGrant(grant, {
    endpoint,
    replayVerifier: runtimeAuditReplayVerifier(token),
  });
  const sign = createRuntimeAuditReplaySigner(token);
  return {
    endpoint,
    ca,
    token,
    async send(event: object) {
      assert.equal(await post(event, token, "codex"), 204);
    },
    signedEvent(event: object) {
      const fields = {
        revisionId: revision.id,
        source: "codex",
        endpoint,
        body: JSON.stringify(event),
      };
      return { version: 1, ...fields, ...sign(fields) };
    },
    async replay(event: object) {
      assert.equal(await post(event, token, "codex", "/internal/runtime-audit/replay"), 204);
    },
  };
}

function classifierEvents(sessionId: string, turnId: string) {
  const envelope = () => ({ eventId: randomUUID(), occurredAt: new Date().toISOString() });
  const call = {
    sessionId,
    turnId,
    observedBy: "runtime",
    toolName: "exec",
    toolCallId: randomUUID(),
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
  return { envelope, call, verdict, reasonLink };
}

export async function checkHistoricalClassifierReads(
  t: TestContext,
  pool: Fixture["pool"],
  namespaceId: string,
  upgrade: () => Promise<void>,
) {
  const state = new PostgresPlatformState(pool);
  // Read only identity columns present at this historical prefix. The current
  // revision decoder also needs fields introduced after audit retention.
  const historical = await pool.query<Pick<AgentRevision, "id" | "namespaceId" | "agentId">>(
    'SELECT id, namespace_id AS "namespaceId", agent_id AS "agentId" FROM occ.agent_revisions WHERE namespace_id=$1',
    [namespaceId],
  );
  assert.equal(historical.rowCount, 1);
  const revision = historical.rows[0]!;
  const { agentId } = revision;
  const app = Fastify();
  registerGatewayRuntimeAudit(app, state);
  t.after(() => app.close());
  const { send, signedEvent, replay } = await classifierGateway(t, app, state, revision);
  const { call, verdict, reasonLink } = classifierEvents(randomUUID(), randomUUID());
  const earlier = "2020-01-01T00:00:00.000Z";
  const pairTime = "2020-01-01T00:00:01.000Z";
  const later = "2020-01-01T00:00:02.000Z";
  const seed = async (conflict: "verdict" | "transcript" | "none") => {
    const scope = { ...call, toolCallId: randomUUID() };
    const approvalId = randomUUID();
    const occurredAt = conflict === "none" ? later : pairTime;
    const decision = { ...verdict(scope, approvalId, "deny"), occurredAt };
    const link = { ...reasonLink(scope, approvalId, randomUUID(), "denied"), occurredAt };
    await send(decision);
    await send(link);
    const saved = await pool.query<{ id: string }>(
      "SELECT id FROM occ.audit_events WHERE resource_id=$1 AND details->>'approvalId'=$2 AND action=$3",
      [agentId, approvalId, link.action],
    );
    assert.equal(saved.rowCount, 1);
    // The contradictory evidence arrives last but expires first.
    const old = { eventId: randomUUID(), occurredAt: earlier };
    if (conflict === "verdict") {
      await send({ ...decision, ...old, decision: "allow-once" });
    } else if (conflict === "transcript") {
      await send({ ...link, ...old, transcriptMessageId: randomUUID() });
    }
    const signed = [decision, link].map(signedEvent);
    return { id: saved.rows[0]!.id, signed };
  };

  // All three reviews predate the trigger. Only the migration can record these conflicts.
  const conflicting = await seed("verdict");
  const transcript = await seed("transcript");
  const clean = await seed("none");
  const stored = async () =>
    (
      await pool.query<{ id: string }>(
        "SELECT id FROM occ.audit_events WHERE resource_id=$1 AND occurred_at >= $2 ORDER BY id",
        [agentId, pairTime],
      )
    ).rows;
  const pairs = await stored();
  assert.equal(pairs.length, 6);
  await upgrade();

  const checkVisibility = () =>
    state.transact(async (unit) => {
      const page = await state.listAgentAuditInTransaction(unit, namespaceId, agentId, {
        start: earlier,
        end: later,
        limit: 10,
      });
      const links = page.filter(
        (event) =>
          event.event === "runtime_activity" &&
          event.action === "openclaw.runtime.tool_content.linked",
      );
      assert.deepEqual(
        links.map((event) => event.id),
        [clean.id],
      );
      for (const { id } of [conflicting, transcript, clean]) {
        const link = await state.findAgentAuditMessageLink(unit, namespaceId, agentId, id);
        assert.equal(link?.id, id === clean.id ? clean.id : undefined);
      }
    });
  await checkVisibility();
  await pool.query(
    `INSERT INTO occ.audit_metadata_retention_policy(installation_id,version,retention_days,updated_by)
     SELECT id,$1,1,'fixture' FROM occ.installation`,
    [randomUUID()],
  );
  const expire = async (count: number) => {
    const result = await pool.query<{ n: number }>("SELECT occ.expire_audit_metadata($1) AS n", [
      count,
    ]);
    assert.equal(result.rows[0]!.n, count);
  };
  await expire(2);
  assert.deepEqual(await stored(), pairs);
  await checkVisibility();

  // The same signed pairs must stay hidden even after all their original rows are gone.
  await expire(4);
  assert.equal((await stored()).length, 2);
  await checkVisibility();
  for (const event of [...conflicting.signed, ...transcript.signed]) {
    await replay(event);
  }
  assert.deepEqual(await stored(), pairs);
  await checkVisibility();
}

export async function checkClassifierReads(
  t: TestContext,
  fixture: Pick<
    Fixture,
    "principal" | "app" | "state" | "computeDriver" | "controller" | "inject" | "pool"
  >,
  agentPath: string,
  gatewayKey: string,
  migrationUrl: string,
  checkDisclosure: CheckDisclosure,
  revokeContent: () => Promise<number>,
) {
  const { controller, computeDriver, inject, state, app, pool } = fixture;
  const sessionId = randomUUID();
  const turnId = randomUUID();
  const transcript = await startAuditTranscriptPeer(t, { gatewayKey, sessionId });
  const serving = {
    ...computeDriver,
    id: "audit-reason-compute",
    getGatewayEndpoint: () => transcript.endpoint,
  };
  controller.registerDriver(serving);
  controller.selectDriver("compute", serving.id);

  // Deploy a fresh Codex revision and make only that revision active before reading its transcript.
  const deployed = await inject("POST", `${agentPath}/deploy`, { development: true });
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

  const { endpoint, ca, token, send, signedEvent, replay } = await classifierGateway(
    t,
    app,
    state,
    revision,
  );
  const auditPath = `${agentPath}/audit-events`;
  const readPage = async (cursor?: string): Promise<AgentAuditPage> => {
    const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "?limit=100";
    const reply = await inject("GET", auditPath + query);
    assert.equal(reply.statusCode, 200, reply.body);
    return reply.json().data;
  };
  const listIds = async () => new Set((await readAllAuditEvents(readPage)).map(({ id }) => id));
  const open = (id: string) => inject("GET", `${auditPath}/${id}/message`);
  const { envelope, call, verdict, reasonLink } = classifierEvents(sessionId, turnId);
  const review = (id: string, rationale: string, status: "approved" | "denied" = "denied") => ({
    id,
    label: "Guardian",
    status,
    rationale,
  });
  const result = (
    messageId: string,
    toolCallId: string,
    approvalReviews: object[],
    extra?: { toolName?: string; truncated?: boolean },
  ) => ({
    role: "toolResult",
    toolCallId,
    toolName: extra?.toolName ?? "exec",
    __openclaw: { id: messageId, runId: turnId, ...(extra?.truncated ? { truncated: true } : {}) },
    details: { approvalReviews },
  });
  const argLink = (scope: typeof call, transcriptMessageId: string) => ({
    ...envelope(),
    ...scope,
    transcriptMessageId,
    contentKind: "arguments",
    action: "openclaw.runtime.tool_content.linked",
  });
  const storedIds = async (approvalId: string) =>
    (
      await pool.query<{ id: string }>(
        `SELECT id FROM occ.audit_events
           WHERE namespace_id = $1 AND resource_id = $2
             AND action = 'openclaw.runtime.tool_content.linked'
             AND details->>'approvalId' = $3`,
        [revision.namespaceId, revision.agentId, approvalId],
      )
    ).rows.map(({ id }) => id);
  const storedArgId = async (transcriptMessageId: string) => {
    const row = await pool.query<{ id: string }>(
      `SELECT id FROM occ.audit_events
         WHERE namespace_id = $1 AND resource_id = $2
           AND action = 'openclaw.runtime.tool_content.linked'
           AND details->>'contentKind' = 'arguments'
           AND details->>'transcriptMessageId' = $3`,
      [revision.namespaceId, revision.agentId, transcriptMessageId],
    );
    assert.equal(row.rowCount, 1);
    return row.rows[0]!.id;
  };
  const hiddenWithoutLookup = async (approvalId: string, expectedCount: number) => {
    const ids = await storedIds(approvalId);
    assert.equal(ids.length, expectedCount);
    const visible = await listIds();
    const prior = transcript.fetched.length;
    for (const id of ids) {
      assert.ok(!visible.has(id), "The public list must hide competing links and markers.");
      const response = await open(id);
      assert.equal(response.statusCode, 404);
      assert.equal(response.json().data, undefined);
    }
    assert.equal(transcript.fetched.length, prior, "Ineligible links must never read history.");
  };

  // 1. Representative allowed and withheld classifier reasons end-to-end through Postgres & WS peer.
  const approved = "Denied because the command reads a private workspace file.";
  const unsafe = "Denied: export AWS_SECRET_ACCESS_KEY=fixture-value";
  const child = "Raw stdin review for this tool";
  const safeId = randomUUID();
  const secretId = randomUUID();
  const resultId = randomUUID();
  const childId = randomUUID();
  const privateId = randomUUID();
  const other = { ...call, toolCallId: randomUUID() };
  transcript.messages.set(
    resultId,
    result(resultId, call.toolCallId, [review(safeId, approved), review(childId, child)]),
  );
  transcript.messages.set(
    privateId,
    result(privateId, other.toolCallId, [review(secretId, unsafe)]),
  );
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

  for (const [scope, approvalId] of [
    [call, safeId],
    [other, secretId],
    ...reasons.map(({ scope, approvalId }) => [scope, approvalId] as const),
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

  const events = await readAllAuditEvents(readPage);
  const serialized = JSON.stringify(events);
  assert.ok(
    !serialized.includes(approved) &&
      !serialized.includes(child) &&
      !serialized.includes("fixture-value"),
  );
  assert.ok(reasons.every(({ reason }) => !serialized.includes(reason)));
  const readByApproval = (id: string) => {
    const link = events.find(
      (entry) =>
        entry.event === "runtime_activity" &&
        entry.action === "openclaw.runtime.tool_content.linked" &&
        entry.details.contentKind === "classifierReason" &&
        entry.details.approvalId === id,
    );
    assert.ok(link);
    return open(link.id);
  };
  const permitted = await readByApproval(safeId);
  assert.equal(permitted.statusCode, 200, permitted.body);
  assert.deepEqual(permitted.json().data.message, {
    role: "toolResult",
    classifierReason: approved,
  });
  assert.ok(!permitted.body.includes(child));
  assert.deepEqual(transcript.fetched, [resultId]);

  // Orphan child link (verdict belongs to another tool call) is hidden and never touches Gateway.
  const [orphanId] = await storedIds(childId);
  assert.ok(orphanId && !events.some((entry) => entry.id === orphanId));
  const excluded = await open(orphanId);
  assert.equal(excluded.statusCode, 404);
  assert.deepEqual(transcript.fetched, [resultId]);

  const withheld = await readByApproval(secretId);
  assert.equal(withheld.statusCode, 404);
  assert.equal(withheld.json().error.reason, "message_unavailable");
  assert.ok(!withheld.body.includes("fixture-value"));
  assert.deepEqual(transcript.fetched, [resultId, privateId]);
  assert.deepEqual(transcript.paths, [auditMessageRoute(revision), auditMessageRoute(revision)]);

  await waitUntil(
    "all three disclosure decisions to settle",
    () => state.auditDelivery.health().queuedEvents === 0,
  );
  const disclosureRows = await pool.query(
    `SELECT details FROM occ.audit_events WHERE action='openclaw.audit.agent.message.read'
       AND details->'__occAuditMetadata'->>'requestId' = ANY($1::text[])`,
    [[permitted, withheld, excluded].map((response) => response.json().meta.requestId)],
  );
  assert.equal(disclosureRows.rowCount, 1);
  assert.equal(disclosureRows.rows[0].details.auditEventId, permitted.json().data.event.id);
  assert.ok(!JSON.stringify(disclosureRows.rows).includes(approved));

  for (const { approvalId, messageId, reason, eligible } of reasons) {
    const response = await readByApproval(approvalId);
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
      assert.equal(response.json().error.reason, "message_unavailable");
      assert.ok(!response.body.includes(reason));
    }
  }

  // 2. contentKind: "arguments" readback, Codex bash/exec_command normalization, truncated: true
  //    handling (allowed for tool links, rejected for user messages), duplicate toolCall ID, and runId mismatch.
  const bashCommand = "/usr/bin/bash -c 'cat notes/readme.txt'";
  const argCases = [
    {
      label: "read file path",
      toolName: "read",
      rawName: "read",
      args: { path: "notes/readme.txt" },
      expected: { path: "notes/readme.txt" },
      truncated: false,
    },
    {
      label: "codex bash normalized to exec",
      toolName: "exec",
      rawName: "bash",
      args: { command: bashCommand, cwd: "/sandbox/work" },
      expected: { command: bashCommand, cwd: "/sandbox/work" },
      truncated: false,
    },
    {
      label: "codex exec_command with sibling truncated: true",
      toolName: "exec",
      rawName: "exec_command",
      args: { command: bashCommand, cwd: "/sandbox/work" },
      expected: { command: bashCommand, cwd: "/sandbox/work" },
      truncated: true,
    },
  ] as const;
  for (const entry of argCases) {
    const scope = { ...call, toolName: entry.toolName, toolCallId: randomUUID() };
    const messageId = randomUUID();
    transcript.messages.set(messageId, {
      role: "assistant",
      __openclaw: { id: messageId, runId: turnId, ...(entry.truncated ? { truncated: true } : {}) },
      content: [
        { type: "text", text: "large output truncated by maxChars" },
        { type: "toolCall", id: scope.toolCallId, name: entry.rawName, arguments: entry.args },
      ],
    });
    await send(argLink(scope, messageId));
    const linkId = await storedArgId(messageId);
    const reply = await open(linkId);
    assert.equal(reply.statusCode, 200, `${entry.label}: ${reply.body}`);
    assert.deepEqual(reply.json().data.message, { role: "assistant", arguments: entry.expected });
  }
  // Truncated sibling output on a toolResult still serves its untruncated classifierReason.
  {
    const scope = { ...call, toolCallId: randomUUID() };
    const approvalId = randomUUID();
    const messageId = randomUUID();
    const reason = "Large stdout was truncated but rationale stays intact.";
    transcript.messages.set(
      messageId,
      result(messageId, scope.toolCallId, [review(approvalId, reason)], {
        toolName: "bash",
        truncated: true,
      }),
    );
    await send(verdict(scope, approvalId, "deny"));
    await send(reasonLink(scope, approvalId, messageId, "denied"));
    const [linkId] = await storedIds(approvalId);
    assert.ok(linkId);
    const reply = await open(linkId);
    assert.equal(reply.statusCode, 200, reply.body);
    assert.deepEqual(reply.json().data.message, { role: "toolResult", classifierReason: reason });
  }
  // Duplicate toolCall ID or runId mismatch on assistant arguments fails closed (404).
  for (const kind of ["duplicate", "wrongRun"] as const) {
    const scope = { ...call, toolCallId: randomUUID() };
    const messageId = randomUUID();
    const block = {
      type: "toolCall",
      id: scope.toolCallId,
      name: "bash",
      arguments: { command: bashCommand },
    };
    transcript.messages.set(messageId, {
      role: "assistant",
      __openclaw: { id: messageId, runId: kind === "wrongRun" ? randomUUID() : turnId },
      content: kind === "duplicate" ? [block, block] : [block],
    });
    await send(argLink(scope, messageId));
    const linkId = await storedArgId(messageId);
    const reply = await open(linkId);
    assert.equal(reply.statusCode, 404, kind);
    assert.equal(reply.json().error.reason, "message_unavailable");
  }
  // User turn messages still reject __openclaw.truncated: true.
  {
    const userTurnId = randomUUID();
    const userMsgId = randomUUID();
    await send({
      ...envelope(),
      action: "openclaw.runtime.turn.started",
      sessionId,
      turnId: userTurnId,
      messageId: userMsgId,
      messageLink: "linked",
    });
    const turnRow = await pool.query<{ id: string }>(
      `SELECT id FROM occ.audit_events
         WHERE namespace_id = $1 AND resource_id = $2
           AND action = 'openclaw.runtime.turn.started' AND details->>'turnId' = $3`,
      [revision.namespaceId, revision.agentId, userTurnId],
    );
    const turnEventId = turnRow.rows[0]!.id;
    transcript.messages.set(userMsgId, {
      role: "user",
      content: "hello analyst",
      __openclaw: { id: userMsgId, runId: userTurnId },
    });
    const okUser = await open(turnEventId);
    assert.equal(okUser.statusCode, 200, okUser.body);
    assert.deepEqual(okUser.json().data.message, { role: "user", text: "hello analyst" });
    // Keep three links within one millisecond in an isolated historical window. Only
    // the last lacks the revision needed for projection. The second page must reject
    // even that invalid lookahead before disclosing its otherwise valid first event.
    // IDs sort in the opposite order so rounding the timestamps cannot preserve the page.
    const newest = "aud_00000000-0000-4000-8000-000000000001";
    const middle = "aud_00000000-0000-4000-8000-000000000002";
    const invalid = "aud_00000000-0000-4000-8000-000000000003";
    const inserted = await pool.query(
      `INSERT INTO occ.audit_events
         (id, occurred_at, kind, actor_id, action, namespace_id, resource_kind, resource_id, outcome, details)
       SELECT copy.id, copy.at::timestamptz, kind, actor_id, action, namespace_id, resource_kind,
              resource_id, outcome, CASE WHEN copy.invalid THEN details - 'agentRevisionId' ELSE details END
       FROM occ.audit_events
       CROSS JOIN (VALUES ($2::text, '2020-01-02T00:00:00.000003Z', false),
                          ($3::text, '2020-01-02T00:00:00.000002Z', false),
                          ($4::text, '2020-01-02T00:00:00.000001Z', true)) AS copy(id, at, invalid)
       WHERE audit_events.id = $1`,
      [turnEventId, newest, middle, invalid],
    );
    assert.equal(inserted.rowCount, 3);
    const first = await inject("GET", `${auditPath}?end=2020-01-02T00:00:00.001Z&limit=1`);
    assert.equal(first.statusCode, 200, first.body);
    const page: AgentAuditPage = first.json().data;
    assert.equal(page.events.length, 1);
    assert.equal(page.events[0]?.id, newest);
    assert.equal(page.events[0]?.occurredAt, "2020-01-02T00:00:00.000003Z");
    const linked = await open(newest);
    assert.equal(linked.statusCode, 200, linked.body);
    assert.deepEqual(linked.json().data.event, page.events[0]);
    assert.deepEqual(linked.json().data.message, { role: "user", text: "hello analyst" });
    assert.equal((await open(middle)).statusCode, 200);
    assert.ok(page.nextCursor);
    const before = transcript.fetched.length;
    const blocked = await inject(
      "GET",
      `${auditPath}?cursor=${encodeURIComponent(page.nextCursor)}`,
    );
    const invalidLink = await open(invalid);
    for (const refusal of [blocked, invalidLink]) {
      assert.equal(refusal.statusCode, 503, refusal.body);
      assert.equal(refusal.json().data, undefined);
      assert.ok(refusal.json().meta.requestId);
      const disclosures = await pool.query(
        `SELECT id FROM occ.audit_events WHERE kind = 'access'
           AND action IN ('openclaw.audit.agent.read', 'openclaw.audit.agent.message.read')
           AND details->'__occAuditMetadata'->>'requestId' = $1`,
        [refusal.json().meta.requestId],
      );
      assert.equal(disclosures.rowCount, 0);
    }
    assert.equal(transcript.fetched.length, before);

    transcript.messages.set(userMsgId, {
      role: "user",
      content: "truncated user prompt",
      __openclaw: { id: userMsgId, runId: userTurnId, truncated: true },
    });
    const truncatedUser = await open(turnEventId);
    assert.equal(truncatedUser.statusCode, 404);
    assert.equal(truncatedUser.json().error.reason, "message_unavailable");
    assert.ok(!truncatedUser.body.includes("truncated user prompt"));
  }

  // 3. Provenance revocation: status mismatch, transcript drift, duplicate verdict (incl. +30s skew), and conflicting links.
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
  await hiddenWithoutLookup((await provision("denied", "denied")).approvalId, 1);

  const changed = await provision("denied", "approved");
  const [changedId] = await storedIds(changed.approvalId);
  assert.ok(changedId && (await listIds()).has(changedId));
  const mismatch = await open(changedId);
  assert.equal(mismatch.statusCode, 404);
  assert.equal(mismatch.json().error.reason, "message_unavailable");
  assert.ok(!mismatch.body.includes(changed.reason));

  for (const alternative of ["allow-once", "deny"] as const) {
    const original = await provision("approved", "approved");
    const [id] = await storedIds(original.approvalId);
    assert.ok(id);
    await send(original.decision);
    assert.equal((await open(id)).statusCode, 200);
    await send(verdict(original.scope, original.approvalId, alternative));
    await hiddenWithoutLookup(original.approvalId, 1);
  }

  await t.test("expiry and signed replay cannot restore a conflicting review", async () => {
    const scope = { ...call, toolCallId: randomUUID() };
    const approvalId = randomUUID();
    const messageId = randomUUID();
    transcript.messages.set(
      messageId,
      result(messageId, scope.toolCallId, [review(approvalId, approved)]),
    );

    // The conflict arrives last but expires first. Use a window before the pagination fixture.
    const decision = {
      ...verdict(scope, approvalId, "deny"),
      occurredAt: "2020-01-01T00:00:00.002Z",
    };
    const link = {
      ...reasonLink(scope, approvalId, messageId, "denied"),
      occurredAt: "2020-01-01T00:00:00.003Z",
    };
    const signed = [decision, link].map(signedEvent);
    const ids = async () =>
      (
        await pool.query<{ id: string }>(
          `SELECT id FROM occ.audit_events WHERE namespace_id=$1 AND resource_id=$2
          AND details->>'approvalId'=$3 ORDER BY occurred_at`,
          [revision.namespaceId, revision.agentId, approvalId],
        )
      ).rows.map(({ id }) => id);
    await send(decision);
    await send(link);
    const pair = await ids();
    assert.equal(pair.length, 2);
    const id = pair[1]!;
    const visibility = async () => {
      const page = await inject("GET", `${auditPath}?end=${link.occurredAt}&limit=100`);
      assert.equal(page.statusCode, 200, page.body);
      const data: AgentAuditPage = page.json().data;
      assert.equal(data.nextCursor, null);
      const before = transcript.fetched.length;
      const reply = await open(id);
      return {
        listed: data.events.some((event) => event.id === id),
        status: reply.statusCode,
        reason: reply.json().data?.message?.classifierReason,
        lookups: transcript.fetched.length - before,
      };
    };
    assert.deepEqual(await visibility(), {
      listed: true,
      status: 200,
      reason: approved,
      lookups: 1,
    });
    await send({
      ...verdict(scope, approvalId, "allow-once"),
      occurredAt: "2020-01-01T00:00:00.001Z",
    });
    assert.equal((await ids()).length, 3);
    const hidden = { listed: false, status: 404, reason: undefined, lookups: 0 };
    assert.deepEqual(await visibility(), hidden);

    // Keep the temporary policy invisible to the background worker while committing real expiry.
    const expire = async (count: number) => {
      const client = await pool.connect();
      const version = randomUUID();
      try {
        await client.query("BEGIN");
        await client.query(
          `INSERT INTO occ.audit_metadata_retention_policy (installation_id,version,retention_days,updated_by)
           SELECT id,$1,1,$2 FROM occ.installation`,
          [version, fixture.principal.id],
        );
        const batch = await client.query("SELECT occ.expire_audit_metadata($1) AS n", [count]);
        assert.equal(batch.rows[0].n, count);
        await client.query(
          "UPDATE occ.audit_metadata_retention_policy SET retention_days=NULL WHERE version=$1",
          [version],
        );
        await client.query("COMMIT");
      } finally {
        client.release(true);
      }
      await withPool(migrationUrl, (migrator) =>
        migrator.query("DELETE FROM occ.audit_metadata_retention_policy WHERE version=$1", [
          version,
        ]),
      );
    };
    await expire(1);
    assert.deepEqual(await ids(), pair);
    const afterExpiry = await visibility();
    await expire(2);
    assert.deepEqual(await ids(), []);
    for (const event of signed) {
      await replay(event);
    }
    assert.deepEqual(await ids(), pair);
    assert.deepEqual(
      { afterExpiry, afterReplay: await visibility() },
      { afterExpiry: hidden, afterReplay: hidden },
    );
    assert.equal((await readByApproval(safeId)).statusCode, 200);
  });

  // Near-future skewed conflicting verdict (within +60s ingestion skew) immediately revokes eligibility.
  const futureConflict = await provision("approved", "approved");
  const [futureConflictId] = await storedIds(futureConflict.approvalId);
  assert.ok(futureConflictId && (await open(futureConflictId)).statusCode === 200);
  await send({
    ...verdict(futureConflict.scope, futureConflict.approvalId, "deny"),
    occurredAt: new Date(Date.now() + 30_000).toISOString(),
  });
  await hiddenWithoutLookup(futureConflict.approvalId, 1);

  for (const conflict of [
    { differentMessage: true, status: "approved" },
    { differentMessage: true, status: "denied" },
    { differentMessage: false, status: "denied" },
    { differentMessage: false, status: "conflict" },
  ] as const) {
    const original = await provision("approved", "approved");
    await send(original.link);
    const [originalId] = await storedIds(original.approvalId);
    assert.ok(originalId && (await open(originalId)).statusCode === 200);
    const nextId = conflict.differentMessage ? randomUUID() : original.messageId;
    await send(reasonLink(original.scope, original.approvalId, nextId, conflict.status));
    await hiddenWithoutLookup(original.approvalId, 2);
  }

  // 4. Real plugin + signed observations.sqlite across restart: exact replay stays readable,
  //    while a conflicting verdict, second transcript, or unsafe rationale revokes the URL.
  const producer = await createRuntimeAuditHarness(t, {
    endpoint,
    ca,
    source: "codex",
    revisionId: revision.id,
    token,
  });
  const recoveryReason = "Denied because the command reads a protected file.";
  const scope = { sessionId, runId: turnId };
  const when = Date.now();
  const makeEntry = () => ({
    toolId: randomUUID(),
    reviewId: randomUUID(),
    messageId: randomUUID(),
  });
  const start = (toolCallId: string) =>
    producer.tools.observeAgentEvent({
      ...scope,
      stream: "tool",
      ts: when,
      data: { phase: "start", name: "exec", toolCallId },
    });
  const notify = (entry: ReturnType<typeof makeEntry>, status: "approved" | "denied" = "denied") =>
    producer.receiveGuardian({
      ...scope,
      ts: when,
      data: {
        actionType: "command",
        targetItemId: entry.toolId,
        reviewId: entry.reviewId,
        phase: "completed",
        method: "item/autoApprovalReview/completed",
        status,
      },
    });
  const save = (
    entry: ReturnType<typeof makeEntry>,
    messageId = entry.messageId,
    rationale = recoveryReason,
  ) => {
    const message = result(messageId, entry.toolId, [review(entry.reviewId, rationale)]);
    transcript.messages.set(messageId, message);
    producer.tools.observeTranscript({ target: { sessionId }, messageId, message });
  };

  const replayEntry = makeEntry();
  const verdictConflict = makeEntry();
  const unsafeRevoke = makeEntry();
  for (const entry of [replayEntry, verdictConflict, unsafeRevoke]) {
    start(entry.toolId);
    notify(entry);
    save(entry);
  }
  await waitUntil(
    "initial real-plugin classifier links to reach PostgreSQL",
    async () =>
      (await storedIds(replayEntry.reviewId)).length === 1 &&
      (await storedIds(verdictConflict.reviewId)).length === 1 &&
      (await storedIds(unsafeRevoke.reviewId)).length === 1,
  );
  const [replayLinkId] = await storedIds(replayEntry.reviewId);
  assert.ok(replayLinkId && (await open(replayLinkId)).statusCode === 200);

  await producer.restart();
  // Exact replay after restart preserves deterministic eventId and keeps URL readable.
  start(replayEntry.toolId);
  notify(replayEntry);
  save(replayEntry);
  // Conflicting verdict after restart emits a second approval.resolved and revokes eligibility.
  start(verdictConflict.toolId);
  notify(verdictConflict, "approved");
  // Unsafe rationale after restart emits reviewStatus: "conflict" directly and revokes eligibility.
  save(unsafeRevoke, randomUUID(), unsafe);
  await waitUntil(
    "post-restart conflict revocations to reach PostgreSQL",
    async () =>
      (await storedIds(unsafeRevoke.reviewId)).length === 2 &&
      (
        await pool.query(
          `SELECT 1 FROM occ.audit_events
             WHERE resource_id = $1 AND action = 'openclaw.runtime.approval.resolved'
               AND details->>'approvalId' = $2 AND details->>'decision' = 'allow-once'`,
          [revision.agentId, verdictConflict.reviewId],
        )
      ).rowCount === 1,
  );
  assert.deepEqual(await storedIds(replayEntry.reviewId), [replayLinkId]);
  assert.equal((await open(replayLinkId)).statusCode, 200);
  await hiddenWithoutLookup(verdictConflict.reviewId, 1);
  await hiddenWithoutLookup(unsafeRevoke.reviewId, 2);

  // A second distinct transcript message after restart revokes replayEntry without another verdict.
  save(replayEntry, randomUUID());
  await waitUntil(
    "second transcript link to revoke replayEntry",
    async () => (await storedIds(replayEntry.reviewId)).length === 2,
  );
  await hiddenWithoutLookup(replayEntry.reviewId, 2);
  await producer.close();

  const auditEventId = permitted.json().data.event.id as string;
  const { expectDenied, strict, receipts } = await checkDisclosure(t, {
    namespaceId: revision.namespaceId,
    agentId: revision.agentId,
    path: `${auditPath}/${auditEventId}/message`,
    action: "openclaw.audit.agent.message.read",
    permission: "read_audit_content",
    details: { auditEventId },
    data: { message: { role: "toolResult", classifierReason: approved } },
    privateText: approved,
    gateway: { key: gatewayKey, driver: serving },
  });

  {
    // Make this the oldest event in the disposable ledger. Keep the same producer,
    // ID, revision, timestamp and turn even when the linked message changes.
    const turn = {
      action: "openclaw.runtime.turn.started",
      eventId: randomUUID(),
      occurredAt: "2020-01-01T00:00:00.000Z",
      sessionId,
      turnId: randomUUID(),
      messageLink: "linked",
    };
    const saveMessage = async () => {
      const messageId = randomUUID();
      transcript.messages.set(messageId, {
        role: "user",
        content: `private text ${messageId}`,
        __openclaw: { id: messageId, runId: turn.turnId },
      });
      await send({ ...turn, messageId });
      return messageId;
    };
    await saveMessage();
    const link = await pool.query<{ id: string }>(
      "SELECT id FROM occ.audit_events WHERE resource_id = $1 AND details->>'turnId' = $2",
      [revision.agentId, turn.turnId],
    );
    assert.equal(link.rowCount, 1);
    const id = link.rows[0]!.id;
    for (const [mode, reader] of [
      ["best effort", app],
      ["strict", strict],
    ] as const) {
      await t.test(
        `${mode} withholds a message when retention frees its event ID during lookup`,
        async () => {
          const read = () => inject("GET", `${auditPath}/${id}/message`, undefined, reader);
          const before = await read();
          assert.equal(before.statusCode, 200, before.body);
          const oldText: string = before.json().data.message.text;
          assert.match(oldText, /^private text /);

          const requested = Promise.withResolvers<void>();
          const release = Promise.withResolvers<void>();
          transcript.setMessageHandler(async ({ messageId }) => {
            assert.ok(messageId);
            requested.resolve();
            await release.promise;
            return { ok: true, message: transcript.messages.get(messageId) };
          });
          const pending = read();
          let replacement: string;
          try {
            await Promise.race([
              requested.promise,
              pending.then(() => assert.fail("Expected Gateway lookup")),
            ]);
            // Only the maintenance function may delete ledger events. Remove the
            // temporary policy before submitting the replacement to the real listener.
            const version = randomUUID();
            await pool.query(
              `INSERT INTO occ.audit_metadata_retention_policy
               (installation_id, version, retention_days, updated_by)
             SELECT id, $1, 1, $2 FROM occ.installation`,
              [version, fixture.principal.id],
            );
            try {
              await pool.query("SELECT occ.expire_audit_metadata(1)");
              assert.equal(
                (await pool.query("SELECT id FROM occ.audit_events WHERE id = $1", [id])).rowCount,
                0,
              );
            } finally {
              await withPool(migrationUrl, (migrator) =>
                migrator.query(
                  "DELETE FROM occ.audit_metadata_retention_policy WHERE version = $1",
                  [version],
                ),
              );
            }
            replacement = await saveMessage();
          } finally {
            release.resolve();
            await pending;
          }
          const refused = await pending;
          const current = await read();
          assert.equal(current.statusCode, 200, current.body);
          assert.equal(current.json().data.event.id, id);
          assert.equal(current.json().data.event.details.messageId, replacement);
          assert.equal(current.json().data.message.text, `private text ${replacement}`);

          // Wait for the later successful disclosure so the queue has also
          // processed any earlier disclosure from the same reader.
          assert.ok(refused.json().meta.requestId);
          assert.ok(current.json().meta.requestId);
          await waitUntil(
            "replacement disclosure",
            async () => (await receipts(current)).length === 1,
          );
          assert.deepEqual(
            {
              status: refused.statusCode,
              returnedData: refused.json().data !== undefined,
              leakedText: refused.body.includes(oldText),
              receipts: (await receipts(refused)).length,
            },
            { status: 404, returnedData: false, leakedText: false, receipts: 0 },
          );
        },
      );
    }
  }

  // Revoke while the Gateway has the request. OCC must release the first
  // transaction for the revocation and recheck both grants before disclosure.
  let revocationStatus: number | undefined;
  transcript.setMessageHandler(async () => {
    revocationStatus = await revokeContent();
    return { ok: true, message: transcript.messages.get(resultId) };
  });
  await expectDenied();
  assert.equal(revocationStatus, 204);
}
