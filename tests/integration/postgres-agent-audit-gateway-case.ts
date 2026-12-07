import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { Agent as HttpsAgent, createServer, request as httpsRequest } from "node:https";
import type { TestContext } from "node:test";
import { checkServerIdentity, createSecureContext } from "node:tls";
import type { AgentAuditPage, AgentRevision } from "@openclaw-enterprise/contracts";
import type pg from "pg";

import { startGatewayRuntimeAuditListener } from "../../apps/controller/src/http/runtime-audit.ts";
import {
  AuditEventFactory,
  createRuntimeAuditReplaySigner,
  runtimeAuditReplayVerifier,
} from "../../packages/audit/src/index.ts";
import {
  recordDedicatedModel,
  subscribeDedicatedCalls,
} from "../../deploy/runtime/managed-runtime-audit/dedicated.mjs";
import {
  ResourceConflictError,
  ScopeViolationError,
  type PostgresPlatformState,
} from "../../packages/occ/src/index.ts";
import { privateBootstrapDirectory } from "../helpers/bootstrap-installation.mjs";
import { selfSigned } from "../helpers/certificates.ts";
import { withPool } from "../helpers/postgres-database.mjs";
import { waitForLockWaiter } from "../helpers/postgres-locks.ts";
import { waitUntil } from "../helpers/wait-for.ts";
import { checkManagedMcpAudit } from "./postgres-agent-audit-mcp-case.ts";
import { checkOpenShellHeadroom, checkSandboxAudit } from "./postgres-agent-audit-sandbox-case.ts";
import { checkToolAudit } from "./postgres-agent-audit-tools-case.ts";

type App = Parameters<typeof startGatewayRuntimeAuditListener>[0];
const route = "/internal/runtime-audit";

export async function startListener(t: TestContext, app: App) {
  const material = await selfSigned(await privateBootstrapDirectory(t, "private-runtime-audit-"), {
    subjectAltName: "IP:127.0.0.1",
  });
  const tls = { key: Buffer.from(material.key), cert: Buffer.from(material.cert) };
  const listener = await startGatewayRuntimeAuditListener(app, {
    host: "127.0.0.1",
    port: 0,
    loadTls: async () => tls,
    onTlsReloadError: () => assert.fail("Cannot reload the certificate."),
  });
  const address = listener.address();
  assert.ok(address && typeof address !== "string");
  const agent = new HttpsAgent({
    secureContext: createSecureContext({ ca: tls.cert }),
    // Verify the listener's real 127.0.0.1 certificate even when a test sends a spoofed Host header.
    checkServerIdentity: (_host, cert) => checkServerIdentity("127.0.0.1", cert),
  });
  // Destroy keep-alive sockets before closing the server so teardown never hangs on idle connections.
  t.after(async () => {
    agent.destroy();
    listener.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      listener.close((error) => (error ? reject(error) : resolve())),
    );
  });
  const postResponse = (
    event: unknown,
    token: string,
    source = "openclaw",
    path = route,
    extraHeaders: Record<string, string> = {},
  ) =>
    new Promise<{
      status: number | undefined;
      headers: Record<string, string | string[] | undefined>;
      body: string;
    }>((resolve, reject) => {
      const request = httpsRequest(
        {
          host: "127.0.0.1",
          port: address.port,
          path,
          agent,
          method: "POST",
          headers: {
            "content-type": Buffer.isBuffer(event) ? "application/x-protobuf" : "application/json",
            "x-openclaw-runtime-audit-source": source,
            authorization: `Bearer ${token}`,
            ...extraHeaders,
          },
        },
        (response) => {
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => chunks.push(chunk));
          response.once("end", () =>
            resolve({
              status: response.statusCode,
              headers: response.headers,
              body: Buffer.concat(chunks).toString("utf8"),
            }),
          );
          response.once("error", reject);
        },
      );
      request.once("error", reject);
      request.end(Buffer.isBuffer(event) ? event : JSON.stringify(event));
    });
  const post = async (
    event: unknown,
    token: string,
    source = "openclaw",
    path = route,
    extraHeaders: Record<string, string> = {},
  ) => (await postResponse(event, token, source, path, extraHeaders)).status;
  // Drop only the reply to a real committed admission. The caller must
  // see a transport failure even though the ledger contains that attempt.
  const loseAdmissionReply = async () => {
    const dropped: { status: number | undefined; attemptId: unknown }[] = [];
    const relay = createServer(tls, async (request, response) => {
      try {
        const chunks: Buffer[] = [];
        for await (const chunk of request) {
          chunks.push(chunk);
        }
        const body = Buffer.concat(chunks);
        const original = await postResponse(
          body,
          request.headers.authorization?.slice("Bearer ".length) ?? "",
          String(request.headers["x-openclaw-runtime-audit-source"]),
          request.url,
          { "content-type": request.headers["content-type"] ?? "application/json" },
        );
        const event = JSON.parse(body.toString()) as { action?: string; attemptId?: unknown };
        if (event.action === "openclaw.runtime.tool_attempt.admitted") {
          dropped.push({ status: original.status, attemptId: event.attemptId });
          response.destroy();
          return;
        }
        response
          .writeHead(original.status ?? 500, { "content-type": "application/json" })
          .end(original.body);
      } catch {
        // A relay error cannot satisfy the exact dropped 204 and persisted attempt below.
        response.destroy();
      }
    });
    await new Promise<void>((resolve, reject) => {
      relay.once("error", reject);
      relay.listen(0, "127.0.0.1", resolve);
    });
    t.after(async () => {
      relay.closeAllConnections();
      await new Promise<void>((resolve) => relay.close(() => resolve()));
    });
    const bound = relay.address();
    assert.ok(bound && typeof bound !== "string");
    return { endpoint: "https://127.0.0.1:" + bound.port + route, dropped };
  };
  return {
    post,
    postResponse,
    loseAdmissionReply,
    ca: tls.cert,
    endpoint: `https://127.0.0.1:${address.port}${route}`,
  };
}

export function credential(
  revision: AgentRevision,
  runtimeSource: "openclaw" | "codex" = "openclaw",
) {
  const token = randomBytes(32).toString("base64url");
  const grant = {
    namespaceId: revision.namespaceId,
    agentId: revision.agentId,
    agentRevisionId: revision.id,
    runtimeSource,
    tokenDigest: createHash("sha256").update(token).digest("hex"),
  } as const;
  return { token, grant };
}

export async function checkGatewayAudit(
  t: TestContext,
  input: {
    app: App;
    pool: pg.Pool;
    state: PostgresPlatformState;
    migrationUrl: string;
    /** The same API and receiver over a pool whose shared audit storage limit is `maxBytes`. */
    startCappedApp: (
      maxBytes: bigint,
    ) => Promise<{ app: App; state: PostgresPlatformState; pool: pg.Pool }>;
    revision: AgentRevision;
    other: AgentRevision;
    codex: AgentRevision;
    replacementId: string;
    actorId: string;
    readPage: (agentId: string, cursor?: string) => Promise<AgentAuditPage>;
    warnings: () => readonly Readonly<Record<string, unknown>>[];
  },
) {
  const { app, state, pool, migrationUrl, revision, replacementId } = input;
  const { post, postResponse, ca, endpoint, loseAdmissionReply } = await startListener(t, app);
  const { grant, token } = credential(revision);
  const replacement = credential({ ...revision, id: replacementId });
  const other = credential(input.other);
  const registration = (token: string) => ({
    endpoint,
    replayVerifier: runtimeAuditReplayVerifier(token),
  });
  const session = { sessionId: randomUUID() };
  const turn = { ...session, turnId: `chatcmpl_${randomUUID()}`, messageId: randomUUID() };
  const attempt = { ...turn, modelCallId: randomUUID(), provider: "openai", model: "gpt-4.1" };
  const envelope = (): { eventId: string; occurredAt: string } => ({
    eventId: randomUUID(),
    occurredAt: new Date().toISOString(),
  });
  const started = {
    ...envelope(),
    action: "openclaw.runtime.turn.started",
    ...turn,
    messageLink: "linked",
  };

  // A retry after worker restart can reuse the credential for this revision only.
  assert.equal(await post(started, token), 401);
  await assert.rejects(
    state.registerGatewayRuntimeGrant({ ...grant, runtimeSource: "codex" }, registration(token)),
    ScopeViolationError,
  );
  await Promise.all([
    state.registerGatewayRuntimeGrant(grant, registration(token)),
    state.registerGatewayRuntimeGrant(grant, registration(token)),
  ]);
  await assert.rejects(
    state.registerGatewayRuntimeGrant(credential(revision).grant, registration(token)),
    ResourceConflictError,
  );
  await assert.rejects(
    state.registerGatewayRuntimeGrant(grant, registration(replacement.token)),
    ResourceConflictError,
  );
  await state.registerGatewayRuntimeGrant(replacement.grant, registration(replacement.token));
  await state.registerGatewayRuntimeGrant(other.grant, registration(other.token));
  assert.equal(await post(started, token, "codex"), 403);

  // Keep the private write endpoint and the public read endpoint separate.
  const auditPath = `/namespaces/${revision.namespaceId}/agents/${revision.agentId}/audit-events`;
  const headers = {
    authorization: `Bearer ${token}`,
    "x-openclaw-runtime-audit-source": "openclaw",
  };
  assert.equal(
    (await app.inject({ method: "POST", url: route, headers, payload: started })).statusCode,
    404,
  );
  // Oversized headers on the public listener must still answer 404, not reveal a private 413 limit.
  assert.equal(
    (
      await app.inject({
        method: "POST",
        url: route,
        headers: { ...headers, "content-length": "5000" },
      })
    ).statusCode,
    404,
  );
  // The public app intercepts native-admin hosts, but the private TLS listener must remain isolated.
  const nativeAdminHost = "agent-0123456789abcdef0123456789abcdef.agent.oce.localhost";
  assert.equal(
    (
      await app.inject({
        method: "POST",
        url: route,
        headers: { host: nativeAdminHost },
      })
    ).statusCode,
    403,
  );
  const denialsBeforePrivateHost = await pool.query<{ count: string }>(
    "SELECT count(*)::text AS count FROM occ.audit_events WHERE kind = 'authorization_denial'",
  );
  assert.equal(
    await post(started, randomBytes(32).toString("base64url"), "openclaw", route, {
      host: nativeAdminHost,
    }),
    401,
  );
  const denialsAfterPrivateHost = await pool.query<{ count: string }>(
    "SELECT count(*)::text AS count FROM occ.audit_events WHERE kind = 'authorization_denial'",
  );
  assert.equal(denialsAfterPrivateHost.rows[0]?.count, denialsBeforePrivateHost.rows[0]?.count);
  assert.equal((await app.inject({ method: "GET", url: auditPath, headers })).statusCode, 401);
  assert.equal(await post(started, token, "openclaw", auditPath), 404);
  assert.equal(await post({ ...started, agentRevisionId: replacementId }, token), 400);
  assert.equal(await post({ ...started, prompt: "private input" }, token), 400);
  assert.equal(await post({ ...started, action: "openclaw.agents.create" }, token), 400);
  // Pre-2020 and year-0 timestamps must fail validation with 400 rather than causing a 503 storage error.
  assert.equal(await post({ ...started, occurredAt: "0000-01-01T00:00:00.000Z" }, token), 400);
  // Unauthenticated callers must get 401 before payload validation reveals schema rules.
  assert.equal(await post({ invalid: true }, "not-a-valid-token"), 401);
  assert.equal(await post({ invalid: true }, randomBytes(32).toString("base64url")), 401);
  // Lone UTF-16 surrogates must fail validation with 400 rather than a 503 PostgreSQL encoding retry loop.
  assert.equal(await post({ ...started, sessionId: "\ud800" }, token), 400);
  assert.equal(
    await post(
      { ...started, ...attempt, turnId: undefined, action: "openclaw.runtime.model_call.started" },
      token,
    ),
    400,
  );

  // A failed observation write is retryable. Concurrent copies create exactly one record.
  await withPool(migrationUrl, async (migrator) => {
    await migrator.query(`ALTER TABLE occ.audit_events ADD CONSTRAINT reject_runtime_audit
      CHECK (kind <> 'runtime_activity') NOT VALID`);
    try {
      assert.equal(await post(started, token), 503);
    } finally {
      await migrator.query("ALTER TABLE occ.audit_events DROP CONSTRAINT reject_runtime_audit");
    }
  });
  assert.deepEqual(await Promise.all([post(started, token), post(started, token)]), [204, 204]);
  assert.equal(await post({ ...started, turnId: randomUUID() }, token), 409);
  assert.equal(await post(started, other.token), 204);
  const completed = {
    ...envelope(),
    action: "openclaw.runtime.model_call.completed",
    ...attempt,
    outcome: "cancelled",
  };

  // Each grant can report only the model events its runtime observes.
  const codex = credential(input.codex, "codex");
  await state.registerGatewayRuntimeGrant(codex.grant, registration(codex.token));
  const model = {
    sessionId: randomUUID(),
    turnId: randomUUID(),
    provider: "codex",
    model: "gpt-4.1",
  };
  const codexCallDetails = { ...model, modelCallId: randomBytes(32).toString("hex") };
  const codexCallStarted = {
    ...envelope(),
    action: "openclaw.runtime.model_call.started",
    ...codexCallDetails,
  };
  assert.equal(await post(codexCallStarted, token), 403);
  assert.equal(await post({ ...codexCallStarted, provider: "openai" }, codex.token, "codex"), 403);
  assert.equal(await post(codexCallStarted, codex.token, "codex"), 204);
  const attemptDetails = {
    ...codexCallDetails,
    modelAttemptId: randomBytes(32).toString("hex"),
    attempt: 1,
    httpStatus: 503,
  };
  const codexAttempt = {
    ...envelope(),
    action: "openclaw.runtime.model_attempt.observed",
    ...attemptDetails,
  };
  assert.equal(await post(codexAttempt, token), 403);
  // A shared event name must not let a Codex revision report an OpenClaw request.
  assert.equal(await post({ ...codexAttempt, provider: "openai" }, codex.token, "codex"), 403);
  assert.equal(await post(codexAttempt, codex.token, "codex"), 204);
  // A Gateway restart can queue the same provider attempt with a new delivery ID.
  // Both deliveries must succeed and the audit page must show just one attempt.
  assert.equal(await post({ ...codexAttempt, eventId: randomUUID() }, codex.token, "codex"), 204);
  const details = { ...model, responseIdHash: "sha256:4ee3d95d9f2d7b7b" };
  const observed = {
    ...envelope(),
    action: "openclaw.runtime.model_response.observed",
    ...details,
  };
  assert.equal(await post(completed, codex.token, "codex"), 403);
  assert.equal(await post(observed, token), 403);
  assert.equal(await post(observed, codex.token, "codex"), 204);
  const openclawModel = {
    sessionId: turn.sessionId,
    turnId: turn.turnId,
    provider: "custom+proxy",
    model: "team/claude:4.5",
  };
  const responseId = "response-fixture";
  const openclawResponseDetails = {
    ...openclawModel,
    responseIdHash: "sha256:" + createHash("sha256").update(responseId).digest("hex").slice(0, 16),
  };
  const openclawResponse = {
    ...envelope(),
    action: "openclaw.runtime.model_response.observed",
    ...openclawResponseDetails,
  };
  // A valid model ID can contain slashes and colons. Exercise the real
  // committed-worker recorder before sending its result to the audit API.
  const recorded: Record<string, unknown>[] = [];
  const timestamp = Date.now();
  recordDedicatedModel((event: Record<string, unknown>) => recorded.push(event), {
    target: { sessionId: turn.sessionId },
    messageId: randomUUID(),
    runId: turn.turnId,
    message: {
      role: "assistant",
      idempotencyKey: "worker-commit-" + randomBytes(32).toString("base64url"),
      __openclaw: { runId: turn.turnId },
      provider: openclawModel.provider,
      model: openclawModel.model,
      responseId,
      timestamp,
    },
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(recorded.length, 1);
  openclawResponse.eventId = String(recorded[0]!.eventId);
  openclawResponse.occurredAt = new Date(timestamp).toISOString();
  assert.deepEqual(recorded[0], openclawResponse);
  const openclawErrorDetails = { ...openclawModel, errorCode: "503" };
  const openclawError = {
    ...envelope(),
    action: "openclaw.runtime.model_error.observed",
    ...openclawErrorDetails,
  };
  const transportDetails = {
    ...openclawModel,
    modelCallId: randomUUID(),
    modelAttemptId: randomBytes(32).toString("hex"),
    attempt: 1,
    failureCode: "TRANSPORT_ERROR",
  };
  const transport = {
    ...envelope(),
    action: "openclaw.runtime.model_attempt.observed",
    ...transportDetails,
  };
  // A saved worker response can be reported only by its OpenClaw revision.
  // Repeated transcript notifications use one delivery ID and create one row.
  assert.equal(await post(openclawResponse, codex.token, "codex"), 403);
  assert.equal(await post(openclawError, codex.token, "codex"), 403);
  assert.equal(await post({ ...openclawError, provider: "codex" }, token), 403);
  assert.equal(await post({ ...openclawError, errorCode: "private error text" }, token), 400);
  assert.equal(await post({ ...openclawError, errorMessage: "private error text" }, token), 400);
  // A model request has either response headers or a transport failure, not both.
  assert.equal(await post({ ...transport, failureCode: undefined }, token), 400);
  assert.equal(await post({ ...transport, httpStatus: 200 }, token), 400);
  assert.deepEqual(
    await Promise.all([post(openclawResponse, token), post(openclawResponse, token)]),
    [204, 204],
  );
  assert.equal(await post(openclawError, token), 204);
  assert.equal(await post(transport, token), 204);
  // A later response in this turn must not hide the earlier HTTP failure.
  const codexPage = await input.readPage(input.codex.agentId);
  assert.deepEqual(
    codexPage.events
      .filter((entry) => entry.event === "runtime_activity")
      .map((entry) => [entry.action, entry.outcome, entry.details]),
    [
      [
        observed.action,
        "success",
        { ...details, agentRevisionId: input.codex.id, runtimeSource: "codex" },
      ],
      [
        codexAttempt.action,
        "failure",
        { ...attemptDetails, agentRevisionId: input.codex.id, runtimeSource: "codex" },
      ],
      [
        codexCallStarted.action,
        "success",
        { ...codexCallDetails, agentRevisionId: input.codex.id, runtimeSource: "codex" },
      ],
    ],
  );

  // Sign the disk record while the original revision still has its credential.
  // The replacement must deliver these exact bytes without receiving that credential.
  const historicalEnd = new Date(Date.now() - 26 * 60 * 60 * 1000).toISOString();
  const backlog = {
    ...envelope(),
    ...session,
    action: "openclaw.runtime.session.ended",
    occurredAt: historicalEnd,
  };
  const oldTurn = {
    ...envelope(),
    ...session,
    action: "openclaw.runtime.turn.started",
    turnId: randomUUID(),
    messageId: randomUUID(),
    messageLink: "linked",
    occurredAt: new Date(Date.parse(historicalEnd) - 24 * 60 * 60 * 1000).toISOString(),
  };
  const replayFields = {
    revisionId: revision.id,
    source: "openclaw" as const,
    endpoint,
    body: JSON.stringify(backlog),
  };
  const signReplay = createRuntimeAuditReplaySigner(token);
  const replay = { version: 1, ...replayFields, ...signReplay(replayFields) };
  const oldTurnFields = { ...replayFields, body: JSON.stringify(oldTurn) };
  const oldTurnReplay = { version: 1, ...oldTurnFields, ...signReplay(oldTurnFields) };
  const replayRoute = `${route}/replay`;

  // A revocation waits for an append that has already authenticated on this credential.
  await waitUntil(
    "earlier background audit deliveries to settle",
    () => state.auditDelivery.health().queuedEvents === 0,
  );
  await withPool(migrationUrl, async (migrator) => {
    const holder = await migrator.connect();
    let pending: ReturnType<typeof post> | undefined;
    let revoked: Promise<void> | undefined;
    try {
      await holder.query("BEGIN");
      await holder.query("LOCK TABLE occ.audit_events IN SHARE MODE");
      const pid = await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      pending = post(completed, token);
      void pending.catch(() => {});
      const appendPid = await waitForLockWaiter(pool, pid.rows[0]!.pid, "runtime audit append", {
        queryLike: "INSERT INTO occ.audit_events%",
      });
      revoked = state.removeGatewayRuntimeGrant(grant);
      void revoked.catch(() => {});
      await waitForLockWaiter(pool, appendPid, "Gateway credential revocation", {
        queryLike: "SELECT id FROM occ.agents%FOR NO KEY UPDATE%",
      });
    } finally {
      await holder.query("ROLLBACK").finally(() => holder.release());
      await Promise.allSettled([pending, revoked]);
    }
    assert.equal(await pending, 204);
    await revoked;
  });
  assert.equal(await post(started, token), 401);
  assert.equal(await state.hasGatewayRuntimeGrant(grant), false);

  // A revoked token cannot write. An active peer cannot use a signed record
  // from another Agent. OCC verifies the original bytes before it parses them.
  assert.equal(await post(replay, token, "openclaw", replayRoute), 401);
  assert.equal(await post(replay, other.token, "openclaw", replayRoute), 403);
  assert.equal(
    await post({ ...replay, body: "not JSON" }, replacement.token, "openclaw", replayRoute),
    403,
  );
  assert.equal(
    await post(
      { ...replay, revisionId: replacementId },
      replacement.token,
      "openclaw",
      replayRoute,
    ),
    403,
  );
  assert.equal(
    await post(
      { ...replay, endpoint: `${endpoint}/other` },
      replacement.token,
      "openclaw",
      replayRoute,
    ),
    403,
  );
  assert.equal(await post(replay, replacement.token, "codex", replayRoute), 403);
  assert.equal(
    await post({ ...replay, revisionId: "\ud800" }, replacement.token, "openclaw", replayRoute),
    400,
  );
  assert.equal(
    (await app.inject({ method: "POST", url: replayRoute, headers, payload: replay })).statusCode,
    404,
  );
  const wrongRoleFields = { ...replayFields, body: JSON.stringify(codexAttempt) };
  const wrongRole = {
    version: 1,
    ...wrongRoleFields,
    ...signReplay(wrongRoleFields),
  };
  assert.equal(await post(wrongRole, replacement.token, "openclaw", replayRoute), 403);
  assert.deepEqual(
    await Promise.all([
      post(replay, replacement.token, "openclaw", replayRoute),
      post(replay, replacement.token, "openclaw", replayRoute),
    ]),
    [204, 204],
  );
  assert.equal(await post(oldTurnReplay, replacement.token, "openclaw", replayRoute), 204);
  const replayRows = await pool.query(
    "SELECT id, details->>'agentRevisionId' AS revision FROM occ.audit_events WHERE kind = 'runtime_activity' AND action = $1 AND resource_id = $2 AND details->>'sessionId' = $3",
    [backlog.action, revision.agentId, session.sessionId],
  );
  assert.equal(replayRows.rows.length, 1);
  assert.equal(replayRows.rows[0].revision, revision.id);
  const oldTurnRows = await pool.query<{ id: string }>(
    "SELECT id FROM occ.audit_events WHERE kind = 'runtime_activity' AND action = $1 AND resource_id = $2 AND details->>'turnId' = $3",
    [oldTurn.action, revision.agentId, oldTurn.turnId],
  );
  assert.equal(oldTurnRows.rows.length, 1);
  assert.equal(
    await post(
      { ...envelope(), ...session, action: "openclaw.runtime.session.started" },
      replacement.token,
    ),
    204,
  );

  // The reader can trace both revisions of this Agent. The peer's event is private.
  const page = await input.readPage(revision.agentId);
  const events = page.events.filter((entry) => entry.event === "runtime_activity");
  const addedActions = new Set([openclawResponse.action, openclawError.action, transport.action]);
  const observations = events.filter((entry) => addedActions.has(entry.action));
  assert.equal(observations.length, 3);
  assert.deepEqual(
    observations.map((entry) => [entry.action, entry.outcome, entry.details]).sort(),
    [
      [
        openclawResponse.action,
        "success",
        { ...openclawResponseDetails, agentRevisionId: revision.id, runtimeSource: "openclaw" },
      ],
      [
        openclawError.action,
        "failure",
        { ...openclawErrorDetails, agentRevisionId: revision.id, runtimeSource: "openclaw" },
      ],
      [
        transport.action,
        "failure",
        { ...transportDetails, agentRevisionId: revision.id, runtimeSource: "openclaw" },
      ],
    ].sort(),
  );
  assert.deepEqual(
    events
      .filter((entry) => !addedActions.has(entry.action))
      .map((entry) => [entry.action, entry.details]),
    [
      [
        "openclaw.runtime.session.started",
        { ...session, agentRevisionId: replacementId, runtimeSource: "openclaw" },
      ],
      [
        "openclaw.runtime.model_call.completed",
        {
          ...attempt,
          outcome: "cancelled",
          agentRevisionId: revision.id,
          runtimeSource: "openclaw",
        },
      ],
      [
        "openclaw.runtime.turn.started",
        { ...turn, messageLink: "linked", agentRevisionId: revision.id, runtimeSource: "openclaw" },
      ],
    ],
  );
  const persisted = await pool.query<{ id: string }>(
    "SELECT id FROM occ.audit_events WHERE kind = 'runtime_activity' AND resource_id = $1 AND occurred_at BETWEEN $2::timestamptz AND $3::timestamptz ORDER BY occurred_at DESC, id DESC",
    [revision.agentId, page.window.start, page.window.end],
  );
  assert.deepEqual(
    persisted.rows.map((row) => row.id),
    events.map((entry) => entry.id),
  );

  const send = (event: unknown) => post(event, replacement.token);
  const policy = {
    ...envelope(),
    ...turn,
    observedBy: "runtime",
    action: "openclaw.runtime.policy.decided",
    toolName: "read",
    toolCallId: randomUUID(),
    decision: "deny",
  };
  assert.equal(await send({ ...policy, policy: "tool_policy", rationale: "private input" }), 400);
  assert.equal(await send({ ...policy, policy: "codex_guardian" }), 403);
  for (const owner of [
    { policy: "network_policy", sandboxId: randomUUID() },
    { policy: "repository_send", receiptId: randomUUID() },
  ]) {
    assert.equal(
      await send({ ...envelope(), action: policy.action, decision: "allow", ...owner }),
      400,
    );
  }
  await checkManagedMcpAudit(t, {
    loseAdmissionReply,
    url: endpoint,
    ca,
    pool,
    migrationUrl,
    token: replacement.token,
    agentId: revision.agentId,
    revisionId: replacementId,
    readPage: (cursor?: string) => input.readPage(revision.agentId, cursor),
  });
  const linkedEvent = events.find(
    (entry) =>
      entry.action === "openclaw.runtime.turn.started" && entry.details.turnId === turn.turnId,
  );
  assert.ok(linkedEvent);

  // The HTTP relay can save a completion ID before a runtime turn record arrives.
  // Peer and old-revision records with that same ID must not prove a current turn.
  const installation = await state.loadInstallation();
  assert.ok(installation);
  const requestId = `req_${randomUUID()}`;
  const finishedAt = new Date().toISOString();
  const completionIdHash = createHash("sha256")
    .update(`audit-chat-completion-v1:${turn.turnId}`)
    .digest("hex");
  const terminal = new AuditEventFactory().create({
    installationId: installation.id,
    namespaceId: revision.namespaceId,
    actorId: input.actorId,
    resource: { kind: "agent", id: revision.agentId, namespaceId: revision.namespaceId },
    kind: "mutation",
    source: "occ",
    action: "openclaw.agents.chat.completed",
    outcome: "success",
    requestId,
    details: {
      revisionId: replacementId,
      messageCount: 2,
      completionIdHash,
      startedAt: new Date(Date.parse(finishedAt) - 60_000).toISOString(),
      finishedAt,
    },
  });
  const unmatchedId = `chatcmpl_${randomUUID()}`;
  const unmatchedHash = createHash("sha256")
    .update(`audit-chat-completion-v1:${unmatchedId}`)
    .digest("hex");
  const unmatched = {
    ...terminal,
    id: `aud_${randomUUID()}`,
    requestId: `req_${randomUUID()}`,
    details: { ...terminal.details, completionIdHash: unmatchedHash },
  };
  const expectRecorded = (id: string) =>
    waitUntil(
      "the chat observation to reach PostgreSQL",
      async () =>
        (await pool.query("SELECT 1 FROM occ.audit_events WHERE id = $1", [id])).rowCount === 1,
    );
  await state.auditSink.append(unmatched);
  await expectRecorded(unmatched.id);
  const unmatchedEvent = (await input.readPage(revision.agentId)).events.find(
    (entry) => entry.id === unmatched.id,
  );
  assert.ok(unmatchedEvent?.event === "http_chat");
  assert.equal(unmatchedEvent.completionIdHash, unmatchedHash);
  assert.equal(unmatchedEvent.turnId, undefined);
  await state.auditSink.append(terminal);
  await expectRecorded(terminal.id);
  const pending = (await input.readPage(revision.agentId)).events.find(
    (entry) => entry.event === "http_chat" && entry.requestId === requestId,
  );
  assert.ok(pending?.event === "http_chat");
  assert.equal(pending.messageCount, 2);
  assert.equal(pending.completionIdHash, completionIdHash);
  assert.equal(pending.turnId, undefined);
  const storedTerminal = await pool.query<{ details: Record<string, unknown> }>(
    "SELECT details FROM occ.audit_events WHERE id = $1",
    [terminal.id],
  );
  assert.equal(storedTerminal.rows[0]?.details.completionIdHash, completionIdHash);
  assert.ok(!JSON.stringify(storedTerminal.rows[0]?.details).includes(turn.turnId));

  // A producer can confirm the turn without knowing which saved message caused it.
  const unlinked = {
    ...envelope(),
    occurredAt: finishedAt,
    ...session,
    action: "openclaw.runtime.turn.started",
    turnId: turn.turnId,
    messageLink: "unknown",
  };
  assert.equal(await post(unlinked, replacement.token), 204);
  const unlinkedPage = await input.readPage(revision.agentId);
  const unlinkedEvent = unlinkedPage.events.find(
    (entry) =>
      entry.event === "runtime_activity" &&
      entry.action === "openclaw.runtime.turn.started" &&
      entry.details.agentRevisionId === replacementId &&
      entry.details.turnId === unlinked.turnId,
  );
  assert.ok(
    unlinkedEvent?.event === "runtime_activity" &&
      unlinkedEvent.action === "openclaw.runtime.turn.started",
  );
  assert.equal(unlinkedEvent.details.messageLink, "unknown");
  assert.equal(unlinkedEvent.details.messageId, undefined);
  const linkedHttp = unlinkedPage.events.find(
    (entry) => entry.event === "http_chat" && entry.requestId === requestId,
  );
  assert.ok(linkedHttp?.event === "http_chat");
  assert.equal(linkedHttp.turnId, turn.turnId);

  // The same completion ID reported in a second session is ambiguous.
  // A later query must remove the link instead of selecting either session.
  const ambiguous = { ...unlinked, eventId: randomUUID(), sessionId: randomUUID() };
  assert.equal(await post(ambiguous, replacement.token), 204);
  const ambiguousHttp = (await input.readPage(revision.agentId)).events.find(
    (entry) => entry.id === terminal.id,
  );
  assert.ok(ambiguousHttp?.event === "http_chat");
  assert.equal(ambiguousHttp.turnId, undefined);

  // Start at the Gateway's worker channel. The producer has a separate upstream
  // integration test. Exercise the OCE subscriber, private listener, storage and read API.
  const workerChannel = channel("openclaw.worker.model");
  const firstCall = randomUUID();
  const secondCall = randomUUID();
  const workerTurn = {
    sessionId: session.sessionId,
    runId: turn.turnId,
    provider: "openai",
    model: "gpt-4.1",
    occurredAtMs: Date.now(),
  };
  const workerEvents: Record<string, unknown>[] = [];
  const close = subscribeDedicatedCalls((event: Record<string, unknown>) =>
    workerEvents.push(event),
  );
  try {
    for (const record of [
      { modelCallId: firstCall, stage: "started" },
      { modelCallId: firstCall, stage: "attempt", attempt: 1, httpStatus: 200 },
      { modelCallId: firstCall, stage: "succeeded" },
      { modelCallId: secondCall, stage: "started" },
      { modelCallId: secondCall, stage: "attempt", attempt: 1, httpStatus: 400 },
      { modelCallId: secondCall, stage: "attempt", attempt: 2, httpStatus: 200 },
      { modelCallId: secondCall, stage: "succeeded" },
    ]) {
      workerChannel.publish({ ...workerTurn, ...record, requestBody: "private request" });
    }
    // Reject attempts with two different results. A malformed record must not
    // enter the queue or make a chat wait for the database.
    workerChannel.publish({
      ...workerTurn,
      modelCallId: firstCall,
      stage: "attempt",
      attempt: 2,
      httpStatus: 200,
      transportError: true,
    });
    assert.equal(workerEvents.length, 0);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(workerEvents.length, 7);
    assert.ok(!JSON.stringify(workerEvents).includes("private request"));
    for (const event of workerEvents) {
      assert.equal(await post(event, replacement.token), 204);
    }
    // A replay must not create a second attempt.
    assert.equal(await post(workerEvents[4], replacement.token), 204);
    // Turn events pass nonstandard IDs to the disk sink for hashing. Model events
    // must pass the same original IDs so the sink can link them to that turn.
    workerChannel.publish({
      ...workerTurn,
      sessionId: "session with spaces",
      runId: "turn with spaces",
      modelCallId: firstCall,
      stage: "started",
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(workerEvents[7]?.sessionId, "session with spaces");
    assert.equal(workerEvents[7]?.turnId, "turn with spaces");
  } finally {
    close();
  }
  const dedicatedPage = await input.readPage(revision.agentId);
  const calls = dedicatedPage.events.filter(
    (entry) =>
      entry.event === "runtime_activity" &&
      "modelCallId" in entry.details &&
      (entry.details.modelCallId === firstCall || entry.details.modelCallId === secondCall),
  );
  assert.equal(calls.length, 7);
  const requests = calls.flatMap((entry) => {
    if (
      entry.event !== "runtime_activity" ||
      entry.action !== "openclaw.runtime.model_attempt.observed"
    ) {
      return [];
    }
    assert.equal(entry.details.turnId, workerTurn.runId);
    assert.equal(entry.details.sessionId, workerTurn.sessionId);
    assert.equal(entry.details.agentRevisionId, replacementId);
    return [
      [entry.details.modelCallId, entry.details.attempt, entry.details.httpStatus, entry.outcome],
    ];
  });
  assert.deepEqual(
    requests.sort(),
    [
      [firstCall, 1, 200, "success"],
      [secondCall, 1, 400, "failure"],
      [secondCall, 2, 200, "success"],
    ].sort(),
  );
  const toolLinkEventId = await checkToolAudit(t, {
    endpoint,
    ca,
    pool,
    migrationUrl,
    post,
    readPage: input.readPage,
    openclaw: { agentId: revision.agentId, revisionId: replacementId, token: replacement.token },
    codex: { agentId: input.codex.agentId, revisionId: input.codex.id, token: codex.token },
  });
  await checkSandboxAudit(
    app,
    pool,
    state,
    { ...revision, id: replacementId },
    replacement,
    endpoint,
    post,
    postResponse,
    (cursor?: string) => input.readPage(revision.agentId, cursor),
    input.warnings,
  );
  // The Sandbox case ends by removing this grant. Restore it for the headroom cases below.
  await state.registerGatewayRuntimeGrant(replacement.grant, registration(replacement.token));
  // Events and content descriptors share the metadata budget. Measure both before
  // each case because writes and PostgreSQL maintenance can change their sizes.
  const startAtUsage = async (percent: bigint) => {
    const used = await pool.query<{ bytes: string }>(
      "SELECT occ.audit_metadata_used_bytes()::text AS bytes",
    );
    return input.startCappedApp((BigInt(used.rows[0]!.bytes) * 100n) / percent);
  };
  await checkOpenShellHeadroom({
    pool,
    state,
    revision: { ...revision, id: replacementId },
    startCapped: async () => {
      const capped = await startAtUsage(80n);
      const listener = await startListener(t, capped.app);
      return { postResponse: listener.postResponse, state: capped.state };
    },
    post,
    gateway: {
      token: replacement.token,
      event: () => ({ ...envelope(), ...session, action: "openclaw.runtime.session.started" }),
    },
    warnings: input.warnings,
  });

  // At 90% Gateway writes stop, but a Control Plane observation must still fit.
  const capped = await startAtUsage(90n);
  const cappedReceiver = await startListener(t, capped.app);
  const refused = { ...envelope(), ...session, action: "openclaw.runtime.session.started" };
  const rejection = await cappedReceiver.postResponse(refused, replacement.token);
  assert.equal(rejection.status, 503, rejection.body);
  assert.equal(JSON.parse(rejection.body).error.code, "DEPENDENCY_UNAVAILABLE");
  const headroomChat = { ...terminal, id: `aud_${randomUUID()}`, requestId: `req_${randomUUID()}` };
  await capped.state.auditSink.append(headroomChat);
  await waitUntil(
    "the headroom chat observation to reach PostgreSQL",
    async () =>
      (await capped.pool.query("SELECT 1 FROM occ.audit_events WHERE id = $1", [headroomChat.id]))
        .rowCount === 1,
  );
  // The refused event is intact and stores normally under the default limit.
  assert.equal(await post(refused, replacement.token), 204);

  // A lost Secret makes Compute issue a new token for the same revision. Registering it
  // replaces the stale grant, but never takes over another revision's credential.
  const reissued = credential({ ...revision, id: replacementId });
  await assert.rejects(
    state.registerGatewayRuntimeGrant(
      { ...reissued.grant, tokenDigest: other.grant.tokenDigest },
      registration(other.token),
    ),
    ResourceConflictError,
  );
  const sessionEvent = () => ({
    ...envelope(),
    ...session,
    action: "openclaw.runtime.session.started",
  });
  assert.equal(await post(sessionEvent(), other.token), 204);
  assert.equal(await post(sessionEvent(), replacement.token), 204);
  await state.registerGatewayRuntimeGrant(reissued.grant, registration(reissued.token));
  assert.equal(await post(sessionEvent(), replacement.token), 401);
  assert.equal(await post(sessionEvent(), reissued.token), 204);
  // Revocation removes the revision's grant whatever token the caller last saw.
  await state.removeGatewayRuntimeGrant(replacement.grant);
  assert.equal(await post(sessionEvent(), reissued.token), 401);
  assert.equal(await post(sessionEvent(), other.token), 204);

  return {
    end: historicalEnd,
    sessionEventId: replayRows.rows[0].id as string,
    turnEventId: oldTurnRows.rows[0]!.id,
    toolLinkEventId,
    linkedTurnEventId: linkedEvent.id,
    unlinkedTurnEventId: unlinkedEvent.id,
  };
}
