import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import pg from "pg";
import { resolveApprovedHarness } from "../../apps/controller/src/composition/production-harness.ts";
import {
  DependencyUnavailableError,
  PostgresPlatformState,
  PostgresWorkQueue,
  type PostgresWorkQueueOptions,
} from "../../packages/occ/src/index.ts";
import {
  seedSessionRevision,
  sessionAttempt,
} from "../conformance/repository-sessions.contract.ts";
import { createStrandsCredentialProxyInstallationConfiguration } from "../helpers/installation-driver-configuration.ts";
import { loadInstallationFile } from "../helpers/installation-file.ts";
import { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { databaseUrl, requiresPostgres, testPool } from "../helpers/postgres-database.mjs";
import {
  waitForLockWaiter,
  withNamespaceChildInsert,
  withNamespaceLockHeld,
} from "../helpers/postgres-locks.ts";
import { prepareCaseDatabase } from "../helpers/postgres-platform-state.ts";
import { waitFor } from "../helpers/wait-for.ts";

type AgentApp = Awaited<ReturnType<typeof createPostgresAgentApp>>;
type RepositoryCleanup = Awaited<ReturnType<PostgresWorkQueue["enqueueRepositoryCleanup"]>>;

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

async function requireEmptyQueue(pool: pg.Pool, phase: "before" | "after"): Promise<void> {
  const { rows } = await pool.query<{ idempotency_key: string }>(
    "SELECT idempotency_key FROM occ.controller_work WHERE state IN ('queued', 'claimed') LIMIT 1",
  );
  assert.equal(
    rows.length,
    0,
    phase === "before"
      ? `queue-draining lock tests require an owned database with no pre-existing active work (found ${rows[0]?.idempotency_key ?? "none"})`
      : `queue-draining lock tests must leave no active work behind (found ${rows[0]?.idempotency_key ?? "none"})`,
  );
}

// Recovery compares lease_expires_at with the database clock, so wait on that clock.
async function waitForLeaseExpiry(observer: pg.Pool, idempotencyKey: string): Promise<void> {
  await waitFor(
    `lease on ${idempotencyKey} to expire`,
    async () => {
      const { rows } = await observer.query<{ expired: boolean }>(
        `SELECT lease_expires_at <= clock_timestamp() AS expired
           FROM occ.controller_work WHERE idempotency_key = $1`,
        [idempotencyKey],
      );
      return rows[0]?.expired === true ? true : undefined;
    },
    { timeoutMs: 5_000 },
  );
}

/**
 * Stops the Agent through the API, claims the stop work that API recorded on a short lease, and
 * waits until the lease expires. With maxAttempts 1 the claim is exhausted, so recoverStale()
 * fails it permanently. Returns the work's idempotency key.
 */
async function claimExpiredStopWork(
  agentApp: AgentApp,
  state: PostgresPlatformState,
  observer: pg.Pool,
  queueOptions: PostgresWorkQueueOptions,
  namespaceId: string,
  agentId: string,
): Promise<string> {
  const stopped = await agentApp.inject(
    "POST",
    `/namespaces/${namespaceId}/agents/${agentId}/stop`,
  );
  assert.equal(stopped.statusCode, 202, stopped.body);
  const claim = await state.transactWithQueue((_unit, queue) => queue.claim(), queueOptions);
  assert.ok(claim, "the stop work must be claimable");
  assert.equal(claim.agentId, agentId);
  assert.equal(claim.agentTarget, "stopped");
  await waitForLeaseExpiry(observer, claim.idempotencyKey);
  return claim.idempotencyKey;
}

test(
  "occ schema functions lock occ.namespaces with FOR NO KEY UPDATE and never FOR UPDATE",
  requiresPostgres,
  async (t) => {
    // A text tripwire for any function added later. It checks SQL text, not lock behavior; the
    // other cases in this file exercise the converted locks on a live database.
    const pool = testPool(t, { connectionString: databaseUrl, max: 2 });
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
      "finalize_agent_deletion_result",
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
    const caseDatabaseUrl = await prepareCaseDatabase(t, {
      lane: "postgres-platform",
      testFile: import.meta.url,
    });
    assert.ok(caseDatabaseUrl);
    // Independent connection pools so session A, session B, and observers never contend on pool slots.
    const poolA = testPool(t, { connectionString: caseDatabaseUrl, max: 2 });
    const poolB = testPool(t, { connectionString: caseDatabaseUrl, max: 2 });
    const observer = testPool(t, { connectionString: caseDatabaseUrl, max: 2 });
    await requireEmptyQueue(observer, "before");
    // Record controller work as production does, so API calls below queue their real work.
    const agentApp = await createPostgresAgentApp(t, {
      label: "ns-locking",
      authSecret: "namespace-locking-postgres-test-secret-minimum-32-chars",
      bootstrapDatabaseUrl: caseDatabaseUrl,
      controllerOptions: { recordOperations: true },
    });
    const { namespace, agent } = await agentApp.deployAgent("ns-locking");
    const installationId = agentApp.controller.installation.id;
    const actorId = agentApp.principal.id;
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
    let txB: Promise<void> | undefined;
    try {
      holderPid = await withTimeout("session A lockNamespace", lockHeld.promise);
      // 1a) Session B inserts a child row of the locked Namespace without waiting for session A:
      // the foreign-key check's FOR KEY SHARE does not conflict with FOR NO KEY UPDATE.
      await withNamespaceChildInsert(
        t,
        stateB,
        { namespaceId: namespace.id, agentId: agent.id, actorId },
        async () => {},
      );

      // 1b) holdAgentAuditResource (FOR SHARE NOWAIT) must reject with DependencyUnavailableError
      // (SQLSTATE 55P03) and clean up its transaction rather than returning false.
      await assert.rejects(
        withTimeout(
          "holdAgentAuditResource FOR SHARE NOWAIT contention",
          stateB.transact((unit) =>
            stateB.holdAgentAuditResource(unit, installationId, namespace.id, agent.id, "evidence"),
          ),
        ),
        (error: unknown) => error instanceof DependencyUnavailableError,
      );

      // 1c) Second explicit lockNamespace() must still block behind session A until release.
      let secondAcquired = false;
      txB = stateB.transact(async (unit) => {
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
      await txB?.catch(() => {});
    }

    // 2) Reverse FOR SHARE direction: explicit lockNamespace must block behind a held FOR SHARE lock.
    const shareClient = await poolA.connect();
    let shareActive = false;
    let blockedLocker: Promise<void> | undefined;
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
      blockedLocker = stateB.transact(async (unit) => {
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
      await blockedLocker?.catch(() => {});
    }

    // 3) Lock-upgrade probe on Namespace deletion completion. The worker completes deletion in the
    // transaction that holds lockNamespace(): purgeNamespace() runs
    // occ.purge_namespace_plugin_releases, then markNamespaceDeleted() tombstones the row. Both
    // lock the deleting Namespace again, and neither may need a stronger mode than a concurrent
    // FOR KEY SHARE allows. Deletion requires an empty Namespace, so it has no Agent to own stop
    // work; session B takes the lock mode of PostgreSQL's foreign-key check directly and writes
    // nothing.
    const createdNs = await agentApp.inject("POST", "/namespaces", {
      name: `ns-upgrade-probe-${randomUUID().slice(0, 8)}`,
    });
    assert.equal(createdNs.statusCode, 201, createdNs.body);
    const deletingNsId = createdNs.json().data.id as string;
    // No worker runs in this fixture; apply the Namespace setup as deployAgent() does.
    await agentApp.controller.handleNamespaceLifecycle(actorId, deletingNsId, "ready");
    const deleteRequested = await agentApp.inject("DELETE", `/namespaces/${deletingNsId}`);
    assert.equal(deleteRequested.statusCode, 202, deleteRequested.body);

    const keyShareClient = await poolB.connect();
    let keyShareActive = false;
    try {
      await keyShareClient.query("BEGIN");
      keyShareActive = true;
      await keyShareClient.query("SELECT 1 FROM occ.namespaces WHERE id = $1 FOR KEY SHARE", [
        deletingNsId,
      ]);
      await withTimeout(
        "Namespace deletion completion without lock upgrade",
        stateA.transact(async (unit) => {
          const locked = await unit.namespaces.lockNamespace(deletingNsId);
          assert.equal(locked?.status, "deleting");
          await unit.pluginReleases.purgeNamespace(deletingNsId);
          const tombstone = await unit.namespaces.markNamespaceDeleted(
            deletingNsId,
            new Date().toISOString(),
          );
          assert.ok(tombstone?.deletedAt);
          // The State contract makes a repeated call return the same tombstone. That idempotent
          // branch is the one that locks the deleted row FOR NO KEY UPDATE.
          assert.deepEqual(
            await unit.namespaces.markNamespaceDeleted(deletingNsId, new Date().toISOString()),
            tombstone,
          );
        }),
      );
    } finally {
      if (keyShareActive) {
        await keyShareClient.query("ROLLBACK").catch(() => {});
      }
      keyShareClient.release();
    }

    // 4) The changed work-queue statements (enqueueRepositoryCleanup, and recoverStale's
    // continuingMaintenanceSql and transferRepositoryCleanupSql) must still wait behind
    // lockNamespace() and must not wait behind a concurrent child insert. These queues are not
    // limited to one Namespace: claim() and recoverStale() act on all work in this file's database.
    const rollbackHold = stateA.transact(async (unit) => {
      await unit.namespaces.lockNamespace(namespace.id);
      throw new Error("intentional rollback");
    });
    await assert.rejects(rollbackHold, /intentional rollback/);
    // Rolling back releases the Namespace lock: a FOR SHARE NOWAIT hold would fail at once
    // (as in 1b) if the row were still locked.
    assert.equal(
      await stateB.transact((unit) =>
        stateB.holdAgentAuditResource(unit, installationId, namespace.id, agent.id, "evidence"),
      ),
      true,
    );

    const {
      namespace: queueNs,
      agent: queueAgent,
      revision: cleanupRevision,
    } = await agentApp.deployAgent("ns-locking-queue");
    const queueOwner = { namespaceId: queueNs.id, agentId: queueAgent.id, actorId };
    const longLeaseQueue = {
      maxAttempts: 1,
      leaseDurationMs: 60_000,
    } satisfies PostgresWorkQueueOptions;
    const shortLeaseQueue = {
      maxAttempts: 1,
      leaseDurationMs: 25,
    } satisfies PostgresWorkQueueOptions;

    // Complete the work queued so far (Namespace setup and deletion, the first deployment) in
    // claim order until cleanupRevision's deployment work is claimed. That unactivated candidate
    // claim is the failed-preparation repository cleanup source in 4a, and nothing else stays
    // queued for the claims below.
    let claimed = await stateA.transactWithQueue((_unit, queue) => queue.claim(), longLeaseQueue);
    while (claimed !== undefined && claimed.revisionId !== cleanupRevision.id) {
      const earlier = claimed;
      await stateA.transactWithQueue((_unit, queue) => queue.complete(earlier), longLeaseQueue);
      claimed = await stateA.transactWithQueue((_unit, queue) => queue.claim(), longLeaseQueue);
    }
    assert.ok(claimed, "the failed-preparation revision's deployment work must be queued");
    const cleanupClaim = claimed;
    assert.equal(cleanupClaim.idempotencyKey, `agent_revision:${cleanupRevision.id}:reconcile`);
    const cleanupOwner = {
      namespaceId: queueNs.id,
      agentId: queueAgent.id,
      revisionId: cleanupRevision.id,
    };

    // 4a) enqueueRepositoryCleanup() locks the Namespace (namespace_owner): it must block behind
    // lockNamespace() and must not wait behind a concurrent child insert. The worker registers
    // "failed-preparation" cleanup under a deployment claim that fails with runtime retirement;
    // that purpose inserts cleanup work without needing a closing repository session.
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
    let blockedCleanupCall: Promise<RepositoryCleanup> | undefined;
    let registeredCleanup: RepositoryCleanup;
    try {
      const cleanupBlockerPid = await withTimeout(
        "lockNamespace before enqueueRepositoryCleanup",
        nsHoldForCleanup.promise,
      );
      blockedCleanupCall = stateB.transactWithQueue(async (_unit, queue) => {
        const registered = await queue.enqueueRepositoryCleanup(
          cleanupClaim,
          cleanupOwner,
          "failed-preparation",
        );
        enqueueCleanupFinished = true;
        return registered;
      }, longLeaseQueue);
      await waitFor(
        "enqueueRepositoryCleanup to block behind explicit lockNamespace",
        async () => {
          const { rows } = await observer.query<{ pid: number }>(
            `SELECT pid FROM pg_stat_activity
              WHERE datname = current_database()
                AND wait_event_type = 'Lock'
                AND $1::int = ANY(pg_blocking_pids(pid))
                AND query LIKE '%namespace_owner AS MATERIALIZED%'`,
            [cleanupBlockerPid],
          );
          return rows.length > 0 ? true : undefined;
        },
        { timeoutMs: 5_000 },
      );
      assert.equal(enqueueCleanupFinished, false);
      releaseNsForCleanup.resolve();
      await withTimeout("holdTxCleanup commit", holdTxCleanup);
      registeredCleanup = await withTimeout(
        "enqueueRepositoryCleanup after lock release",
        blockedCleanupCall,
      );
      assert.equal(enqueueCleanupFinished, true);
    } finally {
      releaseNsForCleanup.resolve();
      await holdTxCleanup.catch(() => {});
      await blockedCleanupCall?.catch(() => {});
    }
    assert.ok(registeredCleanup, "failed-preparation must register cleanup work");
    assert.equal(registeredCleanup.state, "queued");
    assert.equal(registeredCleanup.revisionId, cleanupRevision.id);

    // The same claim must not wait behind a concurrent child insert of the Namespace. The
    // repeated registration returns the queued cleanup work instead of adding another row.
    const repeatedCleanup = await withNamespaceChildInsert(t, stateA, queueOwner, () =>
      withTimeout(
        "enqueueRepositoryCleanup while a concurrent child insert holds FOR KEY SHARE",
        stateB.transactWithQueue(
          (_unit, queue) =>
            queue.enqueueRepositoryCleanup(cleanupClaim, cleanupOwner, "failed-preparation"),
          longLeaseQueue,
        ),
      ),
    );
    assert.equal(repeatedCleanup?.idempotencyKey, registeredCleanup.idempotencyKey);
    // Fail the deployment permanently and complete its terminal retirement cleanup, leaving
    // activeRevisionId unset as production does when preparation fails.
    await stateA.transactWithQueue(
      (_unit, queue) => queue.fail(cleanupClaim, { code: "COMPUTE_PREPARATION_FAILED" }),
      longLeaseQueue,
    );
    const cleanupWork = await stateA.transactWithQueue(
      (_unit, queue) => queue.claim(),
      longLeaseQueue,
    );
    assert.ok(cleanupWork, "the registered cleanup work must be claimable");
    assert.equal(cleanupWork.idempotencyKey, registeredCleanup.idempotencyKey);
    await stateA.transactWithQueue((_unit, queue) => queue.complete(cleanupWork), longLeaseQueue);
    assert.equal(
      (await stateA.read((view) => view.agents.findAgent(queueNs.id, queueAgent.id)))
        ?.activeRevisionId,
      undefined,
    );

    // 4b) Deploy and activate a separate revision for maintenance recovery (continuingMaintenanceSql)
    // and stop recovery (4c/4d), keeping cleanupRevision retired and unactivated.
    const secondDeploy = await agentApp.inject(
      "POST",
      `/namespaces/${queueNs.id}/agents/${queueAgent.id}/deploy`,
      { development: true },
    );
    assert.equal(secondDeploy.statusCode, 202, secondDeploy.body);
    const maintRevisionId = secondDeploy.json().data.id as string;
    assert.notEqual(maintRevisionId, cleanupRevision.id);
    const secondDeployClaim = await stateA.transactWithQueue(
      (_unit, queue) => queue.claim(),
      longLeaseQueue,
    );
    assert.equal(secondDeployClaim?.idempotencyKey, `agent_revision:${maintRevisionId}:reconcile`);
    await stateA.transact(async (unit) => {
      const active = await unit.agents.compareAndSetActiveRevision(
        queueNs.id,
        queueAgent.id,
        undefined,
        maintRevisionId,
      );
      assert.ok(active, "second revision must activate for maintenance recovery lock test");
    });
    await stateA.transactWithQueue(
      (_unit, queue) => queue.complete(secondDeployClaim),
      longLeaseQueue,
    );

    // continuingMaintenanceSql: recovery of an expired, exhausted maintenance claim of the
    // active, running revision fails it and queues the next bucket, without waiting behind a
    // concurrent child insert. The worker's enqueueMaintenance() numbers buckets as
    // floor((now + interval) / interval); 30 seconds is the repository maintenance default.
    const maintenanceBucket = Math.floor(Date.now() / 30_000) + 1;
    const maintKey = `agent_revision:${maintRevisionId}:maintenance:${maintenanceBucket}`;
    const nextMaintKey = `agent_revision:${maintRevisionId}:maintenance:${maintenanceBucket + 1}`;
    await stateB.transactWithQueue(
      (_unit, queue) =>
        queue.enqueue({
          idempotencyKey: maintKey,
          namespaceId: queueNs.id,
          agentId: queueAgent.id,
          revisionId: maintRevisionId,
          actorId,
        }),
      shortLeaseQueue,
    );
    const maintClaim = await stateB.transactWithQueue(
      (_unit, queue) => queue.claim(),
      shortLeaseQueue,
    );
    assert.equal(maintClaim?.idempotencyKey, maintKey);
    await waitForLeaseExpiry(observer, maintKey);

    const maintRecovery = await withNamespaceChildInsert(t, stateA, queueOwner, () =>
      withTimeout(
        "recoverStale (continuingMaintenanceSql) while a concurrent child insert holds FOR KEY SHARE",
        stateB.transactWithQueue((_unit, queue) => queue.recoverStale(), shortLeaseQueue),
      ),
    );
    assert.ok(
      maintRecovery.failedPermanent >= 1,
      `continuingMaintenanceSql must settle expired maintenance claim (got ${JSON.stringify(maintRecovery)})`,
    );
    const maintRows = await poolB.query<{ idempotency_key: string; state: string }>(
      `SELECT idempotency_key, state FROM occ.controller_work
        WHERE idempotency_key IN ($1, $2) ORDER BY idempotency_key`,
      [maintKey, nextMaintKey],
    );
    assert.deepEqual(maintRows.rows, [
      { idempotency_key: maintKey, state: "failed_permanent" },
      { idempotency_key: nextMaintKey, state: "queued" },
    ]);
    // Settle the future maintenance bucket so standalone runs sharing OCC_TEST_DATABASE_URL
    // start later queue-draining cases with an empty active queue.
    await poolB.query(
      "UPDATE occ.controller_work SET available_at = clock_timestamp() WHERE idempotency_key = $1",
      [nextMaintKey],
    );
    const nextMaintClaim = await stateB.transactWithQueue(
      (_unit, queue) => queue.claim(),
      longLeaseQueue,
    );
    assert.equal(nextMaintClaim?.idempotencyKey, nextMaintKey);
    await stateB.transactWithQueue(
      (_unit, queue) => queue.complete(nextMaintClaim),
      longLeaseQueue,
    );

    // 4c) transferRepositoryCleanupSql: recovery of an expired, exhausted stop claim fails it
    // through cleanup_namespaces without waiting behind a concurrent child insert.
    const stopKey = await claimExpiredStopWork(
      agentApp,
      stateB,
      observer,
      shortLeaseQueue,
      queueNs.id,
      queueAgent.id,
    );
    const transferRecovery = await withNamespaceChildInsert(t, stateA, queueOwner, () =>
      withTimeout(
        "recoverStale (transferRepositoryCleanupSql) while a concurrent child insert holds FOR KEY SHARE",
        stateB.transactWithQueue((_unit, queue) => queue.recoverStale(), shortLeaseQueue),
      ),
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

    // 4d) Verify recoverStale() (transferRepositoryCleanupSql / cleanup_namespaces) still
    // blocks behind explicit lockNamespace() when eligible exhausted work is present. A repeated
    // stop request records new stop work for the already stopped Agent.
    const stopKey4d = await claimExpiredStopWork(
      agentApp,
      stateB,
      observer,
      shortLeaseQueue,
      queueNs.id,
      queueAgent.id,
    );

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
      const stopState4d = await observer.query<{ state: string }>(
        "SELECT state FROM occ.controller_work WHERE idempotency_key = $1",
        [stopKey4d],
      );
      assert.equal(stopState4d.rows[0]?.state, "failed_permanent");
    } finally {
      releaseNsForRecover.resolve();
      await holdTxRecover.catch(() => {});
      await blockedRecover?.catch(() => {});
    }
    await requireEmptyQueue(observer, "after");
  },
);

test(
  "PostgresWorkQueue.recoverStale with stagedRetirementDriver uses FOR NO KEY UPDATE on occ.namespaces without stalling FK writes",
  requiresPostgres,
  async (t) => {
    const caseDatabaseUrl = await prepareCaseDatabase(t, {
      lane: "postgres-platform",
      testFile: import.meta.url,
    });
    assert.ok(caseDatabaseUrl);
    // Independent connection pools so session A, session B, and observers never contend on pool slots.
    const poolA = testPool(t, { connectionString: caseDatabaseUrl, max: 2 });
    const poolB = testPool(t, { connectionString: caseDatabaseUrl, max: 2 });
    const observer = testPool(t, { connectionString: caseDatabaseUrl, max: 2 });
    await requireEmptyQueue(observer, "before");
    // Record controller work as production does, so the stop API calls below queue stop work.
    const agentApp = await createPostgresAgentApp(t, {
      label: "ns-locking-staged",
      authSecret: "namespace-locking-staged-retirement-test-secret-min-32",
      bootstrapDatabaseUrl: caseDatabaseUrl,
      controllerOptions: { recordOperations: true },
    });
    const { namespace, agent } = await agentApp.deployAgent("ns-locking-staged");
    const owner = { namespaceId: namespace.id, agentId: agent.id, actorId: agentApp.principal.id };
    const stateA = new PostgresPlatformState(poolA);
    const stateB = new PostgresPlatformState(poolB);

    // Select the Strands Box Credential Proxy from a production-shaped Installation file, and set
    // stagedRetirementDriver from it the way the worker does.
    const installation = await loadInstallationFile(
      t,
      createStrandsCredentialProxyInstallationConfiguration(),
    );
    const proxy = installation?.credentialDeliveryRegistration?.require("credential_proxy");
    assert.ok(proxy, "the Installation must select a Credential Proxy");
    assert.equal(proxy.requiresRuntimeRetirementForWithdrawal, true);
    const stagedRetirementDriver = { id: proxy.id, implementation: proxy.implementation };
    const longLeaseQueue = {
      maxAttempts: 1,
      leaseDurationMs: 60_000,
    } satisfies PostgresWorkQueueOptions;
    const stagedShortLeaseQueue = {
      maxAttempts: 1,
      leaseDurationMs: 25,
      stagedRetirementDriver,
    } satisfies PostgresWorkQueueOptions;

    // Complete all work queued during fixture setup. These queues are not limited to one
    // Namespace, so the claims below then see only the stop work each case creates.
    for (;;) {
      const existing = await stateA.transactWithQueue(
        (_unit, queue) => queue.claim(),
        longLeaseQueue,
      );
      if (existing === undefined) {
        break;
      }
      await stateA.transactWithQueue((_unit, queue) => queue.complete(existing), longLeaseQueue);
    }

    // Each case recovers a claimed, expired, attempt-exhausted stop, so recoverStale() enters
    // lock_sources -> locked_namespaces (FOR NO KEY UPDATE OF namespace) and locked_agents.
    const claimExpiredStop = () =>
      claimExpiredStopWork(
        agentApp,
        stateB,
        observer,
        stagedShortLeaseQueue,
        namespace.id,
        agent.id,
      );

    // (a) Recovering exhausted work under stagedRetirementDriver must NOT stall behind an
    // uncommitted child insert holding PostgreSQL FK FOR KEY SHARE on occ.namespaces. The child
    // insert's Agent foreign key is deferred to commit, so it does not contend on locked_agents
    // (FOR UPDATE OF agent).
    const keyA = await claimExpiredStop();
    const summaryA = await withNamespaceChildInsert(t, stateA, owner, () =>
      withTimeout(
        "staged recoverStale while uncommitted FK FOR KEY SHARE is held",
        new PostgresWorkQueue(poolB, stagedShortLeaseQueue).recoverStale(),
      ),
    );
    assert.ok(
      summaryA.failedPermanent >= 1,
      `staged recoverStale must exhaust expired claim while FK FOR KEY SHARE is held (got ${JSON.stringify(summaryA)})`,
    );
    const rowA = await poolB.query<{ state: string }>(
      "SELECT state FROM occ.controller_work WHERE idempotency_key = $1",
      [keyA],
    );
    assert.equal(rowA.rows[0]?.state, "failed_permanent");

    // (b) While staged recoverStale() holds its locked_namespaces row lock inside an explicit
    // READ COMMITTED transaction, a concurrent child insert (FK FOR KEY SHARE on occ.namespaces)
    // must complete without stalling, while a concurrent lockNamespace() still blocks (proving
    // recoverStale actually holds the Namespace lock).
    const keyB = await claimExpiredStop();
    const recoverLockHeld = deferred<number>();
    const releaseRecoverB = deferred<void>();
    const txRecoverB = stateB.transactWithQueue(
      async (unit, queue) => {
        const summary = await queue.recoverStale();
        assert.ok(
          summary.failedPermanent >= 1,
          `staged recoverStale inside READ COMMITTED tx must settle expired claim (got ${JSON.stringify(summary)})`,
        );
        const pidRow = await stateB.queryInTransaction(unit, "SELECT pg_backend_pid() AS pid");
        recoverLockHeld.resolve(Number((pidRow.rows[0] as { pid: number }).pid));
        await releaseRecoverB.promise;
      },
      { ...stagedShortLeaseQueue, readCommitted: true },
    );
    t.after(() => releaseRecoverB.resolve());
    let concurrentNsLockAcquired = false;
    let blockedNsLock: Promise<void> | undefined;
    try {
      const recoverHolderPid = await withTimeout(
        "staged recoverStale to hold Namespace lock",
        recoverLockHeld.promise,
      );

      // Concurrent child insert referencing occ.namespaces(id) must complete immediately.
      await withNamespaceChildInsert(t, stateA, owner, async () => {});

      // Positive control: a concurrent explicit lockNamespace() must still block behind
      // txRecoverB until txRecoverB commits and releases its FOR NO KEY UPDATE lock.
      blockedNsLock = stateA.transact(async (unit) => {
        const locked = await unit.namespaces.lockNamespace(namespace.id);
        assert.ok(locked);
        concurrentNsLockAcquired = true;
      });
      await waitFor(
        "lockNamespace to block behind staged recoverStale Namespace lock",
        async () => {
          const { rows } = await observer.query<{ pid: number }>(
            `SELECT pid FROM pg_stat_activity
              WHERE datname = current_database()
                AND wait_event_type = 'Lock'
                AND $1::int = ANY(pg_blocking_pids(pid))
                AND query LIKE '%FROM occ.namespaces%'
                AND query LIKE '%FOR NO KEY UPDATE%'`,
            [recoverHolderPid],
          );
          return rows.length > 0 ? true : undefined;
        },
        { timeoutMs: 5_000 },
      );
      assert.equal(concurrentNsLockAcquired, false);

      releaseRecoverB.resolve();
      await withTimeout("txRecoverB commit", txRecoverB);
      await withTimeout("lockNamespace after staged recoverStale commit", blockedNsLock);
      assert.equal(concurrentNsLockAcquired, true);
      const rowB = await poolB.query<{ state: string }>(
        "SELECT state FROM occ.controller_work WHERE idempotency_key = $1",
        [keyB],
      );
      assert.equal(rowB.rows[0]?.state, "failed_permanent");
    } finally {
      releaseRecoverB.resolve();
      await txRecoverB.catch(() => {});
      await blockedNsLock?.catch(() => {});
    }

    // (c) Staged recoverStale() must still serialize behind a concurrent Namespace
    // FOR NO KEY UPDATE / withdrawal transaction and only commit after that lock releases.
    const keyC = await claimExpiredStop();
    const holdPidC = deferred<number>();
    const releaseHoldC = deferred<void>();
    const txHoldC = stateA.transact(async (unit) => {
      const locked = await unit.namespaces.lockNamespace(namespace.id);
      assert.ok(locked);
      const pidRow = await stateA.queryInTransaction(unit, "SELECT pg_backend_pid() AS pid");
      holdPidC.resolve(Number((pidRow.rows[0] as { pid: number }).pid));
      await releaseHoldC.promise;
    });
    t.after(() => releaseHoldC.resolve());
    let recoverCFinished = false;
    let blockedRecoverC: Promise<{ failedPermanent: number }> | undefined;
    try {
      const blockerPid = await withTimeout(
        "lockNamespace before staged recoverStale",
        holdPidC.promise,
      );
      blockedRecoverC = new PostgresWorkQueue(poolB, stagedShortLeaseQueue)
        .recoverStale()
        .then((summary) => {
          recoverCFinished = true;
          return summary;
        });
      await waitFor(
        "staged recoverStale to block on locked_namespaces FOR NO KEY UPDATE",
        async () => {
          // pg_stat_activity.query truncates at track_activity_query_size (1024B) before
          // locked_namespaces; match the unique prefix of the stagedRetirementDriver locking
          // statement. blockerPid holds only the Namespace lock, so blocking on it proves the wait.
          const { rows } = await observer.query<{ pid: number }>(
            `SELECT pid FROM pg_stat_activity
              WHERE datname = current_database()
                AND wait_event_type = 'Lock'
                AND $1::int = ANY(pg_blocking_pids(pid))
                AND query LIKE 'WITH stale_candidates AS MATERIALIZED%'`,
            [blockerPid],
          );
          return rows.length > 0 ? true : undefined;
        },
        { timeoutMs: 5_000 },
      );
      assert.equal(recoverCFinished, false);

      releaseHoldC.resolve();
      await withTimeout("txHoldC commit", txHoldC);
      const summaryC = await withTimeout(
        "staged recoverStale after Namespace lock release",
        blockedRecoverC,
      );
      assert.equal(recoverCFinished, true);
      assert.ok(summaryC.failedPermanent >= 1);
      const rowC = await poolB.query<{ state: string }>(
        "SELECT state FROM occ.controller_work WHERE idempotency_key = $1",
        [keyC],
      );
      assert.equal(rowC.rows[0]?.state, "failed_permanent");
    } finally {
      releaseHoldC.resolve();
      await txHoldC.catch(() => {});
      await blockedRecoverC?.catch(() => {});
    }
    await requireEmptyQueue(observer, "after");
  },
);

test(
  "repository session attempt insert under lockNamespace() neither waits for nor blocks a concurrent Namespace child insert",
  requiresPostgres,
  async (t) => {
    const agentApp = await createPostgresAgentApp(t, {
      label: "ns-locking-attempt",
      authSecret: "namespace-locking-attempt-insert-test-secret-min-32",
    });
    // A ready Namespace and a running Agent whose admitted revision carries a repository
    // binding: the state in which the worker opens repository sessions.
    const { revision } = await seedSessionRevision(agentApp.state);
    const owner = {
      namespaceId: revision.namespaceId,
      agentId: revision.agentId,
      actorId: agentApp.principal.id,
    };
    const poolA = testPool(t, { connectionString: databaseUrl, max: 2 });
    const poolB = testPool(t, { connectionString: databaseUrl, max: 2 });
    const stateA = new PostgresPlatformState(poolA);
    const stateB = new PostgresPlatformState(poolB);

    // The worker inserts an attempt after lockNamespace() and lockAgent() in the same
    // transaction. Both BEFORE INSERT triggers (guard_repository_session_attempt and
    // guard_repository_session_withdrawal) lock the Namespace row again. A FOR UPDATE there
    // would upgrade the transaction's lock: the insert would wait for a concurrent child
    // insert's FOR KEY SHARE, and later child inserts would wait until the attempt commits.
    const attempt = sessionAttempt(revision);
    let opening: Promise<void> | undefined;
    try {
      await withNamespaceChildInsert(t, stateA, owner, async () => {
        const attemptInserted = deferred<void>();
        const releaseAttempt = deferred<void>();
        opening = stateB.transact(async (unit) => {
          await unit.namespaces.lockNamespace(owner.namespaceId);
          await unit.agents.lockAgent(owner.namespaceId, owner.agentId);
          await unit.repositorySessions.createAttempt(attempt);
          attemptInserted.resolve();
          await releaseAttempt.promise;
        });
        try {
          await withTimeout(
            "attempt insert while a concurrent child insert holds FOR KEY SHARE",
            Promise.race([attemptInserted.promise, opening]),
          );
          await withNamespaceChildInsert(t, stateA, owner, async () => {});
        } finally {
          releaseAttempt.resolve();
        }
        await withTimeout("attempt commit", opening);
      });
    } finally {
      await opening?.catch(() => {});
    }

    const stored = await agentApp.state.read((view) =>
      view.repositorySessions.findAttempt(attempt.admissionId),
    );
    assert.equal(stored?.phase, "opening");
  },
);

test(
  "Agent deletion finalization neither waits for nor blocks a concurrent Namespace child insert",
  requiresPostgres,
  async (t) => {
    const caseDatabaseUrl = await prepareCaseDatabase(t, {
      lane: "postgres-platform",
      testFile: import.meta.url,
    });
    assert.ok(caseDatabaseUrl);
    const poolA = testPool(t, { connectionString: caseDatabaseUrl, max: 2 });
    const poolB = testPool(t, { connectionString: caseDatabaseUrl, max: 2 });
    await requireEmptyQueue(poolA, "before");
    // Record controller work as production does, so the delete API call queues deletion work.
    const agentApp = await createPostgresAgentApp(t, {
      label: "ns-locking-delete",
      authSecret: "namespace-locking-agent-delete-test-secret-min-32",
      bootstrapDatabaseUrl: caseDatabaseUrl,
      controllerOptions: { recordOperations: true },
    });
    const { namespace, agent } = await agentApp.deployAgent("ns-locking-delete");
    const owner = { namespaceId: namespace.id, agentId: agent.id, actorId: agentApp.principal.id };
    // A second Agent in the same Namespace, never deployed, deleted through the API.
    const created = await agentApp.inject("POST", `/namespaces/${namespace.id}/agents`, {
      name: `ns-locking-deleted ${randomUUID()}`,
      configurationId: agent.configurationId,
      harnessAuth: { method: "runtime" },
    });
    assert.equal(created.statusCode, 201, created.body);
    const deletedAgentId = created.json().data.id as string;
    const deleteRequested = await agentApp.inject(
      "DELETE",
      `/namespaces/${namespace.id}/agents/${deletedAgentId}`,
    );
    assert.equal(deleteRequested.statusCode, 202, deleteRequested.body);

    const stateA = new PostgresPlatformState(poolA);
    const stateB = new PostgresPlatformState(poolB);
    const queueOptions = {
      maxAttempts: 1,
      leaseDurationMs: 60_000,
    } satisfies PostgresWorkQueueOptions;

    // Complete earlier fixture work in claim order until the deletion work is claimed.
    let claimed = await stateB.transactWithQueue((_unit, queue) => queue.claim(), queueOptions);
    while (claimed !== undefined && claimed.agentId !== deletedAgentId) {
      const earlier = claimed;
      await stateB.transactWithQueue((_unit, queue) => queue.complete(earlier), queueOptions);
      claimed = await stateB.transactWithQueue((_unit, queue) => queue.claim(), queueOptions);
    }
    assert.ok(claimed, "the delete API must queue Agent deletion work");
    const deletionClaim = claimed;
    assert.equal(deletionClaim.agentTarget, "deleted");

    // A never-deployed Agent has no runtime to tear down, so the worker goes straight to
    // completeAgentDeletion() in its own transaction. occ.finalize_agent_deletion_result takes
    // that transaction's Namespace lock. With FOR UPDATE, finalization would wait for a
    // concurrent child insert's FOR KEY SHARE, and later child inserts would wait until it commits.
    let pendingFinalizing: ReturnType<PostgresWorkQueue["completeAgentDeletion"]> | undefined;
    try {
      await withNamespaceChildInsert(t, stateA, owner, async () => {
        const finalized = deferred<void>();
        const releaseFinalization = deferred<void>();
        const finalizing = stateB.transactWithQueue(async (_unit, queue) => {
          const result = await queue.completeAgentDeletion(
            deletionClaim,
            namespace.id,
            deletedAgentId,
          );
          finalized.resolve();
          await releaseFinalization.promise;
          return result;
        }, queueOptions);
        pendingFinalizing = finalizing;
        try {
          await withTimeout(
            "Agent deletion finalization while a concurrent child insert holds FOR KEY SHARE",
            Promise.race([finalized.promise, finalizing]),
          );
          await withNamespaceChildInsert(t, stateA, owner, async () => {});
        } finally {
          releaseFinalization.resolve();
        }
        const result = await withTimeout("Agent deletion finalization commit", finalizing);
        assert.notEqual(result, "cleanup-pending");
      });
    } finally {
      await pendingFinalizing?.catch(() => {});
    }

    assert.equal(
      await agentApp.state.read((view) => view.agents.findAgent(namespace.id, deletedAgentId)),
      undefined,
    );
    await requireEmptyQueue(poolA, "after");
  },
);

test(
  "Deploying different Agents in one Namespace does not rebuild unchanged IAM policy under the lock",
  requiresPostgres,
  async (t) => {
    const bootstrapDatabaseUrl = await prepareCaseDatabase(t, {
      lane: "postgres-platform",
      testFile: import.meta.url,
    });
    assert.ok(bootstrapDatabaseUrl);
    const { pool, state, controller, principal, deployAgent, inject } =
      await createPostgresAgentApp(t, {
        label: "deploy-lock",
        authSecret: randomUUID(),
        bootstrapDatabaseUrl,
        controllerOptions: { recordOperations: true },
      });
    const { namespace, agent } = await deployAgent("deploy-lock");
    const createDraft = async () => {
      const response = await inject("POST", `/namespaces/${namespace.id}/agents`, {
        name: randomUUID(),
        configurationId: agent.configurationId,
        harnessAuth: { method: "runtime" },
      });
      assert.equal(response.statusCode, 201, response.body);
      return response.json<{ data: { id: string } }>().data.id;
    };
    const peer = await createDraft();
    // Each idle draft adds a ServicePrincipal to the Installation policy.
    const unrelated = new Set<string>();
    for (let i = 0; i < 32; i++) {
      unrelated.add(await createDraft());
    }

    // Observe the real snapshots delivered to Native IAM, which indexes each immutable object
    // once. Hold the Namespace until both transactions have made their pre-lock decisions.
    const reads = t.mock.method(state, "loadNativeIAMState");
    const deploy = (agentId: string) =>
      controller.deployAgent(
        principal.id,
        { namespaceId: namespace.id, agentId, development: true },
        resolveApprovedHarness,
      );
    const pending: ReturnType<typeof deploy>[] = [];
    try {
      const boundary = await withNamespaceLockHeld(
        pool,
        namespace.id,
        async ({ waitForBlocked }) => {
          pending.push(deploy(agent.id));
          const first = await waitForBlocked("first deployment to wait on the Namespace");
          pending.push(deploy(peer));
          await waitForLockWaiter(pool, first, "second deployment to queue behind the first");
          return reads.mock.callCount();
        },
      );
      const revisions = await Promise.all(pending);
      assert.deepEqual(
        revisions.map((revision) => revision.agentId),
        [agent.id, peer],
      );

      const policies = await Promise.all(reads.mock.calls.map((call) => call.result));
      const before = new Set(policies.slice(0, boundary));
      const locked = policies.slice(boundary);
      assert.equal(before.size, 2, "each transaction must read its own policy");
      assert.ok(locked.length >= 2, "deployment must still recheck authority after the wait");
      const idlePrincipals = (policy: (typeof policies)[number]) => {
        assert.ok(policy);
        return policy.identities.filter(
          (identity) =>
            identity.kind === "service_principal" &&
            identity.agentId &&
            unrelated.has(identity.agentId),
        ).length;
      };
      for (const policy of before) {
        assert.equal(idlePrincipals(policy), unrelated.size);
      }
      const rebuilt = [...new Set(locked)].filter((policy) => !before.has(policy));
      const copies = rebuilt.reduce((total, policy) => total + idlePrincipals(policy), 0);
      t.diagnostic(`Unrelated ServicePrincipals indexed under the Namespace lock: ${copies}`);
      assert.equal(copies, 0);
    } finally {
      await Promise.allSettled(pending);
    }
  },
);
