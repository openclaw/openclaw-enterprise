import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import pg from "pg";

import { createControllerWorker } from "../../apps/controller/src/worker.ts";
import { PostgresWorkQueue } from "../../packages/occ/src/state/postgres-work-queue.ts";
import { createDevelopmentComputeDriver } from "../helpers/development.ts";
import { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { databaseUrl, disposableMigrationUrl, withPool } from "../helpers/postgres-database.mjs";
import { waitUntil } from "../helpers/wait-for.ts";
import { admitProvisioning, createFixture } from "./postgres-agent-provisioning-setup.ts";

const migrationUrl = process.env.OCC_TEST_WORKER_AUDIT_MIGRATION_DATABASE_URL;

test(
  "Milestone 4 runs authorized worker effects once per business attempt while the audit writer fails",
  {
    skip: migrationUrl ? false : "Prepare the dedicated postgres-platform file fixture.",
    timeout: 30_000,
  },
  async (context) => {
    const verifiedMigrationUrl = disposableMigrationUrl(
      migrationUrl,
      /^\/openclaw_ci_postgres_worker_audit_[a-f0-9]{12}$/,
      "Both roles must use the same disposable worker audit database.",
    );
    const { inject, pool, state } = await createPostgresAgentApp(context, {
      label: "worker-audit",
      authSecret: "worker-audit-fixture-signing-secret",
      requestAudit: true,
      controllerOptions: { recordOperations: true },
      stateOptions: { auditDelivery: { retryDelayMs: 10 } },
    });
    await withPool(verifiedMigrationUrl, async (migrator: pg.Pool) => {
      await migrator.query(
        `ALTER TABLE occ.audit_events ADD CONSTRAINT reject_worker_audit CHECK (false) NOT VALID`,
      );
      let worker: ReturnType<typeof createControllerWorker> | undefined;
      try {
        const created = await inject("POST", "/namespaces", {
          name: `Worker despite audit failure ${randomUUID()}`,
        });
        assert.equal(created.statusCode, 201, created.body);
        const namespaceId = created.json().data.id as string;
        const workId = `namespace:${namespaceId}:reconcile:ready`;
        const compute = createDevelopmentComputeDriver();
        let calls = 0;
        worker = createControllerWorker({
          pool: new pg.Pool({
            connectionString: databaseUrl,
            options: "-c occ.control_plane_audit_max_bytes=1",
          }),
          mode: "development",
          pollIntervalMs: 20,
          computeDriver: {
            ...compute,
            async ensureNamespace(namespace) {
              if (namespace.id === namespaceId) {
                calls += 1;
              }
              return compute.ensureNamespace(namespace);
            },
          },
        });
        await worker.start();
        const queue = new PostgresWorkQueue(pool);
        await waitUntil(
          "work to complete despite the failed writer",
          async () => (await queue.findWork(workId))?.state === "succeeded",
        );
        assert.equal(calls, 1, "An audit failure must never replay the Compute effect");
        await waitUntil(
          "independent delivery health to report failure",
          () => state.auditDelivery.health().failedDeliveries > 0,
        );
        const evidence = await pool.query(
          "SELECT 1 FROM occ.audit_events WHERE namespace_id = $1",
          [namespaceId],
        );
        assert.equal(evidence.rowCount, 0);
      } finally {
        await worker?.stop();
        await migrator.query("ALTER TABLE occ.audit_events DROP CONSTRAINT reject_worker_audit");
      }
    });
  },
);

test(
  "a healthy worker eventually records unique claims and links each retry to its settlement",
  {
    skip: migrationUrl ? false : "Prepare the dedicated postgres-platform file fixture.",
    timeout: 30_000,
  },
  async (context) => {
    disposableMigrationUrl(migrationUrl, /^\/openclaw_ci_postgres_worker_audit_[a-f0-9]{12}$/);
    const { inject, pool, principal } = await createPostgresAgentApp(context, {
      label: "worker-audit-healthy",
      authSecret: "worker-audit-fixture-signing-secret",
      requestAudit: true,
      controllerOptions: { recordOperations: true },
    });
    const created = await inject("POST", "/namespaces", {
      name: `Healthy worker retry audit ${randomUUID()}`,
    });
    assert.equal(created.statusCode, 201, created.body);
    const namespaceId = created.json().data.id as string;
    const workId = `namespace:${namespaceId}:reconcile:ready`;
    const compute = createDevelopmentComputeDriver();
    let calls = 0;
    const worker = createControllerWorker({
      pool: new pg.Pool({ connectionString: databaseUrl }),
      mode: "development",
      pollIntervalMs: 20,
      computeDriver: {
        ...compute,
        async ensureNamespace(namespace) {
          if (namespace.id === namespaceId && ++calls < 3) {
            return { namespaceId, namespaceReady: false };
          }
          return compute.ensureNamespace(namespace);
        },
      },
      emit() {},
    });
    try {
      await worker.start();
      const queue = new PostgresWorkQueue(pool);
      await waitUntil(
        "three healthy business attempts to settle",
        async () => (await queue.findWork(workId))?.state === "succeeded",
      );
      assert.equal(calls, 3);
      await waitUntil(
        "all claims and settlements to reach the healthy writer",
        async () =>
          Number(
            (
              await pool.query(
                `SELECT count(*) FROM occ.audit_events WHERE details->>'workId'=$1 AND action IN ('openclaw.controller_work.claimed','reconcile','openclaw.controller_work.deferred')`,
                [workId],
              )
            ).rows[0].count,
          ) === 6,
      );
      const claims = (
        await pool.query(
          `SELECT id,actor_id,details FROM occ.audit_events WHERE action='openclaw.controller_work.claimed' AND details->>'workId'=$1 ORDER BY occurred_at,id`,
          [workId],
        )
      ).rows;
      assert.equal(claims.length, 3);
      assert.equal(new Set(claims.map((r) => r.id)).size, 3);
      for (const claim of claims) {
        assert.equal(claim.actor_id, principal.id);
        assert.equal(claim.details.attemptId, claim.id);
        assert.equal(claim.details.attemptCount, 1);
      }
      const settled = (
        await pool.query(
          `SELECT action,details->>'attemptId' AS attempt_id,details->>'workState' AS work_state FROM occ.audit_events WHERE action IN ('reconcile','openclaw.controller_work.deferred') AND details->>'workId'=$1 ORDER BY occurred_at,id`,
          [workId],
        )
      ).rows;
      assert.deepEqual(settled, [
        { action: "reconcile", attempt_id: claims[0].id, work_state: "queued" },
        {
          action: "openclaw.controller_work.deferred",
          attempt_id: claims[1].id,
          work_state: "queued",
        },
        { action: "reconcile", attempt_id: claims[2].id, work_state: "succeeded" },
      ]);
      assert.equal((await queue.findWork(workId))?.auditAttemptId, claims[2].id);
    } finally {
      await worker.stop();
    }
  },
);

test(
  "Agent provisioning hands off once despite a rejecting audit writer",
  {
    skip: migrationUrl ? false : "Prepare the dedicated postgres-platform file fixture.",
    timeout: 60_000,
  },
  async (context) => {
    const verified = disposableMigrationUrl(
      migrationUrl,
      /^\/openclaw_ci_postgres_worker_audit_[a-f0-9]{12}$/,
    );
    const fixture = await createFixture(
      context,
      {},
      {
        email: "postgres-admin@openclaw.local",
        password: "postgres-development-password",
        authSecret: "worker-audit-fixture-signing-secret",
      },
    );
    const { namespace, provisioning } = await admitProvisioning(fixture);
    await withPool(verified, async (migrator: pg.Pool) => {
      await migrator.query(
        "ALTER TABLE occ.audit_events ADD CONSTRAINT reject_handoff_audit CHECK (false) NOT VALID",
      );
      try {
        await fixture.startWorker();
        await waitUntil(
          "provisioning handoff to commit during the audit outage",
          async () => {
            const row = (
              await fixture.pool.query(
                `SELECT p.status, p.agent_id, p.revision_id, w.state
            FROM occ.agent_provisioning_work p JOIN occ.controller_work w ON w.idempotency_key=p.work_id
            WHERE p.work_id=$1`,
                [provisioning.workId],
              )
            ).rows[0];
            assert.notEqual(row?.status, "failed");
            return row?.status === "succeeded" && row.state === "succeeded";
          },
          30_000,
        );
        const row = (
          await fixture.pool.query(
            "SELECT agent_id,revision_id,progress FROM occ.agent_provisioning_work WHERE work_id=$1",
            [provisioning.workId],
          )
        ).rows[0];
        fixture.cancelProvisioningAtTeardown(namespace.id, row.agent_id);
        assert.equal(
          fixture.computeDriver.calls.filter(
            (c) => c.operation === "prepareRevision" && c.revisionId === row.revision_id,
          ).length,
          1,
        );
        assert.equal(
          (
            await fixture.pool.query("SELECT active_revision_id FROM occ.agents WHERE id=$1", [
              row.agent_id,
            ])
          ).rows[0].active_revision_id,
          row.revision_id,
        );
        assert.equal(
          row.progress.pendingEffect,
          undefined,
          "all business effect receipts were settled",
        );
      } finally {
        await fixture.stopWorker();
        await migrator.query("ALTER TABLE occ.audit_events DROP CONSTRAINT reject_handoff_audit");
      }
    });
    const source = (
      await fixture.pool.query(
        `SELECT p.agent_id,p.revision_id,w.actor_id FROM occ.agent_provisioning_work p JOIN occ.controller_work w ON w.idempotency_key=p.work_id WHERE p.work_id=$1`,
        [provisioning.workId],
      )
    ).rows[0];
    const key = `agent_revision:${source.revision_id}:maintenance:731`;
    const successor = `agent_revision:${source.revision_id}:maintenance:732`;
    const queue = new PostgresWorkQueue(fixture.pool, {
      maxAttempts: 1,
      controlPlaneAuditEnabled: true,
      observeAudit: (observation) => fixture.state.observeWorkAudit(observation),
    });
    await queue.enqueue({
      idempotencyKey: key,
      namespaceId: namespace.id,
      agentId: source.agent_id,
      revisionId: source.revision_id,
      actorId: source.actor_id,
    });
    await fixture.pool.query(
      "UPDATE occ.controller_work SET attempt_count=1 WHERE idempotency_key=$1",
      [key],
    );
    await queue.recoverStale();
    await waitUntil(
      "the recovered successor's queued observation",
      async () =>
        (
          await fixture.pool.query(
            "SELECT 1 FROM occ.audit_events WHERE action='openclaw.controller_work.queued' AND details->>'workId'=$1",
            [successor],
          )
        ).rowCount === 1,
    );
    const registration = (
      await fixture.pool.query(
        "SELECT actor_id,details FROM occ.audit_events WHERE action='openclaw.controller_work.queued' AND details->>'workId'=$1",
        [successor],
      )
    ).rows;
    assert.equal(registration.length, 1);
    assert.equal(registration[0].actor_id, source.actor_id);
    assert.equal(registration[0].details.workId, successor);
    assert.equal(registration[0].details.reasonCode, "MAINTENANCE_RECOVERY_QUEUED");
  },
);
