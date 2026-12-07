import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import type { AgentRevision } from "@openclaw-enterprise/contracts";
import type { PostgresPlatformState } from "../../packages/occ/src/index.ts";
import type pg from "pg";

import { KubernetesComputeDriver } from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import {
  createRuntimeAuditReplaySigner,
  runtimeAuditReplayVerifier,
} from "../../packages/audit/src/index.ts";
import { routedOptions } from "../helpers/kubernetes-routed-options.ts";
import { createRuntimeAuditHarness } from "../helpers/runtime-audit-harness.ts";
import { waitUntil } from "../helpers/wait-for.ts";
import { credential, startListener } from "./postgres-agent-audit-gateway-case.ts";

type Owner = ReturnType<typeof credential>;
type Delivery = "none" | "require_ack" | "async";

const envelope = () => ({ eventId: randomUUID(), occurredAt: new Date().toISOString() });

function observations() {
  const sessionId = randomUUID();
  const tool = {
    sessionId,
    turnId: randomUUID(),
    toolCallId: randomUUID(),
    toolName: "read",
    observedBy: "gateway_hook",
  };
  const request = { ...envelope(), ...tool, action: "openclaw.runtime.tool_call.requested" };
  const admission = {
    ...envelope(),
    ...tool,
    action: "openclaw.runtime.tool_attempt.admitted",
    attemptId: randomUUID(),
  };
  const completed = {
    ...admission,
    ...envelope(),
    action: "openclaw.runtime.tool_attempt.completed",
    outcome: "succeeded",
  };
  const link = {
    ...envelope(),
    ...tool,
    action: "openclaw.runtime.tool_content.linked",
    observedBy: "runtime",
    transcriptMessageId: randomUUID(),
    contentKind: "arguments",
  };
  const approval = {
    ...envelope(),
    ...tool,
    action: "openclaw.runtime.approval.requested",
    approvalId: randomUUID(),
    reviewerType: "human",
  };
  const policy = {
    ...envelope(),
    ...tool,
    action: "openclaw.runtime.policy.decided",
    policy: "gateway_tool_audit",
    decision: "allow",
  };
  const model = {
    ...envelope(),
    action: "openclaw.runtime.model_call.started",
    sessionId,
    turnId: tool.turnId,
    modelCallId: randomUUID(),
    provider: "openai",
    model: "gpt-4.1",
  };
  return { sessionId, request, admission, completed, link, approval, policy, model };
}

// Persist the actual Compute admission, without starting a Kubernetes workload.
export async function admitAuditRevision(
  state: PostgresPlatformState,
  original: AgentRevision,
  gatewayAuditMode: Delivery,
  number = original.revision + 1,
) {
  const driver = new KubernetesComputeDriver(
    routedOptions({
      runtime: { transportSecretPrefix: "transport", gatewayStorageClassName: "local-path" },
    }),
    { gatewayAuditMode },
  );
  const draft = {
    ...original,
    id: `rev_${randomUUID()}`,
    revision: number,
    compute: { id: driver.id, implementation: driver.implementation },
  };
  const admission = driver.admitRevision(draft);
  assert.ok(admission);
  return state.transact(({ revisions }) =>
    revisions.createRevision({ ...draft, compute: { ...draft.compute, admission } }),
  );
}

export async function checkGatewayCollection(
  t: TestContext,
  app: Parameters<typeof startListener>[1],
  state: PostgresPlatformState,
  pool: pg.Pool,
  original: AgentRevision,
) {
  const { endpoint, ca, post } = await startListener(t, app);
  const enroll = async (revision: AgentRevision) => {
    const owner = credential(revision);
    await state.registerGatewayRuntimeGrant(owner.grant, {
      endpoint,
      replayVerifier: runtimeAuditReplayVerifier(owner.token),
    });
    return owner;
  };
  let number = original.revision;
  const successor = async (mode: Delivery) =>
    enroll(await admitAuditRevision(state, original, mode, ++number));
  const signed = (owner: Owner, event: unknown) => {
    const fields = {
      endpoint,
      revisionId: owner.grant.agentRevisionId,
      source: owner.grant.runtimeSource,
      body: JSON.stringify(event),
    };
    return { version: 1, ...fields, ...createRuntimeAuditReplaySigner(owner.token)(fields) };
  };
  const replay = (record: unknown, sender: Owner) =>
    post(record, sender.token, "openclaw", "/internal/runtime-audit/replay");
  const { sessionId, request, admission, completed, link, approval, policy, model } =
    observations();
  // The original revision predates saved modes. Its signed backlog survives
  // revocation, even when the only live sender has tool collection disabled.
  assert.doesNotMatch(original.compute.admission ?? "", /tool-delivery:/);
  const legacy = await enroll(original);
  assert.equal(await post(admission, legacy.token), 204);
  const receipt = signed(legacy, admission);
  const backlog = signed(legacy, completed);
  await state.removeGatewayRuntimeGrant(legacy.grant);
  const none = await successor("none");
  // The wire accepts a duplicate strict receipt. Replaying it creates no new admission.
  assert.equal(await replay(receipt, none), 204);
  assert.equal(await replay(backlog, none), 204);
  assert.equal(await replay(backlog, none), 204);
  const authorization = {
    ...admission,
    ...envelope(),
    action: "agent.tool_attempt.authorized",
    observedBy: "managed_mcp",
  };
  const result = {
    ...envelope(),
    action: "agent.tool_call.result_observed",
    sessionId,
    turnId: request.turnId,
    toolCallId: request.toolCallId,
    toolName: "read",
    provenance: "after_tool_call_hook",
    coverage: "partial",
  };
  const strictEvents = [
    request,
    policy,
    approval,
    authorization,
    admission,
    completed,
    result,
    link,
  ];
  for (const event of strictEvents) {
    assert.equal(await post(event, none.token), 403, event.action);
  }

  assert.equal(await post(model, none.token), 204);

  const open = (owner: Owner, directory?: string) =>
    createRuntimeAuditHarness(t, {
      endpoint,
      ca,
      source: owner.grant.runtimeSource,
      revisionId: owner.grant.agentRevisionId,
      token: owner.token,
      ...(directory && { directory }),
    });

  // Retain a faulty producer's queue after revocation. The successor must
  // hold the forbidden signed record and drain the model record behind it.
  const forbidden = signed(none, request);
  await state.removeGatewayRuntimeGrant(none.grant);
  const queued = await open(none);
  queued.sink.emit(request);
  queued.sink.emit({ ...model, ...envelope() });
  await queued.close();
  const strict = await successor("require_ack");
  assert.equal(await replay(forbidden, strict), 403);
  const relay = await open(strict, queued.directory);
  const queue = new DatabaseSync(join(queued.directory, "observations.sqlite"), { readOnly: true });
  try {
    const pending = queue.prepare(
      "SELECT json_extract(body, '$.eventId') AS id, held_status FROM observations",
    );
    await waitUntil("the model observation to drain past the held request", () => {
      const rows = pending.all();
      return rows.length === 1 && rows[0]?.held_status === 403;
    });
    assert.deepEqual(
      pending.all().map((row) => ({ ...row })),
      [{ id: request.eventId, held_status: 403 }],
    );
  } finally {
    queue.close();
  }

  // A valid strict sender cannot change which events the original revision may report.
  for (const event of strictEvents) {
    assert.equal(await replay(signed(none, event), strict), 403, event.action);
    assert.equal(await post(event, strict.token), 204, event.action);
  }

  const asynchronous = await successor("async");
  assert.equal(await post(request, asynchronous.token), 204);
  assert.equal(await post(admission, asynchronous.token), 403);
  assert.equal(await replay(signed(asynchronous, admission), strict), 403);

  // A mismatched strict plugin cannot release a call on an async credential.
  const call = { toolName: "read", toolCallId: randomUUID(), attemptId: randomUUID() };
  const context = { sessionId: randomUUID(), runId: randomUUID() };
  assert.equal(await relay.tools.beforeToolCall(call, context), undefined);
  await relay.close();
  const mismatched = await open(asynchronous);
  const refused = await mismatched.tools.beforeToolCall(call, context);
  assert.equal(refused?.block, true);
  await mismatched.close();
  const attempted = await pool.query<{ action: string }>(
    `SELECT action FROM occ.audit_events WHERE details->>'agentRevisionId' = $1
       AND details->>'toolCallId' = $2`,
    [asynchronous.grant.agentRevisionId, call.toolCallId],
  );
  assert.ok(attempted.rows.some((row) => row.action === request.action));
  assert.ok(!attempted.rows.some((row) => row.action === admission.action));

  // Check committed rows independently of the HTTP replies, including the
  // original owner and exactly one copy of the replayed completion.
  const { rows } = await pool.query<{ revision: string; action: string }>(
    `SELECT details->>'agentRevisionId' AS revision, action FROM occ.audit_events
     WHERE kind = 'runtime_activity' AND resource_id = $1 AND details->>'sessionId' = $2`,
    [original.agentId, sessionId],
  );
  const actions = (owner: Owner) =>
    rows
      .filter((row) => row.revision === owner.grant.agentRevisionId)
      .map((row) => row.action)
      .sort();
  assert.deepEqual(actions(legacy), [admission.action, completed.action]);
  assert.deepEqual(actions(none), [model.action, model.action]);
  assert.deepEqual(actions(strict), strictEvents.map(({ action }) => action).sort());
  assert.deepEqual(actions(asynchronous), [request.action]);
}
