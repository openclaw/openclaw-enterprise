import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { AgentAuditPage } from "@openclaw-enterprise/contracts";
import type pg from "pg";

import { privateBootstrapDirectory } from "../helpers/bootstrap-installation.mjs";
import { withPool } from "../helpers/postgres-database.mjs";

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
    migrationUrl: string;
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
    return (hasApprovalDecisions: boolean) =>
      createToolAudit(
        sink,
        undefined,
        undefined,
        undefined,
        (id: string) => (id === runId ? sessionId : undefined),
        { hasApprovalDecisions },
      );
  };
  const openclaw = await makeProducer("openclaw");
  const oc = openclaw(true);
  const legacy = openclaw(false);
  const codex = (await makeProducer("codex"))(false);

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
  const publicDenial = {
    ...scope,
    ts: Date.now(),
    stream: "approval",
    data: {
      phase: "resolved",
      kind: "exec",
      status: "denied",
      approvalId,
      toolCallId: second.toolCallId,
      reviewerId: "forged-actor",
    },
  };
  // A public plugin can copy a real approval ID. It cannot open a review
  // or decide it. An early public denial must not mask the private verdict.
  oc.observeAgentEvent({
    ...publicDenial,
    data: {
      ...publicDenial.data,
      approvalId: "forged-review",
      pluginId: "untrusted",
      phase: "requested",
      status: "pending",
    },
  });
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
  oc.observeAgentEvent({ ...publicDenial, data: { ...publicDenial.data, pluginId: "untrusted" } });
  oc.observeAgentEvent(publicDenial);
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
  // A genuine denial must also retain the authenticated reviewer. Use a
  // separate tool call so no action is both accepted and refused.
  const deniedApproval = randomUUID();
  const deniedCall = "call_denied";
  oc.observeAgentEvent({
    ...scope,
    stream: "tool",
    data: { phase: "start", name: "exec", toolCallId: deniedCall },
  });
  const denied = { ...publicDenial.data, approvalId: deniedApproval, toolCallId: deniedCall };
  oc.observeAgentEvent({ ...publicDenial, data: denied });
  oc.observeApprovalDecision({
    ...scope,
    ts: Date.now(),
    stream: "approval_audit",
    data: {
      phase: "resolved",
      kind: "exec",
      decision: "deny",
      approvalId: deniedApproval,
      toolCallId: deniedCall,
      reviewerId: "operator-43",
    },
  });
  // On the pinned release the only supported verdict is a public exec
  // denial. No public event can supply a verified reviewer identity.
  const legacyApproval = randomUUID();
  const legacyCall = "call_legacy";
  legacy.observeAgentEvent({
    ...scope,
    stream: "tool",
    data: { phase: "start", name: "exec", toolCallId: legacyCall },
  });
  const legacyDenial = { ...publicDenial.data, approvalId: legacyApproval, toolCallId: legacyCall };
  legacy.observeAgentEvent({
    ...publicDenial,
    data: { ...legacyDenial, pluginId: "untrusted", approvalId: "forged-review" },
  });
  legacy.observeAgentEvent({ ...publicDenial, data: legacyDenial });
  native(second, { phase: "attempt_completed", outcome: "succeeded" });
  native(first, { phase: "attempt_completed", outcome: "blocked" });
  native(second, { phase: "attempt_completed", outcome: "succeeded" });
  oc.observeDiagnostic({ ...first, ...scope, type: "tool.execution.completed" }, { trusted: true });

  // One refusal must not suppress a different attempt of the same tool call.
  // Block only the chosen admission. Keep the earlier attempt running while
  // the admission fails, then admit a retry after the database recovers.
  const ongoing = { toolName: "read", toolCallId: "call_retry", attemptId: randomUUID() };
  const refused = { ...ongoing, attemptId: randomUUID() };
  const retry = { ...ongoing, attemptId: randomUUID() };
  assert.equal(await oc.beforeToolCall(ongoing, scope), undefined);
  native(ongoing, { phase: "attempt_started" });
  await withPool(input.migrationUrl, async (migrator: pg.Pool) => {
    await migrator.query(`ALTER TABLE occ.audit_events ADD CONSTRAINT reject_one_tool_admission
      CHECK (action <> 'openclaw.runtime.tool_attempt.admitted'
        OR details->>'attemptId' <> '${refused.attemptId}') NOT VALID`);
    try {
      assert.equal((await oc.beforeToolCall(refused, scope))?.block, true);
    } finally {
      await migrator.query(
        "ALTER TABLE occ.audit_events DROP CONSTRAINT reject_one_tool_admission",
      );
    }
  });
  // Replaying a refused ID cannot release the original operation.
  assert.equal((await oc.beforeToolCall(refused, scope))?.block, true);
  assert.equal(await oc.beforeToolCall(retry, scope), undefined);
  native(retry, { phase: "attempt_started" });
  native(retry, { phase: "attempt_started" });
  // A late notification for the refused attempt must never describe a run.
  native(refused, { phase: "attempt_started" });
  native(refused, { phase: "attempt_completed", outcome: "succeeded" });
  native(ongoing, { phase: "attempt_completed", outcome: "failed" });
  native(retry, { phase: "attempt_completed", outcome: "succeeded" });
  native(retry, { phase: "attempt_completed", outcome: "succeeded" });
  assert.equal((await oc.beforeToolCall(retry, scope))?.block, true);
  // The worker can relay an attempt without invoking the Gateway's hook.
  const workerAttempt = { ...retry, toolCallId: "call_worker", attemptId: randomUUID() };
  native(workerAttempt, { phase: "attempt_started" });
  native(workerAttempt, { phase: "attempt_completed", outcome: "succeeded" });
  oc.observeDiagnostic(
    {
      ...scope,
      ...refused,
      type: "tool.execution.blocked",
      deniedReason: "plugin-before-tool-call",
    },
    { trusted: true },
  );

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
  for (const rationale of [
    "Bearer example-credential",
    "Denied: export AWS_SECRET_ACCESS_KEY=fixture-value",
  ]) {
    oc.observeTranscript({
      target: { sessionId },
      messageId: randomUUID(),
      message: {
        role: "toolResult",
        __openclaw: { runId },
        toolCallId: first.toolCallId,
        toolName: "exec",
        details: {
          approvalReviews: [{ id: reviewId, label: "Guardian", status: "denied", rationale }],
        },
      },
    });
  }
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
  // A transcript can arrive before the matching completion. The child
  // process review names the parent command but cannot explain its verdict.
  // Also check that a different call or turn cannot reuse the parent's ID.
  const codexResultId = randomUUID();
  const result = {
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
        {
          id: "forged-review",
          label: "Guardian",
          status: "approved",
          rationale: "excluded child reason",
        },
      ],
    },
  };
  const transcript = { target: { sessionId }, messageId: codexResultId, message: result };
  codex.observeTranscript(transcript);
  codex.observeTranscript({
    ...transcript,
    messageId: randomUUID(),
    message: { ...result, toolCallId: "other_call" },
  });
  codex.observeTranscript({
    ...transcript,
    messageId: randomUUID(),
    message: { ...result, __openclaw: { runId: randomUUID() } },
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
  // Replay of an accepted transcript must not create a duplicate link.
  codex.observeTranscript(transcript);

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
       AND resource_id = ANY($2::text[])`,
        [sessionId, [input.openclaw.agentId, input.codex.agentId]],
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
  assert.equal(decisions.length, 5);
  const automatic = decisions.find(({ details }) => details.approvalId === reviewId);
  assert.equal(automatic?.details.reviewTrigger, "allowlist-miss");
  assert.equal(automatic?.details.decision, "deny");
  assert.equal(automatic?.details.reviewerType, "auto");
  const human = decisions.find(({ details }) => details.approvalId === approvalId);
  assert.equal(
    rows.filter(
      (row) =>
        row.action === prefix + "approval.requested" &&
        row.details.approvalId === approvalId &&
        row.details.toolCallId === second.toolCallId,
    ).length,
    1,
    "The public exec request remains visible when private decisions are supported.",
  );
  assert.equal(human?.details.reviewerType, "human");
  assert.equal(human?.details.decision, "allow-once");
  assert.equal(human?.details.reviewerId, "operator-42");
  assert.equal(human?.details.toolCallId, second.toolCallId);
  const refusal = decisions.find(({ details }) => details.approvalId === deniedApproval);
  assert.equal(refusal?.details.decision, "deny");
  assert.equal(refusal?.details.reviewerId, "operator-43");
  const legacyRefusal = decisions.find(({ details }) => details.approvalId === legacyApproval);
  assert.equal(legacyRefusal?.details.decision, "deny");
  assert.equal(legacyRefusal?.details.reviewerId, undefined);
  const guardian = decisions.find(({ details }) => details.approvalId === codexApproval);
  assert.equal(guardian?.details.reviewTrigger, "unavailable");
  assert.equal(guardian?.details.toolCallId, item);
  assert.equal(guardian?.details.toolName, "exec");
  const retryRows = rows.filter(({ details }) => details.toolCallId === retry.toolCallId);
  assert.deepEqual(
    rows
      .filter(({ details }) => details.attemptId === workerAttempt.attemptId)
      .map(({ action }) => action)
      .sort(),
    [started, completed].sort(),
  );
  assert.equal(
    retryRows.filter(({ action }) => action === prefix + "tool_call.requested").length,
    1,
  );
  assert.deepEqual(
    retryRows
      .filter(({ action }) => action === prefix + "policy.decided")
      .map(({ details }) => [details.policy, details.decision]),
    [["gateway_tool_audit", "deny"]],
  );
  assert.equal(
    retryRows.some(({ details }) => details.attemptId === refused.attemptId),
    false,
  );
  for (const [attempt, outcome] of [
    [ongoing, "failed"],
    [retry, "succeeded"],
  ] as const) {
    const matched = retryRows.filter(({ details }) => details.attemptId === attempt.attemptId);
    assert.deepEqual(
      matched.map(({ action }) => action).sort(),
      [prefix + "tool_attempt.admitted", started, completed].sort(),
      "an admission refusal must leave the other native attempts visible exactly once",
    );
    assert.equal(matched.find(({ action }) => action === completed)?.details.outcome, outcome);
  }
  const links = rows.filter((entry) => entry.action === linked);
  assert.ok(links.every(({ details }) => details.turnId === runId));
  assert.equal(links.filter(({ details }) => details.runtimeSource === "codex").length, 1);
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
