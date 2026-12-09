import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Check } from "typebox/value";
import { AgentAuditResponse } from "../../packages/contracts/src/api/agent-audit.ts";
import { auditContentCipher } from "../../packages/audit/src/index.ts";
import type { AgentAuditPage, AuditEvent } from "../../packages/contracts/src/index.ts";
import type { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { waitUntil } from "../helpers/wait-for.ts";

type Fixture = Awaited<ReturnType<typeof createPostgresAgentApp>>;
export async function checkMixedAuditHistory(
  fixture: Fixture,
  target: Awaited<ReturnType<Fixture["deployAgent"]>>,
  secret: string,
) {
  const { state, pool, controller, principal, inject } = fixture;
  const { namespace, agent, revision } = target;
  const base = `/namespaces/${namespace.id}/agents/${agent.id}/audit-events`;
  const version = (
    await pool.query(
      "SELECT version FROM occ.installation_audit_capture_policy WHERE installation_id=$1",
      [controller.installation.id],
    )
  ).rows[0].version as string;
  // Isolate the page window from deployment and disclosure records. Interleave v6-only
  // rows before, between and after the records understood by the original v5 client.
  const end = Date.now() - 3_600_000;
  // Tie visible and filtered events across cursor boundaries. Keep their descending
  // event IDs in insertion order within each timestamp.
  const idPrefix = randomUUID().slice(0, -12);
  let position = 0;
  const make = (
    action: string,
    kind: AuditEvent["kind"],
    details: Record<string, unknown>,
    schemaVersion?: 2,
  ): AuditEvent => {
    const index = position++;
    return {
      id: `aud_${idPrefix}${String(999_999_999_999 - index)}`,
      installationId: controller.installation.id,
      namespaceId: namespace.id,
      occurredAt: new Date(end - Math.floor(index / 4)).toISOString(),
      actorId: principal.id,
      resource: { kind: "agent", id: agent.id, namespaceId: namespace.id },
      action,
      kind,
      outcome: "success",
      details,
      ...(schemaVersion ? { schemaVersion, source: "openclaw" as const } : {}),
    };
  };
  const common = {
    agentRevisionId: revision.id,
    sessionId: "mixed-session",
    turnId: "mixed-turn",
    toolCallId: "mixed-call",
    toolName: "read",
    attemptId: "mixed-attempt",
    observedBy: "managed_mcp",
  };
  const runtime = { ...common, runtimeSource: "openclaw" };
  const authorize = (attemptId: string) =>
    make("agent.tool_attempt.authorized", "runtime_activity", { ...runtime, attemptId }, 2);
  const managed = authorize("latest-attempt");
  const completed = make("openclaw.runtime.tool_attempt.completed", "runtime_activity", {
    ...runtime,
    outcome: "succeeded",
  });
  const intervening = authorize("another-attempt");
  const started = make("openclaw.runtime.tool_attempt.started", "runtime_activity", runtime);
  const admitted = make("openclaw.runtime.tool_attempt.admitted", "runtime_activity", runtime);
  const trailing = authorize("earlier-attempt");
  const rows = [managed, completed, intervening, started, admitted, trailing];
  for (const row of rows) {
    await state.auditSink.append(row);
  }
  const v2 = make("agent.tool_attempt.authorized", "runtime_activity", common, 2);
  const item = auditContentCipher(secret).protect(
    {
      installationId: controller.installation.id,
      namespaceId: namespace.id,
      agentId: agent.id,
      eventId: v2.id,
    },
    "tool_arguments",
    '{"path":"README.md"}',
    { version, enabled: true, contentRetentionDays: 1, maxItemBytes: 1024, capacityBytes: 4096 },
  );
  assert.ok(item.payload);
  state.observeProtectedAudit({ ...v2, content: [item.descriptor] }, [item.payload]);
  const mutation = make("agent.tool_attempt.authorized", "mutation", common, 2);
  state.observeProtectedAudit(mutation, []);
  const policy = make(
    "agent.policy.decided",
    "runtime_activity",
    { ...common, policy: "managed_mcp_policy", decision: "require_approval" },
    2,
  );
  state.observeProtectedAudit(policy, []);
  const approval = make(
    "agent.approval.resolved",
    "runtime_activity",
    {
      ...common,
      approvalId: "approval-1",
      reviewerType: "human",
      reviewerId: principal.id,
      decision: "allow-once",
    },
    2,
  );
  state.observeProtectedAudit(approval, []);
  const ids = [...rows, v2, mutation, policy, approval].map((row) => row.id);
  await waitUntil(
    "mixed legacy and v2 observations to arrive",
    async () =>
      (
        await pool.query(
          "SELECT count(*)::int AS count FROM occ.audit_events WHERE id=ANY($1::text[])",
          [ids],
        )
      ).rows[0].count === ids.length,
  );
  const windowEnd = encodeURIComponent(new Date(end).toISOString());
  async function pages(version: 5 | 6, limit: number, expected: string[]) {
    const projection = version === 6 ? "&projectionVersion=6" : "";
    const events: AgentAuditPage["events"][number][] = [];
    let query = `limit=${limit}&end=${windowEnd}`;
    for (let offset = 0; offset < expected.length; offset += limit) {
      const response = await inject("GET", `${base}?${query}${projection}`);
      assert.equal(response.statusCode, 200, response.body);
      const body: unknown = response.json();
      assert.ok(Check(AgentAuditResponse, body));
      const page = body.data;
      assert.equal(page.projectionVersion, version);
      assert.deepEqual(
        page.events.map((event) => event.id),
        expected.slice(offset, offset + limit),
      );
      events.push(...page.events);
      if (offset + limit >= expected.length) {
        assert.equal(page.nextCursor, null, "only visible rows count toward lookahead");
        break;
      }
      assert.ok(page.nextCursor);
      query = `cursor=${encodeURIComponent(page.nextCursor)}`;
      if (offset === 0) {
        const other = version === 6 ? "" : "&projectionVersion=6";
        assert.equal((await inject("GET", `${base}?${query}${other}`)).statusCode, 400);
      }
    }
    return events;
  }
  const visible = [completed, started, admitted];
  const visibleIds = visible.map((row) => row.id);
  const old = await pages(5, 1, visibleIds);
  assert.deepEqual(
    old.map((row) => row.event === "runtime_activity" && row.action),
    visible.map((row) => row.action),
  );
  await pages(5, 3, visibleIds);
  const events = await pages(6, 2, ids);
  for (const row of [managed, intervening, trailing]) {
    const entry = events.find((e) => e.id === row.id);
    assert.ok(entry?.event === "runtime_activity");
    assert.equal(entry.action, "agent.tool_attempt.authorized");
    assert.equal(entry.details.observedBy, "managed_mcp");
  }
  const modern = events.find((e) => e.id === v2.id);
  assert.ok(modern?.event === "agent_activity");
  assert.deepEqual(modern.content, [item.descriptor]);
  assert.equal(events.find((e) => e.id === mutation.id)?.event, "agent_activity");
  const policyRow = events.find((e) => e.id === policy.id);
  assert.ok(policyRow?.event === "agent_activity");
  assert.equal(policyRow.details.policy, "managed_mcp_policy");
  assert.equal(policyRow.details.decision, "require_approval");
  const approvalRow = events.find((e) => e.id === approval.id);
  assert.ok(approvalRow?.event === "agent_activity");
  assert.equal(approvalRow.details.approvalId, "approval-1");
  assert.equal(approvalRow.details.reviewerId, principal.id);
  assert.equal(approvalRow.details.reviewerType, "human");
  assert.equal(approvalRow.details.decision, "allow-once");
}
