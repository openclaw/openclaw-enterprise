import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { resolveApprovedHarness } from "../../apps/controller/src/composition/production-harness.ts";
import { kubernetesChatParameterPolicy } from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { requiresPostgres } from "../helpers/postgres-database.mjs";
import { grantAgentSecretOperate } from "../helpers/postgres-harness-auth.ts";
import { waitFor } from "../helpers/wait-for.ts";

// Real Fastify, PostgreSQL PlatformState, Native IAM, and durable request audit. The in-memory
// test Compute stub attaches a Driver-declared parameterPolicy (via kubernetesChatParameterPolicy)
// and directs upstream traffic to an owned loopback listener to verify durable audit behavior
// without simulating a real OpenClaw/Codex runtime.
async function setupPostgresChatParametersFixture(
  t: TestContext,
  label: string,
  requestAudit: boolean,
) {
  const arrivals: Array<{ url: string; body: Record<string, unknown> }> = [];
  const upstream = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      arrivals.push({
        url: req.url ?? "",
        body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>,
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "chatcmpl_pg_fixture",
          choices: [{ message: { role: "assistant", content: "OCE_OK" } }],
        }),
      );
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve()));
  const upstreamPort = (upstream.address() as AddressInfo).port;
  t.after(
    () =>
      new Promise<void>((resolve) => {
        upstream.closeAllConnections();
        upstream.close(() => resolve());
      }),
  );

  const fixture = await createPostgresAgentApp(t, {
    label,
    authSecret: "postgres-agent-chat-parameters-secret-32-chars",
    requestAudit,
  });
  fixture.computeDriver.getChatCompletionsEndpoint = (revision) => {
    const parameterPolicy = kubernetesChatParameterPolicy(revision);
    return {
      status: "available",
      url: `http://127.0.0.1:${upstreamPort}/revisions/${revision.id}/v1/chat/completions`,
      model: "openclaw:main",
      ...(parameterPolicy === undefined ? {} : { parameterPolicy }),
    };
  };

  const createdNs = await fixture.inject("POST", "/namespaces", {
    name: `${label}-${randomUUID().slice(0, 8)}`,
  });
  assert.equal(createdNs.statusCode, 201, createdNs.body);
  const namespaceId = createdNs.json().data.id as string;
  await fixture.controller.handleNamespaceLifecycle(fixture.principal.id, namespaceId, "ready");

  const secretRes = await fixture.inject("POST", `/namespaces/${namespaceId}/secrets`, {
    name: `${label}-key-${randomUUID().slice(0, 8)}`,
    value: `test-key-${randomUUID()}`,
  });
  assert.equal(secretRes.statusCode, 201, secretRes.body);
  const secretRef = secretRes.json().data.ref as {
    readonly kind: "secret";
    readonly namespaceId: string;
    readonly id: string;
  };

  const deployWithMode = async (
    name: string,
    harnessId: "codex" | "openclaw",
    executionMode: "dedicated" | "embedded",
  ) => {
    const cfgRes = await fixture.inject("POST", `/namespaces/${namespaceId}/configurations`, {
      kind: "agent",
      values: createHarnessConfiguration(harnessId, "gpt-5.1"),
    });
    assert.equal(cfgRes.statusCode, 201, cfgRes.body);
    const agRes = await fixture.inject("POST", `/namespaces/${namespaceId}/agents`, {
      name: `${name}-${randomUUID().slice(0, 6)}`,
      executionMode,
      configurationId: cfgRes.json().data.id,
      harnessAuth: { method: "api_key", source: secretRef },
    });
    assert.equal(agRes.statusCode, 201, agRes.body);
    const agent = agRes.json().data;
    await grantAgentSecretOperate(fixture.pool, agent, secretRef.id);
    const revision = await fixture.controller.deployAgent(
      fixture.principal.id,
      { namespaceId, agentId: agent.id },
      resolveApprovedHarness,
    );
    const activated = await fixture.state.transact((unit) =>
      unit.agents.compareAndSetActiveRevision(namespaceId, agent.id, undefined, revision.id),
    );
    assert.ok(activated, `${name} revision must activate`);
    return { agent, revision };
  };

  const codex = await deployWithMode("codex", "codex", "dedicated");
  const embedded = await deployWithMode("embedded", "openclaw", "embedded");

  return { fixture, namespaceId, codex, embedded, arrivals };
}

test(
  "Driver-declared unsupported chat parameters preserve durable request audit without admitting a turn",
  requiresPostgres,
  async (t) => {
    const { fixture, codex, embedded, arrivals } = await setupPostgresChatParametersFixture(
      t,
      "chat-params-audit",
      true,
    );
    const baseBody = { messages: [{ role: "user", content: "Reply OCE_OK" }] };

    const refused = await fixture.inject("POST", `/agents/${codex.agent.id}/chat`, {
      ...baseBody,
      max_tokens: 64,
      temperature: 0.2,
    });
    assert.equal(refused.statusCode, 400, refused.body);
    const refusedJson = refused.json();
    assert.equal(refusedJson.error.code, "INVALID_REQUEST");
    assert.deepEqual(refusedJson.error.details, [
      {
        path: "/max_tokens",
        code: "INVALID_VALUE",
        message: 'Parameter "max_tokens" is not supported by this Agent\'s chat endpoint.',
      },
      {
        path: "/temperature",
        code: "INVALID_VALUE",
        message: 'Parameter "temperature" is not supported by this Agent\'s chat endpoint.',
      },
    ]);
    assert.equal(arrivals.length, 0);

    const refusedRequestId = refused.headers["x-request-id"] as string;
    assert.ok(refusedRequestId);
    const auditRows = await waitFor(
      "durable request audit rows for 400 refusal",
      async () => {
        const result = await fixture.pool.query<{ action: string; outcome: string }>(
          `SELECT action, outcome FROM occ.audit_events
           WHERE details->'__occAuditMetadata'->>'requestId' = $1
           ORDER BY occurred_at, id`,
          [refusedRequestId],
        );
        return result.rows.some((row) => row.action === "openclaw.api.request.result")
          ? result.rows
          : undefined;
      },
      { timeoutMs: 5_000, intervalMs: 50 },
    );
    assert.ok(
      auditRows.some(
        (row) => row.action === "openclaw.api.request.admitted" && row.outcome === "success",
      ),
    );
    assert.ok(
      auditRows.some(
        (row) => row.action === "openclaw.api.request.result" && row.outcome === "failure",
      ),
    );
    assert.ok(!auditRows.some((row) => row.action.startsWith("openclaw.agents.chat.")));

    const codexOk = await fixture.inject("POST", `/agents/${codex.agent.id}/chat`, {
      ...baseBody,
      max_tokens: null,
      stop: [],
    });
    assert.equal(codexOk.statusCode, 200, codexOk.body);
    assert.equal(arrivals.length, 1);
    const codexOkRequestId = codexOk.headers["x-request-id"] as string;
    assert.ok(codexOkRequestId && codexOkRequestId.length > 0);
    const codexOkAuditRows = await waitFor(
      "durable chat audit rows for accepted Dedicated Codex turn",
      async () => {
        const result = await fixture.pool.query<{ action: string; outcome: string }>(
          `SELECT action, outcome FROM occ.audit_events
           WHERE details->'__occAuditMetadata'->>'requestId' = $1
           ORDER BY occurred_at, id`,
          [codexOkRequestId],
        );
        return result.rows.some((row) => row.action === "openclaw.agents.chat.completed")
          ? result.rows
          : undefined;
      },
      { timeoutMs: 5_000, intervalMs: 50 },
    );
    assert.ok(
      codexOkAuditRows.some(
        (row) => row.action === "openclaw.agents.chat.admitted" && row.outcome === "success",
      ),
    );
    assert.ok(
      codexOkAuditRows.some(
        (row) => row.action === "openclaw.agents.chat.completed" && row.outcome === "success",
      ),
    );

    const embeddedOk = await fixture.inject("POST", `/agents/${embedded.agent.id}/chat`, {
      ...baseBody,
      max_tokens: 64,
      temperature: 0.2,
    });
    assert.equal(embeddedOk.statusCode, 200, embeddedOk.body);
    assert.equal(arrivals.length, 2);
    assert.equal(arrivals[1]?.body.max_tokens, 64);
    assert.equal(arrivals[1]?.body.temperature, 0.2);
    const embeddedOkRequestId = embeddedOk.headers["x-request-id"] as string;
    assert.ok(embeddedOkRequestId && embeddedOkRequestId.length > 0);
    const embeddedOkAuditRows = await waitFor(
      "durable chat audit rows for accepted Embedded OpenClaw turn",
      async () => {
        const result = await fixture.pool.query<{ action: string; outcome: string }>(
          `SELECT action, outcome FROM occ.audit_events
           WHERE details->'__occAuditMetadata'->>'requestId' = $1
           ORDER BY occurred_at, id`,
          [embeddedOkRequestId],
        );
        return result.rows.some((row) => row.action === "openclaw.agents.chat.completed")
          ? result.rows
          : undefined;
      },
      { timeoutMs: 5_000, intervalMs: 50 },
    );
    assert.ok(
      embeddedOkAuditRows.some(
        (row) => row.action === "openclaw.agents.chat.admitted" && row.outcome === "success",
      ),
    );
    assert.ok(
      embeddedOkAuditRows.some(
        (row) => row.action === "openclaw.agents.chat.completed" && row.outcome === "success",
      ),
    );
  },
);

test(
  "Driver-declared chat parameter validation preserves audit-off and concealed-Agent behavior",
  requiresPostgres,
  async (t) => {
    const { fixture, codex, arrivals } = await setupPostgresChatParametersFixture(
      t,
      "chat-params-audit-off",
      false,
    );
    const baseBody = { messages: [{ role: "user", content: "Reply OCE_OK" }] };

    const refused = await fixture.inject("POST", `/agents/${codex.agent.id}/chat`, {
      ...baseBody,
      max_tokens: 64,
    });
    assert.equal(refused.statusCode, 400, refused.body);
    assert.equal(arrivals.length, 0);
    const refusedRequestId = refused.headers["x-request-id"] as string;
    assert.ok(refusedRequestId && refusedRequestId.length > 0);
    const rows = await fixture.pool.query(
      `SELECT action FROM occ.audit_events WHERE details->'__occAuditMetadata'->>'requestId' = $1`,
      [refusedRequestId],
    );
    assert.equal(rows.rows.length, 0);

    // A service key scoped to a different Namespace receives 404 (not 400) for a hidden Codex Agent.
    const otherNs = await fixture.inject("POST", "/namespaces", {
      name: `other-ns-${randomUUID().slice(0, 8)}`,
    });
    assert.equal(otherNs.statusCode, 201, otherNs.body);
    const otherNsId = otherNs.json().data.id as string;
    const sp = await fixture.inject("POST", `/namespaces/${otherNsId}/iam/service-principals`, {});
    assert.equal(sp.statusCode, 201, sp.body);
    const keyRes = await fixture.inject("POST", "/api/auth/service-keys", {
      servicePrincipalId: sp.json().data.id,
      namespaceId: otherNsId,
      name: `concealed-${randomUUID().slice(0, 8)}`,
    });
    assert.equal(keyRes.statusCode, 201, keyRes.body);
    const concealed = await fixture.app.inject({
      method: "POST",
      url: `/agents/${codex.agent.id}/chat`,
      headers: {
        host: "127.0.0.1",
        "content-type": "application/json",
        "x-api-key": keyRes.json().data.key as string,
      },
      payload: JSON.stringify({ ...baseBody, max_tokens: 64 }),
    });
    assert.equal(concealed.statusCode, 404, concealed.body);
    assert.equal(arrivals.length, 0);

    // Control request without unsupported parameters succeeds cleanly.
    const ok = await fixture.inject("POST", `/agents/${codex.agent.id}/chat`, baseBody);
    assert.equal(ok.statusCode, 200, ok.body);
    assert.equal(arrivals.length, 1);
  },
);
