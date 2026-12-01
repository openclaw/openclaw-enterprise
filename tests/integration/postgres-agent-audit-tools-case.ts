import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { AgentAuditPage } from "@openclaw-enterprise/contracts";
import type pg from "pg";

import { privateBootstrapDirectory } from "../helpers/bootstrap-installation.mjs";

const runtime = new URL("../../deploy/runtime/managed-runtime-audit/", import.meta.url);
const prefix = "openclaw.runtime.";
const linked = prefix + "tool_content.linked";
const started = prefix + "tool_attempt.started";
const completed = prefix + "tool_attempt.completed";
const resolved = prefix + "approval.resolved";

type Source = { token: string; agentId: string; revisionId: string };
type Stored = { id: string; action: string; details: Record<string, unknown> };

// The inputs here are notifications from the two harnesses. The producer,
// signed queue, private TLS listener, PostgreSQL and public reader are real.
export async function checkToolAudit(
  t: TestContext,
  input: {
    endpoint: string;
    ca: Buffer;
    pool: pg.Pool;
    openclaw: Source;
    codex: Source;
    readPage: (agentId: string) => Promise<AgentAuditPage>;
    post: (payload: unknown, token: string, source: string) => Promise<number | undefined>;
  },
) {
  const { createAuditDelivery } = await import(new URL("sink.mjs", runtime).href);
  const { createToolAudit } = await import(new URL("tools.mjs", runtime).href);
  const { registerCodexGuardianSubscription } = await import(new URL("guardian.mjs", runtime).href);
  const sessionId = randomUUID();
  const runId = randomUUID();
  const scope = { sessionId, runId };
  const makeProducer = async (source: "openclaw" | "codex") => {
    const { revisionId, token } = input[source];
    const directory = await privateBootstrapDirectory(t, `tool-audit-${source}-`);
    const sink = createAuditDelivery(
      { url: input.endpoint, source, revisionId },
      input.ca,
      token,
      directory,
    );
    t.after(() => sink.close());
    return createToolAudit(sink, undefined, undefined, undefined, (id: string) =>
      id === runId ? sessionId : undefined,
    );
  };
  const oc = await makeProducer("openclaw");
  const codex = await makeProducer("codex");

  // Two calls use the same tool in one turn. Complete the second one first.
  // Each native attempt must retain its ID even if a stock diagnostic arrives later.
  const first = { toolName: "exec", toolCallId: "call_first|fc_first", attemptId: randomUUID() };
  const second = { toolName: "exec", toolCallId: "call_second|fc_second", attemptId: randomUUID() };
  const native = (call: typeof first, data: Record<string, unknown>) =>
    oc.observeNativeTool({
      ...scope,
      ts: Date.now(),
      stream: "exec_audit",
      data: {
        name: call.toolName,
        toolCallId: call.toolCallId,
        attemptId: call.attemptId,
        ...data,
      },
    });

  for (const call of [first, second]) {
    assert.equal(await oc.beforeToolCall(call, scope), undefined);
    native(call, { phase: "attempt_started" });
  }
  const reviewId = `guardian:${first.toolCallId}`;
  native(first, {
    phase: "review",
    reviewId,
    decision: "deny",
    reviewTrigger: "allowlist-miss",
    rationale: "private reason",
    reviewerId: "forged-actor",
  });
  // A plugin cannot claim that it observed the runtime's automatic decision.
  native(first, {
    phase: "review",
    reviewId: "forged-review",
    reviewTrigger: "heredoc",
    decision: "allow-once",
    pluginId: "untrusted",
  });
  const approvalId = randomUUID();
  oc.observeAgentEvent({
    ...scope,
    ts: Date.now(),
    stream: "approval",
    data: {
      phase: "requested",
      kind: "exec",
      status: "pending",
      approvalId,
      toolCallId: second.toolCallId,
      reviewerId: "forged-actor",
    },
  });
  oc.observeApprovalDecision({
    runId,
    ts: Date.now(),
    stream: "approval_audit",
    data: {
      phase: "resolved",
      kind: "exec",
      decision: "allow-once",
      approvalId,
      toolCallId: second.toolCallId,
      reviewerId: "operator-42",
    },
  });
  native(second, { phase: "attempt_completed", outcome: "succeeded" });
  native(first, { phase: "attempt_completed", outcome: "blocked" });
  native(second, { phase: "attempt_completed", outcome: "succeeded" });
  oc.observeDiagnostic({ ...first, ...scope, type: "tool.execution.completed" }, { trusted: true });

  // The content address is valid only for a committed message with an exact
  // session, run, call and unambiguous entry. Raw input must stay in history.
  const messageId = randomUUID();
  const update = {
    target: { sessionId },
    messageId,
    message: {
      role: "assistant",
      __openclaw: { runId },
      content: [first, second].map((call) => ({
        type: "toolCall",
        id: call.toolCallId,
        name: "exec",
        arguments: { command: "cat private-file.txt" },
      })),
    },
  };
  oc.observeTranscript({ ...update, runId: randomUUID() });
  oc.observeTranscript({ ...update, messageId: "unsafe message id" });
  oc.observeTranscript({
    ...update,
    messageId: randomUUID(),
    message: { ...update.message, content: [update.message.content[0], update.message.content[0]] },
  });
  // Unsupported commands and credential-bearing rationale cannot be opened.
  // Advertising such a link would give the analyst an unusable event.
  oc.observeTranscript({
    ...update,
    messageId: randomUUID(),
    message: {
      ...update.message,
      content: [
        {
          type: "toolCall",
          id: first.toolCallId,
          name: "exec",
          arguments: { command: "curl https://example.invalid" },
        },
      ],
    },
  });
  oc.observeTranscript({
    target: { sessionId },
    messageId: randomUUID(),
    message: {
      role: "toolResult",
      __openclaw: { runId },
      toolCallId: first.toolCallId,
      toolName: "exec",
      details: {
        approvalReviews: [
          {
            id: reviewId,
            label: "Guardian",
            status: "denied",
            rationale: "Bearer example-credential",
          },
        ],
      },
    },
  });
  // chat.message.get retains the last 16 reviews and limits a reason to
  // 2,000 UTF-16 units. A link to a hidden or shortened reason is misleading.
  const example = { label: "Guardian", status: "denied" };
  oc.observeTranscript({
    target: { sessionId },
    messageId: randomUUID(),
    message: {
      role: "toolResult",
      __openclaw: { runId },
      toolCallId: first.toolCallId,
      toolName: "exec",
      details: {
        approvalReviews: [
          { ...example, id: "expired-reason", rationale: "older reason" },
          { ...example, id: "long-reason", rationale: "a".repeat(1999) + "😀" },
          { id: "no-label", status: "denied", rationale: "invalid review" },
          ...Array.from({ length: 14 }, (_, index) => ({ ...example, id: `redacted-${index}` })),
        ],
      },
    },
  });
  oc.observeTranscript(update);
  oc.observeTranscript(update);
  const firstResultId = randomUUID();
  oc.observeTranscript({
    target: { sessionId },
    messageId: firstResultId,
    message: {
      role: "toolResult",
      __openclaw: { runId },
      toolCallId: first.toolCallId,
      toolName: "exec",
      details: {
        approvalReviews: [
          { id: reviewId, label: "Guardian", status: "denied", rationale: "private reason" },
        ],
      },
    },
  });

  // Codex emits a review before a tool-start notification on some calls.
  // Deliver them in that order to prove that OCE waits for the exact item.
  let receive!: (event: Record<string, unknown>) => void;
  registerCodexGuardianSubscription(
    {
      agent: {
        events: {
          registerAgentEventSubscription(subscription: { handle: typeof receive }) {
            receive = subscription.handle;
          },
        },
      },
    },
    () => codex,
  );
  const codexApproval = randomUUID();
  const item = "call_codex";
  const review = {
    actionType: "command",
    targetItemId: item,
    reviewId: codexApproval,
    rationale: "private codex reason",
    command: "private command",
  };
  receive({
    ...scope,
    ts: Date.now(),
    data: {
      ...review,
      phase: "started",
      method: "item/autoApprovalReview/started",
      status: "inProgress",
    },
  });
  receive({
    ...scope,
    ts: Date.now(),
    data: {
      ...review,
      phase: "completed",
      method: "item/autoApprovalReview/completed",
      status: "denied",
    },
  });
  // stdin can reference the parent item. Its verdict must not overwrite the command's.
  receive({
    ...scope,
    ts: Date.now(),
    data: {
      ...review,
      actionType: "stdin",
      reviewId: "forged-review",
      phase: "completed",
      method: "item/autoApprovalReview/completed",
      status: "approved",
    },
  });
  codex.observeAgentEvent({
    ...scope,
    ts: Date.now(),
    stream: "tool",
    data: { phase: "start", name: "bash", toolCallId: item },
  });
  const codexResultId = randomUUID();
  codex.observeTranscript({
    target: { sessionId },
    messageId: codexResultId,
    message: {
      role: "toolResult",
      __openclaw: { runId },
      toolCallId: item,
      toolName: "bash",
      details: {
        approvalReviews: [
          {
            id: codexApproval,
            label: "Guardian",
            status: "denied",
            rationale: "private codex reason",
          },
        ],
      },
    },
  });

  // A raw rationale or an actor on an automatic review is invalid even if
  // a caller with the correct revision credential posts directly to the listener.
  const invalid = {
    action: resolved,
    eventId: randomUUID(),
    occurredAt: new Date().toISOString(),
    sessionId,
    turnId: runId,
    observedBy: "runtime",
    toolName: "exec",
    toolCallId: first.toolCallId,
    approvalId: reviewId,
    reviewerType: "auto",
    reviewTrigger: "allowlist-miss",
    decision: "deny",
  };
  assert.equal(
    await input.post({ ...invalid, rationale: "private reason" }, input.openclaw.token, "openclaw"),
    400,
  );
  assert.equal(
    await input.post({ ...invalid, reviewerId: "forged-actor" }, input.openclaw.token, "openclaw"),
    400,
  );
  // Managed MCP has a human reviewer. It cannot claim an automatic exec decision.
  assert.equal(
    await input.post({ ...invalid, observedBy: "managed_mcp" }, input.openclaw.token, "openclaw"),
    403,
  );
  assert.equal(await input.post(invalid, input.codex.token, "codex"), 403);

  // Link notifications are last in each queue. Wait for both transactions before
  // reading the API so an early successful HTTP response cannot hide a missing row.
  const readRows = async () =>
    (
      await input.pool.query<Stored>(
        `SELECT id, action, details - '__occAuditMetadata' AS details FROM occ.audit_events
     WHERE kind='runtime_activity' AND details->>'sessionId'=$1
       AND details->>'turnId'=$2 AND resource_id = ANY($3::text[])`,
        [sessionId, runId, [input.openclaw.agentId, input.codex.agentId]],
      )
    ).rows;
  let rows = await readRows();
  const until = Date.now() + 8_000;
  const delivered = (id: string) => rows.some(({ details }) => details.transcriptMessageId === id);
  while ((!delivered(firstResultId) || !delivered(codexResultId)) && Date.now() < until) {
    await delay(30);
    rows = await readRows();
  }
  assert.ok(
    delivered(firstResultId) && delivered(codexResultId),
    "Both signed queues must deliver their transcript links.",
  );
  assert.doesNotMatch(
    JSON.stringify(rows),
    /private command|private-file|private (?:codex )?reason|forged-actor|forged-review|example-credential/,
  );
  for (const source of ["openclaw", "codex"] as const) {
    const { agentId, revisionId } = input[source];
    const expected = rows.filter((row) => row.details.runtimeSource === source);
    const page = await input.readPage(agentId);
    for (const row of expected) {
      assert.equal(row.details.agentRevisionId, revisionId);
      const entry = page.events.find(({ id }) => id === row.id);
      assert.ok(entry?.event === "runtime_activity");
      assert.equal(entry.action, row.action);
      assert.deepEqual(entry.details, row.details);
    }
  }
  for (const call of [first, second]) {
    const attempts = rows.filter(
      (row) =>
        row.details.toolCallId === call.toolCallId &&
        (row.action === started || row.action === completed),
    );
    assert.equal(attempts.length, 2);
    assert.ok(attempts.every(({ details }) => details.attemptId === call.attemptId));
    assert.equal(
      attempts.find(({ action }) => action === completed)?.details.outcome,
      call === first ? "blocked" : "succeeded",
    );
  }
  const decisions = rows.filter((entry) => entry.action === resolved);
  assert.equal(decisions.length, 3);
  const automatic = decisions.find(({ details }) => details.approvalId === reviewId);
  assert.equal(automatic?.details.reviewTrigger, "allowlist-miss");
  assert.equal(automatic?.details.decision, "deny");
  assert.equal(automatic?.details.reviewerType, "auto");
  const human = decisions.find(({ details }) => details.approvalId === approvalId);
  assert.equal(human?.details.reviewerType, "human");
  assert.equal(human?.details.reviewerId, "operator-42");
  assert.equal(human?.details.toolCallId, second.toolCallId);
  const guardian = decisions.find(({ details }) => details.approvalId === codexApproval);
  assert.equal(guardian?.details.reviewTrigger, "unavailable");
  assert.equal(guardian?.details.toolCallId, item);
  assert.equal(guardian?.details.toolName, "exec");
  const links = rows.filter((entry) => entry.action === linked);
  assert.equal(links.length, 4);
  assert.ok(
    links.some(
      ({ details }) =>
        details.approvalId === codexApproval &&
        details.transcriptMessageId === codexResultId &&
        details.contentKind === "classifierReason",
    ),
  );
  const argument = links.find(
    ({ details }) =>
      details.toolCallId === first.toolCallId &&
      details.transcriptMessageId === messageId &&
      details.contentKind === "arguments",
  );
  assert.ok(argument);
  return argument.id;
}
