import { selectedImageMigrationEntry } from "../../scripts/lib/selected-image-migration.ts";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import test, { type TestContext, type TestOptions } from "node:test";
import type { Client, Pool } from "pg";
import { createPostgresPool } from "../../packages/occ/src/state/postgres-pool.ts";
import type { initialSchemaState, migrationCatalog } from "../../scripts/migration-catalog.ts";
import { migrateWithHistory } from "../../scripts/migration-history.mjs";

export type MigrationCommandMode = "development" | "production";
export type MigrationCommandFlag =
  | "--check"
  | "--require-current"
  | "--expect-empty"
  | "--check-for-installation"
  | "--apply-for-installation"
  | "--require-current-for-installation";
export type MigrationCommandResult =
  | { ok: true; history: string }
  | {
      ok: false;
      code:
        | "MIGRATION_DATABASE_BUSY"
        | "MIGRATION_HISTORY_PENDING"
        | "MIGRATION_CREDENTIAL_CUTOVER_BLOCKED"
        | "MIGRATION_DEVICE_LOGIN_PENDING"
        | "MIGRATION_OAUTH_CONNECTIONS_PENDING"
        | "MIGRATION_HISTORY_UNSUPPORTED"
        | "MIGRATION_HISTORY_NOT_EMPTY"
        | "MIGRATION_REGISTRATION_PENDING"
        | "MIGRATION_OAUTH_CLIENT_CLEANUP_REQUIRED"
        | "MIGRATION_FAILED";
    };

type HistoryAdministration = { admin: Pool; adminUrl: string };
type HistoryFixture = HistoryAdministration & {
  migrationUrl: string;
  container: string;
  port: number;
  databasePrefix: string;
};
type HistoryDatabase = HistoryFixture & {
  name: string;
  migrator: Client;
  app: Client;
};
export type MigrationReceipt = { id: number; hash: string; created_at: string | null };
export type MigrationDefaultAcl = {
  oid: number;
  defaclrole: number;
  defaclnamespace: number;
  defaclobjtype: string;
  acl: string | null;
};
type Snapshot = {
  receipts: MigrationReceipt[];
  occ: Awaited<ReturnType<typeof migrationCatalog>>;
  drizzle: Awaited<ReturnType<typeof migrationCatalog>>;
  defaultAcls: MigrationDefaultAcl[];
  initialOcc: Awaited<ReturnType<typeof initialSchemaState>>;
  initialDrizzle: Awaited<ReturnType<typeof initialSchemaState>>;
};

type TransactionCommandDependencies = {
  requiresHistoryPostgres: Pick<TestOptions, "skip">;
  migrationHistoryFixture: () => Promise<HistoryFixture>;
  historyDatabase: (
    context: TestContext,
    fixture: HistoryFixture,
    label: string,
    options?: { schemas?: boolean; prefix?: number },
  ) => Promise<HistoryDatabase>;
  historyAdmin: (fixture: HistoryAdministration, database: string, sql: string) => Promise<void>;
  runHistoryCommand: (
    db: Pick<HistoryDatabase, "migrationUrl">,
    mode?: MigrationCommandMode,
    flag?: MigrationCommandFlag,
    refusal?: RegExp,
    installationId?: string,
  ) => Promise<MigrationCommandResult>;
  historySnapshot: (db: Pick<HistoryDatabase, "migrator">) => Promise<Snapshot>;
  assertCompletedHistory: (db: Pick<HistoryDatabase, "app" | "migrator">) => Promise<void>;
};

export function registerPostgresMigrationTransactionCommandCases({
  requiresHistoryPostgres,
  migrationHistoryFixture,
  historyDatabase,
  historyAdmin,
  runHistoryCommand,
  historySnapshot,
  assertCompletedHistory,
}: TransactionCommandDependencies): void {
  test(
    "Separate database deployment verifies the exact candidate history without applying pending SQL",
    requiresHistoryPostgres,
    async (context) => {
      const db = await historyDatabase(context, await migrationHistoryFixture(), "separate", {
        prefix: 73,
      });
      const verify = () => runHistoryCommand(db, "production", "--require-current");
      const predecessor = await historySnapshot(db);
      assert.deepEqual(await verify(), { ok: false, code: "MIGRATION_HISTORY_PENDING" });
      assert.deepEqual(await historySnapshot(db), predecessor);
      assert.deepEqual(await runHistoryCommand(db, "production"), {
        ok: true,
        history: "preFiniteRepositorySessionWithdrawal",
      });
      const current = await historySnapshot(db);
      assert.deepEqual(await verify(), { ok: true, history: "completed" });
      assert.deepEqual(await historySnapshot(db), current);
      await db.migrator.query<Record<string, never>>(
        "REVOKE SELECT ON occ.iam_identities FROM occ_app",
      );
      assert.deepEqual(await verify(), { ok: false, code: "MIGRATION_HISTORY_UNSUPPORTED" });
    },
  );

  test(
    "Completed migration avoids DDL while preserving read-only refusal and lock release",
    requiresHistoryPostgres,
    async (context) => {
      const db = await historyDatabase(context, await migrationHistoryFixture(), "completed", {
        prefix: 73,
      });
      // Observe attempted DDL, including CREATE IF NOT EXISTS on existing objects.
      // These database-local objects are outside the canonical application catalogs.
      await historyAdmin(
        db,
        db.name,
        `CREATE SEQUENCE public.migration_ddl_attempts;
         GRANT USAGE, SELECT ON public.migration_ddl_attempts TO occ_migrator;
         CREATE FUNCTION public.observe_migration_ddl() RETURNS event_trigger
         LANGUAGE plpgsql AS $$ BEGIN
           PERFORM nextval('public.migration_ddl_attempts');
         END $$;
         CREATE EVENT TRIGGER observe_migration_ddl ON ddl_command_start
         WHEN TAG IN ('CREATE SCHEMA', 'CREATE TABLE')
         EXECUTE FUNCTION public.observe_migration_ddl();`,
      );
      const attempts = async () => {
        const {
          rows: [row],
        } = await db.migrator.query<{ last_value: unknown }>(
          "SELECT last_value FROM public.migration_ddl_attempts",
        );
        assert.ok(
          row && typeof row.last_value === "string",
          "Expected a PostgreSQL sequence value.",
        );
        return row.last_value;
      };
      assert.deepEqual(await runHistoryCommand(db, "production"), {
        ok: true,
        history: "preFiniteRepositorySessionWithdrawal",
      });
      const before = await attempts();
      assert.ok(Number(before) >= 2, "The observer must see the pending migrator's DDL.");
      const snapshot = await historySnapshot(db);
      for (const mode of ["development", "production"] as const) {
        assert.deepEqual(await runHistoryCommand(db, mode), { ok: true, history: "completed" });
        assert.equal(await attempts(), before, "A completed migration must not attempt DDL.");
      }

      const readonly = new URL(db.migrationUrl);
      readonly.searchParams.set("options", "-c default_transaction_read_only=on");
      const readonlyDb = { ...db, migrationUrl: readonly.toString() };
      assert.deepEqual(await runHistoryCommand(readonlyDb, "production"), {
        ok: false,
        code: "MIGRATION_FAILED",
      });
      for (const flag of ["--check", "--require-current"] as const) {
        assert.deepEqual(await runHistoryCommand(readonlyDb, "production", flag), {
          ok: true,
          history: "completed",
        });
      }
      assert.deepEqual(await runHistoryCommand(readonlyDb, "production", "--expect-empty"), {
        ok: false,
        code: "MIGRATION_HISTORY_NOT_EMPTY",
      });

      // Keep the backend alive: closing the pool would hide a missing explicit unlock.
      for (const readOnly of [false, true]) {
        const pool = await createPostgresPool(db.migrationUrl, {
          max: 1,
          options: `-c default_transaction_read_only=${readOnly ? "on" : "off"}`,
        });
        try {
          if (readOnly) {
            await assert.rejects(migrateWithHistory(pool), (error: unknown) => {
              const cause = error instanceof Error ? error.cause : undefined;
              return cause instanceof Error && "code" in cause && cause.code === "25006";
            });
          } else {
            assert.equal(await migrateWithHistory(pool), "completed");
          }
          const {
            rows: [settings],
          } = await pool.query<{ transaction_read_only: unknown }>("SHOW transaction_read_only");
          assert.equal(settings?.transaction_read_only, readOnly ? "on" : "off");
          const {
            rows: [lock],
          } = await db.migrator.query<{ held: unknown }>(
            "SELECT pg_try_advisory_lock(1868785005, 1835624306) AS held",
          );
          assert.equal(lock?.held, true);
          await db.migrator.query<{ pg_advisory_unlock: boolean }>(
            "SELECT pg_advisory_unlock(1868785005, 1835624306)",
          );
        } finally {
          await pool.end();
        }
      }
      assert.deepEqual(await historySnapshot(db), snapshot);
    },
  );

  test(
    "The operator migration check rejects a misplaced separator without applying",
    requiresHistoryPostgres,
    async (context) => {
      const fixture = await migrationHistoryFixture();
      const db = await historyDatabase(context, fixture, "check_args");
      const before = await historySnapshot(db);
      const run = promisify(execFile);
      const options = {
        env: {
          ...process.env,
          NODE_ENV: "production",
          OCC_MIGRATION_DATABASE_URL: db.migrationUrl,
        },
      };
      // The documented direct invocation receives --check as its own argument.
      const checked = await run(
        process.execPath,
        [...selectedImageMigrationEntry, "--check"],
        options,
      );
      assert.match(checked.stdout, /"event":"migration.checked","history":"empty"/);
      // An operator who adds the old task-runner separator must get a refusal, never an apply.
      await assert.rejects(
        run(process.execPath, [...selectedImageMigrationEntry, "--", "--check"], options),
        (error: unknown) =>
          error instanceof Error &&
          "code" in error &&
          error.code === 1 &&
          "stderr" in error &&
          typeof error.stderr === "string" &&
          error.stderr.includes('"code":"MIGRATION_FAILED"'),
      );
      assert.deepEqual(await historySnapshot(db), before);
    },
  );

  test(
    "Cancelling the production migration process releases its database session",
    requiresHistoryPostgres,
    (context) => checkCancellation(context, "advisory"),
  );

  test(
    "Cancelling the production migration during blocked DDL preserves history",
    requiresHistoryPostgres,
    (context) => checkCancellation(context, "ddl"),
  );

  async function checkCancellation(context: TestContext, lock: "advisory" | "ddl") {
    const ddl = lock === "ddl";
    const fixture = await migrationHistoryFixture();
    const db = await historyDatabase(
      context,
      fixture,
      `cancel_${lock}`,
      ddl ? { prefix: 88 } : undefined,
    );
    const before = ddl ? await historySnapshot(db) : undefined;
    if (ddl) {
      // Migration 0089 must wait to alter this table after starting its transaction.
      await db.app.query("BEGIN READ ONLY");
      await db.app.query("SELECT 1 FROM occ.connection_templates LIMIT 1");
    } else {
      await db.migrator.query("SELECT pg_advisory_lock(1868785005, 1835624306)");
    }
    const child = spawn(process.execPath, selectedImageMigrationEntry, {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, NODE_ENV: "production", OCC_MIGRATION_DATABASE_URL: db.migrationUrl },
    });
    const exited = once(child, "close").then(() => undefined);
    let wroteStdout = false;
    child.stdout.on("data", () => {
      wroteStdout = true;
    });

    const limit = 16_384;
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk.slice(0, limit + 1 - stderr.length);
    });
    const sessions = async () =>
      (
        await db.migrator.query<{ waiting: boolean }>(
          `SELECT EXISTS (
               SELECT 1 FROM pg_locks l WHERE l.pid = a.pid AND NOT l.granted
               AND CASE WHEN $1 THEN l.mode = 'AccessExclusiveLock'
                 AND l.relation = to_regclass('occ.connection_templates')
                 ELSE l.locktype = 'advisory' END
             ) AS waiting FROM pg_stat_activity a
             WHERE a.datname = current_database() AND a.application_name LIKE 'oce-migration-%'`,
          [ddl],
        )
      ).rows;
    async function until(predicate: () => Promise<boolean>, timeout: number) {
      const deadline = Date.now() + timeout;
      do {
        if (await predicate()) {
          return true;
        }
        await delay(25);
      } while (Date.now() < deadline);
      return false;
    }
    let exitTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      assert.equal(
        await until(async () => (await sessions()).some(({ waiting }) => waiting), 15_000),
        true,
        `migration did not wait for the ${lock} lock`,
      );
      assert.ok(child.kill("SIGTERM"));
      if (!ddl) {
        await delay(5);
        child.kill("SIGTERM");
      }
      const exitDeadline = new Promise<never>((_, reject) => {
        exitTimer = setTimeout(
          () => reject(new Error("migration did not exit within 10 seconds after SIGTERM")),
          10_000,
        );
      });
      await Promise.race([exited, exitDeadline]);
      assert.equal(child.exitCode, 143);
      assert.equal(child.signalCode, null);
      assert.equal(wroteStdout, false, "cancelled migration wrote a stdout result");
      assert.ok(stderr.length <= limit, "excessive cancellation output");
      assert.ok(!stderr.includes("Unhandled 'error' event"), "unhandled client error");
      const failed = stderr.split("\n").some((line) => {
        try {
          const event: unknown = JSON.parse(line);
          return (
            typeof event === "object" &&
            event !== null &&
            "event" in event &&
            event.event === "migration.failed" &&
            "code" in event &&
            event.code === "MIGRATION_FAILED"
          );
        } catch {
          return false;
        }
      });
      assert.ok(failed, "missing structured migration failure");
      assert.equal(
        await until(async () => (await sessions()).length === 0, 2_000),
        true,
        "migration session survived caller cancellation",
      );
    } finally {
      clearTimeout(exitTimer);
      try {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
          await exited;
        }
      } finally {
        if (ddl) {
          await db.app.query("ROLLBACK");
        } else {
          await db.migrator.query("SELECT pg_advisory_unlock(1868785005, 1835624306)");
        }
      }
    }
    if (ddl) {
      assert.deepEqual(await historySnapshot(db), before);
    }
  }

  test(
    "First installation requires empty migration history under the migration lock",
    requiresHistoryPostgres,
    async (context) => {
      const fixture = await migrationHistoryFixture();
      const db = await historyDatabase(context, fixture, "first_install");
      // The real production command: its exit code, stdout outcome and refusal message.
      const firstInstall = () => runHistoryCommand(db, "production", "--expect-empty");
      const refused = { ok: false, code: "MIGRATION_HISTORY_NOT_EMPTY" };
      // Concurrent callers both intend a first installation. Only the lock winner may migrate.
      const results = await Promise.all([firstInstall(), firstInstall()]);
      assert.deepEqual(
        results.sort((a, b) => Number(b.ok) - Number(a.ok)),
        [{ ok: true, history: "empty" }, refused],
      );
      await assertCompletedHistory(db);

      const before = await historySnapshot(db);
      assert.deepEqual(await firstInstall(), refused);
      assert.deepEqual(await historySnapshot(db), before);
      assert.deepEqual(await runHistoryCommand(db, "production", "--check"), {
        ok: true,
        history: "completed",
      });
    },
  );

  test(
    "Separate installation apply refuses ROW SHARE row locks while allowing plain SELECT readers",
    requiresHistoryPostgres,
    async (context) => {
      const fixture = await migrationHistoryFixture();
      const db = await historyDatabase(context, fixture, "row_share_lock", { prefix: 96 });
      const installationId = `ins_${randomUUID()}`;
      const namespaceId = `ns_${randomUUID()}`;
      await db.app.query(
        "INSERT INTO occ.installation(id,name,created_at) VALUES($1,'Row-lock fixture',now())",
        [installationId],
      );
      await db.app.query(
        "INSERT INTO occ.namespaces(id,name,status,created_at) VALUES($1,'Row-lock fixture','ready',now())",
        [namespaceId],
      );
      const before = await historySnapshot(db);

      // OCC write transactions start by locking rows with SELECT ... FOR UPDATE / FOR SHARE
      // (ROW SHARE table lock) before issuing DML. EXCLUSIVE MODE NOWAIT must refuse both.
      for (const lockClause of ["FOR UPDATE", "FOR SHARE"] as const) {
        await db.app.query("BEGIN");
        try {
          const locked = await db.app.query<{ id: string }>(
            `SELECT id FROM occ.namespaces WHERE id = $1 ${lockClause}`,
            [namespaceId],
          );
          assert.equal(locked.rowCount, 1);
          assert.deepEqual(
            await runHistoryCommand(
              db,
              "production",
              "--check-for-installation",
              undefined,
              installationId,
            ),
            { ok: true, history: "preOAuthEndpointAuthority" },
          );
          assert.deepEqual(
            await runHistoryCommand(
              db,
              "production",
              "--apply-for-installation",
              /Keep writers stopped/u,
              installationId,
            ),
            { ok: false, code: "MIGRATION_DATABASE_BUSY" },
          );
        } finally {
          await db.app.query("ROLLBACK");
        }
        assert.deepEqual(await historySnapshot(db), before);
      }

      // Plain SELECT acquires ACCESS SHARE, which does not conflict with EXCLUSIVE MODE NOWAIT.
      // Migrations 0097+ do not alter occ.namespaces, so an open reader must not block apply.
      await db.app.query("BEGIN READ ONLY");
      try {
        const readable = await db.app.query<{ id: string }>(
          "SELECT id FROM occ.namespaces WHERE id = $1",
          [namespaceId],
        );
        assert.equal(readable.rowCount, 1);
        assert.deepEqual(
          await runHistoryCommand(
            db,
            "production",
            "--apply-for-installation",
            undefined,
            installationId,
          ),
          { ok: true, history: "preOAuthEndpointAuthority" },
        );
      } finally {
        await db.app.query("ROLLBACK");
      }
      await assertCompletedHistory(db);
    },
  );

  test(
    "Pre-0095 OAuth consent preflight catches surviving 0097 blockers before writer shutdown",
    requiresHistoryPostgres,
    async (context) => {
      const fixture = await migrationHistoryFixture();
      const refused0097 = { ok: false, code: "MIGRATION_OAUTH_CONNECTIONS_PENDING" } as const;
      const insertConsent = (
        client: Client,
        stateId: string,
        namespaceId: string,
        actorId: string,
        sourceId: string,
        templateId: string,
        templateVersion: number,
        scopes: string[],
      ) =>
        client.query(
          `INSERT INTO occ.authentication_states
             (id,kind,namespace_id,actor_id,expires_at,credential_source_id,
              connection_template_id,connection_template_version,created_at,binding)
           VALUES($1,'oauth_connection',$2,$3,now()+interval '10 minutes',$4,$5,$6,now(),$7::jsonb)`,
          [
            stateId,
            namespaceId,
            actorId,
            sourceId,
            templateId,
            templateVersion,
            JSON.stringify({
              pkceVerifier: createHash("sha256").update(randomUUID()).digest("base64url"),
              selectedScopes: scopes,
              issuerRequired: false,
              sessionId: randomUUID(),
              redirectUri: "https://occ-connections.test/oauth/callback",
            }),
          ],
        );

      const seedTemplateWithPublicClient = async (db: HistoryDatabase) => {
        const {
          rows: [template],
        } = await db.app.query<{
          id: string;
          issuer: string;
          token_url: string;
          revocation_url: string | null;
          scopes: string[];
        }>(
          `SELECT t.id,v.issuer,v.token_url,v.revocation_url,v.scopes
           FROM occ.connection_templates t
           JOIN occ.oauth_connection_template_versions v
             ON v.template_id = t.id AND v.version = 1
           WHERE t.namespace_id IS NULL AND t.display_name = 'Google OAuth'`,
        );
        assert.ok(template, "Expected seeded Google OAuth template.");
        const publicClientId = `ccr_${randomUUID()}`;
        await db.app.query(
          `INSERT INTO occ.oauth_clients
             (id,display_name,issuer,client_id,token_url,revocation_url,token_endpoint_auth_method,created_at)
           VALUES($1,'Public',$2,'public',$3,$4,'none',now())`,
          [publicClientId, template.issuer, template.token_url, template.revocation_url],
        );
        await db.app.query(
          `INSERT INTO occ.oauth_connection_template_versions
             (template_id,version,oauth_client_id,issuer,mode,authorization_url,token_url,
              revocation_url,scopes,authorization_parameters,destinations,created_at)
           SELECT template_id,2,$2,issuer,mode,authorization_url,token_url,
                  revocation_url,scopes,authorization_parameters,destinations,now()
           FROM occ.oauth_connection_template_versions
           WHERE template_id = $1 AND version = 1`,
          [template.id, publicClientId],
        );
        return template;
      };

      // 1. On 0094 (preTokenServiceCredentialSources), an oauth_connection row linked to a
      // surviving static TokenService Source passes 0095 and fails in 0097. Preflight must
      // refuse before writers stop, while still reporting 0095 blockers ahead of 0097.
      const db94 = await historyDatabase(context, fixture, "oauth_preflight_94", { prefix: 94 });
      const installation94 = `ins_${randomUUID()}`;
      const namespace94 = `ns_${randomUUID()}`;
      const actor94 = `usr_${randomUUID()}`;
      const instance94 = randomUUID();
      const staticSource94 = `cs_${randomUUID()}`;
      const survivingState94 = createHash("sha256").update(randomUUID()).digest("hex");
      await db94.app.query(
        "INSERT INTO occ.installation(id,name,created_at) VALUES($1,'OAuth 0094 fixture',now())",
        [installation94],
      );
      await db94.app.query(
        "INSERT INTO occ.namespaces(id,name,status,created_at) VALUES($1,'OAuth 0094 fixture','ready',now())",
        [namespace94],
      );
      await db94.app.query(
        "INSERT INTO occ.iam_identities(id,kind,issuer,subject) VALUES($1,'principal','migration-fixture',$1)",
        [actor94],
      );
      await db94.app.query(
        "INSERT INTO occ.token_service_instances(installation_id,id,driver_id,store_identity) VALUES($1,$2,'occ','fixture')",
        [installation94, instance94],
      );
      const template94 = await seedTemplateWithPublicClient(db94);
      await db94.app.query(
        `INSERT INTO occ.credential_sources
           (id,namespace_id,name,type,config,owner_capability,state,created_at,token_service_instance_id)
         VALUES($1,$2,'Static TokenService Source','static','{}','token_service','ready',now(),$3)`,
        [staticSource94, namespace94, instance94],
      );
      await insertConsent(
        db94.app,
        survivingState94,
        namespace94,
        actor94,
        staticSource94,
        template94.id,
        2,
        template94.scopes,
      );
      const before94 = await historySnapshot(db94);
      assert.deepEqual(
        await runHistoryCommand(db94, "production", "--check", /retained OAuth consent/u),
        refused0097,
      );
      assert.deepEqual(
        await runHistoryCommand(
          db94,
          "production",
          "--check-for-installation",
          /retained OAuth consent/u,
          installation94,
        ),
        refused0097,
      );
      assert.deepEqual(await historySnapshot(db94), before94);

      // When a 0095 blocker is also present, preflight reports 0095 first in migration order.
      const missingClientState94 = createHash("sha256").update(randomUUID()).digest("hex");
      await insertConsent(
        db94.app,
        missingClientState94,
        namespace94,
        actor94,
        staticSource94,
        template94.id,
        1,
        template94.scopes,
      );
      assert.deepEqual(
        await runHistoryCommand(
          db94,
          "production",
          "--check",
          /pending OAuth consent missing its selected Client/u,
        ),
        { ok: false, code: "MIGRATION_CREDENTIAL_CUTOVER_BLOCKED" },
      );
      await db94.app.query("DELETE FROM occ.authentication_states WHERE id = $1", [
        missingClientState94,
      ]);

      // Confirm real apply reaches 0097 and rolls back rather than succeeding with the row intact.
      assert.deepEqual(await runHistoryCommand(db94, "production"), {
        ok: false,
        code: "MIGRATION_FAILED",
      });
      assert.deepEqual(await historySnapshot(db94), before94);

      // An oauth_connection row owned by an inactive credential_gateway Source is cascade-deleted
      // by 0095 before 0097 runs, so preflight must not refuse it and apply must succeed.
      await db94.app.query("DELETE FROM occ.authentication_states WHERE id = $1", [
        survivingState94,
      ]);
      const gatewaySource94 = `cs_${randomUUID()}`;
      const gatewayState94 = createHash("sha256").update(randomUUID()).digest("hex");
      await db94.app.query(
        `INSERT INTO occ.credential_sources
           (id,namespace_id,name,type,config,driver_id,owner_capability,state,created_at)
         VALUES($1,$2,'Inactive Gateway Source','openai','{}','openshell','credential_gateway','ready',now())`,
        [gatewaySource94, namespace94],
      );
      await insertConsent(
        db94.app,
        gatewayState94,
        namespace94,
        actor94,
        gatewaySource94,
        template94.id,
        2,
        template94.scopes,
      );
      assert.deepEqual(
        await runHistoryCommand(
          db94,
          "production",
          "--check-for-installation",
          undefined,
          installation94,
        ),
        { ok: true, history: "preTokenServiceCredentialSources" },
      );
      assert.deepEqual(await runHistoryCommand(db94, "production"), {
        ok: true,
        history: "preTokenServiceCredentialSources",
      });
      await assertCompletedHistory(db94);

      // 2. On 0083 (preRevisionEgressInstallations), occ.authentication_states exists with
      // credential_proxy Sources that also survive 0095 into 0097.
      const db83 = await historyDatabase(context, fixture, "oauth_preflight_83", { prefix: 83 });
      const installation83 = `ins_${randomUUID()}`;
      const namespace83 = `ns_${randomUUID()}`;
      const actor83 = `usr_${randomUUID()}`;
      const proxySource83 = `cs_${randomUUID()}`;
      const survivingState83 = createHash("sha256").update(randomUUID()).digest("hex");
      await db83.app.query(
        "INSERT INTO occ.installation(id,name,created_at) VALUES($1,'OAuth 0083 fixture',now())",
        [installation83],
      );
      await db83.app.query(
        "INSERT INTO occ.namespaces(id,name,status,created_at) VALUES($1,'OAuth 0083 fixture','ready',now())",
        [namespace83],
      );
      await db83.app.query(
        "INSERT INTO occ.iam_identities(id,kind,issuer,subject) VALUES($1,'principal','migration-fixture',$1)",
        [actor83],
      );
      const template83 = await seedTemplateWithPublicClient(db83);
      const egress83 = {
        schemaVersion: 1,
        adoption: "live",
        retention: "none",
        materialRefId: "mat-fixture",
        key: {
          installationId: installation83,
          namespaceId: namespace83,
          source: { id: proxySource83, generation: 1 },
          backend: { id: "backend-fixture", generation: 1 },
          provider: { id: "provider-fixture", generation: 1 },
        },
        secret: { kind: "secret", namespaceId: namespace83, id: `sec_${randomUUID()}` },
        secretDriver: { id: "secrets", generation: 1 },
        sender: { id: "sender-fixture", generation: 1 },
        resolver: { id: "resolver-fixture", generation: 1 },
      };
      await db83.app.query(
        `INSERT INTO occ.credential_sources
           (id,namespace_id,name,type,config,driver_id,owner_capability,egress,state,created_at)
         VALUES($1,$2,'Proxy Source','static','{}','credential-proxy-openshell','credential_proxy',$3::jsonb,'ready',now())`,
        [proxySource83, namespace83, JSON.stringify(egress83)],
      );
      await insertConsent(
        db83.app,
        survivingState83,
        namespace83,
        actor83,
        proxySource83,
        template83.id,
        2,
        template83.scopes,
      );
      const before83 = await historySnapshot(db83);
      assert.deepEqual(
        await runHistoryCommand(
          db83,
          "production",
          "--check-for-installation",
          /retained OAuth consent/u,
          installation83,
        ),
        refused0097,
      );
      assert.deepEqual(await historySnapshot(db83), before83);
      await db83.app.query("DELETE FROM occ.authentication_states WHERE id = $1", [
        survivingState83,
      ]);
      assert.deepEqual(await runHistoryCommand(db83, "production", "--check"), {
        ok: true,
        history: "preRevisionEgressInstallations",
      });
    },
  );
}
