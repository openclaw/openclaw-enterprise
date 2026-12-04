import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { TestContext } from "node:test";
import pg from "pg";
import type { AgentAuditPage, ComputeDriver } from "../../packages/contracts/src/index.ts";
import type { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { waitUntil } from "../helpers/wait-for.ts";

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
  const gateway = createServer((request, response) => {
    calls++;
    request.resume();
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(
      'data: {"id":"completion-http","choices":[{"index":0,"delta":{"content":"observed reply"}}]}\n\ndata: [DONE]\n\n',
    );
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
  const lock = new pg.Client({ connectionString: migrationUrl });
  await lock.connect();
  let requestId: string;
  try {
    await lock.query("BEGIN");
    await lock.query("LOCK TABLE occ.audit_events IN SHARE MODE");
    const result = await inject("POST", `/agents/${agent.id}/chat`, {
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
  for (const [action, kind] of [
    ["openclaw.agents.chat.admitted", "http_message_list"],
    ["openclaw.agents.chat.completed", "message_output"],
  ] as const) {
    const row = rows.find((entry) => entry.event === "http_chat" && entry.action === action);
    assert.ok(row?.event === "http_chat");
    assert.equal(row.provenance, "occ_http_relay");
    const descriptor = row.content?.find((item) => item.kind === kind);
    assert.ok(descriptor && "ref" in descriptor && descriptor.ref);
    const disclosed = await inject("GET", `${base}/${row.id}/content/${descriptor.ref}`);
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
  assert.ok(!v6.body.includes("protected-name.txt") && !v6.body.includes("observed request"));
  assert.equal(calls, 1);
}
