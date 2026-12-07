import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { AgentAuditPage } from "@openclaw-enterprise/contracts";
import type pg from "pg";

import managedMcpPolicyPlugin from "../../deploy/runtime/managed-mcp-policy/index.mjs";
import { registerManagedMcpAudit } from "../../deploy/runtime/managed-runtime-audit/managed-mcp.ts";
import { withPool } from "../helpers/postgres-database.mjs";
import { createRuntimeAuditHarness, readAllAuditEvents } from "../helpers/runtime-audit-harness.ts";
import { waitUntil } from "../helpers/wait-for.ts";

const prefix = "openclaw.runtime.";
const admission = prefix + "tool_attempt.admitted";
const authorization = "agent.tool_attempt.authorized";
const completion = prefix + "tool_attempt.completed";

type StoredRow = { id: string; action: string; outcome: string; details: Record<string, unknown> };

// Exercise both packaged OCE plugins, real delivery over private HTTPS, the
// ledger and its authorized reader. Only the reviewer and node are fixtures.
export async function checkManagedMcpAudit(
  t: TestContext,
  {
    url,
    loseAdmissionReply,
    ca,
    pool,
    migrationUrl,
    token,
    agentId,
    revisionId,
    readPage,
  }: {
    url: string;
    loseAdmissionReply: () => Promise<{
      endpoint: string;
      dropped: { status: number | undefined; attemptId: unknown }[];
    }>;
    ca: Buffer;
    pool: pg.Pool;
    migrationUrl: string;
    token: string;
    agentId: string;
    revisionId: string;
    readPage: (cursor?: string) => Promise<AgentAuditPage>;
  },
) {
  const harness = await createRuntimeAuditHarness(t, {
    endpoint: url,
    ca,
    source: "openclaw",
    revisionId,
    token,
  });
  // An invocation without a host run identity may only be attributed to the revision.
  let release = registerManagedMcpAudit(
    harness.sink,
    () => undefined,
    () => undefined,
  );
  t.after(() => release());

  let handle!: (input: object) => Promise<{ ok: boolean; code?: string }>;
  managedMcpPolicyPlugin.register({
    config: { plugins: { entries: { "oce-runtime-audit": { enabled: true } } } },
    registerNodeInvokePolicy: (policy: { handle: typeof handle }) => {
      handle = policy.handle;
    },
  });
  const rows = async () =>
    (
      await pool.query<StoredRow>(
        "SELECT id, action, outcome, details - '__occAuditMetadata' AS details FROM occ.audit_events WHERE resource_id=$1 AND details->>'observedBy'='managed_mcp'",
        [agentId],
      )
    ).rows;

  const server = "oce_mcp_slack";
  const tool = "slack_send_message";
  const allowTool = "slack_list_channels";
  const denyTool = "slack_delete_channel";
  const nodeId = "paired";
  const servers = {
    [server]: { [tool]: "ask", [allowTool]: "allow", [denyTool]: "deny" },
  };
  let sends = 0;
  const callAsk = (decision: string) =>
    handle({
      nodeId,
      params: { server, tool, arguments: { text: "private slack text" } },
      idempotencyKey: "private fake scope",
      pluginConfig: { nodeId, servers },
      approvals: {
        request: async () => ({ decision, id: "review-1", reviewerId: "test-operator" }),
      },
      async invokeNode() {
        sends++;
        // A separate PostgreSQL connection can see the strict admission before invocation.
        assert.equal((await rows()).filter((row) => row.action === admission).length, sends);
        return { ok: false, message: "private lost response" };
      },
    });

  await callAsk("allow-once");
  assert.equal(sends, 1);
  await waitUntil("managed MCP completion row to arrive", async () =>
    (await rows()).some((row) => row.action === completion),
  );
  const stored = await rows();
  assert.equal(stored.length, 8);
  const byAction = new Map(stored.map((row) => [row.action, row]));
  const { approvalId, attemptId, toolCallId } = byAction.get(authorization)!.details;
  assert.ok(typeof approvalId === "string" && typeof attemptId === "string");
  assert.ok(typeof toolCallId === "string");
  assert.match(toolCallId, /^local-[0-9a-f-]{36}$/);
  const expected = [
    ["tool_call.requested", {}],
    ["policy.decided", { policy: "managed_mcp_policy", decision: "require_approval" }],
    ["approval.requested", { approvalId, reviewerType: "human" }],
    [
      "approval.resolved",
      {
        approvalId,
        reviewerType: "human",
        decision: "allow-once",
        nativeApprovalId: "review-1",
        reviewerId: "test-operator",
      },
    ],
    ["agent.tool_attempt.authorized", { approvalId, attemptId }],
    ["tool_attempt.admitted", { approvalId, attemptId }],
    ["tool_attempt.started", { attemptId }],
    ["tool_attempt.completed", { attemptId, outcome: "unknown" }],
  ] as const;
  const events = await readAllAuditEvents(readPage);
  for (const [suffix, fields] of expected) {
    const row = byAction.get(suffix.startsWith("agent.") ? suffix : prefix + suffix)!;
    const entry = events.find(({ id }) => id === row.id);
    assert.ok(entry?.event === "runtime_activity");
    const details: Record<string, unknown> = {
      toolName: `${server}_${tool}`,
      toolCallId,
      agentRevisionId: revisionId,
      runtimeSource: "openclaw",
      observedBy: "managed_mcp",
      ...fields,
    };
    assert.deepEqual(row.details, details);
    assert.equal(row.outcome, row.action === completion ? "failure" : "success");
    assert.deepEqual(
      [entry.action, entry.outcome, entry.details],
      [row.action, row.outcome, details],
    );
  }

  // Neither human refusal nor an unavailable admission may release the node.
  assert.equal((await callAsk("deny")).ok, false);
  await withPool(migrationUrl, async (migrator) => {
    await migrator.query(`ALTER TABLE occ.audit_events ADD CONSTRAINT reject_tool_admission
      CHECK (action <> 'openclaw.runtime.tool_attempt.admitted') NOT VALID`);
    try {
      await assert.rejects(callAsk("allow-once"), /could not record/);
    } finally {
      await migrator.query("ALTER TABLE occ.audit_events DROP CONSTRAINT reject_tool_admission");
    }
  });
  assert.equal(sends, 1);

  // Losing the separate policy observation does not invalidate a durable admission.
  await withPool(migrationUrl, async (migrator) => {
    let delayed = false;
    const warning = (error: Error) => {
      if (error.message.includes("Runtime audit delivery is delayed")) {
        delayed = true;
      }
    };
    process.on("warning", warning);
    await migrator.query(`ALTER TABLE occ.audit_events ADD CONSTRAINT reject_tool_authorization
      CHECK (action <> 'agent.tool_attempt.authorized') NOT VALID`);
    try {
      await callAsk("allow-once");
      assert.equal(sends, 2, "one authorized effect ran despite the rejected evidence write");
      using db = new DatabaseSync(join(harness.directory, "observations.sqlite"), {
        readOnly: true,
      });
      await waitUntil(
        "the failed authorization observation to remain queued for retry",
        () =>
          Number(
            (
              db
                .prepare(
                  "SELECT count(*) AS n FROM observations WHERE json_extract(body, '$.action') = ?",
                )
                .get(authorization) as { n: number }
            ).n,
          ) > 0,
      );
      await waitUntil(
        "the receiver to reject delivery and the runtime to report delay",
        () => delayed,
      );
      assert.equal((await callAsk("deny")).ok, false);
      assert.equal(sends, 2, "a denied approval must not invoke the node");
    } finally {
      process.off("warning", warning);
      await migrator.query(
        "ALTER TABLE occ.audit_events DROP CONSTRAINT reject_tool_authorization",
      );
    }
  });

  release();
  await harness.restart();
  release = registerManagedMcpAudit(
    harness.sink,
    () => undefined,
    () => undefined,
  );

  // "deny" mode refuses with MCP_TOOL_DISABLED without exposing arbitrary tool names.
  const denied = await handle({
    nodeId,
    params: { server, tool: denyTool },
    pluginConfig: { nodeId, servers },
    invokeNode: async () => assert.fail("denied MCP tool must not invoke"),
  });
  assert.deepEqual({ ok: denied.ok, code: denied.code }, { ok: false, code: "MCP_TOOL_DISABLED" });

  // "allow" mode records allow + succeeded / isError -> failed / thrown invoke -> unknown.
  const callAllow = (invokeNode: () => Promise<object>) =>
    handle({
      nodeId,
      params: { server, tool: allowTool },
      pluginConfig: { nodeId, servers },
      invokeNode,
    });
  assert.equal((await callAllow(async () => ({ ok: true, payload: { content: [] } }))).ok, true);
  assert.equal(
    (await callAllow(async () => ({ ok: true, payload: { isError: true, content: [] } }))).ok,
    true,
  );
  await assert.rejects(
    callAllow(async () => {
      throw new Error("node disconnected");
    }),
    /node disconnected/,
  );

  const allowName = `${server}_${allowTool}`;
  await waitUntil("managed MCP allow/deny/throw records to arrive", async () => {
    const all = await rows();
    return (
      all.some(
        (row) =>
          row.action === prefix + "policy.decided" &&
          row.details.toolName === "mcp.tools.call.v1" &&
          row.details.decision === "deny",
      ) &&
      all.filter((row) => row.action === completion && row.details.toolName === allowName)
        .length === 3
    );
  });
  const all = await rows();
  assert.deepEqual(
    all
      .filter((row) => row.action === completion && row.details.toolName === allowName)
      .map((row) => row.details.outcome)
      .sort(),
    ["failed", "succeeded", "unknown"],
  );
  assert.doesNotMatch(JSON.stringify(all), /private slack text|private lost response|private fake/);
  release();
  await harness.close();

  const relay = await loseAdmissionReply();
  const interrupted = await createRuntimeAuditHarness(t, {
    endpoint: relay.endpoint,
    ca,
    source: "openclaw",
    revisionId,
    token,
  });
  release = registerManagedMcpAudit(
    interrupted.sink,
    () => undefined,
    () => undefined,
  );
  const before = sends;
  await assert.rejects(callAsk("allow-once"), /could not record/);
  assert.equal(sends, before);
  assert.equal(relay.dropped.length, 1);
  const [lost] = relay.dropped;
  assert.equal(lost?.status, 204);
  assert.equal(typeof lost?.attemptId, "string");
  await interrupted.close();
  const attempt = (await rows()).filter((row) => row.details.attemptId === lost?.attemptId);
  assert.deepEqual(attempt.map((row) => row.action).sort(), [authorization, admission].sort());
  assert.equal(attempt[0]!.details.toolCallId, attempt[1]!.details.toolCallId);
  release();
}
