import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import type { AgentAuditPage } from "@openclaw-enterprise/contracts";
import type pg from "pg";

import { toolAuditStartedMessage } from "../../deploy/runtime/managed-runtime-audit/tools.ts";
import { withPool } from "../helpers/postgres-database.mjs";
import { createRuntimeAuditHarness, readAllAuditEvents } from "../helpers/runtime-audit-harness.ts";
import { waitUntil } from "../helpers/wait-for.ts";
import { checkAuditIdentifiers } from "./postgres-agent-audit-identifiers-case.ts";

const prefix = "openclaw.runtime.";
const requested = prefix + "tool_call.requested";
const admitted = prefix + "tool_attempt.admitted";
const started = prefix + "tool_attempt.started";
const completed = prefix + "tool_attempt.completed";
const approvalRequested = prefix + "approval.requested";
const resolved = prefix + "approval.resolved";
const policyDecided = prefix + "policy.decided";
const linked = "openclaw.runtime.tool_content.linked" as const;

type Source = { token: string; agentId: string; revisionId: string };
type Stored = { id: string; action: string; details: Record<string, unknown> };

// Exercise the packaged runtime-audit tool tracker, signed observations.sqlite queue,
// private TLS listener, PostgreSQL eligibleReasonLink, and paginated public reader.
export async function checkToolAudit(
  t: TestContext,
  input: {
    endpoint: string;
    ca: Buffer;
    pool: pg.Pool;
    migrationUrl: string;
    openclaw: Source;
    codex: Source;
    readPage: (agentId: string, cursor?: string) => Promise<AgentAuditPage>;
    post: (payload: unknown, token: string, source: string) => Promise<number | undefined>;
  },
) {
  const sessionId = randomUUID();
  const runId = randomUUID();
  const scope = { sessionId, runId };
  const sessionFor = (id: string) => (id === runId ? sessionId : undefined);
  const openclaw = await createRuntimeAuditHarness(t, {
    endpoint: input.endpoint,
    ca: input.ca,
    source: "openclaw",
    revisionId: input.openclaw.revisionId,
    token: input.openclaw.token,
    sessionFor,
  });
  const codex = await createRuntimeAuditHarness(t, {
    endpoint: input.endpoint,
    ca: input.ca,
    source: "codex",
    revisionId: input.codex.revisionId,
    token: input.codex.token,
    sessionFor,
  });

  // 1. OpenClaw native attempts, approvals (auto + human), forged plugin filtering, and policy denials.
  const first = { toolName: "exec", toolCallId: "call_first|fc_first", attemptId: randomUUID() };
  const second = { toolName: "exec", toolCallId: "call_second|fc_second", attemptId: randomUUID() };
  const native = (call: typeof first, data: Record<string, unknown>) =>
    openclaw.tools.observeNativeTool({
      ...scope,
      ts: Date.now(),
      data: {
        name: call.toolName,
        toolCallId: call.toolCallId,
        attemptId: call.attemptId,
        ...data,
      },
    });

  for (const call of [first, second]) {
    assert.equal(await openclaw.tools.beforeToolCall(call, scope), undefined);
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
  // Untrusted pluginId events cannot spoof runtime reviews, approvals, or tool starts.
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
      title: "Command approval resolved",
      itemId: `command:${second.toolCallId}`,
      toolCallId: second.toolCallId,
      message: "cat private-file.txt",
    },
  };
  openclaw.tools.observeAgentEvent({
    ...publicDenial,
    data: {
      ...publicDenial.data,
      approvalId: "forged-review",
      pluginId: "untrusted",
      phase: "requested",
      status: "pending",
    },
  });
  openclaw.tools.observeAgentEvent({
    ...scope,
    ts: Date.now(),
    stream: "approval",
    data: {
      phase: "requested",
      kind: "exec",
      status: "pending",
      toolCallId: second.toolCallId,
      approvalId,
      command: "cat private-file.txt",
    },
  });
  openclaw.tools.observeAgentEvent(publicDenial);

  // Missing sessionId on private approval decision cannot borrow an active runId.
  const unboundApprovalId = randomUUID();
  openclaw.tools.observeApprovalDecision({
    runId,
    ts: Date.now(),
    data: {
      phase: "resolved",
      kind: "exec",
      decision: "deny",
      approvalId: unboundApprovalId,
      toolCallId: second.toolCallId,
      reviewerId: "earlier-reviewer",
    },
  });
  openclaw.tools.observeApprovalDecision({
    ...scope,
    ts: Date.now(),
    data: {
      phase: "resolved",
      kind: "exec",
      decision: "allow-once",
      approvalId,
      toolCallId: second.toolCallId,
      reviewerId: "operator-42",
    },
  });

  const deniedApproval = randomUUID();
  const deniedCall = "call_denied";
  openclaw.tools.observeAgentEvent({
    ...scope,
    stream: "tool",
    data: { phase: "start", name: "forged_tool", toolCallId: deniedCall, pluginId: "other" },
  });
  openclaw.tools.observeAgentEvent({
    ...scope,
    stream: "tool",
    data: { phase: "start", name: "exec", toolCallId: deniedCall },
  });
  openclaw.tools.observeApprovalDecision({
    ...scope,
    ts: Date.now(),
    data: {
      phase: "resolved",
      kind: "exec",
      decision: "deny",
      approvalId: deniedApproval,
      toolCallId: deniedCall,
      reviewerId: "operator-43",
    },
  });

  // Public approval denial without private decision stream records only approval.requested.
  const publicOnlyApproval = randomUUID();
  const publicOnlyCall = "call_public_only";
  openclaw.tools.observeAgentEvent({
    ...scope,
    stream: "tool",
    data: { phase: "start", name: "exec", toolCallId: publicOnlyCall },
  });
  openclaw.tools.observeAgentEvent({
    ...publicDenial,
    data: {
      ...publicDenial.data,
      phase: "requested",
      status: "pending",
      approvalId: publicOnlyApproval,
      toolCallId: publicOnlyCall,
    },
  });
  openclaw.tools.observeAgentEvent({
    ...publicDenial,
    data: { ...publicDenial.data, toolCallId: publicOnlyCall },
  });

  // Duplicate in-process attemptId is refused as gateway_tool_audit deny without a tool_policy deny.
  assert.equal((await openclaw.tools.beforeToolCall(second, scope))?.block, true);
  openclaw.tools.observeDiagnostic(
    {
      ...scope,
      toolName: second.toolName,
      toolCallId: second.toolCallId,
      type: "tool.execution.blocked",
      deniedReason: "plugin-before-tool-call",
    },
    { trusted: true },
  );
  // A call blocked by another before-tool hook (not admission refusal) records tool_policy deny.
  const policyBlockedCall = "call_policy_blocked";
  openclaw.tools.observeDiagnostic(
    {
      ...scope,
      toolName: "read",
      toolCallId: policyBlockedCall,
      type: "tool.execution.blocked",
      deniedReason: "plugin-before-tool-call",
    },
    { trusted: true },
  );

  native(second, { phase: "attempt_completed", outcome: "succeeded" });
  native(first, { phase: "attempt_completed", outcome: "blocked" });
  native(second, { phase: "attempt_completed", outcome: "succeeded" });
  openclaw.tools.observeDiagnostic(
    { ...first, ...scope, type: "tool.execution.completed" },
    { trusted: true },
  );

  // Rejected admission blocks the attempt. A rejected start observation cannot undo admission.
  const ongoing = { toolName: "read", toolCallId: "call_retry", attemptId: randomUUID() };
  const refused = { ...ongoing, attemptId: randomUUID() };
  const observedDuringOutage = { ...ongoing, attemptId: randomUUID() };
  const retry = { ...ongoing, attemptId: randomUUID() };
  assert.equal(await openclaw.tools.beforeToolCall(ongoing, scope), undefined);
  native(ongoing, { phase: "attempt_started" });
  await withPool(input.migrationUrl, async (migrator: pg.Pool) => {
    await migrator.query(`ALTER TABLE occ.audit_events ADD CONSTRAINT reject_one_tool_admission
      CHECK (action <> 'openclaw.runtime.tool_attempt.admitted'
        OR details->>'attemptId' <> '${refused.attemptId}') NOT VALID`);
    try {
      assert.equal((await openclaw.tools.beforeToolCall(refused, scope))?.block, true);
    } finally {
      await migrator.query(
        "ALTER TABLE occ.audit_events DROP CONSTRAINT reject_one_tool_admission",
      );
    }
  });
  assert.equal((await openclaw.tools.beforeToolCall(refused, scope))?.block, true);
  await withPool(input.migrationUrl, async (migrator: pg.Pool) => {
    await migrator.query(`ALTER TABLE occ.audit_events ADD CONSTRAINT reject_one_tool_observation
      CHECK (action <> 'openclaw.runtime.tool_attempt.started' OR details->>'attemptId' <> '${observedDuringOutage.attemptId}') NOT VALID`);
    let delayed = false;
    const warning = (error: Error) => {
      if (error.message.includes("Runtime audit delivery is delayed")) {
        delayed = true;
      }
    };
    process.on("warning", warning);
    try {
      assert.equal(await openclaw.tools.beforeToolCall(observedDuringOutage, scope), undefined);
      native(observedDuringOutage, { phase: "attempt_started" });
      native(observedDuringOutage, { phase: "attempt_completed", outcome: "succeeded" });
      await waitUntil("the rejected tool observation to be reported independently", () => delayed);
    } finally {
      process.off("warning", warning);
      await migrator.query(
        "ALTER TABLE occ.audit_events DROP CONSTRAINT reject_one_tool_observation",
      );
    }
  });
  assert.equal((await openclaw.tools.beforeToolCall(observedDuringOutage, scope))?.block, true);
  assert.equal(await openclaw.tools.beforeToolCall(retry, scope), undefined);
  native(retry, { phase: "attempt_started" });
  native(retry, { phase: "attempt_started" });
  native(refused, { phase: "attempt_started" });
  native(refused, { phase: "attempt_completed", outcome: "succeeded" });
  native(ongoing, { phase: "attempt_completed", outcome: "failed" });
  native(retry, { phase: "attempt_completed", outcome: "succeeded" });
  assert.equal((await openclaw.tools.beforeToolCall(retry, scope))?.block, true);
  // A process restart resumes queued observations; it must not replay a tool effect.
  await openclaw.restart();

  // Worker relay attempt without Gateway beforeToolCall hook.
  const workerAttempt = { ...retry, toolCallId: "call_worker", attemptId: randomUUID() };
  native(workerAttempt, { phase: "attempt_started" });
  native(workerAttempt, { phase: "attempt_completed", outcome: "succeeded" });

  // OpenClaw transcript argument and classifierReason links (filtering invalid/unsupported inputs).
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
  openclaw.tools.observeTranscript({ ...update, runId: randomUUID() });
  openclaw.tools.observeTranscript({ ...update, messageId: "unsafe message id" });
  const [firstBlock] = update.message.content;
  assert.ok(firstBlock);
  openclaw.tools.observeTranscript({
    ...update,
    messageId: randomUUID(),
    message: { ...update.message, content: [firstBlock, firstBlock] },
  });
  openclaw.tools.observeTranscript({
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
  openclaw.tools.observeTranscript(update);
  openclaw.tools.observeTranscript(update);
  const firstResultId = randomUUID();
  openclaw.tools.observeTranscript({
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

  // 2. Codex Guardian review arriving before tool start + child stdin review exclusion.
  const codexApproval = randomUUID();
  const item = "call_codex";
  const guardianBase = {
    actionType: "command",
    targetItemId: item,
    reviewId: codexApproval,
    rationale: "private codex reason",
    command: "private command",
  };
  codex.receiveGuardian({
    ...scope,
    ts: Date.now(),
    data: {
      ...guardianBase,
      phase: "started",
      method: "item/autoApprovalReview/started",
      status: "inProgress",
    },
  });
  const codexResultId = randomUUID();
  const codexTranscript = {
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
          {
            id: "forged-review",
            label: "Guardian",
            status: "approved",
            rationale: "excluded child reason",
          },
        ],
      },
    },
  };
  codex.tools.observeTranscript(codexTranscript);
  codex.receiveGuardian({
    ...scope,
    ts: Date.now(),
    data: {
      ...guardianBase,
      phase: "completed",
      method: "item/autoApprovalReview/completed",
      status: "denied",
    },
  });
  codex.receiveGuardian({
    ...scope,
    ts: Date.now(),
    data: {
      ...guardianBase,
      actionType: "stdin",
      reviewId: "forged-review",
      phase: "completed",
      method: "item/autoApprovalReview/completed",
      status: "approved",
    },
  });
  codex.tools.observeAgentEvent({
    ...scope,
    ts: Date.now(),
    stream: "tool",
    data: { phase: "start", name: "bash", toolCallId: item },
  });
  codex.tools.observeTranscript(codexTranscript);

  // 3. Direct listener schema & cross-source role enforcement.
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
  // Only runtime observations may carry reviewerType: "auto" (schema-enforced 400 INVALID_REQUEST).
  for (const observedBy of ["managed_mcp", "gateway_hook"]) {
    assert.equal(
      await input.post({ ...invalid, observedBy }, input.openclaw.token, "openclaw"),
      400,
    );
  }
  assert.equal(await input.post(invalid, input.codex.token, "codex"), 403);

  const readRows = async () =>
    (
      await input.pool.query<Stored>(
        `SELECT id, action, details - '__occAuditMetadata' AS details FROM occ.audit_events
         WHERE kind='runtime_activity' AND details->>'sessionId'=$1
           AND resource_id = ANY($2::text[])`,
        [sessionId, [input.openclaw.agentId, input.codex.agentId]],
      )
    ).rows;
  await waitUntil("both signed queues to deliver transcript links", async () => {
    const rows = await readRows();
    return (
      rows.some(({ details }) => details.transcriptMessageId === firstResultId) &&
      rows.some(({ details }) => details.transcriptMessageId === codexResultId)
    );
  });

  // 4. Deterministic UUID-v4 eventId replay deduplication across restart.
  await openclaw.restart();
  assert.equal(await openclaw.tools.beforeToolCall(first, scope), undefined);
  native(first, { phase: "attempt_started" });
  native(first, { phase: "attempt_completed", outcome: "blocked" });
  const afterReplayMarker = randomUUID();
  openclaw.tools.observeAgentEvent({
    ...scope,
    ts: Date.now(),
    stream: "tool",
    data: { phase: "start", name: "read", toolCallId: afterReplayMarker },
  });
  await waitUntil("post-restart marker to arrive", async () =>
    (await readRows()).some(({ details }) => details.toolCallId === afterReplayMarker),
  );

  const rows = await readRows();
  const leakPattern =
    /private command|private-file|private (?:codex )?reason|excluded child reason|forged-actor|forged_tool|earlier-reviewer/;
  assert.doesNotMatch(JSON.stringify(rows), leakPattern);

  // Verify lifecycle, approvals, policy decisions, and dedup on paginated public API results.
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
  assert.equal(
    rows.filter((row) => row.action === admitted && row.details.attemptId === first.attemptId)
      .length,
    1,
    "deterministic eventId must deduplicate replayed native admission across restart",
  );
  assert.deepEqual(
    rows
      .filter(
        ({ action, details }) =>
          action === policyDecided &&
          details.toolCallId === second.toolCallId &&
          details.decision === "deny",
      )
      .map(({ details }) => [details.observedBy, details.policy]),
    [],
    "a duplicate attempt is not a policy denial",
  );
  assert.deepEqual(
    rows
      .filter(
        ({ action, details }) =>
          action === policyDecided && details.toolCallId === policyBlockedCall,
      )
      .map(({ details }) => [details.observedBy, details.policy, details.decision]),
    [["runtime", "tool_policy", "deny"]],
  );
  assert.equal(
    rows.filter(
      ({ action, details }) =>
        action === policyDecided &&
        details.toolCallId === second.toolCallId &&
        details.policy === "exec_policy" &&
        details.decision === "require_approval",
    ).length,
    1,
  );

  const decisions = rows.filter((entry) => entry.action === resolved);
  assert.equal(decisions.length, 4);
  assert.equal(
    decisions.some(({ details }) => details.approvalId === unboundApprovalId),
    false,
  );
  assert.equal(
    decisions.find(({ details }) => details.approvalId === reviewId)?.details.reviewTrigger,
    "allowlist-miss",
  );
  assert.equal(
    decisions.find(({ details }) => details.approvalId === approvalId)?.details.reviewerId,
    "operator-42",
  );
  assert.equal(
    decisions.find(({ details }) => details.approvalId === deniedApproval)?.details.reviewerId,
    "operator-43",
  );
  assert.deepEqual(
    rows
      .filter(({ details }) => details.approvalId === publicOnlyApproval)
      .map(({ action }) => action),
    [approvalRequested],
  );
  const guardian = decisions.find(({ details }) => details.approvalId === codexApproval);
  assert.equal(guardian?.details.reviewTrigger, "unavailable");
  assert.equal(guardian?.details.toolName, "exec");

  const retryRows = rows.filter(({ details }) => details.toolCallId === retry.toolCallId);
  assert.equal(retryRows.filter(({ action }) => action === requested).length, 1);
  assert.deepEqual(
    retryRows
      .filter(({ action, details }) => action === policyDecided && details.decision === "deny")
      .map(({ details }) => [details.observedBy, details.policy]),
    [["gateway_hook", "gateway_tool_audit"]],
  );
  assert.equal(
    retryRows.some(({ details }) => details.attemptId === refused.attemptId),
    false,
  );
  for (const [attempt, outcome] of [
    [ongoing, "failed"],
    [observedDuringOutage, "succeeded"],
    [retry, "succeeded"],
  ] as const) {
    const matched = retryRows.filter(({ details }) => details.attemptId === attempt.attemptId);
    assert.deepEqual(
      matched.map(({ action }) => action).sort(),
      [admitted, started, completed].sort(),
    );
    assert.equal(matched.find(({ action }) => action === completed)?.details.outcome, outcome);
  }
  assert.deepEqual(
    rows
      .filter(({ details }) => details.attemptId === workerAttempt.attemptId)
      .map(({ action }) => action)
      .sort(),
    [started, completed].sort(),
  );

  const openclawPublic = await readAllAuditEvents((cursor) =>
    input.readPage(input.openclaw.agentId, cursor),
  );
  const codexPublic = await readAllAuditEvents((cursor) =>
    input.readPage(input.codex.agentId, cursor),
  );
  assert.doesNotMatch(JSON.stringify(openclawPublic), leakPattern);
  assert.doesNotMatch(JSON.stringify(codexPublic), leakPattern);
  // The unmatched child forged-review link is hidden from the public API by eligibleReasonLink.
  const visibleCodexLinks = codexPublic.filter(
    (entry) =>
      entry.event === "runtime_activity" &&
      entry.action === linked &&
      entry.details.sessionId === sessionId,
  );
  assert.equal(visibleCodexLinks.length, 1);
  assert.equal(
    visibleCodexLinks[0]?.event === "runtime_activity" &&
      visibleCodexLinks[0].action === linked &&
      visibleCodexLinks[0].details.contentKind === "classifierReason" &&
      visibleCodexLinks[0].details.approvalId,
    codexApproval,
  );

  const argument = rows.find(
    ({ action, details }) =>
      action === linked &&
      details.toolCallId === first.toolCallId &&
      details.transcriptMessageId === messageId &&
      details.contentKind === "arguments",
  );
  assert.ok(argument);

  // 5. Dedicated OpenClaw worker: suppresses Code Mode exec wrapper, records inner calls,
  //    and attaches toolName: "exec" on pending exec approvals without a prior tool start.
  assert.doesNotMatch(
    toolAuditStartedMessage("openclaw", true),
    /Tool calls require audit admission/,
  );
  const workerScope = { sessionId: randomUUID(), runId: randomUUID() };
  const worker = await createRuntimeAuditHarness(t, {
    endpoint: input.endpoint,
    ca: input.ca,
    source: "openclaw",
    revisionId: input.openclaw.revisionId,
    token: input.openclaw.token,
    sessionFor: (id) => (id === workerScope.runId ? workerScope.sessionId : undefined),
    workerRunsTools: true,
  });
  const innerCalls = ["ls", "read"].map((name, i) => ({
    name,
    toolCallId: `tool_call:outer:0123456789abcdef01234567:${name}:${i + 1}`,
    attemptId: randomUUID(),
  }));
  const workerApprovalId = randomUUID();
  worker.tools.observeAgentEvent({
    runId: workerScope.runId,
    ts: Date.now(),
    stream: "tool",
    data: { phase: "start", name: "exec", toolCallId: "call_outer|fc_outer" },
  });
  worker.tools.observeAgentEvent({
    runId: workerScope.runId,
    ts: Date.now(),
    stream: "approval",
    data: {
      phase: "requested",
      kind: "exec",
      status: "pending",
      toolCallId: "call_worker_exec_approval",
      approvalId: workerApprovalId,
    },
  });
  for (const call of innerCalls) {
    worker.tools.observeAgentEvent({
      runId: workerScope.runId,
      ts: Date.now(),
      stream: "tool",
      data: { phase: "start", name: call.name, toolCallId: call.toolCallId },
    });
    for (const data of [
      { phase: "attempt_started" },
      { phase: "attempt_completed", outcome: "succeeded" },
    ]) {
      worker.tools.observeNativeTool({
        ...workerScope,
        ts: Date.now(),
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
  await waitUntil(
    "dedicated worker tool records to arrive",
    async () =>
      (await readWorkerRows()).filter(({ action }) => action === completed).length ===
      innerCalls.length,
  );
  const workerRows = await readWorkerRows();
  assert.deepEqual(
    workerRows
      .filter(({ action }) => action === requested)
      .map(({ details }) => [details.toolCallId, details.toolName, details.observedBy])
      .sort(),
    [
      ...innerCalls.map(({ name, toolCallId }) => [toolCallId, name, "runtime"]),
      ["call_worker_exec_approval", "exec", "runtime"],
    ].sort(),
  );
  assert.equal(
    workerRows.find(
      ({ action, details }) =>
        action === approvalRequested && details.approvalId === workerApprovalId,
    )?.details.toolName,
    "exec",
  );

  // 6. PostgreSQL eligibleReasonLink hides conflicting, ambiguous, unsafe, wrong-status, and unmatched reasons.
  const eligScope = { sessionId: randomUUID(), runId: randomUUID() };
  const eligCases = [
    "validReplay",
    "wrongStatus",
    "unsafeReason",
    "twoMessages",
    "oppositeVerdicts",
    "unmatched",
  ] as const;
  for (const kind of eligCases) {
    const toolCallId = `elig_${kind}`;
    const revId = randomUUID();
    const msgId = randomUUID();
    const start = () =>
      codex.tools.observeAgentEvent({
        ...eligScope,
        stream: "tool",
        data: { phase: "start", name: "bash", toolCallId },
      });
    const emitVerdict = (status: "approved" | "denied") =>
      codex.receiveGuardian({
        ...eligScope,
        ts: Date.now(),
        data: {
          actionType: "command",
          targetItemId: toolCallId,
          reviewId: revId,
          phase: "completed",
          method: "item/autoApprovalReview/completed",
          status,
        },
      });
    const saveTranscript = (id: string, status: string, rationale = "restricted test reason") =>
      codex.tools.observeTranscript({
        target: { sessionId: eligScope.sessionId },
        messageId: id,
        message: {
          role: "toolResult",
          __openclaw: { runId: eligScope.runId },
          toolCallId,
          toolName: "bash",
          details: { approvalReviews: [{ id: revId, label: "Guardian", status, rationale }] },
        },
      });
    start();
    if (kind !== "unmatched") {
      emitVerdict("denied");
    }
    if (kind === "wrongStatus") {
      saveTranscript(msgId, "approved");
    } else if (kind === "unsafeReason") {
      saveTranscript(msgId, "denied", "Bearer example-credential");
    } else if (kind === "twoMessages") {
      saveTranscript(msgId, "denied");
      saveTranscript(randomUUID(), "denied");
    } else if (kind === "oppositeVerdicts") {
      saveTranscript(msgId, "denied");
      emitVerdict("approved");
    } else {
      saveTranscript(msgId, "denied");
    }
    if (kind === "validReplay") {
      await codex.restart();
      start();
      emitVerdict("denied");
      saveTranscript(msgId, "denied");
    }
  }
  await waitUntil("eligibleReasonLink matrix rows to drain", async () => {
    const rows = (
      await input.pool.query<{ total: number }>(
        `SELECT count(*)::int AS total FROM occ.audit_events
         WHERE resource_id = $1 AND details->>'sessionId' = $2 AND action = $3`,
        [input.codex.agentId, eligScope.sessionId, linked],
      )
    ).rows[0]?.total;
    return rows === 7;
  });
  const eligVisible = (
    await readAllAuditEvents((cursor) => input.readPage(input.codex.agentId, cursor))
  ).filter(
    (entry) =>
      entry.event === "runtime_activity" &&
      entry.action === linked &&
      entry.details.sessionId === eligScope.sessionId,
  );
  assert.deepEqual(
    eligVisible.map((entry) =>
      entry.event === "runtime_activity" && entry.action === linked
        ? entry.details.toolCallId
        : undefined,
    ),
    ["elig_validReplay"],
  );
  const unsafeRow = await input.pool.query<{ status: string }>(
    `SELECT details->>'reviewStatus' AS status FROM occ.audit_events
     WHERE resource_id = $1 AND details->>'sessionId' = $2
       AND action = $3 AND details->>'toolCallId' = 'elig_unsafeReason'`,
    [input.codex.agentId, eligScope.sessionId, linked],
  );
  assert.deepEqual(unsafeRow.rows, [{ status: "conflict" }]);
  assert.doesNotMatch(JSON.stringify(eligVisible), /restricted test reason|example-credential/);

  await Promise.all([openclaw.close(), codex.close(), worker.close()]);
  await checkAuditIdentifiers(t, input);
  return argument.id;
}
