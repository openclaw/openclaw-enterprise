import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import type { AgentAuditPage, AgentRevision } from "@openclaw-enterprise/contracts";
import type pg from "pg";

import { OPENSHELL_AUDIT_BYTES } from "../../apps/controller/src/http/openshell-network-audit.ts";
import type { startGatewayRuntimeAuditListener } from "../../apps/controller/src/http/runtime-audit.ts";
import { runtimeAuditReplayVerifier } from "../../packages/audit/src/index.ts";
import { ScopeViolationError, type PostgresPlatformState } from "../../packages/occ/src/index.ts";
import { waitUntil } from "../helpers/wait-for.ts";
import { waitForLockWaiter } from "../helpers/postgres-locks.ts";
import { readAllAuditEvents } from "../helpers/runtime-audit-harness.ts";

type App = Parameters<typeof startGatewayRuntimeAuditListener>[0];
type Post = (
  event: unknown,
  token: string,
  source?: string,
  path?: string,
  extraHeaders?: Record<string, string>,
) => Promise<number | undefined>;
type PostResponse = (
  event: unknown,
  token: string,
  source?: string,
  path?: string,
) => Promise<{
  status: number | undefined;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}>;

const require = createRequire(new URL("../../apps/controller/package.json", import.meta.url));
const { loadSync } = require("@grpc/proto-loader");
const schema = new URL("../fixtures/otlp-audit-logs.proto", import.meta.url);
const { serialize } = loadSync(fileURLToPath(schema), { keepCase: true })[
  "opentelemetry.proto.collector.logs.v1.ExportLogsServiceRequest"
] as { serialize(body: object): Buffer };
const token = randomBytes(32).toString("base64url");
export const openShellAuditHeaders = `authorization=Bearer ${token}\n`;
const route = "/internal/openshell-audit/v1/logs";

const strAttr = (key: string, value: string) => ({ key, value: { string_value: value } });

function otlpEnvelope(sandboxId: string, logRecords: object[]): Buffer {
  return serialize({
    resource_logs: [
      {
        resource: {
          attributes: [
            strAttr("service.name", "openshell-supervisor"),
            strAttr("openshell.sandbox.id", sandboxId),
          ],
        },
        scope_logs: [{ scope: { name: "openshell.ocsf" }, log_records: logRecords }],
      },
    ],
  });
}

function decisionRecord(
  sandboxId: string,
  uid: string,
  actionId: number,
  containerId = sandboxId,
  classUid: 4001 | 4002 = 4001,
  dispositionId = actionId,
) {
  const body = {
    metadata: { uid, version: "1.8.0", product: { name: "OpenShell Sandbox Supervisor" } },
    class_uid: classUid,
    action_id: actionId,
    disposition_id: dispositionId,
    device: { container: { uid: containerId } },
    time: Date.now(),
    dst_endpoint: { domain: "private.example.invalid" },
    message: "private network details",
  };
  return {
    attributes: [
      strAttr("openshell.sandbox.id", sandboxId),
      strAttr("ocsf.metadata.uid", uid),
      { key: "ocsf.class_uid", value: { int_value: classUid } },
    ],
    body: { string_value: JSON.stringify(body) },
  };
}

function lossRecord(dropped: number, since = 1_764_633_600_000) {
  return {
    event_name: "openshell.ocsf.gap",
    body: { string_value: `OCSF log records dropped before export: ${dropped}` },
    attributes: [
      { key: "openshell.ocsf.gap.dropped", value: { int_value: dropped } },
      { key: "openshell.ocsf.gap.since_unix_ms", value: { int_value: since } },
    ],
  };
}

const batch = (
  sandboxId: string,
  uid: string,
  actionId: number,
  containerId = sandboxId,
  classUid: 4001 | 4002 = 4001,
  dispositionId = actionId,
) =>
  otlpEnvelope(sandboxId, [
    decisionRecord(sandboxId, uid, actionId, containerId, classUid, dispositionId),
  ]);

export async function checkSandboxAudit(
  app: App,
  pool: pg.Pool,
  state: PostgresPlatformState,
  revision: AgentRevision,
  credential: {
    token: string;
    grant: Parameters<PostgresPlatformState["removeGatewayRuntimeGrant"]>[0];
  },
  endpoint: string,
  post: Post,
  postResponse: PostResponse,
  readPage: (cursor?: string) => Promise<AgentAuditPage>,
  warnings: () => readonly Readonly<Record<string, unknown>>[],
) {
  // Lost decisions must leave an API log line: OpenShell retries a refused batch, then drops it.
  const matchingWarnings = (fields: Readonly<Record<string, unknown>>) =>
    warnings().filter((entry) =>
      Object.entries(fields).every(([key, value]) => entry[key] === value),
    );
  const warned = (fields: Readonly<Record<string, unknown>>) => {
    const found = matchingWarnings(fields);
    assert.equal(found.length, 1, JSON.stringify(fields));
    // Counts, IDs and reason codes only: no OCSF record contents.
    assert.ok(!JSON.stringify(found).includes("private"));
  };
  const sandboxId = randomUUID();
  const next = randomUUID();
  const third = randomUUID();
  const batchSandbox = randomUUID();
  const uid = randomUUID();
  const deny = batch(sandboxId, uid, 2);
  const send = (payload: Buffer, bearer = token) => post(payload, bearer, "openshell", route);
  const read = async () =>
    (await readAllAuditEvents(readPage)).filter(
      (
        event,
      ): event is Extract<
        AgentAuditPage["events"][number],
        { event: "runtime_activity"; details: { runtimeSource: "openshell" } }
      > => event.event === "runtime_activity" && event.details.runtimeSource === "openshell",
    );
  const action = "openclaw.runtime.policy.decided";
  const details = { policy: "network_policy", decision: "deny", sandboxId };

  // Public listener must never mount /internal/openshell-audit/v1/logs.
  const publicHeaders = {
    "content-type": "application/x-protobuf",
    authorization: `Bearer ${token}`,
  };
  assert.equal(
    (await app.inject({ method: "POST", url: route, headers: publicHeaders, payload: deny }))
      .statusCode,
    404,
  );
  assert.equal(
    (
      await app.inject({
        method: "POST",
        url: route,
        headers: publicHeaders,
        payload: Buffer.alloc(128 * 1024),
      })
    ).statusCode,
    413,
  );

  // Non-UUID sandbox IDs (including uppercase UUIDs) fail closed with ScopeViolationError.
  for (const invalidSandboxId of ["sandbox-fixture", sandboxId.toUpperCase()]) {
    await assert.rejects(
      state.bindSandboxRuntimeAudit(revision, invalidSandboxId),
      ScopeViolationError,
    );
    await assert.rejects(
      state.appendSandboxRuntimeAudit(invalidSandboxId, () => []),
      ScopeViolationError,
    );
  }

  // Unbound batches produce no Agent row and suppress records_dropped warnings.
  assert.equal(
    await send(otlpEnvelope(sandboxId, [decisionRecord(sandboxId, uid, 2), lossRecord(5)])),
    200,
  );
  assert.deepEqual(await read(), []);
  warned({ event: "openshell_audit.sandbox_unbound", sandboxId, records: 1 });
  assert.equal(
    matchingWarnings({ event: "openshell_audit.records_dropped", sandboxId }).length,
    0,
    "records_dropped must be suppressed for an unbound Sandbox",
  );

  // Concurrent idempotent bindSandboxRuntimeAudit succeeds on both callers.
  assert.deepEqual(
    await Promise.all([
      state.bindSandboxRuntimeAudit(revision, sandboxId),
      state.bindSandboxRuntimeAudit(revision, sandboxId),
    ]),
    [true, true],
  );

  // Auth, content-type (custom 415 message), decoder rejection, and body-size enforcement.
  assert.equal(await send(deny, credential.token), 401);
  warned({ event: "openshell_audit.batch_rejected", status: 401, reason: "unauthenticated" });
  const wrongType = await postResponse({ wrong: "json" }, token, "openshell", route);
  assert.equal(wrongType.status, 415);
  assert.equal(JSON.parse(wrongType.body).error.code, "UNSUPPORTED_MEDIA_TYPE");
  assert.equal(
    JSON.parse(wrongType.body).error.message,
    "Requests must use application/x-protobuf.",
  );
  warned({
    event: "openshell_audit.batch_rejected",
    status: 415,
    reason: "UNSUPPORTED_MEDIA_TYPE",
  });
  assert.equal(
    await post(
      { action, eventId: uid, occurredAt: new Date().toISOString(), ...details },
      credential.token,
      "openclaw",
    ),
    400,
  );
  // Exhaustive synchronous decoder / DoS corpus lives in tests/conformance/audit.test.ts.
  assert.equal(await send(batch(sandboxId, uid, 2, next)), 400);
  warned({ status: 400, reason: "invalid_record", records: 1, sandboxId });
  assert.equal(await send(Buffer.from([0xff])), 400);
  warned({ status: 400, reason: "undecodable" });
  assert.equal(
    await post(Buffer.alloc(0), token, "openshell", route, {
      "content-length": String(OPENSHELL_AUDIT_BYTES + 64),
    }),
    413,
  );
  warned({
    event: "openshell_audit.batch_rejected",
    status: 413,
    reason: "PAYLOAD_TOO_LARGE",
  });

  // Idempotent delivery, conflict detection, and bound loss reports.
  assert.equal(await send(deny), 200);
  assert.equal(await send(deny), 200);
  assert.equal(await send(batch(sandboxId, uid, 1)), 409);
  warned({ status: 409, reason: "RESOURCE_CONFLICT", records: 1, sandboxId });

  assert.equal(await send(otlpEnvelope(sandboxId, [lossRecord(7)])), 200);
  warned({
    event: "openshell_audit.records_dropped",
    sandboxId,
    dropped: 7,
    since: "2025-12-02T00:00:00.000Z",
  });
  // OCSF HTTP Activity (4002): allow (1/1) and Rejected deny (2/25).
  assert.equal(await send(batch(sandboxId, randomUUID(), 1, sandboxId, 4002, 1)), 200);
  assert.equal(await send(batch(sandboxId, randomUUID(), 2, sandboxId, 4002, 25)), 200);
  const initialEvents = await read();
  assert.deepEqual(initialEvents.map((entry) => [entry.outcome, entry.details.decision]).sort(), [
    ["denied", "deny"],
    ["denied", "deny"],
    ["success", "allow"],
  ]);

  // Rotating a revision's Gateway grant Secret preserves sandbox_runtime_audit_bindings.
  const rotatedToken = randomBytes(32).toString("base64url");
  const rotatedGrant = {
    ...credential.grant,
    tokenDigest: createHash("sha256").update(rotatedToken).digest("hex"),
  };
  await state.registerGatewayRuntimeGrant(rotatedGrant, {
    endpoint,
    replayVerifier: runtimeAuditReplayVerifier(rotatedToken),
  });
  const afterRotationUid = randomUUID();
  assert.equal(await send(batch(sandboxId, afterRotationUid, 1)), 200);
  assert.equal(
    matchingWarnings({ event: "openshell_audit.sandbox_unbound", sandboxId }).length,
    1,
    "grant rotation must preserve the active sandbox binding",
  );
  assert.equal((await read()).length, 4);

  // Stall a valid export on its Sandbox binding: concurrent export returns 503 receiver_busy,
  // while synchronous Gateway admission and reads stay responsive.
  {
    const holder = await pool.connect();
    let pending: ReturnType<typeof send> | undefined;
    try {
      await holder.query("BEGIN");
      const locked = await holder.query<{ pid: number }>(
        "SELECT pg_backend_pid() AS pid FROM occ.sandbox_runtime_audit_bindings WHERE sandbox_id = $1 FOR UPDATE",
        [sandboxId],
      );
      pending = send(deny);
      void pending.catch(() => {});
      await waitForLockWaiter(pool, locked.rows[0]!.pid, "OpenShell audit binding");
      const [exportStatus, admissionStatus] = await Promise.all([
        send(Buffer.from([0xff])),
        post(
          {
            action: "openclaw.runtime.tool_attempt.admitted",
            eventId: randomUUID(),
            occurredAt: new Date().toISOString(),
            sessionId: randomUUID(),
            turnId: randomUUID(),
            toolCallId: randomUUID(),
            toolName: "exec",
            attemptId: randomUUID(),
            observedBy: "gateway_hook",
          },
          rotatedToken,
          "openclaw",
        ),
        readPage(),
      ]);
      assert.equal(exportStatus, 503);
      assert.equal(admissionStatus, 204);
      warned({ status: 503, reason: "receiver_busy" });
    } finally {
      await holder.query("ROLLBACK").finally(() => holder.release());
      await Promise.allSettled([pending]);
    }
    assert.equal(await pending, 200);
  }

  // Replaced Sandbox loses authority before the new supervisor reports.
  await state.bindSandboxRuntimeAudit(revision, next);
  assert.equal(await send(batch(sandboxId, randomUUID(), 2)), 200);

  // agents -> grants -> bindings lock hierarchy:
  // 1) An append waiting on occ.agents FOR SHARE leaves sandbox_runtime_audit_bindings unlocked,
  //    then rechecks and commits against a replacement binding created by the lock holder.
  {
    const holder = await pool.connect();
    let pending: ReturnType<typeof send> | undefined;
    let committed = false;
    try {
      await holder.query("BEGIN");
      const locked = await holder.query<{ pid: number }>(
        "SELECT pg_backend_pid() AS pid FROM occ.agents WHERE namespace_id = $1 AND id = $2 FOR NO KEY UPDATE",
        [revision.namespaceId, revision.agentId],
      );
      pending = send(batch(next, randomUUID(), 1));
      void pending.catch(() => {});
      await waitForLockWaiter(pool, locked.rows[0]!.pid, "Sandbox audit append");
      await holder.query(
        "SELECT 1 FROM occ.sandbox_runtime_audit_bindings WHERE sandbox_id = $1 FOR UPDATE NOWAIT",
        [next],
      );
      await holder.query(
        "DELETE FROM occ.sandbox_runtime_audit_bindings WHERE (namespace_id, agent_id, revision_id) = ($1, $2, $3)",
        [revision.namespaceId, revision.agentId, revision.id],
      );
      await holder.query(
        "INSERT INTO occ.sandbox_runtime_audit_bindings (namespace_id, agent_id, revision_id, sandbox_id) VALUES ($1, $2, $3, $4)",
        [revision.namespaceId, revision.agentId, revision.id, next],
      );
      await holder.query("COMMIT");
      committed = true;
    } finally {
      if (!committed) {
        await holder.query("ROLLBACK").catch(() => {});
      }
      holder.release();
      await Promise.allSettled([pending]);
    }
    assert.equal(await pending, 200);
  }

  // 2) unbindSandboxRuntimeAudit acquires occ.agents FOR NO KEY UPDATE before touching bindings.
  {
    const holder = await pool.connect();
    let unbind: Promise<void> | undefined;
    try {
      await holder.query("BEGIN");
      const locked = await holder.query<{ pid: number }>(
        "SELECT pg_backend_pid() AS pid FROM occ.agents WHERE namespace_id = $1 AND id = $2 FOR NO KEY UPDATE",
        [revision.namespaceId, revision.agentId],
      );
      unbind = state.unbindSandboxRuntimeAudit(revision);
      void unbind.catch(() => {});
      await waitForLockWaiter(pool, locked.rows[0]!.pid, "Sandbox audit unbind", {
        queryLike: "SELECT id FROM occ.agents%FOR NO KEY UPDATE%",
      });
    } finally {
      await holder.query("ROLLBACK").finally(() => holder.release());
      await Promise.allSettled([unbind]);
    }
    await unbind;
  }

  // Unbinding stops attributing Sandbox decisions without removing the Gateway grant.
  assert.equal(await state.bindSandboxRuntimeAudit(revision, third), true);
  assert.equal(await send(batch(third, randomUUID(), 2)), 200);
  await state.unbindSandboxRuntimeAudit(revision);
  assert.equal(await send(batch(third, randomUUID(), 1)), 200);

  // 100-record batched appendSandboxRuntimeAudit (unnest): full insert, partial duplicates, atomic conflict rollback.
  assert.equal(await state.bindSandboxRuntimeAudit(revision, batchSandbox), true);
  const batchUids = Array.from({ length: 100 }, () => randomUUID());
  const batchCount = async () =>
    Number(
      (
        await pool.query<{ total: number }>(
          `SELECT count(*)::int AS total FROM occ.audit_events
           WHERE kind = 'runtime_activity' AND details->>'sandboxId' = $1`,
          [batchSandbox],
        )
      ).rows[0]?.total,
    );
  const batchRecords = batchUids.map((id, i) =>
    decisionRecord(batchSandbox, id, i % 2 === 0 ? 1 : 2),
  );
  assert.equal(await send(otlpEnvelope(batchSandbox, batchRecords)), 200);
  assert.equal(await batchCount(), 100);
  // Partial duplicate replay + 1 fresh record adds exactly 1 row.
  const extraUid = randomUUID();
  assert.equal(
    await send(
      otlpEnvelope(batchSandbox, [
        batchRecords[0]!,
        batchRecords[1]!,
        decisionRecord(batchSandbox, extraUid, 2),
      ]),
    ),
    200,
  );
  assert.equal(await batchCount(), 101);
  // Conflicting eventId alongside a fresh record returns 409 and rolls back the entire batch.
  assert.equal(
    await send(
      otlpEnvelope(batchSandbox, [
        decisionRecord(batchSandbox, randomUUID(), 1),
        decisionRecord(batchSandbox, batchUids[0]!, 2),
      ]),
    ),
    409,
  );
  assert.equal(await batchCount(), 101);

  // Removing the Gateway grant cascades to the Sandbox binding and prevents rebinding.
  await state.bindSandboxRuntimeAudit(revision, next);
  await state.removeGatewayRuntimeGrant(credential.grant);
  assert.equal(await send(batch(next, randomUUID(), 2)), 200);
  warned({ event: "openshell_audit.sandbox_unbound", sandboxId: next, records: 1 });
  assert.equal(await state.bindSandboxRuntimeAudit(revision, next), false);

  const events = await read();
  assert.equal(events.filter((e) => e.details.sandboxId === batchSandbox).length, 101);
  assert.equal(events.filter((e) => e.details.sandboxId === sandboxId).length, 4);
  const nextEvents = events.filter((e) => e.details.sandboxId === next);
  assert.equal(nextEvents.length, 1);
  assert.equal(nextEvents[0]?.outcome, "success");
  const thirdEvents = events.filter((e) => e.details.sandboxId === third);
  assert.equal(thirdEvents.length, 1);
  assert.equal(thirdEvents[0]?.outcome, "denied");
}

// OpenShell network decisions follow Sandbox traffic, so they stop at 75 % of the shared audit
// storage limit. Gateway rows stop at 90 %, and repository and egress send receipts only at 100 %.
export async function checkOpenShellHeadroom(input: {
  pool: pg.Pool;
  state: PostgresPlatformState;
  revision: AgentRevision;
  startCapped: (
    maxBytes: bigint,
  ) => Promise<{ post: Post; postResponse: PostResponse; pool: pg.Pool }>;
  post: Post;
  gateway: { token: string; event: () => unknown };
  warnings: () => readonly Readonly<Record<string, unknown>>[];
}) {
  const { pool, state, revision } = input;
  const sandboxId = randomUUID();
  assert.equal(await state.bindSandboxRuntimeAudit(revision, sandboxId), true);
  const stored = async (id: string) =>
    (
      await pool.query(
        `SELECT 1 FROM occ.audit_events
         WHERE kind = 'runtime_activity' AND details->>'sandboxId' = $1`,
        [id],
      )
    ).rowCount;
  const used = await pool.query<{ size: string }>(
    "SELECT pg_total_relation_size('occ.audit_events')::text AS size",
  );
  const capped = await input.startCapped((BigInt(used.rows[0]!.size) * 5n) / 4n);
  // Pair the decision with a loss report so we verify records_dropped is suppressed on 503.
  const decisionWithLoss = otlpEnvelope(sandboxId, [
    decisionRecord(sandboxId, randomUUID(), 2),
    lossRecord(3),
  ]);
  assert.equal(await capped.post(decisionWithLoss, token, "openshell", route), 503);
  assert.equal(await stored(sandboxId), 0);
  const refused = input
    .warnings()
    .filter(
      (entry) =>
        entry.event === "openshell_audit.batch_rejected" &&
        entry.sandboxId === sandboxId &&
        entry.status === 503,
    );
  assert.deepEqual(
    refused.map((entry) => [entry.reason, entry.records]),
    [["AUDIT_HEADROOM_EXCEEDED", 2]],
  );
  const droppedLogs = () =>
    input
      .warnings()
      .filter(
        (entry) =>
          entry.event === "openshell_audit.records_dropped" && entry.sandboxId === sandboxId,
      );
  assert.equal(droppedLogs().length, 0, "records_dropped must be suppressed on 503 failure");

  // The same table still admits a Gateway row and a repository send receipt.
  assert.equal(await capped.post(input.gateway.event(), input.gateway.token), 204);
  const installation = await state.loadInstallation();
  assert.ok(installation);
  const receiptId = randomUUID();
  state.observeReceiptAuthorization(
    {
      installationId: installation.id,
      namespaceId: revision.namespaceId,
      agentId: revision.agentId,
      revisionId: revision.id,
    },
    { policy: "repository_send", receiptId },
  );
  await waitUntil(
    "the receipt observation to reach PostgreSQL",
    async () =>
      (
        await pool.query(
          "SELECT 1 FROM occ.audit_events WHERE kind = 'runtime_activity' AND details->>'receiptId' = $1",
          [receiptId],
        )
      ).rowCount === 1,
  );
  // Retrying below the tier persists the decision and emits records_dropped once.
  assert.equal(await input.post(decisionWithLoss, token, "openshell", route), 200);
  assert.equal(await stored(sandboxId), 1);
  assert.equal(droppedLogs().length, 1);
  assert.equal(droppedLogs()[0]?.dropped, 3);

  // Per-receiver rate limiter (burst 60, 30/s): exercise on the isolated capped listener.
  const emptyBatch = Buffer.alloc(0);
  let limited: Awaited<ReturnType<PostResponse>> | undefined;
  for (let i = 0; i < 80; i += 1) {
    const reply = await capped.postResponse(emptyBatch, token, "openshell", route);
    if (reply.status === 429) {
      limited = reply;
      break;
    }
    assert.equal(reply.status, 200);
  }
  assert.ok(limited, "expected OpenShell audit rate limiter to answer 429 after burst 60");
  assert.equal(JSON.parse(limited.body).error.code, "RATE_LIMITED");
  const retryAfter = Number(limited.headers["retry-after"]);
  assert.ok(Number.isFinite(retryAfter) && retryAfter >= 1);
  assert.ok(
    input
      .warnings()
      .some(
        (entry) =>
          entry.event === "openshell_audit.batch_rejected" &&
          entry.status === 429 &&
          entry.reason === "RATE_LIMITED",
      ),
  );
  await state.unbindSandboxRuntimeAudit(revision);
}
