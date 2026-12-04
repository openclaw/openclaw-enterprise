import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { DependencyUnavailableError, PostgresPlatformState } from "../../packages/occ/src/index.ts";
import { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { databaseUrl, requiresPostgres } from "../helpers/postgres-database.mjs";
import { waitFor } from "../helpers/wait-for.ts";

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function withTimeout<T>(label: string, work: Promise<T>, timeoutMs = 5_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

test(
  "occ schema functions lock occ.namespaces with FOR NO KEY UPDATE and never FOR UPDATE",
  requiresPostgres,
  async (t) => {
    const pool = new pg.Pool({ connectionString: databaseUrl, max: 2 });
    t.after(() => pool.end());
    const { rows } = await pool.query<{ proname: string; prosrc: string }>(
      `SELECT p.proname, p.prosrc
         FROM pg_catalog.pg_proc AS p
         JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
        WHERE n.nspname = 'occ'
          AND p.prokind = 'f'`,
    );

    const expectedConverted = new Set([
      "record_repository_standing_execution",
      "guard_repository_session_attempt",
      "guard_repository_session_withdrawal",
      "finalize_agent_deletion",
      "purge_namespace_plugin_releases",
    ]);
    const foundConverted = new Set<string>();
    const violations: string[] = [];

    for (const row of rows) {
      const statements = row.prosrc.split(";");
      for (const rawStmt of statements) {
        const stmt = rawStmt.replace(/\s+/g, " ").trim();
        // Match FROM or JOIN referencing occ.namespaces (qualified or unqualified), capturing any alias.
        const nsRef =
          /\b(?:FROM|JOIN)\s+(?:occ\.)?namespaces(?:\s+(?:AS\s+)?(?!WHERE\b|ON\b|JOIN\b|LEFT\b|RIGHT\b|INNER\b|OUTER\b|CROSS\b|ORDER\b|GROUP\b|FOR\b|LIMIT\b)([a-z_][a-z0-9_]*))?\b/i.exec(
            stmt,
          );
        if (nsRef === null) {
          continue;
        }
        const nsAlias = (nsRef[1] ?? "namespaces").toLowerCase();
        // Statement-scoped check: flag any FOR UPDATE that lacks an OF list OR whose OF list
        // includes the Namespace table/alias (excluding FOR NO KEY UPDATE).
        const forUpdateClauses = [...stmt.matchAll(/\bFOR\s+UPDATE(?:\s+OF\s+([a-z0-9_,\s]+))?/gi)];
        for (const clause of forUpdateClauses) {
          const ofList = clause[1];
          if (ofList === undefined) {
            violations.push(`${row.proname}: ${stmt}`);
            break;
          }
          const targets = ofList
            .split(",")
            .map((target) => target.trim().split(/\s+/)[0]?.toLowerCase())
            .filter(Boolean);
          if (targets.includes(nsAlias) || targets.includes("namespaces")) {
            violations.push(`${row.proname}: ${stmt}`);
            break;
          }
        }
        if (expectedConverted.has(row.proname) && /\bFOR\s+NO\s+KEY\s+UPDATE\b/i.test(stmt)) {
          foundConverted.add(row.proname);
        }
      }
    }

    assert.deepEqual(
      violations,
      [],
      `occ schema functions must not acquire FOR UPDATE on occ.namespaces:\n${violations.join("\n")}`,
    );
    assert.deepEqual(
      [...foundConverted].sort(),
      [...expectedConverted].sort(),
      "all five migrated Namespace-locking functions must use FOR NO KEY UPDATE",
    );
  },
);

test(
  "Namespace FOR NO KEY UPDATE avoids FK enqueue stalls and deletion lock upgrades while preserving mutual exclusion and FOR SHARE conflict",
  requiresPostgres,
  async (t) => {
    const agentApp = await createPostgresAgentApp(t, {
      label: "ns-locking",
      authSecret: "namespace-locking-postgres-test-secret-minimum-32-chars",
    });
    const { namespace, agent } = await agentApp.deployAgent("ns-locking");
    const installationId = agentApp.controller.installation.id;

    // Independent connection pools so session A, session B, and observers never contend on pool slots.
    const poolA = new pg.Pool({ connectionString: databaseUrl, max: 2 });
    const poolB = new pg.Pool({ connectionString: databaseUrl, max: 2 });
    const observer = new pg.Pool({ connectionString: databaseUrl, max: 2 });
    t.after(async () => {
      await Promise.all([poolA.end(), poolB.end(), observer.end()]);
    });
    const stateA = new PostgresPlatformState(poolA);
    const stateB = new PostgresPlatformState(poolB);

    // 1) Decisive FK non-blocking test + explicit mutual exclusion + FOR SHARE NOWAIT rejection.
    const lockHeld = deferred<number>();
    const releaseLockA = deferred<void>();
    const txA = stateA.transact(async (unit) => {
      const locked = await unit.namespaces.lockNamespace(namespace.id);
      assert.ok(locked, "session A must lock the committed Namespace");
      const pidResult = await stateA.queryInTransaction(unit, "SELECT pg_backend_pid() AS pid");
      const pid = Number((pidResult.rows[0] as { pid: number }).pid);
      lockHeld.resolve(pid);
      await releaseLockA.promise;
    });
    t.after(() => releaseLockA.resolve());

    let holderPid: number;
    try {
      holderPid = await withTimeout("session A lockNamespace", lockHeld.promise);
      // 1a) Session B enqueues real controller_work with a fresh idempotency key (FK to occ.namespaces)
      // while session A still holds lockNamespace(). Must complete and commit without blocking!
      const freshKey = `agent_stop:${agent.id}:ns-lock-fk-${randomUUID()}`;
      const enqueued = await withTimeout(
        "PostgresWorkQueue.enqueue while lockNamespace is held",
        stateB.transactWithQueue(async (_unit, queue) =>
          queue.enqueue({
            idempotencyKey: freshKey,
            namespaceId: namespace.id,
            agentId: agent.id,
            agentTarget: "stopped",
            actorId: agentApp.principal.id,
          }),
        ),
      );
      assert.equal(enqueued.idempotencyKey, freshKey);
      assert.equal(enqueued.namespaceId, namespace.id);

      // 1b) holdAgentAuditResource (FOR SHARE NOWAIT) must reject with DependencyUnavailableError
      // (SQLSTATE 55P03) and clean up its transaction rather than returning false.
      await assert.rejects(
        withTimeout(
          "holdAgentAuditResource FOR SHARE NOWAIT contention",
          stateB.transact((unit) =>
            stateB.holdAgentAuditResource(unit, installationId, namespace.id, agent.id),
          ),
        ),
        (error: unknown) => error instanceof DependencyUnavailableError,
      );

      // 1c) Second explicit lockNamespace() must still block behind session A until release.
      let secondAcquired = false;
      const txB = stateB.transact(async (unit) => {
        const locked = await unit.namespaces.lockNamespace(namespace.id);
        assert.ok(locked);
        secondAcquired = true;
      });
      await waitFor(
        "second lockNamespace to block behind session A",
        async () => {
          const { rows } = await observer.query<{ pid: number }>(
            `SELECT pid FROM pg_stat_activity
              WHERE datname = current_database()
                AND wait_event_type = 'Lock'
                AND $1::int = ANY(pg_blocking_pids(pid))
                AND query LIKE '%FROM occ.namespaces%'
                AND query LIKE '%FOR NO KEY UPDATE%'`,
            [holderPid],
          );
          return rows.length > 0 ? true : undefined;
        },
        { timeoutMs: 5_000 },
      );
      assert.equal(secondAcquired, false, "second lockNamespace must remain blocked");
      releaseLockA.resolve();
      await withTimeout("session A commit", txA);
      await withTimeout("session B lockNamespace after release", txB);
      assert.equal(secondAcquired, true);
    } finally {
      releaseLockA.resolve();
      await txA.catch(() => {});
    }

    // 2) Reverse FOR SHARE direction: explicit lockNamespace must block behind a held FOR SHARE lock.
    const shareClient = await poolA.connect();
    let shareActive = false;
    try {
      await shareClient.query("BEGIN");
      shareActive = true;
      const shareRes = await shareClient.query<{ pid: number }>(
        "SELECT pg_backend_pid() AS pid FROM occ.namespaces WHERE id = $1 FOR SHARE",
        [namespace.id],
      );
      const sharePid = shareRes.rows[0]?.pid;
      assert.ok(sharePid);
      let lockerFinished = false;
      const blockedLocker = stateB.transact(async (unit) => {
        const locked = await unit.namespaces.lockNamespace(namespace.id);
        assert.ok(locked);
        lockerFinished = true;
      });
      await waitFor(
        "lockNamespace to block behind FOR SHARE",
        async () => {
          const { rows } = await observer.query<{ pid: number }>(
            `SELECT pid FROM pg_stat_activity
              WHERE datname = current_database()
                AND wait_event_type = 'Lock'
                AND $1::int = ANY(pg_blocking_pids(pid))
                AND query LIKE '%FROM occ.namespaces%'
                AND query LIKE '%FOR NO KEY UPDATE%'`,
            [sharePid],
          );
          return rows.length > 0 ? true : undefined;
        },
        { timeoutMs: 5_000 },
      );
      assert.equal(lockerFinished, false);
      await shareClient.query("ROLLBACK");
      shareActive = false;
      await withTimeout("lockNamespace after FOR SHARE release", blockedLocker);
      assert.equal(lockerFinished, true);
    } finally {
      if (shareActive) {
        await shareClient.query("ROLLBACK").catch(() => {});
      }
      shareClient.release();
    }

    // 3) Lock-upgrade probe on Namespace deletion completion:
    // Move a dedicated empty Namespace into status='deleting' so occ.purge_namespace_plugin_releases
    // matches and locks the row. Hold lockNamespace() in session A, let session B hold an uncommitted
    // FK FOR KEY SHARE via controller_work insert, then invoke purgeNamespace() in session A.
    const createdNs = await agentApp.inject("POST", "/namespaces", {
      name: `ns-upgrade-probe-${randomUUID().slice(0, 8)}`,
    });
    assert.equal(createdNs.statusCode, 201, createdNs.body);
    const deletingNsId = createdNs.json().data.id as string;
    // Direct state transition to ready (no background worker runs in this fixture) before
    // requesting deletion through the real API so status='deleting' matches purgeNamespace.
    await stateA.transact(async (unit) => {
      const ready = await unit.namespaces.transitionNamespaceStatus(
        deletingNsId,
        "provisioning",
        "ready",
      );
      assert.ok(ready, "probe Namespace must transition from provisioning to ready");
    });
    const deleteRequested = await agentApp.inject("DELETE", `/namespaces/${deletingNsId}`);
    assert.equal(deleteRequested.statusCode, 202, deleteRequested.body);

    const deletingLocked = deferred<void>();
    const fkChildInserted = deferred<void>();
    const releaseFkHolder = deferred<void>();
    const upgradeDone = deferred<void>();

    const txDeleteA = stateA.transact(async (unit) => {
      const locked = await unit.namespaces.lockNamespace(deletingNsId);
      assert.equal(locked?.status, "deleting");
      deletingLocked.resolve();
      // Wait until session B holds an uncommitted FK FOR KEY SHARE on deletingNsId.
      await withTimeout("session B FK insert", fkChildInserted.promise);
      // Must NOT upgrade to FOR UPDATE or wait behind session B's FOR KEY SHARE!
      await withTimeout(
        "purgeNamespace (occ.purge_namespace_plugin_releases) without lock upgrade",
        unit.pluginReleases.purgeNamespace(deletingNsId),
      );
      upgradeDone.resolve();
    });

    const txFkB = stateB.transactWithQueue(async (_unit, queue) => {
      await withTimeout("session A deleting lock", deletingLocked.promise);
      await queue.enqueue({
        idempotencyKey: `namespace_delete:${deletingNsId}:upgrade-probe-${randomUUID()}`,
        namespaceId: deletingNsId,
        namespaceTarget: "deleted",
        actorId: agentApp.principal.id,
      });
      fkChildInserted.resolve();
      // Stay open holding FOR KEY SHARE until session A finishes purgeNamespace!
      await withTimeout("session A purgeNamespace completion", upgradeDone.promise);
      await releaseFkHolder.promise;
    });

    try {
      await withTimeout("session A upgrade probe", upgradeDone.promise);
      releaseFkHolder.resolve();
      await Promise.all([
        withTimeout("txDeleteA commit", txDeleteA),
        withTimeout("txFkB commit", txFkB),
      ]);
    } finally {
      releaseFkHolder.resolve();
      await Promise.allSettled([txDeleteA, txFkB]);
    }

    // 4) Exercise eligible work across all three changed work-queue CTE paths
    // (enqueueRepositoryCleanup, continuingMaintenanceSql, transferRepositoryCleanupSql)
    // using a dedicated Namespace scoped via queueOptions so only occ_app production SQL runs:
    // verify actual state transitions, mutual exclusion behind explicit lockNamespace(),
    // compatibility with concurrent Namespace FOR KEY SHARE, and clean rollback release.
    const rollbackHold = stateA.transact(async (unit) => {
      await unit.namespaces.lockNamespace(namespace.id);
      throw new Error("intentional rollback");
    });
    await assert.rejects(rollbackHold, /intentional rollback/);

    const {
      namespace: queueNs,
      agent: queueAgent,
      revision: queueRevision,
    } = await agentApp.deployAgent("ns-locking-queue");
    await stateA.transact(async (unit) => {
      const active = await unit.agents.compareAndSetActiveRevision(
        queueNs.id,
        queueAgent.id,
        undefined,
        queueRevision.id,
      );
      assert.ok(active, "deployed revision must activate for work-queue lock tests");
    });
    const scopedQueue = { maxAttempts: 1, leaseDurationMs: 60_000 };
    const shortLeaseQueue = { maxAttempts: 1, leaseDurationMs: 25 };

    // Drain any queued work left by earlier subtests or fixture creation so subsequent
    // claims in this isolated test database target only our controlled items.
    for (;;) {
      const existing = await stateA.transactWithQueue((_unit, queue) => queue.claim(), scopedQueue);
      if (existing === undefined) {
        break;
      }
      await stateA.transactWithQueue((_unit, queue) => queue.complete(existing), scopedQueue);
    }

    // 4a) enqueueRepositoryCleanup(): must block behind explicit lockNamespace() on
    // FOR NO KEY UPDATE OF namespace, and succeed without blocking while FOR KEY SHARE is held.
    const cleanupSourceKey = `agent_revision:${queueRevision.id}:reconcile`;
    await stateA.transactWithQueue(
      (_unit, queue) =>
        queue.enqueue({
          idempotencyKey: cleanupSourceKey,
          namespaceId: queueNs.id,
          agentId: queueAgent.id,
          revisionId: queueRevision.id,
          actorId: agentApp.principal.id,
        }),
      scopedQueue,
    );
    const cleanupClaim = await stateA.transactWithQueue(
      (_unit, queue) => queue.claim(),
      scopedQueue,
    );
    assert.equal(cleanupClaim?.idempotencyKey, cleanupSourceKey);

    const nsHoldForCleanup = deferred<number>();
    const releaseNsForCleanup = deferred<void>();
    const holdTxCleanup = stateA.transact(async (unit) => {
      await unit.namespaces.lockNamespace(queueNs.id);
      const pidRow = await stateA.queryInTransaction(unit, "SELECT pg_backend_pid() AS pid");
      nsHoldForCleanup.resolve(Number((pidRow.rows[0] as { pid: number }).pid));
      await releaseNsForCleanup.promise;
    });
    t.after(() => releaseNsForCleanup.resolve());
    let enqueueCleanupFinished = false;
    let blockedCleanupCall: Promise<void> | undefined;
    try {
      const cleanupBlockerPid = await withTimeout(
        "lockNamespace before enqueueRepositoryCleanup",
        nsHoldForCleanup.promise,
      );
      blockedCleanupCall = stateB.transactWithQueue(async (_unit, queue) => {
        await queue.enqueueRepositoryCleanup(
          cleanupClaim,
          { namespaceId: queueNs.id, agentId: queueAgent.id, revisionId: queueRevision.id },
          "sessions",
        );
        enqueueCleanupFinished = true;
      }, scopedQueue);
      await waitFor(
        "enqueueRepositoryCleanup to block behind explicit lockNamespace",
        async () => {
          const { rows } = await observer.query<{ pid: number }>(
            `SELECT pid FROM pg_stat_activity
              WHERE datname = current_database()
                AND wait_event_type = 'Lock'
                AND $1::int = ANY(pg_blocking_pids(pid))
                AND query LIKE '%FOR NO KEY UPDATE OF namespace%'`,
            [cleanupBlockerPid],
          );
          return rows.length > 0 ? true : undefined;
        },
        { timeoutMs: 5_000 },
      );
      assert.equal(enqueueCleanupFinished, false);
      releaseNsForCleanup.resolve();
      await withTimeout("holdTxCleanup commit", holdTxCleanup);
      await withTimeout("enqueueRepositoryCleanup after lock release", blockedCleanupCall);
      assert.equal(enqueueCleanupFinished, true);
    } finally {
      releaseNsForCleanup.resolve();
      await holdTxCleanup.catch(() => {});
      await blockedCleanupCall?.catch(() => {});
    }

    // Complete the reconcile claim so later short-lease claims target only our test items.
    await stateA.transactWithQueue((_unit, queue) => queue.complete(cleanupClaim), scopedQueue);

    // Prepare an exhausted maintenance claim (for continuingMaintenanceSql) and an exhausted
    // non-continuing stop claim (for transferRepositoryCleanupSql) via real short leases.
    const maintKey = `agent_revision:${queueRevision.id}:maintenance:0`;
    await stateB.transactWithQueue(
      (_unit, queue) =>
        queue.enqueue({
          idempotencyKey: maintKey,
          namespaceId: queueNs.id,
          agentId: queueAgent.id,
          revisionId: queueRevision.id,
          actorId: agentApp.principal.id,
        }),
      shortLeaseQueue,
    );
    const maintClaim = await stateB.transactWithQueue(
      (_unit, queue) => queue.claim(),
      shortLeaseQueue,
    );
    assert.equal(maintClaim?.idempotencyKey, maintKey);

    // Wait for the 25ms lease to expire before testing continuingMaintenanceSql under FOR KEY SHARE.
    await delay(50);

    const fkHeldForQueue = deferred<void>();
    const releaseFkForQueue = deferred<void>();
    const fkQueueTx = stateA.transactWithQueue(async (_unit, queue) => {
      await queue.enqueue({
        idempotencyKey: `agent_stop:${queueAgent.id}:fk-queue-compat-${randomUUID()}`,
        namespaceId: queueNs.id,
        agentId: queueAgent.id,
        agentTarget: "stopped",
        actorId: agentApp.principal.id,
      });
      fkHeldForQueue.resolve();
      await releaseFkForQueue.promise;
    }, scopedQueue);
    t.after(() => releaseFkForQueue.resolve());
    try {
      await withTimeout("uncommitted FK holder for queue tests", fkHeldForQueue.promise);

      // 4b) continuingMaintenanceSql: recover expired exhausted maintenance claim without
      // blocking behind session A's uncommitted FOR KEY SHARE on queueNs. Verify that
      // :maintenance:0 exhausts AND continuingMaintenanceSql enqueues :maintenance:1!
      const maintRecovery = await withTimeout(
        "recoverStale (continuingMaintenanceSql) while FOR KEY SHARE is held",
        stateB.transactWithQueue((_unit, queue) => queue.recoverStale(), shortLeaseQueue),
      );
      assert.ok(
        maintRecovery.failedPermanent >= 1,
        `continuingMaintenanceSql must settle expired maintenance claim (got ${JSON.stringify(maintRecovery)})`,
      );
      const maintRows = await poolB.query<{ idempotency_key: string; state: string }>(
        `SELECT idempotency_key, state FROM occ.controller_work
          WHERE idempotency_key IN ($1, $2) ORDER BY idempotency_key`,
        [maintKey, `agent_revision:${queueRevision.id}:maintenance:1`],
      );
      assert.deepEqual(maintRows.rows, [
        { idempotency_key: maintKey, state: "failed_permanent" },
        { idempotency_key: `agent_revision:${queueRevision.id}:maintenance:1`, state: "queued" },
      ]);

      // Also verify enqueueRepositoryCleanup completes cleanly while FOR KEY SHARE is held.
      const cleanupSource2Key = `agent_revision:${queueRevision.id}:cleanup-fk-${randomUUID()}`;
      await stateB.transactWithQueue(
        (_unit, queue) =>
          queue.enqueue({
            idempotencyKey: cleanupSource2Key,
            namespaceId: queueNs.id,
            agentId: queueAgent.id,
            revisionId: queueRevision.id,
            actorId: agentApp.principal.id,
          }),
        scopedQueue,
      );
      const cleanupClaim2 = await stateB.transactWithQueue(
        (_unit, queue) => queue.claim(),
        scopedQueue,
      );
      assert.equal(cleanupClaim2?.idempotencyKey, cleanupSource2Key);
      await withTimeout(
        "enqueueRepositoryCleanup while FOR KEY SHARE is held",
        stateB.transactWithQueue(
          (_unit, queue) =>
            queue.enqueueRepositoryCleanup(
              cleanupClaim2,
              { namespaceId: queueNs.id, agentId: queueAgent.id, revisionId: queueRevision.id },
              "sessions",
            ),
          scopedQueue,
        ),
      );
      await stateB.transactWithQueue((_unit, queue) => queue.complete(cleanupClaim2), scopedQueue);

      // 4c) transferRepositoryCleanupSql: claim and expire a non-continuing stop item so
      // recoverStale() transitions it to failed_permanent through cleanup_namespaces while
      // FOR KEY SHARE is held on queueNs.
      const stopKey = `agent_stop:${queueAgent.id}:transfer-cleanup-${randomUUID()}`;
      await stateB.transactWithQueue(
        (_unit, queue) =>
          queue.enqueue({
            idempotencyKey: stopKey,
            namespaceId: queueNs.id,
            agentId: queueAgent.id,
            agentTarget: "stopped",
            actorId: agentApp.principal.id,
          }),
        shortLeaseQueue,
      );
      const stopClaim = await stateB.transactWithQueue(
        (_unit, queue) => queue.claim(),
        shortLeaseQueue,
      );
      assert.equal(stopClaim?.idempotencyKey, stopKey);
      await delay(50);

      const transferRecovery = await withTimeout(
        "recoverStale (transferRepositoryCleanupSql) while FOR KEY SHARE is held",
        stateB.transactWithQueue((_unit, queue) => queue.recoverStale(), shortLeaseQueue),
      );
      assert.ok(
        transferRecovery.failedPermanent >= 1,
        `transferRepositoryCleanupSql must exhaust expired stop claim (got ${JSON.stringify(transferRecovery)})`,
      );
      const stopState = await poolB.query<{ state: string }>(
        "SELECT state FROM occ.controller_work WHERE idempotency_key = $1",
        [stopKey],
      );
      assert.equal(stopState.rows[0]?.state, "failed_permanent");

      releaseFkForQueue.resolve();
      await withTimeout("fkQueueTx commit", fkQueueTx);
    } finally {
      releaseFkForQueue.resolve();
      await fkQueueTx.catch(() => {});
    }

    // 4d) Verify recoverStale() (transferRepositoryCleanupSql / cleanup_namespaces) still
    // blocks behind explicit lockNamespace() when eligible exhausted work is present.
    const blockedStopKey = `agent_stop:${queueAgent.id}:transfer-block-${randomUUID()}`;
    await stateB.transactWithQueue(
      (_unit, queue) =>
        queue.enqueue({
          idempotencyKey: blockedStopKey,
          namespaceId: queueNs.id,
          agentId: queueAgent.id,
          agentTarget: "stopped",
          actorId: agentApp.principal.id,
        }),
      shortLeaseQueue,
    );
    const blockedStopClaim = await stateB.transactWithQueue(
      (_unit, queue) => queue.claim(),
      shortLeaseQueue,
    );
    assert.ok(blockedStopClaim, "must claim stop work before expiring lease");
    await delay(50);

    const nsHoldForRecover = deferred<number>();
    const releaseNsForRecover = deferred<void>();
    const holdTxRecover = stateA.transact(async (unit) => {
      await unit.namespaces.lockNamespace(queueNs.id);
      const pidRow = await stateA.queryInTransaction(unit, "SELECT pg_backend_pid() AS pid");
      nsHoldForRecover.resolve(Number((pidRow.rows[0] as { pid: number }).pid));
      await releaseNsForRecover.promise;
    });
    t.after(() => releaseNsForRecover.resolve());
    let recoverFinished = false;
    let blockedRecover: Promise<{ failedPermanent: number }> | undefined;
    try {
      const recoverBlockerPid = await withTimeout(
        "lockNamespace before recoverStale",
        nsHoldForRecover.promise,
      );
      blockedRecover = stateB.transactWithQueue(async (_unit, queue) => {
        const summary = await queue.recoverStale();
        recoverFinished = true;
        return summary;
      }, shortLeaseQueue);
      await waitFor(
        "recoverStale to block behind explicit lockNamespace",
        async () => {
          const { rows } = await observer.query<{ pid: number }>(
            `SELECT pid FROM pg_stat_activity
              WHERE datname = current_database()
                AND wait_event_type = 'Lock'
                AND $1::int = ANY(pg_blocking_pids(pid))
                AND query LIKE '%FROM occ.controller_work%'
                AND query LIKE '%lease_expires_at <= clock_timestamp()%'`,
            [recoverBlockerPid],
          );
          return rows.length > 0 ? true : undefined;
        },
        { timeoutMs: 5_000 },
      );
      assert.equal(recoverFinished, false);
      releaseNsForRecover.resolve();
      await withTimeout("holdTxRecover commit", holdTxRecover);
      const summary = await withTimeout("recoverStale after lock release", blockedRecover);
      assert.equal(recoverFinished, true);
      assert.ok(summary.failedPermanent >= 1);
    } finally {
      releaseNsForRecover.resolve();
      await holdTxRecover.catch(() => {});
      await blockedRecover?.catch(() => {});
    }
  },
);
