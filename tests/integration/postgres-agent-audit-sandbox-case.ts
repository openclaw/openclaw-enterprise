import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import type { AgentAuditPage, AgentRevision } from "@openclaw-enterprise/contracts";
import type pg from "pg";

import { OPENSHELL_AUDIT_BYTES } from "../../apps/controller/src/http/openshell-network-audit.ts";
import type { startGatewayRuntimeAuditListener } from "../../apps/controller/src/http/runtime-audit.ts";
import {
  appendReceiptAuthorization,
  type PostgresPlatformState,
} from "../../packages/occ/src/index.ts";
import { waitForLockWaiter } from "../helpers/postgres-locks.ts";

type App = Parameters<typeof startGatewayRuntimeAuditListener>[0];

const require = createRequire(new URL("../../apps/controller/package.json", import.meta.url));
const { loadSync } = require("@grpc/proto-loader");
const schema = new URL(
  "../../apps/controller/src/http/proto/otlp-audit-logs.proto",
  import.meta.url,
);
const { serialize } = loadSync(fileURLToPath(schema), { keepCase: true })[
  "opentelemetry.proto.collector.logs.v1.ExportLogsServiceRequest"
] as { serialize(body: object): Buffer };
const token = randomBytes(32).toString("base64url");
export const openShellAuditHeaders = `authorization=Bearer ${token}\n`;
const route = "/internal/openshell-audit/v1/logs";

function encodeVarint(value: number): Buffer {
  const bytes: number[] = [];
  let remaining = value >>> 0;
  while (remaining >= 0x80) {
    bytes.push((remaining & 0x7f) | 0x80);
    remaining >>>= 7;
  }
  bytes.push(remaining);
  return Buffer.from(bytes);
}

function fieldBytes(fieldNumber: number, payload: Buffer): Buffer {
  return Buffer.concat([
    encodeVarint((fieldNumber << 3) | 2),
    encodeVarint(payload.length),
    payload,
  ]);
}

function fieldString(fieldNumber: number, value: string): Buffer {
  return fieldBytes(fieldNumber, Buffer.from(value, "utf8"));
}

function fieldVarint(fieldNumber: number, value: number): Buffer {
  return Buffer.concat([encodeVarint((fieldNumber << 3) | 0), encodeVarint(value)]);
}

function fieldFixed64(fieldNumber: number, value: bigint): Buffer {
  const out = Buffer.alloc(8);
  out.writeBigUInt64LE(value);
  return Buffer.concat([encodeVarint((fieldNumber << 3) | 1), out]);
}

// Hand-encoded OTLP v1 wire payload independent of otlp-audit-logs.proto, including unknown
// OTLP fields (time_unix_nano=1, event_name=12, bool_value=2, schema_url=3) to prove skipping.
function rawOtlpBatch(
  sandboxId: string,
  uid: string,
  actionId: number,
  classUid: 4001 | 4002,
  dispositionId = actionId,
) {
  const anyString = (value: string) => fieldString(1, value);
  const anyBool = (value: boolean) => fieldVarint(2, value ? 1 : 0);
  const anyInt = (value: number) => fieldVarint(3, value);
  const kv = (key: string, value: Buffer) =>
    Buffer.concat([fieldString(1, key), fieldBytes(2, value)]);
  const body = {
    metadata: { uid, version: "1.8.0", product: { name: "OpenShell Sandbox Supervisor" } },
    class_uid: classUid,
    action_id: actionId,
    disposition_id: dispositionId,
    device: { container: { uid: sandboxId } },
    time: Date.now(),
    http_request: { url: { hostname: "private.example.invalid" } },
    message: "private http details",
  };
  const resource = Buffer.concat([
    fieldBytes(1, kv("service.name", anyString("openshell-supervisor"))),
    fieldBytes(1, kv("openshell.sandbox.id", anyString(sandboxId))),
    fieldBytes(1, kv("openshell.unknown_flag", anyBool(true))),
  ]);
  const scope = Buffer.concat([fieldString(1, "openshell.ocsf"), fieldString(2, "1.8.0")]);
  const record = Buffer.concat([
    fieldFixed64(1, BigInt(Date.now()) * 1_000_000n),
    fieldBytes(5, anyString(JSON.stringify(body))),
    fieldBytes(6, kv("openshell.sandbox.id", anyString(sandboxId))),
    fieldBytes(6, kv("ocsf.metadata.uid", anyString(uid))),
    fieldBytes(6, kv("ocsf.class_uid", anyInt(classUid))),
    fieldBytes(6, kv("ocsf.extra_bool", anyBool(true))),
    fieldString(12, "openshell.network.decision"),
  ]);
  const scopeLogs = Buffer.concat([fieldBytes(1, scope), fieldBytes(2, record)]);
  const resourceLogs = Buffer.concat([
    fieldBytes(1, resource),
    fieldBytes(2, scopeLogs),
    fieldString(3, "https://opentelemetry.io/schemas/1.26.0"),
  ]);
  return fieldBytes(1, resourceLogs);
}

// Wire fixture for the private receiver. local-first-agent-real exercises the stock exporter.
function batch(
  sandboxId: string,
  uid: string,
  actionId: number,
  containerId = sandboxId,
  classUid: 4001 | 4002 = 4001,
) {
  const str = (key: string, value: string) => ({ key, value: { string_value: value } });
  const sandbox = str("openshell.sandbox.id", sandboxId);
  const body = {
    metadata: { uid, version: "1.8.0", product: { name: "OpenShell Sandbox Supervisor" } },
    class_uid: classUid,
    action_id: actionId,
    disposition_id: actionId,
    device: { container: { uid: containerId } },
    time: Date.now(),
    dst_endpoint: { domain: "private.example.invalid" },
    message: "private network details",
  };
  const attributes = [
    sandbox,
    str("ocsf.metadata.uid", uid),
    { key: "ocsf.class_uid", value: { int_value: classUid } },
  ];
  return serialize({
    resource_logs: [
      {
        resource: { attributes: [str("service.name", "openshell-supervisor"), sandbox] },
        scope_logs: [
          {
            scope: { name: "openshell.ocsf" },
            log_records: [{ attributes, body: { string_value: JSON.stringify(body) } }],
          },
        ],
      },
    ],
  });
}

// OpenShell's loss report: no OCSF body, only the dropped count and the first loss time.
function lossReport(sandboxId: string, dropped: number) {
  const str = (key: string, value: string) => ({ key, value: { string_value: value } });
  return serialize({
    resource_logs: [
      {
        resource: {
          attributes: [
            str("service.name", "openshell-supervisor"),
            str("openshell.sandbox.id", sandboxId),
          ],
        },
        scope_logs: [
          {
            scope: { name: "openshell.ocsf" },
            log_records: [
              {
                event_name: "openshell.ocsf.gap",
                body: { string_value: `OCSF log records dropped before export: ${dropped}` },
                attributes: [
                  { key: "openshell.ocsf.gap.dropped", value: { int_value: dropped } },
                  {
                    key: "openshell.ocsf.gap.since_unix_ms",
                    value: { int_value: 1_764_633_600_000 },
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  });
}

function recordEntry(
  sandboxId: string,
  uid: string,
  bodyText: string,
  classUid: 4001 | 4002 = 4001,
) {
  const str = (key: string, value: string) => ({ key, value: { string_value: value } });
  return {
    attributes: [
      str("openshell.sandbox.id", sandboxId),
      str("ocsf.metadata.uid", uid),
      { key: "ocsf.class_uid", value: { int_value: classUid } },
    ],
    body: { string_value: bodyText },
  };
}

export async function checkSandboxAudit(
  app: App,
  pool: pg.Pool,
  state: PostgresPlatformState,
  revision: AgentRevision,
  credential: {
    token: string;
    grant: Parameters<PostgresPlatformState["removeGatewayRuntimeGrant"]>[0];
  },
  post: (
    event: unknown,
    token: string,
    source: string,
    path?: string,
  ) => Promise<number | undefined>,
  readPage: () => Promise<AgentAuditPage>,
  warnings: () => readonly Readonly<Record<string, unknown>>[],
) {
  // Lost decisions must leave an API log line: OpenShell retries a refused batch, then drops it.
  const warned = (fields: Readonly<Record<string, unknown>>) => {
    const found = warnings().filter((entry) =>
      Object.entries(fields).every(([key, value]) => entry[key] === value),
    );
    assert.equal(found.length, 1, JSON.stringify(fields));
    // Counts, IDs and reason codes only: no OCSF record contents.
    assert.ok(!JSON.stringify(found).includes("private"));
  };
  const sandboxId = randomUUID();
  const next = randomUUID();
  const third = randomUUID();
  const uid = randomUUID();
  const deny = batch(sandboxId, uid, 2);
  const send = (payload: Buffer, bearer = token) => post(payload, bearer, "openshell", route);
  const read = async () =>
    (await readPage()).events.filter(
      (
        event,
      ): event is Extract<
        AgentAuditPage["events"][number],
        { event: "runtime_activity"; details: { runtimeSource: "openshell" } }
      > => event.event === "runtime_activity" && event.details.runtimeSource === "openshell",
    );
  const action = "openclaw.runtime.policy.decided";
  const details = { policy: "network_policy", decision: "deny", sandboxId };

  // Public listener must never mount /internal/openshell-audit/v1/logs: small bodies return 404,
  // and bodies above the public 64 KiB limit (still below OPENSHELL_AUDIT_BYTES) hit the public
  // 413 limit identically to any unknown path instead of matching a 2 MiB private route.
  const publicSmall = await app.inject({
    method: "POST",
    url: route,
    headers: {
      "content-type": "application/x-protobuf",
      authorization: `Bearer ${token}`,
    },
    payload: deny,
  });
  assert.equal(publicSmall.statusCode, 404);
  const publicAboveDefaultLimit = await app.inject({
    method: "POST",
    url: route,
    headers: {
      "content-type": "application/x-protobuf",
      authorization: `Bearer ${token}`,
    },
    payload: Buffer.alloc(128 * 1024),
  });
  assert.equal(publicAboveDefaultLimit.statusCode, 413);

  // The exporter cannot pick an owner. Accepted, unrelated traffic produces no Agent row.
  assert.equal(await send(deny), 200);
  assert.deepEqual(await read(), []);
  warned({ event: "openshell_audit.sandbox_unbound", sandboxId, records: 1 });
  assert.equal(await state.bindSandboxRuntimeAudit(revision, sandboxId), true);
  // Rebinding the same Sandbox changes no row but still reports the binding.
  assert.equal(await state.bindSandboxRuntimeAudit(revision, sandboxId), true);
  assert.equal(await send(deny, credential.token), 401);
  warned({ event: "openshell_audit.batch_rejected", status: 401, reason: "unauthenticated" });
  assert.equal(
    await post(
      { action, eventId: uid, occurredAt: new Date().toISOString(), ...details },
      credential.token,
      "openclaw",
    ),
    400,
  );
  assert.equal(await send(batch(sandboxId, uid, 2, next)), 400);
  warned({ status: 400, reason: "invalid_record", records: 1, sandboxId });
  assert.equal(await send(Buffer.from([0xff])), 400);
  warned({ status: 400, reason: "undecodable" });
  // Fastify refuses an oversized private payload before the decoder. The loss
  // warning must still be visible without logging that payload.
  assert.equal(await send(Buffer.alloc(OPENSHELL_AUDIT_BYTES + 64)), 413);
  warned({
    event: "openshell_audit.batch_rejected",
    status: 413,
    reason: "PAYLOAD_TOO_LARGE",
  });

  // Non-object JSON OCSF bodies ("null", "[]", "123") must fail with 400 instead of silent 200.
  const str = (key: string, value: string) => ({ key, value: { string_value: value } });
  for (const invalidBody of ["null", "[]", "123"]) {
    const payload = serialize({
      resource_logs: [
        {
          resource: {
            attributes: [
              str("service.name", "openshell-supervisor"),
              str("openshell.sandbox.id", sandboxId),
            ],
          },
          scope_logs: [
            {
              scope: { name: "openshell.ocsf" },
              log_records: [recordEntry(sandboxId, randomUUID(), invalidBody)],
            },
          ],
        },
      ],
    });
    assert.equal(await send(payload), 400, `Expected 400 for non-object JSON body ${invalidBody}`);
  }

  // Batches exceeding 101 OTLP records must be rejected with 400.
  const tooManyRecords = serialize({
    resource_logs: [
      {
        resource: {
          attributes: [
            str("service.name", "openshell-supervisor"),
            str("openshell.sandbox.id", sandboxId),
          ],
        },
        scope_logs: [
          {
            scope: { name: "openshell.ocsf" },
            log_records: Array.from({ length: 102 }, () => ({
              attributes: [{ key: "ocsf.class_uid", value: { int_value: 9999 } }],
              body: { string_value: "{}" },
            })),
          },
        ],
      },
    ],
  });
  assert.equal(await send(tooManyRecords), 400);
  warned({ status: 400, reason: "too_many_records", records: 102 });

  // Multi-supervisor batches mixing two Sandbox IDs must be rejected with 400.
  const makeResourceLogs = (id: string) => {
    const eventUid = randomUUID();
    const body = JSON.stringify({
      metadata: {
        uid: eventUid,
        version: "1.8.0",
        product: { name: "OpenShell Sandbox Supervisor" },
      },
      class_uid: 4001,
      action_id: 2,
      disposition_id: 2,
      device: { container: { uid: id } },
      time: Date.now(),
    });
    return {
      resource: {
        attributes: [str("service.name", "openshell-supervisor"), str("openshell.sandbox.id", id)],
      },
      scope_logs: [
        {
          scope: { name: "openshell.ocsf" },
          log_records: [recordEntry(id, eventUid, body)],
        },
      ],
    };
  };
  assert.equal(
    await send(serialize({ resource_logs: [makeResourceLogs(sandboxId), makeResourceLogs(next)] })),
    400,
  );
  warned({ status: 400, reason: "mixed_supervisors", records: 2, sandboxId });

  assert.equal(await send(deny), 200);
  assert.equal(await send(deny), 200);
  assert.equal(await send(batch(sandboxId, uid, 1)), 409);
  warned({ status: 409, reason: "RESOURCE_CONFLICT", records: 1, sandboxId });

  // OpenShell reports records it dropped (full queue, failed retries) in its next batch.
  // OCC logs the count and stores no Agent row for it.
  assert.equal(await send(lossReport(sandboxId, 7)), 200);
  warned({
    event: "openshell_audit.records_dropped",
    sandboxId,
    dropped: 7,
    since: "2025-12-02T00:00:00.000Z",
  });
  const [entry] = await read();
  assert.ok(entry?.event === "runtime_activity");
  assert.deepEqual(
    [entry.action, entry.outcome, entry.details],
    [action, "denied", { ...details, agentRevisionId: revision.id, runtimeSource: "openshell" }],
  );

  // Hand-encoded OTLP v1 wire payload with unknown fields and OCSF HTTP Activity (4002).
  assert.equal(await send(rawOtlpBatch(sandboxId, randomUUID(), 1, 4002)), 200);
  const afterHttpActivity = await read();
  assert.equal(afterHttpActivity.length, 2);
  const httpAllowed = afterHttpActivity.find(
    (event) => event.outcome === "success" && event.details.sandboxId === sandboxId,
  );
  assert.ok(httpAllowed?.event === "runtime_activity");
  assert.deepEqual(httpAllowed.details, {
    ...details,
    decision: "allow",
    agentRevisionId: revision.id,
    runtimeSource: "openshell",
  });

  // The forward proxy refuses an unsupported scheme as Denied with disposition Rejected (25).
  // That is still a deny and must be recorded; only Denied/Blocked used to be kept.
  assert.equal(await send(rawOtlpBatch(sandboxId, randomUUID(), 2, 4002, 25)), 200);
  const rejected = (await read()).filter(
    (event) => event.outcome === "denied" && event.details.sandboxId === sandboxId,
  );
  assert.equal(rejected.length, 2);

  // Stall a valid export on its Sandbox binding. The lock leaves the Agent available
  // for the normal audit API and for synchronous admission of a Gateway tool call.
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
        // Invalid protobuf would return 400 if the busy receiver reached the decoder.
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
          credential.token,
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
    assert.equal(await send(deny), 200);
  }

  // A replaced Sandbox loses authority before the new supervisor reports.
  await state.bindSandboxRuntimeAudit(revision, next);
  assert.equal(await send(batch(sandboxId, randomUUID(), 2)), 200);

  // Re-enroll while the batch waits on its Agent. The append must leave the binding
  // unlocked, then see the replacement row so the decision below is actually saved.
  const holder = await pool.connect();
  let pending: ReturnType<typeof send> | undefined;
  try {
    await holder.query("BEGIN");
    const locked = await holder.query<{ pid: number }>(
      "SELECT pg_backend_pid() AS pid FROM occ.agents WHERE namespace_id = $1 AND id = $2 FOR NO KEY UPDATE",
      [revision.namespaceId, revision.agentId],
    );
    pending = send(batch(next, randomUUID(), 1));
    void pending.catch(() => {});
    await waitForLockWaiter(pool, locked.rows[0]!.pid, "Sandbox audit append");
    await pool.query(
      "SELECT 1 FROM occ.sandbox_runtime_audit_bindings WHERE sandbox_id = $1 FOR UPDATE NOWAIT",
      [next],
    );
    await state.unbindSandboxRuntimeAudit(revision);
    assert.equal(await state.bindSandboxRuntimeAudit(revision, next), true);
  } finally {
    await holder.query("ROLLBACK").finally(() => holder.release());
    await Promise.allSettled([pending]);
  }
  assert.equal(await pending, 200);

  // Unbinding the revision stops attributing further Sandbox decisions without removing its grant.
  await state.bindSandboxRuntimeAudit(revision, third);
  assert.equal(await send(batch(third, randomUUID(), 2)), 200);
  await state.unbindSandboxRuntimeAudit(revision);
  assert.equal(await send(batch(third, randomUUID(), 1)), 200);

  await state.bindSandboxRuntimeAudit(revision, next);
  await state.removeGatewayRuntimeGrant(credential.grant);
  assert.equal(await send(batch(next, randomUUID(), 2)), 200);
  warned({ event: "openshell_audit.sandbox_unbound", sandboxId: next, records: 1 });
  // Without a Gateway grant nothing can be bound; the worker logs this result.
  assert.equal(await state.bindSandboxRuntimeAudit(revision, next), false);
  const events = await read();
  assert.equal(events.length, 5);
  const allowedNext = events.find(
    (event) => event.outcome === "success" && event.details.sandboxId === next,
  );
  assert.ok(allowedNext?.event === "runtime_activity");
  assert.deepEqual(allowedNext.details, {
    ...details,
    sandboxId: next,
    decision: "allow",
    agentRevisionId: revision.id,
    runtimeSource: "openshell",
  });
  const thirdEvents = events.filter((event) => event.details.sandboxId === third);
  assert.equal(thirdEvents.length, 1);
  assert.equal(thirdEvents[0]?.outcome, "denied");
}

type Post = (
  event: unknown,
  token: string,
  source?: string,
  path?: string,
) => Promise<number | undefined>;

// OpenShell network decisions follow Sandbox traffic, so they stop at 75 % of the shared audit
// storage limit. Gateway rows stop at 90 %, and repository and egress send receipts, which
// authorize a send, only at the full limit. One busy Sandbox must not block every Agent's sends.
export async function checkOpenShellHeadroom(input: {
  pool: pg.Pool;
  state: PostgresPlatformState;
  revision: AgentRevision;
  // The API and receiver over a pool whose audit storage limit is `maxBytes`.
  startCapped: (maxBytes: bigint) => Promise<{ post: Post; pool: pg.Pool }>;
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
  // Size the limit so the table is at 80 %: past the OpenShell tier, below the Gateway tier.
  const used = await pool.query<{ size: string }>(
    "SELECT pg_total_relation_size('occ.audit_events')::text AS size",
  );
  const capped = await input.startCapped((BigInt(used.rows[0]!.size) * 5n) / 4n);
  const decision = batch(sandboxId, randomUUID(), 2);
  // 503 makes OpenShell retry, then drop the batch and report the loss in a later batch.
  assert.equal(await capped.post(decision, token, "openshell", route), 503);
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
    [["AUDIT_HEADROOM_EXCEEDED", 1]],
  );
  // The same table still admits a Gateway row and a repository send receipt.
  assert.equal(await capped.post(input.gateway.event(), input.gateway.token), 204);
  const installation = await state.loadInstallation();
  assert.ok(installation);
  const receiptId = randomUUID();
  await appendReceiptAuthorization(
    capped.pool,
    {
      installationId: installation.id,
      namespaceId: revision.namespaceId,
      agentId: revision.agentId,
      revisionId: revision.id,
    },
    { policy: "repository_send", receiptId },
  );
  assert.equal(
    (
      await pool.query(
        "SELECT 1 FROM occ.audit_events WHERE kind = 'runtime_activity' AND details->>'receiptId' = $1",
        [receiptId],
      )
    ).rowCount,
    1,
  );
  // OpenShell's retry stores the decision once the table is below the tier again.
  assert.equal(await input.post(decision, token, "openshell", route), 200);
  assert.equal(await stored(sandboxId), 1);
  await state.unbindSandboxRuntimeAudit(revision);
}
