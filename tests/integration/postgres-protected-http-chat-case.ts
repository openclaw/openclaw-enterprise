import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { TestContext } from "node:test";
import pg from "pg";
import { OpenClawController, PostgresPlatformState } from "../../packages/occ/src/index.ts";
import { NativeIAMDriver } from "../../packages/iam/src/index.ts";
import { postgresAgentAuditState } from "../../apps/controller/src/composition/control-plane-audit.ts";
import type { AgentAuditPage, ComputeDriver } from "../../packages/contracts/src/index.ts";
import type { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { waitUntil } from "../helpers/wait-for.ts";
import { createAuditReader, grantAgentPermission } from "./postgres-agent-audit-disclosure-case.ts";

type Fixture = Awaited<ReturnType<typeof createPostgresAgentApp>>;

export async function checkProtectedHttpChat(
  t: TestContext,
  fixture: Fixture,
  target: Awaited<ReturnType<Fixture["deployAgent"]>>,
  migrationUrl: string,
) {
  const { agent, namespace, revision } = target;
  const { state, inject, pool, computeDriver } = fixture;
  const active = await state.transact((unit) =>
    unit.agents.compareAndSetActiveRevision(namespace.id, agent.id, undefined, revision.id),
  );
  assert.ok(active, "the admitted revision must be active for the real chat route");
  let calls = 0;
  let slow = false;
  let interrupt = false;
  const gateway = createServer((request, response) => {
    calls++;
    request.resume();
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(
      'data: {"id":"completion-http","choices":[{"index":0,"delta":{"content":"observed reply"}}]}\n\n',
    );
    if (interrupt) {
      setTimeout(() => response.destroy(), 30);
    } else if (slow) {
      setTimeout(() => response.end("data: [DONE]\n\n"), 3500);
    } else {
      response.end("data: [DONE]\n\n");
    }
  });
  await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
  t.after(
    () =>
      new Promise<void>((resolve, reject) =>
        gateway.close((error) => (error ? reject(error) : resolve())),
      ),
  );
  fixture.controller.selectDriver("compute", computeDriver.id);
  const compute = computeDriver as ComputeDriver;
  const previous = compute.getChatCompletionsEndpoint;
  compute.getChatCompletionsEndpoint = () => ({
    status: "available",
    model: "openclaw",
    url: `http://127.0.0.1:${(gateway.address() as AddressInfo).port}/v1/chat/completions`,
  });
  t.after(() => {
    if (previous) {
      compute.getChatCompletionsEndpoint = previous;
    } else {
      delete compute.getChatCompletionsEndpoint;
    }
  });
  const policy = await inject("PUT", "/installation/audit-capture-policy", {
    enabled: true,
    allowNamespaceOverride: false,
    allowAuditDeletion: false,
    contentRetentionDays: 1,
    maxItemBytes: 4096,
    capacityBytes: 32768,
  });
  assert.equal(policy.statusCode, 200, policy.body);
  const auditPool = new pg.Pool({ connectionString: process.env.OCC_TEST_DATABASE_URL, max: 1 });
  const restartedState = new PostgresPlatformState(pool, { auditPool });
  const restarted = new OpenClawController(fixture.controller.installation, {
    state: restartedState,
    agentAuditState: postgresAgentAuditState(restartedState),
  });
  const iam = new NativeIAMDriver(restartedState, { id: "restarted-audit-iam" });
  for (const driver of [
    iam,
    computeDriver,
    fixture.controller.selectedDriver("configuration"),
    fixture.controller.selectedDriver("secret"),
  ]) {
    restarted.registerDriver(driver);
    restarted.selectDriver(driver.capability, driver.id);
  }
  const restartedApp = fixture.createApp(restarted);
  t.after(async () => {
    await restartedApp.close();
    restartedState.captureObserver.close();
    await restartedState.auditDelivery.close();
    await auditPool.end();
  });
  const post = (body: unknown) => inject("POST", `/agents/${agent.id}/chat`, body, restartedApp);
  const lock = new pg.Client({ connectionString: migrationUrl });
  await lock.connect();
  let requestId: string;
  try {
    await lock.query("BEGIN");
    await lock.query("LOCK TABLE occ.audit_events IN SHARE MODE");
    const result = await post({
      stream: true,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "observed request" },
            {
              type: "input_file",
              filename: "protected-name.txt",
              bytes: "INLINE-BYTES-MUST-NOT-PERSIST",
              url: "https://example.test/private?signature=secret",
            },
          ],
        },
      ],
    });
    assert.equal(result.statusCode, 200, result.body);
    assert.ok(result.body.includes("observed reply"));
    requestId = String(result.headers["x-request-id"]);
    assert.match(requestId, /^req_/u);
    assert.equal(calls, 1, "audit retry must never repeat the user effect");
    await waitUntil(
      "the audit writer reaches the locked ledger",
      async () =>
        (
          await pool.query(
            "SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query ILIKE '%INSERT INTO occ.audit_events%') AS waiting",
          )
        ).rows[0].waiting,
    );
    await lock.query("COMMIT");
  } finally {
    await lock.query("ROLLBACK").catch(() => {});
    await lock.end();
  }
  await waitUntil(
    "both protected relay observations arrive",
    async () =>
      (
        await pool.query(
          "SELECT 1 FROM occ.audit_events WHERE action=ANY($1::text[]) AND details->'__occAuditMetadata'->>'requestId'=$2",
          [["openclaw.agents.chat.admitted", "openclaw.agents.chat.completed"], requestId],
        )
      ).rowCount === 2,
  );
  const base = `/namespaces/${namespace.id}/agents/${agent.id}/audit-events`;
  const v5 = await inject("GET", `${base}?limit=100`);
  assert.equal(v5.statusCode, 200, v5.body);
  const old = (v5.json().data as AgentAuditPage).events.filter(
    (entry) => entry.requestId === requestId && entry.event === "http_chat",
  );
  assert.equal(old.length, 2);
  assert.ok(old.every((entry) => !("content" in entry) && !("provenance" in entry)));
  const v6 = await inject("GET", `${base}?limit=100&projectionVersion=6`);
  assert.equal(v6.statusCode, 200, v6.body);
  const rows = (v6.json().data as AgentAuditPage).events.filter(
    (entry) => entry.requestId === requestId && entry.event === "http_chat",
  );
  assert.equal(rows.length, 2, "one same-event observation per HTTP boundary");
  assert.equal(
    (v6.json().data as AgentAuditPage).events.some(
      (entry) =>
        entry.requestId === requestId &&
        entry.event === "agent_activity" &&
        entry.action === "agent.turn.started",
    ),
    false,
  );
  // A second human with only Agent read can follow this chat but cannot open its bodies.
  const iamPath = `/namespaces/${namespace.id}/iam`;
  const reader = await createAuditReader(fixture);
  await grantAgentPermission(fixture, iamPath, agent.id, "read", reader.id);
  const timeline = await reader.get(`${base}?limit=100&projectionVersion=6`);
  assert.equal(timeline.statusCode, 200, timeline.body);
  assert.deepEqual(
    (timeline.json().data as AgentAuditPage).events.filter(
      (entry) => entry.requestId === requestId && entry.event === "http_chat",
    ),
    rows,
  );
  for (const page of [v5, v6, timeline]) {
    assert.doesNotMatch(page.body, /protected-name\.txt|observed request|observed reply/u);
  }
  const captures = [];
  for (const [action, kind] of [
    ["openclaw.agents.chat.admitted", "http_message_list"],
    ["openclaw.agents.chat.completed", "message_output"],
  ] as const) {
    const row = rows.find((entry) => entry.event === "http_chat" && entry.action === action);
    assert.ok(row?.event === "http_chat");
    assert.equal(row.provenance, "occ_http_relay");
    const descriptor = row.content?.find((item) => item.kind === kind);
    assert.ok(descriptor && "ref" in descriptor && descriptor.ref);
    assert.equal(row.actorId, fixture.principal.id);
    const path = `${base}/${row.id}/content/${descriptor.ref}`;
    // Even the sender needs a separate grant to open captured messages.
    for (const denied of [await inject("GET", path), await reader.get(path)]) {
      assert.equal(denied.statusCode, 403);
      assert.equal(denied.json().data, undefined);
    }
    captures.push({ path, kind });
  }
  const { grant } = await grantAgentPermission(
    fixture,
    iamPath,
    agent.id,
    "read_audit_content",
    reader.id,
  );
  for (const { path, kind } of captures) {
    const disclosed = await reader.get(path);
    assert.equal(disclosed.statusCode, 200, disclosed.body);
    const plain = disclosed.json().data.content as string;
    if (kind === "http_message_list") {
      assert.ok(plain.includes("observed request"));
      assert.ok(plain.includes("protected-name.txt"));
      assert.ok(!plain.includes("INLINE-BYTES-MUST-NOT-PERSIST"));
      assert.ok(!plain.includes("example.test"));
    } else {
      assert.equal(plain, "observed reply");
    }
  }
  const revoked = await inject("DELETE", `${iamPath}/access-bindings/${grant.json().data.id}`);
  assert.equal(revoked.statusCode, 204, revoked.body);
  assert.equal((await reader.get(base)).statusCode, 200);
  for (const { path } of captures) {
    assert.equal((await reader.get(path)).statusCode, 403);
  }
  assert.equal(calls, 1);
  // A sparse controller stays warm without any preceding policy or chat request.
  await new Promise<void>((resolve) => setTimeout(resolve, 10_100));
  slow = true;
  const longResult = await post({
    stream: true,
    messages: [{ role: "user", content: "idle request" }],
  });
  assert.equal(longResult.statusCode, 200, longResult.body);
  const longId = String(longResult.headers["x-request-id"]);
  await waitUntil(
    "the long relay output arrives after the policy TTL",
    async () =>
      (
        await pool.query(
          "SELECT 1 FROM occ.audit_content_descriptors d JOIN occ.audit_events e ON e.id=d.event_id WHERE e.action='openclaw.agents.chat.completed' AND e.details->'__occAuditMetadata'->>'requestId'=$1 AND d.kind='message_output' AND d.original_status='captured'",
          [longId],
        )
      ).rowCount === 1,
  );
  assert.equal(calls, 2);
  slow = false;
  const off = await inject("PUT", "/installation/audit-capture-policy", {
    enabled: false,
    allowNamespaceOverride: false,
    allowAuditDeletion: false,
  });
  assert.equal(off.statusCode, 200, off.body);
  state.captureObserver.stop();
  const previousLosses = state.auditDelivery.health().lostContentItems;
  const onAnotherController = await inject(
    "PUT",
    "/installation/audit-capture-policy",
    policy.json().data.policy,
    restartedApp,
  );
  assert.equal(onAnotherController.statusCode, 200, onAnotherController.body);
  const stale = await inject("POST", `/agents/${agent.id}/chat`, {
    stream: true,
    messages: [{ role: "user", content: "changed elsewhere" }],
  });
  assert.equal(stale.statusCode, 200, stale.body);
  const staleId = String(stale.headers["x-request-id"]);
  await waitUntil(
    "a stale disabled policy is corrected by the independent writer",
    async () =>
      (
        await pool.query(
          "SELECT 1 FROM occ.audit_content_descriptors d JOIN occ.audit_events e ON e.id=d.event_id WHERE e.details->'__occAuditMetadata'->>'requestId'=$1 AND d.original_status='unavailable' AND d.kind IN ('http_message_list','message_output')",
          [staleId],
        )
      ).rowCount === 2,
  );
  await waitUntil(
    "both stale descriptors are counted as lost content",
    async () => state.auditDelivery.health().lostContentItems === previousLosses + 2,
  );
  interrupt = true;
  const before = new Date().toISOString();
  try {
    await post({ stream: true, messages: [{ role: "user", content: "interrupt after delta" }] });
  } catch {
    /* The native relay was interrupted after forwarding a delta. */
  }
  await waitUntil(
    "the interrupted relay records unavailable output",
    async () =>
      (
        await pool.query(
          "SELECT 1 FROM occ.audit_content_descriptors d JOIN occ.audit_events e ON e.id=d.event_id WHERE e.resource_id=$1 AND e.action='openclaw.agents.chat.interrupted' AND e.occurred_at >= $2::timestamptz AND d.kind='message_output' AND d.original_status='unavailable'",
          [agent.id, before],
        )
      ).rowCount === 1,
  );
  assert.equal(calls, 4);
}
