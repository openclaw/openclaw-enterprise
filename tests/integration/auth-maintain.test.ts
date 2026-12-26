import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import pg from "pg";
import { runPostgresAdmin } from "../../scripts/ci/postgres-admin.ts";
import { disposableMigrationUrl } from "../helpers/postgres-database.mjs";
import {
  createAuthMaintainRunner,
  logsFailedCommands,
  rejectsUndeclaredCommands,
  requiresWritersStopped,
  requiredOutput,
} from "./auth-maintain-command-cases.ts";
import { runAuthMaintenanceLifecycle } from "./auth-maintain-lifecycle-case.ts";

const databaseUrl = process.env.OCC_TEST_DATABASE_URL;
const migrationUrl = process.env.OCC_AUTH_MAINTAIN_MIGRATION_DATABASE_URL;
const runner = createAuthMaintainRunner(migrationUrl);

test(
  "auth:maintain requires an explicit writers-stopped claim for every change",
  requiresWritersStopped,
);
test("auth:maintain rejects undeclared commands before configuration", () =>
  rejectsUndeclaredCommands(runner));
test("a failed auth:maintain run logs its command", () => logsFailedCommands(runner));
test(
  "stopped maintenance activates, repairs, resets, purges and returns to the legacy profile",
  {
    skip:
      databaseUrl && migrationUrl
        ? false
        : "Set OCC_TEST_DATABASE_URL and OCC_AUTH_MAINTAIN_MIGRATION_DATABASE_URL for the same fresh database.",
  },
  async (context) => {
    assert.ok(databaseUrl && migrationUrl);
    await runAuthMaintenanceLifecycle(context, databaseUrl, runner);

    // Only use the lane's disposable PostgreSQL server for this temporary login.
    if (process.env.OPENCLAW_ENTERPRISE_CI_STATE) {
      await context.test("a retired login still blocks maintenance until disconnect", async (t) => {
        const target = new URL(
          disposableMigrationUrl(migrationUrl, /^\/openclaw_ci_auth_maintain_[a-f0-9]{12}$/),
        );
        const admin = (sql: string) =>
          runPostgresAdmin({ port: target.port, statements: [sql], timeoutMs: 5000 });
        const role = `retiring_${randomUUID().replaceAll("-", "")}`;
        target.username = role;
        target.password = randomUUID();
        const client = new pg.Client({
          connectionString: target.href,
          application_name: "retiring",
        });
        const status = async () => requiredOutput(await runner.maintain(["status"])).otherBackends;

        try {
          await admin(`CREATE ROLE ${role} LOGIN PASSWORD '${target.password}'`);
        } catch {
          // The admin helper includes the full SQL statement in its errors.
          throw new Error("Could not create the temporary maintenance login.");
        }
        t.after(async () => {
          await client.end();
          assert.deepEqual(await status(), []);
        });
        try {
          await client.connect();
          await client.query("BEGIN");
          await client.query("SELECT pg_current_xact_id()");
        } finally {
          // DROP ROLE removes the name but leaves this session and its transaction alive.
          await admin(`DROP ROLE ${role}`);
        }

        const { rows } = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
        const connected = [{ pid: rows[0]!.pid, user: null, application: "retiring" }];
        const expectBlocked = async () => {
          assert.deepEqual(await status(), connected);
          const attempt = await runner.maintain(["enrol", randomUUID(), "--writers-stopped"]);
          assert.equal(attempt.code, 2);
          assert.deepEqual(requiredOutput(attempt).backends, connected);
        };
        await expectBlocked();
        assert.equal((await client.query("COMMIT")).command, "COMMIT");
        await expectBlocked();
      });
    }
  },
);
