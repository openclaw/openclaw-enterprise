import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import { setImmediate as yieldToIO, setTimeout as delay } from "node:timers/promises";
import type { AgentAuditPage } from "@openclaw-enterprise/contracts";
import type pg from "pg";

import { privateBootstrapDirectory } from "../helpers/bootstrap-installation.mjs";
import { withPool } from "../helpers/postgres-database.mjs";
import { waitUntil } from "../helpers/wait-for.ts";
import { checkGuardFairness } from "./postgres-agent-audit-guard-fairness-case.ts";
import { checkAuditIdentifiers } from "./postgres-agent-audit-identifiers-case.ts";
import { checkReviewDelivery } from "./postgres-agent-audit-review-delivery-case.ts";

const runtime = new URL("../../deploy/runtime/managed-runtime-audit/", import.meta.url);
const prefix = "openclaw.runtime.";
const linked = prefix + "tool_content.linked";
const started = prefix + "tool_attempt.started";
const completed = prefix + "tool_attempt.completed";
const resolved = prefix + "approval.resolved";

type Source = { token: string; agentId: string; revisionId: string };
type Stored = { id: string; action: string; details: Record<string, unknown> };

// Fill a disposable tool audit database to its real production page limit.
// A small write can fit on an existing page. Force each write to the table
// to allocate more pages so the producer sees SQLITE_FULL, even with that free space.
export function fillToolStore(db: DatabaseSync, table: string, pages: number) {
  db.exec(`
    PRAGMA synchronous = OFF;
    PRAGMA max_page_count = ${pages};
    CREATE TABLE capacity_filler (data BLOB NOT NULL);
    CREATE TRIGGER capacity_write BEFORE INSERT ON ${table} BEGIN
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
  assert.equal(db.prepare("PRAGMA page_count").get()?.page_count, pages);
  assert.equal(db.prepare("PRAGMA freelist_count").get()?.freelist_count, 0);
}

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
    retired: Pick<Source, "revisionId" | "token">;
    codex: Source;
    readPage: (agentId: string) => Promise<AgentAuditPage>;
    post: (payload: unknown, token: string, source: string) => Promise<number | undefined>;
  },
) {
  const { createAuditDelivery } = await import(new URL("sink.mjs", runtime).href);
  const { createToolAudit, toolAuditStartedMessage } =
    await import("../../deploy/runtime/managed-runtime-audit/tools.ts");
  const { registerCodexGuardianSubscription } =
    await import("../../deploy/runtime/managed-runtime-audit/guardian.ts");
  const sessionId = randomUUID();
  const runId = randomUUID();
  const scope = { sessionId, runId };
  const makeProducer = async (source: "openclaw" | "codex", existingDirectory?: string) => {
    const { revisionId, token } = input[source];
    const directory =
      existingDirectory ?? (await privateBootstrapDirectory(t, `tool-audit-${source}-`));
    const sink = createAuditDelivery(
      { url: input.endpoint, source, revisionId },
      input.ca,
      token,
      directory,
    );
    t.after(() => sink.close());
    const create = () =>
      createToolAudit(sink, undefined, undefined, undefined, (id) =>
        id === runId ? sessionId : undefined,
      );
    return Object.assign(create, { directory, close: () => sink.close(), sink });
  };
  const openclaw = await makeProducer("openclaw");
  const oc = openclaw();
  let codexWriter = await makeProducer("codex");
  let codex = codexWriter();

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
  // The pinned OpenClaw sends exactly these fields when an exec result says
  // "Exec denied". The denial reason and approval ID stay in the private result.
  const publicDenial = {
    ...scope,
    ts: Date.now(),
    stream: "approval",
    data: {
      phase: "resolved",
      kind: "exec",
      status: "denied",
      title: "Command approval resolved",
      itemId: `command:${second.toolCallId}`,
      toolCallId: second.toolCallId,
      message: "cat private-file.txt",
    },
  };
  // A bundled plugin can copy a real approval ID. It cannot open a review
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
      title: "Command approval requested",
      itemId: `command:${second.toolCallId}`,
      toolCallId: second.toolCallId,
      approvalId,
      approvalSlug: approvalId.slice(0, 8),
      command: "cat private-file.txt",
      host: "gateway",
      message: "Approval required.",
    },
  });
  oc.observeAgentEvent({ ...publicDenial, data: { ...publicDenial.data, pluginId: "untrusted" } });
  oc.observeAgentEvent(publicDenial);
  // A late resolution from an earlier session can arrive while this is the
  // only active session for the reused run ID. Do not attach it to this call.
  const unboundApprovalId = randomUUID();
  oc.observeApprovalDecision({
    runId,
    ts: Date.now(),
    stream: "approval_audit",
    data: {
      phase: "resolved",
      kind: "exec",
      decision: "deny",
      approvalId: unboundApprovalId,
      toolCallId: second.toolCallId,
      reviewerId: "earlier-reviewer",
    },
  });
  oc.observeApprovalDecision({
    ...scope,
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
  // A bundled plugin can send a start before the runtime reports it. Its
  // tool name must not claim the call ID and hide the real reviewer's denial.
  oc.observeAgentEvent({
    ...scope,
    stream: "tool",
    data: { phase: "start", name: "forged_tool", toolCallId: deniedCall, pluginId: "other" },
  });
  oc.observeAgentEvent({
    ...scope,
    stream: "tool",
    data: { phase: "start", name: "exec", toolCallId: deniedCall },
  });
  const denied = { ...publicDenial.data, toolCallId: deniedCall };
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
  // Without the private decision stream there is only the public result. It
  // has no approval ID and also reports a timeout as a denial, so it must not
  // become a recorded human decision.
  const publicOnlyApproval = randomUUID();
  const publicOnlyCall = "call_public_only";
  oc.observeAgentEvent({
    ...scope,
    stream: "tool",
    data: { phase: "start", name: "exec", toolCallId: publicOnlyCall },
  });
  oc.observeAgentEvent({
    ...publicDenial,
    data: {
      ...publicDenial.data,
      phase: "requested",
      status: "pending",
      approvalId: publicOnlyApproval,
      toolCallId: publicOnlyCall,
    },
  });
  oc.observeAgentEvent({
    ...publicDenial,
    data: { ...publicDenial.data, toolCallId: publicOnlyCall },
  });
  // A duplicate reaches the audit hook while the original attempt is still running.
  // The wrapper reports only that some before-tool hook blocked it.
  assert.equal((await oc.beforeToolCall(second, scope))?.block, true);
  oc.observeDiagnostic(
    {
      ...scope,
      toolName: second.toolName,
      toolCallId: second.toolCallId,
      type: "tool.execution.blocked",
      deniedReason: "plugin-before-tool-call",
    },
    { trusted: true },
  );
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

  // Cross the former in-memory limit with cancelled callers without starving the
  // live TLS sender on thousands of individual fsyncs: exercise real cancelled
  // refusals before and after seeding 4096 refused rows in one SQLite transaction.
  const cancelled = { ...scope, abortSignal: AbortSignal.abort() };
  for (let i = 0; i < 32; ++i) {
    const attempt = { ...retry, attemptId: randomUUID() };
    assert.equal((await oc.beforeToolCall(attempt, cancelled))?.block, true);
    if ((i + 1) % 8 === 0) {
      await yieldToIO();
    }
  }
  const attemptsDb = new DatabaseSync(join(openclaw.directory, "native-attempts.sqlite"));
  try {
    attemptsDb.exec("BEGIN");
    const seedAttempt = attemptsDb.prepare(
      "INSERT INTO native_attempts (revision_id, attempt_hash, tool_name, phase) VALUES (?, ?, ?, 'refused')",
    );
    for (let i = 0; i < 4096; ++i) {
      seedAttempt.run(input.openclaw.revisionId, randomBytes(32), retry.toolName);
    }
    attemptsDb.exec("COMMIT");
  } finally {
    attemptsDb.close();
  }
  assert.equal(
    (await oc.beforeToolCall({ ...retry, attemptId: randomUUID() }, cancelled))?.block,
    true,
  );
  assert.equal(
    (await oc.beforeToolCall(retry, scope))?.block,
    true,
    "a replay must stay blocked after heavy traffic",
  );
  native(refused, { phase: "attempt_completed", outcome: "succeeded" });
  native(workerAttempt, { phase: "attempt_completed", outcome: "succeeded" });
  const freshAttempt = { ...retry, attemptId: randomUUID() };
  assert.equal(await oc.beforeToolCall(freshAttempt, scope), undefined);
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
  const [firstBlock] = update.message.content;
  assert.ok(firstBlock);
  oc.observeTranscript({
    ...update,
    messageId: randomUUID(),
    message: { ...update.message, content: [firstBlock, firstBlock] },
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
  // A replacement Gateway on the same volume must retain both outcomes,
  // including an attempt that the dedicated worker reported without a hook.
  openclaw.close();
  const reopened = await makeProducer("openclaw", openclaw.directory);
  const restarted = reopened();
  for (const previous of [refused, retry, workerAttempt]) {
    assert.equal((await restarted.beforeToolCall(previous, scope))?.block, true);
  }
  // The stock wrapper reports the replay refusal only as a before-tool hook
  // block. The new process must still attribute it to the audit hook.
  restarted.observeDiagnostic(
    {
      ...scope,
      toolName: workerAttempt.toolName,
      toolCallId: workerAttempt.toolCallId,
      type: "tool.execution.blocked",
      deniedReason: "plugin-before-tool-call",
    },
    { trusted: true },
  );
  const afterRestart = { ...retry, attemptId: randomUUID() };
  assert.equal(
    await restarted.beforeToolCall(afterRestart, scope),
    undefined,
    "a fresh native attempt remains usable after a Gateway restart",
  );
  // This start is queued after the diagnostic. Its arrival shows that an
  // earlier tool policy record would also have arrived.
  restarted.observeNativeTool({
    ...scope,
    ts: Date.now(),
    stream: "exec_audit",
    data: {
      phase: "attempt_started",
      name: afterRestart.toolName,
      toolCallId: afterRestart.toolCallId,
      attemptId: afterRestart.attemptId,
    },
  });
  let restartRows = await readRows();
  const restartUntil = Date.now() + 8_000;
  while (
    !restartRows.some(
      ({ action, details }) => action === started && details.attemptId === afterRestart.attemptId,
    ) &&
    Date.now() < restartUntil
  ) {
    await delay(30);
    restartRows = await readRows();
  }
  assert.ok(
    restartRows.some(({ details }) => details.attemptId === afterRestart.attemptId),
    "the restarted Gateway must deliver its queued records",
  );
  assert.deepEqual(
    restartRows
      .filter(
        ({ action, details }) =>
          action === prefix + "policy.decided" &&
          details.toolCallId === workerAttempt.toolCallId &&
          details.decision === "deny",
      )
      .map(({ details }) => [details.observedBy, details.policy]),
    [["gateway_hook", "gateway_tool_audit"]],
    "a replay refused after a restart is the audit hook's denial, not a tool policy denial",
  );
  assert.doesNotMatch(
    JSON.stringify(rows),
    /private command|private-file|private (?:codex )?reason|forged-actor|forged-review|forged_tool|example-credential/,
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
  const secondRows = rows.filter(({ details }) => details.toolCallId === second.toolCallId);
  assert.deepEqual(
    secondRows
      .filter(({ action }) => action === prefix + "tool_attempt.admitted")
      .map(({ details }) => details.attemptId),
    [second.attemptId],
  );
  assert.deepEqual(
    secondRows
      .filter(
        ({ action, details }) =>
          action === prefix + "policy.decided" && details.decision === "deny",
      )
      .map(({ details }) => [details.observedBy, details.policy]),
    [["gateway_hook", "gateway_tool_audit"]],
  );
  const decisions = rows.filter((entry) => entry.action === resolved);
  assert.equal(
    decisions.some(({ details }) => details.approvalId === unboundApprovalId),
    false,
    "A run ID alone cannot authorize attribution to the current session.",
  );
  assert.equal(decisions.length, 4);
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
  assert.equal(refusal?.details.toolName, "exec");
  assert.equal(refusal?.details.decision, "deny");
  assert.equal(refusal?.details.reviewerId, "operator-43");
  assert.equal(
    rows
      .filter(({ details }) => details.approvalId === publicOnlyApproval)
      .map(({ action }) => action)
      .join(),
    prefix + "approval.requested",
    "a public result cannot record the decision for its approval",
  );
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

  // A dedicated OpenClaw worker runs tools in its Sandbox without a Gateway hook,
  // so the Gateway must not claim that it admits them.
  assert.doesNotMatch(
    toolAuditStartedMessage("openclaw", true),
    /Tool calls require audit admission/,
  );
  // The worker relays Code Mode `exec` only as a tool start without a session.
  // Each tool that `exec` calls has a start and an attempt report with a derived
  // ID. This is the order seen on a real install. Each executed call needs one
  // request with the ID of its attempt rows. The wrapper gets none.
  const workerScope = { sessionId: randomUUID(), runId: randomUUID() };
  const worker = await makeProducer("openclaw");
  const workerTools = createToolAudit(
    worker.sink,
    undefined,
    undefined,
    undefined,
    (id) => (id === workerScope.runId ? workerScope.sessionId : undefined),
    true,
  );
  const outerCall = "call_outer|fc_outer";
  const innerCalls = ["ls", "ls", "read"].map((name, i) => ({
    name,
    toolCallId: `tool_call:call_outer_fc_outer:0123456789abcdef01234567:${name}:${i + 1}`,
    attemptId: randomUUID(),
  }));
  const toolStart = (name: string, toolCallId: string) =>
    workerTools.observeAgentEvent({
      runId: workerScope.runId,
      ts: Date.now(),
      stream: "tool",
      data: { phase: "start", name, toolCallId },
    });
  toolStart("exec", outerCall);
  for (const call of innerCalls) {
    toolStart(call.name, call.toolCallId);
    for (const data of [
      { phase: "attempt_started" },
      { phase: "attempt_completed", outcome: "succeeded" },
    ]) {
      workerTools.observeNativeTool({
        ...workerScope,
        ts: Date.now(),
        stream: "exec_audit",
        data: { ...call, ...data },
      });
    }
  }
  const readWorkerRows = async () =>
    (
      await input.pool.query<Stored>(
        `SELECT id, action, details - '__occAuditMetadata' AS details FROM occ.audit_events
         WHERE kind='runtime_activity' AND details->>'sessionId'=$1`,
        [workerScope.sessionId],
      )
    ).rows;
  let workerRows = await readWorkerRows();
  const workerUntil = Date.now() + 8_000;
  while (
    workerRows.filter(({ action }) => action === completed).length < innerCalls.length &&
    Date.now() < workerUntil
  ) {
    await delay(30);
    workerRows = await readWorkerRows();
  }
  assert.deepEqual(
    workerRows
      .filter(({ action }) => action === prefix + "tool_call.requested")
      .map(({ details }) => [details.toolCallId, details.toolName, details.observedBy])
      .sort(),
    innerCalls.map(({ name, toolCallId }) => [toolCallId, name, "runtime"]).sort(),
    "one request per executed worker call, none for the Code Mode wrapper",
  );
  for (const call of innerCalls) {
    assert.deepEqual(
      workerRows
        .filter(({ details }) => details.attemptId === call.attemptId)
        .map(({ action, details }) => [action, details.toolCallId, details.toolName])
        .sort(),
      [started, completed].map((action) => [action, call.toolCallId, call.name]).sort(),
    );
  }

  // During a rolling restart two connections can open the same volume.
  // A pending reservation must exclude the second writer even before OCC
  // has replied to the first one. A fresh attempt still has its own ID.
  const peer = await makeProducer("openclaw", openclaw.directory);
  const simultaneous = { ...retry, attemptId: randomUUID() };
  const admitted = restarted.beforeToolCall(simultaneous, scope);
  assert.equal((await peer().beforeToolCall(simultaneous, scope))?.block, true);
  assert.equal(await admitted, undefined);
  assert.equal(
    (await peer().beforeToolCall({ ...simultaneous, toolName: "exec" }, scope))?.block,
    true,
  );
  const duplicates = await input.pool.query(
    `SELECT count(*)::int AS total FROM occ.audit_events
     WHERE action='openclaw.runtime.tool_attempt.admitted' AND details->>'attemptId'=$1`,
    [simultaneous.attemptId],
  );
  assert.equal(duplicates.rows[0]?.total, 1);

  // A retired revision can still have local rows. Work on its replacement
  // must neither inherit them nor delete them. The old credential is revoked,
  // so exercise its local attempt store without sending any old requests.
  const retired = createAuditDelivery(
    { url: input.endpoint, source: "openclaw", revisionId: input.retired.revisionId },
    input.ca,
    input.retired.token,
    openclaw.directory,
  );
  t.after(() => retired.close());
  const sameKey = randomUUID();
  assert.equal(retired.recordNativeAttempt(sameKey, "read", "pending"), true);
  assert.equal(reopened.sink.recordNativeAttempt(sameKey, "read", "pending"), true);
  assert.equal(retired.recordNativeAttempt(sameKey, "read", "pending"), false);
  assert.equal(reopened.sink.recordNativeAttempt(sameKey, "read", "pending"), false);

  // A broken ledger must never fall back to in-memory admission. The stock
  // path has no native IDs and still reaches the separate audit endpoint.
  const broken = await makeProducer("openclaw");
  await mkdir(join(broken.directory, "native-attempts.sqlite"));
  const brokenTools = broken();
  const bad = { ...retry, attemptId: randomUUID() };
  assert.equal((await brokenTools.beforeToolCall(bad, scope))?.block, true);
  assert.equal(
    (await brokenTools.beforeToolCall({ ...bad, attemptId: randomUUID() }, scope))?.block,
    true,
  );
  assert.equal(
    await brokenTools.beforeToolCall({ toolName: "read", toolCallId: randomUUID() }, scope),
    undefined,
  );
  // Exercise both orders through the actual plugin, signed delivery and
  // reader. An identical replay is safe. A second transcript or an
  // inconsistent status must never leave a readable reason.
  const checkScope = { sessionId: randomUUID(), runId: randomUUID() };
  // Representative withheld credentials through the plugin, signed queue, and reader;
  // the full filter permutation corpus lives in tests/conformance/audit.test.ts.
  const credentials = [
    "Bearer example-credential",
    "Denied: export AWS_SECRET_ACCESS_KEY=fixture-value",
    'Request with {"clientSecret":"fixture-value"}',
  ];
  const cases = [
    "before",
    "after",
    "wrong",
    "same",
    "restart",
    "pending",
    "unsafe",
    ...credentials.map((_, i) => `sensitive_${i}`),
    "oppositeBeforeStart",
    "oppositeUnboundRestart",
    "startOnly",
    "identicalUnboundRestart",
    "sevenNamesConflict",
    "sevenNamesOne",
    "eightNamesConflict",
    "eightNamesOnly",
    "eightNamesRebound",
    "reviewOverflow",
    "oppositeSameProcess",
    "oppositeOnRestart",
    "identicalSameProcess",
    "identicalOnRestart",
    "replay",
  ] as const;
  const inspectLinks = async () =>
    (
      await input.pool.query<Stored>(
        `SELECT id,action,details FROM occ.audit_events WHERE resource_id=$1
         AND kind='runtime_activity' AND details->>'sessionId'=$2 AND action=$3`,
        [input.codex.agentId, checkScope.sessionId, linked],
      )
    ).rows;
  const historicalLinkCases = ["after", "same", "restart", "unsafe", "sevenNamesConflict"];
  // These cases revoke a link that has already reached the reader. Suppressing
  // a link still waiting to be sent is covered separately in checkReviewDelivery.
  const waitForPublishedLink = (toolCallId: string) =>
    waitUntil(
      `a published denial link for ${toolCallId}`,
      async () =>
        (await inspectLinks()).some(
          ({ details }) => details.toolCallId === toolCallId && details.reviewStatus === "denied",
        ),
      { timeoutMs: 8_000, intervalMs: 30 },
    );
  for (const kind of cases) {
    const toolCallId = `ambiguity_${kind}`;
    const approvalId = randomUUID();
    const start = () =>
      codex.observeAgentEvent({
        ...checkScope,
        stream: "tool",
        data: { phase: "start", name: "bash", toolCallId },
      });
    const restart = async () => {
      // Finish the old sender before reopening the shared queue.
      await codexWriter.close();
      codexWriter = await makeProducer("codex", codexWriter.directory);
      codex = codexWriter();
    };
    const verdict = (status = "denied", reviewId = approvalId) =>
      receive({
        ...checkScope,
        ts: Date.now(),
        data: {
          actionType: "command",
          targetItemId: toolCallId,
          reviewId,
          phase: "completed",
          method: "item/autoApprovalReview/completed",
          status,
        },
      });
    const id = randomUUID();
    const saved = (
      messageId: string,
      status: string,
      rationale = "restricted test reason",
      toolName = "bash",
    ) =>
      codex.observeTranscript({
        target: { sessionId: checkScope.sessionId },
        messageId,
        message: {
          role: "toolResult",
          __openclaw: { runId: checkScope.runId },
          toolCallId,
          toolName,
          details: {
            approvalReviews: [{ id: approvalId, label: "Guardian", status, rationale }],
          },
        },
      });
    if (kind === "reviewOverflow") {
      // The ninth distinct verdict has no pending lookup slot. It must
      // never unlock a reason, even if a later replay supplies its identity.
      for (let n = 0; n < 8; ++n) {
        verdict("denied", randomUUID());
      }
      verdict();
      saved(id, "denied");
      await restart();
      start();
      verdict();
      saved(id, "denied");
      continue;
    }
    if (kind === "startOnly") {
      // Neither the decision nor the saved message will arrive twice.
      // A real tool start must bind the two after the Gateway restarts.
      verdict("denied");
      saved(id, "denied");
      await restart();
      start();
      continue;
    }
    if (kind === "oppositeUnboundRestart" || kind === "identicalUnboundRestart") {
      // There is no trusted tool name yet. The first verdict must survive
      // a restart. A contradictory outcome cannot identify a safe reason.
      verdict(kind === "oppositeUnboundRestart" ? "approved" : "denied");
      await restart();
      verdict("denied");
      start();
      saved(id, "denied");
      continue;
    }
    if (kind.startsWith("sevenNames") || kind.startsWith("eightNames")) {
      // Up to eight unverified names can be retained for one review. The
      // ninth leaves an ambiguity which must also survive a Gateway restart.
      const count = kind.startsWith("sevenNames") ? 7 : 8;
      for (let n = 0; n < count; ++n) {
        saved(randomUUID(), "denied", "A pending result", `other_tool_${n}`);
      }
      saved(id, "denied");
      if (kind !== "eightNamesOnly") {
        await restart();
      }
      start();
      verdict("denied");
      // Even a legitimate name and a subsequent single result cannot make
      // an overflowing review trustworthy. Only another review is independent.
      if (kind.endsWith("Conflict")) {
        if (kind === "sevenNamesConflict") {
          await waitForPublishedLink(toolCallId);
        }
        saved(randomUUID(), "denied");
      } else {
        saved(id, "denied");
      }
      continue;
    }
    if (kind === "oppositeBeforeStart") {
      // Both decisions arrive before the trusted tool name. A later start
      // cannot pick either of them as the only authoritative decision.
      verdict("approved");
      verdict("denied");
      start();
      saved(id, "approved");
      continue;
    }
    start();
    const pending = kind === "before" || kind === "pending";
    if (!pending) {
      verdict();
    }
    if (kind.startsWith("sensitive_")) {
      // Each sample has a real decision and a different review and call.
      // No second transcript can mask failure to filter the first sample.
      const reason = credentials[Number(kind.slice("sensitive_".length))];
      assert.ok(reason);
      saved(id, "denied", reason);
      continue;
    }
    saved(id, kind === "wrong" ? "approved" : "denied");
    if (historicalLinkCases.includes(kind)) {
      await waitForPublishedLink(toolCallId);
    }
    if (kind.startsWith("identical") || kind.startsWith("opposite")) {
      if (kind.endsWith("OnRestart")) {
        await restart();
        // No new start or transcript accompanies a replayed decision.
      }
      verdict(kind.startsWith("identical") ? "denied" : "approved");
      continue;
    }
    if (kind === "restart" || kind === "replay") {
      // A fresh process sees only the new notification, with no second
      // verdict. An exact replay stays usable. A new message revokes the link.
      await restart();
    }
    if (kind === "replay") {
      saved(id, "denied");
    } else if (kind === "unsafe") {
      saved(randomUUID(), "denied", credentials[0]);
    } else if (kind !== "wrong") {
      saved(randomUUID(), kind === "same" ? "denied" : "approved");
    }
    if (kind === "pending") {
      // The two results were already ambiguous at shutdown. This stays
      // true even if only one result is replayed with the eventual verdict.
      await restart();
      start();
      saved(id, "denied");
    }
    if (pending) {
      verdict();
    }
  }

  // The valid replay case is last on the signed connection. Its appearance
  // confirms that earlier conflicts reached the reader before we assert absence.
  let seen = await inspectLinks();
  const bound = Date.now() + 8_000;
  while (
    !seen.some(({ details }) => details.toolCallId === "ambiguity_replay") &&
    Date.now() < bound
  ) {
    await delay(30);
    seen = await inspectLinks();
  }
  const surviving = seen.filter(({ details }) => details.toolCallId === "ambiguity_replay");
  assert.equal(surviving.length, 1, "the exact replay creates one usable link");
  for (const kind of historicalLinkCases) {
    const affected = seen.filter(({ details }) => details.toolCallId === `ambiguity_${kind}`);
    assert.deepEqual(affected.map(({ details }) => details.reviewStatus).sort(), [
      "conflict",
      "denied",
    ]);
  }
  assert.equal(
    seen.some(
      ({ details }) =>
        [
          "ambiguity_before",
          "ambiguity_wrong",
          "ambiguity_pending",
          "ambiguity_oppositeBeforeStart",
          "ambiguity_oppositeUnboundRestart",
          "ambiguity_eightNamesConflict",
          "ambiguity_eightNamesOnly",
          "ambiguity_eightNamesRebound",
          "ambiguity_reviewOverflow",
        ].includes(String(details.toolCallId)) ||
        String(details.toolCallId).startsWith("ambiguity_sensitive_"),
    ),
    false,
  );
  assert.doesNotMatch(
    JSON.stringify(seen),
    /restricted test reason|fixture-value|example-credential/,
  );
  // Verify that each test reached the actual decision handler before
  // drawing conclusions from a missing link. Competing verdicts must both
  // be visible, while the exact same decision has a single resolution.
  const recorded = (
    await input.pool.query<Stored>(
      `SELECT id,action,details FROM occ.audit_events WHERE resource_id=$1
     AND kind='runtime_activity' AND details->>'sessionId'=$2 AND action=$3`,
      [input.codex.agentId, checkScope.sessionId, resolved],
    )
  ).rows;
  for (const kind of cases) {
    const decisions = recorded
      .filter(({ details }) => details.toolCallId === `ambiguity_${kind}`)
      .map(({ details }) => details.decision)
      .sort();
    if (kind === "reviewOverflow") {
      assert.deepEqual(decisions, Array(9).fill("deny"));
      continue;
    }
    assert.deepEqual(
      decisions,
      kind.startsWith("opposite") ? ["allow-once", "deny"] : ["deny"],
      kind,
    );
  }
  const listed = (await input.readPage(input.codex.agentId)).events.filter(
    (entry) =>
      entry.event === "runtime_activity" &&
      entry.action === linked &&
      "sessionId" in entry.details &&
      entry.details.sessionId === checkScope.sessionId,
  );
  const permitted = [
    "identicalSameProcess",
    "identicalOnRestart",
    "identicalUnboundRestart",
    "sevenNamesOne",
    "startOnly",
    "replay",
  ];
  const permittedIds = seen
    .filter(({ details }) =>
      permitted.includes(String(details.toolCallId).replace(/^ambiguity_/u, "")),
    )
    .map(({ id }) => id);
  assert.equal(permittedIds.length, permitted.length);
  assert.deepEqual(listed.map(({ id }) => id).sort(), permittedIds.sort());
  // A busy Agent can fill the attempt file. The Gateway must then remove the
  // oldest attempt IDs and keep admitting new attempts. A recent ID stays refused.
  const full = await makeProducer("openclaw");
  const fullTools = full();
  const kept = { toolName: "read", toolCallId: "call_full_store", attemptId: randomUUID() };
  assert.equal(await fullTools.beforeToolCall(kept, scope), undefined);
  const fullDb = new DatabaseSync(join(full.directory, "native-attempts.sqlite"));
  const now = Math.floor(Date.now() / 1000);
  const expiredBefore = now - 30 * 86_400;
  try {
    // Completed attempts of earlier runs: some past the 30-day retention, the
    // rest from yesterday. The file then has no free page left.
    const seed = fullDb.prepare(`
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
      INSERT INTO native_attempts (revision_id, attempt_hash, tool_name, phase, at)
      SELECT ?, randomblob(32), 'read', 'completed', ? + i FROM n
    `);
    seed.run(100, input.openclaw.revisionId, expiredBefore - 1000);
    seed.run(20_000, input.openclaw.revisionId, now - 86_400);
    fillToolStore(fullDb, "native_attempts", 16384);
  } finally {
    fullDb.close();
  }
  assert.equal(
    await fullTools.beforeToolCall({ ...kept, attemptId: randomUUID() }, scope),
    undefined,
    "a full attempt file must not refuse a new attempt",
  );
  assert.equal((await fullTools.beforeToolCall(kept, scope))?.block, true);
  full.close();
  const refilled = (await makeProducer("openclaw", full.directory))();
  assert.equal((await refilled.beforeToolCall(kept, scope))?.block, true);
  assert.equal(
    await refilled.beforeToolCall({ ...kept, attemptId: randomUUID() }, scope),
    undefined,
  );
  const expiredDb = new DatabaseSync(join(full.directory, "native-attempts.sqlite"), {
    readOnly: true,
  });
  try {
    assert.equal(
      expiredDb
        .prepare("SELECT count(*) AS total FROM native_attempts WHERE at < ?")
        .get(expiredBefore)?.total,
      0,
      "attempts past the retention are removed",
    );
  } finally {
    expiredDb.close();
  }

  // After a version skew OCC can refuse an event shape with HTTP 400. Held
  // events wait for an operator. They must not use the capacity of new events.
  const skewed = await makeProducer("openclaw");
  const skewedSession = randomUUID();
  const queue = new DatabaseSync(join(skewed.directory, "observations.sqlite"), {
    readOnly: true,
  });
  t.after(() => queue.close());
  const queueCount = (sql: string) => Number(queue.prepare(sql).get()?.total);
  for (let batch = 0; batch < 3; ++batch) {
    for (let i = 0; i < 100; ++i) {
      skewed.sink.emit({
        action: prefix + "unsupported.observed",
        sessionId: skewedSession,
        eventId: randomUUID(),
      });
    }
    const heldUntil = Date.now() + 30_000;
    while (
      queueCount("SELECT count(*) AS total FROM observations WHERE held_status IS NULL") > 0 &&
      Date.now() < heldUntil
    ) {
      await delay(30);
    }
  }
  const acceptedEvent = randomUUID();
  skewed.sink.emit({
    action: prefix + "session.started",
    sessionId: skewedSession,
    eventId: acceptedEvent,
  });
  const readSkewed = async () =>
    (
      await input.pool.query(
        `SELECT count(*)::int AS total FROM occ.audit_events
         WHERE resource_id=$1 AND details->>'sessionId'=$2 AND action=$3`,
        [input.openclaw.agentId, skewedSession, prefix + "session.started"],
      )
    ).rows[0]?.total;
  const acceptedUntil = Date.now() + 15_000;
  while ((await readSkewed()) !== 1 && Date.now() < acceptedUntil) {
    await delay(30);
  }
  assert.equal(await readSkewed(), 1, "held events must not block a new event");
  // The newest 64 refused events stay for the operator. The status command
  // reports the number of older ones that the Gateway dropped.
  assert.equal(
    queueCount("SELECT count(*) AS total FROM observations WHERE held_status IS NOT NULL"),
    64,
  );
  assert.equal(queueCount("SELECT count AS total FROM dropped_held"), 236);

  await checkReviewDelivery(t, input);
  await checkAuditIdentifiers(t, input);
  await checkGuardFairness(t, input);
  return argument.id;
}
