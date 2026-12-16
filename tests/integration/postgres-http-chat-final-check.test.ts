import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { createOccMetrics } from "../../apps/controller/src/metrics/index.ts";
import { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { requiresPostgres } from "../helpers/postgres-database.mjs";
import { waitFor } from "../helpers/wait-for.ts";
import { captureLogs } from "./common-logging-output.ts";

interface RawChatResponse {
  status: number;
  body: Buffer;
  reset: boolean;
}

function sendChatOverSocket(
  port: number,
  path: string,
  apiKey: string,
  body: Record<string, unknown>,
): Promise<RawChatResponse> {
  return new Promise((resolve) => {
    const payload = JSON.stringify(body);
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method: "POST",
        path,
        headers: {
          "x-api-key": apiKey,
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(payload)),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let settled = false;
        const done = (reset: boolean) => {
          if (settled) {
            return;
          }
          settled = true;
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks),
            reset,
          });
        };
        res.on("data", (chunk: Buffer) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        res.on("end", () => done(false));
        res.on("aborted", () => done(true));
        res.on("close", () => {
          if (!res.complete) {
            done(true);
          }
        });
        res.on("error", () => done(true));
      },
    );
    req.on("error", () => resolve({ status: 0, body: Buffer.alloc(0), reset: true }));
    req.end(payload);
  });
}

async function createPostgresChatFixture(
  t: TestContext,
  label: string,
  handlerRef: { current: (req: IncomingMessage, res: ServerResponse) => void },
  poolOptions?: { max?: number },
) {
  const upstream = createServer((req, res) => handlerRef.current(req, res));
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve()));
  const upstreamPort = (upstream.address() as AddressInfo).port;
  t.after(
    () =>
      new Promise<void>((resolve) => {
        upstream.closeAllConnections();
        upstream.close(() => resolve());
      }),
  );

  const metrics = createOccMetrics("api");
  const { logger, lines } = captureLogs("occ-api", "info");
  const agentApp = await createPostgresAgentApp(t, {
    label,
    authSecret: "http-chat-final-check-postgres-auth-secret-32-chars",
    appOptions: { metrics, logger },
    ...(poolOptions === undefined ? {} : { poolOptions }),
  });
  // Keep real PostgreSQL admission, IAM, and revision ownership; only the private
  // chat completion endpoint points at the local loopback Gateway fixture.
  agentApp.computeDriver.getChatCompletionsEndpoint = () => ({
    status: "available",
    url: `http://127.0.0.1:${upstreamPort}/v1/chat/completions`,
    model: "openclaw:pg-test",
  });

  const { namespace, agent, revision } = await agentApp.deployAgent(label);
  const activated = await agentApp.state.transact((unit) =>
    unit.agents.compareAndSetActiveRevision(namespace.id, agent.id, undefined, revision.id),
  );
  assert.ok(activated, "deployed revision must activate");

  await agentApp.app.listen({ host: "127.0.0.1", port: 0 });
  const appPort = (agentApp.app.addresses()[0] as AddressInfo).port;

  // Provision a Namespace-scoped ServicePrincipal, Role, AccessBinding, and real API key.
  const sp = await agentApp.inject(
    "POST",
    `/namespaces/${namespace.id}/iam/service-principals`,
    {},
  );
  assert.equal(sp.statusCode, 201, sp.body);
  const servicePrincipalId = sp.json().data.id as string;

  const role = await agentApp.inject("POST", `/namespaces/${namespace.id}/iam/roles`, {
    name: `${label}-chat-${randomUUID()}`,
    permissions: [{ action: "interact", resourceKind: "agent" }],
  });
  assert.equal(role.statusCode, 201, role.body);
  const roleId = role.json().data.id as string;

  const binding = await agentApp.inject("POST", `/namespaces/${namespace.id}/iam/access-bindings`, {
    subjectKind: "identity",
    subjectId: servicePrincipalId,
    roleId,
    resourceKind: "agent",
    resourceId: agent.id,
  });
  assert.equal(binding.statusCode, 201, binding.body);
  const bindingId = binding.json().data.id as string;

  const issuedKey = await agentApp.inject("POST", "/api/auth/service-keys", {
    servicePrincipalId,
    namespaceId: namespace.id,
    name: `${label}-${randomUUID().slice(0, 8)}`,
  });
  assert.equal(issuedKey.statusCode, 201, issuedKey.body);
  const apiKey = issuedKey.json().data.key as string;

  return {
    agentApp,
    namespace,
    agent,
    revision,
    servicePrincipalId,
    roleId,
    bindingId,
    apiKey,
    appPort,
    metrics,
    lines,
    path: `/agents/${agent.id}/chat`,
  };
}

test(
  "PostgreSQL HTTP chat final check enforces real AccessBinding revocation on non-streamed and streamed replies",
  requiresPostgres,
  async (t) => {
    let releaseUpstream: (() => void) | undefined;
    let arrivedResolve: (() => void) | undefined;
    const handlerRef: { current: (req: IncomingMessage, res: ServerResponse) => void } = {
      current: (req, res) => {
        req.resume();
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" } }] }));
      },
    };
    const fixture = await createPostgresChatFixture(t, "pg-chat-revoke", handlerRef);
    async function assertServiceAudit(outcome: "completed" | "interrupted", streaming: boolean) {
      const row = await waitFor(`service chat ${outcome} audit`, async () => {
        const rows = await fixture.agentApp.pool.query<{
          actor_id: string;
          permission: string;
          details: Record<string, unknown>;
        }>(
          `SELECT actor_id, details, details #>> '{__occAuditMetadata,authorization,action}' AS permission
             FROM occ.audit_events WHERE namespace_id = $1 AND resource_id = $2
              AND action = $3 AND details->>'streaming' = $4`,
          [
            fixture.namespace.id,
            fixture.agent.id,
            `openclaw.agents.chat.${outcome}`,
            String(streaming),
          ],
        );
        return rows.rows[0];
      });
      assert.equal(row.actor_id, fixture.servicePrincipalId);
      assert.equal(row.permission, "interact");
      if (outcome === "interrupted") {
        assert.equal(row.details.interruptionReason, "recheck_failed");
      }
    }

    // The key's only grant is interact on this Agent. Verify the relay and its audit
    // before revocation so a failure to admit the key cannot stall the arrival checks.
    const reply = await sendChatOverSocket(fixture.appPort, fixture.path, fixture.apiKey, {
      messages: [{ role: "user", content: "pg-admit" }],
    });
    assert.equal(reply.status, 200);
    assert.equal(reply.reset, false);
    assert.deepEqual(JSON.parse(reply.body.toString("utf8")), {
      choices: [{ message: { role: "assistant", content: "ok" } }],
    });
    await assertServiceAudit("completed", false);

    // 1) Non-streamed reply (<= 256 KiB): real binding deletion returns clean 502 with 0 leaked bytes.
    const arrived = new Promise<void>((resolve) => {
      arrivedResolve = resolve;
    });
    handlerRef.current = (req, res) => {
      req.resume();
      res.writeHead(200, { "content-type": "application/json" });
      res.write(
        JSON.stringify({ choices: [{ message: { role: "assistant", content: "DO_NOT_LEAK" } }] }),
      );
      arrivedResolve?.();
      void new Promise<void>((resolve) => {
        releaseUpstream = resolve;
      }).then(() => res.end());
    };
    const pendingNonStream = sendChatOverSocket(fixture.appPort, fixture.path, fixture.apiKey, {
      messages: [{ role: "user", content: "pg-nonstream-revoke" }],
    });
    await arrived;
    const deleted = await fixture.agentApp.inject(
      "DELETE",
      `/namespaces/${fixture.namespace.id}/iam/access-bindings/${fixture.bindingId}`,
    );
    assert.equal(deleted.statusCode, 204, deleted.body);
    releaseUpstream?.();

    const nonStreamReply = await pendingNonStream;
    assert.equal(nonStreamReply.reset, false);
    assert.equal(nonStreamReply.status, 502);
    assert.ok(!nonStreamReply.body.toString("utf8").includes("DO_NOT_LEAK"));
    assert.equal(
      (JSON.parse(nonStreamReply.body.toString("utf8")) as { error: { code: string } }).error.code,
      "BAD_GATEWAY",
    );

    await assertServiceAudit("interrupted", false);

    // 2) Re-grant binding, then revoke during streamed SSE reply -> [DONE] withheld and socket reset.
    const reBinding = await fixture.agentApp.inject(
      "POST",
      `/namespaces/${fixture.namespace.id}/iam/access-bindings`,
      {
        subjectKind: "identity",
        subjectId: fixture.servicePrincipalId,
        roleId: fixture.roleId,
        resourceKind: "agent",
        resourceId: fixture.agent.id,
      },
    );
    assert.equal(reBinding.statusCode, 201, reBinding.body);
    const reBindingId = reBinding.json().data.id as string;

    const streamArrived = new Promise<void>((resolve) => {
      arrivedResolve = resolve;
    });
    handlerRef.current = (req, res) => {
      req.resume();
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { content: "x".repeat(200) } }] })}\n\n`,
      );
      arrivedResolve?.();
      void new Promise<void>((resolve) => {
        releaseUpstream = resolve;
      }).then(() => res.end("data: [DONE]\n\n"));
    };
    const pendingStream = sendChatOverSocket(fixture.appPort, fixture.path, fixture.apiKey, {
      stream: true,
      messages: [{ role: "user", content: "pg-stream-revoke" }],
    });
    await streamArrived;
    const deletedStream = await fixture.agentApp.inject(
      "DELETE",
      `/namespaces/${fixture.namespace.id}/iam/access-bindings/${reBindingId}`,
    );
    assert.equal(deletedStream.statusCode, 204, deletedStream.body);
    releaseUpstream?.();

    const streamReply = await pendingStream;
    assert.equal(streamReply.reset, true);
    assert.ok(!streamReply.body.toString("utf8").includes("[DONE]"));
    await assertServiceAudit("interrupted", true);
    assert.ok(
      fixture.lines.some(
        (line) =>
          line.event === "http.chat_interrupted" &&
          line.reason === "recheck_failed" &&
          line.stage === "post_headers",
      ),
    );
  },
);

test(
  "PostgreSQL HTTP chat final check times out cleanly after 5 seconds under database pool saturation",
  requiresPostgres,
  async (t) => {
    let releaseUpstream: (() => void) | undefined;
    let arrivedResolve: (() => void) | undefined;
    const handlerRef: { current: (req: IncomingMessage, res: ServerResponse) => void } = {
      current: (req, res) => {
        req.resume();
        res.writeHead(200, { "content-type": "application/json" });
        res.write(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content: "LOCKED_SECRET" } }],
          }),
        );
        arrivedResolve?.();
        void new Promise<void>((resolve) => {
          releaseUpstream = resolve;
        }).then(() => res.end());
      },
    };
    const fixture = await createPostgresChatFixture(t, "pg-chat-timeout", handlerRef, { max: 2 });
    t.after(() => releaseUpstream?.());

    const arrived = new Promise<void>((resolve) => {
      arrivedResolve = resolve;
    });
    const pending = sendChatOverSocket(fixture.appPort, fixture.path, fixture.apiKey, {
      messages: [{ role: "user", content: "pg-pool-stall" }],
    });
    await arrived;

    // Saturate the application pool with real PostgreSQL connections past the 5-second
    // final-check deadline. The client must still receive 502 at ~5s before connections
    // are released and terminal audit completes.
    const held = [await fixture.agentApp.pool.connect(), await fixture.agentApp.pool.connect()];
    const releasePool = () => {
      while (held.length > 0) {
        held.pop()?.release();
      }
    };
    t.after(releasePool);

    const started = performance.now();
    releaseUpstream?.();

    const reply = await pending;
    const elapsedMs = performance.now() - started;
    releasePool();

    assert.equal(reply.reset, false);
    assert.equal(reply.status, 502);
    assert.ok(elapsedMs >= 4_500 && elapsedMs < 9_500, `expected ~5s timeout, got ${elapsedMs}ms`);
    assert.ok(!reply.body.toString("utf8").includes("LOCKED_SECRET"));
    assert.ok(
      fixture.lines.some(
        (line) =>
          line.event === "http.chat_interrupted" &&
          line.reason === "recheck_timeout" &&
          line.stage === "pre_headers",
      ),
    );
    const timeoutRow = await waitFor("timeout interrupted audit row in PostgreSQL", async () => {
      const rows = await fixture.agentApp.pool.query<{ details: Record<string, unknown> }>(
        `SELECT details FROM occ.audit_events
          WHERE namespace_id = $1 AND action = 'openclaw.agents.chat.interrupted'
          ORDER BY occurred_at DESC, id DESC LIMIT 1`,
        [fixture.namespace.id],
      );
      return rows.rows[0];
    });
    assert.equal(timeoutRow.details.interruptionReason, "recheck_timeout");
  },
);
