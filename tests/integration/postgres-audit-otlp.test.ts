import assert from "node:assert/strict";
import { randomUUID, X509Certificate } from "node:crypto";
import { writeFile } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { createServer } from "node:https";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { TLSSocket } from "node:tls";
import pg from "pg";

import { createWorkerLogEmitter } from "../../apps/controller/src/logging.ts";
import {
  loadAuditOtlpCollector,
  type AuditOtlpCollector,
  type AuditOtlpCollectorOptions,
} from "../../apps/controller/src/worker/audit-otlp-collector.ts";
import { createControllerWorker } from "../../apps/controller/src/worker.ts";
import type { AuditEvent } from "../../packages/contracts/src/index.ts";
import { appendAuditRows } from "../../packages/occ/src/state/postgres-audit-delivery.ts";
import { privateBootstrapDirectory } from "../helpers/bootstrap-installation.mjs";
import { selfSigned } from "../helpers/certificates.ts";
import { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { databaseUrl, disposableMigrationUrl } from "../helpers/postgres-database.mjs";
import { waitFor, waitUntil } from "../helpers/wait-for.ts";
import { captureLogs } from "./common-logging-output.ts";

const migrationUrl = process.env.OCC_TEST_AUDIT_OTLP_MIGRATION_DATABASE_URL;
const options = {
  skip: migrationUrl ? false : "Prepare the dedicated postgres-platform audit OTLP fixture.",
  timeout: 90_000,
};
const initialToken = "synthetic-collector-bearer";
const authSecret = "postgres-otlp-synthetic-fixture-auth-secret";
const protectedText = "synthetic protected prompt and tool output";
const receiverDetail = "synthetic receiver detail";

interface OtlpAttribute {
  readonly key: string;
  readonly value: { readonly stringValue: string };
}

interface OtlpLogRecord {
  readonly timeUnixNano: string;
  readonly eventName: string;
  readonly attributes: readonly OtlpAttribute[];
}

interface OtlpEnvelope {
  readonly resourceLogs: readonly {
    readonly resource: { readonly attributes: readonly OtlpAttribute[] };
    readonly scopeLogs: readonly {
      readonly scope: { readonly name: string; readonly version: string };
      readonly logRecords: readonly OtlpLogRecord[];
    }[];
  }[];
}

interface Receipt {
  readonly ids: string[];
  readonly body: string;
  readonly envelope: OtlpEnvelope;
  readonly authorization: string | undefined;
  readonly receivedAt: number;
}

interface HealthRow {
  readonly failed_requests: string;
  readonly rejected_events: string;
  readonly unconfirmed_events: string;
  readonly latest_acceptance: Date | null;
}

function acknowledge(response: ServerResponse, body: object = {}) {
  response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
}

function migratorUrl() {
  return disposableMigrationUrl(migrationUrl, /^\/openclaw_ci_postgres_audit_otlp_[a-f0-9]{12}$/);
}

async function receiver(t: TestContext, collectorOptions?: AuditOtlpCollectorOptions) {
  const dir = await privateBootstrapDirectory(t, "occ-audit-otlp-");
  const { cert, key, certPath } = await selfSigned(dir, { subjectAltName: "DNS:localhost" });
  const tokenFile = join(dir, "token");
  await writeFile(tokenFile, initialToken, { mode: 0o600 });
  let expectedToken = initialToken;
  const receipts: Receipt[] = [];
  let reply: (response: ServerResponse) => void = acknowledge;
  let onSecureConnection: ((socket: TLSSocket) => void) | undefined;

  const server = createServer({ cert, key }, (request, response) => {
    if (
      request.method !== "POST" ||
      request.url !== "/v1/logs" ||
      request.headers.authorization !== `Bearer ${expectedToken}` ||
      request.headers["content-type"] !== "application/json"
    ) {
      response.writeHead(401).end();
      return;
    }
    request.setEncoding("utf8");
    let body = "";
    request.on("data", (chunk: string) => {
      body += chunk;
    });
    request.on("end", () => {
      const envelope = JSON.parse(body) as OtlpEnvelope;
      const ids = envelope.resourceLogs[0]!.scopeLogs[0]!.logRecords.map(
        (record) =>
          record.attributes.find(({ key: attrKey }) => attrKey === "audit.event.id")?.value
            .stringValue ?? "",
      );
      receipts.push({
        ids,
        body,
        envelope,
        authorization: request.headers.authorization,
        receivedAt: Date.now(),
      });
      reply(response);
    });
  });
  server.on("secureConnection", (socket) => {
    onSecureConnection?.(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const address = server.address();
  assert.ok(address && typeof address === "object");
  const endpoint = `https://localhost:${address.port}/v1/logs`;
  const settings = {
    OCC_AUDIT_OTLP_ENDPOINT: endpoint,
    OCC_AUDIT_OTLP_TOKEN_FILE: tokenFile,
    OCC_AUDIT_OTLP_CA_FILE: certPath,
    OCC_AUDIT_OTLP_CERT_SHA256: new X509Certificate(cert).fingerprint256
      .replaceAll(":", "")
      .toLowerCase(),
  };
  const collector = await loadAuditOtlpCollector(settings, "development", collectorOptions);
  assert.ok(collector);
  return {
    settings,
    tokenFile,
    collector,
    receipts,
    respond(handler: typeof reply) {
      reply = handler;
    },
    partialSuccess(rejectedLogRecords: string) {
      reply = (response) =>
        acknowledge(response, {
          partialSuccess: { rejectedLogRecords, errorMessage: receiverDetail },
        });
    },
    setExpectedToken(next: string) {
      expectedToken = next;
    },
    setOnSecureConnection(handler: typeof onSecureConnection) {
      onSecureConnection = handler;
    },
  };
}

async function setupExportFixture(
  t: TestContext,
  {
    approve = true,
    collectorOptions,
  }: { readonly approve?: boolean; readonly collectorOptions?: AuditOtlpCollectorOptions } = {},
) {
  assert.ok(databaseUrl);
  // Node test t.after hooks run in FIFO order; register one LIFO stack up front so
  // workers stop before DB cleanup, and DB cleanup runs before migrator.end() and app teardown.
  const teardownStack: (() => Promise<void>)[] = [];
  t.after(async () => {
    const errors: unknown[] = [];
    for (const step of [...teardownStack].reverse()) {
      try {
        await step();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 0) {
      throw errors[0];
    }
  });

  const migrator = new pg.Pool({ connectionString: migratorUrl(), max: 4 });
  teardownStack.push(() => migrator.end());

  const app = await createPostgresAgentApp(t, {
    label: "audit-otlp",
    authSecret,
    requestAudit: true,
    controllerOptions: { recordOperations: true },
  });
  const installationId = app.controller.installation.id;

  // Always restore shared tables after each test so tests never leak approvals,
  // queued rows, destination pauses, retention policy, or disabled human state.
  teardownStack.push(async () => {
    await migrator.query("DELETE FROM occ.audit_otlp_approvals");
    await migrator.query("DELETE FROM occ.audit_otlp_outbox");
    await migrator.query("DELETE FROM occ.audit_otlp_pauses");
    await migrator.query(
      `UPDATE occ.audit_metadata_retention_policy
          SET retention_days = NULL, version = $2, updated_by = 'fixture-cleanup', updated_at = clock_timestamp()
        WHERE installation_id = $1`,
      [installationId, randomUUID()],
    );
    await migrator.query("DELETE FROM occ.installation_audit_capture_policy");
    await migrator.query(
      `UPDATE occ.human_authentication_accounts
          SET disabled = false
        WHERE installation_id = $1 AND principal_id = $2`,
      [installationId, app.principal.id],
    );
  });

  const endpoint = await receiver(t, collectorOptions);

  async function startWorker(
    collector?: AuditOtlpCollector,
    emit: (event: Readonly<Record<string, unknown>>) => void = () => {},
  ) {
    const workerPool = new pg.Pool({ connectionString: databaseUrl, max: 4 });
    const closed: Promise<void>[] = [];
    workerPool.on("connect", (client) => {
      closed.push(new Promise((resolve) => client.once("end", resolve)));
    });
    const instance = createControllerWorker({
      pool: workerPool,
      mode: "development",
      ...(collector && { auditOtlp: collector }),
      computeDriver: app.computeDriver,
      emit,
    });
    const stopAndClose = async () => {
      await instance.stop();
      await Promise.all(closed);
    };
    teardownStack.push(stopAndClose);
    await instance.start();
    return {
      start: () => instance.start(),
      stop: stopAndClose,
    };
  }

  async function deployActivatedAgent(name: string) {
    const deployed = await app.deployAgent(name);
    const deployWorker = await startWorker();
    await waitUntil(
      `Agent activation (${name})`,
      async () =>
        (
          await app.pool.query("SELECT active_revision_id FROM occ.agents WHERE id=$1", [
            deployed.agent.id,
          ])
        ).rows[0]?.active_revision_id === deployed.revision.id,
    );
    await deployWorker.stop();
    await waitUntil(
      `deployment audit drain (${name})`,
      () => app.state.auditDelivery.health().queuedEvents === 0,
    );
    return deployed;
  }

  const { agent, namespace, revision } = await deployActivatedAgent("Audit export");
  const iamPath = (nsId = namespace.id) => `/namespaces/${nsId}/iam`;
  const roleByNamespace = new Map<string, string>();
  async function ensureAuditRole(nsId = namespace.id): Promise<string> {
    const existing = roleByNamespace.get(nsId);
    if (existing !== undefined) {
      return existing;
    }
    const role = await app.inject("POST", `${iamPath(nsId)}/roles`, {
      permissions: [{ action: "read_audit", resourceKind: "agent" }],
    });
    assert.equal(role.statusCode, 201, role.body);
    const roleId = role.json().data.id as string;
    roleByNamespace.set(nsId, roleId);
    return roleId;
  }

  const grant = async (agentId = agent.id, nsId = namespace.id) => {
    const roleId = await ensureAuditRole(nsId);
    const result = await app.inject("POST", `${iamPath(nsId)}/access-bindings`, {
      subjectKind: "identity",
      subjectId: app.principal.id,
      roleId,
      resourceKind: "agent",
      resourceId: agentId,
    });
    assert.equal(result.statusCode, 201, result.body);
    return result.json().data.id as string;
  };
  const binding = await grant();
  // Drain the initial grant audit before export approval so it cannot take a test event's slot.
  await waitUntil("grant audit drain", () => app.state.auditDelivery.health().queuedEvents === 0);

  const approveAgent = (
    targetPool: pg.Pool,
    destination = endpoint.collector.destinationId,
    agentId = agent.id,
    nsId = namespace.id,
  ) =>
    targetPool.query(
      `INSERT INTO occ.audit_otlp_approvals
         (installation_id, namespace_id, agent_id, principal_id, destination_id)
       VALUES ($1, $2, $3, $4, $5)`,
      [installationId, nsId, agentId, app.principal.id, destination],
    );

  if (approve) {
    await approveAgent(migrator);
  }

  return {
    ...app,
    ...endpoint,
    migrator,
    agent,
    namespace,
    revision,
    installationId,
    deployActivatedAgent,
    grant,
    startWorker,
    approve: approveAgent,
    async readHealth(): Promise<{
      failedRequests: number;
      rejectedEvents: number;
      unconfirmedEvents: number;
      latestAcceptance: Date | null;
    }> {
      const row = (await app.pool.query<HealthRow>("SELECT * FROM occ.audit_otlp_health")).rows[0]!;
      return {
        failedRequests: Number(row.failed_requests),
        rejectedEvents: Number(row.rejected_events),
        unconfirmedEvents: Number(row.unconfirmed_events),
        latestAcceptance: row.latest_acceptance,
      };
    },
    async startWorkerAndWaitForBacklog(
      collector: AuditOtlpCollector,
      emit?: (event: Readonly<Record<string, unknown>>) => void,
    ) {
      let observed = false;
      const instance = await startWorker(collector, (record) => {
        emit?.(record);
        if (record.event === "audit.otlp_health" && record.backlog === 1) {
          observed = true;
        }
      });
      await waitUntil("the worker to report one pending export", () => observed);
      return instance;
    },
    async revoke(bindingId = binding, nsId = namespace.id) {
      const result = await app.inject("DELETE", `${iamPath(nsId)}/access-bindings/${bindingId}`);
      assert.equal(result.statusCode, 204, result.body);
    },
    event(overrides: Partial<AuditEvent> = {}): AuditEvent {
      return {
        id: `aud_${randomUUID()}`,
        occurredAt: new Date().toISOString(),
        installationId,
        namespaceId: namespace.id,
        kind: "mutation",
        actorId: app.principal.id,
        action: "openclaw.agents.update",
        resource: { kind: "agent", id: agent.id, namespaceId: namespace.id },
        outcome: "success",
        details: { prompt: protectedText },
        ...overrides,
      };
    },
  };
}

async function setRetentionDays(
  client: pg.Pool | pg.PoolClient,
  installationId: string,
  days: number | null,
) {
  await client.query(
    `INSERT INTO occ.audit_metadata_retention_policy
       (installation_id, version, retention_days, updated_by)
     VALUES ($1, $2, $3, 'fixture')
     ON CONFLICT (installation_id) DO UPDATE SET
       version = excluded.version,
       retention_days = excluded.retention_days,
       updated_by = excluded.updated_by,
       updated_at = clock_timestamp()`,
    [installationId, randomUUID(), days],
  );
}

async function writeBulk(pool: pg.Pool | pg.PoolClient, events: readonly AuditEvent[]) {
  await appendAuditRows(pool, events, (error) =>
    Error("Bulk audit append failed", { cause: error }),
  );
}

async function ledgerRows(pool: pg.Pool, id: string) {
  return (await pool.query("SELECT 1 FROM occ.audit_events WHERE id=$1", [id])).rowCount;
}

function receivedIds(receipts: readonly Receipt[]) {
  return receipts.flatMap(({ ids }) => ids);
}

async function pending(pool: pg.Pool) {
  return (
    await pool.query("SELECT event_id FROM occ.audit_otlp_outbox ORDER BY event_id")
  ).rows.map(({ event_id }) => String(event_id));
}

function waitForDrain(pool: pg.Pool, description: string) {
  return waitUntil(description, async () => (await pending(pool)).length === 0);
}

// Let a real worker claim the event batch, then hold its first Native IAM read.
async function whileAuthorizing(
  pool: pg.Pool,
  migrator: pg.Pool,
  events: AuditEvent | readonly AuditEvent[],
  work: (leaseId: string) => Promise<void>,
) {
  const batch = Array.isArray(events) ? events : [events];
  const eventIds = batch.map(({ id }) => id);
  const admin = await migrator.connect();
  try {
    await admin.query("BEGIN");
    await admin.query("LOCK TABLE occ.iam_access_bindings IN ACCESS EXCLUSIVE MODE");
    await writeBulk(pool, batch);
    const leaseId = await waitFor("Native IAM blocked after claim", async () => {
      const result = await admin.query<{ lease_id: string }>(
        `SELECT lease_id FROM occ.audit_otlp_outbox
         WHERE event_id = ANY($1::text[]) AND lease_id IS NOT NULL
           AND EXISTS (SELECT FROM pg_locks WHERE relation='occ.iam_access_bindings'::regclass AND NOT granted)`,
        [eventIds],
      );
      if (result.rows.length !== eventIds.length) {
        return undefined;
      }
      const leases = new Set(result.rows.map((row) => row.lease_id));
      return leases.size === 1 ? result.rows[0]?.lease_id : undefined;
    });
    await work(leaseId);
  } finally {
    await admin.query("ROLLBACK");
    admin.release();
  }
}

test(
  "Agent audit export transmits only approved allowlisted metadata in the OTLP JSON envelope",
  options,
  async (t) => {
    const app = await setupExportFixture(t, { approve: false });
    const { pool, migrator, state, collector, receipts, namespace, agent, revision } = app;

    // Events written before approval are never queued; occ_app cannot insert approvals.
    const preapproval = app.event();
    await writeBulk(pool, [preapproval]);
    assert.deepEqual(await pending(pool), []);
    await assert.rejects(app.approve(pool), { code: "42501" });

    // Approval commits atomically with future writes, and rolled-back ledger writes leave no outbox row.
    await app.approve(migrator);
    const rolledBack = app.event();
    await assert.rejects(
      state.transact(async (unit) => {
        await state.appendAuditReceipt(unit, rolledBack);
        throw new Error("rolled back together");
      }),
      /rolled back together/,
    );
    assert.deepEqual(await pending(pool), []);
    assert.equal(await ledgerRows(pool, rolledBack.id), 0);

    // Generic API request records stay in the ledger and are excluded from the outbox.
    const agentPath = `/namespaces/${namespace.id}/agents/${agent.id}`;
    const read = await app.inject("GET", agentPath);
    assert.equal(read.statusCode, 200, read.body);
    await waitUntil("the read result in the ledger", async () => {
      const records = await state.transact((unit) => unit.audit.list());
      return records.some(
        (record) =>
          record.requestId === read.headers["x-request-id"] &&
          record.resource.id === agent.id &&
          record.action === "openclaw.api.request.result",
      );
    });
    assert.deepEqual(await pending(pool), []);

    // Real Agent edit queues an export reference.
    const changed = await app.inject("PATCH", agentPath, { gatewayManagedMode: false });
    assert.equal(changed.statusCode, 200, changed.body);
    await waitUntil("the Agent edit and its export reference", async () => {
      const result = await pool.query(
        `SELECT 1 FROM occ.audit_otlp_outbox q JOIN occ.audit_events e ON q.event_id=e.id
         WHERE e.action='openclaw.agents.update' AND e.resource_id=$1`,
        [agent.id],
      );
      return result.rowCount === 1;
    });

    const exact = app.event({
      action: "openclaw.agents.deploy",
      resource: { kind: "agent_revision", id: revision.id, namespaceId: namespace.id },
    });
    // Work-result reconcile events are allowlisted for Agent metadata export.
    const reconcile = app.event({
      action: "reconcile",
      resource: { kind: "agent_revision", id: revision.id, namespaceId: namespace.id },
    });
    const unknown = app.event({ action: "synthetic.user.supplied.action" });
    // A fallback owner in details can queue a reference, but cannot prove
    // ownership of a revision when the worker prepares the disclosure.
    const missingRevision = app.event({
      action: "openclaw.agents.deploy",
      resource: { kind: "agent_revision", id: `rev_${randomUUID()}`, namespaceId: namespace.id },
      details: { agentId: agent.id },
    });
    const otherAgent = app.event({
      resource: { kind: "agent", id: `agt_${randomUUID()}`, namespaceId: namespace.id },
    });
    await writeBulk(pool, [exact, reconcile, unknown, otherAgent, missingRevision]);
    // Duplicate bulk writes must remain idempotent.
    await writeBulk(pool, [exact, unknown]);
    const queued = await pending(pool);
    assert.ok(queued.includes(missingRevision.id));
    const eligible = queued.filter((id) => id !== unknown.id && id !== missingRevision.id).sort();
    assert.equal(eligible.length, 3);
    assert.ok(eligible.includes(exact.id));
    assert.ok(eligible.includes(reconcile.id));

    const first = await app.startWorker(collector);
    const second = await app.startWorker(collector);
    await waitForDrain(pool, "two workers to drain the committed queue");
    await Promise.all([first.stop(), second.stop()]);
    assert.deepEqual(receivedIds(receipts).sort(), eligible);

    // Verify full OTLP JSON envelope shape, 9 allowlisted attributes, and zero secret leakage.
    for (const receipt of receipts) {
      assert.equal(receipt.envelope.resourceLogs.length, 1);
      assert.deepEqual(receipt.envelope.resourceLogs[0]!.resource.attributes, [
        { key: "service.name", value: { stringValue: "occ-audit" } },
      ]);
      assert.equal(receipt.envelope.resourceLogs[0]!.scopeLogs.length, 1);
      assert.deepEqual(receipt.envelope.resourceLogs[0]!.scopeLogs[0]!.scope, {
        name: "occ.audit",
        version: "1",
      });
      assert.ok(
        !receipt.body.includes(protectedText) &&
          !receipt.body.includes(app.principal.id) &&
          !receipt.body.includes(initialToken) &&
          !receipt.body.includes("details"),
      );
      for (const record of receipt.envelope.resourceLogs[0]!.scopeLogs[0]!.logRecords) {
        assert.equal(record.eventName, "occ.audit.metadata");
        assert.match(record.timeUnixNano, /^\d+$/);
        const attrMap = new Map(
          record.attributes.map((attr) => [attr.key, attr.value.stringValue]),
        );
        assert.equal(attrMap.size, 9);
        assert.equal(attrMap.get("occ.installation.id"), app.installationId);
        assert.equal(attrMap.get("occ.namespace.id"), namespace.id);
        assert.equal(attrMap.get("occ.agent.id"), agent.id);
        if (attrMap.get("audit.event.id") === exact.id) {
          assert.equal(attrMap.get("audit.action"), "openclaw.agents.deploy");
          assert.equal(attrMap.get("audit.kind"), "mutation");
          assert.equal(attrMap.get("audit.outcome"), "success");
          assert.equal(attrMap.get("occ.resource.kind"), "agent_revision");
          assert.equal(attrMap.get("occ.resource.id"), revision.id);
          assert.equal(
            record.timeUnixNano,
            String(BigInt(Date.parse(exact.occurredAt)) * 1_000_000n),
          );
        }
        if (attrMap.get("audit.event.id") === reconcile.id) {
          assert.equal(attrMap.get("audit.action"), "reconcile");
          assert.equal(attrMap.get("occ.resource.kind"), "agent_revision");
          assert.equal(attrMap.get("occ.resource.id"), revision.id);
        }
      }
    }
  },
);

test(
  "Collector retries, warnings, partial rejections, interrupted sends, and certificate pin mismatch settle accurately",
  options,
  async (t) => {
    // Inject a shorter send timeout so response timeout recovery is fast and deterministic.
    const app = await setupExportFixture(t, {
      collectorOptions: { connectTimeoutMs: 2_000, sendTimeoutMs: 1_500 },
    });
    const { pool, migrator, collector, receipts, settings, respond, partialSuccess } = app;
    const deliveriesOf = (event: AuditEvent) =>
      receipts.filter(({ ids }) => ids.includes(event.id));

    const { logger, lines } = captureLogs("occ-worker", "warn");
    const observe = createWorkerLogEmitter(logger);
    const reported = (code: string) =>
      lines.some((line) => line.event === "audit.otlp_health" && line.code === code);

    const first = await app.startWorker(collector, observe);
    const second = await app.startWorker(collector);

    // 1. 503 with Retry-After, then stalled response (sendTimeoutMs = 1.5s), then 200 OK.
    const healthBeforeRetry = await app.readHealth();
    const retry = app.event();
    let attempts = 0;
    respond((response) => {
      attempts += 1;
      if (attempts === 1) {
        response.writeHead(503, { "retry-after": "2" }).end();
        return;
      }
      if (attempts === 2) {
        // The receiver consumed the request. Stall without acknowledging it.
        return;
      }
      acknowledge(response);
    });
    await writeBulk(pool, [retry]);
    await waitUntil(
      "stable-ID retry after a 503 and ambiguous acknowledgment",
      async () => attempts === 3 && (await pending(pool)).length === 0,
      20_000,
    );
    const retryReceipts = deliveriesOf(retry);
    assert.deepEqual(
      retryReceipts.map(({ ids }) => ids),
      [[retry.id], [retry.id], [retry.id]],
    );
    const [unavailable, timedOut, accepted] = retryReceipts;
    assert.ok(unavailable && timedOut && accepted);
    assert.ok(timedOut.receivedAt - unavailable.receivedAt >= 1_800);
    assert.ok(accepted.receivedAt - timedOut.receivedAt >= 1_000);
    const healthAfterRetry = await app.readHealth();
    assert.equal(healthAfterRetry.unconfirmedEvents - healthBeforeRetry.unconfirmedEvents, 1);

    await second.stop();

    // 2. OTLP partialSuccess with zero rejections counts as acceptance with a sanitized warning.
    const warning = app.event();
    const beforeWarn = await app.readHealth();
    partialSuccess("0");
    await writeBulk(pool, [warning]);
    await waitUntil(
      "the accepted batch with a warning to settle",
      async () => deliveriesOf(warning).length > 0 && (await pending(pool)).length === 0,
    );
    const afterWarn = await app.readHealth();
    assert.equal(afterWarn.failedRequests, beforeWarn.failedRequests);
    assert.ok(
      afterWarn.latestAcceptance &&
        beforeWarn.latestAcceptance &&
        afterWarn.latestAcceptance > beforeWarn.latestAcceptance,
    );
    await waitUntil("the sanitized Collector warning", () =>
      reported("AUDIT_OTLP_COLLECTOR_WARNING"),
    );
    assert.ok(!JSON.stringify(lines).includes(receiverDetail));
    assert.ok(!reported("AUDIT_OTLP_PARTIAL_REJECTION"));

    // 3. Partial rejection settles without replay and records the exact rejected count delta.
    const partial = [app.event(), app.event()];
    const beforePartialHealth = await app.readHealth();
    const beforePartialReceipts = receipts.length;
    partialSuccess("1");
    await writeBulk(pool, partial);
    await waitUntil(
      "partial rejection to settle without replay",
      async () =>
        receipts.length > beforePartialReceipts &&
        reported("AUDIT_OTLP_PARTIAL_REJECTION") &&
        (await pending(pool)).length === 0,
    );
    assert.deepEqual(
      receivedIds(receipts.slice(beforePartialReceipts)).sort(),
      partial.map(({ id }) => id).sort(),
    );
    const afterPartialHealth = await app.readHealth();
    assert.equal(afterPartialHealth.rejectedEvents - beforePartialHealth.rejectedEvents, 1);
    assert.equal(afterPartialHealth.unconfirmedEvents, beforePartialHealth.unconfirmedEvents);

    // 4. Interrupted send (settlement fails after Collector received the batch) settles unconfirmed without replay.
    const interrupted = app.event();
    const beforeInterrupted = await app.readHealth();
    await migrator.query("REVOKE UPDATE ON occ.audit_otlp_health FROM occ_app");
    try {
      await writeBulk(pool, [interrupted]);
      await waitUntil(
        "partial response with unavailable settlement",
        () => deliveriesOf(interrupted).length === 1,
      );
      await first.stop();
      assert.deepEqual(await pending(pool), [interrupted.id]);
    } finally {
      await migrator.query("GRANT UPDATE ON occ.audit_otlp_health TO occ_app");
    }
    await pool.query(
      "UPDATE occ.audit_otlp_outbox SET available_at=clock_timestamp() WHERE event_id=$1",
      [interrupted.id],
    );
    const recovered = await app.startWorker(collector);
    await waitForDrain(pool, "an interrupted send to settle without replay after lease expiry");
    assert.equal(deliveriesOf(interrupted).length, 1);
    const afterInterrupted = await app.readHealth();
    assert.equal(afterInterrupted.unconfirmedEvents - beforeInterrupted.unconfirmedEvents, 1);
    await recovered.stop();

    // 5. Approval identity binds the leaf pin: mismatched destination cannot claim, and wrong pin rejects before HTTP.
    const wrongPin = await loadAuditOtlpCollector(
      { ...settings, OCC_AUDIT_OTLP_CERT_SHA256: "0".repeat(64) },
      "development",
    );
    assert.ok(wrongPin);
    const blocked = app.event();
    await writeBulk(pool, [blocked]);
    const unapproved = await app.startWorkerAndWaitForBacklog(wrongPin);
    assert.deepEqual(await pending(pool), [blocked.id]);
    await unapproved.stop();
    await migrator.query("DELETE FROM occ.audit_otlp_approvals");
    assert.deepEqual(await pending(pool), []);
    await app.approve(migrator, wrongPin.destinationId);
    const refused = app.event();
    await writeBulk(pool, [refused]);
    const pinned = await app.startWorker(wrongPin, observe);
    await waitUntil(
      "the mismatched TLS certificate to reject before any HTTP body",
      async () => reported("AUDIT_OTLP_PERMANENT_REJECTION") && (await pending(pool)).length === 0,
    );
    assert.equal(
      receipts.some(({ ids }) => ids.includes(refused.id) || ids.includes(blocked.id)),
      false,
    );
    await pinned.stop();
  },
);

test(
  "Audit export counts an interrupted send once after a partial lease handoff",
  options,
  async (t) => {
    const app = await setupExportFixture(t);
    const { pool, collector, receipts } = app;
    // The same interruption counts once whether the mixed worker or a peer settles it.
    for (const handoff of [false, true]) {
      const receiptStart = receipts.length;
      const before = await app.readHealth();
      const interrupted = app.event();
      const fresh = app.event();

      // Hold real acknowledgments after HTTP completes, outside the Collector's send timeout.
      const resume = Promise.withResolvers<void>();
      let accepted = 0;
      const paused: AuditOtlpCollector = {
        destinationId: collector.destinationId,
        async send(prepare, signal) {
          const result = await collector.send(prepare, signal);
          if (result.status === "accepted") {
            accepted += 1;
            await resume.promise;
          }
          return result;
        },
      };

      await writeBulk(pool, [interrupted]);
      const original = await app.startWorker(paused);
      let mixed: Awaited<ReturnType<typeof app.startWorker>>;
      try {
        await waitUntil("the original send to reach the Collector", () => accepted === 1);
        await pool.query(
          "UPDATE occ.audit_otlp_outbox SET available_at=clock_timestamp() WHERE event_id=$1 AND sending",
          [interrupted.id],
        );
        await writeBulk(pool, [fresh]);
        mixed = await app.startWorker(paused);
        await waitUntil("the fresh send to reach the Collector", () => accepted === 2);

        if (handoff) {
          // Prove the worker owns both intents, then expire only the one it did not renew.
          const expired = await pool.query(
            `UPDATE occ.audit_otlp_outbox x SET available_at=clock_timestamp()
               FROM occ.audit_otlp_outbox y
              WHERE x.event_id=$1 AND y.event_id=$2 AND x.lease_id=y.lease_id
                AND x.sending AND y.sending AND y.available_at > clock_timestamp()`,
            [interrupted.id, fresh.id],
          );
          assert.equal(expired.rowCount, 1, "both events must share the mixed claim");
          const peer = await app.startWorkerAndWaitForBacklog(collector);
          await peer.stop();
          assert.deepEqual(await pending(pool), [fresh.id]);
          assert.deepEqual(await app.readHealth(), {
            ...before,
            unconfirmedEvents: before.unconfirmedEvents + 1,
          });
        }
      } finally {
        resume.resolve();
      }

      // The fresh acceptance must not hide or double-count the interrupted send.
      await waitForDrain(pool, "the fresh acceptance to settle");
      await Promise.all([original.stop(), mixed.stop()]);
      assert.deepEqual(receivedIds(receipts.slice(receiptStart)), [interrupted.id, fresh.id]);
      const after = await app.readHealth();
      assert.equal(after.unconfirmedEvents - before.unconfirmedEvents, 1);
      assert.equal(after.failedRequests, before.failedRequests);
      assert.equal(after.rejectedEvents, before.rejectedEvents);
      assert.ok(
        after.latestAcceptance &&
          (!before.latestAcceptance || after.latestAcceptance > before.latestAcceptance),
      );
    }
  },
);

test(
  "Audit writes and queued exports survive concurrent approval rollback and revocation",
  options,
  async (t) => {
    const app = await setupExportFixture(t);
    const { pool, migrator, collector, receipts } = app;

    // Part A: new ledger write during an open DELETE FROM occ.audit_otlp_approvals.
    async function writeDuringRevocation(finish: "ROLLBACK" | "COMMIT") {
      const event = app.event();
      const admin = await migrator.connect();
      const writer = await pool.connect();
      try {
        await admin.query("BEGIN");
        await admin.query("DELETE FROM occ.audit_otlp_approvals WHERE agent_id=$1", [app.agent.id]);
        // The ledger must commit before the approval transaction resolves.
        await writer.query("SET lock_timeout='500ms'");
        await writeBulk(writer, [event]);
        assert.equal(await ledgerRows(pool, event.id), 1);
        const before = receipts.length;
        const concurrent = await app.startWorkerAndWaitForBacklog(collector);
        await concurrent.stop();
        assert.equal(receipts.length, before);
        assert.deepEqual(await pending(pool), [event.id]);
        await admin.query(finish);
        return event.id;
      } finally {
        admin.release(true);
        writer.release(true);
      }
    }

    const retained = await writeDuringRevocation("ROLLBACK");
    const live = await app.startWorker(collector);
    await waitForDrain(pool, "delivery after rollback");
    await live.stop();
    assert.deepEqual(receivedIds(receipts), [retained]);

    // The same principal and destination under a new approval cannot collect old work.
    await writeDuringRevocation("COMMIT");
    await app.approve(migrator);
    const current = app.event();
    await writeBulk(pool, [current]);
    const restarted = await app.startWorker(collector);
    await waitForDrain(pool, "revoked work discarded and new work delivered");
    await restarted.stop();
    assert.deepEqual(receivedIds(receipts), [retained, current.id]);

    // Part B: concurrent operator approval revocation on an ALREADY-QUEUED, ALREADY-CLAIMED
    // mixed batch (valid pending event + non-allowlisted event in the same claim) must defer
    // cleanly via SKIP LOCKED without 55P03, without AUDIT_OTLP_WORKER_UNAVAILABLE, and without
    // settle() deleting the deferred valid event on ROLLBACK.
    async function revokeClaimedDuringPrepare(finish: "ROLLBACK" | "COMMIT") {
      const event = app.event();
      const ineligible = app.event({ action: "synthetic.non.allowlisted.action" });
      const { logger, lines } = captureLogs("occ-worker", "info");
      let healthSeenAfterUnlock = false;
      let unlocked = false;
      const worker = await app.startWorker(collector, (record) => {
        createWorkerLogEmitter(logger)(record);
        if (unlocked && record.event === "audit.otlp_health" && record.code === undefined) {
          healthSeenAfterUnlock = true;
        }
      });
      const revoker = await migrator.connect();
      try {
        const before = receipts.length;
        await whileAuthorizing(pool, migrator, [event, ineligible], async () => {
          // While worker holds lease_id on both rows and waits on IAM, operator begins revoking
          // the approval, locking both the approval row AND both outbox rows via revoke_audit_otlp().
          await revoker.query("BEGIN");
          await revoker.query("DELETE FROM occ.audit_otlp_approvals WHERE agent_id=$1", [
            app.agent.id,
          ]);
        });
        unlocked = true;
        // Worker proceeds into prepare(), sees blocked approval, skips locked outbox rows cleanly
        // in both release() and leftover settle() without deleting the deferred pending event.
        await waitUntil(
          "worker to complete deferred poll without 55P03 error",
          () => healthSeenAfterUnlock,
          15_000,
        );
        assert.equal(receipts.length, before);
        assert.equal(
          lines.some(
            (line) =>
              line.event === "audit.otlp_health" && line.code === "AUDIT_OTLP_WORKER_UNAVAILABLE",
          ),
          false,
          "Concurrent approval revocation must not trigger AUDIT_OTLP_WORKER_UNAVAILABLE",
        );
        await revoker.query(finish);
      } finally {
        revoker.release(true);
      }
      if (finish === "ROLLBACK") {
        // After rollback, the valid pending row must still exist unsent with attempts = 0;
        // advance its lease so worker delivers it and discards the non-allowlisted row.
        const row = (
          await pool.query<{ sending: boolean; attempts: number }>(
            "SELECT sending, attempts FROM occ.audit_otlp_outbox WHERE event_id=$1",
            [event.id],
          )
        ).rows[0];
        assert.ok(row, "deferred valid event in a mixed batch must not be deleted on ROLLBACK");
        assert.equal(row.sending, false);
        assert.equal(row.attempts, 0);
        await pool.query(
          "UPDATE occ.audit_otlp_outbox SET available_at=clock_timestamp() WHERE event_id = ANY($1::text[])",
          [[event.id, ineligible.id]],
        );
        await waitForDrain(pool, "mixed batch settled after concurrent revocation rolled back");
        assert.ok(receivedIds(receipts).includes(event.id));
        assert.equal(receivedIds(receipts).includes(ineligible.id), false);
      } else {
        assert.deepEqual(await pending(pool), []);
        assert.equal(receivedIds(receipts).includes(event.id), false);
        assert.equal(receivedIds(receipts).includes(ineligible.id), false);
      }
      await worker.stop();
    }

    await revokeClaimedDuringPrepare("ROLLBACK");
    await revokeClaimedDuringPrepare("COMMIT");

    // Revoke after the Collector receives the batch but before the Worker settles it.
    await app.approve(migrator);
    const sent = [app.event(), app.event()];
    const queued = app.event({ action: "synthetic.non.allowlisted.action" });
    const before = await app.readHealth();
    const receiptStart = receipts.length;
    app.respond((response) => {
      response.writeHead(200, { "content-type": "application/json" }).end("{");
    });
    await writeBulk(pool, [...sent, queued]);
    assert.ok((await pending(pool)).includes(queued.id));
    let settled = false;
    const worker = await app.startWorker(
      {
        destinationId: collector.destinationId,
        async send(prepare, signal) {
          const result = await collector.send(prepare, signal);
          await migrator.query("DELETE FROM occ.audit_otlp_approvals WHERE agent_id=$1", [
            app.agent.id,
          ]);
          return result;
        },
      },
      (record) => {
        if (record.code === "AUDIT_OTLP_RESPONSE_UNCONFIRMED") {
          settled = true;
        }
      },
    );
    await waitUntil("unconfirmed batch to settle after revocation", () => settled);
    await worker.stop();
    assert.deepEqual(await pending(pool), []);
    assert.deepEqual(
      receivedIds(receipts.slice(receiptStart)).sort(),
      sent.map(({ id }) => id).sort(),
    );
    assert.deepEqual(await app.readHealth(), {
      ...before,
      unconfirmedEvents: before.unconfirmedEvents + sent.length,
    });
  },
);

test("Slow IAM cannot discard an unsent audit event", options, async (t) => {
  const app = await setupExportFixture(t);
  const { pool, migrator, collector, receipts } = app;
  const live = await app.startWorker(collector);
  const event = app.event();
  await whileAuthorizing(pool, migrator, event, async () => {
    // Advance the lease near its deadline while the real authorization query waits.
    await pool.query(
      "UPDATE occ.audit_otlp_outbox SET available_at=clock_timestamp()+interval '2 seconds' WHERE event_id=$1",
      [event.id],
    );
  });
  await waitForDrain(pool, "authorized event to settle");
  // If a peer took over while IAM was blocked, only the current lease can send.
  const peer = await app.startWorker(collector);
  const reclaimed = app.event();
  await whileAuthorizing(pool, migrator, reclaimed, async (leaseId) => {
    await pool.query(
      "UPDATE occ.audit_otlp_outbox SET available_at=clock_timestamp() WHERE event_id=$1",
      [reclaimed.id],
    );
    const attempts = await waitFor("a second worker to reclaim the lease", async () => {
      const result = await pool.query(
        "SELECT attempts FROM occ.audit_otlp_outbox WHERE event_id=$1 AND lease_id<>$2",
        [reclaimed.id, leaseId],
      );
      return result.rows[0]?.attempts;
    });
    assert.equal(attempts, 0, "reclaims before delivery must not spend retries");
  });
  await waitForDrain(pool, "reclaimed event to settle");
  await Promise.all([live.stop(), peer.stop()]);
  assert.deepEqual(receivedIds(receipts).sort(), [event.id, reclaimed.id].sort());
});

test(
  "Collector Retry-After covers new audit work across replicas and restart",
  options,
  async (t) => {
    const app = await setupExportFixture(t);
    const { pool, migrator, collector, receipts, respond } = app;
    // Reuse the existing Fastify app to create a second approved Agent instead of booting a second app.
    const secondAgent = await app.deployActivatedAgent("Audit export second agent");
    await app.grant(secondAgent.agent.id, secondAgent.namespace.id);

    const first = app.event();
    let held: ServerResponse | undefined;
    respond((response) => {
      held = response;
    });
    await writeBulk(pool, [first]);
    const original = await app.startWorker(collector);
    const reply = await waitFor("first Collector request", () => held);
    const replica = await app.startWorker(collector);
    const waiting = app.event();
    const released = async (event: AuditEvent, attempts: number) => {
      const result = await pool.query(
        "SELECT attempts FROM occ.audit_otlp_outbox WHERE event_id=$1 AND lease_id IS NULL",
        [event.id],
      );
      return result.rows[0]?.attempts === attempts;
    };
    let resumeAt = 0;
    await whileAuthorizing(pool, migrator, waiting, async () => {
      resumeAt = Date.now() + 5_000;
      reply.writeHead(429, { "retry-after": "5" }).end();
      await waitUntil("retry stored", () => released(first, 1));
    });
    // The second worker claimed before the 429. Returning its lease must cost no attempt.
    await waitUntil("unsent event returned to the queue", () => released(waiting, 0));
    await Promise.all([original.stop(), replica.stop()]);
    respond(acknowledge);
    await app.approve(
      migrator,
      collector.destinationId,
      secondAgent.agent.id,
      secondAgent.namespace.id,
    );
    const later = app.event({
      namespaceId: secondAgent.namespace.id,
      resource: {
        kind: "agent",
        id: secondAgent.agent.id,
        namespaceId: secondAgent.namespace.id,
      },
    });
    await writeBulk(pool, [later]);
    const workers = await Promise.all([app.startWorker(collector), app.startWorker(collector)]);
    await waitForDrain(pool, "all three events to settle");
    await Promise.all(workers.map((instance) => instance.stop()));
    const [limited, ...resumed] = receipts;
    assert.deepEqual(limited?.ids, [first.id]);
    assert.deepEqual(receivedIds(resumed).sort(), [first.id, waiting.id, later.id].sort());
    assert.ok(resumed.every(({ receivedAt }) => receivedAt >= resumeAt));
  },
);

test("Mixed audit retries and removals lock slots in revocation order", options, async (t) => {
  const app = await setupExportFixture(t);
  const { pool, migrator, collector, receipts, respond } = app;

  const first = app.event();
  const second = app.event();
  await writeBulk(pool, [first, second]);
  const slots = await pool.query<{ event_id: string }>(
    "SELECT event_id FROM occ.audit_otlp_outbox WHERE event_id IN ($1, $2) ORDER BY slot",
    [first.id, second.id],
  );
  assert.equal(slots.rows.length, 2);
  const exhausted = slots.rows[0]!.event_id;
  const retry = slots.rows[1]!.event_id;
  await pool.query("UPDATE occ.audit_otlp_outbox SET attempts=7 WHERE event_id=$1", [exhausted]);

  let held: ServerResponse | undefined;
  respond((response) => {
    held = response;
  });
  const worker = await app.startWorker(collector);
  const reply = await waitFor("both send intents to reach the Collector", () => held);
  assert.deepEqual([...receipts[0]!.ids].sort(), [exhausted, retry].sort());
  respond(acknowledge);

  // Take the first lock revocation needs. Settlement must leave the second slot free
  // so revocation can finish while the worker waits to retire the exhausted event.
  const admin = await migrator.connect();
  try {
    await admin.query("BEGIN");
    const lock = "SELECT slot FROM occ.audit_otlp_outbox WHERE event_id=$1 FOR UPDATE NOWAIT";
    await admin.query(lock, [exhausted]);
    reply.writeHead(503).end();
    await waitUntil("settlement waiting on the exhausted slot", async () => {
      const result = await admin.query(
        "SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))",
      );
      return result.rows.length > 0;
    });
    assert.equal((await admin.query(lock, [retry])).rowCount, 1);
    await admin.query("DELETE FROM occ.audit_otlp_approvals WHERE agent_id=$1", [app.agent.id]);
  } finally {
    await admin.query("ROLLBACK");
    admin.release();
  }
  await waitForDrain(pool, "the surviving retry after revocation rolls back");
  await worker.stop();
  assert.deepEqual(receivedIds(receipts.slice(1)), [retry]);
});

test("Exhausted audit retries report the gap and preserve the ledger", options, async (t) => {
  const app = await setupExportFixture(t);
  const { pool, state, installationId, collector, receipts, respond } = app;
  const outbox = state.auditOtlpOutbox(installationId, collector.destinationId);
  const before = await outbox.health();
  const event = app.event();
  respond((response) => response.writeHead(503).end());
  await writeBulk(pool, [event]);
  const live = await app.startWorker(collector);

  // Advance each backoff only after the real request and retry have settled.
  for (let attempt = 1; attempt < 8; attempt++) {
    await waitUntil(`retry after attempt ${attempt}`, async () => {
      const retry = await pool.query(
        `UPDATE occ.audit_otlp_outbox SET available_at=clock_timestamp()
           WHERE event_id=$1 AND lease_id IS NULL AND attempts=$2`,
        [event.id, attempt],
      );
      return retry.rowCount === 1;
    });
  }
  await waitForDrain(pool, "final rejection");
  await live.stop();
  const after = await outbox.health();
  assert.deepEqual(receivedIds(receipts), Array(8).fill(event.id));
  assert.equal(after.failedRequests - before.failedRequests, 8);
  assert.equal(after.rejectedEvents - before.rejectedEvents, 1);
  assert.equal(after.unconfirmedEvents, before.unconfirmedEvents);
  assert.equal(await ledgerRows(pool, event.id), 1);
});

test(
  "Audit expiry, IAM revocation, disabled human accounts, and accepted purge cancel pending export",
  options,
  async (t) => {
    const app = await setupExportFixture(t);
    const { pool, migrator, installationId, namespace, collector, receipts, respond } = app;

    // 1. Outage -> stricter 1-day retention + IAM revocation cancels pending rows before cleanup.
    const stale = app.event({ occurredAt: new Date(Date.now() - 3 * 86_400_000).toISOString() });
    const revoked = app.event();
    await writeBulk(pool, [stale, revoked]);
    assert.equal((await pending(pool)).length, 2);

    respond((response) => response.writeHead(503, { "retry-after": "120" }).end());
    const live = await app.startWorker(collector);
    await waitUntil("the Collector outage to persist retry", async () => {
      const result = await pool.query(
        "SELECT count(*)::int AS total FROM occ.audit_otlp_outbox WHERE lease_id IS NULL AND attempts=1",
      );
      return result.rows[0].total === 2;
    });
    await live.stop();

    await setRetentionDays(pool, installationId, 1);
    await app.revoke();
    const pause = await pool.query(
      `UPDATE occ.audit_otlp_pauses SET retry_at=clock_timestamp()
       WHERE destination_id=$1 AND retry_at>clock_timestamp()+interval '100 seconds'`,
      [collector.destinationId],
    );
    assert.equal(pause.rowCount, 1);
    await pool.query("UPDATE occ.audit_otlp_outbox SET available_at=clock_timestamp()");
    const restarted = await app.startWorker(collector);
    await waitForDrain(pool, "restart to cancel the earlier delivery");
    assert.equal(receipts.length, 1);
    assert.equal(await ledgerRows(pool, stale.id), 1);
    await restarted.stop();

    // 2. Expiry-only cancellation and physical deletion even while a request stalls in flight.
    await app.grant();
    const expiryOnly = app.event({ occurredAt: stale.occurredAt });
    await setRetentionDays(pool, installationId, null);
    await writeBulk(pool, [expiryOnly]);
    await setRetentionDays(pool, installationId, 1);
    const expiry = await app.startWorker(collector);
    await waitForDrain(pool, "eligibility recheck to discard expired work before cleanup");
    assert.equal(receipts.length, 1);
    assert.ok(
      (await pool.query("SELECT occ.expire_audit_metadata(100) AS removed")).rows[0].removed >= 2,
    );

    const inFlight = app.event({ occurredAt: stale.occurredAt });
    await setRetentionDays(pool, installationId, null);
    respond(() => {});
    await writeBulk(pool, [inFlight]);
    await waitUntil("the request to reach the stalling receiver", () =>
      receipts.some(({ ids }) => ids.includes(inFlight.id)),
    );
    await setRetentionDays(pool, installationId, 1);
    const short = await pool.connect();
    try {
      await short.query("BEGIN");
      await short.query("SET LOCAL statement_timeout='1000ms'");
      assert.equal(
        (await short.query("SELECT occ.expire_audit_metadata(100) AS removed")).rows[0].removed,
        1,
      );
      await short.query("COMMIT");
    } catch (error) {
      await short.query("ROLLBACK");
      throw error;
    } finally {
      short.release();
    }
    assert.ok(!(await pending(pool)).includes(inFlight.id));
    await expiry.stop();

    // 3. Disabled / SCIM-deprovisioned human account cancels OTLP export even with IAM binding intact.
    await setRetentionDays(pool, installationId, null);
    respond(acknowledge);
    assert.equal(app.principal.kind, "principal");
    const disabledAccount = await pool.query(
      `INSERT INTO occ.human_authentication_accounts
         (user_id, installation_id, principal_id, disabled)
       VALUES ($1, $2, $3, true)
       ON CONFLICT (user_id) DO UPDATE SET disabled = true`,
      [app.principal.subject, installationId, app.principal.id],
    );
    assert.equal(disabledAccount.rowCount, 1);
    const blockedByDisabled = app.event();
    await writeBulk(pool, [blockedByDisabled]);
    const beforeDisabled = receipts.length;
    const disabledWorker = await app.startWorker(collector);
    await waitForDrain(pool, "disabled human principal cancels pending export");
    assert.equal(receipts.length, beforeDisabled);
    // Re-enabling the account restores export for new events.
    const reenabledAccount = await pool.query(
      `UPDATE occ.human_authentication_accounts
          SET disabled = false
        WHERE installation_id = $1 AND principal_id = $2`,
      [installationId, app.principal.id],
    );
    assert.equal(reenabledAccount.rowCount, 1);
    const reenabled = app.event();
    await writeBulk(pool, [reenabled]);
    await waitForDrain(pool, "re-enabled human principal resumes export");
    assert.ok(receivedIds(receipts).includes(reenabled.id));
    await disabledWorker.stop();

    // 4. Accepted Agent audit deletion cancels pending export before physical purge.
    await migrator.query("DELETE FROM occ.audit_otlp_approvals WHERE agent_id=$1", [app.agent.id]);
    const tombstone = `agt_${randomUUID()}`;
    await app.approve(migrator, collector.destinationId, tombstone);
    const historical = app.event({
      resource: { kind: "agent", id: tombstone, namespaceId: namespace.id },
    });
    await writeBulk(pool, [historical]);
    assert.deepEqual(await pending(pool), [historical.id]);
    await migrator.query(
      `INSERT INTO occ.deleted_agents
         (agent_id,namespace_id,name,deleted_by_actor_id,deleted_at)
         VALUES($1,$2,'Disposable tombstone','fixture',now())`,
      [tombstone, namespace.id],
    );
    await pool.query(
      `INSERT INTO occ.installation_audit_capture_policy
         (installation_id,version,enabled,allow_namespace_override,allow_audit_deletion,updated_by)
         VALUES($1,$2,false,false,true,'fixture')`,
      [installationId, randomUUID()],
    );
    await app.grant(tombstone);
    await pool.query("SELECT occ.request_agent_audit_deletion($1,$2,$3)", [
      namespace.id,
      tombstone,
      "fixture",
    ]);
    assert.ok((await pending(pool)).includes(historical.id));
    const beforePurge = receipts.length;
    const purging = await app.startWorker(collector);
    await waitForDrain(
      pool,
      "accepted purge to invalidate the pending claim before physical deletion",
    );
    assert.equal(receipts.length, beforePurge);
    assert.equal(await ledgerRows(pool, historical.id), 1);
    await purging.stop();
    const purged = await pool.query("SELECT occ.purge_agent_audit_batch(100) AS removed");
    assert.ok(purged.rows[0].removed >= 1);
    assert.deepEqual(await pending(pool), []);
    await writeBulk(pool, [historical]);
    assert.equal(await ledgerRows(pool, historical.id), 0);
  },
);

test(
  "Concurrent retention shortening serializes with OTLP export prepare without deadlock",
  options,
  async (t) => {
    const app = await setupExportFixture(t);
    const { pool, migrator, installationId, collector, receipts } = app;
    const lockKey = `occ-audit-metadata-retention:${installationId}`;

    // Verify both COMMIT (cancels expired event) and ROLLBACK (exports event) while
    // holding the same exclusive advisory lock that retention updates take.
    async function runConcurrentRetention(finish: "COMMIT" | "ROLLBACK") {
      await setRetentionDays(pool, installationId, null);
      const oldEvent = app.event({
        occurredAt: new Date(Date.now() - 3 * 86_400_000).toISOString(),
      });
      await writeBulk(pool, [oldEvent]);
      const admin = await migrator.connect();
      let worker: Awaited<ReturnType<typeof app.startWorker>> | undefined;
      try {
        await admin.query("BEGIN");
        await admin.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [lockKey]);
        await setRetentionDays(admin, installationId, 1);
        worker = await app.startWorker(collector);

        // Wait until the real worker's prepare() transaction is blocked on the shared retention lock.
        await waitUntil("worker prepare() waiting on shared metadata retention lock", async () => {
          const result = await admin.query(
            `SELECT 1 FROM pg_locks
              WHERE locktype = 'advisory' AND mode = 'ShareLock' AND NOT granted
                AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`,
          );
          return result.rowCount !== null && result.rowCount > 0;
        });

        const before = receipts.length;
        await admin.query(finish);
        await waitForDrain(pool, `export settled after retention ${finish}`);
        if (finish === "COMMIT") {
          assert.equal(receipts.length, before, "committed shorter retention must cancel export");
        } else {
          assert.ok(
            receivedIds(receipts.slice(before)).includes(oldEvent.id),
            "rolled-back shorter retention must allow export",
          );
        }
      } finally {
        await admin.query("ROLLBACK").catch(() => {});
        admin.release();
        await worker?.stop();
      }
    }

    await runConcurrentRetention("ROLLBACK");
    await runConcurrentRetention("COMMIT");
  },
);

test(
  "Expiry leaves an unsent export retryable when approval revocation rolls back during release",
  options,
  async (t) => {
    const app = await setupExportFixture(t);
    const { pool, migrator, installationId, collector, receipts } = app;
    const stale = app.event({ occurredAt: new Date(Date.now() - 3 * 86_400_000).toISOString() });
    const fresh = app.event();
    await writeBulk(pool, [stale, fresh]);
    const before = await app.readHealth();

    // Pause after the real send intents commit, before the Collector writes any bytes.
    const worker = await app.startWorker({
      destinationId: collector.destinationId,
      send: (prepare, signal) =>
        collector.send(async () => {
          const payload = await prepare();
          await waitUntil("shutdown before the HTTP write", () => signal.aborted);
          return payload;
        }, signal),
    });
    await waitUntil("both events prepared together", async () => {
      const rows = await pool.query(
        "SELECT 1 FROM occ.audit_otlp_outbox WHERE sending AND event_id = ANY($1::text[])",
        [[stale.id, fresh.id]],
      );
      return rows.rowCount === 2;
    });

    // Keep expiry open past the release timeout, but roll back revocation while release waits.
    const expiry = await migrator.connect();
    try {
      await expiry.query("BEGIN");
      await setRetentionDays(expiry, installationId, 1);
      await expiry.query("SELECT occ.expire_audit_metadata(100)");
      await expiry.query("SAVEPOINT revoke");
      await expiry.query("DELETE FROM occ.audit_otlp_approvals WHERE agent_id=$1", [app.agent.id]);
      const stopping = worker.stop();
      await waitUntil("unsent release waits on this transaction", async () => {
        const result = await expiry.query(
          "SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))",
        );
        return result.rows.length > 0;
      });
      await expiry.query("ROLLBACK TO SAVEPOINT revoke");
      await stopping;
      await expiry.query("COMMIT");
    } finally {
      expiry.release(true);
    }
    assert.deepEqual(receipts, []);
    assert.equal(await ledgerRows(pool, stale.id), 0);
    const remaining = await pool.query(
      "SELECT event_id, attempts, sending, lease_id FROM occ.audit_otlp_outbox",
    );
    assert.deepEqual(remaining.rows, [
      { event_id: fresh.id, attempts: 0, sending: false, lease_id: null },
    ]);

    const restarted = await app.startWorker(collector);
    await waitForDrain(pool, "the surviving event to settle on restart");
    await restarted.stop();
    assert.equal(receipts.length, 1);
    assert.deepEqual(receivedIds(receipts), [fresh.id]);
    const after = await app.readHealth();
    assert.equal(after.failedRequests, before.failedRequests);
    assert.equal(after.rejectedEvents, before.rejectedEvents);
    assert.equal(after.unconfirmedEvents, before.unconfirmedEvents);
  },
);

test(
  "Pre-write shutdown and peer TLS disconnect preserve the final retry attempt",
  options,
  async (t) => {
    const app = await setupExportFixture(t);
    const { pool, migrator, installationId, collector, receipts, setOnSecureConnection } = app;
    const lockKey = `occ-audit-metadata-retention:${installationId}`;

    // Part A: worker shutdown signal fires during prepare() at attempts = 7 (final retry!).
    const shutdownEvent = app.event();
    await writeBulk(pool, [shutdownEvent]);
    await pool.query("UPDATE occ.audit_otlp_outbox SET attempts = 7 WHERE event_id = $1", [
      shutdownEvent.id,
    ]);
    const healthBeforeShutdown = await app.readHealth();
    const adminA = await migrator.connect();
    try {
      await adminA.query("BEGIN");
      await adminA.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [lockKey]);
      let revoking = false;
      const workerA = await app.startWorker({
        destinationId: collector.destinationId,
        send: (prepare, signal) =>
          collector.send(async () => {
            const payload = await prepare();
            assert.equal(payload.status, "ready");
            // Revoke after send intent commits, then roll back while release is waiting.
            await adminA.query("BEGIN");
            await adminA.query("DELETE FROM occ.audit_otlp_approvals WHERE agent_id=$1", [
              app.agent.id,
            ]);
            revoking = true;
            return payload;
          }, signal),
      });
      await waitUntil("worker prepare() holding at retention lock before shutdown", async () => {
        const result = await adminA.query(
          `SELECT 1 FROM pg_locks
            WHERE locktype = 'advisory' AND mode = 'ShareLock' AND NOT granted
              AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`,
        );
        return result.rowCount !== null && result.rowCount > 0;
      });
      // Abort worker during prepare(), then let prepare() finish committing sending = true.
      // collector.send must detect signal.aborted before outgoing.end() and defer cleanly.
      const stopping = workerA.stop();
      await adminA.query("ROLLBACK");
      await waitUntil("revocation holds the prepared event", () => revoking);
      await waitUntil("unsent release waits for revocation", async () => {
        const result = await adminA.query(
          "SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))",
        );
        return result.rows.length > 0;
      });
      await adminA.query("ROLLBACK");
      await stopping;
    } finally {
      await adminA.query("ROLLBACK").catch(() => {});
      adminA.release();
    }

    assert.equal(receivedIds(receipts).includes(shutdownEvent.id), false);
    const rowAfterShutdown = (
      await pool.query<{ attempts: number; sending: boolean; lease_id: string | null }>(
        "SELECT attempts, sending, lease_id FROM occ.audit_otlp_outbox WHERE event_id = $1",
        [shutdownEvent.id],
      )
    ).rows[0];
    assert.deepEqual(rowAfterShutdown, { attempts: 7, sending: false, lease_id: null });
    const healthAfterShutdown = await app.readHealth();
    assert.equal(healthAfterShutdown.failedRequests, healthBeforeShutdown.failedRequests);
    assert.equal(healthAfterShutdown.rejectedEvents, healthBeforeShutdown.rejectedEvents);
    assert.equal(healthAfterShutdown.unconfirmedEvents, healthBeforeShutdown.unconfirmedEvents);

    // Restarting delivers the preserved final-attempt event cleanly.
    const restarted = await app.startWorker(collector);
    await waitForDrain(pool, "preserved event delivered after worker restart");
    await restarted.stop();
    assert.deepEqual(receivedIds(receipts), [shutdownEvent.id]);

    // Part B: peer TLS disconnect during prepare() at attempts = 7 preserves retry budget and delivers next poll.
    const disconnectEvent = app.event();
    await writeBulk(pool, [disconnectEvent]);
    await pool.query("UPDATE occ.audit_otlp_outbox SET attempts = 7 WHERE event_id = $1", [
      disconnectEvent.id,
    ]);
    const healthBeforeDisconnect = await app.readHealth();
    let capturedSocket: TLSSocket | undefined;
    let closedFirstConnection = false;
    setOnSecureConnection((socket) => {
      if (!closedFirstConnection) {
        closedFirstConnection = true;
        capturedSocket = socket;
      }
    });
    const adminB = await migrator.connect();
    let workerB: Awaited<ReturnType<typeof app.startWorker>> | undefined;
    try {
      await adminB.query("BEGIN");
      await adminB.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [lockKey]);
      workerB = await app.startWorker(collector);
      await waitUntil("worker prepare() waiting after TLS handshake", async () => {
        if (!capturedSocket) {
          return false;
        }
        const result = await adminB.query(
          `SELECT 1 FROM pg_locks
            WHERE locktype = 'advisory' AND mode = 'ShareLock' AND NOT granted
              AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`,
        );
        return result.rowCount !== null && result.rowCount > 0;
      });
      // Sever the TLS socket while prepare() is active, before any HTTP bytes are written.
      await new Promise<void>((resolve) => {
        capturedSocket!.once("close", resolve);
        capturedSocket!.destroy();
      });
      // Let loopback FIN/RST propagate to the client before prepare() returns.
      await new Promise((resolve) => setTimeout(resolve, 25));
      await adminB.query("ROLLBACK");

      await waitForDrain(pool, "event delivered on fresh TLS connection without losing attempt 8");
    } finally {
      setOnSecureConnection(undefined);
      await adminB.query("ROLLBACK").catch(() => {});
      adminB.release();
      await workerB?.stop();
    }
    assert.ok(receivedIds(receipts).includes(disconnectEvent.id));
    const healthAfterDisconnect = await app.readHealth();
    assert.equal(healthAfterDisconnect.failedRequests, healthBeforeDisconnect.failedRequests);
    assert.equal(healthAfterDisconnect.rejectedEvents, healthBeforeDisconnect.rejectedEvents);
    assert.equal(healthAfterDisconnect.unconfirmedEvents, healthBeforeDisconnect.unconfirmedEvents);
  },
);

test(
  "Bearer token file hot-reloads on rotation without restarting the worker",
  options,
  async (t) => {
    const app = await setupExportFixture(t);
    const { pool, collector, receipts, tokenFile, setExpectedToken } = app;
    const worker = await app.startWorker(collector);

    // Deliver with initial token.
    const firstEvent = app.event();
    await writeBulk(pool, [firstEvent]);
    await waitForDrain(pool, "first event delivered with initial bearer token");
    assert.equal(receipts.at(-1)?.authorization, `Bearer ${initialToken}`);

    // Rotate token on Collector and on disk while the worker stays running.
    const rotatedToken = "synthetic-collector-bearer-rotated";
    setExpectedToken(rotatedToken);
    await writeFile(tokenFile, `${rotatedToken}\n`, { mode: 0o600 });

    const secondEvent = app.event();
    await writeBulk(pool, [secondEvent]);
    await waitForDrain(pool, "second event delivered with hot-reloaded bearer token");
    await worker.stop();

    const secondReceipt = receipts.find(({ ids }) => ids.includes(secondEvent.id));
    assert.ok(secondReceipt);
    assert.equal(secondReceipt.authorization, `Bearer ${rotatedToken}`);
  },
);

test(
  "Concurrent slot reservations and outbox overload preserve the ledger without backfill",
  options,
  async (t) => {
    const app = await setupExportFixture(t);
    const { pool, migrator, state, installationId, collector } = app;
    const outbox = state.auditOtlpOutbox(installationId, collector.destinationId);
    const beforeOverflow = await outbox.health();

    // Concurrent writers must not choose a slot another transaction filled after snapshot.
    const concurrent = Array.from({ length: 6 }, () =>
      Array.from({ length: 32 }, () => app.event()),
    );
    await Promise.all(
      concurrent.map(async (events) => {
        for (const event of events) {
          await writeBulk(pool, [event]);
        }
      }),
    );
    assert.deepEqual(
      await pending(pool),
      concurrent
        .flat()
        .map(({ id }) => id)
        .sort(),
    );
    await migrator.query("DELETE FROM occ.audit_otlp_approvals");
    await app.approve(migrator);

    const overflow = Array.from({ length: 4098 }, () => app.event());
    await writeBulk(pool, overflow);
    const queued = new Set(await pending(pool));
    assert.equal(queued.size, 4096);
    const count = await pool.query(
      "SELECT count(*)::int AS total FROM occ.audit_events WHERE id=ANY($1::text[])",
      [overflow.map(({ id }) => id)],
    );
    assert.equal(count.rows[0].total, overflow.length);
    const health = await outbox.health();
    assert.equal(health.backlog, 4096);
    assert.equal(health.overloadedWrites - beforeOverflow.overloadedWrites, 1);

    // Freed slots accept new events without backfilling the two skipped at capacity.
    const { claim: batch } = await outbox.claim();
    assert.ok(batch);
    await outbox.settle(batch, { sent: [] });
    for (const { id } of batch.items) {
      queued.delete(id);
    }
    const next = app.event();
    await writeBulk(pool, [next]);
    assert.deepEqual(await pending(pool), [...queued, next.id].sort());
  },
);
