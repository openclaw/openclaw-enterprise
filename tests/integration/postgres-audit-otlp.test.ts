import assert from "node:assert/strict";
import { randomUUID, X509Certificate } from "node:crypto";
import { writeFile } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { createServer } from "node:https";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import pg from "pg";

import { createWorkerLogEmitter } from "../../apps/controller/src/logging.ts";
import {
  loadAuditOtlpCollector,
  type AuditOtlpCollector,
} from "../../apps/controller/src/worker/audit-otlp-collector.ts";
import { createControllerWorker } from "../../apps/controller/src/worker.ts";
import type { AuditEvent } from "../../packages/contracts/src/index.ts";
import { appendAuditRows } from "../../packages/occ/src/state/postgres-audit-delivery.ts";
import { privateBootstrapDirectory } from "../helpers/bootstrap-installation.mjs";
import { selfSigned } from "../helpers/certificates.ts";
import { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { databaseUrl, disposableMigrationUrl, withPool } from "../helpers/postgres-database.mjs";
import { waitUntil } from "../helpers/wait-for.ts";
import { captureLogs } from "./common-logging-output.ts";

const migrationUrl = process.env.OCC_TEST_AUDIT_OTLP_MIGRATION_DATABASE_URL;
const options = {
  skip: migrationUrl ? false : "Prepare the dedicated postgres-platform audit OTLP fixture.",
  timeout: 90_000,
};
const token = "synthetic-collector-bearer";
const authSecret = "postgres-otlp-synthetic-fixture-auth-secret";
const protectedText = "synthetic protected prompt and tool output";

type Receipt = { readonly ids: string[]; readonly body: string; readonly receivedAt: number };

async function receiver(t: TestContext) {
  const dir = await privateBootstrapDirectory(t, "occ-audit-otlp-");
  const { cert, key, certPath } = await selfSigned(dir, { subjectAltName: "DNS:localhost" });
  const tokenFile = join(dir, "token");
  await writeFile(tokenFile, token, { mode: 0o600 });
  const receipts: Receipt[] = [];
  let reply = (_receipt: Receipt, response: ServerResponse) =>
    response.writeHead(200, { "content-type": "application/json" }).end("{}");
  const server = createServer({ cert, key }, (request, response) => {
    if (
      request.method !== "POST" ||
      request.url !== "/v1/logs" ||
      request.headers.authorization !== `Bearer ${token}` ||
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
      const ids = JSON.parse(body).resourceLogs[0].scopeLogs[0].logRecords.map(
        (record: { attributes: Array<{ key: string; value: { stringValue: string } }> }) =>
          record.attributes.find(({ key }) => key === "audit.event.id")?.value.stringValue,
      );
      const receipt = { ids, body, receivedAt: Date.now() };
      receipts.push(receipt);
      reply(receipt, response);
    });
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
  const collector = await loadAuditOtlpCollector(settings, "development");
  assert.ok(collector);
  return {
    settings,
    collector,
    receipts,
    respond(handler: typeof reply) {
      reply = handler;
    },
  };
}

async function fixture(t: TestContext) {
  assert.ok(databaseUrl);
  const app = await createPostgresAgentApp(t, {
    label: "audit-otlp",
    authSecret,
    controllerOptions: { recordOperations: true },
  });
  const { agent, namespace, revision } = await app.deployAgent("Audit export");
  const installationId = app.controller.installation.id;
  const deployWorker = await worker(t, app);
  await waitUntil(
    "Agent activation",
    async () =>
      (await app.pool.query("SELECT active_revision_id FROM occ.agents WHERE id=$1", [agent.id]))
        .rows[0]?.active_revision_id === revision.id,
  );
  await deployWorker.stop();
  await waitUntil(
    "deployment audit drain before export approval",
    () => app.state.auditDelivery.health().queuedEvents === 0,
  );

  const iam = `/namespaces/${namespace.id}/iam`;
  const role = await app.inject("POST", `${iam}/roles`, {
    permissions: [{ action: "read_audit", resourceKind: "agent" }],
  });
  assert.equal(role.statusCode, 201, role.body);
  const grant = async (agentId = agent.id) => {
    const result = await app.inject("POST", `${iam}/access-bindings`, {
      subjectKind: "identity",
      subjectId: app.principal.id,
      roleId: role.json().data.id,
      resourceKind: "agent",
      resourceId: agentId,
    });
    assert.equal(result.statusCode, 201, result.body);
    return result.json().data.id as string;
  };
  const binding = await grant();
  return {
    ...app,
    agent,
    namespace,
    revision,
    installationId,
    grant,
    async revoke() {
      const result = await app.inject("DELETE", `${iam}/access-bindings/${binding}`);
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
    approve(migrator: pg.Pool, destination: string, agentId = agent.id) {
      return migrator.query(
        `INSERT INTO occ.audit_otlp_approvals(installation_id, namespace_id, agent_id, principal_id, destination_id)
          VALUES ($1,$2,$3,$4,$5)`,
        [installationId, namespace.id, agentId, app.principal.id, destination],
      );
    },
  };
}

function migratorUrl() {
  return disposableMigrationUrl(migrationUrl, /^\/openclaw_ci_postgres_audit_otlp_[a-f0-9]{12}$/);
}

async function worker(
  t: TestContext,
  app: Awaited<ReturnType<typeof createPostgresAgentApp>>,
  collector?: AuditOtlpCollector,
  emit: (event: Readonly<Record<string, unknown>>) => void = () => {},
) {
  const instance = createControllerWorker({
    pool: new pg.Pool({ connectionString: databaseUrl }),
    mode: "development",
    ...(collector && { auditOtlp: collector }),
    computeDriver: app.computeDriver,
    emit,
  });
  t.after(() => instance.stop());
  await instance.start();
  return instance;
}

async function writeBulk(pool: pg.Pool, events: readonly AuditEvent[]) {
  await appendAuditRows(pool, events, (error) =>
    Error("Bulk audit append failed", { cause: error }),
  );
}

async function pending(pool: pg.Pool) {
  return (
    await pool.query("SELECT event_id FROM occ.audit_otlp_outbox ORDER BY event_id")
  ).rows.map(({ event_id }) => String(event_id));
}

test(
  "Agent audit export transmits only approved metadata and bounds retries across worker replicas",
  options,
  async (t) => {
    const owned = migratorUrl();
    const app = await fixture(t);
    const { collector, receipts, settings, respond } = await receiver(t);
    const { pool, state, namespace, agent, revision } = app;
    assert.equal(await loadAuditOtlpCollector({}, "development"), undefined);
    for (const endpoint of [
      "http://localhost/v1/logs",
      "https://localhost/v1/logs?other=1",
      "https://localhost/v1/logs?",
      "https://localhost/v1/logs#",
      "https://localhost:0/v1/logs",
      "https://127.0.0.1/v1/logs",
    ]) {
      await assert.rejects(
        loadAuditOtlpCollector({ ...settings, OCC_AUDIT_OTLP_ENDPOINT: endpoint }, "development"),
        { message: /^OCC_AUDIT_OTLP_ENDPOINT requires/ },
      );
    }
    await assert.rejects(loadAuditOtlpCollector(settings, "production"), {
      message: /^OCC_AUDIT_OTLP_ENDPOINT requires/,
    });
    await withPool(owned, async (migrator: pg.Pool) => {
      const preapproval = app.event();
      await writeBulk(pool, [preapproval]);
      assert.deepEqual(await pending(pool), []);
      await assert.rejects(app.approve(pool, collector.destinationId), { code: "42501" });
      await app.approve(migrator, collector.destinationId);
      const rolledBack = app.event();
      await assert.rejects(
        state.transact(async (unit) => {
          await state.appendAuditReceipt(unit, rolledBack);
          throw new Error("rolled back together");
        }),
        /rolled back together/,
      );
      assert.deepEqual(await pending(pool), []);
      assert.equal(
        (await pool.query("SELECT 1 FROM occ.audit_events WHERE id=$1", [rolledBack.id])).rowCount,
        0,
      );

      const changed = await app.inject("PATCH", `/namespaces/${namespace.id}/agents/${agent.id}`, {
        gatewayManagedMode: false,
      });
      assert.equal(changed.statusCode, 200, changed.body);
      await waitUntil(
        "the Agent edit and its export reference",
        async () =>
          (
            await pool.query(
              `SELECT 1 FROM occ.audit_otlp_outbox q JOIN occ.audit_events e ON q.event_id=e.id
        WHERE e.action='openclaw.agents.update' AND e.resource_id=$1`,
              [agent.id],
            )
          ).rowCount === 1,
      );
      const exact = app.event({
        action: "openclaw.agents.deploy",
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
      await writeBulk(pool, [exact, unknown, otherAgent, missingRevision]);
      await writeBulk(pool, [exact, unknown]);
      const queued = await pending(pool);
      assert.ok(queued.includes(missingRevision.id));
      const eligible = queued.filter((id) => id !== unknown.id && id !== missingRevision.id);
      assert.equal(eligible.length, 2);
      assert.ok(eligible.includes(exact.id));
      const { logger, lines } = captureLogs("occ-worker", "warn");
      const observe = createWorkerLogEmitter(logger);
      const reported = (code: string) =>
        lines.some((line) => line.event === "audit.otlp_health" && line.code === code);
      const first = await worker(t, app, collector, observe);
      const second = await worker(t, app, collector);
      await waitUntil(
        "two workers to drain the committed queue",
        async () => !(await pending(pool)).length,
      );
      assert.deepEqual(receipts.flatMap(({ ids }) => ids).sort(), eligible);
      assert.ok(
        receipts.every(
          ({ body }) =>
            !body.includes(protectedText) &&
            !body.includes(app.principal.id) &&
            !body.includes(token) &&
            !body.includes("details"),
        ),
      );

      const retry = app.event();
      let attempts = 0;
      respond((_receipt, response) => {
        attempts += 1;
        if (attempts === 1) {
          return response.writeHead(503, { "retry-after": "2" }).end();
        }
        if (attempts === 2) {
          // The receiver consumed the request. Wait without acknowledging it.
          return response;
        }
        return response.writeHead(200, { "content-type": "application/json" }).end("{}");
      });
      await writeBulk(pool, [retry]);
      await waitUntil(
        "stable-ID retry after a 503 and ambiguous acknowledgment",
        async () => attempts === 3 && !(await pending(pool)).length,
        26_000,
      );
      const retryReceipts = receipts.filter(({ ids }) => ids.includes(retry.id));
      assert.deepEqual(
        retryReceipts.map(({ ids }) => ids),
        [[retry.id], [retry.id], [retry.id]],
      );
      const [unavailable, timedOut, accepted] = retryReceipts;
      assert.ok(unavailable && timedOut && accepted);
      assert.ok(timedOut.receivedAt - unavailable.receivedAt >= 2_000);
      assert.ok(accepted.receivedAt - timedOut.receivedAt >= 9_000);

      await second.stop();
      // OTLP uses partialSuccess with zero rejections for an accepted batch
      // with a warning. The receiver's free-form text stays out of diagnostics.
      const warning = app.event();
      const previous = (await pool.query("SELECT * FROM occ.audit_otlp_health")).rows[0];
      respond((_receipt, response) =>
        response
          .writeHead(200, { "content-type": "application/json" })
          .end(
            '{"partialSuccess":{"rejectedLogRecords":"0","errorMessage":"synthetic receiver detail"}}',
          ),
      );
      await writeBulk(pool, [warning]);
      await waitUntil(
        "the accepted batch with a warning to settle",
        async () =>
          receipts.some(({ ids }) => ids.includes(warning.id)) && !(await pending(pool)).length,
      );
      const warned = (await pool.query("SELECT * FROM occ.audit_otlp_health")).rows[0];
      assert.equal(warned.failed_requests, previous.failed_requests);
      assert.ok(warned.latest_acceptance > previous.latest_acceptance);
      await waitUntil("the sanitized Collector warning", () =>
        reported("AUDIT_OTLP_COLLECTOR_WARNING"),
      );
      assert.ok(!JSON.stringify(lines).includes("synthetic receiver detail"));
      assert.ok(!reported("AUDIT_OTLP_PARTIAL_REJECTION"));

      const partial = [app.event(), app.event()];
      const beforePartial = receipts.length;
      respond((_receipt, response) =>
        response
          .writeHead(200, { "content-type": "application/json" })
          .end(
            '{"partialSuccess":{"rejectedLogRecords":"1","errorMessage":"synthetic receiver detail"}}',
          ),
      );
      await writeBulk(pool, partial);
      await waitUntil(
        "partial rejection to settle without replay",
        async () =>
          receipts.length > beforePartial &&
          reported("AUDIT_OTLP_PARTIAL_REJECTION") &&
          !(await pending(pool)).length,
      );
      assert.deepEqual(
        receipts
          .slice(beforePartial)
          .flatMap(({ ids }) => ids)
          .sort(),
        partial.map(({ id }) => id).sort(),
      );
      const health = (await pool.query("SELECT * FROM occ.audit_otlp_health")).rows[0];
      assert.equal(Number(health.rejected_events), 1);
      assert.equal(Number(health.unconfirmed_events), 1);
      assert.ok(health.latest_acceptance instanceof Date);

      const interrupted = app.event();
      await migrator.query("REVOKE UPDATE ON occ.audit_otlp_health FROM occ_app");
      try {
        await writeBulk(pool, [interrupted]);
        await waitUntil(
          "partial response with unavailable settlement",
          () => receipts.filter(({ ids }) => ids.includes(interrupted.id)).length === 1,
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
      const recovered = await worker(t, app, collector);
      await waitUntil(
        "an interrupted send to settle without replay after lease expiry",
        async () => !(await pending(pool)).length,
      );
      assert.equal(receipts.filter(({ ids }) => ids.includes(interrupted.id)).length, 1);
      assert.equal(
        Number(
          (await pool.query("SELECT unconfirmed_events FROM occ.audit_otlp_health")).rows[0]
            .unconfirmed_events,
        ),
        2,
      );
      await recovered.stop();

      // Approval identity includes the leaf pin. A new endpoint configuration alone
      // cannot consume a previously approved destination's pending references.
      await first.stop();
      const wrongPin = await loadAuditOtlpCollector(
        { ...settings, OCC_AUDIT_OTLP_CERT_SHA256: "0".repeat(64) },
        "development",
      );
      assert.ok(wrongPin);
      const blocked = app.event();
      await writeBulk(pool, [blocked]);
      let polled = false;
      const unapproved = await worker(t, app, wrongPin, (event) => {
        if (event.event === "audit.otlp_health" && event.backlog === 1) {
          polled = true;
        }
      });
      await waitUntil("the unapproved worker to observe the backlog", () => polled);
      assert.deepEqual(await pending(pool), [blocked.id]);
      await unapproved.stop();
      await migrator.query("DELETE FROM occ.audit_otlp_approvals");
      assert.deepEqual(await pending(pool), []);
      await app.approve(migrator, wrongPin.destinationId);
      const refused = app.event();
      await writeBulk(pool, [refused]);
      const pinned = await worker(t, app, wrongPin, observe);
      await waitUntil(
        "the mismatched TLS certificate to reject before any HTTP body",
        async () => reported("AUDIT_OTLP_PERMANENT_REJECTION") && !(await pending(pool)).length,
      );
      assert.equal(
        receipts.some(({ ids }) => ids.includes(refused.id) || ids.includes(blocked.id)),
        false,
      );
      await pinned.stop();
      await migrator.query("DELETE FROM occ.audit_otlp_approvals");
    });
  },
);

test(
  "Audit expiry, IAM revocation, and accepted purge cancel pending export while overload preserves the ledger",
  options,
  async (t) => {
    const owned = migratorUrl();
    const app = await fixture(t);
    const { collector, receipts, respond } = await receiver(t);
    const { pool, installationId, namespace, state } = app;
    const retainOneDay = () =>
      pool.query(
        `INSERT INTO occ.audit_metadata_retention_policy
         (installation_id,version,retention_days,updated_by) VALUES($1,$2,1,'fixture')`,
        [installationId, randomUUID()],
      );
    await withPool(owned, async (migrator: pg.Pool) => {
      await app.approve(migrator, collector.destinationId);
      const stale = app.event({ occurredAt: new Date(Date.now() - 3 * 86_400_000).toISOString() });
      const revoked = app.event();
      await writeBulk(pool, [stale, revoked]);
      assert.equal((await pending(pool)).length, 2);

      respond((_receipt, response) => response.writeHead(503, { "retry-after": "120" }).end());
      const live = await worker(t, app, collector);
      await waitUntil(
        "the Collector outage to persist retry",
        async () =>
          (
            await pool.query(
              "SELECT count(*)::int AS total FROM occ.audit_otlp_outbox WHERE lease_id IS NULL AND attempts=1",
            )
          ).rows[0].total === 2,
      );
      await live.stop();

      // Both rows were eligible when first sent. The stricter current policy
      // cancels the expired row even before the storage lifecycle sweeps it.
      await retainOneDay();
      await app.revoke();
      await pool.query("UPDATE occ.audit_otlp_outbox SET available_at=clock_timestamp()");
      const restarted = await worker(t, app, collector);
      await waitUntil(
        "restart to cancel the earlier delivery",
        async () => !(await pending(pool)).length,
      );
      assert.equal(receipts.length, 1);
      assert.equal(
        (await pool.query("SELECT 1 FROM occ.audit_events WHERE id=$1", [stale.id])).rowCount,
        1,
      );
      await restarted.stop();

      await app.grant();
      const expiryOnly = app.event({ occurredAt: stale.occurredAt });
      await pool.query("DELETE FROM occ.audit_metadata_retention_policy WHERE installation_id=$1", [
        installationId,
      ]);
      await writeBulk(pool, [expiryOnly]);
      await retainOneDay();
      const expiry = await worker(t, app, collector);
      await waitUntil(
        "eligibility recheck to discard expired work before cleanup",
        async () => !(await pending(pool)).length,
      );
      assert.equal(receipts.length, 1);
      assert.equal(
        (await pool.query("SELECT occ.expire_audit_metadata(100) AS removed")).rows[0].removed,
        2,
      );

      // A Collector can consume a batch and stall before acknowledging it.
      // Retention's physical delete must still remove the source and outbox reference.
      const inFlight = app.event({ occurredAt: stale.occurredAt });
      await pool.query("DELETE FROM occ.audit_metadata_retention_policy WHERE installation_id=$1", [
        installationId,
      ]);
      respond((_receipt, response) => response);
      await writeBulk(pool, [inFlight]);
      await waitUntil("the request to reach the stalling receiver", () =>
        receipts.some(({ ids }) => ids.includes(inFlight.id)),
      );
      await retainOneDay();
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
      await migrator.query("DELETE FROM occ.audit_otlp_approvals WHERE agent_id=$1", [
        app.agent.id,
      ]);

      // Use the real acceptance and purge functions on a disposable tombstone.
      const tombstone = `agt_${randomUUID()}`;
      await app.approve(migrator, collector.destinationId, tombstone);
      const historical = app.event({
        resource: { kind: "agent", id: tombstone, namespaceId: namespace.id },
      });
      await writeBulk(pool, [historical]);
      assert.deepEqual(await pending(pool), [historical.id]);
      await migrator.query(
        `INSERT INTO occ.deleted_agents
      (agent_id,namespace_id,name,deleted_by_actor_id,deleted_at) VALUES($1,$2,'Disposable tombstone','fixture',now())`,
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
      const purging = await worker(t, app, collector);
      await waitUntil(
        "accepted purge to invalidate the pending claim before physical deletion",
        async () => !(await pending(pool)).length,
      );
      assert.equal(receipts.length, beforePurge);
      assert.equal(
        (await pool.query("SELECT 1 FROM occ.audit_events WHERE id=$1", [historical.id])).rowCount,
        1,
      );
      await purging.stop();
      const purged = await pool.query("SELECT occ.purge_agent_audit_batch(100) AS removed");
      assert.ok(purged.rows[0].removed >= 1);
      assert.deepEqual(await pending(pool), []);
      await writeBulk(pool, [historical]);
      assert.equal(
        (await pool.query("SELECT 1 FROM occ.audit_events WHERE id=$1", [historical.id])).rowCount,
        0,
      );

      await app.approve(migrator, collector.destinationId);
      const outbox = state.auditOtlpOutbox(installationId, collector.destinationId);
      const beforeOverflow = await outbox.health();
      // Concurrent writers must not choose a slot that another transaction
      // filled after the first writer took its statement snapshot.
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
      await app.approve(migrator, collector.destinationId);

      const overflow = Array.from({ length: 4098 }, () => app.event());
      await writeBulk(pool, overflow);
      assert.equal((await pending(pool)).length, 4096);
      const count = await pool.query(
        "SELECT count(*)::int AS total FROM occ.audit_events WHERE id=ANY($1::text[])",
        [overflow.map(({ id }) => id)],
      );
      assert.equal(count.rows[0].total, overflow.length);
      const health = await outbox.health();
      assert.equal(health.backlog, 4096);
      assert.equal(health.overloadedWrites, beforeOverflow.overloadedWrites + 1);
    });
  },
);
