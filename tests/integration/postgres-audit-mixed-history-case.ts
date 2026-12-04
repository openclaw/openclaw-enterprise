import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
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
  const make = (
    action: string,
    kind: AuditEvent["kind"],
    details: Record<string, unknown>,
    schemaVersion?: 2,
  ): AuditEvent => ({
    id: `aud_${randomUUID()}`,
    installationId: controller.installation.id,
    namespaceId: namespace.id,
    occurredAt: new Date().toISOString(),
    actorId: principal.id,
    resource: { kind: "agent", id: agent.id, namespaceId: namespace.id },
    action,
    kind,
    outcome: "success",
    details,
    ...(schemaVersion ? { schemaVersion, source: "openclaw" as const } : {}),
  });
  const common = {
    agentRevisionId: revision.id,
    sessionId: "mixed-session",
    turnId: "mixed-turn",
    toolCallId: "mixed-call",
    toolName: "read",
    attemptId: "mixed-attempt",
    observedBy: "managed_mcp",
  };
  const legacy = make(
    "agent.tool_attempt.authorized",
    "runtime_activity",
    {
      ...common,
      runtimeSource: "openclaw",
    },
    2,
  );
  await state.auditSink.append(legacy);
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
  const ids = [legacy.id, v2.id, mutation.id, policy.id, approval.id];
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
  const old = await inject("GET", `${base}?limit=100`);
  assert.equal(old.statusCode, 200, old.body);
  const oldPage = old.json().data as AgentAuditPage;
  assert.equal(oldPage.projectionVersion, 5);
  assert.deepEqual(
    oldPage.events.filter((e) => ids.includes(e.id)).map((e) => e.id),
    [legacy.id],
  );
  const first = await inject("GET", `${base}?limit=1`);
  assert.ok(first.json().data.nextCursor);
  const continued = await inject(
    "GET",
    `${base}?cursor=${encodeURIComponent(first.json().data.nextCursor)}`,
  );
  assert.equal(continued.statusCode, 200, continued.body);
  assert.equal(continued.json().data.projectionVersion, 5);
  const modernFirst = await inject("GET", `${base}?limit=1&projectionVersion=6`);
  assert.equal(modernFirst.statusCode, 200, modernFirst.body);
  const modernCursor = modernFirst.json().data.nextCursor;
  assert.ok(modernCursor);
  assert.equal(
    (await inject("GET", `${base}?cursor=${encodeURIComponent(modernCursor)}`)).statusCode,
    400,
  );
  const modernContinued = await inject(
    "GET",
    `${base}?projectionVersion=6&cursor=${encodeURIComponent(modernCursor)}`,
  );
  assert.equal(modernContinued.statusCode, 200, modernContinued.body);
  assert.equal(modernContinued.json().data.projectionVersion, 6);
  const mixed = await inject("GET", `${base}?limit=100&projectionVersion=6`);
  assert.equal(mixed.statusCode, 200, mixed.body);
  const events = (mixed.json().data as AgentAuditPage).events.filter((e) => ids.includes(e.id));
  assert.equal(events.length, ids.length);
  assert.equal(new Set(events.map((e) => e.id)).size, ids.length);
  assert.equal(events.find((e) => e.id === legacy.id)?.event, "runtime_activity");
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
