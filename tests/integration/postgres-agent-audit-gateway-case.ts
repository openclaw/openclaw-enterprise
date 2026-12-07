import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import fs from "node:fs/promises";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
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
import type { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { withPool } from "../helpers/postgres-database.mjs";
import { waitForLockWaiter } from "../helpers/postgres-locks.ts";
import { checkManagedMcpAudit } from "./postgres-agent-audit-mcp-case.ts";
import {
  assertWithheld,
  publishForRead,
  retire,
  withoutSegment,
} from "./postgres-agent-audit-parquet-case.ts";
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
  return {
    post,
    postResponse,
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
    inject: Awaited<ReturnType<typeof createPostgresAgentApp>>["inject"];
    directory: string;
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
  const { post, postResponse, ca, endpoint } = await startListener(t, app);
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
  const finishedAt = new Date(Date.now() - 1000).toISOString();
  const completionIdHash = createHash("sha256")
    .update(`audit-chat-completion-v1:${turn.turnId}`)
    .digest("hex");
  const terminal = new AuditEventFactory({ clock: () => finishedAt }).create({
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
  await state.auditSink.append(unmatched);
  const unmatchedEvent = (await input.readPage(revision.agentId)).events.find(
    (entry) => entry.id === unmatched.id,
  );
  assert.ok(unmatchedEvent?.event === "http_chat");
  assert.equal(unmatchedEvent.completionIdHash, unmatchedHash);
  assert.equal(unmatchedEvent.turnId, undefined);
  await state.auditSink.append(terminal);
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
    occurredAt: new Date(Date.parse(finishedAt) + 1).toISOString(),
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
  await checkOpenShellHeadroom({
    pool,
    state,
    revision: { ...revision, id: replacementId },
    startCapped: async (maxBytes) => {
      const capped = await input.startCappedApp(maxBytes);
      const listener = await startListener(t, capped.app);
      return { post: listener.post, postResponse: listener.postResponse, pool: capped.pool };
    },
    post,
    gateway: {
      token: replacement.token,
      event: () => ({ ...envelope(), ...session, action: "openclaw.runtime.session.started" }),
    },
    warnings: input.warnings,
  });

  // Gateway rows stop at 90 % of the shared audit storage limit. Size the limit so the
  // table is already past 90 % but below the limit: the Gateway row is refused with a
  // status it retries, and a Control Plane covered row still fits.
  const used = await pool.query<{ size: string }>(
    "SELECT pg_total_relation_size('occ.audit_events')::text AS size",
  );
  const capped = await input.startCappedApp((BigInt(used.rows[0]!.size) * 10n) / 9n);
  const cappedReceiver = await startListener(t, capped.app);
  const refused = { ...envelope(), ...session, action: "openclaw.runtime.session.started" };
  assert.equal(await cappedReceiver.post(refused, replacement.token), 503);
  const headroomChat = { ...terminal, id: `aud_${randomUUID()}`, requestId: `req_${randomUUID()}` };
  await capped.state.auditSink.append(headroomChat);
  assert.equal(
    (await pool.query("SELECT 1 FROM occ.audit_events WHERE id = $1", [headroomChat.id])).rowCount,
    1,
  );
  // The refused event is intact and stores normally under the default limit.
  assert.equal(await post(refused, replacement.token), 204);

  // Publish after the concurrent Sandbox read. That case needs a single SQL snapshot.
  // The turn is outside the entire page window (including lookahead), but
  // inside the correlation interval. Only the turn has a file binding.
  const path = `/namespaces/${revision.namespaceId}/agents/${revision.agentId}/audit-events`;
  const windowPage = () => input.inject("GET", `${path}?end=${finishedAt}&limit=100`);
  const chat = async () => {
    const reply = await windowPage();
    assert.equal(reply.statusCode, 200, reply.body);
    const { events }: AgentAuditPage = reply.json().data;
    const event = events.find((entry) => entry.id === terminal.id);
    assert.ok(event?.event === "http_chat");
    return event;
  };
  assert.equal((await chat()).turnId, turn.turnId);
  const scope = {
    installationId: installation.id,
    namespaceId: revision.namespaceId,
    agentId: revision.agentId,
  };
  const { segment } = await publishForRead(input, scope, [unlinkedEvent.id]);
  assert.equal((await chat()).turnId, turn.turnId);
  const completion = {
    ...unlinked,
    eventId: randomUUID(),
    action: "openclaw.runtime.turn.completed",
    outcome: "succeeded",
  };
  await withoutSegment(segment, async () => {
    await t.test("a missing off-page turn blocks disclosure of its ID", async () => {
      await assertWithheld(pool, await windowPage());
    });
    // Another observation of the same turn must not mask the missing file.
    assert.equal(await post(completion, replacement.token), 204);
    await t.test("an unbound completion cannot replace a published start", async () => {
      await assertWithheld(pool, await windowPage());
    });
    // An unavailable match still counts against uniqueness. Neither session
    // supplies a turn ID now, so this page no longer needs the file.
    const ambiguous = { ...unlinked, eventId: randomUUID(), sessionId: randomUUID() };
    assert.equal(await post(ambiguous, replacement.token), 204);
    assert.equal((await chat()).turnId, undefined);
  });

  await t.test(
    "only distinct published events outside the selection consume the extra read limit",
    async (child) => {
      // Copy the accepted completion into an isolated historical window to
      // exercise the limit without sending a burst of duplicate observations.
      const at = "2021-01-02T00:00:00.000Z";
      const next = "2021-01-02T00:00:00.001Z";
      const ids = Array.from({ length: 101 }, () => `aud_${randomUUID()}`);
      const copies = await pool.query(
        `INSERT INTO occ.audit_events
         (id, occurred_at, kind, actor_id, action, namespace_id, resource_kind, resource_id, outcome, details)
       SELECT copy.id, $1::timestamptz + copy.offset_ms * interval '1 millisecond',
              kind, actor_id, action, namespace_id, resource_kind, resource_id, outcome, details
       FROM occ.audit_events CROSS JOIN unnest($2::text[]) WITH ORDINALITY AS copy(id, offset_ms)
       WHERE namespace_id=$3 AND resource_id=$4 AND action=$5 AND details->>'agentRevisionId'=$6
         AND details->>'sessionId'=$7 AND details->>'turnId'=$8`,
        [
          at,
          ids,
          revision.namespaceId,
          revision.agentId,
          completion.action,
          replacementId,
          session.sessionId,
          turn.turnId,
        ],
      );
      assert.equal(copies.rowCount, ids.length);
      const id = `aud_${randomUUID()}`;
      await state.auditSink.append({
        ...terminal,
        id,
        occurredAt: at,
        requestId: `req_${randomUUID()}`,
        details: { ...terminal.details, startedAt: at, finishedAt: at },
      });
      const read = (end: string) => input.inject("GET", `${path}?end=${end}&limit=2`);
      const expectTurn = async (end: string) => {
        const response = await read(end);
        assert.equal(response.statusCode, 200, response.body);
        const { events, nextCursor }: AgentAuditPage = response.json().data;
        assert.deepEqual(
          events.map((entry) => entry.id),
          end === at ? [id] : [ids[0], id],
        );
        assert.equal(nextCursor, null);
        const event = events.find((entry) => entry.id === id);
        assert.ok(event?.event === "http_chat");
        assert.equal(event.turnId, turn.turnId);
      };
      await expectTurn(at);
      const { batch, segment: completions } = await publishForRead(input, scope, ids.slice(1));
      await expectTurn(at);
      await publishForRead(input, scope, [ids[0]!]);
      await assertWithheld(pool, await read(at));
      // Bringing one observation onto the page leaves exactly 100 extra IDs.
      const opens = child.mock.method(fs, "open");
      try {
        await expectTurn(next);
        assert.equal(
          opens.mock.calls.filter(({ arguments: [file] }) => file === completions).length,
          1,
        );
      } finally {
        opens.mock.restore();
      }
      await retire(migrationUrl, batch);
      await assertWithheld(pool, await read(next));
    },
  );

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
