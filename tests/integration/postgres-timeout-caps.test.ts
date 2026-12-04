import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { Pool, PoolClient } from "pg";

import { AuditEventFactory } from "../../packages/audit/src/index.ts";
import { PostgresPlatformState, type PostgresPool } from "../../packages/occ/src/index.ts";
import { ensurePostgresAgentBootstrap } from "../helpers/postgres-agent-app.mjs";
import { databaseUrl, requiresPostgres, testPool } from "../helpers/postgres-database.mjs";
import { waitFor } from "../helpers/wait-for.ts";

const authSecret = "postgres-timeout-caps-auth-secret-minimum-32";

interface ObservedClientQuery {
  readonly sql: string;
  readonly statementTimeout?: string | undefined;
  readonly lockTimeout?: string | undefined;
}

function wrapPoolWithObserver(
  pool: Pool,
  options: {
    readonly onBeforeQuery?: (client: PoolClient, sql: string) => Promise<void>;
    readonly recordedSql: string[];
  },
): PostgresPool {
  return {
    connect: async () => {
      const client = await pool.connect();
      return {
        query: async (statement, parameters) => {
          options.recordedSql.push(statement);
          if (options.onBeforeQuery) {
            await options.onBeforeQuery(client, statement);
          }
          return client.query(statement, parameters ? [...parameters] : undefined);
        },
        release: (destroy?: boolean | Error) => {
          client.release(destroy);
        },
      };
    },
    end: () => pool.end(),
  };
}

async function readSetting(pool: Pool, name: string): Promise<string> {
  const result = await pool.query<{ val: string }>("SELECT pg_catalog.current_setting($1) AS val", [
    name,
  ]);
  return result.rows[0]?.val ?? "";
}

test(
  "PostgreSQL timeout caps avoid pg_catalog.pg_settings and preserve units, tighter SET LOCAL limits, and restoration",
  requiresPostgres,
  async (t) => {
    await ensurePostgresAgentBootstrap(t, { label: "timeout-caps", authSecret });

    // Single-connection pool makes session-level baseline settings deterministic across calls.
    const rawPool = testPool(t, { connectionString: databaseUrl, max: 1 });
    const installation = await new PostgresPlatformState(rawPool).loadInstallation();
    assert.ok(installation, "Installation must be bootstrapped");

    const recordedSql: string[] = [];
    const observedAuditInserts: ObservedClientQuery[] = [];
    const observedAdvisoryLocks: ObservedClientQuery[] = [];

    const observedPool = wrapPoolWithObserver(rawPool, {
      recordedSql,
      onBeforeQuery: async (client, sql) => {
        if (sql.includes("INSERT INTO occ.audit_events")) {
          const r = await client.query<{ st: string; lt: string }>(
            "SELECT pg_catalog.current_setting('statement_timeout') AS st, pg_catalog.current_setting('lock_timeout') AS lt",
          );
          observedAuditInserts.push({
            sql,
            statementTimeout: r.rows[0]?.st,
            lockTimeout: r.rows[0]?.lt,
          });
        } else if (sql.includes("pg_advisory_xact_lock")) {
          const r = await client.query<{ lt: string }>(
            "SELECT pg_catalog.current_setting('lock_timeout') AS lt",
          );
          observedAdvisoryLocks.push({
            sql,
            lockTimeout: r.rows[0]?.lt,
          });
        }
      },
    });

    const state = new PostgresPlatformState(observedPool, { auditWriteTimeoutMs: 2_000 });
    const factory = new AuditEventFactory();

    // 1. auditSink.append with auditWriteTimeoutMs = 2000 across all PostgreSQL GUC_UNIT_MS formats
    const auditCases: readonly (readonly [baseline: string, expectedCapped: string])[] = [
      ["0", "2s"],
      ["30s", "2s"],
      ["1500ms", "1500ms"],
      ["2000ms", "2s"],
      ["1min", "2s"],
      ["2h", "2s"],
      ["1d", "2s"],
    ];

    for (const [baseline, expectedCapped] of auditCases) {
      await rawPool.query("SELECT pg_catalog.set_config('statement_timeout', $1, false)", [
        baseline,
      ]);
      await rawPool.query("SELECT pg_catalog.set_config('lock_timeout', $1, false)", [baseline]);
      const normalizedBaseline = await readSetting(rawPool, "statement_timeout");
      observedAuditInserts.length = 0;

      const event = factory.create({
        installationId: installation.id,
        action: "openclaw.api.request.result",
        kind: "api_request",
        outcome: "success",
        actorId: "timeout-caps-test",
        resource: { kind: "installation", id: installation.id },
        details: { case: baseline, nonce: randomUUID() },
      });
      await state.auditSink.append(event);
      await waitFor("the exact timeout probe to commit", async () => {
        const result = await rawPool.query("SELECT id FROM occ.audit_events WHERE id = $1", [
          event.id,
        ]);
        return result.rowCount === 1 ? true : undefined;
      });

      assert.equal(observedAuditInserts.length, 1, `expected one audit insert for ${baseline}`);
      assert.equal(
        observedAuditInserts[0]?.statementTimeout,
        expectedCapped,
        `statement_timeout for baseline=${baseline}`,
      );
      assert.equal(
        observedAuditInserts[0]?.lockTimeout,
        expectedCapped,
        `lock_timeout for baseline=${baseline}`,
      );
      // Session settings on the pooled connection must remain untouched after commit.
      assert.equal(
        await readSetting(rawPool, "statement_timeout"),
        normalizedBaseline,
        `session statement_timeout preserved for ${baseline}`,
      );
      assert.equal(
        await readSetting(rawPool, "lock_timeout"),
        normalizedBaseline,
        `session lock_timeout preserved for ${baseline}`,
      );
    }

    // 2. transactWithNativeIAMAuthority: caps lock_timeout to 5s during advisory lock and restores
    const authorityCases: readonly (readonly [baseline: string, expectedDuringLock: string])[] = [
      ["0", "5s"],
      ["30s", "5s"],
      ["1500ms", "1500ms"],
      ["1min", "5s"],
    ];

    for (const [baseline, expectedDuringLock] of authorityCases) {
      await rawPool.query("SELECT pg_catalog.set_config('lock_timeout', $1, false)", [baseline]);
      const normalizedBaseline = await readSetting(rawPool, "lock_timeout");
      observedAdvisoryLocks.length = 0;

      const restoredInWork: string | undefined = await state.transactWithNativeIAMAuthority(
        installation.id,
        "read",
        async (unit) => {
          const r = await state.queryInTransaction(
            unit,
            "SELECT pg_catalog.current_setting('lock_timeout') AS lt",
          );
          const row = r.rows[0];
          return typeof row === "object" &&
            row !== null &&
            "lt" in row &&
            typeof row.lt === "string"
            ? row.lt
            : undefined;
        },
      );

      assert.equal(observedAdvisoryLocks.length, 1, `expected advisory lock for ${baseline}`);
      assert.equal(
        observedAdvisoryLocks[0]?.lockTimeout,
        expectedDuringLock,
        `lock_timeout during advisory lock for baseline=${baseline}`,
      );
      assert.equal(
        restoredInWork,
        normalizedBaseline,
        `lock_timeout restored inside work() for baseline=${baseline}`,
      );
      assert.equal(
        await readSetting(rawPool, "lock_timeout"),
        normalizedBaseline,
        `session lock_timeout untouched after authority tx for baseline=${baseline}`,
      );
    }

    // 3. boundAgentAuditTransaction: caps unlimited/wider baselines, preserves tighter SET LOCAL,
    // and reverts cleanly across savepoint rollback and transaction commit.
    for (const [baseline, setTightLocal, expected] of [
      ["0", false, { lt: "1s", st: "3s", tt: "5s" }],
      ["30s", false, { lt: "1s", st: "3s", tt: "5s" }],
      ["30s", true, { lt: "800ms", st: "2s", tt: "4s" }],
    ] as const) {
      await rawPool.query("SELECT pg_catalog.set_config('lock_timeout', $1, false)", [baseline]);
      await rawPool.query("SELECT pg_catalog.set_config('statement_timeout', $1, false)", [
        baseline,
      ]);
      await rawPool.query("SELECT pg_catalog.set_config('transaction_timeout', $1, false)", [
        baseline,
      ]);

      const observed: { lt: string; st: string; tt: string } =
        await state.transactWithNativeIAMAuthority(installation.id, "read", async (unit) => {
          if (setTightLocal) {
            await state.queryInTransaction(unit, "SET LOCAL lock_timeout = '800ms'");
            await state.queryInTransaction(unit, "SET LOCAL statement_timeout = '2s'");
            await state.queryInTransaction(unit, "SET LOCAL transaction_timeout = '4s'");
          }
          await state.queryInTransaction(unit, "SAVEPOINT before_bound");
          await state.boundAgentAuditTransaction(unit);
          const r = await state.queryInTransaction(
            unit,
            `SELECT pg_catalog.current_setting('lock_timeout') AS lt,
                    pg_catalog.current_setting('statement_timeout') AS st,
                    pg_catalog.current_setting('transaction_timeout') AS tt`,
          );
          const row = r.rows[0];
          assert.ok(
            typeof row === "object" &&
              row !== null &&
              "lt" in row &&
              typeof row.lt === "string" &&
              "st" in row &&
              typeof row.st === "string" &&
              "tt" in row &&
              typeof row.tt === "string",
          );
          if (!setTightLocal) {
            // Rolling back the savepoint must undo the transaction-local timeout caps.
            await state.queryInTransaction(unit, "ROLLBACK TO SAVEPOINT before_bound");
            const afterRollback = await state.queryInTransaction(
              unit,
              `SELECT pg_catalog.current_setting('lock_timeout') AS lt,
                      pg_catalog.current_setting('statement_timeout') AS st,
                      pg_catalog.current_setting('transaction_timeout') AS tt`,
            );
            assert.deepEqual(afterRollback.rows[0], {
              lt: baseline,
              st: baseline,
              tt: baseline,
            });
          }
          return { lt: row.lt, st: row.st, tt: row.tt };
        });

      assert.equal(
        observed.lt,
        expected.lt,
        `boundAgentAuditTransaction lock_timeout (${baseline}, local=${setTightLocal})`,
      );
      assert.equal(
        observed.st,
        expected.st,
        `boundAgentAuditTransaction statement_timeout (${baseline}, local=${setTightLocal})`,
      );
      assert.equal(
        observed.tt,
        expected.tt,
        `boundAgentAuditTransaction transaction_timeout (${baseline}, local=${setTightLocal})`,
      );
      assert.equal(await readSetting(rawPool, "lock_timeout"), baseline);
      assert.equal(await readSetting(rawPool, "statement_timeout"), baseline);
      assert.equal(await readSetting(rawPool, "transaction_timeout"), baseline);
    }

    // 4. Confirm zero pg_catalog.pg_settings / pg_show_all_settings scans occurred across all paths
    const forbidden = recordedSql.filter((sql) => /pg_settings|pg_show_all_settings/i.test(sql));
    assert.deepEqual(forbidden, [], "No query may scan pg_catalog.pg_settings");
  },
);
