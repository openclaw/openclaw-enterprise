import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import type { AgentAuditPage } from "@openclaw-enterprise/contracts";
import type pg from "pg";

import managedMcpPolicyPlugin from "../../deploy/runtime/managed-mcp-policy/index.mjs";
import { registerManagedMcpAudit } from "../../deploy/runtime/managed-runtime-audit/managed-mcp.mjs";
import { withPool } from "../helpers/postgres-database.mjs";
import { createRuntimeAuditHarness, readAllAuditEvents } from "../helpers/runtime-audit-harness.ts";
import { waitUntil } from "../helpers/wait-for.ts";

const prefix = "openclaw.runtime.";
const admission = prefix + "tool_attempt.admitted";
const completion = prefix + "tool_attempt.completed";

type StoredRow = { id: string; action: string; outcome: string; details: Record<string, unknown> };

// Exercise both packaged OCE plugins, real delivery over private HTTPS, the
// ledger and its authorized reader. Only the reviewer and node are fixtures.
export async function checkManagedMcpAudit(
  t: TestContext,
  {
    url,
    ca,
    pool,
    migrationUrl,
    token,
    agentId,
    revisionId,
    readPage,
  }: {
    url: string;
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
  const release = registerManagedMcpAudit(
    harness.sink,
    () => undefined,
    () => undefined,
  );
  t.after(release);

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
        // A second connection can already see the admission when the node is called.
        assert.equal((await rows()).filter((row) => row.action === admission).length, 1);
        return { ok: false, message: "private lost response" };
      },
    });

  await callAsk("allow-once");
  assert.equal(sends, 1);
  await waitUntil("managed MCP completion row to arrive", async () =>
    (await rows()).some((row) => row.action === completion),
  );
  const stored = await rows();
  assert.equal(stored.length, 7);
  const byAction = new Map(stored.map((row) => [row.action, row]));
  const { approvalId, attemptId, toolCallId } = byAction.get(admission)!.details;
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
    ["tool_attempt.admitted", { approvalId, attemptId }],
    ["tool_attempt.started", { attemptId }],
    ["tool_attempt.completed", { attemptId, outcome: "unknown" }],
  ] as const;
  const events = await readAllAuditEvents(readPage);
  for (const [suffix, fields] of expected) {
    const row = byAction.get(prefix + suffix)!;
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
}
