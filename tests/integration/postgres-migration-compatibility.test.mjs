import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  assertAdministratorGrantUpgrade,
  assertDrizzleJournalPreserved,
  assertEmptyInstallationHistory,
  assertGuardedInstallationUpgrade,
  assertLegacyAgentMigrationRefusal,
  assertLegacyControllerWorkBackfill,
  assertNativeRestartUpgrade,
  assertPendingRegistrationGuard,
  assertPresetPolicyUpgrade,
  assertRetainedRevisionResponses,
  prepareRetainedHarnessRevisions,
} from "./postgres-historical-agent-migration-cases.ts";
import {
  registerPostgresMigrationCredentialLineageCases,
  registerPostgresMigrationCredentialLineageRefusalCase,
} from "./postgres-migration-credential-lineage-cases.ts";
import { registerPostgresMigrationSchemaAdmissionCases } from "./postgres-migration-schema-admission-cases.ts";
import { registerPostgresMigrationTransactionCommandCases } from "./postgres-migration-transaction-command-cases.ts";
import pg from "pg";
import {
  assertCredentialSchemaPrivileges,
  assertInjectedMigrationRollback,
  discardRetiredGatewaySourcesAcrossCutover,
} from "../helpers/credential-source-owner-upgrade.ts";
import { seedLegacyGatewayImport } from "../helpers/gateway-import-preview-upgrade.ts";
import { assertOAuthTemplateUpgrade } from "../helpers/oauth-template-upgrade.ts";
import {
  adminEmail,
  adminPassword,
  createConfiguration,
  createConfiguredAgent,
  request,
  startController,
  updateConfiguration,
} from "../helpers/postgres-platform-state.ts";
import { ensureDevelopmentBootstrap } from "../helpers/bootstrap-installation.mjs";
import { withPool } from "../helpers/postgres-database.mjs";
import { waitUntil } from "../helpers/wait-for.ts";
import {
  catalogDigest,
  initialSchemaState,
  migrationCatalog,
} from "../../scripts/migration-catalog.ts";
import { migrateWithHistory } from "../../scripts/migration-history.mjs";
import { createPostgresPool } from "../../packages/occ/src/state/postgres-pool.ts";
import { PostgresWorkQueue } from "../../packages/occ/src/index.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.mjs";
import {
  assertReleasedControllerCompatibility,
  assertReleasedControllerIAMCompatibility,
} from "../helpers/released-controller-compatibility.mjs";

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));
const migrationsDirectory = join(repositoryRoot, "migrations");
const providerMigrationsDirectory = join(
  repositoryRoot,
  "tests/fixtures/migrations/provider-completed",
);
const providerMigrationTags = new Set([
  "0014_provider_driver_abstraction",
  "0017_harness_auth_binding",
  "0018_runtime_harness_auth",
  "0025_repository_credentials",
  "0030_codex_pat_harness_auth",
]);
const execFileAsync = promisify(execFile);
const controllerImages = {
  released: {
    reference: process.env.OCC_TEST_RELEASED_CONTROLLER_IMAGE,
    revision: process.env.OCC_TEST_RELEASED_CONTROLLER_REVISION,
  },
  candidate: {
    reference: process.env.OCC_TEST_CANDIDATE_CONTROLLER_IMAGE,
    revision: process.env.OCC_TEST_CANDIDATE_CONTROLLER_REVISION,
  },
};
const dependency = createRequire(new URL("../../packages/occ/package.json", import.meta.url));
const { drizzle } = dependency("drizzle-orm/node-postgres");
const { migrate } = dependency("drizzle-orm/node-postgres/migrator");
const selectors = [
  process.env.OCC_TEST_DATABASE_URL,
  process.env.OPENCLAW_ENTERPRISE_CI_STATE,
  process.env.OPENCLAW_ENTERPRISE_CI_PREFIX,
];
const requiresOwnedPostgres = {
  skip:
    selectors.slice(1).every((value) => value === undefined) &&
    !process.env.CI &&
    !process.env.GITHUB_ACTIONS
      ? "Requires the native CI runner's prepared disposable PostgreSQL fixture."
      : false,
};

async function ownedPostgres() {
  assert.ok(
    selectors.every((value) => typeof value === "string" && value.length > 0),
    "PostgreSQL compatibility tests require the complete native CI fixture environment.",
  );
  const [applicationUrl, statePath, prefix] = selectors;
  assert.ok(isAbsolute(statePath), "The native CI state path must be absolute.");
  const state = JSON.parse(await readFile(statePath, "utf8"));
  assert.equal(state.version, 1);
  assert.equal(state.repositoryRoot, resolve(repositoryRoot));
  assert.equal(state.statePath, resolve(statePath));
  assert.equal(state.lane, "postgres");
  assert.ok(
    /^openclaw-ci-[a-z0-9-]+$/.test(prefix) && prefix.length <= 48,
    "The fixture must have a native CI owner prefix.",
  );
  assert.equal(state.prefix, prefix);
  assert.ok(Array.isArray(state.resources), "The native CI state must record its resources.");

  let application;
  try {
    application = new URL(applicationUrl);
  } catch {
    throw new Error("The application database selector must be a valid PostgreSQL URL.");
  }
  assert.ok(
    ["postgresql:", "postgres:"].includes(application.protocol) &&
      ["127.0.0.1", "localhost", "[::1]"].includes(application.hostname) &&
      application.username === "occ_app" &&
      application.password === "occ-app-local" &&
      application.search === "" &&
      application.hash === "",
    "The application URL must select the loopback native CI application role without overrides.",
  );
  const database = application.pathname.slice(1);
  assert.ok(
    /^openclaw_ci_[a-z0-9_]+$/.test(database) && database.length <= 63,
    "The database must be a disposable openclaw_ci_* fixture.",
  );
  const port = Number(application.port);
  assert.ok(
    Number.isInteger(port) && port > 0 && port <= 65535 && port !== 55432,
    "The fixture must use an explicit port other than the developer PostgreSQL port.",
  );
  const servers = state.resources.filter((resource) => resource.kind === "compose-postgres");
  assert.equal(servers.length, 1, "The state must own exactly one PostgreSQL Compose project.");
  const server = servers[0];
  assert.equal(server.owner, prefix);
  assert.equal(server.status, "ready");
  assert.ok(
    /^openclaw_ci_pg_[a-z0-9_]+$/.test(server.name) && server.name.length <= 63,
    "The PostgreSQL Compose project must have a native CI name.",
  );
  assert.equal(server.composeFile, join(repositoryRoot, "compose.postgres.ci.yaml"));
  assert.equal(server.port, port);
  const databases = state.resources.filter(
    (resource) => resource.kind === "postgres-database" && resource.name === database,
  );
  assert.equal(databases.length, 1, "The selected database must be recorded in native CI state.");
  assert.equal(databases[0].owner, prefix);
  assert.equal(databases[0].status, "ready");
  assert.equal(databases[0].composeProject, server.name);
  assert.equal(databases[0].port, port);

  // Only the native runner's already-migrated database may receive a second migration.
  const migration = new URL(application);
  migration.username = "occ_migrator";
  migration.password = "occ-migrator-local";
  return {
    database,
    port,
    migrationUrl: migration.toString(),
    composeProjectArgs: ["compose", "-f", server.composeFile, "-p", server.name],
    composeArgs: ["compose", "-f", server.composeFile, "-p", server.name, "exec", "-T", "postgres"],
  };
}

async function runCommand(fixture, command, args) {
  const pending = execFileAsync(command, args, {
    cwd: repositoryRoot,
    env: {
      ...process.env,
      pnpm_config_verify_deps_before_run: "false",
      OCC_MIGRATION_DATABASE_URL: fixture.migrationUrl,
      OPENCLAW_CI_POSTGRES_PORT: String(fixture.port),
    },
    encoding: "utf8",
    timeout: 180_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  pending.child.stdin.end();
  try {
    return (await pending).stdout;
  } catch (error) {
    // Subprocess errors include command output, which may contain database credentials.
    throw new Error(
      `${command} failed (code=${error.code ?? "none"}, signal=${error.signal ?? "none"}, killed=${error.killed === true}).`,
    );
  }
}

async function fileHashes(directory, relativePath = "") {
  const hashes = {};
  const entries = await readdir(join(directory, relativePath), { withFileTypes: true });
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    const path = join(relativePath, entry.name);
    if (entry.isDirectory()) {
      Object.assign(hashes, await fileHashes(directory, path));
    } else {
      assert.ok(entry.isFile(), "Migration artifacts must be regular files.");
      hashes[path] = createHash("sha256")
        .update(await readFile(join(directory, path)))
        .digest("hex");
    }
  }
  return hashes;
}

test(
  "Drizzle generates repository schema migrations without redundant regeneration",
  requiresOwnedPostgres,
  async (context) => {
    const fixture = await ownedPostgres();
    const directory = await mkdtemp(join(tmpdir(), "openclaw-ci-drizzle-"));
    context.after(async () => {
      try {
        await rm(directory, { recursive: true, force: true });
      } catch (error) {
        context.diagnostic("Temporary migration cleanup failed.");
        throw error;
      }
    });
    await chmod(directory, 0o700);
    const originalMigrations = await fileHashes(migrationsDirectory);
    context.after(async () => {
      assert.deepEqual(await fileHashes(migrationsDirectory), originalMigrations);
    });
    const outputDirectory = join(directory, "migrations");
    await mkdir(outputDirectory, { mode: 0o700 });
    const configPath = join(directory, "drizzle.config.ts");
    // Keep the real TypeScript schema/config; only generated output leaves the checkout.
    await writeFile(
      configPath,
      `import config from ${JSON.stringify(join(repositoryRoot, "drizzle.config.ts"))};\nexport default { ...config, out: ${JSON.stringify(relative(repositoryRoot, outputDirectory))} };\n`,
      { mode: 0o600, flag: "wx" },
    );
    const generateArgs = ["pnpm", "db:generate", "--config", configPath, "--name", "compatibility"];
    await runCommand(fixture, "corepack", generateArgs);

    const sqlFiles = (await readdir(outputDirectory)).filter((name) => name.endsWith(".sql"));
    assert.equal(sqlFiles.length, 1, "Generation must produce one initial SQL migration.");
    const sql = await readFile(join(outputDirectory, sqlFiles[0]), "utf8");
    // Compare constraints as PostgreSQL actually parsed them. Execute Drizzle's generated
    // table DDL verbatim except for its destination; the fixture has the authored migrations.
    const client = new pg.Client({ connectionString: fixture.migrationUrl });
    await client.connect();
    try {
      for (const [table, constraint] of [
        ["egress_send_receipts", "egress_send_receipts_check_17"],
        ["repository_standing_approvals", "standing_approvals_binding_check"],
        ["prepared_github_attempts", "prepared_github_attempts_expired_check"],
        ["oauth_connection_template_versions", "oauth_template_callback_shape"],
        ["installation_agent_system_prompt", "installation_prompt_size"],
        ["gateway_import_previews", "gateway_import_preview_destination_binding"],
        ["agent_revisions", "agent_revisions_admitted_snapshot"],
        ["agent_revisions", "agent_revisions_credential_deployment"],
        ["agent_revisions", "agent_revisions_deployment_network_grants_valid"],
        ["agent_revisions", "agent_revisions_repository_policy_version"],
        ["agent_revisions", "agent_revisions_network_selectors"],
        ["credential_sources", "credential_sources_type_and_state_valid"],
        ["credential_sources", "credential_sources_git_cleanup_valid"],
        ["credential_sources", "credential_sources_github_app_scope_valid"],
        ["credential_sources", "credential_sources_oauth_shape"],
        ["agent_revisions", "agent_revisions_first_deployment_digest"],
        ["repository_session_attempts", "repository_session_attempts_broker_protocol_valid"],
      ]) {
        const create = `CREATE TABLE "occ"."${table}"`;
        const ddl = sql
          .split("--> statement-breakpoint")
          .find((statement) => statement.includes(create));
        assert.ok(ddl, `Generated SQL must include ${table}`);
        // Redirect both the CREATE and any schema-qualified references to that table.
        const temporaryDdl = ddl
          .replace(create, `CREATE TEMP TABLE "${table}"`)
          .replaceAll(`"occ"."${table}".`, `"${table}".`);
        await client.query(temporaryDdl);
        const checks = await client.query(
          `SELECT pg_get_constraintdef(oid) AS definition, convalidated, conrelid=$3::regclass AS stored
             FROM pg_constraint
            WHERE conname = $1 AND conrelid IN ($2::regclass, $3::regclass)`,
          [constraint, `pg_temp.${table}`, `occ.${table}`],
        );
        assert.equal(checks.rowCount, 2, `Both tables must have ${constraint}`);
        const generated = checks.rows.find((row) => !row.stored);
        const stored = checks.rows.find((row) => row.stored);
        // Keep immutable history while enforcing current settings and selectors on all new writes.
        const retainedUnsupportedSnapshots = [
          "gateway_import_preview_destination_binding",
          "agent_revisions_admitted_snapshot",
          "agent_revisions_credential_deployment",
          "agent_revisions_deployment_network_grants_valid",
          "agent_revisions_network_selectors",
        ].includes(constraint);
        assert.equal(stored.convalidated, !retainedUnsupportedSnapshots);
        assert.equal(
          stored.definition,
          generated.definition + (retainedUnsupportedSnapshots ? " NOT VALID" : ""),
        );
        await client.query(`DROP TABLE pg_temp."${table}"`);
      }
    } finally {
      await client.end();
    }

    const metadataDirectory = join(outputDirectory, "meta");
    const snapshots = (await readdir(metadataDirectory)).filter((name) =>
      name.endsWith("_snapshot.json"),
    );
    assert.equal(snapshots.length, 1);
    const snapshot = JSON.parse(await readFile(join(metadataDirectory, snapshots[0]), "utf8"));
    assert.equal(snapshot.dialect, "postgresql");
    assert.ok(snapshot.tables["occ.installation"]);
    assert.ok(snapshot.tables["occ.namespaces"]);
    const journal = JSON.parse(await readFile(join(metadataDirectory, "_journal.json"), "utf8"));
    assert.equal(journal.dialect, "postgresql");
    assert.equal(journal.entries.length, 1);
    assert.equal(`${journal.entries[0].tag}.sql`, sqlFiles[0]);

    // Unchanged schema must not append or rewrite any SQL, snapshot, or journal bytes.
    const firstGeneration = await fileHashes(outputDirectory);
    await runCommand(fixture, "corepack", generateArgs);
    assert.deepEqual(await fileHashes(outputDirectory), firstGeneration);

    // Generate a custom migration after the checked-in journal, including its historical
    // numbering gap. Drizzle chooses the next filename by index and applies SQL by timestamp.
    await rm(outputDirectory, { recursive: true });
    await cp(migrationsDirectory, outputDirectory, { recursive: true });
    const journalPath = join(metadataDirectory, "_journal.json");
    const readJournal = async () => JSON.parse(await readFile(journalPath, "utf8")).entries;
    const previous = await readJournal();
    await runCommand(fixture, "corepack", [...generateArgs, "--custom"]);
    const next = await readJournal();
    assert.deepEqual(next.slice(0, -1), previous);
    const { tag, when } = next.at(-1);
    const last = previous.at(-1);
    assert.equal(Number(tag.slice(0, 4)), Number(last.tag.slice(0, 4)) + 1);
    assert.ok(when > last.when, "Drizzle must see the next migration as pending");
  },
);

const historicalMigrationDependencies = { ownedPostgres, runCommand, migrationsDirectory };

for (const legacyState of ["active_runtime", "harness_revision", "harness_account"]) {
  test(
    `Migration rejects legacy ${legacyState} state without changing persisted rows`,
    requiresOwnedPostgres,
    (context) =>
      assertLegacyAgentMigrationRefusal(context, historicalMigrationDependencies, legacyState),
  );
}

test(
  "Migration backfills legacy terminal controller work from durable audit evidence",
  requiresOwnedPostgres,
  (context) => assertLegacyControllerWorkBackfill(context, historicalMigrationDependencies),
);

test(
  "Drizzle second migration preserves the applied journal and PostgreSQL schema",
  requiresOwnedPostgres,
  async (context) => {
    const fixture = await ownedPostgres();
    const pool = new pg.Pool({
      connectionString: fixture.migrationUrl,
      max: 1,
      connectionTimeoutMillis: 30_000,
      query_timeout: 30_000,
    });
    context.after(async () => {
      try {
        await pool.end();
      } catch (error) {
        context.diagnostic("Migration pool cleanup failed.");
        throw error;
      }
    });
    const originalMigrations = await fileHashes(migrationsDirectory);
    context.after(async () => {
      assert.deepEqual(await fileHashes(migrationsDirectory), originalMigrations);
    });
    await assertDrizzleJournalPreserved(context, pool, fixture, {
      migrationsDirectory,
      runCommand,
      runMigrationCheck,
      logEvents,
      temporaryDirectory,
    });
  },
);

async function runMigrationCheck(fixture, configPath) {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      ["scripts/migrate-production.ts", "--check"],
      {
        cwd: repositoryRoot,
        env: {
          ...process.env,
          NODE_ENV: "production",
          OCC_MIGRATION_DATABASE_URL: fixture.migrationUrl,
          OCC_CONFIG_PATH: configPath,
        },
        encoding: "utf8",
        timeout: 180_000,
      },
    );
    return { code: 0, stdout, stderr };
  } catch (error) {
    if (typeof error.code !== "number") {
      // Subprocess errors can retain connection credentials in stdout or stderr.
      // eslint-disable-next-line preserve-caught-error
      throw new Error(
        `Migration subprocess failed unexpectedly (signal=${error.signal ?? "none"}).`,
      );
    }
    return { code: error.code, stdout: error.stdout, stderr: error.stderr };
  }
}

// Structured log lines without their timestamps.
function logEvents(stderr) {
  return stderr
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => {
      const { time, ...event } = JSON.parse(line);
      assert.equal(typeof time, "string");
      return event;
    });
}

const historySelectors = [
  process.env.OCC_MIGRATION_HISTORY_DATABASE_URL,
  process.env.OCC_MIGRATION_HISTORY_CONTAINER,
  process.env.OCC_MIGRATION_HISTORY_DATABASE_PREFIX,
];
const requiresHistoryPostgres = {
  skip: historySelectors.every((value) => value === undefined) && requiresOwnedPostgres.skip,
};
// The subtests of these cases run four at a time (`void context.test`): each owns its
// database and migration subprocesses, the migration lock is a per-database advisory
// lock, and every fixture changes only that database's catalogs and ACLs, never roles.
// node:test still waits for every subtest and fails the parent if one fails.
const concurrentHistoryPostgres = { ...requiresHistoryPostgres, concurrency: 4 };

// Administrator SQL runs over TCP as the container's own superuser: one pool for the
// `postgres` database (CREATE/DROP DATABASE) and a fresh session per database-local call,
// like each `psql -c` it replaces. `docker inspect` reads the credential once per file.
async function historyAdministrator(container, hostname, port) {
  const { stdout } = await execFileAsync(
    "docker",
    ["inspect", "--format", "{{json .Config.Env}}", container],
    { encoding: "utf8" },
  );
  const environment = new Map(
    JSON.parse(stdout).map((entry) => {
      const separator = entry.indexOf("=");
      return [entry.slice(0, separator), entry.slice(separator + 1)];
    }),
  );
  const password = environment.get("POSTGRES_PASSWORD");
  assert.ok(password, "The PostgreSQL container must define its administrator password.");
  const url = new URL("postgresql://localhost/postgres");
  url.hostname = hostname;
  url.port = String(port);
  // The fixtures name the `postgres` role (owners, grantors), as `psql -U postgres` did.
  assert.equal(environment.get("POSTGRES_USER") ?? "postgres", "postgres");
  url.username = "postgres";
  url.password = password;
  const pool = new pg.Pool({ connectionString: url.toString(), max: 4 });
  // An idle client's error (server restart) must fail its next query, not the process.
  pool.on("error", () => {});
  assert.deepEqual(
    (await pool.query("SELECT rolsuper FROM pg_roles WHERE rolname=current_user")).rows,
    [{ rolsuper: true }],
  );
  return { adminUrl: url.toString(), admin: pool };
}

let historyFixture;
// File-level: `after` called inside the first test that resolves the fixture would end the
// pool when that test finishes.
after(async () => {
  // A fixture that failed to resolve already failed its tests and owns no pool.
  await historyFixture?.then(
    async (fixture) => {
      try {
        await cleanupHistoryTemplates(fixture);
      } finally {
        await fixture.admin.end();
      }
    },
    () => {},
  );
});

function createHistoryTemplateCache() {
  return {
    /** @type {Map<string, Promise<string>>} */
    pending: new Map(),
    /** @type {Map<"canonical" | "provider", Map<number, string>>} */
    ready: new Map([
      ["canonical", new Map()],
      ["provider", new Map()],
    ]),
    /** @type {Set<string>} */
    created: new Set(),
    /** @type {Promise<unknown>} */
    queue: Promise.resolve(),
  };
}

/** @returns {Promise<HistoryFixture>} */
function migrationHistoryFixture() {
  historyFixture ??= resolveMigrationHistoryFixture();
  return historyFixture;
}

async function resolveMigrationHistoryFixture() {
  const templateCache = createHistoryTemplateCache();
  if (historySelectors.every((value) => value === undefined)) {
    const fixture = await ownedPostgres();
    // Resolve the Compose service's container to read its administrator credential.
    const container = (
      await runCommand(fixture, "docker", [...fixture.composeProjectArgs, "ps", "-q", "postgres"])
    ).trim();
    assert.match(container, /^[a-f0-9]{12,64}$/);
    return {
      ...fixture,
      container,
      ...(await historyAdministrator(container, "127.0.0.1", fixture.port)),
      databasePrefix: "openclaw_ci_canonical",
      templateCache,
    };
  }
  assert.ok(historySelectors.every((value) => typeof value === "string" && value.length > 0));
  const [migrationUrl, container, databasePrefix] = historySelectors;
  const url = new URL(migrationUrl);
  assert.ok(["postgresql:", "postgres:"].includes(url.protocol));
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(url.hostname));
  assert.equal(url.username, "occ_migrator");
  assert.equal(url.password, "occ-migrator-local");
  assert.equal(url.pathname, "/postgres");
  assert.equal(url.search, "");
  assert.equal(url.hash, "");
  assert.match(container, /^[a-zA-Z0-9][a-zA-Z0-9_-]+$/);
  assert.match(databasePrefix, /^openclaw_[a-z0-9_]+$/);
  assert.ok(databasePrefix.length <= 50);
  const port = Number(url.port);
  assert.ok(Number.isSafeInteger(port) && port > 0 && port <= 65535);
  const mapped = await execFileAsync("docker", ["port", container, "5432/tcp"], {
    encoding: "utf8",
  });
  assert.ok(
    mapped.stdout
      .trim()
      .split("\n")
      .some((line) => line === `127.0.0.1:${port}` || line === `[::1]:${port}`),
  );
  return {
    migrationUrl,
    port,
    container,
    databasePrefix,
    ...(await historyAdministrator(container, url.hostname, port)),
    templateCache,
  };
}

// One simple-protocol query, so a multi-statement string runs in one implicit
// transaction exactly as `psql -c` ran it.
/**
 * @param {Pick<HistoryFixture, "admin" | "adminUrl">} fixture
 * @param {string} database
 * @param {string} sql
 */
async function historyAdmin(fixture, database, sql) {
  if (database === "postgres") {
    await fixture.admin.query(sql);
    return;
  }
  const url = new URL(fixture.adminUrl);
  url.pathname = `/${database}`;
  const client = new pg.Client({ connectionString: url.toString() });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

/**
 * @typedef {object} HistoryFixture
 * @property {string} migrationUrl
 * @property {string} container
 * @property {number} port
 * @property {string} databasePrefix
 * @property {string} adminUrl
 * @property {pg.Pool} admin
 * @property {ReturnType<typeof createHistoryTemplateCache>} templateCache
 */

/** @param {HistoryFixture} fixture @param {string} databaseLabel */
function historyDatabaseName(fixture, databaseLabel) {
  const suffix = randomUUID().replaceAll("-", "").slice(0, 8);
  const labelLength = 63 - fixture.databasePrefix.length - suffix.length - 2;
  assert.ok(labelLength > 0);
  const name = `${fixture.databasePrefix}_${databaseLabel.slice(0, labelLength)}_${suffix}`;
  assert.match(name, /^[a-z0-9_]+$/);
  return name;
}

/** @param {HistoryFixture} fixture */
async function cleanupHistoryTemplates(fixture) {
  await Promise.allSettled([...fixture.templateCache.pending.values()]);
  const errors = [];
  for (const name of fixture.templateCache.created) {
    try {
      await historyAdmin(fixture, "postgres", `DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    } catch (error) {
      errors.push(error);
    }
  }
  fixture.templateCache.created.clear();
  if (errors.length === 1) {
    throw errors[0];
  }
  if (errors.length > 1) {
    throw new AggregateError(errors, "Failed to clean up migration template databases.");
  }
}

/**
 * Create one idle template database for `(lineage, length)` by cloning `baseTemplate`
 * (at `basePrefix`) when available and applying only the delta migrations `basePrefix..length`.
 * All connections to the template are closed before it is returned so PostgreSQL can
 * clone it with `CREATE DATABASE ... TEMPLATE`.
 *
 * @param {HistoryFixture} fixture
 * @param {"canonical" | "provider"} lineage
 * @param {number} length
 * @param {string | undefined} baseTemplate
 * @param {number} basePrefix
 */
async function createPrefixTemplateDatabase(fixture, lineage, length, baseTemplate, basePrefix) {
  const tag = lineage === "provider" ? `tmpl_p_${length}` : `tmpl_c_${length}`;
  const name = historyDatabaseName(fixture, tag);
  const from = baseTemplate ? ` TEMPLATE ${baseTemplate}` : "";
  await historyAdmin(fixture, "postgres", `CREATE DATABASE ${name}${from}`);
  fixture.templateCache.created.add(name);

  if (baseTemplate) {
    // TEMPLATE copies schema ACLs but not database-level grants.
    await historyAdmin(fixture, "postgres", `GRANT CREATE ON DATABASE ${name} TO occ_migrator`);
  } else {
    await historyAdmin(
      fixture,
      name,
      `GRANT CREATE ON DATABASE ${name} TO occ_migrator; REVOKE CREATE ON SCHEMA public FROM PUBLIC; CREATE SCHEMA occ AUTHORIZATION occ_migrator; CREATE SCHEMA drizzle AUTHORIZATION occ_migrator;`,
    );
  }

  if (lineage === "provider" && length === 31) {
    const migration = new URL(fixture.migrationUrl);
    migration.pathname = `/${name}`;
    const migrator = new pg.Client({ connectionString: migration.toString() });
    try {
      await migrator.connect();
      await installProviderCompletedHistory({ migrator });
      assert.equal((await historyReceipts(migrator)).length, 31);
    } finally {
      await migrator.end();
    }
    return name;
  }

  if (length > basePrefix) {
    const migration = new URL(fixture.migrationUrl);
    migration.pathname = `/${name}`;
    const migrator = new pg.Client({ connectionString: migration.toString() });
    try {
      await migrator.connect();
      await installCanonicalPrefix({ migrator }, length, { from: basePrefix });
      assert.equal((await historyReceipts(migrator)).length, length);
    } finally {
      await migrator.end();
    }
  }

  return name;
}

/**
 * @param {HistoryFixture} fixture
 * @param {"canonical" | "provider"} lineage
 * @param {number} length
 */
async function buildPrefixTemplate(fixture, lineage, length) {
  const cache = fixture.templateCache;
  const readyForLineage = cache.ready.get(lineage);
  assert.ok(readyForLineage, `Unknown template lineage: ${lineage}`);
  const alreadyReady = readyForLineage.get(length);
  if (alreadyReady) {
    return alreadyReady;
  }

  // Reuse the highest completed prefix strictly below `length` so each template only
  // replays its delta migrations instead of the full history from 0.
  let basePrefix = -1;
  let baseTemplate;
  for (const [cachedPrefix, cachedName] of readyForLineage.entries()) {
    if (cachedPrefix < length && cachedPrefix > basePrefix) {
      basePrefix = cachedPrefix;
      baseTemplate = cachedName;
    }
  }

  if (lineage === "provider" && baseTemplate === undefined) {
    assert.ok(length >= 31, `Provider lineage requires prefix >= 31 (got ${length}).`);
    const base31 = await createPrefixTemplateDatabase(fixture, "provider", 31, undefined, 0);
    readyForLineage.set(31, base31);
    cache.pending.set("provider:31", Promise.resolve(base31));
    if (length === 31) {
      return base31;
    }
    basePrefix = 31;
    baseTemplate = base31;
  }

  const templateName = await createPrefixTemplateDatabase(
    fixture,
    lineage,
    length,
    baseTemplate,
    basePrefix === -1 ? 0 : basePrefix,
  );
  readyForLineage.set(length, templateName);
  return templateName;
}

/**
 * @param {HistoryFixture} fixture
 * @param {"canonical" | "provider"} lineage
 * @param {number} length
 * @returns {Promise<string>}
 */
function ensurePrefixTemplate(fixture, lineage, length) {
  const key = `${lineage}:${length}`;
  const existing = fixture.templateCache.pending.get(key);
  if (existing) {
    return existing;
  }
  // Serialize template builds so concurrent subtests chain incrementally instead of
  // replaying overlapping prefixes from 0 in parallel.
  const build = fixture.templateCache.queue.then(() =>
    buildPrefixTemplate(fixture, lineage, length),
  );
  fixture.templateCache.queue = build.catch(() => {});
  fixture.templateCache.pending.set(key, build);
  return build;
}

/**
 * @param {import("node:test").TestContext} context
 * @param {HistoryFixture} fixture
 * @param {string} label
 * @param {{ schemas?: boolean, prefix?: number, copyLabel?: string, lineage?: "canonical" | "provider" }} [options]
 */
async function historyDatabase(
  context,
  fixture,
  label,
  { schemas = true, prefix = 0, copyLabel, lineage = "canonical" } = {},
) {
  /** @type {{ name: string, clients: pg.Client[] }[]} */
  const databases = [];
  context.after(async () => {
    // Drain owned sessions and attempt every drop even if an earlier cleanup fails.
    const drained = await Promise.allSettled(
      databases.flatMap(({ clients }) => clients.map(async (client) => client.end())),
    );
    const errors = drained
      .filter((result) => result.status === "rejected")
      .map(({ reason }) => reason);
    for (const { name } of databases) {
      try {
        await historyAdmin(fixture, "postgres", `DROP DATABASE ${name} WITH (FORCE)`);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length === 1) {
      throw errors[0];
    }
    if (errors.length > 1) {
      throw new AggregateError(errors, "Failed to clean up migration history databases.");
    }
  });

  /** @param {string} databaseLabel @param {string} [template] */
  async function createDatabase(databaseLabel, template) {
    const name = historyDatabaseName(fixture, databaseLabel);
    /** @type {pg.Client[]} */
    const clients = [];
    const from = template ? ` TEMPLATE ${template}` : "";
    await historyAdmin(fixture, "postgres", `CREATE DATABASE ${name}${from}`);
    databases.push({ name, clients });
    return { name, clients };
  }

  if (schemas && (prefix > 0 || copyLabel !== undefined || lineage === "provider")) {
    const template = await ensurePrefixTemplate(fixture, lineage, prefix);
    const { name, clients } = await createDatabase(label, template);
    await historyAdmin(fixture, "postgres", `GRANT CREATE ON DATABASE ${name} TO occ_migrator`);
    if (copyLabel) {
      const { name: copyName, clients: copyClients } = await createDatabase(copyLabel, template);
      await historyAdmin(
        fixture,
        "postgres",
        `GRANT CREATE ON DATABASE ${copyName} TO occ_migrator`,
      );
      const copy = await connectHistoryDatabase(fixture, copyName, copyClients);
      return { ...(await connectHistoryDatabase(fixture, name, clients)), copy };
    }
    return connectHistoryDatabase(fixture, name, clients);
  }

  assert.equal(
    lineage,
    "canonical",
    "Provider lineage databases require initial occ/drizzle schemas.",
  );
  const { name, clients } = await createDatabase(label);
  await historyAdmin(
    fixture,
    name,
    `GRANT CREATE ON DATABASE ${name} TO occ_migrator; REVOKE CREATE ON SCHEMA public FROM PUBLIC;${schemas ? " CREATE SCHEMA occ AUTHORIZATION occ_migrator; CREATE SCHEMA drizzle AUTHORIZATION occ_migrator;" : ""}`,
  );
  const db = await connectHistoryDatabase(fixture, name, clients);
  if (prefix > 0) {
    await installCanonicalPrefix(db, prefix);
  }
  return db;
}

/** @param {HistoryFixture} fixture @param {string} name @param {pg.Client[]} clients */
async function connectHistoryDatabase(fixture, name, clients) {
  const migration = new URL(fixture.migrationUrl);
  migration.pathname = `/${name}`;
  const application = new URL(migration);
  application.username = "occ_app";
  application.password = "occ-app-local";
  const migrator = new pg.Client({ connectionString: migration.toString() });
  const app = new pg.Client({ connectionString: application.toString() });
  clients.push(migrator, app);
  await migrator.connect();
  await app.connect();
  const db = {
    ...fixture,
    name,
    migrationUrl: migration.toString(),
    applicationUrl: application.toString(),
    migrator,
    app,
  };
  assert.deepEqual((await migrator.query("SELECT current_user,session_user")).rows, [
    { current_user: "occ_migrator", session_user: "occ_migrator" },
  ]);
  assert.deepEqual((await app.query("SELECT current_user,session_user")).rows, [
    { current_user: "occ_app", session_user: "occ_app" },
  ]);
  return db;
}

// Each new migration needs a named history for the count before it, and every
// hand-kept prefix table below must reach that count: a missing row means no case
// upgrades a database at that count. From `contiguousFrom`, no count may be skipped.
async function coveringNewestPrefix(table, contiguousFrom, rows) {
  const { entries } = JSON.parse(
    await readFile(join(migrationsDirectory, "meta/_canonical-history.json"), "utf8"),
  );
  const listed = new Set(rows.map(([prefix]) => prefix));
  for (let count = contiguousFrom; count < entries.length; count += 1) {
    assert.ok(
      listed.has(count),
      `${table} table has no row for history prefix ${count} (${entries.length} migrations)`,
    );
  }
  return rows;
}

async function installCanonicalPrefix(db, length, { entries: selectedEntries, from = 0 } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "openclaw-canonical-prefix-"));
  try {
    await mkdir(join(directory, "meta"));
    const journal = JSON.parse(
      await readFile(join(migrationsDirectory, "meta/_journal.json"), "utf8"),
    );
    const entries = selectedEntries ?? journal.entries.slice(from, length);
    for (const entry of entries) {
      await writeFile(
        join(directory, `${entry.tag}.sql`),
        await readFile(join(migrationsDirectory, `${entry.tag}.sql`)),
      );
    }
    await writeFile(join(directory, "meta/_journal.json"), JSON.stringify({ ...journal, entries }));
    await migrate(drizzle(db.migrator), { migrationsFolder: directory });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function installProviderCompletedHistory(db) {
  const directory = await mkdtemp(join(tmpdir(), "openclaw-provider-history-"));
  try {
    await mkdir(join(directory, "meta"));
    const manifest = JSON.parse(
      await readFile(join(migrationsDirectory, "meta/_canonical-history.json"), "utf8"),
    );
    const entries = manifest.compatibleLineages.providerCompleted.entries;
    assert.equal(entries.length, 31);
    const journal = {
      version: "7",
      dialect: "postgresql",
      entries: entries.map(({ sha256: _sha256, ...entry }) => entry),
    };
    for (const entry of journal.entries) {
      const sourceDirectory = providerMigrationTags.has(entry.tag)
        ? providerMigrationsDirectory
        : migrationsDirectory;
      const sql = await readFile(join(sourceDirectory, `${entry.tag}.sql`), "utf8");
      assert.equal(createHash("sha256").update(sql).digest("hex"), entries[entry.idx].sha256);
      await writeFile(join(directory, `${entry.tag}.sql`), sql);
    }
    await writeFile(join(directory, "meta/_journal.json"), JSON.stringify(journal));
    await migrate(drizzle(db.migrator), { migrationsFolder: directory });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

// The real migration command. pnpm's own startup costs about 1 s of CPU per call, so run each
// package.json script's exact text through `sh` with this Node first on PATH, as pnpm does.
// The "Drizzle second migration" case still runs both commands through `corepack pnpm`,
// every prepared CI database is migrated that way, and Helm runs the migration entry directly
// in the selected controller image. Each refusal code and both tasks keep a command case here.
const migrationScripts = readFile(join(repositoryRoot, "package.json"), "utf8").then(
  (text) => JSON.parse(text).scripts,
);

// flag is a migration command option or undefined; expectedMessage,
// when set, must match the command's operator message.
/**
 * @param {{ migrationUrl: string }} db
 * @param {import("./postgres-migration-transaction-command-cases.ts").MigrationCommandMode} [mode]
 * @param {import("./postgres-migration-transaction-command-cases.ts").MigrationCommandFlag | "--check-for-installation" | "--apply-for-installation" | "--require-current-for-installation"} [flag]
 * @param {RegExp} [expectedMessage]
 * @param {string} [installationId]
 * @param {RegExp} [forbiddenReceiptValues]
 * @returns {Promise<import("./postgres-migration-transaction-command-cases.ts").MigrationCommandResult>}
 */
async function runHistoryCommand(
  db,
  mode = "development",
  flag,
  expectedMessage,
  installationId,
  forbiddenReceiptValues,
) {
  const script = (await migrationScripts)[
    mode === "production" ? "db:migrate:production" : "db:migrate"
  ];
  assert.equal(typeof script, "string");
  const args = [
    "-c",
    `${script} "$@"`,
    "sh",
    ...(flag === undefined ? [] : [flag]),
    ...(installationId === undefined ? [] : [installationId]),
  ];
  const checkOnly =
    flag === "--check" ||
    flag === "--check-for-installation" ||
    flag === "--require-current" ||
    flag === "--require-current-for-installation";
  try {
    const { stdout, stderr } = await execFileAsync("sh", args, {
      cwd: repositoryRoot,
      env: {
        ...process.env,
        PATH: `${dirname(process.execPath)}:${process.env.PATH}`,
        OCC_MIGRATION_DATABASE_URL: db.migrationUrl,
      },
      encoding: "utf8",
      timeout: 180_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    if (expectedMessage !== undefined) {
      assert.match(stderr, expectedMessage);
    }
    const checkedEvent =
      flag === "--check-for-installation"
        ? "migration.checked-for-installation"
        : "migration.checked";
    const event = checkOnly ? checkedEvent : "migration.completed";
    const result = stdout
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map(/** @returns {unknown} */ (line) => JSON.parse(line))
      .find(
        (value) =>
          value !== null && typeof value === "object" && "event" in value && value.event === event,
      );
    assert.ok(
      result !== null &&
        typeof result === "object" &&
        "history" in result &&
        typeof result.history === "string",
      "The supported migration command must report its successful outcome.",
    );
    if (flag === "--check-for-installation" && result.history === "preAgentInteract") {
      assert.ok("agentInteractPending" in result && result.agentInteractPending === true);
    }
    return { ok: true, history: result.history };
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    const stdout = error instanceof Error && "stdout" in error ? error.stdout : undefined;
    const stderr = error instanceof Error && "stderr" in error ? error.stderr : undefined;
    const output = `${stdout ?? ""}\n${stderr ?? ""}`;
    if (code === 1 && output.includes('"code":"MIGRATION_HISTORY_UNSUPPORTED"')) {
      assert.ok(!forbiddenReceiptValues?.test(output), "Receipt values leaked in command output.");
      if (expectedMessage !== undefined) {
        assert.match(output, expectedMessage);
      }
      return { ok: false, code: "MIGRATION_HISTORY_UNSUPPORTED" };
    }
    if (code === 1 && output.includes('"code":"MIGRATION_OAUTH_CONNECTIONS_PENDING"')) {
      assert.ok(stdout === "", "A blocked migration must not report success.");
      assert.ok(
        output.includes('"event":"migration.failed"'),
        "Expected a migration failure event.",
      );
      if (expectedMessage !== undefined) {
        assert.ok(
          expectedMessage.test(output),
          "Expected the OAuth preflight to identify the blocker.",
        );
      }
      return { ok: false, code: "MIGRATION_OAUTH_CONNECTIONS_PENDING" };
    }
    if (code === 1 && output.includes('"code":"MIGRATION_DATABASE_BUSY"')) {
      assert.ok(stdout === "", "A blocked migration must not report success.");
      assert.ok(
        output.includes('"event":"migration.failed"'),
        "Expected a migration failure event.",
      );
      if (expectedMessage !== undefined) {
        assert.ok(
          expectedMessage.test(output),
          "Expected recovery instructions for a busy database.",
        );
      }
      return { ok: false, code: "MIGRATION_DATABASE_BUSY" };
    }
    if (code === 1 && output.includes('"code":"MIGRATION_HISTORY_PENDING"')) {
      return { ok: false, code: "MIGRATION_HISTORY_PENDING" };
    }
    for (const reason of [
      "MIGRATION_LEGACY_PROXY_REFERENCES",
      "MIGRATION_LEGACY_CONFIGURATION_BINDINGS",
      "MIGRATION_LEGACY_HARNESS_BINDINGS",
      "MIGRATION_AGENT_INTERACT_INVALID",
      "MIGRATION_NAMESPACE_SECRETS_REMAIN",
      "MIGRATION_SANDBOX_NETWORK_POLICY_PENDING",
      "MIGRATION_CREDENTIAL_BINDING_UPGRADE",
    ]) {
      if (code === 1 && output.includes(`"code":"${reason}"`)) {
        if (expectedMessage !== undefined) {
          assert.match(output, expectedMessage);
        }
        return { ok: false, code: reason };
      }
    }
    if (code === 1 && output.includes('"code":"MIGRATION_CREDENTIAL_CUTOVER_BLOCKED"')) {
      assert.ok(stdout === "", "A blocked credential cutover must not report migration success.");
      assert.ok(
        output.includes('"event":"migration.failed"'),
        "Expected a migration failure event.",
      );
      if (expectedMessage !== undefined) {
        assert.ok(
          expectedMessage.test(output),
          "Expected the credential cutover preflight to identify the blocker.",
        );
      }
      return { ok: false, code: "MIGRATION_CREDENTIAL_CUTOVER_BLOCKED" };
    }
    if (code === 1 && output.includes('"code":"MIGRATION_DEVICE_LOGIN_PENDING"')) {
      assert.ok(stdout === "", "A blocked migration must not report success.");
      assert.ok(
        output.includes('"event":"migration.failed"'),
        "Expected a migration failure event.",
      );
      if (expectedMessage !== undefined) {
        assert.ok(
          expectedMessage.test(output),
          "Expected device login cancellation or expiry advice.",
        );
      }
      return { ok: false, code: "MIGRATION_DEVICE_LOGIN_PENDING" };
    }
    if (code === 1 && output.includes('"code":"MIGRATION_REGISTRATION_PENDING"')) {
      assert.ok(stdout === "", "A blocked registration must not report migration success.");
      if (expectedMessage !== undefined) {
        assert.ok(
          expectedMessage.test(output),
          "Expected a safe TokenService registration diagnostic.",
        );
      }
      return { ok: false, code: "MIGRATION_REGISTRATION_PENDING" };
    }
    if (code === 1 && output.includes('"code":"MIGRATION_OAUTH_CLIENT_CLEANUP_REQUIRED"')) {
      assert.ok(stdout === "", "A blocked OAuth Client must not report migration success.");
      if (expectedMessage !== undefined) {
        assert.ok(expectedMessage.test(output), "Expected an OAuth Client cleanup diagnostic.");
      }
      return { ok: false, code: "MIGRATION_OAUTH_CLIENT_CLEANUP_REQUIRED" };
    }
    if (code === 1 && output.includes('"code":"MIGRATION_LEGACY_PROXY_RETIREMENT_PENDING"')) {
      assert.equal(stdout, "", "A blocked retirement must not report a successful check.");
      if (expectedMessage !== undefined) {
        assert.match(output, expectedMessage);
      }
      return { ok: false, code: "MIGRATION_LEGACY_PROXY_RETIREMENT_PENDING" };
    }
    if (code === 1 && output.includes('"code":"MIGRATION_HISTORY_NOT_EMPTY"')) {
      assert.ok(
        output.includes("use --check to inspect migration history without applying changes"),
      );
      return { ok: false, code: "MIGRATION_HISTORY_NOT_EMPTY" };
    }
    if (code === 1 && output.includes('"code":"MIGRATION_FAILED"')) {
      return { ok: false, code: "MIGRATION_FAILED" };
    }
    // Subprocess errors can retain connection credentials in stdout or stderr.
    // eslint-disable-next-line preserve-caught-error
    throw new Error(`Migration subprocess failed unexpectedly (code=${code ?? "none"}).`);
  }
}

// The history cases migrate a few hundred databases. Run them in this process: the same
// `migrateWithHistory` call on the same pool as `scripts/migrate-production.ts`, with that
// command's outcome codes. The mode only selects the script (and its NODE_ENV logging),
// never the migration; `runHistoryCommand` covers the process contract. flag and refusal
// are as for runHistoryCommand: the command prints this same error.message on refusal.
/**
 * @param {{ migrationUrl: string }} db
 * @param {"development" | "production"} [mode]
 * @param {"--check" | "--expect-empty" | "--require-current"} [flag]
 * @param {RegExp} [refusal]
 * @param {(error: unknown) => void} [assertFailure]
 * @returns {Promise<
 *   { ok: true, history: Awaited<ReturnType<typeof migrateWithHistory>> } |
 *   {
 *     ok: false,
 *     code:
 *       | "MIGRATION_HISTORY_UNSUPPORTED"
 *       | "MIGRATION_HISTORY_NOT_EMPTY"
 *       | "MIGRATION_HISTORY_PENDING"
 *       | "MIGRATION_FAILED",
 *   }
 * >}
 */
async function runHistoryMigration(db, mode = "development", flag, refusal, assertFailure) {
  assert.ok(["development", "production"].includes(mode));
  assert.ok([undefined, "--check", "--expect-empty", "--require-current"].includes(flag));
  const pool = await createPostgresPool(db.migrationUrl, { max: 1 });
  try {
    const history = await migrateWithHistory(pool, {
      checkOnly: flag === "--check" || flag === "--require-current",
      expectEmpty: flag === "--expect-empty",
      requireCurrent: flag === "--require-current",
    });
    return { ok: true, history };
  } catch (error) {
    assertFailure?.(error);
    if (error?.code === "MIGRATION_HISTORY_UNSUPPORTED") {
      if (refusal !== undefined) {
        assert.match(error.message, refusal);
      }
      return { ok: false, code: "MIGRATION_HISTORY_UNSUPPORTED" };
    }
    if (error?.code === "MIGRATION_HISTORY_NOT_EMPTY") {
      assert.ok(
        error.message.includes("use --check to inspect migration history without applying changes"),
      );
      return { ok: false, code: "MIGRATION_HISTORY_NOT_EMPTY" };
    }
    if (error?.code === "MIGRATION_HISTORY_PENDING") {
      if (refusal !== undefined) {
        assert.match(error.message, refusal);
      }
      return { ok: false, code: "MIGRATION_HISTORY_PENDING" };
    }
    // The command reports any other failure as MIGRATION_FAILED. Here only a PostgreSQL
    // error (SQLSTATE, possibly wrapped by Drizzle) counts, so a test bug cannot pass as one.
    if (
      [error, error?.cause].some(
        (value) => typeof value?.severity === "string" && typeof value?.code === "string",
      )
    ) {
      return { ok: false, code: "MIGRATION_FAILED" };
    }
    throw error;
  } finally {
    await pool.end();
  }
}

/** @param {pg.Client} client */
async function historyReceipts(client) {
  /** @type {import("pg").QueryResult<{ present: boolean }>} */
  const ledger = await client.query(
    `SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='drizzle' AND c.relname='__drizzle_migrations') AS present`,
  );
  const [state] = ledger.rows;
  assert.ok(state, "Expected the PostgreSQL ledger presence result.");
  if (!state.present) {
    return [];
  }
  /** @type {import("pg").QueryResult<import("./postgres-migration-transaction-command-cases.ts").MigrationReceipt>} */
  const receipts = await client.query(
    "SELECT id,hash,created_at FROM drizzle.__drizzle_migrations ORDER BY id",
  );
  return receipts.rows;
}

async function assertCopiedCanonicalPrefix(client, manifest, prefix) {
  const receipts = await historyReceipts(client);
  assert.equal(receipts.length, prefix, "Copied database must have the expected prefix length.");
  assert.deepEqual(
    receipts.map(({ hash, created_at }) => [hash, Number(created_at)]),
    manifest.entries.slice(0, prefix).map(({ sha256, when }) => [sha256, when]),
    "Copied database must have the canonical receipts in manifest order.",
  );
}

/** @param {{ migrator: pg.Client }} db */
async function historySnapshot(db) {
  const receipts = await historyReceipts(db.migrator);
  const occ = await migrationCatalog(db.migrator);
  const drizzle = await migrationCatalog(db.migrator, "drizzle");
  /** @type {import("pg").QueryResult<import("./postgres-migration-transaction-command-cases.ts").MigrationDefaultAcl>} */
  const defaultAcls = await db.migrator.query(
    "SELECT oid,defaclrole,defaclnamespace,defaclobjtype,defaclacl::text AS acl FROM pg_catalog.pg_default_acl ORDER BY oid",
  );
  return {
    receipts,
    occ,
    drizzle,
    defaultAcls: defaultAcls.rows,
    initialOcc: await initialSchemaState(db.migrator, "occ"),
    initialDrizzle: await initialSchemaState(db.migrator, "drizzle"),
  };
}

/**
 * @param {Pick<Awaited<ReturnType<typeof historyDatabase>>, "migrationUrl" | "migrator">} db
 * @param {RegExp} [refusal]
 */
async function assertHistoryRefused(db, refusal) {
  const before = await historySnapshot(db);
  for (const [mode, checkOnly] of [
    ["development", true],
    ["development", false],
    ["production", false],
  ]) {
    assert.deepEqual(
      await runHistoryMigration(db, mode, checkOnly ? "--check" : undefined, refusal),
      {
        ok: false,
        code: "MIGRATION_HISTORY_UNSUPPORTED",
      },
    );
    assert.deepEqual(await historySnapshot(db), before);
  }
}

/**
 * @param {Pick<Awaited<ReturnType<typeof historyDatabase>>, "app" | "migrator">} db
 * @param {readonly { hash: string, created_at: string | number | null }[]} [previous]
 */
async function assertCompletedHistory(
  db,
  previous = [],
  selectedRepositories = 0,
  policyVersion = 1,
) {
  const manifest = JSON.parse(
    await readFile(join(migrationsDirectory, "meta/_canonical-history.json"), "utf8"),
  );
  const receipts = await historyReceipts(db.migrator);
  assert.equal(receipts.length, manifest.entries.length);
  await assertCredentialSchemaPrivileges(db.app);
  assert.deepEqual(receipts.slice(0, previous.length), previous);
  const providerEntries = manifest.compatibleLineages.providerCompleted.entries;
  const providerLineage = [...providerEntries, ...manifest.entries.slice(providerEntries.length)];
  const expectedEntries =
    previous.length >= providerEntries.length && receiptsMatchEntries(previous, providerLineage)
      ? providerLineage
      : manifest.entries;
  assert.deepEqual(
    receipts.map(({ hash, created_at }) => [hash, Number(created_at)]),
    expectedEntries.map(({ sha256, when }) => [sha256, when]),
  );
  assert.equal(catalogDigest(await migrationCatalog(db.migrator)), manifest.catalogs.completed);
  // Existing Agents keep their owned policy and delegated editing stays disabled.
  const policies = await db.app.query(
    `SELECT bool_and(
    NOT agent.sandbox_policy_editing AND policy.namespace_id=agent.namespace_id
    AND policy.version=$1 AND policy.document->'additions'='[]'::jsonb
  ) AS valid, count(policy.id)::integer AS policies, count(agent.id)::integer AS agents
  FROM occ.agents agent LEFT JOIN occ.sandbox_policies policy ON policy.agent_id=agent.id`,
    [policyVersion],
  );
  assert.notEqual(policies.rows[0].valid, false);
  assert.equal(policies.rows[0].policies, policies.rows[0].agents);

  assert.equal(
    (
      await db.app.query(
        "SELECT count(*)::integer AS count FROM occ.agents WHERE repository_access IS NOT NULL",
      )
    ).rows[0].count,
    selectedRepositories,
    "Agent repository access reflects existing selections",
  );
  assert.equal(
    catalogDigest(await migrationCatalog(db.migrator, "drizzle")),
    manifest.ledgerCatalogs.completed,
  );
  assert.deepEqual(
    (
      await db.migrator.query(`SELECT p.oid::pg_catalog.regprocedure::text COLLATE "C" AS identity,
      pg_catalog.pg_get_userbyid(p.proowner) AS owner,p.proconfig,
      pg_catalog.has_function_privilege('occ_app',p.oid,'EXECUTE') AS app_execute,
      pg_catalog.has_function_privilege('public',p.oid,'EXECUTE') AS public_execute
    FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='occ' AND p.prosecdef ORDER BY identity`)
    ).rows,
    [
      ["occ.admit_scim_source(text,text,text,bytea)", true, "search_path=pg_catalog, pg_temp"],
      ["occ.apply_scim_group_membership_delta()", false, "search_path=pg_catalog, pg_temp"],
      ["occ.audit_content_release_capacity()", false],
      ["occ.audit_content_reserve_capacity()", false],
      [
        "occ.change_scim_source(text,text,text,integer,text)",
        true,
        "search_path=pg_catalog, pg_temp",
      ],
      // The app records a standing execution; only the Agent lifecycle trigger can close it.
      ["occ.close_repository_standing_execution()", false],
      ["occ.create_agent_sandbox_policy()", false, "search_path=pg_catalog, occ"],
      ["occ.enqueue_audit_otlp()", false, "search_path=pg_catalog, occ, pg_temp"],
      ["occ.expire_audit_content(integer)", true],
      ["occ.expire_audit_metadata(integer)", true],
      ["occ.finalize_agent_deletion(text,text,text,uuid)", true],
      ["occ.finalize_agent_deletion_result(text,text,text,uuid)", true],
      ["occ.guard_audit_review_withholding()", false],
      ["occ.guard_scim_user_binding()", false, "search_path=pg_catalog, pg_temp"],
      ["occ.hold_account_administration_policy(text)", true],
      ["occ.hold_agent_audit_policy(text)", true],
      ["occ.hold_audit_event(text)", true],
      ["occ.hold_audit_otlp_approval(uuid)", true, "search_path=pg_catalog, occ, pg_temp"],
      ["occ.hold_deleted_agent(text,text)", true],
      ["occ.hold_deleted_agent_audit(text,text,text)", true],
      ["occ.link_scim_group()", false, "search_path=pg_catalog, pg_temp"],
      ["occ.narrow_prepared_github_family(text,jsonb,jsonb)", true],
      ["occ.purge_agent_audit_batch(integer)", true],
      ["occ.purge_namespace_plugin_releases(text)", true],
      ["occ.record_repository_standing_execution(text,text,text,text,text)", true],
      ["occ.remove_sandbox_policy_access()", false, "search_path=pg_catalog, occ"],
      ["occ.request_agent_audit_deletion(text,text,text)", true],
      ["occ.retire_scim_user()", false, "search_path=pg_catalog, pg_temp"],
      ["occ.retry_failed_agent_deletion(text,text,text,text)", true],
      ["occ.retry_failed_namespace_deletion(text,text,text)", true],
      // The Agent trigger keeps the credential-source join table exact; occ_app cannot write it.
      ["occ.sync_agent_credential_sources()", false],
      ["occ.validate_access_binding_scope()", false],
      ["occ.validate_group_membership()", false],
      ["occ.validate_restriction_scope()", false],
    ].map(([identity, app_execute, searchPath = "search_path=pg_catalog, occ, pg_temp"]) => ({
      identity,
      owner: "occ_migrator",
      proconfig: [searchPath],
      app_execute,
      public_execute: false,
    })),
  );
}

function receiptsMatchEntries(receipts, entries) {
  return receipts.every(
    (receipt, index) =>
      entries[index] !== undefined &&
      receipt.hash === entries[index].sha256 &&
      Number(receipt.created_at) === entries[index].when,
  );
}

async function seedCanonicalAgent(
  db,
  namespace,
  { computeAdmission, executionAdmission, harnessSettings, restartContinuation = false },
) {
  const configuration = `cfg_${randomUUID()}`;
  const agent = `agt_${randomUUID()}`;
  const revision = `rev_${randomUUID()}`;
  const servicePrincipal = `service-agent-${agent}`;
  await db.app.query(
    "INSERT INTO occ.namespaces(id,name,status,created_at) VALUES($1,$2,'ready',now())",
    [namespace, `migration-${randomUUID()}`],
  );
  // A real admitted snapshot exercises the repository migration's replacement
  // constraint. Agent and ServicePrincipal ownership is checked at commit.
  await db.app.query("BEGIN");
  try {
    await db.app.query(
      "INSERT INTO occ.configurations(id,namespace_id,kind,generation,created_at) VALUES($1,$2,'agent',1,now())",
      [configuration, namespace],
    );
    await db.app.query(
      "INSERT INTO occ.iam_identities(id,namespace_id,agent_id,kind) VALUES($1,$2,$3,'service_principal')",
      [servicePrincipal, namespace, agent],
    );
    await db.app.query(
      "INSERT INTO occ.agents(id,namespace_id,name,configuration_id,backend_id,execution_mode,service_principal_id,created_at) VALUES($1,$2,$3,$4,NULL,'dedicated',$5,now())",
      [agent, namespace, `agent-${randomUUID()}`, configuration, servicePrincipal],
    );
    await db.app.query(
      "INSERT INTO occ.agent_revisions(id,namespace_id,agent_id,revision_number,admitted_spec,backend_id,admitted_at) VALUES($1,$2,$3,1,$4,NULL,now())",
      [
        revision,
        namespace,
        agent,
        {
          configuration_id: configuration,
          configuration_kind: "agent",
          configuration_generation: 1,
          draft_spec: {},
          ...(restartContinuation
            ? { restart_continuation: { generation: randomUUID(), domain: "retained-workspace" } }
            : {}),
          harness: {
            id: "codex",
            version: "1.0.0",
            mode: "dedicated",
            ...(harnessSettings ? { overrides: {}, configuration: {} } : {}),
          },
          harness_auth: { method: "runtime" },
          ...(executionAdmission
            ? { execution_admission: { version: 2, mode: "unprotected" } }
            : {}),
          compute: {
            id: "kubernetes",
            implementation: "test",
            ...(computeAdmission ? { admission: `public-github-read:v1:${"a".repeat(64)}` } : {}),
          },
        },
      ],
    );
    if (restartContinuation) {
      await db.app.query(
        "UPDATE occ.agents SET desired_runtime_state='running', restart_generation=$2, restart_domain=$3 WHERE id=$1",
        [agent, randomUUID(), "retained-workspace"],
      );
    }
    await db.app.query("COMMIT");
  } catch (error) {
    await db.app.query("ROLLBACK");
    throw error;
  }
  return { agent, revision };
}

/**
 * @param {Pick<Awaited<ReturnType<typeof historyDatabase>>, "app">} db
 * @param {{ preset?: boolean, computeAdmission?: boolean, executionAdmission?: boolean, harnessSettings?: boolean }} [options]
 */
async function seedCanonicalData(
  db,
  {
    preset = false,
    computeAdmission = false,
    executionAdmission = false,
    harnessSettings = false,
  } = {},
) {
  const installation = `ins_${randomUUID()}`;
  const namespace = `ns_${randomUUID()}`;
  await db.app.query(
    "INSERT INTO occ.installation(id,name,created_at) VALUES($1,'Migration fixture',now())",
    [installation],
  );
  await seedCanonicalAgent(db, namespace, {
    computeAdmission,
    executionAdmission,
    harnessSettings,
  });
  await db.app.query(
    `INSERT INTO occ.controller_work(idempotency_key,namespace_id,namespace_target,actor_id,state,available_at,completed_at,reason_code,created_at,updated_at)
    VALUES($1,$2,'ready','migration-fixture','succeeded',now(),now(),'NAMESPACE_READY',now(),now())`,
    [`work-${randomUUID()}`, namespace],
  );
  await db.app.query(
    `INSERT INTO occ.audit_events(id,occurred_at,kind,actor_id,action,namespace_id,resource_kind,resource_id,outcome,details)
    VALUES($1,now(),'mutation','migration-fixture','reconcile',$2,'namespace',$2,'success','{"reasonCode":"NAMESPACE_READY"}')`,
    [`aud_${randomUUID()}`, namespace],
  );
  // Stored human sign-in state: a password method, an external method holding
  // provider tokens, and a live session. Later auth migrations alter these tables.
  const user = `usr_${randomUUID()}`;
  await db.app.query(
    `INSERT INTO occ."user"(id,name,email,email_verified,created_at,updated_at)
    VALUES($1,'Migration fixture',$2,true,now(),now())`,
    [user, `migration-${randomUUID()}@example.test`],
  );
  await db.app.query(
    `INSERT INTO occ.account(id,account_id,provider_id,user_id,password,created_at,updated_at)
    VALUES($1,$2,'credential',$2,'fixture-password-hash',now(),now())`,
    [`acc_${randomUUID()}`, user],
  );
  await db.app.query(
    `INSERT INTO occ.account(id,account_id,provider_id,user_id,access_token,refresh_token,id_token,
      access_token_expires_at,refresh_token_expires_at,scope,created_at,updated_at)
    VALUES($1,$2,'oidc',$3,'fixture-access','fixture-refresh','fixture-id',
      now()+interval '1 hour',now()+interval '1 day','openid email',now(),now())`,
    [`acc_${randomUUID()}`, `subject-${randomUUID()}`, user],
  );
  await db.app.query(
    `INSERT INTO occ.session(id,expires_at,token,created_at,updated_at,ip_address,user_agent,user_id)
    VALUES($1,now()+interval '1 day',$2,now(),now(),'127.0.0.1','migration-fixture',$3)`,
    [`ses_${randomUUID()}`, `token-${randomUUID()}`, user],
  );
  if (preset) {
    await db.app.query(
      "INSERT INTO occ.presets(id,namespace_id,name,template,created_at) VALUES($1,$2,'Migration preset',$3,now())",
      [
        `pre_${randomUUID()}`,
        namespace,
        {
          agent: { name: "Preset Agent", executionMode: "dedicated" },
          configuration: { values: {} },
        },
      ],
    );
  }
  return namespace;
}

// Migration 0037 adds authentication-version columns, the identity-only CHECK
// and the method guard trigger to occ.account. Populated upgrades must default
// the new columns onto stored methods and enforce both rules on those rows.
async function assertUpgradedAuthentication(db) {
  assert.deepEqual(
    (
      await db.app.query(
        `SELECT provider_id,authentication_version,identity_only FROM occ.account ORDER BY provider_id`,
      )
    ).rows,
    [
      { provider_id: "credential", authentication_version: 1, identity_only: false },
      { provider_id: "oidc", authentication_version: 1, identity_only: false },
    ],
  );
  assert.equal(
    (await db.app.query("SELECT count(*)::integer AS sessions FROM occ.session")).rows[0].sessions,
    1,
  );
  assert.deepEqual(
    (
      await db.app.query(
        "UPDATE occ.account SET password='rotated-fixture-hash' WHERE provider_id='credential' RETURNING authentication_version",
      )
    ).rows,
    [{ authentication_version: 2 }],
  );
  await assert.rejects(
    db.app.query("UPDATE occ.account SET identity_only=true WHERE provider_id='oidc'"),
    (error) => error.code === "23514" && error.constraint === "account_identity_only",
  );
  assert.deepEqual(
    (
      await db.app.query(
        `UPDATE occ.account SET identity_only=true,access_token=NULL,refresh_token=NULL,id_token=NULL,
          access_token_expires_at=NULL,refresh_token_expires_at=NULL,scope=NULL
        WHERE provider_id='oidc' RETURNING authentication_version`,
      )
    ).rows,
    [{ authentication_version: 2 }],
  );
}

async function assertSignInResultStorage(app) {
  // An upgraded Better Auth session can own a result only after State binds it.
  const insert = `INSERT INTO occ.human_authentication_results
    (installation_id,attempt_id,session_id,provider_id,expires_at)
    SELECT i.id,$1,s.id,'oidc',clock_timestamp() + $2::interval
    FROM occ.installation i CROSS JOIN occ.session s`;
  const expired = "e".repeat(43);
  const live = "v".repeat(43);
  await assert.rejects(app.query(insert, [live, "1 minute"]), { code: "23503" });
  await app.query(
    `INSERT INTO occ.iam_identities(id,kind,issuer,subject)
     SELECT 'migration-human','principal','migration-fixture',id FROM occ."user"`,
  );
  await app.query(
    `INSERT INTO occ.human_authentication_accounts(user_id,installation_id,principal_id)
     SELECT u.id,i.id,'migration-human' FROM occ."user" u CROSS JOIN occ.installation i`,
  );
  await app.query(
    `INSERT INTO occ.human_authentication_sessions(session_id,user_id,method_id,version,method_version)
     SELECT s.id,s.user_id,a.id,1,a.authentication_version FROM occ.session s
     JOIN occ.account a ON a.user_id=s.user_id AND a.provider_id='oidc'`,
  );

  await app.query(insert, [expired, "-1 minute"]);
  await app.query(insert, [live, "1 minute"]);
  await assert.rejects(app.query(insert, [live, "1 minute"]), { code: "23505" });
  await assert.rejects(app.query("UPDATE occ.human_authentication_results SET expires_at=now()"), {
    code: "42501",
  });
  assert.deepEqual(
    (
      await app.query(
        `DELETE FROM occ.human_authentication_results
         WHERE installation_id=(SELECT id FROM occ.installation) AND expires_at <= clock_timestamp()
         RETURNING attempt_id`,
      )
    ).rows,
    [{ attempt_id: expired }],
  );
  await app.query("DELETE FROM occ.session");
  assert.equal(
    (await app.query("SELECT attempt_id FROM occ.human_authentication_results")).rowCount,
    0,
  );
}

// Only upgrades that run 0060 backfill execution_admission. Revisions written
// after 0153 omit it, and later migrations must not add it back.
function upgradedCanonicalData(data, { backfillExecution = false } = {}) {
  // Agent drafts and admitted revisions both replace the old proxy Secret reference.
  function upgradedProxy({ network_proxy_secret_id: _old, ...value }) {
    return {
      ...value,
      network_proxy_url: value.network_proxy_url ?? null,
      network_proxy_credential_source_id: value.network_proxy_credential_source_id ?? null,
    };
  }

  return {
    ...data,
    agents: data.agents.map(({ value }) => {
      const current = {
        ...upgradedProxy(value),
        platform_drivers: value.platform_drivers ?? [],
        platform_state: value.platform_state ?? { withdrawn: [] },
        predecessor_replacement: value.predecessor_replacement ?? null,
      };
      delete current.restart_generation;
      delete current.restart_domain;
      return { value: current };
    }),
    agent_revisions: data.agent_revisions.map(({ value }) => ({
      value: {
        ...upgradedProxy(value),
        network_proxy_admission: value.network_proxy_admission ?? null,
        network_proxy_token_service_instance_id:
          value.network_proxy_token_service_instance_id ?? null,
        first_deployment_digest: null,
        platform: value.platform ?? [],
        development: value.development ?? false,
        admitted_spec: {
          ...(backfillExecution
            ? { execution_admission: { version: 2, mode: "unprotected" } }
            : {}),
          ...value.admitted_spec,
        },
      },
    })),
  };
}

// These fixtures have no staged credentials. Both Worker lookups must still read them
// without rewriting their admitted snapshots.
async function assertUpgradedRevisionReadable(db) {
  const { PostgresPlatformState } = await import("../../packages/occ/src/state/postgres-state.ts");
  const application = new URL(db.migrationUrl);
  application.username = "occ_app";
  application.password = "occ-app-local";
  const seeded = (await db.app.query("SELECT namespace_id, agent_id, id FROM occ.agent_revisions"))
    .rows;
  assert.equal(seeded.length, 1);
  const { namespace_id: namespaceId, agent_id: agentId, id } = seeded[0];
  const pool = new pg.Pool({ connectionString: application.toString(), max: 1 });
  try {
    const state = new PostgresPlatformState(pool);
    const found = await state.read((view) => view.revisions.findRevision(namespaceId, agentId, id));
    assert.equal(found?.id, id, "findRevision must decode the pre-upgrade revision");
    assert.equal(found.credentialDeployment, undefined);
    const listed = await state.read((view) => view.revisions.listRevisions(namespaceId, agentId));
    assert.deepEqual(
      listed.map((revision) => revision.id),
      [id],
      "listRevisions must decode the pre-upgrade revision",
    );
  } finally {
    await pool.end();
  }
}

/**
 * @param {Pick<Awaited<ReturnType<typeof historyDatabase>>, "app">} db
 * @returns {Promise<unknown>}
 */
async function canonicalData(db) {
  const result = { presets: [] };
  const migrationOwnedColumns = {
    account: ["authentication_version", "identity_only"],
    agents: [
      "model_provider_id",
      "repository_bindings",
      "repository_access",
      "harness_auth_credential_source_id",
      "harness_auth_secret_id",
      "plugin_approvers",
      "plugin_driver",
      "credential_sources",
      "sandbox_policy_editing",
      "gateway_managed_mode",
    ],
    agent_revisions: ["gateway_managed_mode"],
    controller_work: ["work_kind", "audit_attempt_id"],
    installation: ["github_policy_version", "agent_interact_pending"],
    namespaces: ["participants_ran", "cleanup_owner"],
  };
  const hasPresets =
    (await db.app.query("SELECT to_regclass('occ.presets') AS relation")).rows[0].relation !== null;
  for (const table of [
    "installation",
    "namespaces",
    "configurations",
    "agents",
    "agent_revisions",
    "controller_work",
    "audit_events",
    "iam_identities",
    "iam_roles",
    "iam_groups",
    "iam_group_memberships",
    "iam_access_bindings",
    "iam_restrictions",
    "user",
    "account",
    "session",
    ...(hasPresets ? ["presets"] : []),
  ]) {
    result[table] = (
      await db.app.query(
        // New migration-owned compatibility columns may be defaulted onto
        // existing rows; every previously stored field must remain identical.
        `SELECT to_jsonb(t) - $1::pg_catalog.text[] AS value FROM occ."${table}" t ORDER BY to_jsonb(t)::pg_catalog.text`,
        [migrationOwnedColumns[table] ?? []],
      )
    ).rows;
  }
  return result;
}

test(
  "Separate migration Jobs guard the expected Installation before applying or verifying SQL",
  requiresHistoryPostgres,
  async (context) => {
    const fixture = await migrationHistoryFixture();
    const expected = `ins_${randomUUID()}`;
    const different = `ins_${randomUUID()}`;
    const empty = await historyDatabase(context, fixture, "guarded_empty");
    await assertEmptyInstallationHistory(empty, expected, { runHistoryCommand, historySnapshot });

    // Build the published predecessor with its original SQL and receipts.
    const pending = await historyDatabase(context, fixture, "guarded_pending", { prefix: 81 });
    await pending.app.query(
      "INSERT INTO occ.installation(id,name,created_at) VALUES($1,'Migration fixture',now())",
      [expected],
    );
    await pending.app.query(
      "INSERT INTO occ.namespaces(id,name,status,created_at) VALUES($1,'Migration fixture','ready',now())",
      [`ns_${randomUUID()}`],
    );
    await assertGuardedInstallationUpgrade(pending, expected, different, {
      runHistoryCommand,
      historySnapshot,
      canonicalData,
      assertCompletedHistory,
    });

    const managed = await historyDatabase(context, fixture, "guarded_registration", { prefix: 85 });
    await assertPendingRegistrationGuard(managed, expected, {
      runHistoryCommand,
      historySnapshot,
    });
  },
);

test(
  "Native restart migration removes recovery metadata and preserves immutable admitted revisions",
  requiresHistoryPostgres,
  async (context) => {
    const fixture = await migrationHistoryFixture();
    for (const prefix of [0, 81, 82]) {
      await context.test(`fresh or populated prefix ${prefix}`, async (child) => {
        const db = await historyDatabase(child, fixture, "native_restart", { prefix });
        await assertNativeRestartUpgrade(db, prefix, {
          seedCanonicalAgent,
          runHistoryMigration,
          assertCompletedHistory,
          assertUpgradedRevisionReadable,
        });
      });
    }
  },
);

test(
  "Canonical migration preserves pending SandboxPolicy custody across the published 0076 and 0077 predecessors",
  concurrentHistoryPostgres,
  async (context) => {
    const fixture = await migrationHistoryFixture();
    const manifest = JSON.parse(
      await readFile(join(migrationsDirectory, "meta/_canonical-history.json"), "utf8"),
    );
    const latestPrefix = manifest.entries.length - 1;
    const subtests = [];
    for (const [prefix, history] of await coveringNewestPrefix("pending SandboxPolicy", 76, [
      [76, "preControlPlaneAudit"],
      [77, "prePendingSandboxPolicyApplication"],
      [78, "prePredecessorReplacement"],
      [79, "preRevisionRuntimeInputs"],
      [80, "preRestartContinuation"],
      [81, "preAuthenticationStates"],
      [82, "preNativeRestartRecovery"],
      [83, "preRevisionEgressInstallations"],
      [84, "preStaticTokenServiceSources"],
      [85, "preTokenServiceSourceOwnership"],
      [86, "preRepositoryNetworkPolicy"],
      [87, "preStandaloneCredentialDeployment"],
      [88, "preStaticConnectionTemplates"],
      [89, "preNativeGitDelivery"],
      [90, "preAgentNetworkProxy"],
      [91, "preAgentNetworkProxyAdmission"],
      [92, "preAgentRepositoryApiLimits"],
      [93, "preTokenServiceSourceBackendRef"],
      [94, "preTokenServiceCredentialSources"],
      [95, "preNamespaceGitHubAppClients"],
      [96, "preOAuthEndpointAuthority"],
      [97, "preSharedGitSourceRepositoryGrants"],
      [98, "preGatewayStartupCredentials"],
      [99, "preNativeGitHubPullRequestPublication"],
      [100, "preAgentDeploymentSubjects"],
      [101, "preNamespacePluginReleases"],
      [102, "preStrandsBoxAgentGitHubPr"],
      [103, "preNamespaceParticipantsRan"],
      [104, "preNarrowGitHubTokenScopes"],
      [105, "preCredentialClientReceipts"],
      [106, "preOAuthClientTokenUrls"],
      [107, "preCredentialRequestHeaders"],
      [108, "preOAuthSourcePublication"],
      [109, "preRuntimeAudit"],
      [110, "preDirectTemplateCredentialSources"],
      [111, "preSandboxAudit"],
      [112, "preGitHubSourceLifecycle"],
      [113, "preGitHubDiscovery"],
      [114, "preLegacyProxySourceRetirement"],
      [115, "preGitHubIssueCreation"],
      [116, "preGitHubRepositoryReads"],
      [117, "preUpstreamProxyCredentialSources"],
      [118, "preServiceAccountSource"],
      [119, "preEmbeddedModelCredentialSources"],
      [120, "preConfigurationCredentialSources"],
      [121, "preGitHubAssignmentVersion"],
      [122, "preStrandsBoxGitHubRepositoryReads"],
      [123, "preSandboxPolicyCapacity"],
      [124, "preSandboxDeploymentNetworkGrants"],
      [125, "preNamespaceCleanupOwner"],
      [126, "preAgentRevisionDevelopment"],
      [127, "preHarnessCredentialSources"],
      [128, "preNamespaceSecretRetirement"],
      [129, "preAuditMilestone4"],
      [130, "preSandboxWildcardGrants"],
      [131, "preGitHubActionsRepositoryReads"],
      [132, "preScimDirectory"],
      [133, "preScimGroupOwnership"],
      [134, "prePullRequestCreationAnyExecutable"],
      [135, "preGitHubChecksAndStatusesReads"],
      [136, "preGitHubWriteSubtrees"],
      [137, "preOptionalGoogleTemplate"],
      [138, "preMultiServerMcpTemplates"],
      [139, "preInstallationPluginReleases"],
      [140, "preInstallationNetworkPolicyCeiling"],
      [141, "preAuditMetadataRetention"],
      [142, "preAuditOtlpOutbox"],
      [143, "preNamespaceNoKeyUpdateLocks"],
      [144, "preRetireProtectedRevisionSettings"],
      [145, "preAdminSelectedMcpRecipients"],
      [146, "preScimMembershipRemoval"],
      [147, "preOidcGroupMappingIat"],
      [148, "preModelProviders"],
      [149, "preModelProviderBasePaths"],
      [150, "preCredentialDeploymentBindings"],
      [151, "preSharedSandboxNetworkPolicy"],
      [152, "preModelProviderDiscovery"],
      [153, "prePlatformDrivers"],
      [154, "preOAuthModelProviders"],
      [155, "preRetireSavedRepositoryPolicy"],
      [156, "preModelProviderTemplates"],
      [157, "preGcpWorkloadIdentity"],
      [158, "preJwtBearerTemplates"],
      [159, "preRepositoryTokenSources"],
      [160, "preAgentInteract"],
      [161, "preAgentSystemPrompt"],
      [162, "preRepositoryMetadataReads"],
      [163, "preGatewayImportPreviews"],
      [164, "preGatewayImportDestinationBinding"],
    ])) {
      const subtest = context.test(`populated canonical ${prefix}`, async (child) => {
        const db = await historyDatabase(child, fixture, "pending_policy", {
          prefix,
          copyLabel: "unknown_policy_slot",
        });
        assert.ok("copy" in db);
        const unknown = db.copy;
        await assertCopiedCanonicalPrefix(unknown.migrator, manifest, prefix);
        const namespace = `ns_${randomUUID()}`;
        const { agent, revision } = await seedCanonicalAgent(db, namespace, {
          computeAdmission: true,
          executionAdmission: prefix < 151,
          harnessSettings: true,
        });
        const applicationId = randomUUID();
        const application = {
          id: applicationId,
          revisionId: revision,
          policyVersion: 1,
          snapshot: {
            driverId: "migration-fixture",
            implementation: "test",
            version: 1,
            defaults: {},
            additions: [],
          },
          state: "pending",
          requestedBy: "migration-fixture",
          requestedAt: new Date().toISOString(),
        };
        const workKey = `agent:${agent}:reconcile:sandbox_policy:${applicationId}`;
        // Persist the same policy/queue ownership shape used by normal application admission.
        await db.app.query("BEGIN");
        try {
          await db.app.query(
            "UPDATE occ.sandbox_policies SET document=document || jsonb_build_object('application',$1::jsonb) WHERE agent_id=$2",
            [application, agent],
          );
          await new PostgresWorkQueue(db.app).enqueue({
            idempotencyKey: workKey,
            namespaceId: namespace,
            agentId: agent,
            agentTarget: "sandbox_policy",
            actorId: application.requestedBy,
          });
          await db.app.query("COMMIT");
        } catch (error) {
          await db.app.query("ROLLBACK");
          throw error;
        }
        const custody = async () => ({
          policy: (
            await db.app.query("SELECT * FROM occ.sandbox_policies WHERE agent_id=$1", [agent])
          ).rows,
          work: (
            await db.app.query("SELECT * FROM occ.controller_work WHERE idempotency_key=$1", [
              workKey,
            ])
          ).rows,
          audit: (
            await db.app.query("SELECT * FROM occ.audit_events WHERE namespace_id=$1 ORDER BY id", [
              namespace,
            ])
          ).rows,
        });
        const binding = async () =>
          (
            await db.migrator
              .query(`SELECT p.oid,pg_get_userbyid(p.proowner) AS owner,p.proacl::text AS acl,
        t.oid AS trigger_oid,t.tgfoid,pg_get_triggerdef(t.oid) AS trigger_definition
        FROM pg_proc p JOIN pg_trigger t ON t.tgfoid=p.oid
        WHERE p.oid='occ.guard_sandbox_policy_update()'::regprocedure AND NOT t.tgisinternal`)
          ).rows;
        const before = await custody();
        const beforeBinding = await binding();
        const receipts = await historyReceipts(db.migrator);
        assert.equal(receipts.length, prefix);
        assert.equal(before.policy[0].document.application.state, "pending");
        assert.equal(before.work[0].state, "queued");
        // Keep the production CLI process contract on the 0076/0077 boundaries and newest
        // predecessor; interior prefixes run the same migrateWithHistory calls in-process.
        const runMigration =
          prefix === 76 || prefix === 77 || prefix === latestPrefix
            ? runHistoryCommand
            : runHistoryMigration;
        assert.deepEqual(await runMigration(db, "production", "--check"), {
          ok: true,
          history,
        });
        assert.deepEqual(await runMigration(db, "production", "--require-current"), {
          ok: false,
          code: "MIGRATION_HISTORY_PENDING",
        });
        assert.deepEqual(await custody(), before);
        assert.deepEqual(await runMigration(db, "production"), {
          ok: true,
          history,
        });
        await assertCompletedHistory(db, receipts);
        // Public 0077 adds the audit-attempt column without changing queued work.
        const upgradedCustody = {
          ...before,
          work:
            prefix === 76
              ? before.work.map((row) => ({ ...row, audit_attempt_id: null }))
              : before.work,
        };
        assert.deepEqual(
          (await historyReceipts(db.migrator))
            .slice(prefix)
            .map(({ hash, created_at }) => [hash, Number(created_at)]),
          manifest.entries.slice(prefix).map(({ sha256, when }) => [sha256, when]),
        );
        assert.equal(manifest.entries[77].tag, "0078_preserve_pending_sandbox_policy_application");
        assert.deepEqual(await custody(), upgradedCustody);
        assert.deepEqual(await binding(), beforeBinding);
        await assert.rejects(
          db.app.query(
            "UPDATE occ.sandbox_policies SET document=document-'application' WHERE agent_id=$1",
            [agent],
          ),
          { code: "23514" },
        );
        assert.deepEqual(await custody(), upgradedCustody);
        assert.deepEqual(await runMigration(db, "production", "--require-current"), {
          ok: true,
          history: "completed",
        });

        // An unrelated receipt in the same slot is not an upgradeable canonical prefix.
        await unknown.migrator.query(
          "INSERT INTO drizzle.__drizzle_migrations(hash,created_at) VALUES(repeat('0',64),$1)",
          [manifest.entries[prefix].when],
        );
        const unknownBefore = await historySnapshot(unknown);
        for (const flag of ["--check", undefined]) {
          assert.deepEqual(
            await runMigration(
              unknown,
              "production",
              flag,
              /applied receipts differ from canonical history/,
            ),
            {
              ok: false,
              code: "MIGRATION_HISTORY_UNSUPPORTED",
            },
          );
          assert.deepEqual(await historySnapshot(unknown), unknownBefore);
        }
      });
      subtests.push(subtest);
    }
    await Promise.all(subtests);
  },
);

test(
  "Gateway import upgrades preserve editable Agents and admitted jobs but invalidate unspent previews",
  requiresHistoryPostgres,
  async (context) => {
    const fixture = await migrationHistoryFixture();
    for (const lineage of ["canonical", "provider"]) {
      for (const [prefix, history] of [
        [163, "preGatewayImportPreviews"],
        [164, "preGatewayImportDestinationBinding"],
      ]) {
        await context.test(`${lineage} from ${prefix} receipts`, async (child) => {
          const db = await historyDatabase(child, fixture, "gateway_preview", { prefix, lineage });
          const before = await historyReceipts(db.migrator);
          assert.equal(before.length, prefix);

          // Keep the signed-in session and its Configuration Driver store across migration.
          // The inner context stops the controller before the outer context drops the database.
          await child.test("Signed-in Agent and Configuration", async (http) => {
            const api = await startController(http, { databaseUrl: db.applicationUrl });
            const namespace = `ns_${randomUUID()}`;
            await db.app.query(
              "INSERT INTO occ.namespaces(id,name,status,created_at) VALUES($1,'Existing tenant','ready',now())",
              [namespace],
            );
            const { agent, configuration } = await createConfiguredAgent(
              api,
              namespace,
              "Existing Agent",
            );
            // The preview table did not exist at count 163.
            const legacy =
              prefix === 164 ? await seedLegacyGatewayImport(db.app, namespace) : undefined;
            assert.deepEqual(await runHistoryMigration(db, "production", "--require-current"), {
              ok: false,
              code: "MIGRATION_HISTORY_PENDING",
            });
            assert.deepEqual(await runHistoryCommand(db, "production"), { ok: true, history });
            await assertCompletedHistory(db, before);
            assert.deepEqual(await runHistoryCommand(db, "production", "--require-current"), {
              ok: true,
              history: "completed",
            });

            const base = `/namespaces/${namespace}`;
            /** @param {typeof api} controller */
            const assertUnavailable = async (controller) => {
              // Neither an existing Agent nor an old unspent preview authorizes a new import.
              const refused = await request(controller, "POST", `${base}/agents/provision`, {
                kind: "gatewayImport",
                requestId: `req_${randomUUID()}`,
                previewId: legacy?.previewId ?? agent.id,
                inventoryDigest: legacy?.inventoryDigest ?? "a".repeat(64),
                optionIds: [],
                development: true,
              });
              assert.equal(refused.status, 409, JSON.stringify(refused));
              assert.equal(refused.error?.code, "RESOURCE_CONFLICT");
              assert.match(
                refused.error?.message ?? "",
                /confirmed Gateway import preview is unavailable/,
              );
              if (legacy) {
                const read = await request(
                  controller,
                  "GET",
                  `${base}/agents/import-preview/${encodeURIComponent(legacy.previewId)}`,
                );
                assert.equal(read.status, 409, JSON.stringify(read));
                assert.equal(read.error?.code, "RESOURCE_CONFLICT");
                assert.match(read.error?.message ?? "", /No current Gateway import preview/);
              }
            };
            await assertUnavailable(api);
            if (legacy) {
              await legacy.verify(db);
              if (lineage === "canonical") {
                // A full restore must retain both rows without making the live preview usable.
                const archive = await dumpHistoryArchive(fixture, db);
                const restored = await restoreHistoryArchive(http, fixture, archive);
                assert.deepEqual(
                  await runHistoryCommand(restored, "production", "--require-current"),
                  { ok: true, history: "completed" },
                );
                await http.test("restored legacy preview", async (restoredHttp) => {
                  const restoredApi = await startController(restoredHttp, {
                    databaseUrl: restored.applicationUrl,
                  });
                  await assertUnavailable(restoredApi);
                  await legacy.verify(restored);
                });
              }
            } else {
              assert.deepEqual(
                (
                  await db.app.query(
                    "SELECT work_id FROM occ.agent_provisioning_work WHERE namespace_id=$1",
                    [namespace],
                  )
                ).rows,
                [],
              );
            }

            const existing = await request(api, "GET", `${base}/agents/${agent.id}`);
            assert.equal(existing.status, 200);
            assert.deepEqual(existing.data, agent);
            const configPath = `${base}/configurations/${configuration.id}`;
            const saved = await request(api, "GET", configPath);
            assert.equal(saved.status, 200);
            assert.deepEqual(saved.data, configuration);
            const values = { ...configuration.values, tools: ["lookup", "search"] };
            const updated = await updateConfiguration(api, namespace, configuration.id, values);
            assert.deepEqual(updated, {
              ...configuration,
              generation: configuration.generation + 1,
              values,
            });
            const reloaded = await request(api, "GET", configPath);
            assert.equal(reloaded.status, 200);
            assert.deepEqual(reloaded.data, updated);
          });
        });
      }
    }
  },
);

test(
  "An authenticated user can browse revisions retained across the Harness settings migration",
  requiresHistoryPostgres,
  async (context) => {
    const fixture = await migrationHistoryFixture();
    const db = await historyDatabase(context, fixture, "harness_history", { prefix: 71 });
    const { namespace, agent, revision, current, settings } = await prepareRetainedHarnessRevisions(
      db,
      { seedCanonicalAgent, runHistoryMigration },
    );

    // The controller must stop before its parent context drops the database.
    await context.test("Signed-in revision reads", async (httpContext) => {
      const controller = await startController(httpContext, { databaseUrl: db.applicationUrl });
      const path = `/namespaces/${namespace}/agents/${agent}/revisions`;
      const list = await request(controller, "GET", path);
      const oldDetail = await request(controller, "GET", `${path}/${revision}`);
      const newDetail = await request(controller, "GET", `${path}/${current}`);
      assertRetainedRevisionResponses({ revision, current, settings }, list, oldDetail, newDetail);
    });
  },
);

registerPostgresMigrationTransactionCommandCases({
  requiresHistoryPostgres,
  migrationHistoryFixture,
  historyDatabase,
  historyAdmin,
  runHistoryCommand,
  historySnapshot,
  assertCompletedHistory,
});

/** @param {Awaited<ReturnType<typeof historyDatabase>>} db */
async function seedCredentialMigration(db) {
  const namespaceId = `ns_${randomUUID()}`;
  const { agent, revision } = await seedCanonicalAgent(db, namespaceId, {
    executionAdmission: true,
    harnessSettings: true,
  });
  const secretId = `sec_${randomUUID()}`;
  const modelId = `sec_${randomUUID()}`;
  await db.app.query(
    `INSERT INTO occ.secrets
      (id,namespace_id,name,driver_id,backend_namespace_name,backend_name,backend_key,backend_uid,created_at)
     VALUES ($1,$2,'Fixture token','secrets','fixture','fixture-token','value',$3,now()),
            ($4,$2,'Model key','secrets','fixture','model-key','value',$5,now())`,
    [secretId, namespaceId, randomUUID(), modelId, randomUUID()],
  );
  const model = "codex/gpt-5";
  const values = {
    agents: { defaults: { model, models: { [model]: { agentRuntime: { id: "codex" } } } } },
  };
  const harnessAuth = { method: "api_key", source: { kind: "secret", namespaceId, id: modelId } };
  return { namespaceId, agent, revision, secretId, values, harnessAuth };
}

/**
 * @param {Awaited<ReturnType<typeof historyDatabase>>} db
 * @param {string} namespaceId
 * @param {object} configuration
 * @param {object} harnessAuth
 * @param {object} [networkProxy]
 */
async function queueCredentialMigration(db, namespaceId, configuration, harnessAuth, networkProxy) {
  const workId = `agent-provisioning:${randomUUID().replaceAll("-", "")}`;
  await new PostgresWorkQueue(db.app).enqueue({
    kind: "provisioning",
    idempotencyKey: workId,
    namespaceId,
    actorId: "migration-fixture",
  });
  await db.app.query(
    `INSERT INTO occ.agent_provisioning_work
      (work_id,namespace_id,actor_id,request_id,request_fingerprint,
       status,completed_phase,plan,progress,created_at,updated_at)
     VALUES ($1,$2,'migration-fixture',$3,$4,'queued','admitted',$5,'{}',now(),now())`,
    [
      workId,
      namespaceId,
      `req_${randomUUID()}`,
      "0".repeat(64),
      {
        name: "Queued Agent",
        configuration,
        harnessAuth,
        executionMode: "dedicated",
        gatewayManagedMode: true,
        ...(networkProxy && { networkProxy }),
        drivers: { compute: "kubernetes", configuration: "configuration", iam: "native-iam" },
      },
    ],
  );
}

/** @param {Awaited<ReturnType<typeof historyDatabase>>} db */
async function assertLegacyConfigurationRefusal(db) {
  const before = await historyReceipts(db.migrator);
  assert.deepEqual(
    await runHistoryCommand(
      db,
      "production",
      "--check",
      /Configuration drafts.*pending provisioning.*retained revision/,
    ),
    { ok: false, code: "MIGRATION_LEGACY_CONFIGURATION_BINDINGS" },
  );
  // SQL must refuse independently if a writer adds a binding after preflight.
  assert.deepEqual(
    await runHistoryMigration(db, "production", undefined, undefined, (error) => {
      assert.match((error?.cause ?? error)?.message ?? "", /Retire Configuration Secret bindings/);
    }),
    { ok: false, code: "MIGRATION_FAILED" },
  );
  assert.deepEqual(await historyReceipts(db.migrator), before);
}

test(
  "Configuration migration rejects legacy revision and provisioning bindings and preserves Source bindings",
  requiresHistoryPostgres,
  async (context) => {
    const fixture = await migrationHistoryFixture();
    for (const owner of ["queued", "revision", "source"]) {
      const db = await historyDatabase(context, fixture, `configuration_${owner}`, { prefix: 120 });
      const { namespaceId, revision, secretId, values, harnessAuth } =
        await seedCredentialMigration(db);
      const draft = { ...values, cron: { webhookToken: "${WEBHOOK_TOKEN}" } };
      const old = { WEBHOOK_TOKEN: { source: { kind: "secret", namespaceId, id: secretId } } };
      if (owner === "queued") {
        // Provisioning can hold a binding before the Configuration exists.
        await queueCredentialMigration(
          db,
          namespaceId,
          { kind: "agent", values: draft, secretBindings: old },
          harnessAuth,
        );
        await assertLegacyConfigurationRefusal(db);

        // A Worker can start its first write before any Configuration exists.
        const { PostgresPlatformState } =
          await import("../../packages/occ/src/state/postgres-state.ts");
        const claim = await new PostgresWorkQueue(db.app).claim();
        assert.ok(claim);
        await withPool(
          db.applicationUrl,
          async (pool) => {
            const running = await new PostgresPlatformState(pool).transact((state) =>
              state.provisioning.beginEffect(claim, {
                kind: "configuration",
                targetId: `cfg_${randomUUID()}`,
              }),
            );
            assert.equal(running.status, "running");
            await assertLegacyConfigurationRefusal(db);
          },
          { max: 1 },
        );
        continue;
      }
      const setBindings = (bindings) =>
        db.app.query(
          "UPDATE occ.configurations SET secret_bindings=$1,generation=generation+1 WHERE namespace_id=$2",
          [bindings, namespaceId],
        );
      const admit = (binding, number = 2) =>
        db.app.query(
          `INSERT INTO occ.agent_revisions(id,namespace_id,agent_id,revision_number,admitted_spec,admitted_at)
           SELECT $1,namespace_id,agent_id,$2,admitted_spec || $3::jsonb,now()
           FROM occ.agent_revisions WHERE id=$4`,
          [
            `rev_${randomUUID()}`,
            number,
            {
              configuration_generation: 2,
              draft_spec: draft,
              compute: { id: "kubernetes", implementation: "kubernetes" },
              harness_auth: { ...harnessAuth, secretDriverId: "secrets" },
              ...binding,
            },
            revision,
          ],
        );
      if (owner === "revision") {
        // Editing a draft leaves its admitted revision intact.
        await setBindings(old);
        await admit({ secret_driver_id: "secrets", secret_bindings: old });
        await setBindings(null);
        await assertLegacyConfigurationRefusal(db);
        continue;
      }
      // This revision must also survive the later removal of Harness Secret inputs.
      const installationId = `ins_${randomUUID()}`;
      const sourceId = `cs_${randomUUID()}`;
      const instanceId = randomUUID();
      await db.app.query(
        "INSERT INTO occ.installation(id,name,created_at) VALUES($1,'Binding fixture',now())",
        [installationId],
      );
      await db.app.query(
        "INSERT INTO occ.token_service_instances(installation_id,id,driver_id,store_identity) VALUES($1,$2,'occ','fixture')",
        [installationId, instanceId],
      );
      await db.app.query(
        `INSERT INTO occ.credential_sources
          (id,namespace_id,name,type,config,owner_capability,state,created_at,token_service_instance_id)
         VALUES ($1,$2,'Webhook','static','{}','token_service','ready',now(),$3)`,
        [sourceId, namespaceId, instanceId],
      );
      const current = {
        WEBHOOK_TOKEN: { source: { kind: "credential_source", namespaceId, id: sourceId } },
      };
      const binding = {
        harness: {
          id: "openclaw",
          version: "1.0.0",
          mode: "embedded",
          overrides: {},
          configuration: {},
        },
        harness_auth: { method: "runtime" },
        gateway_token_service_instance_id: instanceId,
        secret_bindings: current,
      };
      await setBindings(current);
      await admit(binding);
      // Both public fixture records are unused. Model the state after their owner
      // has removed them on the preceding release. Keep the real Source identity.
      assert.equal((await db.app.query("DELETE FROM occ.secrets")).rowCount, 2);
      const owners = async () =>
        (
          await db.app.query(
            `SELECT to_jsonb(s) - 'owner_capability' - 'driver_id' - 'egress' AS source, to_jsonb(t) AS owner
           FROM occ.credential_sources s
           JOIN occ.token_service_instances t ON t.id = s.token_service_instance_id
WHERE s.id=$1`,
            [sourceId],
          )
        ).rows;
      const originalOwners = await owners();
      assert.equal(originalOwners.length, 1);
      const before = await canonicalData(db);
      assert.deepEqual(await runHistoryMigration(db, "production"), {
        ok: true,
        history: "preConfigurationCredentialSources",
      });
      assert.deepEqual(await canonicalData(db), upgradedCanonicalData(before));
      assert.deepEqual(await owners(), originalOwners);
      assert.equal(
        (await db.app.query("SELECT to_regclass('occ.secrets') AS old")).rows[0].old,
        null,
      );
      await assert.rejects(setBindings(old), {
        code: "23514",
        constraint: "configurations_secret_bindings_valid",
      });
      await assert.rejects(admit({ ...binding, secret_driver_id: "secrets" }, 3), {
        code: "23514",
        constraint: "agent_revisions_admitted_snapshot",
      });
    }
  },
);

test(
  "Harness migration refuses retained or queued Secret inputs and keeps editable Preset settings",
  requiresHistoryPostgres,
  async (context) => {
    const fixture = await migrationHistoryFixture();
    for (const owner of ["draft", "queued", "revision", "preset"]) {
      const db = await historyDatabase(context, fixture, `harness_${owner}`, { prefix: 127 });
      if (owner === "preset") {
        const namespaceId = `ns_${randomUUID()}`;
        await db.app.query(
          "INSERT INTO occ.namespaces(id,name,status,created_at) VALUES($1,'Saved Preset owner','ready',now())",
          [namespaceId],
        );
        // Namespace copies of the shipped template contain a prompt, never the user's key.
        const archived = JSON.parse(
          await readFile("deploy/presets/archive/standard-codex/434f1a4764266f51.json", "utf8"),
        ).template;
        await db.app.query(
          "INSERT INTO occ.presets(id,namespace_id,name,template,created_at) VALUES($1,$2,'Saved preset',$3,now())",
          [`pre_${randomUUID()}`, namespaceId, archived],
        );
        assert.deepEqual(await runHistoryMigration(db, "production"), {
          ok: true,
          history: "preHarnessCredentialSources",
        });
        const { modelSecret, ...variables } = archived.variables;
        assert.equal(modelSecret.type, "password");
        assert.deepEqual(
          (await db.app.query("SELECT template FROM occ.presets")).rows[0].template,
          {
            ...archived,
            variables,
            agent: { ...archived.agent, harnessAuth: { method: "api_key" } },
          },
        );
        continue;
      }
      const { namespaceId, revision, values, harnessAuth } = await seedCredentialMigration(db);
      if (owner === "draft") {
        await db.app.query("UPDATE occ.agents SET harness_auth=$1 WHERE namespace_id=$2", [
          harnessAuth,
          namespaceId,
        ]);
      } else if (owner === "queued") {
        await queueCredentialMigration(db, namespaceId, { kind: "agent", values }, harnessAuth);
      } else {
        await db.app.query(
          `INSERT INTO occ.agent_revisions(id,namespace_id,agent_id,revision_number,admitted_spec,admitted_at)
           SELECT $1,namespace_id,agent_id,2,admitted_spec || $2::jsonb,now()
           FROM occ.agent_revisions WHERE id=$3`,
          [
            `rev_${randomUUID()}`,
            {
              draft_spec: values,
              compute: { id: "kubernetes", implementation: "kubernetes" },
              harness_auth: { ...harnessAuth, secretDriverId: "secrets" },
            },
            revision,
          ],
        );
      }
      const refusesUpgrade = async () => {
        const before = await historyReceipts(db.migrator);
        assert.deepEqual(
          await runHistoryCommand(db, "production", "--check", /Retry failed provisioning/),
          { ok: false, code: "MIGRATION_LEGACY_HARNESS_BINDINGS" },
        );
        assert.deepEqual(
          await runHistoryMigration(db, "production", undefined, undefined, (error) => {
            assert.match(
              (error?.cause ?? error)?.message ?? "",
              /Retire Harness Secret references/,
            );
          }),
          { ok: false, code: "MIGRATION_FAILED" },
        );
        assert.deepEqual(await historyReceipts(db.migrator), before);
      };
      await refusesUpgrade();
      if (owner === "queued") {
        // Failure before the first Agent write leaves only the plan. The installed
        // release must still be able to retry that exact request after refusal.
        const { PostgresPlatformState } =
          await import("../../packages/occ/src/state/postgres-state.ts");
        const queue = new PostgresWorkQueue(db.app);
        const pool = new pg.Pool({ connectionString: db.applicationUrl, max: 1 });
        try {
          const state = new PostgresPlatformState(pool);
          const fail = async () => {
            // Simulate the installed pre-0130/pre-0132 release permanently failing this
            // queued provisioning job before 0132 creates occ.controller_work_progress.
            const claim = await queue.claim();
            assert.ok(claim);
            const updated = await db.app.query(
              `WITH updated_provisioning AS (
                 UPDATE occ.agent_provisioning_work
                 SET completed_phase = 'admitted',
                     status = 'failed',
                     progress = jsonb_build_object(
                       'error',
                       jsonb_build_object('code', 'PROVISIONING_REJECTED', 'message', 'Cannot provision')
                     ),
                     updated_at = clock_timestamp()
                 WHERE work_id = $1
                 RETURNING work_id, actor_id, status
               ), updated_work AS (
                 UPDATE occ.controller_work
                 SET state = 'failed_permanent',
                     claim_token = NULL,
                     lease_expires_at = NULL,
                     completed_at = clock_timestamp(),
                     reason_code = 'PROVISIONING_REJECTED',
                     updated_at = clock_timestamp()
                 WHERE idempotency_key = $1 AND claim_token = $2
                 RETURNING idempotency_key
               )
               SELECT work_id AS "workId", actor_id AS "actorId", status FROM updated_provisioning`,
              [claim.idempotencyKey, claim.claimToken],
            );
            assert.equal(updated.rows.length, 1);
            return updated.rows[0];
          };
          const failed = await fail();
          assert.equal(failed.status, "failed");
          await refusesUpgrade();
          const retried = await state.transact((unit) =>
            unit.provisioning.retryByWorkId(namespaceId, failed.workId, failed.actorId),
          );
          assert.equal(retried.status, "queued");
          assert.deepEqual(retried.plan.harnessAuth, harnessAuth);

          // Once the operator deletes the key after failure, even the installed
          // release cannot retry. Preserve the record without blocking upgrade.
          await fail();
          await db.app.query("DELETE FROM occ.secrets WHERE namespace_id=$1", [namespaceId]);
          assert.deepEqual(await runHistoryMigration(db, "production"), {
            ok: true,
            history: "preHarnessCredentialSources",
          });
          const retained = await state.read((unit) =>
            unit.provisioning.findWithWork(failed.workId),
          );
          assert.ok(retained);
          assert.equal(retained.record.status, "failed");
          const { parseProvisioningPlan } =
            await import("../../packages/occ/src/agent-provisioning.ts");
          assert.throws(
            () => parseProvisioningPlan(retained.record),
            /Submit a new Agent provisioning request with a Credential Source/,
          );
        } finally {
          await pool.end();
        }
      }
    }
  },
);

test(
  "Upstream proxy Source migration refuses a legacy authenticated selection without changing it",
  requiresHistoryPostgres,
  async (context) => {
    const fixture = await migrationHistoryFixture();
    const proxyUrl = "https://proxy.example:8443";

    // Isolate each blocker. A saved draft would otherwise mask missing checks for
    // a previous revision or a provisioning request that has no Agent yet.
    for (const owner of ["draft", "revision", "queued"]) {
      const db = await historyDatabase(context, fixture, `proxy_${owner}`, { prefix: 117 });
      const { namespaceId, agent, revision, secretId, values, harnessAuth } =
        await seedCredentialMigration(db);
      if (owner === "draft") {
        await db.app.query(
          "UPDATE occ.agents SET network_proxy_url=$2, network_proxy_secret_id=$3 WHERE id=$1",
          [agent, proxyUrl, secretId],
        );
      } else if (owner === "revision") {
        // Clearing the draft after deployment leaves the admitted proxy on the immutable revision.
        await db.app.query(
          `INSERT INTO occ.agent_revisions
            (id,namespace_id,agent_id,revision_number,admitted_spec,admitted_at,
             network_proxy_url,network_proxy_secret_id,network_proxy_admission)
           SELECT $1,namespace_id,agent_id,2,admitted_spec || $2::jsonb,now(),$3,$4,$5
           FROM occ.agent_revisions WHERE id=$6`,
          [
            `rev_${randomUUID()}`,
            {
              draft_spec: values,
              compute: { id: "kubernetes", implementation: "kubernetes" },
              harness_auth: { ...harnessAuth, secretDriverId: "secrets" },
              secret_driver_id: "secrets",
            },
            proxyUrl,
            secretId,
            JSON.stringify({
              version: 1,
              url: proxyUrl,
              hostname: "proxy.example",
              port: 8443,
              addresses: ["192.168.10.20"],
              gatewayUid: randomUUID(),
              trust: null,
            }),
            revision,
          ],
        );
      } else {
        await queueCredentialMigration(db, namespaceId, { kind: "agent", values }, harnessAuth, {
          url: proxyUrl,
          credentialSecretId: secretId,
        });
      }

      const snapshot = async () => ({
        data: await canonicalData(db),
        plans: (await db.app.query("SELECT * FROM occ.agent_provisioning_work")).rows,
        receipts: await historyReceipts(db.migrator),
      });
      const before = await snapshot();
      // The upgrade's read-only check must catch each blocker before any Agent Stops.
      assert.deepEqual(
        await runHistoryCommand(
          db,
          "production",
          "--check",
          /Delete an Agent only if a retained revision/,
        ),
        { ok: false, code: "MIGRATION_LEGACY_PROXY_REFERENCES" },
        owner,
      );
      assert.deepEqual(await snapshot(), before);
      assert.deepEqual(
        await runHistoryMigration(db, "production", undefined, undefined, (error) => {
          const cause = error?.cause ?? error;
          assert.match(
            cause?.message ?? "",
            /Legacy authenticated Network proxy selections require retirement/,
          );
        }),
        { ok: false, code: "MIGRATION_FAILED" },
        owner,
      );
      assert.deepEqual(await snapshot(), before);

      if (owner === "draft") {
        // A deliberately saved unauthenticated selection still carries its configured upstream URL.
        await db.app.query("UPDATE occ.agents SET network_proxy_secret_id=NULL WHERE id=$1", [
          agent,
        ]);
        // The old selection no longer references either public fixture record.
        await db.app.query("DELETE FROM occ.secrets");
        assert.deepEqual(await runHistoryMigration(db, "production"), {
          ok: true,
          history: "preUpstreamProxyCredentialSources",
        });
        assert.deepEqual(
          (
            await db.app.query(
              "SELECT network_proxy_url, network_proxy_credential_source_id FROM occ.agents WHERE id=$1",
              [agent],
            )
          ).rows,
          [{ network_proxy_url: proxyUrl, network_proxy_credential_source_id: null }],
        );
      }
    }
  },
);

test(
  "Canonical repository policy migration preserves stock TokenService metadata and revision egress",
  requiresHistoryPostgres,
  async (context) => {
    const fixture = await migrationHistoryFixture();
    const db = await historyDatabase(context, fixture, "egress_repository_policy", { prefix: 86 });
    const namespace = `ns_${randomUUID()}`;
    const { agent, revision } = await seedCanonicalAgent(db, namespace, {
      computeAdmission: true,
      executionAdmission: true,
      harnessSettings: true,
    });
    // Model a static source owned by the registered Token Service instance.
    const installation = `ins_${randomUUID()}`;
    const instance = randomUUID();
    await db.app.query(
      "INSERT INTO occ.installation(id,name,created_at) VALUES($1,'Migration fixture',now())",
      [installation],
    );
    await db.app.query(
      `INSERT INTO occ.token_service_instances(installation_id,id,driver_id,store_identity)
       VALUES($1,$2,'occ-token-service','registration-fixture')`,
      [installation, instance],
    );
    await db.app.query(
      `INSERT INTO occ.credential_sources(
        id,namespace_id,name,type,config,owner_capability,state,created_at,
        token_service_instance_id
      ) VALUES($1,$2,'Registered source','static','{}','token_service','ready',now(),$3)`,
      [`cs_${randomUUID()}`, namespace, instance],
    );
    const successor = `rev_${randomUUID()}`;
    await db.app.query(
      `INSERT INTO occ.agent_revisions (
        id,namespace_id,agent_id,revision_number,admitted_spec,backend_id,admitted_at
      )
      SELECT $1,namespace_id,agent_id,2,admitted_spec,backend_id,now()
      FROM occ.agent_revisions WHERE id=$2`,
      [successor, revision],
    );
    // Stock 0084 allows the retired predecessor and current revision to retain
    // receipts for the same Sandbox. The repository policy migration must preserve both.
    for (const revisionId of [revision, successor]) {
      await db.app.query(
        `INSERT INTO occ.egress_installations
          (sender_id,sandbox_id,namespace_id,revision_id,agent_id,installation)
        VALUES ('migration-sender','migration-sandbox',$1,$2,$3,$4)`,
        [
          namespace,
          revisionId,
          agent,
          {
            sender: { id: "migration-sender" },
            sandboxId: "migration-sandbox",
            plan: { execution: { namespaceId: namespace, revisionId, agentId: agent } },
          },
        ],
      );
      if (revisionId === revision) {
        assert.equal(
          (
            await db.app.query(
              "UPDATE occ.egress_installations SET retired=true WHERE revision_id=$1",
              [revision],
            )
          ).rowCount,
          1,
        );
      }
    }
    const readEgress = async (database = db) =>
      (await database.app.query("SELECT * FROM occ.egress_installations ORDER BY retired")).rows;
    const readPolicy = async (database = db) =>
      (
        await database.app.query("SELECT document FROM occ.sandbox_policies WHERE agent_id=$1", [
          agent,
        ])
      ).rows[0].document;
    const readStatic = async (database = db) => ({
      instances: (await database.app.query("SELECT * FROM occ.token_service_instances")).rows,
      sources: (
        await database.app.query(
          `SELECT id, namespace_id, name, type, config, state, created_at,
                  token_service_instance_id,
                  to_jsonb(source)->'backend_ref' AS backend_ref
             FROM occ.credential_sources AS source`,
        )
      ).rows,
    });
    const egress = await readEgress();
    const policy = await readPolicy();
    const staticMetadata = await readStatic();
    assert.equal(staticMetadata.instances.length, 1);
    assert.equal(staticMetadata.sources.length, 1);
    assert.equal(staticMetadata.sources[0].token_service_instance_id, instance);
    assert.equal(staticMetadata.sources[0].backend_ref, null);
    const before = await historySnapshot(db);
    const stockArchive = await dumpHistoryArchive(fixture, db);
    assert.deepEqual(
      egress.map(({ revision_id, retired }) => [revision_id, retired]),
      [
        [successor, false],
        [revision, true],
      ],
    );
    assert.equal(before.receipts.length, 86);
    assert.deepEqual(await runHistoryCommand(db, "production", "--check"), {
      ok: true,
      history: "preRepositoryNetworkPolicy",
    });
    assert.deepEqual(await historySnapshot(db), before);
    assert.deepEqual(await runHistoryCommand(db, "production"), {
      ok: true,
      history: "preRepositoryNetworkPolicy",
    });
    await assertCompletedHistory(db, before.receipts);
    assert.deepEqual(await readEgress(), egress);
    assert.deepEqual(await readPolicy(), policy);
    assert.deepEqual(await readStatic(), staticMetadata);

    // The archived 0086 database has the same official receipts and qualified restore catalog.
    const upgraded = await restoreHistoryArchive(context, fixture, stockArchive);
    const restoredReceipts = await historyReceipts(upgraded.migrator);
    assert.deepEqual(restoredReceipts, before.receipts);
    assert.deepEqual(await runHistoryCommand(upgraded, "production", "--check"), {
      ok: true,
      history: "preRepositoryNetworkPolicy",
    });
    assert.deepEqual(await runHistoryCommand(upgraded, "production"), {
      ok: true,
      history: "preRepositoryNetworkPolicy",
    });
    assert.deepEqual(await runHistoryCommand(upgraded, "production", "--check"), {
      ok: true,
      history: "completed",
    });
    assert.deepEqual(await historyReceipts(upgraded.migrator), await historyReceipts(db.migrator));
    assert.deepEqual(await readStatic(upgraded), staticMetadata);
    assert.deepEqual(await readEgress(upgraded), egress);
    assert.deepEqual(await readPolicy(upgraded), policy);

    const after = await historySnapshot(db);
    assert.deepEqual(await runHistoryCommand(db, "production"), { ok: true, history: "completed" });
    assert.deepEqual(await historySnapshot(db), after);
    assert.deepEqual(await readEgress(), egress);
    assert.deepEqual(await readPolicy(), policy);
    assert.deepEqual(await readStatic(), staticMetadata);

    const restored = await restoreHistoryArchive(
      context,
      fixture,
      await dumpHistoryArchive(fixture, db),
    );
    assert.deepEqual(await runHistoryCommand(restored, "production"), {
      ok: true,
      history: "completed",
    });
    assert.deepEqual(await historyReceipts(restored.migrator), after.receipts);
    assert.deepEqual(await readStatic(restored), staticMetadata);
    assert.deepEqual(await readEgress(restored), egress);
    assert.deepEqual(await readPolicy(restored), policy);
  },
);

test(
  "Migration 0153 preserves saved credential binding authority",
  requiresHistoryPostgres,
  async (context) => {
    const fixture = await migrationHistoryFixture();
    const db = await historyDatabase(context, fixture, "binding_upgrade", { prefix: 150 });
    const namespaceId = await seedCanonicalData(db, {
      harnessSettings: true,
      executionAdmission: true,
    });
    const original = (
      await db.app.query(
        "SELECT id, agent_id, admitted_spec FROM occ.agent_revisions WHERE namespace_id=$1",
        [namespaceId],
      )
    ).rows[0];
    const sourceId = `cs_${randomUUID()}`;
    const githubSourceId = `cs_${randomUUID()}`;
    const githubTemplateId = `ctp_${randomUUID()}`;
    const instanceId = randomUUID();
    await db.app.query(
      `INSERT INTO occ.token_service_instances(installation_id,id,driver_id,store_identity)
     SELECT id,$1,'fixture-token-service','fixture-store' FROM occ.installation`,
      [instanceId],
    );
    const githubHost = "api.github.com";
    const githubPath = "/repos/example/project";
    await db.app.query(
      `WITH template AS (
         INSERT INTO occ.connection_templates
           (id,namespace_id,display_name,current_version,created_at,static_key)
         VALUES ($1,$2,'GitHub REST API',1,now(),true) RETURNING id
       )
       INSERT INTO occ.static_key_template_versions (template_id,version,destinations,created_at)
       SELECT id,1,$3::jsonb,now() FROM template`,
      [
        githubTemplateId,
        namespaceId,
        JSON.stringify([{ host: githubHost, port: 443, method: "GET", path: githubPath }]),
      ],
    );
    await db.app.query(
      `INSERT INTO occ.credential_sources
       (id,namespace_id,name,type,config,owner_capability,token_service_instance_id,state,created_at,connection_template_id)
     VALUES ($1,$2,'Model key','static','{"provider_preset":"openai"}','token_service',$3,'ready',now(),NULL),
            ($4,$2,'GitHub key','static','{}','token_service',$3,'ready',now(),$5)`,
      [sourceId, namespaceId, instanceId, githubSourceId, githubTemplateId],
    );
    const source = { sourceId, sourceType: "static", tokenServiceInstanceId: instanceId };
    const githubSource = {
      sourceId: githubSourceId,
      sourceType: "static",
      tokenServiceInstanceId: instanceId,
      connectionTemplate: { id: githubTemplateId, version: 1 },
    };
    const request = {
      binary: "/usr/bin/model-client",
      host: "api.openai.com",
      ports: [{ from: 443, to: 443 }],
      requestPolicy: { type: "http", method: "POST", path: "/v1/responses" },
    };
    const binding = {
      bindingRef: "model",
      sourceRef: { kind: "credential_source", namespaceId, id: sourceId },
      consumer: { kind: "model", providerId: "openai" },
      projection: { environment: "OPENAI_API_KEY" },
    };
    const allowedRequests = [{ ...request, presentation: { header: "authorization" } }];
    const githubRequest = {
      binary: "/usr/bin/curl",
      host: githubHost,
      ports: [{ from: 443, to: 443 }],
      requestPolicy: { type: "http", method: "GET", path: githubPath },
    };
    const githubBinding = {
      bindingRef: `credential_source:${githubSourceId}`,
      sourceRef: { kind: "credential_source", namespaceId, id: githubSourceId },
      projection: { environment: "GITHUB_PAT" },
    };
    const githubPolicy = {
      allowedRequests: [{ ...githubRequest, presentation: { header: "authorization" } }],
    };
    const deployment = {
      driver: { id: "sandbox", implementation: "openshell", configurationId: "a".repeat(64) },
      proxyDriverId: "staged-proxy",
      networkAccessPolicy: { allowed: [request, githubRequest] },
    };
    const spec = {
      ...original.admitted_spec,
      sandbox_driver_id: "sandbox",
      execution_admission: { version: 8, mode: "standalone" },
      credential_sources: [source, githubSource],
      harness_auth: { method: "credential_source", ...source },
      credential_deployment: {
        ...deployment,
        bindings: [
          binding,
          { ...githubBinding, consumer: { kind: "credential_source", sourceId: githubSourceId } },
        ],
        // The policy order differs from the bindings. Each credential must keep its own authority.
        injectionPolicies: [
          { bindingRef: githubBinding.bindingRef, ...githubPolicy },
          { bindingRef: binding.bindingRef, allowedRequests },
        ],
      },
    };
    const revisionId = `rev_${randomUUID()}`;
    const startupRevisionId = `rev_${randomUUID()}`;
    const startupAuth = {
      method: "credential_source",
      sourceId,
      startup: { delivery: "direct", loginMode: "api_key" },
    };
    const startupSpec = {
      ...original.admitted_spec,
      credential_sources: [source],
      harness_auth: { ...startupAuth, ...source },
    };
    const insert = (id, number, saved) =>
      db.app.query(
        `INSERT INTO occ.agent_revisions (id, namespace_id, agent_id, revision_number, backend_id, admitted_spec, admitted_at)
         SELECT $1, namespace_id, agent_id, $2, backend_id, $3::jsonb, now() FROM occ.agent_revisions WHERE id=$4`,
        [id, number, JSON.stringify(saved), original.id],
      );
    // The predecessor admits both staged delivery and direct startup with a saved Source.
    await insert(revisionId, 2, spec);
    await insert(startupRevisionId, 3, startupSpec);
    const read = async (id = revisionId) =>
      (await db.app.query("SELECT admitted_spec FROM occ.agent_revisions WHERE id=$1", [id]))
        .rows[0].admitted_spec;
    const receipts = await historyReceipts(db.migrator);
    // The predecessor could also admit startup without the Source snapshot. Refuse that
    // revision before shutdown and leave all saved authority intact on either path.
    const unverifiedRevision = `rev_${randomUUID()}`;
    const unverifiedSpec = { ...startupSpec };
    delete unverifiedSpec.credential_sources;
    await insert(unverifiedRevision, 4, unverifiedSpec);
    assert.deepEqual(await runHistoryCommand(db, "production", "--check"), {
      ok: false,
      code: "MIGRATION_CREDENTIAL_BINDING_UPGRADE",
    });
    assert.deepEqual(await runHistoryCommand(db, "production"), {
      ok: false,
      code: "MIGRATION_FAILED",
    });
    assert.deepEqual(await historyReceipts(db.migrator), receipts);
    assert.deepEqual(await read(), spec);
    assert.deepEqual(await read(startupRevisionId), startupSpec);
    assert.deepEqual(await read(unverifiedRevision), unverifiedSpec);
    // Remove the negative fixture from this disposable database before testing a valid upgrade.
    await db.migrator.query("DELETE FROM occ.agent_revisions WHERE id=$1", [unverifiedRevision]);
    assert.deepEqual(await runHistoryCommand(db, "production", "--check"), {
      ok: true,
      history: "preCredentialDeploymentBindings",
    });
    assert.deepEqual(await read(), spec);
    assert.deepEqual(await read(startupRevisionId), startupSpec);
    assert.deepEqual(await runHistoryCommand(db, "production"), {
      ok: true,
      history: "preCredentialDeploymentBindings",
    });
    await assertCompletedHistory(db, receipts);
    // Both Sources retain their exact requests and headers. The direct binding keeps its Source
    // identity in sourceRef and drops the duplicate legacy identity from the consumer.
    const upgradedBindings = [
      { ...binding, injectionPolicy: { allowedRequests } },
      { ...githubBinding, consumer: { kind: "credential_source" }, injectionPolicy: githubPolicy },
    ];
    assert.deepEqual(await read(), {
      ...spec,
      harness_auth: { method: "credential_source", sourceId },
      credential_deployment: {
        ...deployment,
        bindings: upgradedBindings,
      },
    });
    const upgradedStartup = { ...startupSpec, harness_auth: startupAuth };
    assert.deepEqual(await read(startupRevisionId), upgradedStartup);
    const { PostgresPlatformState } =
      await import("../../packages/occ/src/state/postgres-state.ts");
    await withPool(db.applicationUrl, async (pool) => {
      const state = new PostgresPlatformState(pool);
      const restored = await state.read((view) =>
        view.revisions.findRevision(namespaceId, original.agent_id, revisionId),
      );
      assert.equal(restored?.id, revisionId);
      assert.deepEqual(restored.credentialDeployment?.bindings, upgradedBindings);
      const restoredStartup = await state.read((view) =>
        view.revisions.findRevision(namespaceId, original.agent_id, startupRevisionId),
      );
      assert.equal(restoredStartup?.id, startupRevisionId);
      assert.deepEqual(restoredStartup.harnessAuth, startupAuth);
      assert.deepEqual(restoredStartup.credentialSources, [source]);
      assert.equal(restoredStartup.credentialDeployment, undefined);
    });
    const upgraded = await read();
    assert.deepEqual(await runHistoryCommand(db, "production"), { ok: true, history: "completed" });
    assert.deepEqual(await read(), upgraded);
    assert.deepEqual(await read(startupRevisionId), upgradedStartup);
  },
);

async function assertDeploymentBinaries(spec, insert) {
  const agent = { binary: "/**" };
  const executable = { binary: "/usr/bin/model-client" };
  const withBinaries = (network, injection) => {
    const candidate = structuredClone(spec);
    const policy = candidate.credential_deployment;
    for (const match of policy.networkAccessPolicy.allowed) {
      delete match.binary;
      Object.assign(match, network);
    }
    const request = policy.bindings[0].injectionPolicy.allowedRequests[0];
    delete request.binary;
    Object.assign(request, injection);
    return candidate;
  };
  const refused = (candidate) =>
    assert.rejects(insert(candidate, 4), {
      code: "23514",
      constraint: "agent_revisions_credential_deployment",
    });
  const admitted = withBinaries(agent, agent);
  for (const invalid of [
    {},
    { binary: null },
    { subject: "agent" },
    { subject: null },
    { subject: "all" },
    { ...agent, subject: "agent" },
  ]) {
    await refused(withBinaries(invalid, invalid));
  }
  await refused(withBinaries(agent, executable));
  await refused(withBinaries(executable, agent));

  const mixed = structuredClone(admitted);
  mixed.credential_deployment.driver.implementation = "strands-box";
  mixed.credential_deployment.networkAccessPolicy.allowed.push({
    ...executable,
    host: "other.example.org",
    ports: [{ from: 443, to: 443 }],
  });
  await refused(mixed);

  // A whole-Agent HTTP limit also covers this specific executable.
  const overlapping = structuredClone(admitted);
  overlapping.credential_deployment.networkAccessPolicy.allowed.push({
    ...executable,
    host: "api.openai.com",
    ports: [{ from: 443, to: 443 }],
  });
  await refused(overlapping);
  const uncovered = structuredClone(admitted);
  uncovered.credential_deployment.bindings[0].injectionPolicy.allowedRequests[0].requestPolicy.method =
    "GET";
  await refused(uncovered);

  // One request cannot select two headers. Disjoint paths may use different headers.
  const rules = admitted.credential_deployment.bindings[0].injectionPolicy.allowedRequests;
  const second = { ...rules[0], presentation: { header: "x-api-key" } };
  rules.push(second);
  await refused(admitted);
  second.requestPolicy = { ...second.requestPolicy, path: "/v1/exports" };
  await insert(admitted, 4);
}

async function assertSandboxPolicyUpgrade(
  context,
  db,
  namespaceId,
  original,
  spec,
  insert,
  upgrade,
) {
  const { PostgresPlatformState } = await import("../../packages/occ/src/state/postgres-state.ts");
  const { RetiredRevisionError } =
    await import("../../packages/occ/src/state/postgres-revisions.ts");
  const legacy = structuredClone(spec);
  const policy = legacy.credential_deployment;
  policy.driver.implementation = "strands-box";
  policy.proxyDriverId = "sandbox";
  const route = {
    subject: "agent",
    host: "api.openai.com",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http", method: "POST", path: "/v1/responses" },
  };
  policy.networkAccessPolicy.allowed = [route];
  policy.bindings[0].injectionPolicy.allowedRequests = [
    { ...route, presentation: { header: "authorization" } },
  ];
  const agentId = original.agent_id;
  const revisionAt = async (number) =>
    (
      await db.app.query(
        "SELECT id FROM occ.agent_revisions WHERE agent_id=$1 AND revision_number=$2",
        [agentId, number],
      )
    ).rows[0].id;
  const receipts = await historyReceipts(db.migrator);
  const queue = new PostgresWorkQueue(db.app);
  const blocked = { ok: false, code: "MIGRATION_SANDBOX_NETWORK_POLICY_PENDING" };
  const check = (reason) =>
    runHistoryCommand(
      db,
      "production",
      "--check",
      new RegExp(`Sandbox policy blocker: ${namespaceId} ${agentId} ${reason}`, "u"),
    );

  // Exercise the predecessor's real queue and selection transitions without a live workload.
  const activateAndStop = async (number) => {
    const revisionId = await revisionAt(number);
    await db.app.query("UPDATE occ.agents SET desired_runtime_state='running' WHERE id=$1", [
      agentId,
    ]);
    await queue.enqueue({
      idempotencyKey: `agent_revision:${revisionId}:reconcile`,
      namespaceId,
      agentId,
      revisionId,
      actorId: "migration-fixture",
    });
    // Original-Worker cleanup is mandatory even before an active pointer exists.
    assert.deepEqual(await check("Settle pending work"), blocked);
    const claim = await queue.claim();
    assert.equal(claim?.revisionId, revisionId);
    assert.deepEqual(
      await runHistoryMigration(db, "production", undefined, undefined, (error) => {
        assert.equal((error.cause ?? error).code, "55000");
      }),
      { ok: false, code: "MIGRATION_FAILED" },
    );
    assert.deepEqual(await historyReceipts(db.migrator), receipts);
    await db.app.query("UPDATE occ.agents SET active_revision_id=$2 WHERE id=$1", [
      agentId,
      revisionId,
    ]);
    await queue.complete(claim, { code: "REVISION_ACTIVATED" });
    assert.deepEqual(await check("Stop Agent"), blocked);
    await db.app.query(
      "UPDATE occ.agents SET active_revision_id=NULL,desired_runtime_state='stopped' WHERE id=$1",
      [agentId],
    );
    return revisionId;
  };

  // Retire bundled OpenShell bindings and policies that lack the new address exclusions.
  const plugins = {
    driver: { id: "fixture", implementation: "fixture" },
    plugins: { docs: { enabled: true }, help: { enabled: true } },
  };
  const request = { binary: "/**", host: "docs.example.org", ports: [{ from: 443, to: 443 }] };
  const legacyPlugin = { ...structuredClone(spec), plugins };
  legacyPlugin.credential_deployment.networkAccessPolicy.allowed.push(request);
  await insert(legacyPlugin, 2);
  const legacyPluginId = await activateAndStop(2);
  await insert(legacy, 3);
  const revisionId = await activateAndStop(3);
  const snapshot = {
    driverId: "sandbox",
    implementation: "openshell",
    version: 1,
    additions: [],
    defaults: {},
  };
  const withRule = (rule, implementation = "openshell") => ({
    ...original.admitted_spec,
    sandbox_driver_id: snapshot.driverId,
    sandbox_policy: { ...snapshot, implementation, defaults: { docs: rule } },
  });
  const rule = { name: "docs", endpoints: [{ host: "docs.example.org", ports: [443] }] };
  const specific = withRule({ ...rule, binaries: [{ path: "/usr/bin/curl" }] });
  await insert(specific, 4);
  await activateAndStop(4);
  // An older application-role writer could omit selectors entirely. Preserve
  // those bytes for history, but never regenerate a wildcard during recovery.
  await insert(withRule(rule), 5);
  const snapshotless = {
    ...original.admitted_spec,
    sandbox_driver_id: snapshot.driverId,
    compute: {
      id: "kubernetes",
      implementation: "occ/kubernetes",
      admission: "http-chat:v1:openshell-managed:v1:openshell-codex-launch:v2:",
    },
  };
  await insert(snapshotless, 6);
  await upgrade();
  const selectorFailure = { code: "23514", constraint: "agent_revisions_network_selectors" };
  const deploymentFailure = { code: "23514", constraint: "agent_revisions_credential_deployment" };
  await assert.rejects(insert(legacy, 7), deploymentFailure);

  // A public Plugin approval belongs to a specific staged revision. A model
  // or another Plugin may also have approved the same network request.
  await assert.rejects(insert(legacyPlugin, 7), deploymentFailure);
  await assert.rejects(
    insert({ ...specific, plugins: { ...plugins, publicNetworkRequests: [] } }, 7),
    selectorFailure,
  );
  await assert.rejects(insert(snapshotless, 7), selectorFailure);
  for (const implementation of ["openshell", "strands-box"]) {
    for (const invalid of [
      {},
      { binaries: null },
      { binaries: [] },
      { binaries: [null] },
      { binaries: [{ path: "/bad/../path" }] },
      { binaries: [{ path: "/**", subject: "agent" }] },
      { binaries: [{ path: "/**" }], subject: "agent" },
      { binaries: [{ path: "/**" }], endpoints: [{ ...rule.endpoints[0], binary: "/**" }] },
    ]) {
      await assert.rejects(
        insert(withRule({ ...rule, ...invalid }, implementation), 7),
        selectorFailure,
      );
    }
  }
  await assert.rejects(
    insert(withRule({ ...rule, binaries: [{ path: "/usr/bin/curl" }] }, "strands-box"), 7),
    selectorFailure,
  );
  // Only the API may expand an omitted selector. A direct SQL writer cannot
  // store missing, malformed or ambiguous selectors in the frozen additions.
  const destination = { id: "docs", host: "docs.example.org", ports: [{ from: 8080, to: 8080 }] };
  for (const selector of [
    {},
    { binary: null },
    { binary: "/usr/../curl" },
    { binary: "/**", subject: "agent" },
  ]) {
    await assert.rejects(
      insert(
        { ...spec, sandbox_policy: { ...snapshot, additions: [{ ...destination, ...selector }] } },
        7,
      ),
      selectorFailure,
    );
  }

  // Earlier Box interceptors and receivers had no policy to replay. A packaged
  // policy-only Sandbox can share the receiver ID but has no provider launch.
  const addStartup = (driverId, delivery, launch) =>
    db.app.query(
      `INSERT INTO occ.agent_revisions
       (id,namespace_id,agent_id,revision_number,admitted_spec,development,admitted_at)
       VALUES ($1,$2,$3,7,$4,$5,now())`,
      [
        `rev_${randomUUID()}`,
        namespaceId,
        agentId,
        {
          ...original.admitted_spec,
          sandbox_driver_id: driverId,
          compute: {
            id: "kubernetes",
            implementation: "occ/kubernetes",
            admission: `http-chat:v1:model-provider:v1:${"a".repeat(64)}:${launch}`,
          },
          credential_sources: spec.credential_sources,
          harness_auth: { ...spec.harness_auth, startup: { delivery, loginMode: "api_key" } },
        },
        delivery === "direct",
      ],
    );
  const providerLaunch = "explicit-proxy-codex-launch:v1:";
  await assert.rejects(
    addStartup(
      "strands-box-sandbox-stock-model-credential-preview-v1",
      "interceptor",
      providerLaunch,
    ),
    selectorFailure,
  );
  await assert.rejects(
    addStartup("strands-box-sandbox", "direct", providerLaunch),
    selectorFailure,
  );
  await addStartup("strands-box-sandbox", "direct", "");
  // A packaged Driver owns the structure of its opaque defaults.
  await insert(withRule({ subject: "internal" }, "sandbox-package@1.0.0"), 8);

  // Exact grants interspersed with wildcard authority can split a single
  // editable range into more than sixteen isolated public-only ports.
  const addition = { ...destination, binary: "/**", ports: [{ from: 8080, to: 8112 }] };
  const restriction = {
    id: addition.id,
    ports: Array.from({ length: 17 }, (_, i) => ({ from: 8080 + i * 2, to: 8080 + i * 2 })),
  };
  const restricted = (publicOnlyAdditions, grant = addition) => ({
    ...specific,
    sandbox_policy: { ...snapshot, additions: [grant], publicOnlyAdditions },
  });
  for (const malformed of [
    [],
    null,
    [restriction, restriction],
    [{ ...restriction, id: "other" }],
    [{ ...restriction, ports: [{ from: 8080, to: 8113 }] }],
    [
      {
        ...restriction,
        ports: [
          { from: 8080, to: 8081 },
          { from: 8082, to: 8082 },
        ],
      },
    ],
  ]) {
    await assert.rejects(insert(restricted(malformed), 9), selectorFailure);
  }
  for (const host of ["*.example.org", "192.0.2.5"]) {
    await assert.rejects(
      insert(restricted([restriction], { ...addition, host }), 9),
      selectorFailure,
    );
  }
  await insert(restricted([restriction]), 9);
  const restrictedId = await revisionAt(9);

  const approvals = ["docs", "help"].map((pluginId) => ({ pluginId, request }));
  await insert({ ...legacyPlugin, plugins: { ...plugins, publicNetworkRequests: approvals } }, 10);
  const currentPluginId = await revisionAt(10);

  // A logical restore must retain the original bytes without making them executable.
  const restored = await restoreHistoryArchive(context, db, await dumpHistoryArchive(db, db));
  assert.deepEqual(
    (
      await restored.app.query("SELECT admitted_spec FROM occ.agent_revisions WHERE id=$1", [
        revisionId,
      ])
    ).rows,
    [{ admitted_spec: legacy }],
  );
  await withPool(
    restored.applicationUrl,
    async (pool) => {
      const state = new PostgresPlatformState(pool);
      await assert.rejects(
        state.read((view) => view.revisions.findRevision(namespaceId, agentId, revisionId)),
        RetiredRevisionError,
      );
      const historical = await state.read((view) =>
        view.revisions.findRevision(namespaceId, agentId, legacyPluginId),
      );
      assert.deepEqual(historical?.plugins, plugins);
      const current = await state.read((view) =>
        view.revisions.findRevision(namespaceId, agentId, currentPluginId),
      );
      assert.deepEqual(current?.plugins?.publicNetworkRequests, approvals);
      const readRestricted = await state.read((view) =>
        view.revisions.findRevision(namespaceId, agentId, restrictedId),
      );
      assert.deepEqual(readRestricted?.sandboxPolicy?.publicOnlyAdditions, [restriction]);
      const fifth = await revisionAt(5);
      const sixth = await revisionAt(6);
      for (const id of [fifth, sixth]) {
        await assert.rejects(
          state.read((view) => view.revisions.findRevision(namespaceId, agentId, id)),
          RetiredRevisionError,
        );
      }
      const runnable = await state.read((view) =>
        view.revisions.listRevisionMetadata(namespaceId, agentId, { runtimeOnly: true }),
      );
      assert.deepEqual(
        runnable.map(({ revision }) => revision),
        [1, 2, 4, 7, 8, 9, 10],
      );
    },
    { max: 1 },
  );
}

async function assertOAuthSourcePublicationUpgrade(db, namespaceId, upgrade) {
  const instanceId = randomUUID();
  const actor = `usr_${randomUUID()}`;
  await db.app.query(
    `INSERT INTO occ.token_service_instances(installation_id,id,driver_id,store_identity)
     SELECT id,$1,'fixture-token-service','fixture-store' FROM occ.installation`,
    [instanceId],
  );
  await db.app.query(
    "INSERT INTO occ.iam_identities(id,kind,issuer,subject) VALUES($1,'principal','fixture',$1)",
    [actor],
  );
  const insertOAuth = (id, state, legacy = false) =>
    db.app.query(
      `INSERT INTO occ.credential_sources
       (id,namespace_id,name,type,config,${legacy ? "owner_capability," : ""}state,created_at,token_service_instance_id,
        oauth_owner_principal_id,oauth_provenance,oauth_account,oauth_requested_scopes,oauth_granted_scopes)
       VALUES($1,$2,$1,'oauth2-refresh-token','{}',${legacy ? "'token_service'," : ""}$3,now(),$4,
              $5,'builtin_codex','{"accountId":"account","planType":"team","isFedramp":false}','{}','{}')`,
      [id, namespaceId, state, instanceId, actor],
    );
  const refused = { code: "23514", constraint: "credential_sources_owner_capability_valid" };
  const existing = `cs_${randomUUID()}`;
  const publishing = `cs_${randomUUID()}`;
  const interrupted = `cs_${randomUUID()}`;
  await insertOAuth(existing, "ready", true);
  await assert.rejects(insertOAuth(publishing, "registering", true), refused);
  await upgrade();

  // Pending publication can complete or be retired. Neither path may reopen registration.
  await insertOAuth(publishing, "registering");
  await insertOAuth(interrupted, "registering");
  const transition = (id, state) =>
    db.app.query("UPDATE occ.credential_sources SET state=$2 WHERE id=$1", [id, state]);
  await transition(publishing, "ready");
  await transition(interrupted, "deleting");
  for (const id of [existing, publishing, interrupted]) {
    await assert.rejects(transition(id, "registering"), { code: "55000" });
  }
  await assert.rejects(transition(interrupted, "ready"), { code: "55000" });

  await assert.rejects(
    db.app.query(
      `INSERT INTO occ.credential_sources
       (id,namespace_id,name,type,config,state,created_at,token_service_instance_id)
       VALUES($1,$2,'Static','static','{}','registering',now(),$3)`,
      [`cs_${randomUUID()}`, namespaceId, instanceId],
    ),
    { code: "23514", constraint: "credential_sources_type_and_state_valid" },
  );
  const clientId = `ccr_${randomUUID()}`;
  await db.app.query(
    `INSERT INTO occ.oauth_clients
       (id,kind,namespace_id,display_name,app_id,token_service_instance_id,created_at)
     VALUES($1,'github-app',$2,'GitHub App','12345',$3,now())`,
    [clientId, namespaceId, instanceId],
  );
  // GitHub now records Provider ownership before enabling independent renewal.
  const gitId = `cs_${randomUUID()}`;
  await db.app.query(
    `INSERT INTO occ.credential_sources
       (id,namespace_id,name,type,config,state,created_at,
        token_service_instance_id,github_app_client_id,github_app_scope)
       VALUES($1,$2,'GitHub','github-app-installation','{}','registering',
              now(),$3,$4,$5::jsonb)`,
    [
      gitId,
      namespaceId,
      instanceId,
      clientId,
      JSON.stringify({
        appId: "12345",
        installationId: "67890",
        repositories: [{ repositoryId: "30001", repository: "acme/app" }],
        permissions: { contents: "read", metadata: "read" },
      }),
    ],
  );
  await transition(gitId, "ready");
  await assert.rejects(transition(gitId, "registering"), { code: "55000" });
}

async function seedGitHubRepoSource(db, namespaceId, instanceId) {
  const clientId = `ccr_${randomUUID()}`;
  const repoSourceId = `cs_${randomUUID()}`;
  const scope = {
    appId: "67890",
    installationId: "12345",
    repositories: [{ repositoryId: "30001", repository: "acme/app" }],
    permissions: { contents: "write", pull_requests: "write", metadata: "read" },
  };
  await db.app.query(
    `INSERT INTO occ.oauth_clients
       (id,kind,namespace_id,display_name,app_id,token_service_instance_id,created_at)
     VALUES($1,'github-app',$2,'GitHub App',$3,$4,now())`,
    [clientId, namespaceId, scope.appId, instanceId],
  );
  await db.app.query(
    `INSERT INTO occ.credential_sources
       (id,namespace_id,name,type,config,owner_capability,state,created_at,
        token_service_instance_id,github_app_client_id,github_app_scope)
     VALUES($1,$2,'GitHub Repo Source','github-app-installation','{}','token_service','ready',
            now(),$3,$4,$5::jsonb)`,
    [repoSourceId, namespaceId, instanceId, clientId, JSON.stringify(scope)],
  );
  return { repoSourceId, scope };
}

async function assertDirectTemplateCredentialSourcesUpgrade(
  db,
  namespaceId,
  original,
  modelSourceId,
  instanceId,
  baseSpec,
  insert,
  upgrade,
) {
  const { PostgresPlatformState } = await import("../../packages/occ/src/state/postgres-state.ts");
  const staticTemplateId = `ctp_${randomUUID()}`;
  const oauthTemplateId = `ctp_${randomUUID()}`;
  const mcpTemplateId = `ctp_${randomUUID()}`;
  const directStaticSourceId = `cs_${randomUUID()}`;
  const secondDirectSourceId = `cs_${randomUUID()}`;

  // A GitHub Source with the narrowed 0105 grant must keep its exact scope across 0111.
  const { repoSourceId, scope } = await seedGitHubRepoSource(db, namespaceId, instanceId);
  // The current-version foreign keys are deferred until each template and its first version exist.
  await db.app.query("BEGIN");
  try {
    await db.app.query(
      `INSERT INTO occ.connection_templates (id, namespace_id, display_name, current_version, created_at, static_key)
       VALUES ($1, $2, 'Direct REST Static', 1, now(), true),
              ($3, $2, 'Direct REST OAuth', 1, now(), false),
              ($4, $2, 'MCP Discovery Template', 1, now(), false)`,
      [staticTemplateId, namespaceId, oauthTemplateId, mcpTemplateId],
    );
    await db.app.query(
      `INSERT INTO occ.static_key_template_versions (template_id, version, destinations, created_at)
       VALUES ($1, 1, $2::jsonb, now())`,
      [
        staticTemplateId,
        JSON.stringify([{ host: "api.example.org", port: 443, path: "/v1/**", method: "GET" }]),
      ],
    );
    await db.app.query(
      `INSERT INTO occ.oauth_connection_template_versions
         (template_id, version, issuer, mode, authorization_url, token_url, scopes,
          authorization_parameters, destinations, observed_metadata, created_at)
       VALUES
         ($1, 1, 'https://auth.example.org', 'manual', 'https://auth.example.org/auth',
          'https://auth.example.org/token', ARRAY['read'], '{}'::jsonb, $2::jsonb, NULL, now()),
         ($3, 1, 'https://mcp-auth.example.org', 'mcp_discovery', 'https://mcp-auth.example.org/auth',
          'https://mcp-auth.example.org/token', ARRAY['mcp'], '{}'::jsonb, $4::jsonb, $5::jsonb, now())`,
      [
        oauthTemplateId,
        JSON.stringify([{ host: "api.example.org", port: 443, path: "/v1/**" }]),
        mcpTemplateId,
        JSON.stringify([{ host: "mcp.example.org", port: 443, path: "/mcp" }]),
        JSON.stringify({
          serverUrl: "https://mcp.example.org/mcp",
          resource: "https://mcp.example.org/mcp",
          issuer: "https://mcp-auth.example.org",
          authorizationUrl: "https://mcp-auth.example.org/auth",
          tokenUrl: "https://mcp-auth.example.org/token",
        }),
      ],
    );
    await db.app.query("COMMIT");
  } catch (error) {
    await db.app.query("ROLLBACK");
    throw error;
  }
  await db.app.query(
    `INSERT INTO occ.credential_sources
       (id, namespace_id, name, type, config, owner_capability, state, created_at,
        token_service_instance_id, connection_template_id)
     VALUES ($1, $2, 'Direct API Static', 'static', '{}'::jsonb, 'token_service', 'ready', now(), $3, $4),
            ($5, $2, 'Second Direct Static', 'static', '{}'::jsonb, 'token_service', 'ready', now(), $3, $4)`,
    [directStaticSourceId, namespaceId, instanceId, staticTemplateId, secondDirectSourceId],
  );

  const directSpec = ({
    box = false,
    method = "GET",
    path = "/v1/**",
    port = 443,
    host = "api.example.org",
  } = {}) => {
    const modelBinary = box ? "/**" : "/usr/bin/model-client";
    const apiBinary = box ? "/**" : "/usr/bin/curl";
    const modelReq = {
      binary: modelBinary,
      host: "api.openai.com",
      ports: [{ from: 443, to: 443 }],
      requestPolicy: { type: "http", method: "POST", path: "/v1/responses" },
    };
    const directReq = {
      binary: apiBinary,
      host,
      ports: [{ from: port, to: port }],
      requestPolicy: { type: "http", method, path },
    };
    const candidate = structuredClone(baseSpec);
    candidate.credential_sources = [
      ...candidate.credential_sources,
      {
        sourceId: directStaticSourceId,
        sourceType: "static",
        tokenServiceInstanceId: instanceId,
        connectionTemplate: { id: staticTemplateId, version: 1 },
      },
    ];
    candidate.credential_deployment = {
      driver: {
        id: "sandbox",
        implementation: box ? "strands-box" : "openshell",
        configurationId: "a".repeat(64),
      },
      proxyDriverId: box ? "sandbox" : "staged-proxy",
      networkAccessPolicy: { allowed: [modelReq, directReq] },
      bindings: [
        {
          ...baseSpec.credential_deployment.bindings[0],
          injectionPolicy: {
            allowedRequests: [{ ...modelReq, presentation: { header: "authorization" } }],
          },
        },
        {
          bindingRef: `credential_source:${directStaticSourceId}`,
          sourceRef: { kind: "credential_source", namespaceId, id: directStaticSourceId },
          consumer: { kind: "credential_source" },
          projection: { environment: "REST_API_TOKEN" },
          injectionPolicy: {
            allowedRequests: [{ ...directReq, presentation: { header: "authorization" } }],
          },
        },
      ],
    };
    return candidate;
  };

  // Confirm the predecessor rejects each shape that the upgrade enables.
  assert.equal(
    (
      await db.app.query("SELECT occ.agent_credential_sources_are_valid($1::jsonb) AS valid", [
        JSON.stringify([
          { sourceId: modelSourceId },
          { sourceId: directStaticSourceId, environment: "REST_API_TOKEN" },
        ]),
      ])
    ).rows[0].valid,
    false,
  );
  assert.equal(
    (
      await db.app.query("SELECT occ.valid_connection_destinations($1::jsonb) AS valid", [
        JSON.stringify([{ host: "api.example.org", port: 443, path: "/v1/**", methods: ["GET"] }]),
      ])
    ).rows[0].valid,
    false,
  );
  await upgrade();

  assert.deepEqual(
    (
      await db.app.query("SELECT github_app_scope FROM occ.credential_sources WHERE id=$1", [
        repoSourceId,
      ])
    ).rows,
    [{ github_app_scope: scope }],
  );

  assert.deepEqual(
    (
      await db.migrator.query(
        `SELECT to_regprocedure('occ.valid_connection_destinations(jsonb)') IS NULL AS old_dropped,
                has_function_privilege('occ_app', 'occ.valid_connection_destinations(text, jsonb)', 'EXECUTE') AS app_exec,
                has_function_privilege('public', 'occ.valid_connection_destinations(text, jsonb)', 'EXECUTE') AS public_exec`,
      )
    ).rows[0],
    { old_dropped: true, app_exec: true, public_exec: false },
  );

  async function verifyCredentialSources(pool) {
    const state = new PostgresPlatformState(pool);

    const existingOAuthTemplate = await state.read((view) =>
      view.connectionTemplates.findConnectionTemplate(oauthTemplateId),
    );
    assert.equal(existingOAuthTemplate?.current.version, 1);

    await db.app.query("UPDATE occ.agents SET credential_sources = $1::jsonb WHERE id = $2", [
      JSON.stringify([
        { sourceId: modelSourceId },
        { sourceId: directStaticSourceId, environment: "REST_API_TOKEN" },
      ]),
      original.agent_id,
    ]);
    const loadedAgent = await state.read((view) =>
      view.agents.findAgent(namespaceId, original.agent_id),
    );
    assert.deepEqual(loadedAgent?.credentialSources, [
      { sourceId: modelSourceId },
      { sourceId: directStaticSourceId, environment: "REST_API_TOKEN" },
    ]);

    for (const badSources of [
      // Duplicate environment
      [
        { sourceId: directStaticSourceId, environment: "REST_API_TOKEN" },
        { sourceId: secondDirectSourceId, environment: "REST_API_TOKEN" },
      ],
      // Duplicate sourceId
      [
        { sourceId: directStaticSourceId, environment: "REST_API_TOKEN" },
        { sourceId: directStaticSourceId, environment: "OTHER_TOKEN" },
      ],
      // Invalid format / length / unknown key
      [{ sourceId: directStaticSourceId, environment: "lower_token" }],
      [{ sourceId: directStaticSourceId, environment: "_LEADING" }],
      [{ sourceId: directStaticSourceId, environment: "A".repeat(129) }],
      [{ sourceId: directStaticSourceId, environment: null }],
      [{ sourceId: directStaticSourceId, environment: "REST_API_TOKEN", extra: true }],
    ]) {
      await assert.rejects(
        db.app.query("UPDATE occ.agents SET credential_sources = $1::jsonb WHERE id = $2", [
          JSON.stringify(badSources),
          original.agent_id,
        ]),
        { code: "23514", constraint: "agents_credential_sources_valid" },
      );
    }

    await db.app.query(
      `INSERT INTO occ.oauth_connection_template_versions
         (template_id, version, issuer, mode, authorization_url, token_url, scopes,
          authorization_parameters, destinations, observed_metadata, created_at)
       VALUES ($1, 2, 'https://auth.example.org', 'manual', 'https://auth.example.org/auth',
               'https://auth.example.org/token', ARRAY['read'], '{}'::jsonb, $2::jsonb, NULL, now())`,
      [
        oauthTemplateId,
        JSON.stringify([
          { host: "api.example.org", port: 443, path: "/v1/**", methods: ["GET", "POST"] },
        ]),
      ],
    );
    await db.app.query("UPDATE occ.connection_templates SET current_version = 2 WHERE id = $1", [
      oauthTemplateId,
    ]);
    const updatedOAuthTemplate = await state.read((view) =>
      view.connectionTemplates.findConnectionTemplate(oauthTemplateId),
    );
    assert.equal(updatedOAuthTemplate?.current.version, 2);
    assert.deepEqual(updatedOAuthTemplate?.current.destinations, [
      { host: "api.example.org", port: 443, path: "/v1/**", methods: ["GET", "POST"] },
    ]);

    const invalidManualDestinations = [
      [{ host: "api.example.org", port: 443, path: "/v1/**", methods: [] }],
      [{ host: "api.example.org", port: 443, path: "/v1/**", methods: ["GET", "GET"] }],
      [{ host: "api.example.org", port: 443, path: "/v1/**", methods: ["*"] }],
      [{ host: "api.example.org", port: 443, path: "/v1/**", methods: ["OPTIONS"] }],
      [{ host: "api.example.org", port: 443, path: "/v1/**", methods: ["get"] }],
      [{ host: "api.example.org", port: 443, path: "/v1/../admin", methods: ["GET"] }],
      [{ host: "api.example.org", port: 443, path: "/v1//items", methods: ["GET"] }],
      [{ host: "api.example.org", port: 443, path: "/v1/*/items", methods: ["GET"] }],
      [{ host: "api.example.org", port: 443, path: "/v1/%2f/items", methods: ["GET"] }],
    ];
    for (const [index, badDestinations] of invalidManualDestinations.entries()) {
      await assert.rejects(
        db.app.query(
          `INSERT INTO occ.oauth_connection_template_versions
             (template_id, version, issuer, mode, authorization_url, token_url, scopes,
              authorization_parameters, destinations, observed_metadata, created_at)
           VALUES ($1, $2, 'https://auth.example.org', 'manual', 'https://auth.example.org/auth',
                   'https://auth.example.org/token', ARRAY['read'], '{}'::jsonb, $3::jsonb, NULL, now())`,
          [oauthTemplateId, 10 + index, JSON.stringify(badDestinations)],
        ),
        { code: "23514", constraint: "oauth_connection_template_versions_destinations_valid" },
      );
    }
    // mcp_discovery continues to reject methods.
    await assert.rejects(
      db.app.query(
        `INSERT INTO occ.oauth_connection_template_versions
           (template_id, version, issuer, mode, authorization_url, token_url, scopes,
            authorization_parameters, destinations, observed_metadata, created_at)
         VALUES ($1, 2, 'https://mcp-auth.example.org', 'mcp_discovery', 'https://mcp-auth.example.org/auth',
                 'https://mcp-auth.example.org/token', ARRAY['mcp'], '{}'::jsonb, $2::jsonb, $3::jsonb, now())`,
        [
          mcpTemplateId,
          JSON.stringify([{ host: "mcp.example.org", port: 443, path: "/mcp", methods: ["POST"] }]),
          JSON.stringify({
            serverUrl: "https://mcp.example.org/mcp",
            resource: "https://mcp.example.org/mcp",
            issuer: "https://mcp-auth.example.org",
            authorizationUrl: "https://mcp-auth.example.org/auth",
            tokenUrl: "https://mcp-auth.example.org/token",
          }),
        ],
      ),
      { code: "23514", constraint: "oauth_connection_template_versions_destinations_valid" },
    );

    const binaryDirect = directSpec();
    const binaryRevId = `rev_${randomUUID()}`;
    await db.app.query(
      `INSERT INTO occ.agent_revisions
         (id, namespace_id, agent_id, revision_number, backend_id, admitted_spec, admitted_at)
       SELECT $1, namespace_id, agent_id, 4, backend_id, $2::jsonb, now()
       FROM occ.agent_revisions WHERE id = $3`,
      [binaryRevId, JSON.stringify(binaryDirect), original.id],
    );
    const loadedBinary = await state.read((view) =>
      view.revisions.findRevision(namespaceId, original.agent_id, binaryRevId),
    );
    assert.equal(loadedBinary?.id, binaryRevId);
    assert.ok(
      loadedBinary?.credentialDeployment?.bindings.some(
        (b) =>
          b.consumer.kind === "credential_source" &&
          b.sourceRef.id === directStaticSourceId &&
          b.projection.environment === "REST_API_TOKEN",
      ),
    );
    assert.deepEqual(
      loadedBinary?.credentialDeployment?.bindings
        .find((p) => p.bindingRef === `credential_source:${directStaticSourceId}`)
        ?.injectionPolicy.allowedRequests.map((r) => r.presentation),
      [{ header: "authorization" }],
    );

    const agentDirect = directSpec({ box: true, method: "POST", path: "/v1/items" });
    await insert(agentDirect, 5);

    const refused = (candidate) =>
      assert.rejects(insert(candidate, 6), {
        code: "23514",
        constraint: "agent_revisions_credential_deployment",
      });

    // Missing connectionTemplate on snapshot
    const missingTemplate = structuredClone(binaryDirect);
    delete missingTemplate.credential_sources[1].connectionTemplate;
    await refused(missingTemplate);

    // Legacy projection.presentation and missing/invalid rule presentation are rejected.
    const legacyPresentation = structuredClone(binaryDirect);
    legacyPresentation.credential_deployment.bindings[1].projection.presentation = "bearer";
    await refused(legacyPresentation);

    const missingHeader = structuredClone(binaryDirect);
    delete missingHeader.credential_deployment.bindings[1].injectionPolicy.allowedRequests[0]
      .presentation;
    await refused(missingHeader);

    const uppercaseHeader = structuredClone(binaryDirect);
    uppercaseHeader.credential_deployment.bindings[1].injectionPolicy.allowedRequests[0].presentation =
      {
        header: "Authorization",
      };
    await refused(uppercaseHeader);

    // The binding has one Source identity. Do not accept a second identity on the consumer.
    const mismatchedSource = structuredClone(binaryDirect);
    mismatchedSource.credential_deployment.bindings[1].consumer.sourceId = secondDirectSourceId;
    await refused(mismatchedSource);

    // Non-443 port, wildcard/IPv4/single-label host, non-standard method, MCP requestPolicy
    await refused(directSpec({ port: 8443 }));
    await refused(directSpec({ host: "*.example.org" }));
    await refused(directSpec({ host: "127.0.0.1" }));
    await refused(directSpec({ host: "169.254.169.254" }));
    await refused(directSpec({ host: "localhost" }));
    await refused(directSpec({ method: "OPTIONS" }));
    await refused(directSpec({ method: "*" }));
    const mcpRequest = structuredClone(binaryDirect);
    mcpRequest.credential_deployment.networkAccessPolicy.allowed[1].requestPolicy = {
      type: "mcp",
      method: "tools/list",
      path: "/mcp",
    };
    mcpRequest.credential_deployment.bindings[1].injectionPolicy.allowedRequests[0].requestPolicy =
      {
        type: "mcp",
        method: "tools/list",
        path: "/mcp",
      };
    await refused(mcpRequest);
  }
  await withPool(db.applicationUrl, verifyCredentialSources, { max: 1 });
}

test(
  "Canonical migration commands preserve main data and serialize fresh/repeat runners",
  concurrentHistoryPostgres,
  async (context) => {
    const fixture = await migrationHistoryFixture();
    // Gaps: 26, 60 and 61 have no named history; 27 is covered by the rollback case.
    const histories = await coveringNewestPrefix("populated canonical", 62, [
      [24, "prePresetsMain"],
      [25, "main"],
      [28, "repositoryRetention"],
      [29, "workspaceSetup"],
      [30, "agentProvisioning"],
      [31, "backendCompleted"],
      [32, "backendTerminology"],
      [33, "prePluginApprovers"],
      [34, "preBrokerReceipts"],
      [35, "preAgentDeletion"],
      [36, "preDeploymentProgress"],
      [37, "preHumanAuthentication"],
      [38, "preAgentDeletionTakeover"],
      [39, "preNamespaceDeletionTakeover"],
      [40, "preRepositoryAccess"],
      [41, "preRestrictionReadLogs"],
      [42, "preOAuth"],
      [43, "preCredentialWithdrawals"],
      [44, "preBrokerReceiptFence"],
      [45, "preModelProbeFailureCause"],
      [46, "preProvisioningConfigurationRelease"],
      [47, "preAdministratorCredentialSourceGrants"],
      [48, "preCodexPatSources"],
      [49, "preAgentCredentialSources"],
      [50, "preCredentialWithdrawalRequester"],
      [51, "preProvisioningDeploymentOutcome"],
      [52, "preComputePreparationFailureEvidence"],
      [53, "preCredentialSourcePat"],
      [54, "preComputeRevisionAdmission"],
      [55, "preHeldAuthenticationSession"],
      [56, "preCanonicalHarnessAuth"],
      [57, "preSandboxPolicies"],
      [58, "preSandboxPolicyAdministrator"],
      [59, "preCredentialProxy"],
      [62, "prePreparedAttemptSettlement"],
      [63, "preGatewayManagedMode"],
      [64, "preSelectedRepositorySet"],
      [65, "preAgentDeployIntent"],
      [66, "preAgentCredentialSourceLimit"],
      [67, "preAgentPluginDriver"],
      [68, "preConnectionTemplates"],
      [69, "preSavedConnections"],
      [70, "preDefaultUsers"],
      [71, "preHarnessOverrides"],
      [72, "preAccountAdministrationPolicy"],
      [73, "preFiniteRepositorySessionWithdrawal"],
      [74, "preHumanAuthenticationResults"],
      [75, "preNativeBrowserAccess"],
      [76, "preControlPlaneAudit"],
      [77, "prePendingSandboxPolicyApplication"],
      [78, "prePredecessorReplacement"],
      [79, "preRevisionRuntimeInputs"],
      [80, "preRestartContinuation"],
      [81, "preAuthenticationStates"],
      [82, "preNativeRestartRecovery"],
      [83, "preRevisionEgressInstallations"],
      [84, "preStaticTokenServiceSources"],
      [85, "preTokenServiceSourceOwnership"],
      [86, "preRepositoryNetworkPolicy"],
      [87, "preStandaloneCredentialDeployment"],
      [88, "preStaticConnectionTemplates"],
      [89, "preNativeGitDelivery"],
      [90, "preAgentNetworkProxy"],
      [91, "preAgentNetworkProxyAdmission"],
      [92, "preAgentRepositoryApiLimits"],
      [93, "preTokenServiceSourceBackendRef"],
      [94, "preTokenServiceCredentialSources"],
      [95, "preNamespaceGitHubAppClients"],
      [96, "preOAuthEndpointAuthority"],
      [97, "preSharedGitSourceRepositoryGrants"],
      [98, "preGatewayStartupCredentials"],
      [99, "preNativeGitHubPullRequestPublication"],
      [100, "preAgentDeploymentSubjects"],
      [101, "preNamespacePluginReleases"],
      [102, "preStrandsBoxAgentGitHubPr"],
      [103, "preNamespaceParticipantsRan"],
      [104, "preNarrowGitHubTokenScopes"],
      [105, "preCredentialClientReceipts"],
      [106, "preOAuthClientTokenUrls"],
      [107, "preCredentialRequestHeaders"],
      [108, "preOAuthSourcePublication"],
      [109, "preRuntimeAudit"],
      [110, "preDirectTemplateCredentialSources"],
      [111, "preSandboxAudit"],
      [112, "preGitHubSourceLifecycle"],
      [113, "preGitHubDiscovery"],
      [114, "preLegacyProxySourceRetirement"],
      [115, "preGitHubIssueCreation"],
      [116, "preGitHubRepositoryReads"],
      [117, "preUpstreamProxyCredentialSources"],
      [118, "preServiceAccountSource"],
      [119, "preEmbeddedModelCredentialSources"],
      [120, "preConfigurationCredentialSources"],
      [121, "preGitHubAssignmentVersion"],
      [122, "preStrandsBoxGitHubRepositoryReads"],
      [123, "preSandboxPolicyCapacity"],
      [124, "preSandboxDeploymentNetworkGrants"],
      [125, "preNamespaceCleanupOwner"],
      [126, "preAgentRevisionDevelopment"],
      [127, "preHarnessCredentialSources"],
      [128, "preNamespaceSecretRetirement"],
      [129, "preAuditMilestone4"],
      [130, "preSandboxWildcardGrants"],
      [131, "preGitHubActionsRepositoryReads"],
      [132, "preScimDirectory"],
      [133, "preScimGroupOwnership"],
      [134, "prePullRequestCreationAnyExecutable"],
      [135, "preGitHubChecksAndStatusesReads"],
      [136, "preGitHubWriteSubtrees"],
      [137, "preOptionalGoogleTemplate"],
      [138, "preMultiServerMcpTemplates"],
      [139, "preInstallationPluginReleases"],
      [140, "preInstallationNetworkPolicyCeiling"],
      [141, "preAuditMetadataRetention"],
      [142, "preAuditOtlpOutbox"],
      [143, "preNamespaceNoKeyUpdateLocks"],
      [144, "preRetireProtectedRevisionSettings"],
      [145, "preAdminSelectedMcpRecipients"],
      [146, "preScimMembershipRemoval"],
      [147, "preOidcGroupMappingIat"],
      [148, "preModelProviders"],
      [149, "preModelProviderBasePaths"],
      [150, "preCredentialDeploymentBindings"],
      [151, "preSharedSandboxNetworkPolicy"],
      [152, "preModelProviderDiscovery"],
      [153, "prePlatformDrivers"],
      [154, "preOAuthModelProviders"],
      [155, "preRetireSavedRepositoryPolicy"],
      [156, "preModelProviderTemplates"],
      [157, "preGcpWorkloadIdentity"],
      [158, "preJwtBearerTemplates"],
      [159, "preRepositoryTokenSources"],
      [160, "preAgentInteract"],
      [161, "preAgentSystemPrompt"],
      [162, "preRepositoryMetadataReads"],
      [163, "preGatewayImportPreviews"],
      [164, "preGatewayImportDestinationBinding"],
    ]);
    const subtests = [];
    for (const schemas of [false, true]) {
      const subtest = context.test(
        `fresh ${schemas ? "owner-only schemas" : "absent schemas"}`,
        async (child) => {
          const db = await historyDatabase(child, fixture, "fresh", { schemas });
          const before = await historySnapshot(db);
          assert.deepEqual(await runHistoryMigration(db, "development", "--check"), {
            ok: true,
            history: "empty",
          });
          assert.deepEqual(await historySnapshot(db), before);
          // Two real processes (both scripts) race for the migration lock once; the
          // owner-only case races in-process connections.
          const migrate = schemas ? runHistoryMigration : runHistoryCommand;
          const results = await Promise.all([migrate(db), migrate(db, "production")]);
          assert.deepEqual(
            results.map((result) => result.ok),
            [true, true],
          );
          assert.deepEqual(results.map((result) => result.history).sort(), ["completed", "empty"]);
          await assertCompletedHistory(db);
          assert.deepEqual(
            (await db.app.query("SELECT id FROM occ.connection_templates")).rows,
            [],
          );
          assert.deepEqual(await runHistoryCommand(db, "production", "--require-current"), {
            ok: true,
            history: "completed",
          });
          const after = await historySnapshot(db);
          assert.deepEqual(await runHistoryMigration(db), { ok: true, history: "completed" });
          assert.deepEqual(await runHistoryMigration(db, "production"), {
            ok: true,
            history: "completed",
          });
          assert.deepEqual(await historySnapshot(db), after);
        },
      );
      subtests.push(subtest);
    }
    subtests.push(
      context.test(
        "Agent chat preserves grants, Owner bindings and scoped denies once",
        async (child) => {
          const db = await historyDatabase(child, fixture, "agent_chat", { prefix: 160 });
          const namespaceId = await seedCanonicalData(db, {
            computeAdmission: true,
            harnessSettings: true,
          });
          const {
            rows: [agent],
          } = await db.app.query("SELECT id FROM occ.agents");
          const {
            rows: [installation],
          } = await db.app.query("SELECT id FROM occ.installation");
          const operate = { resourceKind: "agent", action: "operate" };
          const interact = { resourceKind: "agent", action: "interact" };
          const read = { resourceKind: "agent", action: "read" };
          const source = { resourceKind: "credential_source", action: "operate" };
          const role = async (id, namespace, grants) =>
            db.app.query(
              "INSERT INTO occ.iam_roles(id, namespace_id, name, permissions) VALUES ($1,$2,$1,$3)",
              [id, namespace, JSON.stringify(grants)],
            );
          await role("role_config_owner", null, [operate, read]);
          await role("operators", namespaceId, [source, operate]);
          await role("unbound", namespaceId, [operate]);
          await role("already_paired", null, [interact, operate]);
          // The Agent resource and operate action belong to different permissions here.
          await role("reader", namespaceId, [read, source]);
          await db.app.query(`
          INSERT INTO occ.iam_identities(id,kind,issuer,subject)
            VALUES ('creator','principal','fixture','creator'),('member','principal','fixture','member');
          INSERT INTO occ.iam_groups(id,name) VALUES ('group_config_ops','Ops');
          INSERT INTO occ.iam_group_memberships(group_id,principal_id) VALUES ('group_config_ops','member')`);
          await db.app.query(
            `INSERT INTO occ.iam_access_bindings(id,namespace_id,identity_subject_id,group_subject_id,role_id,resource_kind,resource_id)
             VALUES ($1,$2,'creator',NULL,'role_config_owner','agent',$3),
                    ('ops',$2,NULL,'group_config_ops','operators',NULL,NULL)`,
            [`binding_owner_${agent.id}`, namespaceId, agent.id],
          );
          await db.migrator.query(
            `INSERT INTO occ.iam_restrictions(id,namespace_id,resource_id,resource_kind,action)
             VALUES ('global',NULL,NULL,'agent','operate'), ('namespace',$1,NULL,'agent','operate'),
                    ('exact',$1,$2,'agent','operate'), ('resource',NULL,$2,'agent','operate'),
                    ('overlap',$1,$2,'agent','operate'), ('source',NULL,NULL,'credential_source','operate')`,
            [namespaceId, agent.id],
          );
          const before = await canonicalData(db);
          const beforeSchema = await historySnapshot(db);
          // An imported chat-only grant would silently expand access at cutover.
          // Reject it and duplicate permissions without modifying the prior policy.
          for (const invalid of [[operate, operate], [interact]]) {
            await role("invalid", null, invalid);
            assert.deepEqual(await runHistoryCommand(db, "production", "--check"), {
              ok: false,
              code: "MIGRATION_AGENT_INTERACT_INVALID",
            });
            assert.deepEqual(await runHistoryMigration(db), {
              ok: false,
              code: "MIGRATION_FAILED",
            });
            await db.migrator.query("DELETE FROM occ.iam_roles WHERE id='invalid'");
            assert.deepEqual(await historySnapshot(db), beforeSchema);
            assert.deepEqual(await canonicalData(db), before);
          }

          // A collision when copying a deny must roll back the preceding grants and DDL.
          const denyId = (sourceId) =>
            `restriction_interact_${createHash("sha256").update(sourceId).digest("hex")}`;
          await db.migrator.query(
            "INSERT INTO occ.iam_restrictions(id,resource_kind,action) VALUES ($1,'agent','read')",
            [denyId("exact")],
          );
          assert.deepEqual(await runHistoryMigration(db), { ok: false, code: "MIGRATION_FAILED" });
          await db.migrator.query("DELETE FROM occ.iam_restrictions WHERE id=$1", [
            denyId("exact"),
          ]);
          assert.deepEqual(await historySnapshot(db), beforeSchema);
          assert.deepEqual(await canonicalData(db), before);

          const pending = { ok: true, history: "preAgentInteract" };
          assert.deepEqual(
            await runHistoryCommand(
              db,
              "production",
              "--check-for-installation",
              undefined,
              installation.id,
            ),
            pending,
          );
          assert.deepEqual(
            await runHistoryCommand(
              db,
              "production",
              "--apply-for-installation",
              undefined,
              installation.id,
            ),
            pending,
          );
          const after = await canonicalData(db);
          assert.deepEqual(after.iam_access_bindings, before.iam_access_bindings);
          assert.deepEqual(after.iam_group_memberships, before.iam_group_memberships);
          assert.deepEqual(
            Object.fromEntries(after.iam_roles.map(({ value }) => [value.id, value.permissions])),
            {
              role_config_owner: [operate, read, interact],
              operators: [source, operate, interact],
              unbound: [operate, interact],
              already_paired: [interact, operate],
              reader: [read, source],
            },
          );
          const originals = before.iam_restrictions.map(({ value }) => value);
          const copies = originals
            .filter(({ resource_kind }) => resource_kind === "agent")
            .map((deny) => ({ ...deny, id: denyId(deny.id), action: "interact" }));
          assert.deepEqual(
            new Set(after.iam_restrictions.map(({ value }) => value)),
            new Set([...originals, ...copies]),
          );
          await assert.rejects(
            db.migrator.query(
              "INSERT INTO occ.iam_restrictions(id,resource_kind,action) VALUES ('bad','credential_source','interact')",
            ),
            { code: "23514", constraint: "iam_restrictions_action_valid" },
          );

          // A migrated deny wins for both the direct Owner and the Group. Later edits to
          // either side of the split must survive a second migration run.
          const [{ NativeIAMDriver }, { PostgresPlatformState }] = await Promise.all([
            import("../../packages/iam/src/index.ts"),
            import("../../packages/occ/src/state/postgres-state.ts"),
          ]);
          await withPool(db.applicationUrl, async (pool) => {
            const iam = new NativeIAMDriver(new PostgresPlatformState(pool));
            const allowed = async (principalId, action) =>
              (
                await iam.authorize({
                  principalId,
                  action,
                  resource: { kind: "agent", namespaceId, id: agent.id },
                })
              ).allowed;
            assert.equal(await allowed("creator", "interact"), false);
            assert.equal(await allowed("member", "interact"), false);
            await db.migrator.query("DELETE FROM occ.iam_restrictions WHERE action='interact'");
            assert.equal(await allowed("creator", "interact"), true);
            assert.equal(await allowed("member", "interact"), true);
            assert.equal(await allowed("creator", "operate"), false);
            assert.equal(
              (
                await db.app.query(
                  "UPDATE occ.installation SET agent_interact_pending=false WHERE agent_interact_pending",
                )
              ).rowCount,
              1,
            );
            await db.app.query(
              "UPDATE occ.iam_roles SET permissions=$1 WHERE id='role_config_owner'",
              [JSON.stringify([operate, read])],
            );
            await role("chat_only", namespaceId, [interact]);
            assert.deepEqual(await runHistoryMigration(db, "production", "--check"), {
              ok: true,
              history: "completed",
            });
            assert.deepEqual(await runHistoryMigration(db), { ok: true, history: "completed" });
            assert.equal(await allowed("creator", "interact"), false);
            assert.equal(await allowed("member", "interact"), true);
            assert.equal(
              (await db.app.query("SELECT agent_interact_pending FROM occ.installation")).rows[0]
                .agent_interact_pending,
              false,
            );
          });
        },
      ),
    );
    subtests.push(
      context.test(
        "Namespace publication upgrades only unmodified administrator Roles",
        async (child) => {
          const db = await historyDatabase(child, fixture, "publisher_roles", { prefix: 101 });
          // Freeze the pre-0102 seed. Editing any grant must opt a Role out of the new authority.
          const permissions = [
            ["installation", ["administer", "read"]],
            ["namespace", ["create", "read", "delete"]],
            ...["configuration", "service_account", "secret", "preset"].map((kind) => [
              kind,
              ["create", "read", "update", "delete"],
            ]),
            ["sandbox_policy", ["read", "update"]],
            ["secret", ["operate"]],
            ["credential_source", ["create", "read", "update", "delete", "operate"]],
            [
              "agent",
              [
                "create",
                "read",
                "update",
                "delete",
                "deploy",
                "operate",
                "administer",
                "manage_policy",
              ],
            ],
            ["agent_revision", ["read"]],
          ].flatMap(([resourceKind, actions]) =>
            actions.map((action) => ({ resourceKind, action })),
          );
          const custom = permissions.filter((item) => item.action !== "delete");
          const standardId = `role_admin_${randomUUID()}`;
          const customId = `role_admin_${randomUUID()}`;
          await db.app.query(
            `INSERT INTO occ.iam_roles (id, name, permissions)
           VALUES ($1, 'Installation administrator', $2::jsonb),
                  ($3, 'Installation administrator', $4::jsonb)`,
            [standardId, JSON.stringify(permissions), customId, JSON.stringify(custom)],
          );
          assert.deepEqual(await runHistoryMigration(db, "production"), {
            ok: true,
            history: "preNamespacePluginReleases",
          });
          const roles = new Map(
            (
              await db.app.query("SELECT id, permissions FROM occ.iam_roles WHERE id IN ($1, $2)", [
                standardId,
                customId,
              ])
            ).rows.map(({ id, permissions: grants }) => [id, grants]),
          );
          assert.deepEqual(roles.get(standardId), [
            ...permissions.filter((item) => item.resourceKind !== "secret"),
            { resourceKind: "namespace", action: "publish_plugins" },
            { resourceKind: "agent", action: "interact" },
          ]);
          // Unlike the publication grant, the chat split applies to customized Roles too.
          assert.deepEqual(roles.get(customId), [
            ...custom.filter((item) => item.resourceKind !== "secret"),
            { resourceKind: "agent", action: "interact" },
          ]);
        },
      ),
    );
    subtests.push(
      context.test(
        "GitHub assignment version migration backfills a registered account for conditional Clear",
        async (child) => {
          const db = await historyDatabase(child, fixture, "assignment_version_backfill", {
            prefix: 121,
          });
          await ensureDevelopmentBootstrap(child, {
            databaseUrl: db.applicationUrl,
            email: adminEmail,
            password: adminPassword,
            authSecret: "postgres-assignment-version-fixture-auth-secret",
            installationName: "Migration fixture",
            inProcess: true,
          });
          const namespace = `ns_${randomUUID()}`;
          const { agent } = await seedCanonicalAgent(db, namespace, {
            computeAdmission: true,
            executionAdmission: true,
            harnessSettings: true,
          });
          const { configuration_id: configurationId } = (
            await db.app.query("SELECT configuration_id FROM occ.agents WHERE id = $1", [agent])
          ).rows[0];
          const clientId = `ccr_${randomUUID()}`;
          const approval = {
            installationId: "67890",
            accountId: "20001",
            accountLogin: "acme",
            accountType: "Organization",
            permissions: { metadata: "read", contents: "read" },
            suspended: false,
            tokenUrl: "https://api.github.com/app/installations/67890/access_tokens",
          };
          const grant = {
            repositoryId: "30001",
            repository: "acme/site",
            namespaces: [{ namespaceId: namespace, access: "read" }],
          };
          const readAccess = async (id) =>
            (
              await db.app.query(
                "SELECT repository_access FROM occ.agents WHERE namespace_id = $1 AND id = $2",
                [namespace, id],
              )
            ).rows[0].repository_access;
          const legacyAssignment = {
            defaultProfile: "github-repository",
            githubAppClientId: clientId,
            githubInstallationId: approval.installationId,
            repositories: [],
          };
          // Even an empty selection needs an approved account and an eligible Namespace grant.
          const { PostgresPlatformState } =
            await import("../../packages/occ/src/state/postgres-state.ts");
          await withPool(db.applicationUrl, async (pool) => {
            const state = new PostgresPlatformState(pool);
            await state.transact(async (unit) => {
              const instance = await unit.installations.selectTokenServiceInstance({
                id: randomUUID(),
                driverId: "occ",
                storeIdentity: randomUUID(),
              });
              await unit.credentialClients.create({
                id: clientId,
                kind: "github-app",
                namespaceId: namespace,
                displayName: "Migration fixture",
                createdAt: new Date().toISOString(),
                appId: "12345",
                tokenServiceInstanceId: instance.id,
                registrationId: randomUUID(),
                githubOrigin: "https://api.github.com",
                installations: [approval],
                allowedTokenUrls: [approval.tokenUrl],
              });
              await unit.credentialClients.setGitHubAssignments(
                clientId,
                approval.installationId,
                grant,
              );
              await unit.credentialClients.advanceGitHubPolicy();
            });
            await db.app.query(
              "UPDATE occ.agents SET repository_access = $1::jsonb WHERE namespace_id = $2 AND id = $3",
              [JSON.stringify(legacyAssignment), namespace, agent],
            );
            await state.read(async (view) => {
              // The predecessor schema predates columns read by the current Agent repository.
              const saved = await readAccess(agent);
              assert.deepEqual(saved, legacyAssignment);
              const client = await view.credentialClients.find(saved.githubAppClientId);
              assert.deepEqual(client?.installations, [approval]);
              const policy = await view.credentialClients.githubPolicy(
                saved.githubAppClientId,
                saved.githubInstallationId,
              );
              assert.deepEqual(policy.repositories, [grant]);
            });
          });
          // A configured-Git row without githubInstallationId must not receive assignmentVersion.
          const nonDiscoveredAgent = `agt_${randomUUID()}`;
          const configuredGit = {
            defaultProfile: "git-read",
            repositories: [{ repositoryRef: "service", profile: "git-read" }],
          };
          await db.app.query("BEGIN");
          try {
            await db.app.query(
              "INSERT INTO occ.iam_identities(id,namespace_id,agent_id,kind) VALUES($1,$2,$3,'service_principal')",
              [`service-agent-${nonDiscoveredAgent}`, namespace, nonDiscoveredAgent],
            );
            await db.app.query(
              `INSERT INTO occ.agents
                 (id,namespace_id,name,configuration_id,execution_mode,service_principal_id,
                  desired_runtime_state,status,repository_access,created_at)
               VALUES($1,$2,'Configured Git Agent',$3,'dedicated',$4,'stopped','active',$5::jsonb,now())`,
              [
                nonDiscoveredAgent,
                namespace,
                configurationId,
                `service-agent-${nonDiscoveredAgent}`,
                JSON.stringify(configuredGit),
              ],
            );
            await db.app.query("COMMIT");
          } catch (error) {
            await db.app.query("ROLLBACK");
            throw error;
          }

          // Install the row trigger only after the validator is replaced, inside the migration
          // transaction. The predecessor catalog must remain admissible before migration.
          const before = await migrationCatalog(db.migrator);
          const receipts = await historyReceipts(db.migrator);
          await historyAdmin(
            db,
            db.name,
            `CREATE FUNCTION public.reject_assignment_backfill() RETURNS trigger LANGUAGE plpgsql AS $$
             BEGIN RAISE EXCEPTION 'migration rollback fixture' USING ERRCODE='55000'; END $$;
             CREATE FUNCTION public.guard_assignment_backfill() RETURNS event_trigger LANGUAGE plpgsql AS $$
             BEGIN
               IF EXISTS (SELECT 1 FROM pg_event_trigger_ddl_commands()
                 WHERE objid='occ.repository_access_is_valid(jsonb)'::regprocedure) THEN
                 CREATE TRIGGER reject_assignment_backfill AFTER UPDATE OF repository_access ON occ.agents
                   FOR EACH ROW WHEN (NEW.repository_access ? 'assignmentVersion')
                   EXECUTE FUNCTION public.reject_assignment_backfill();
               END IF;
             END $$;
             CREATE EVENT TRIGGER guard_assignment_backfill ON ddl_command_end WHEN TAG IN ('CREATE FUNCTION')
             EXECUTE FUNCTION public.guard_assignment_backfill()`,
          );
          assert.deepEqual(
            await runHistoryMigration(
              db,
              "production",
              undefined,
              undefined,
              assertInjectedMigrationRollback,
            ),
            { ok: false, code: "MIGRATION_FAILED" },
          );
          assert.deepEqual(await migrationCatalog(db.migrator), before);
          assert.deepEqual(await historyReceipts(db.migrator), receipts);
          assert.deepEqual(await readAccess(agent), legacyAssignment);
          await historyAdmin(
            db,
            db.name,
            "DROP EVENT TRIGGER guard_assignment_backfill; DROP FUNCTION public.guard_assignment_backfill(); DROP FUNCTION public.reject_assignment_backfill()",
          );
          assert.deepEqual(await runHistoryMigration(db, "production"), {
            ok: true,
            history: "preGitHubAssignmentVersion",
          });
          const upgraded = await readAccess(agent);
          assert.match(upgraded.assignmentVersion, /^[a-f0-9]{32}$/);
          const { assignmentVersion: backfilledVersion, ...rest } = upgraded;
          assert.deepEqual(rest, legacyAssignment);
          assert.deepEqual(await readAccess(nonDiscoveredAgent), configuredGit);

          // Reapplying migrations must preserve the backfilled version.
          assert.deepEqual(await runHistoryMigration(db, "production"), {
            ok: true,
            history: "completed",
          });
          assert.equal((await readAccess(agent)).assignmentVersion, backfilledVersion);

          await child.test("Controller clears the upgraded Agent cleanly", async (httpContext) => {
            const controller = await startController(httpContext, {
              databaseUrl: db.applicationUrl,
            });
            const config = await createConfiguration(controller, namespace);
            const agentPath = `/namespaces/${namespace}/agents/${agent}`;
            const read = await request(controller, "GET", agentPath);
            assert.equal(read.status, 200, JSON.stringify(read));
            assert.deepEqual(read.data.repositoryAccess, legacyAssignment);
            assert.equal(read.data.repositoryAssignmentVersion, backfilledVersion);

            const editing = await request(
              controller,
              "PATCH",
              `${agentPath}/sandbox-policy/networking/editing`,
              { enabled: false },
            );
            assert.equal(editing.status, 200, JSON.stringify(editing));
            assert.equal(editing.data.repositoryAssignmentVersion, backfilledVersion);
            assert.deepEqual(editing.data.repositoryAccess, legacyAssignment);

            const clearBody = {
              configurationId: config.id,
              repositoryAccess: { defaultProfile: "github-repository", repositories: [] },
            };
            const missingVersion = await request(controller, "PATCH", agentPath, clearBody);
            assert.equal(missingVersion.status, 409, JSON.stringify(missingVersion));
            assert.equal(missingVersion.error?.code, "RESOURCE_CONFLICT");
            assert.deepEqual(missingVersion.error.details, [
              { path: "/expectedRepositoryAssignmentVersion", code: "INVALID_VALUE" },
            ]);

            const cleared = await request(controller, "PATCH", agentPath, {
              ...clearBody,
              expectedRepositoryAssignmentVersion: editing.data.repositoryAssignmentVersion,
            });
            assert.equal(cleared.status, 200, JSON.stringify(cleared));
            assert.equal(cleared.data.repositoryAssignmentVersion, undefined);
            assert.deepEqual(cleared.data.repositoryAccess, clearBody.repositoryAccess);
            assert.deepEqual(await readAccess(agent), clearBody.repositoryAccess);
          });
        },
      ),
    );
    for (const [prefix, history] of histories) {
      const subtest = context.test(`populated canonical ${history}`, async (child) => {
        const db = await historyDatabase(child, fixture, "main", { prefix });
        const namespaceId = await seedCanonicalData(db, {
          preset: prefix >= 25,
          computeAdmission: prefix >= 55,
          // Execution labels were required from 0060 until 0153 removed them.
          executionAdmission: prefix >= 62 && prefix < 151,
          // 0072 requires settings on new rows; earlier prefixes retain their historical shape.
          harnessSettings: prefix >= 72,
        });
        if (history === "preRuntimeAudit") {
          // The audit migration replaces the action constraint. The existing
          // publication deny must survive the upgrade and the data comparison below.
          await db.app.query(
            `INSERT INTO occ.iam_restrictions (id, namespace_id, action, resource_kind, resource_id)
             VALUES ($1, $2, 'publish_plugins', 'namespace', $2)`,
            [`restriction-${randomUUID()}`, namespaceId],
          );
        }
        // Main still accepts direct Agent Repository bindings. The cutover
        // preserves the selected profiles in the canonical editable access.
        const legacySelections = [
          { repositoryRef: "service", profile: "git-read" },
          { repositoryRef: "website", profile: "git-write" },
        ];
        if (prefix === 94) {
          await db.app.query(
            "UPDATE occ.agents SET repository_bindings=$1::jsonb WHERE namespace_id=$2",
            [JSON.stringify(legacySelections), namespaceId],
          );
        }
        const configuredAccess = { defaultProfile: "git-read", repositories: legacySelections };
        const configuredAgent =
          history === "preRepositoryTokenSources"
            ? (
                await db.app.query(
                  "UPDATE occ.agents SET repository_access=$1::jsonb WHERE namespace_id=$2 RETURNING id",
                  [JSON.stringify(configuredAccess), namespaceId],
                )
              ).rows[0]
            : undefined;
        const receipts = await historyReceipts(db.migrator);
        const beforeTemplates = history === "preDirectTemplateCredentialSources";
        const beforeNetwork = history === "preSharedSandboxNetworkPolicy";
        const upgrade = async (policyVersion = 1) => {
          const before = await canonicalData(db);
          assert.deepEqual(await runHistoryMigration(db, "production", "--check"), {
            ok: true,
            history,
          });
          assert.deepEqual(await runHistoryMigration(db), { ok: true, history });
          if (history === "preNamespaceParticipantsRan") {
            // A populated predecessor has unknown participant history and must keep cleanup.
            const { rows } = await db.app.query(
              "SELECT participants_ran FROM occ.namespaces WHERE id = $1",
              [namespaceId],
            );
            assert.deepEqual(rows, [{ participants_ran: true }]);
          }
          if (prefix === 94) {
            const { rows } = await db.app.query(
              "SELECT repository_access FROM occ.agents WHERE namespace_id=$1",
              [namespaceId],
            );
            assert.deepEqual(rows, [
              {
                repository_access: { defaultProfile: "git-read", repositories: legacySelections },
              },
            ]);
          }
          const selectedRepositories =
            prefix === 94 || history === "preRepositoryTokenSources" ? 1 : 0;
          await assertCompletedHistory(db, receipts, selectedRepositories, policyVersion);
          // The network policy fixture contains several historical revisions.
          // It probes the runtime filter separately after the upgrade.
          if (!beforeNetwork) {
            await assertUpgradedRevisionReadable(db);
          }
          if (history === "preRepositoryTokenSources") {
            assert.ok(configuredAgent);
            // An Agent saved before PAT support must still expose its configured Git selections.
            const { PostgresPlatformState } =
              await import("../../packages/occ/src/state/postgres-state.ts");
            await withPool(db.applicationUrl, async (pool) => {
              const state = new PostgresPlatformState(pool);
              const saved = await state.read(({ agents }) =>
                agents.findAgent(namespaceId, configuredAgent.id),
              );
              assert.deepEqual(saved?.repositoryAccess, configuredAccess);
            });
          }
          assert.deepEqual(
            await canonicalData(db),
            upgradedCanonicalData(before, { backfillExecution: prefix < 60 }),
          );
          if (history === "preRuntimeAudit") {
            // Verify that the application can also deny access to the saved message.
            const result = await db.app.query(
              `INSERT INTO occ.iam_restrictions (id, namespace_id, action, resource_kind, resource_id)
               SELECT $1, namespace_id, 'read_audit_content', 'agent', id
               FROM occ.agents WHERE namespace_id = $2 RETURNING effect`,
              [`restriction-${randomUUID()}`, namespaceId],
            );
            assert.deepEqual(result.rows, [{ effect: "deny" }]);
          }
          // Upgrading an existing revision must never invent a recoverable first-deployment intent.
          const existingBindings = await db.app.query(
            "SELECT first_deployment_digest FROM occ.agent_revisions",
          );
          assert.ok(existingBindings.rows.length > 0);
          assert.ok(existingBindings.rows.every((row) => row.first_deployment_digest === null));
          await assertUpgradedAuthentication(db);
        };
        if (history === "preOAuthSourcePublication") {
          await assertOAuthSourcePublicationUpgrade(db, namespaceId, upgrade);
        } else if (
          history === "preOAuthModelProviders" ||
          history === "preModelProviderTemplates"
        ) {
          // The provider must keep the same Template, and existing keys must stay static.
          const providerId = `mpr_${randomUUID()}`;
          const before = await db.app.query(
            `WITH template AS (
               INSERT INTO occ.connection_templates
                 (id,display_name,current_version,created_at,static_key)
               VALUES ($1,'Inference',1,now(),true) RETURNING id
             ), version AS (
               INSERT INTO occ.static_key_template_versions (template_id,version,destinations,created_at)
               SELECT id,1,'[{"method":"POST","host":"models.example.test","port":443,"path":"/responses"}]',now()
               FROM template RETURNING template_id
             )
             INSERT INTO occ.model_providers (id,display_name,base_url,protocol,models,connection_template_id,discovery)
             SELECT $2,'Team','https://models.example.test','openai-responses','[]',template_id,'all'
             FROM version RETURNING *`,
            [`ctp_${randomUUID()}`, providerId],
          );
          await upgrade();
          const after = await db.app.query(
            `SELECT p.*, t.connection_template_id, c.mode FROM occ.model_providers p
             JOIN occ.model_provider_templates t ON t.model_provider_id = p.id
             JOIN occ.connection_templates c ON c.id = t.connection_template_id
             WHERE p.id = $1 AND c.current_static_version = 1`,
            [providerId],
          );
          assert.deepEqual(after.rows, [{ ...before.rows[0], mode: "static" }]);
          // Sharing a destination format must not permit changing how a key is issued.
          await assert.rejects(
            db.migrator.query(
              "UPDATE occ.connection_templates SET mode='gcp-workload-identity' WHERE id=$1",
              [before.rows[0].connection_template_id],
            ),
            { code: "23514" },
          );
        } else if (!beforeTemplates && !beforeNetwork) {
          await upgrade();
        }
        if (history === "preHumanAuthenticationResults") {
          await assertSignInResultStorage(db.app);
        }
        if (history === "preGitHubDiscovery") {
          // The upgrade gives the existing Installation a review version.
          // Reapplying migrations must keep a pending administrator review valid.
          const readVersion = async () =>
            (await db.app.query("SELECT github_policy_version FROM occ.installation")).rows[0]
              .github_policy_version;
          const version = await readVersion();
          assert.equal(typeof version, "string");
          assert.deepEqual(await runHistoryMigration(db), { ok: true, history: "completed" });
          assert.equal(await readVersion(), version);
        }
        if (history === "preGatewayManagedMode") {
          await db.app.query(
            `INSERT INTO occ.agent_revisions
               (id, namespace_id, agent_id, revision_number, backend_id, admitted_spec, admitted_at)
             SELECT $1, namespace_id, agent_id, revision_number + 1, backend_id,
               jsonb_set(admitted_spec - 'execution_admission', '{harness}', (admitted_spec->'harness') || '{"overrides":{},"configuration":{}}'::jsonb), now()
             FROM occ.agent_revisions`,
            [`rev_${randomUUID()}`],
          );
          assert.deepEqual(
            (
              await db.app.query(
                `SELECT a.gateway_managed_mode AS desired, r.gateway_managed_mode AS admitted
                 FROM occ.agents a JOIN occ.agent_revisions r
                   ON r.namespace_id = a.namespace_id AND r.agent_id = a.id ORDER BY r.revision_number`,
              )
            ).rows,
            [
              { desired: true, admitted: false },
              { desired: true, admitted: true },
            ],
          );
        }
        if (prefix === 59) {
          const upgradedReceipts = await historyReceipts(db.migrator);
          const sessions = await db.app.query("SELECT count(*)::integer AS count FROM occ.session");
          child.diagnostic(
            JSON.stringify({
              scenario: "previous-schema-upgrade",
              oldReceipts: receipts.length,
              newReceipts: upgradedReceipts.length,
              retainedSessions: sessions.rows[0].count,
              preservedStoredRows: true,
            }),
          );
        }
        // Main's existing IAM DELETE compatibility grant belongs to its later controlled-writer transition.
        assert.equal(
          (
            await db.app.query(
              "SELECT has_table_privilege(current_user,'occ.iam_access_bindings','DELETE') AS allowed",
            )
          ).rows[0].allowed,
          true,
        );
        if (history === "preCredentialDeploymentBindings" || beforeTemplates || beforeNetwork) {
          // An app-role writer can bypass OCC. A valid broader network allowance must still
          // cover every injected request, and a model binding alone cannot authorize repository access.
          const original = (
            await db.app.query(
              "SELECT id,agent_id,admitted_spec FROM occ.agent_revisions WHERE namespace_id=$1 ORDER BY revision_number LIMIT 1",
              [namespaceId],
            )
          ).rows[0];
          const sourceId = `cs_${randomUUID()}`;
          const instanceId = randomUUID();
          const source = { sourceId, sourceType: "static", tokenServiceInstanceId: instanceId };
          await db.app.query(
            `INSERT INTO occ.token_service_instances(installation_id,id,driver_id,store_identity)
             SELECT id,$1,'fixture-token-service','fixture-store' FROM occ.installation`,
            [instanceId],
          );
          await db.app.query(
            `INSERT INTO occ.credential_sources
             (id,namespace_id,name,type,config,${beforeTemplates ? "owner_capability," : ""}token_service_instance_id,
              state,created_at)
             VALUES($1,$2,'Model key','static','{"provider_preset":"openai"}',
                    ${beforeTemplates ? "'token_service'," : ""}$3,'ready',now())`,
            [sourceId, namespaceId, instanceId],
          );
          await db.app.query(
            "UPDATE occ.agents SET harness_auth=$1::jsonb,credential_sources=$2::jsonb WHERE id=$3",
            [
              JSON.stringify({ method: "credential_source", sourceId }),
              JSON.stringify([{ sourceId }]),
              original.agent_id,
            ],
          );
          const request = {
            binary: "/usr/bin/model-client",
            host: "api.openai.com",
            ports: [{ from: 442, to: 444 }],
            requestPolicy: { type: "http", method: "POST", path: "/v1/responses" },
          };
          const spec = {
            configuration_id: original.admitted_spec.configuration_id,
            configuration_generation: original.admitted_spec.configuration_generation,
            configuration_kind: original.admitted_spec.configuration_kind,
            draft_spec: original.admitted_spec.draft_spec,
            harness: original.admitted_spec.harness,
            compute: original.admitted_spec.compute,
            sandbox_driver_id: "sandbox",
            harness_auth: { method: "credential_source", sourceId },
            credential_sources: [source],
            credential_deployment: {
              driver: {
                id: "sandbox",
                implementation: "openshell",
                configurationId: "a".repeat(64),
              },
              proxyDriverId: "staged-proxy",
              networkAccessPolicy: {
                allowed: [400, 443].map((from, index) => ({
                  ...request,
                  host: "*.openai.com",
                  ports: [{ from, to: index === 0 ? 442 : 500 }],
                  requestPolicy: { type: "http", method: "POST", path: "/v1/**" },
                })),
              },
              bindings: [
                {
                  bindingRef: "model",
                  sourceRef: { kind: "credential_source", namespaceId, id: sourceId },
                  consumer: { kind: "model", providerId: "openai" },
                  projection: { environment: "OPENAI_API_KEY" },
                  injectionPolicy: {
                    allowedRequests: [{ ...request, presentation: { header: "authorization" } }],
                  },
                },
              ],
            },
          };
          const insert = (value, number) =>
            db.app.query(
              `INSERT INTO occ.agent_revisions
               (id,namespace_id,agent_id,revision_number,backend_id,admitted_spec,admitted_at)
               SELECT $1,namespace_id,agent_id,$2,backend_id,$3::jsonb,now()
               FROM occ.agent_revisions WHERE id=$4`,
              [`rev_${randomUUID()}`, number, JSON.stringify(value), original.id],
            );
          if (beforeTemplates) {
            await assertDirectTemplateCredentialSourcesUpgrade(
              db,
              namespaceId,
              original,
              sourceId,
              instanceId,
              spec,
              insert,
              upgrade,
            );
            return;
          }
          if (beforeNetwork) {
            await assertSandboxPolicyUpgrade(
              child,
              db,
              namespaceId,
              original,
              spec,
              insert,
              upgrade,
            );
            return;
          }
          await insert(spec, 2);
          // Canonical escaped UTF-8 and spaces remain valid wire-path segments.
          const escapedPath = structuredClone(spec);
          escapedPath.credential_deployment.bindings[0].injectionPolicy.allowedRequests[0].requestPolicy.path =
            "/v1/caf%C3%A9%20responses";
          escapedPath.credential_deployment.networkAccessPolicy.allowed.push({
            binary: request.binary,
            host: "*.openai.com",
            ports: [{ from: 600, to: 600 }],
          });
          await insert(escapedPath, 3);
          // The Worker requires an admitted Sandbox, and runtime policy validation refuses
          // dot segments, normalized Unicode dots, escaped punctuation, and invalid UTF-8.
          const missingSandbox = structuredClone(spec);
          delete missingSandbox.sandbox_driver_id;
          await assert.rejects(insert(missingSandbox, 4), {
            code: "23514",
            constraint: "agent_revisions_credential_deployment",
          });
          await assert.rejects(insert({ ...spec, sandbox_driver_id: " " }, 4), {
            code: "23514",
          });
          for (const path of [
            "/v1/../responses",
            "/v1/%EF%BC%8E/responses",
            "/v1/%2E/responses",
            "/v1/%C3/responses",
          ]) {
            const malformedPath = structuredClone(spec);
            malformedPath.credential_deployment.bindings[0].injectionPolicy.allowedRequests[0].requestPolicy.path =
              path;
            await assert.rejects(insert(malformedPath, 4), {
              code: "23514",
              constraint: "agent_revisions_credential_deployment",
            });
          }
          // Keep injection coverage intact so these refusals distinguish malformed match shape.
          for (const binary of ["/app/../model-client", "/app//model-client", "/app/"]) {
            const malformedBinary = structuredClone(spec);
            for (const allowed of malformedBinary.credential_deployment.networkAccessPolicy
              .allowed) {
              allowed.binary = binary;
            }
            malformedBinary.credential_deployment.bindings[0].injectionPolicy.allowedRequests[0].binary =
              binary;
            await assert.rejects(insert(malformedBinary, 4), {
              code: "23514",
              constraint: "agent_revisions_credential_deployment",
            });
          }
          const malformedHost = structuredClone(spec);
          for (const allowed of malformedHost.credential_deployment.networkAccessPolicy.allowed) {
            allowed.host = "api..openai.com";
          }
          malformedHost.credential_deployment.bindings[0].injectionPolicy.allowedRequests[0].host =
            "api..openai.com";
          await assert.rejects(insert(malformedHost, 4), {
            code: "23514",
            constraint: "agent_revisions_credential_deployment",
          });
          // A raw allowance overlapping an HTTP allowance would weaken its request restriction.
          const mixedSelectors = structuredClone(spec);
          const { binary, host, ports } =
            mixedSelectors.credential_deployment.networkAccessPolicy.allowed[0];
          mixedSelectors.credential_deployment.networkAccessPolicy.allowed.push({
            binary,
            host,
            ports,
          });
          await assert.rejects(insert(mixedSelectors, 4), {
            code: "23514",
            constraint: "agent_revisions_credential_deployment",
          });
          // The app role cannot insert a revision without its exact durable delivery owner.
          const malformedOwner = structuredClone(spec);
          malformedOwner.credential_deployment.driver.configurationId = "not-a-digest";
          await assert.rejects(insert(malformedOwner, 4), {
            code: "23514",
            constraint: "agent_revisions_credential_deployment",
          });
          const uncovered = structuredClone(spec);
          uncovered.credential_deployment.bindings[0].injectionPolicy.allowedRequests[0].host =
            "unapproved.example.test";
          await assert.rejects(insert(uncovered, 4), {
            code: "23514",
            constraint: "agent_revisions_credential_deployment",
          });
          const repository = {
            driver: { id: "repo", implementation: "github" },
            deadlineWallMs: 1,
            bindings: [
              {
                repositoryRef: "repo",
                profile: "git-write",
                backendId: "github",
                grant: { providerInstanceId: "github", repositoryId: "repo", grantId: "grant" },
              },
            ],
          };
          assert.equal(
            (
              await db.app.query(
                "SELECT occ.repository_credentials_are_valid($1::jsonb) AS valid",
                [JSON.stringify(repository)],
              )
            ).rows[0].valid,
            true,
          );
          await assert.rejects(insert({ ...spec, repository_credentials: repository }, 4), {
            code: "23514",
            constraint: "agent_revisions_credential_deployment",
          });
          await assertDeploymentBinaries(spec, insert);
        }
      });
      subtests.push(subtest);
    }
    await Promise.all(subtests);
  },
);

test(
  "Credential cutover preserves an existing backend-owned TokenService Source",
  requiresHistoryPostgres,
  async (context) => {
    const fixture = await migrationHistoryFixture();
    const db = await historyDatabase(context, fixture, "backend_source_cutover", { prefix: 94 });
    const installationId = `ins_${randomUUID()}`;
    const namespaceId = `ns_${randomUUID()}`;
    const instanceId = randomUUID();
    const sourceId = `cs_${randomUUID()}`;
    const backendRef = { workspaceId: "fixture-workspace", providerId: "fixture-provider" };
    await db.app.query(
      "INSERT INTO occ.installation(id,name,created_at) VALUES($1,'Migration fixture',now())",
      [installationId],
    );
    await db.app.query(
      "INSERT INTO occ.namespaces(id,name,status,created_at) VALUES($1,'Migration fixture','ready',now())",
      [namespaceId],
    );
    await db.app.query(
      `INSERT INTO occ.token_service_instances(installation_id,id,driver_id,store_identity)
       VALUES($1,$2,'openshell-token-service','fixture-store')`,
      [installationId, instanceId],
    );
    // A Source enrolled on main already pins the selected native custody backend.
    await db.app.query(
      `INSERT INTO occ.credential_sources
         (id,namespace_id,name,type,config,owner_capability,state,created_at,token_service_instance_id,backend_ref)
       VALUES($1,$2,'Native static Source','static','{}','token_service','ready',now(),$3,$4::jsonb)`,
      [sourceId, namespaceId, instanceId, JSON.stringify(backendRef)],
    );
    const readSource = async () =>
      (
        await db.app.query(
          `SELECT id,namespace_id,name,type,config,state,created_at,
                  token_service_instance_id,backend_ref FROM occ.credential_sources WHERE id=$1`,
          [sourceId],
        )
      ).rows[0];
    const before = await readSource();
    assert.deepEqual(await runHistoryCommand(db, "production"), {
      ok: true,
      history: "preTokenServiceCredentialSources",
    });
    assert.deepEqual(await readSource(), before);
    assert.deepEqual(await runHistoryCommand(db, "production", "--require-current"), {
      ok: true,
      history: "completed",
    });
    // The main-owned immutable reference still rejects a privileged row mutation.
    await assert.rejects(
      db.migrator.query("UPDATE occ.credential_sources SET backend_ref=$1::jsonb WHERE id=$2", [
        JSON.stringify({ workspaceId: "other-workspace", providerId: "other-provider" }),
        sourceId,
      ]),
      { code: "55000" },
    );
    assert.deepEqual(await readSource(), before);
  },
);

/** @param {pg.Client} client @param {string} instanceId */
async function insertConfidentialOAuthClient(client, instanceId) {
  const confidentialId = `ccr_${randomUUID()}`;
  await client.query(
    `INSERT INTO occ.oauth_clients(id,kind,display_name,issuer,client_id,token_url,token_endpoint_auth_method,token_service_instance_id,created_at)
     VALUES($1,'oauth2','Confidential','https://accounts.google.com','confidential','https://oauth2.googleapis.com/token','client_secret_post',$2,now())`,
    [confidentialId, instanceId],
  );
  return confidentialId;
}

test(
  "OAuth endpoint authority preflight refuses retained consent and template-backed Sources independently",
  requiresHistoryPostgres,
  async (context) => {
    const fixture = await migrationHistoryFixture();
    const db = await historyDatabase(context, fixture, "oauth_preflight", { prefix: 96 });
    const installationId = `ins_${randomUUID()}`;
    const namespaceId = `ns_${randomUUID()}`;
    const actorId = `usr_${randomUUID()}`;
    const instanceId = randomUUID();
    const clientId = `ccr_${randomUUID()}`;
    const stateId = createHash("sha256").update(randomUUID()).digest("hex");
    const sourceId = `cs_${randomUUID()}`;
    await db.app.query(
      "INSERT INTO occ.installation(id,name,created_at) VALUES($1,'OAuth fixture',now())",
      [installationId],
    );
    await db.app.query(
      "INSERT INTO occ.namespaces(id,name,status,created_at) VALUES($1,'OAuth fixture','ready',now())",
      [namespaceId],
    );
    await db.app.query(
      "INSERT INTO occ.iam_identities(id,kind,issuer,subject) VALUES($1,'principal','migration-fixture',$1)",
      [actorId],
    );
    await db.app.query(
      "INSERT INTO occ.token_service_instances(installation_id,id,driver_id,store_identity) VALUES($1,$2,'occ','fixture')",
      [installationId, instanceId],
    );
    const template = (
      await db.app.query(
        `SELECT t.id,v.version,v.issuer,v.token_url,v.revocation_url,v.scopes
         FROM occ.connection_templates t JOIN occ.oauth_connection_template_versions v
           ON v.template_id=t.id AND v.version=t.current_oauth_version
         WHERE t.namespace_id IS NULL AND t.display_name='Google OAuth'`,
      )
    ).rows[0];
    await db.app.query(
      `INSERT INTO occ.oauth_clients(id,kind,display_name,issuer,client_id,token_url,revocation_url,token_endpoint_auth_method,created_at)
       VALUES($1,'oauth2','Public',$2,'public',$3,$4,'none',now())`,
      [clientId, template.issuer, template.token_url, template.revocation_url],
    );

    const before = await historySnapshot(db);
    const refused = { ok: false, code: "MIGRATION_OAUTH_CONNECTIONS_PENDING" };
    // Even expired consent blocks 0097 until the old release removes the row.
    await db.app.query(
      `INSERT INTO occ.authentication_states(id,kind,namespace_id,actor_id,expires_at,created_at,
         connection_template_id,connection_template_version,oauth_client_id,binding)
       VALUES($1,'oauth_connection',$2,$3,now()-interval '1 minute',now()-interval '11 minutes',$4,$5,$6,$7::jsonb)`,
      [
        stateId,
        namespaceId,
        actorId,
        template.id,
        template.version,
        clientId,
        JSON.stringify({
          pkceVerifier: createHash("sha256").update(randomUUID()).digest("base64url"),
          selectedScopes: template.scopes,
          issuerRequired: false,
          sessionId: randomUUID(),
          redirectUri: "https://occ-connections.test/oauth/callback",
        }),
      ],
    );
    assert.deepEqual(
      await runHistoryCommand(
        db,
        "production",
        "--check-for-installation",
        /retained OAuth consent/u,
        installationId,
      ),
      refused,
    );
    assert.deepEqual(await historySnapshot(db), before);
    const consent = await db.app.query("DELETE FROM occ.authentication_states WHERE id=$1", [
      stateId,
    ]);
    assert.equal(consent.rowCount, 1, "Preflight must leave consent in place.");

    // A Source can outlive the consent that created it.
    await db.app.query(
      `INSERT INTO occ.credential_sources
         (id,namespace_id,name,type,config,state,created_at,owner_capability,token_service_instance_id,
          connection_template_id,oauth_consent_version,oauth_client_id,oauth_provenance,
          oauth_owner_principal_id,oauth_requested_scopes,oauth_granted_scopes)
       VALUES($1,$2,'Connection','oauth2-refresh-token','{}','ready',now(),'token_service',$3,
              $4,$5,$6,'connection_template',$7,$8::text[],$8::text[])`,
      [
        sourceId,
        namespaceId,
        instanceId,
        template.id,
        template.version,
        clientId,
        actorId,
        template.scopes,
      ],
    );
    assert.deepEqual(
      await runHistoryCommand(db, "production", "--check", /template-backed OAuth Sources/u),
      refused,
    );
    // With both blockers present, report the Source first, as the shipped migration does.
    const confidentialId = await insertConfidentialOAuthClient(db.app, instanceId);
    assert.deepEqual(
      await runHistoryCommand(db, "production", "--check", /template-backed OAuth Sources/u),
      refused,
    );
    assert.deepEqual(
      await runHistoryMigration(db, "production", undefined, undefined, (error) => {
        assert.ok(error instanceof Error);
        const failure = error.cause ?? error;
        assert.ok(failure instanceof Error && "code" in failure);
        assert.equal(failure.code, "55000");
        assert.match(failure.message, /Retire Template-backed OAuth Sources and pending consent/u);
      }),
      { ok: false, code: "MIGRATION_FAILED" },
    );
    assert.deepEqual(await historySnapshot(db), before);
    const source = await db.app.query("DELETE FROM occ.credential_sources WHERE id=$1", [sourceId]);
    assert.equal(source.rowCount, 1, "Preflight and failed apply must leave the Source in place.");

    // The public Client alone is safe to upgrade.
    await db.app.query("DELETE FROM occ.oauth_clients WHERE id=$1", [confidentialId]);
    assert.deepEqual(await runHistoryCommand(db, "production", "--check"), {
      ok: true,
      history: "preOAuthEndpointAuthority",
    });
  },
);

test(
  "OAuth endpoint authority refuses confidential Client custody before dropping its address",
  requiresHistoryPostgres,
  async (context) => {
    const fixture = await migrationHistoryFixture();
    const db = await historyDatabase(context, fixture, "oauth_endpoint_authority", { prefix: 96 });
    const installationId = `ins_${randomUUID()}`;
    const namespaceId = `ns_${randomUUID()}`;
    const instanceId = randomUUID();
    await db.app.query(
      "INSERT INTO occ.installation(id,name,created_at) VALUES($1,'OAuth fixture',now())",
      [installationId],
    );
    await db.app.query(
      "INSERT INTO occ.namespaces(id,name,status,created_at) VALUES($1,'OAuth fixture','ready',now())",
      [namespaceId],
    );
    await db.app.query(
      "INSERT INTO occ.token_service_instances(installation_id,id,driver_id,store_identity) VALUES($1,$2,'occ','fixture')",
      [installationId, instanceId],
    );
    const confidentialId = await insertConfidentialOAuthClient(db.app, instanceId);
    const publicId = `ccr_${randomUUID()}`;
    await db.app.query(
      `INSERT INTO occ.oauth_clients(id,kind,display_name,issuer,client_id,token_url,token_endpoint_auth_method,created_at)
       VALUES($1,'oauth2','Public','https://accounts.google.com','public','https://oauth2.googleapis.com/token','none',now())`,
      [publicId],
    );
    const before = await historySnapshot(db);
    // Both upgrade paths must refuse while the installed release can still clean up.
    const checks = /** @type {const} */ ([
      ["--check", undefined],
      ["--check-for-installation", installationId],
    ]);
    for (const [flag, owner] of checks) {
      assert.deepEqual(
        await runHistoryCommand(db, "production", flag, /complete private-material cleanup/, owner),
        { ok: false, code: "MIGRATION_OAUTH_CLIENT_CLEANUP_REQUIRED" },
      );
    }
    assert.deepEqual(await historySnapshot(db), before);
    assert.deepEqual(
      await runHistoryMigration(db, "production", undefined, undefined, (error) => {
        const failure = error.cause ?? error;
        assert.equal(failure.code, "55000");
        assert.match(failure.message, /complete private-material cleanup/);
      }),
      { ok: false, code: "MIGRATION_FAILED" },
    );
    assert.deepEqual(await historySnapshot(db), before);
    assert.deepEqual(
      (await db.app.query("SELECT token_url FROM occ.oauth_clients WHERE id=$1", [confidentialId]))
        .rows,
      [{ token_url: "https://oauth2.googleapis.com/token" }],
    );

    // Simulate the old release completing private-material cleanup before removing the row.
    await db.app.query("DELETE FROM occ.oauth_clients WHERE id=$1", [confidentialId]);
    for (const [flag, owner] of checks) {
      assert.deepEqual(await runHistoryCommand(db, "production", flag, undefined, owner), {
        ok: true,
        history: "preOAuthEndpointAuthority",
      });
    }
    assert.deepEqual(await historySnapshot(db), before);
    assert.deepEqual(await runHistoryMigration(db, "production"), {
      ok: true,
      history: "preOAuthEndpointAuthority",
    });
    const starter = (
      await db.app.query(
        "SELECT t.id,t.mode,v.callback_path FROM occ.connection_templates t JOIN occ.oauth_connection_template_versions v ON v.template_id=t.id AND v.version=t.current_oauth_version WHERE t.display_name='Google OAuth'",
      )
    ).rows[0];
    assert.equal(starter.mode, "oauth");
    assert.equal(starter.callback_path, null);
    const matches = async (version) =>
      (
        await db.app.query("SELECT occ.oauth_client_matches_template($1,$2,$3,$4) AS matches", [
          namespaceId,
          starter.id,
          version,
          publicId,
        ])
      ).rows[0].matches;
    assert.equal(await matches(1), false, "the seeded version remains unverified");
    await db.app.query(
      `INSERT INTO occ.oauth_connection_template_versions(template_id,version,issuer,mode,authorization_url,token_url,revocation_url,scopes,authorization_parameters,destinations,observed_metadata,callback_path,created_at)
       SELECT template_id,2,issuer,mode,authorization_url,token_url,revocation_url,scopes,authorization_parameters,destinations,observed_metadata,'/oauth/callback/Xhul5EOFX0P5wrIuAh8-IA',now()
       FROM occ.oauth_connection_template_versions WHERE template_id=$1 AND version=1`,
      [starter.id],
    );
    assert.equal(
      await matches(2),
      false,
      "a new version cannot authorize a URL on a legacy client",
    );
    assert.deepEqual(
      (
        await db.migrator.query(
          "SELECT column_name FROM information_schema.columns WHERE table_schema='occ' AND table_name='oauth_clients' AND column_name IN ('token_url','revocation_url')",
        )
      ).rows,
      [],
    );
  },
);

test(
  "OAuth callback migration expires pending consent and retires existing Template grants",
  requiresHistoryPostgres,
  async (context) => {
    const fixture = await migrationHistoryFixture();
    const db = await historyDatabase(context, fixture, "oauth_client_urls", { prefix: 106 });
    await assertOAuthTemplateUpgrade(db, async () => {
      assert.deepEqual(await runHistoryMigration(db, "production"), {
        ok: true,
        history: "preOAuthClientTokenUrls",
      });
    });
  },
);

test(
  "ServiceAccount Source migration preserves issued PATs and retires manual associations",
  requiresHistoryPostgres,
  async (context) => {
    const fixture = await migrationHistoryFixture();
    const db = await historyDatabase(context, fixture, "service_account_source", { prefix: 118 });
    const installationId = `ins_${randomUUID()}`;
    const namespaceId = `ns_${randomUUID()}`;
    const instanceId = randomUUID();
    const sourceId = `cs_${randomUUID()}`;
    const issuedId = `sa_${randomUUID()}`;
    const manualId = `sa_${randomUUID()}`;
    await db.app.query(
      "INSERT INTO occ.installation(id,name,created_at) VALUES($1,'Account fixture',now())",
      [installationId],
    );
    await db.app.query(
      "INSERT INTO occ.namespaces(id,name,status,created_at) VALUES($1,'Account owner','ready',now())",
      [namespaceId],
    );
    await db.app.query(
      "INSERT INTO occ.token_service_instances(installation_id,id,driver_id,store_identity) VALUES($1,$2,'occ-token-service','account-store')",
      [installationId, instanceId],
    );
    await db.app.query(
      `INSERT INTO occ.credential_sources(id,namespace_id,name,type,config,owner_capability,state,created_at,token_service_instance_id) VALUES($1,$2,'Issued Source','static','{"provider_preset":"codex-pat"}','token_service','ready',now(),$3)`,
      [sourceId, namespaceId, instanceId],
    );
    await db.app.query(
      `INSERT INTO occ.service_accounts(id,namespace_id,name,credential) VALUES($1,$3,'Issued',$4::jsonb),($2,$3,'Manual',$5::jsonb)`,
      [
        issuedId,
        manualId,
        namespaceId,
        JSON.stringify({ kind: "access_token", sourceId }),
        JSON.stringify({ kind: "api_key", secretRef: { name: "manual-provider", key: "value" } }),
      ],
    );

    assert.deepEqual(await runHistoryCommand(db, "production"), {
      ok: true,
      history: "preServiceAccountSource",
    });
    assert.deepEqual(
      (
        await db.app.query(
          "SELECT id,credential_source_id FROM occ.service_accounts WHERE namespace_id=$1 ORDER BY name",
          [namespaceId],
        )
      ).rows,
      [
        { id: issuedId, credential_source_id: sourceId },
        { id: manualId, credential_source_id: null },
      ],
    );
    assert.equal(
      (await db.app.query("SELECT id FROM occ.credential_sources WHERE id=$1", [sourceId]))
        .rowCount,
      1,
    );
    // A same-Namespace Source can pass the foreign key and still be ineligible for PAT issuance.
    const otherId = `cs_${randomUUID()}`;
    await db.app.query(
      `INSERT INTO occ.credential_sources(id,namespace_id,name,type,config,state,created_at,token_service_instance_id)
       VALUES($1,$2,'Model Source','static','{"provider_preset":"openai"}','ready',now(),$3)`,
      [otherId, namespaceId, instanceId],
    );
    await assert.rejects(
      db.app.query("UPDATE occ.service_accounts SET credential_source_id=$1 WHERE id=$2", [
        otherId,
        manualId,
      ]),
      { code: "23514", constraint: "service_accounts_issued_source_valid" },
    );
  },
);

test(
  "Namespace GitHub App Clients enforce Source ownership after upgrading 0095",
  requiresHistoryPostgres,
  async (context) => {
    const fixture = await migrationHistoryFixture();
    const db = await historyDatabase(context, fixture, "github_app_scope", { prefix: 95 });
    const installationId = `ins_${randomUUID()}`;
    const namespaceId = `ns_${randomUUID()}`;
    const otherNamespaceId = `ns_${randomUUID()}`;
    const instanceId = randomUUID();
    const globalClientId = `ccr_${randomUUID()}`;
    const namespaceClientId = `ccr_${randomUUID()}`;
    const appId = "10001";
    const scope = {
      appId,
      installationId: "20001",
      repositories: [{ repositoryId: "30001", repository: "example/repository" }],
      permissions: { metadata: "read", contents: "read" },
    };
    await db.app.query(
      "INSERT INTO occ.installation(id,name,created_at) VALUES($1,'GitHub fixture',now())",
      [installationId],
    );
    await db.app.query(
      `INSERT INTO occ.namespaces(id,name,status,created_at)
       VALUES($1,'GitHub owner','ready',now()),($2,'Other owner','ready',now())`,
      [namespaceId, otherNamespaceId],
    );
    await db.app.query(
      `INSERT INTO occ.token_service_instances(installation_id,id,driver_id,store_identity)
       VALUES($1,$2,'occ-token-service','fixture-store')`,
      [installationId, instanceId],
    );
    const insertClient = (id, owner) =>
      db.app.query(
        `INSERT INTO occ.oauth_clients
           (id,kind,namespace_id,display_name,app_id,token_service_instance_id,created_at)
         VALUES($1,'github-app',$2,'GitHub App',$3,$4,now())`,
        [id, owner, appId, instanceId],
      );
    const insertSource = (owner, clientId, historical = false) =>
      db.app.query(
        `INSERT INTO occ.credential_sources
           (id,namespace_id,name,type,config,${historical ? "owner_capability," : ""}state,created_at,
            token_service_instance_id,github_app_client_id,github_app_scope)
         VALUES($1,$2,'GitHub Source','github-app-installation','{}',${historical ? "'token_service'," : ""}'ready',
                now(),$3,$4,$5::jsonb)
         RETURNING id,namespace_id,github_app_client_id,github_app_scope`,
        [`cs_${randomUUID()}`, owner, instanceId, clientId, JSON.stringify(scope)],
      );

    // A real 0095 database has an Installation Client and a Source already using it.
    await insertClient(globalClientId, null);
    const retained = (await insertSource(otherNamespaceId, globalClientId, true)).rows[0];
    await assert.rejects(insertClient(namespaceClientId, namespaceId), {
      code: "23514",
      constraint: "oauth_clients_kind_shape",
    });
    const previous = await historyReceipts(db.migrator);
    // 0095 is the first schema with TokenService custody for confidential Clients.
    // The same instance can own a GitHub App, which must survive 0097.
    const confidentialId = await insertConfidentialOAuthClient(db.app, instanceId);
    assert.deepEqual(
      await runHistoryCommand(db, "production", "--check", /complete private-material cleanup/),
      { ok: false, code: "MIGRATION_OAUTH_CLIENT_CLEANUP_REQUIRED" },
    );
    await db.app.query("DELETE FROM occ.oauth_clients WHERE id=$1", [confidentialId]);
    assert.deepEqual(await runHistoryCommand(db, "production", "--check"), {
      ok: true,
      history: "preNamespaceGitHubAppClients",
    });
    assert.deepEqual(await runHistoryCommand(db, "production"), {
      ok: true,
      history: "preNamespaceGitHubAppClients",
    });
    await assertCompletedHistory(db, previous);

    assert.deepEqual(
      (
        await db.app.query(
          `SELECT id,namespace_id,github_app_client_id,github_app_scope
           FROM occ.credential_sources WHERE id=$1`,
          [retained.id],
        )
      ).rows,
      [retained],
    );
    await insertClient(namespaceClientId, namespaceId);
    // Both Clients have the same App ID and TokenService owner. Only the Namespace differs.
    await assert.rejects(insertSource(otherNamespaceId, namespaceClientId), {
      code: "23514",
      message: "Git Source requires a ready GitHub App client",
    });
    const scoped = (await insertSource(namespaceId, namespaceClientId)).rows[0];
    assert.equal(scoped.namespace_id, namespaceId);
    assert.equal(scoped.github_app_client_id, namespaceClientId);

    // The app may retire a Source but cannot rehome it or repoint it at another Client.
    assert.equal(
      (
        await db.app.query("UPDATE occ.credential_sources SET state='deleting' WHERE id=$1", [
          scoped.id,
        ])
      ).rowCount,
      1,
    );
    await assert.rejects(
      db.app.query("UPDATE occ.oauth_clients SET namespace_id=$1 WHERE id=$2", [
        otherNamespaceId,
        namespaceClientId,
      ]),
      { code: "42501" },
    );
    await assert.rejects(
      db.app.query("UPDATE occ.credential_sources SET github_app_client_id=$1 WHERE id=$2", [
        globalClientId,
        scoped.id,
      ]),
      { code: "42501" },
    );
  },
);

test(
  "Migration 0105 narrows broad GitHub App Sources and active native prepared Git families",
  requiresHistoryPostgres,
  async (context) => {
    const fixture = await migrationHistoryFixture();
    const db = await historyDatabase(context, fixture, "narrow_github_scopes", { prefix: 104 });
    const namespaceId = await seedCanonicalData(db, {
      preset: true,
      computeAdmission: true,
      executionAdmission: true,
      harnessSettings: true,
    });
    const installationId = (await db.app.query("SELECT id FROM occ.installation")).rows[0].id;
    const baseAgent = (
      await db.app.query(
        "SELECT id, configuration_id FROM occ.agents WHERE namespace_id=$1 LIMIT 1",
        [namespaceId],
      )
    ).rows[0];
    const baseRev = (
      await db.app.query(
        "SELECT admitted_spec FROM occ.agent_revisions WHERE agent_id=$1 LIMIT 1",
        [baseAgent.id],
      )
    ).rows[0];
    const instanceId = randomUUID();
    const clientId = `ccr_${randomUUID()}`;
    const appId = "10001";
    const installationGitHubId = "20001";
    await db.app.query(
      `INSERT INTO occ.token_service_instances(installation_id,id,driver_id,store_identity)
       VALUES($1,$2,'occ','fixture-store')`,
      [installationId, instanceId],
    );
    await db.app.query(
      `INSERT INTO occ.oauth_clients
         (id,kind,namespace_id,display_name,app_id,token_service_instance_id,created_at)
       VALUES($1,'github-app',$2,'GitHub App',$3,$4,now())`,
      [clientId, namespaceId, appId, instanceId],
    );

    // Seed three TokenService GitHub App Sources: broad Write, broad Read-only, and already-narrowed.
    const insertGitSource = async (name, permissions) => {
      const id = `cs_${randomUUID()}`;
      const scope = {
        appId,
        installationId: installationGitHubId,
        repositories: [{ repositoryId: "30001", repository: "example/repo-a" }],
        permissions,
      };
      await db.app.query(
        `INSERT INTO occ.credential_sources
           (id,namespace_id,name,type,config,owner_capability,state,created_at,
            token_service_instance_id,github_app_client_id,github_app_scope)
         VALUES($1,$2,$3,'github-app-installation','{}','token_service','ready',
                now(),$4,$5,$6::jsonb)`,
        [id, namespaceId, name, instanceId, clientId, JSON.stringify(scope)],
      );
      return id;
    };
    const broadWriteSourceId = await insertGitSource("Broad Write Source", {
      metadata: "read",
      contents: "write",
      pull_requests: "write",
      workflows: "write",
      issues: "read",
      actions: "read",
    });
    const broadReadSourceId = await insertGitSource("Broad Read Source", {
      metadata: "read",
      contents: "read",
      pull_requests: "read",
      workflows: "write",
      issues: "read",
    });
    const alreadyNarrowedSourceId = await insertGitSource("Narrowed Source", {
      metadata: "read",
      contents: "write",
    });

    // Seed active native v9 prepared Git families + current attempts across narrowing cases.
    const seedNativeFamily = async ({ label, repos, grants, permissions }) => {
      const agentId = `agt_${randomUUID()}`;
      const servicePrincipalId = `sp_${randomUUID()}`;
      const revisionId = `rev_${randomUUID()}`;
      const admissionId = randomUUID();
      const sourceId = `repository-git:${admissionId}`;
      const attemptId = randomUUID();
      const driver = {
        id: "openshell",
        implementation: "openshell",
        configurationId: "a".repeat(64),
      };
      const bindings = repos.map(({ repositoryId, repositoryRef }, idx) => ({
        repositoryRef,
        backendId: "github-backend",
        profile: "github-repository",
        grant: {
          providerInstanceId: "github-provider",
          repositoryId,
          grantId: `sha256:${String(idx + 1).repeat(64)}`,
        },
      }));
      await db.app.query("BEGIN");
      try {
        await db.app.query(
          `INSERT INTO occ.iam_identities(id,namespace_id,agent_id,kind)
           VALUES($1,$2,$3,'service_principal')`,
          [servicePrincipalId, namespaceId, agentId],
        );
        await db.app.query(
          `INSERT INTO occ.agents
             (id,namespace_id,name,configuration_id,status,desired_runtime_state,execution_mode,service_principal_id,created_at)
           VALUES($1,$2,$3,$4,'active','stopped','dedicated',$5,now())`,
          [agentId, namespaceId, label, baseAgent.configuration_id, servicePrincipalId],
        );
        await db.app.query("COMMIT");
      } catch (error) {
        await db.app.query("ROLLBACK");
        throw error;
      }
      const policyIdentity = JSON.stringify({
        version: 1,
        grants: grants.map(({ repository, access, apiLimits }) => ({
          repository,
          access,
          ...(apiLimits
            ? {
                apiLimits: Object.fromEntries(
                  Object.entries(apiLimits).sort(([a], [b]) => a.localeCompare(b)),
                ),
              }
            : {}),
        })),
      });
      await db.app.query(
        `UPDATE occ.sandbox_policies
         SET version = 2,
             document = jsonb_set(
               jsonb_set(document, '{version}', '2'::jsonb),
               '{repositoryNetworkPolicy}',
               $1::jsonb
             )
         WHERE namespace_id=$2 AND agent_id=$3`,
        [JSON.stringify(grants), namespaceId, agentId],
      );
      const repositoryCredentials = {
        driver: { id: "repo-policy", implementation: "github-registry" },
        bindings,
        deadlineWallMs: Date.now() + 600_000,
      };
      const admittedSpec = {
        ...baseRev.admitted_spec,
        execution_admission: { version: 9, mode: "protected", repositoryNetworkPolicyVersion: 1 },
        harness_auth: { ...baseRev.admitted_spec.harness_auth, protectedExecutionVersion: 9 },
        repository_credentials: repositoryCredentials,
        sandbox_policy: {
          version: 2,
          repositoryNetworkPolicy: { version: 1, grants, identity: policyIdentity },
        },
        egress_plan: {
          id: `plan-${label}`,
          generation: 1,
          driver,
          execution: {
            namespaceId,
            agentId,
            servicePrincipalId,
            revisionId,
            executionId: randomUUID().replaceAll("-", ""),
            installationId,
          },
          sandboxDriverId: driver.id,
          egressDriverId: driver.id,
          repositoryGit: repositoryCredentials,
          repositoryGitAuthorization: "network-policy",
          routes: [],
        },
      };
      await db.app.query(
        `INSERT INTO occ.agent_revisions
           (id,namespace_id,agent_id,revision_number,backend_id,admitted_spec,admitted_at)
         VALUES($1,$2,$3,1,NULL,$4::jsonb,now())`,
        [revisionId, namespaceId, agentId, JSON.stringify(admittedSpec)],
      );
      await db.app.query(
        `UPDATE occ.agents
         SET active_revision_id=$1, desired_runtime_state='running'
         WHERE namespace_id=$2 AND id=$3`,
        [revisionId, namespaceId, agentId],
      );
      const grant = {
        id: bindings[0].grant.grantId,
        isolationId: revisionId,
        appId,
        installationId: installationGitHubId,
        profile: "github-repository",
        repositories: repos.map(({ repositoryId, repository }) => ({ repositoryId, repository })),
        permissions,
      };
      const source = {
        key: { source: { id: sourceId } },
        adoption: "credential_proxy_github_repository",
        session: {
          namespaceId,
          agentId,
          revisionId,
          installationId,
          admissionId,
          sessionId: randomUUID(),
          driver: repositoryCredentials.driver,
          binding: bindings[0],
          grant: bindings[0].grant,
          bindings,
          credentialProxyExecution: {
            driver,
            executionId: admittedSpec.egress_plan.execution.executionId,
            sandboxId: `sandbox-${label}`,
            sender: { id: driver.id, generation: 1 },
            enforcement: {
              repositoryGitRecipient: {
                deliveryProfile: "github_repository",
                authorization: "network-policy",
              },
            },
          },
        },
        grant,
      };
      const admission = {
        familyId: sourceId,
        issuerAuthority: "https://api.github.com#sha256:fixture",
        generation: 1,
        ownerEpoch: 1,
        inputVersion: "v1",
        grant,
      };
      await db.app.query(
        `INSERT INTO occ.prepared_github_families(source_id,source,issuer,admission,enabled)
         VALUES($1,$2::jsonb,'{"kind":"worker-mounted-github-app-key"}'::jsonb,$3::jsonb,true)`,
        [sourceId, JSON.stringify(source), JSON.stringify(admission)],
      );
      await db.app.query(
        `INSERT INTO occ.prepared_github_attempts
           (id,source_id,admission,state,custody,material_version,provider_expires_at,usable_until,sealed)
         VALUES($1,$2,$3::jsonb,'committed','current',$4,now() + interval '1 hour',now() + interval '50 minutes',decode('deadbeef','hex'))`,
        [attemptId, sourceId, JSON.stringify(admission), randomUUID()],
      );
      return { sourceId, attemptId, source, admission };
    };

    const singleRepo = [
      { repositoryRef: "repo-a", repositoryId: "30001", repository: "example/repo-a" },
    ];
    const broadNativePerms = {
      actions: "read",
      contents: "write",
      issues: "write",
      metadata: "read",
      pull_requests: "write",
      workflows: "write",
    };
    const activeFamily = await seedNativeFamily({
      label: "native-active-cutover",
      repos: singleRepo,
      grants: [{ repository: "example/repo-a", access: "write" }],
      permissions: broadNativePerms,
    });
    const disabledFamily = await seedNativeFamily({
      label: "native-disabled",
      repos: singleRepo,
      grants: [{ repository: "example/repo-a", access: "write" }],
      permissions: broadNativePerms,
    });
    await db.app.query("UPDATE occ.prepared_github_families SET enabled=false WHERE source_id=$1", [
      disabledFamily.sourceId,
    ]);

    const receiptsBefore = await historyReceipts(db.migrator);
    // An installed release can run 0105 with active prepared Git. The combined
    // upgrade must identify both running Agents even though one Git family is disabled.
    const stops = [activeFamily, disabledFamily]
      .map(
        ({ source }) => `Legacy Proxy blocker: ${namespaceId} ${source.session.agentId} Stop Agent`,
      )
      .sort();
    assert.deepEqual(
      await runHistoryCommand(db, "production", "--check", new RegExp(stops.join(".*"), "su")),
      { ok: false, code: "MIGRATION_LEGACY_PROXY_RETIREMENT_PENDING" },
    );
    assert.deepEqual(
      await runHistoryMigration(db, "production", undefined, undefined, (error) => {
        assert.equal((error.cause ?? error).code, "55000");
      }),
      { ok: false, code: "MIGRATION_FAILED" },
    );
    assert.deepEqual(await historyReceipts(db.migrator), receiptsBefore);
    await installCanonicalPrefix(db, 105, { from: 104 });
    const manifest = JSON.parse(
      await readFile(join(migrationsDirectory, "meta/_canonical-history.json"), "utf8"),
    );
    const receiptsAfter = await historyReceipts(db.migrator);
    assert.equal(receiptsAfter.length, receiptsBefore.length + 1);
    assert.deepEqual(receiptsAfter.slice(0, receiptsBefore.length), receiptsBefore);
    assert.equal(
      catalogDigest(await migrationCatalog(db.migrator)),
      manifest.catalogs.preCredentialClientReceipts,
    );
    await assertCredentialSchemaPrivileges(db.app);

    // Part 2 assertions: TokenService GitHub App Sources narrowed, trigger still enforced.
    const sourceRows = new Map(
      (
        await db.app.query(
          `SELECT id, github_app_scope->'permissions' AS permissions
           FROM occ.credential_sources WHERE id = ANY($1::text[])`,
          [[broadWriteSourceId, broadReadSourceId, alreadyNarrowedSourceId]],
        )
      ).rows.map((row) => [row.id, row.permissions]),
    );
    assert.deepEqual(sourceRows.get(broadWriteSourceId), {
      metadata: "read",
      contents: "write",
      workflows: "write",
      pull_requests: "write",
    });
    assert.deepEqual(sourceRows.get(broadReadSourceId), {
      metadata: "read",
      contents: "read",
    });
    assert.deepEqual(sourceRows.get(alreadyNarrowedSourceId), {
      metadata: "read",
      contents: "write",
    });
    const triggerState = (
      await db.migrator.query(
        `SELECT tgenabled FROM pg_trigger
         WHERE tgrelid = 'occ.credential_sources'::regclass
           AND tgname = 'credential_source_github_app_scope_is_immutable'`,
      )
    ).rows[0];
    assert.equal(triggerState?.tgenabled, "O");
    await assert.rejects(
      db.migrator.query(
        `UPDATE occ.credential_sources
         SET github_app_scope = jsonb_set(github_app_scope, '{permissions}', '{"metadata":"read"}'::jsonb)
         WHERE id = $1`,
        [broadWriteSourceId],
      ),
      /immutable/i,
    );

    // Part 1 assertions: occ.narrow_prepared_github_family enforces strict monotonic narrowing.
    const withPermissions = (family, permissions) => ({
      source: { ...family.source, grant: { ...family.source.grant, permissions } },
      admission: { ...family.admission, grant: { ...family.admission.grant, permissions } },
    });
    const callNarrow = async (sourceId, source, admission) =>
      (
        await db.app.query(
          "SELECT occ.narrow_prepared_github_family($1, $2::jsonb, $3::jsonb) AS narrowed",
          [sourceId, JSON.stringify(source), JSON.stringify(admission)],
        )
      ).rows[0].narrowed;
    const readFamilyState = async (sourceId) =>
      (
        await db.app.query(
          `SELECT f.source #> '{grant,permissions}' AS source_perms,
                  f.admission #> '{grant,permissions}' AS admission_perms,
                  a.custody
           FROM occ.prepared_github_families f
           JOIN occ.prepared_github_attempts a USING (source_id)
           WHERE f.source_id = $1`,
          [sourceId],
        )
      ).rows[0];

    // Refused mutations: widening read->write, adding a new key, dropping/widening metadata,
    // no-op identical permissions, mutating non-permission fields, grant mismatch, or disabled family.
    const narrowedToGitOnly = { contents: "write", metadata: "read", workflows: "write" };
    const forbiddenCases = [
      withPermissions(activeFamily, { ...broadNativePerms, actions: "write" }),
      withPermissions(activeFamily, { metadata: "read", contents: "write", deployments: "read" }),
      withPermissions(activeFamily, { contents: "write" }),
      withPermissions(activeFamily, { metadata: "write", contents: "write" }),
      withPermissions(activeFamily, broadNativePerms),
      {
        source: {
          ...withPermissions(activeFamily, narrowedToGitOnly).source,
          session: { ...activeFamily.source.session, sessionId: randomUUID() },
        },
        admission: withPermissions(activeFamily, narrowedToGitOnly).admission,
      },
      {
        source: withPermissions(activeFamily, narrowedToGitOnly).source,
        admission: {
          ...withPermissions(activeFamily, narrowedToGitOnly).admission,
          ownerEpoch: 2,
        },
      },
      {
        source: withPermissions(activeFamily, narrowedToGitOnly).source,
        admission: activeFamily.admission,
      },
    ];
    for (const candidate of forbiddenCases) {
      assert.equal(
        await callNarrow(activeFamily.sourceId, candidate.source, candidate.admission),
        false,
      );
      assert.deepEqual(await readFamilyState(activeFamily.sourceId), {
        source_perms: broadNativePerms,
        admission_perms: broadNativePerms,
        custody: "current",
      });
    }
    const disabledCandidate = withPermissions(disabledFamily, narrowedToGitOnly);
    assert.equal(
      await callNarrow(
        disabledFamily.sourceId,
        disabledCandidate.source,
        disabledCandidate.admission,
      ),
      false,
    );
    assert.deepEqual(await readFamilyState(disabledFamily.sourceId), {
      source_perms: broadNativePerms,
      admission_perms: broadNativePerms,
      custody: "current",
    });

    // Strict monotonic narrowing succeeds: drops unreachable/Namespace-limited keys and retires current attempt.
    const validCandidate = withPermissions(activeFamily, {
      contents: "read",
      metadata: "read",
    });
    assert.equal(
      await callNarrow(activeFamily.sourceId, validCandidate.source, validCandidate.admission),
      true,
    );
    assert.deepEqual(await readFamilyState(activeFamily.sourceId), {
      source_perms: { contents: "read", metadata: "read" },
      admission_perms: { contents: "read", metadata: "read" },
      custody: "retire",
    });

    // Stop can finish before the old Git issuer retires its token. These families
    // have no Credential Source, and the standalone broker cannot settle them.
    await installCanonicalPrefix(db, 114, { from: 105 });
    await db.app.query(
      "UPDATE occ.agents SET active_revision_id=NULL, desired_runtime_state='stopped' WHERE id=ANY($1)",
      [[activeFamily.source.session.agentId, disabledFamily.source.session.agentId]],
    );
    await db.app.query("UPDATE occ.prepared_github_families SET enabled=false WHERE source_id=$1", [
      activeFamily.sourceId,
    ]);

    // The disabled family's revocation response was lost. Its token can no
    // longer be valid, so only the recent attempt should hold the upgrade.
    await db.app.query(
      `UPDATE occ.prepared_github_attempts SET custody='unknown',
         started_at=now()-interval '2 hours', provider_expires_at=now()-interval '1 hour',
         usable_until=now()-interval '70 minutes' WHERE id=$1`,
      [disabledFamily.attemptId],
    );
    assert.deepEqual(
      await runHistoryCommand(
        db,
        "production",
        "--check",
        new RegExp(
          `^(?!.*Legacy Proxy blocker: ${namespaceId} ${disabledFamily.source.session.agentId})` +
            `.*Legacy Proxy cleanup: ${namespaceId} ${disabledFamily.source.session.agentId} Remove retired settings automatically` +
            ".*protected Git tokens.*after Stop.*original Driver registration and issuer.*defer the upgrade.*" +
            `Legacy Proxy blocker: ${namespaceId} ${activeFamily.source.session.agentId} Retire Git credentials with original issuer`,
          "su",
        ),
      ),
      { ok: false, code: "MIGRATION_LEGACY_PROXY_RETIREMENT_PENDING" },
    );
    await db.app.query(
      "UPDATE occ.prepared_github_attempts SET custody='revoked', sealed=NULL WHERE id=$1",
      [activeFamily.attemptId],
    );
    assert.deepEqual(await runHistoryMigration(db, "production"), {
      ok: true,
      history: "preLegacyProxySourceRetirement",
    });
    // Cleanup withdraws the non-empty lists before resetting them. The
    // next deployment can select native Git without editing revision history.
    const cleaned = await db.app.query(
      `SELECT p.version, p.document ? 'repositoryNetworkPolicy' AS saved, r.admitted_spec->'retired' AS retired
       FROM occ.sandbox_policies p JOIN occ.agent_revisions r USING (namespace_id,agent_id)
       WHERE p.agent_id=ANY($1)`,
      [[activeFamily.source.session.agentId, disabledFamily.source.session.agentId]],
    );
    assert.deepEqual(cleaned.rows, Array(2).fill({ version: 4, saved: false, retired: true }));
  },
);

test(
  "A Channel Secret must be retired after clearing legacy bindings and Source links",
  requiresHistoryPostgres,
  async (context) => {
    const fixture = await migrationHistoryFixture();
    const db = await historyDatabase(context, fixture, "retired_gateway_draft", { prefix: 59 });
    const namespaceId = await seedCanonicalData(db, { preset: true, computeAdmission: true });
    // Begin before Sources recorded their owner, then add the later Channel and Plugin bindings.
    const assertSourceOwners = await discardRetiredGatewaySourcesAcrossCutover(db.app, namespaceId);
    await installCanonicalPrefix(db, 94, { from: 59 });
    // The same Namespace already has a configured Agent and unrelated Channel Secret.
    const sourceId = `cs_${randomUUID()}`;
    const googleSourceId = `cs_${randomUUID()}`;
    const slackSourceId = `cs_${randomUUID()}`;
    const slackAccountSecret = `sec_${randomUUID()}`;
    const secretId = `sec_${randomUUID()}`;
    await db.app.query(
      `INSERT INTO occ.secrets
        (id,namespace_id,name,driver_id,backend_namespace_name,backend_name,backend_key,backend_uid,created_at)
       VALUES ($1,$2,'Channel startup token','secrets','fixture','slack-bot','value',$3,now()),
              ($4,$2,'Retired Slack user token','secrets','fixture','slack-user','value',$5,now())`,
      [secretId, namespaceId, randomUUID(), slackAccountSecret, randomUUID()],
    );
    const bindings = {
      SLACK_BOT_TOKEN: {
        source: { kind: "secret", namespaceId, id: secretId },
        delivery: { type: "env" },
      },
    };
    await db.app.query(
      "UPDATE occ.configurations SET secret_bindings=$1::jsonb, generation=generation+1 WHERE namespace_id=$2",
      [JSON.stringify(bindings), namespaceId],
    );
    await db.app.query(
      `INSERT INTO occ.credential_sources
         (id,namespace_id,name,type,config,driver_id,owner_capability,state,created_at)
       VALUES
         ($1,$2,'Retired Gateway model','openai','{}','openshell','credential_gateway','ready',now()),
         ($3,$2,'Retired Google account','oauth2-refresh-token',$4::jsonb,'openshell','credential_gateway','ready',now()),
         ($5,$2,'Retired Slack account','bearer-token',$6::jsonb,'openshell','credential_gateway','ready',now())`,
      [
        sourceId,
        namespaceId,
        googleSourceId,
        JSON.stringify({
          token_url: "https://oauth2.googleapis.com/token",
          env_var: "GOG_ACCESS_TOKEN",
          host: "www.googleapis.com",
          path: "/calendar/**",
          scope: "https://www.googleapis.com/auth/calendar.readonly",
        }),
        slackSourceId,
        JSON.stringify({
          protocol: "mcp",
          host: "mcp.slack.com",
          path: "/mcp",
          env_var: "SLACK_MCP_TOKEN",
        }),
      ],
    );
    await db.app.query(
      "INSERT INTO occ.credential_source_secrets(namespace_id,credential_source_id,field,secret_id) VALUES($1,$2,'token',$3)",
      [namespaceId, slackSourceId, slackAccountSecret],
    );
    const releaseSha = async (plugin) =>
      createHash("sha256")
        .update(
          await readFile(
            join(repositoryRoot, `apps/controller/plugins/${plugin}/ai.openclaw.oce/release.json`),
          ),
        )
        .digest("hex");
    const plugins = {
      "occ-plugin:google-workspace@1.0.0": {
        enabled: true,
        driverPolicy: {
          releaseSha256: await releaseSha("oce-google-workspace"),
          credentials: { account: googleSourceId },
        },
        tools: { "calendar.events.list": { approval: "all_actions" } },
      },
      "occ-plugin:slack@1.0.0": {
        enabled: true,
        driverPolicy: {
          releaseSha256: await releaseSha("oce-slack"),
          credentials: { account: slackSourceId },
          toolNames: ["slack_search_public"],
        },
        tools: { slack_search_public: { approval: "all_actions" } },
      },
      "occ-plugin:diffs@1.0.0": { enabled: false },
    };
    await db.app.query(
      "UPDATE occ.agents SET harness_auth=$1::jsonb,credential_sources=$2::jsonb,plugins=$3::jsonb,plugin_driver=$4::jsonb WHERE namespace_id=$5",
      [
        JSON.stringify({ method: "credential_source", sourceId }),
        JSON.stringify([sourceId, googleSourceId, slackSourceId].map((sourceId) => ({ sourceId }))),
        JSON.stringify(plugins),
        JSON.stringify({ id: "openclaw", implementation: "occ/openclaw-plugin" }),
        namespaceId,
      ],
    );
    const previous = await historyReceipts(db.migrator);
    assert.equal(previous.length, 94);
    // An upgrade spanning both cutovers must detect the draft before it stops writers.
    await assertLegacyConfigurationRefusal(db);
    await db.app.query(
      "UPDATE occ.configurations SET secret_bindings=NULL, generation=generation+1 WHERE namespace_id=$1",
      [namespaceId],
    );
    // This release still links Secrets to legacy Sources. An operator
    // upgrades to a release with those links removed and the deletion API available.
    assert.deepEqual(await runHistoryCommand(db, "production", "--check", /installed OCC API/), {
      ok: false,
      code: "MIGRATION_NAMESPACE_SECRETS_REMAIN",
    });
    await installCanonicalPrefix(db, 128, { from: 94 });
    assert.deepEqual(
      (
        await db.app.query(
          "SELECT harness_auth,credential_sources,plugins FROM occ.agents WHERE namespace_id=$1",
          [namespaceId],
        )
      ).rows,
      [
        {
          harness_auth: null,
          credential_sources: null,
          plugins: {
            "occ-plugin:google-workspace@1.0.0": {
              enabled: true,
              tools: plugins["occ-plugin:google-workspace@1.0.0"].tools,
            },
            "occ-plugin:slack@1.0.0": { enabled: true },
            "occ-plugin:diffs@1.0.0": { enabled: false },
          },
        },
      ],
    );
    assert.deepEqual(
      (
        await db.app.query("SELECT id FROM occ.credential_sources WHERE id=ANY($1::text[])", [
          [sourceId, googleSourceId, slackSourceId],
        ])
      ).rows,
      [],
    );
    assert.deepEqual(
      (
        await db.app.query("SELECT id FROM occ.secrets WHERE namespace_id=$1 AND id=$2", [
          namespaceId,
          secretId,
        ])
      ).rows,
      [{ id: secretId }],
    );
    assert.deepEqual(
      (
        await db.app.query("SELECT secret_bindings FROM occ.configurations WHERE namespace_id=$1", [
          namespaceId,
        ])
      ).rows,
      [{ secret_bindings: null }],
    );
    const modelSecretId = await assertSourceOwners();
    // The SQL fixture has no external values. Model confirmed cleanup of these three Secrets.
    const removed = await db.app.query(
      "DELETE FROM occ.secrets WHERE namespace_id=$1 AND id=ANY($2::text[])",
      [namespaceId, [modelSecretId, secretId, slackAccountSecret]],
    );
    assert.equal(removed.rowCount, 3);
    assert.deepEqual(await runHistoryMigration(db, "production"), {
      ok: true,
      history: "preNamespaceSecretRetirement",
    });
    await assertCompletedHistory(db, previous);
  },
);

test(
  "TokenService Source migration refuses a retained pending OAuth Source without mutation",
  requiresHistoryPostgres,
  async (context) => {
    const fixture = await migrationHistoryFixture();
    const prefix = 94;
    const db = await historyDatabase(context, fixture, "oauth_source_cutover", { prefix });
    const installationId = `ins_${randomUUID()}`;
    const namespaceId = `ns_${randomUUID()}`;
    const clientId = `ccr_${randomUUID()}`;
    const templateId = `ctp_${randomUUID()}`;
    const sourceId = `cs_${randomUUID()}`;
    await db.app.query(
      "INSERT INTO occ.installation(id,name,created_at) VALUES($1,'Migration fixture',now())",
      [installationId],
    );
    await db.app.query(
      "INSERT INTO occ.namespaces(id,name,status,created_at) VALUES($1,'Migration fixture','ready',now())",
      [namespaceId],
    );
    await db.app.query(
      `INSERT INTO occ.oauth_clients
         (id,namespace_id,display_name,issuer,client_id,token_url,token_endpoint_auth_method,created_at)
       VALUES ($1,$2,'Namespace client','https://issuer.example.test','migration-client',
         'https://issuer.example.test/token','none',now())`,
      [clientId, namespaceId],
    );
    // The current Template version is a deferred foreign key, as it is during normal creation.
    await db.app.query("BEGIN");
    try {
      await db.app.query(
        `INSERT INTO occ.connection_templates(id,namespace_id,display_name,current_version,created_at)
         VALUES($1,$2,'Migration template',1,now())`,
        [templateId, namespaceId],
      );
      await db.app.query(
        `INSERT INTO occ.oauth_connection_template_versions
           (template_id,version,oauth_client_id,issuer,mode,authorization_url,token_url,scopes,
            authorization_parameters,destinations,created_at)
         VALUES($1,1,$2,'https://issuer.example.test','manual','https://issuer.example.test/auth',
           'https://issuer.example.test/token',ARRAY['read'],'{}',
           '[{"host":"api.example.test","port":443,"path":"/"}]',now())`,
        [templateId, clientId],
      );
      await db.app.query("COMMIT");
    } catch (error) {
      await db.app.query("ROLLBACK");
      throw error;
    }
    // Old OCC consumes the browser attempt before exchange. An uncertain exchange timeout
    // retains this pending Source for retirement without an attempt or SavedConnection.
    await db.app.query(
      `INSERT INTO occ.credential_sources(id,namespace_id,name,type,config,owner_capability,state,created_at)
       VALUES($1,$2,$3,'oauth2-refresh-token',$4::jsonb,'token_service','registering',now())`,
      [
        sourceId,
        namespaceId,
        `Connection ${randomUUID()}`,
        JSON.stringify({
          connection_template_id: templateId,
          connection_template_version: "1",
          oauth_client_id: clientId,
        }),
      ],
    );
    const sourceData = async () =>
      (
        await db.app.query(
          "SELECT to_jsonb(s) AS source FROM occ.credential_sources s WHERE id=$1",
          [sourceId],
        )
      ).rows;
    const before = await historySnapshot(db);
    const sourceBefore = await sourceData();
    assert.equal(before.receipts.length, prefix);
    assert.equal(sourceBefore.length, 1);
    // Refuse during preflight before writer shutdown while OAuth custody still exists.
    assert.deepEqual(
      await runHistoryCommand(
        db,
        "production",
        "--check-for-installation",
        /existing OAuth custody/u,
        installationId,
      ),
      { ok: false, code: "MIGRATION_CREDENTIAL_CUTOVER_BLOCKED" },
    );
    assert.deepEqual(await historySnapshot(db), before);
    assert.deepEqual(await sourceData(), sourceBefore);
    // The exact PostgreSQL cause distinguishes the explicit preflight from a later failing CHECK.
    assert.deepEqual(
      await runHistoryMigration(db, "production", undefined, undefined, (error) => {
        assert.ok(error instanceof Error);
        const failure = error.cause ?? error;
        assert.ok(failure instanceof Error);
        assert.ok("code" in failure);
        assert.equal(failure.code, "55000");
        assert.equal(
          failure.message,
          "Existing OAuth custody requires an approved transfer or confirmed reset before the selected TokenService can own OAuth Sources",
        );
      }),
      { ok: false, code: "MIGRATION_FAILED" },
    );
    assert.deepEqual(await historySnapshot(db), before);
    assert.deepEqual(await sourceData(), sourceBefore);
  },
);

test(
  "Codex device cutover discards completed, cancelled and expired logins after live logins settle",
  requiresHistoryPostgres,
  async (context) => {
    const fixture = await migrationHistoryFixture();
    const db = await historyDatabase(context, fixture, "codex_device_cutover", { prefix: 94 });
    const installationId = `ins_${randomUUID()}`;
    const namespaceId = `ns_${randomUUID()}`;
    const actorId = `usr_${randomUUID()}`;
    await db.app.query(
      "INSERT INTO occ.installation(id,name,created_at) VALUES($1,'Migration fixture',now())",
      [installationId],
    );
    await db.app.query(
      "INSERT INTO occ.namespaces(id,name,status,created_at) VALUES($1,'Migration fixture','ready',now())",
      [namespaceId],
    );
    await db.app.query(
      "INSERT INTO occ.iam_identities(id,kind,issuer,subject) VALUES($1,'principal','migration-fixture',$1)",
      [actorId],
    );

    const addLogin = async (phase, lifetime, version) => {
      const sourceId = `cs_${randomUUID()}`;
      const sessionId = `sec_${randomUUID()}`;
      await db.app.query(
        `INSERT INTO occ.credential_sources(id,namespace_id,name,type,config,driver_id,owner_capability,state,created_at)
         VALUES($1,$2,$1,'codex-oauth','{}','credential-gateway-openshell','credential_gateway','ready',now())`,
        [sourceId, namespaceId],
      );
      await db.app.query(
        `INSERT INTO occ.authentication_states
           (id,kind,namespace_id,actor_id,expires_at,binding,phase,next_poll_at,encrypted_challenge,private_state,version)
         VALUES($1,'device_authorization',$2,$3,now()+$4::interval,$5::jsonb,$6,now(),
           $7,$8,$9)`,
        [
          sessionId,
          namespaceId,
          actorId,
          lifetime,
          JSON.stringify({
            harnessId: "codex",
            credentialGatewayId: "credential-gateway-openshell",
            credentialRefreshId: "credential-refresh-openshell",
            sourceId,
            intervalSeconds: 5,
          }),
          phase,
          phase === "cancelled" ? null : "sealed-challenge",
          phase === "pending" ? "sealed-poll-state" : null,
          version,
        ],
      );
      return sessionId;
    };
    // Main keeps a successful poll receipt for 24 hours and can retain cancelled or expired handles.
    await addLogin("ready", "24 hours", 3);
    await addLogin("cancelled", "1 hour", 2);
    await addLogin("pending", "-1 hour", 1);
    const activeId = await addLogin("pending", "1 hour", 1);
    const retainedData = async () =>
      (
        await db.app.query(
          `SELECT to_jsonb(s) AS source,to_jsonb(a) AS session
         FROM occ.authentication_states a JOIN occ.credential_sources s ON s.id=a.binding->>'sourceId'
         WHERE a.namespace_id=$1 ORDER BY a.id`,
          [namespaceId],
        )
      ).rows;
    const before = await historySnapshot(db);
    const retainedBefore = await retainedData();
    assert.equal(before.receipts.length, 94);
    assert.equal(retainedBefore.length, 4);
    // Refuse before writer shutdown so the old controller can still cancel the login.
    assert.deepEqual(
      await runHistoryCommand(
        db,
        "production",
        "--check-for-installation",
        /Cancel or let outstanding Codex device logins expire before cutover/u,
        installationId,
      ),
      { ok: false, code: "MIGRATION_DEVICE_LOGIN_PENDING" },
    );
    assert.deepEqual(await historySnapshot(db), before);
    assert.deepEqual(await retainedData(), retainedBefore);
    assert.deepEqual(
      await runHistoryMigration(db, "production", undefined, undefined, (error) => {
        assert.ok(error instanceof Error);
        const failure = error.cause ?? error;
        assert.ok(failure instanceof Error);
        assert.ok("code" in failure);
        assert.equal(failure.code, "55000");
        assert.equal(
          failure.message,
          "Cancel or let outstanding Codex device logins expire before cutover",
        );
      }),
      { ok: false, code: "MIGRATION_FAILED" },
    );
    assert.deepEqual(await historySnapshot(db), before);
    assert.deepEqual(await retainedData(), retainedBefore);

    // Complete the old release's normal cancellation, then retry the same database.
    await db.app.query(
      `UPDATE occ.authentication_states SET phase='cancelled', encrypted_challenge=NULL,
         private_state=NULL, version=version+1 WHERE id=$1`,
      [activeId],
    );
    assert.deepEqual(await runHistoryCommand(db, "production", "--check"), {
      ok: true,
      history: "preTokenServiceCredentialSources",
    });
    assert.deepEqual(await runHistoryMigration(db, "production"), {
      ok: true,
      history: "preTokenServiceCredentialSources",
    });
    assert.equal(
      (
        await db.app.query(
          "SELECT id FROM occ.authentication_states WHERE namespace_id=$1 AND kind='device_authorization'",
          [namespaceId],
        )
      ).rowCount,
      0,
    );
  },
);

test(
  "Credential cutover preflight catches 0095 blockers across pre-cutover histories before writer shutdown",
  requiresHistoryPostgres,
  async (context) => {
    const fixture = await migrationHistoryFixture();
    const db = await historyDatabase(context, fixture, "cutover_preflight", { prefix: 94 });
    const namespaceId = await seedCanonicalData(db, {
      preset: true,
      computeAdmission: true,
      executionAdmission: true,
      harnessSettings: true,
    });
    const installationId = (await db.app.query("SELECT id FROM occ.installation")).rows[0].id;
    const original = (
      await db.app.query(
        "SELECT id,agent_id,admitted_spec FROM occ.agent_revisions WHERE namespace_id=$1 ORDER BY revision_number LIMIT 1",
        [namespaceId],
      )
    ).rows[0];
    const actorId = `usr_${randomUUID()}`;
    await db.app.query(
      "INSERT INTO occ.iam_identities(id,kind,issuer,subject) VALUES($1,'principal','migration-fixture',$1)",
      [actorId],
    );

    // 1. Active credential_gateway Agent revision blocks 0095 during preflight before writers stop.
    const gatewaySourceId = `cs_${randomUUID()}`;
    const gatewayRevisionId = `rev_${randomUUID()}`;
    await db.app.query(
      `INSERT INTO occ.credential_sources(id,namespace_id,name,type,config,driver_id,owner_capability,state,created_at)
       VALUES($1,$2,'Active Gateway Source','openai','{}','openshell','credential_gateway','ready',now())`,
      [gatewaySourceId, namespaceId],
    );
    await db.app.query(
      `INSERT INTO occ.agent_revisions(id,namespace_id,agent_id,revision_number,backend_id,admitted_spec,admitted_at)
       SELECT $1,namespace_id,agent_id,2,backend_id,$2::jsonb,now()
       FROM occ.agent_revisions WHERE id=$3`,
      [
        gatewayRevisionId,
        JSON.stringify({
          ...original.admitted_spec,
          sandbox_driver_id: "openshell",
          harness_auth: {
            method: "credential_source",
            sourceId: gatewaySourceId,
            credentialGatewayId: "openshell",
            sourceType: "openai",
            loginMode: "api_key",
          },
          credential_sources: [
            {
              sourceId: gatewaySourceId,
              credentialGatewayId: "openshell",
              sourceType: "openai",
            },
          ],
        }),
        original.id,
      ],
    );
    await db.app.query("UPDATE occ.agents SET active_revision_id=$1 WHERE id=$2", [
      gatewayRevisionId,
      original.agent_id,
    ]);
    const before = await historySnapshot(db);
    assert.deepEqual(
      await runHistoryCommand(
        db,
        "production",
        "--check-for-installation",
        /active Credential Gateway delivery or pending work/u,
        installationId,
      ),
      { ok: false, code: "MIGRATION_CREDENTIAL_CUTOVER_BLOCKED" },
    );
    assert.deepEqual(await historySnapshot(db), before);
    // Apply still enforces the same guard atomically inside 0095.
    assert.deepEqual(
      await runHistoryMigration(db, "production", undefined, undefined, (error) => {
        assert.ok(error instanceof Error);
        const failure = error.cause ?? error;
        assert.ok(failure instanceof Error && "code" in failure);
        assert.equal(failure.code, "55000");
        assert.equal(
          failure.message,
          "Credential cutover requires retiring active Gateway credential delivery and settling its pending work",
        );
      }),
      { ok: false, code: "MIGRATION_FAILED" },
    );

    // 2. Retiring the active revision while leaving a pending withdrawal still blocks preflight.
    await db.app.query("UPDATE occ.agents SET active_revision_id=NULL WHERE id=$1", [
      original.agent_id,
    ]);
    await db.app.query(
      `INSERT INTO occ.credential_withdrawals(namespace_id,agent_id,revision_id,credential_source_id,state,requested_by,requested_at)
       VALUES($1,$2,$3,$4,'pending',$5,now())`,
      [namespaceId, original.agent_id, gatewayRevisionId, gatewaySourceId, actorId],
    );
    assert.deepEqual(
      await runHistoryCommand(
        db,
        "production",
        "--check",
        /active Credential Gateway delivery or pending work/u,
      ),
      { ok: false, code: "MIGRATION_CREDENTIAL_CUTOVER_BLOCKED" },
    );
    await db.app.query(
      `UPDATE occ.credential_withdrawals SET state='revoked', completed_at=now()
       WHERE namespace_id=$1 AND revision_id=$2 AND credential_source_id=$3`,
      [namespaceId, gatewayRevisionId, gatewaySourceId],
    );
    assert.deepEqual(await runHistoryCommand(db, "production", "--check"), {
      ok: true,
      history: "preTokenServiceCredentialSources",
    });

    // 3. Issued legacy ServiceAccount access-token credentials block preflight.
    const serviceAccountId = `sa_${randomUUID()}`;
    await db.app.query(
      `INSERT INTO occ.service_accounts(id,namespace_id,name,credential)
       VALUES($1,$2,'Legacy PAT SA',$3::jsonb)`,
      [
        serviceAccountId,
        namespaceId,
        JSON.stringify({ kind: "access_token", secretRef: { name: "sa-pat", key: "token" } }),
      ],
    );
    assert.deepEqual(
      await runHistoryCommand(
        db,
        "production",
        "--check",
        /issued ServiceAccount access-token credentials/u,
      ),
      { ok: false, code: "MIGRATION_CREDENTIAL_CUTOVER_BLOCKED" },
    );
    await db.app.query("UPDATE occ.service_accounts SET credential=NULL WHERE id=$1", [
      serviceAccountId,
    ]);

    // 4. Pre-cutover confidential OAuth Clients block preflight.
    const confidentialClientId = `ccr_${randomUUID()}`;
    await db.app.query(
      `INSERT INTO occ.oauth_clients
         (id,namespace_id,display_name,issuer,client_id,token_url,token_endpoint_auth_method,secret_driver_id,created_at)
       VALUES($1,$2,'Confidential Client','https://issuer.example.test','legacy-client',
         'https://issuer.example.test/token','client_secret_post','secrets',now())`,
      [confidentialClientId, namespaceId],
    );
    assert.deepEqual(
      await runHistoryCommand(db, "production", "--check", /confidential OAuth Clients/u),
      { ok: false, code: "MIGRATION_CREDENTIAL_CUTOVER_BLOCKED" },
    );
    await db.app.query("DELETE FROM occ.oauth_clients WHERE id=$1", [confidentialClientId]);

    // 5. Multiple blockers (including a pending device login) are reported together; once the
    // other blockers clear, the device login alone still returns MIGRATION_DEVICE_LOGIN_PENDING.
    const deviceLoginSourceId = `cs_${randomUUID()}`;
    const deviceLoginId = `sec_${randomUUID()}`;
    await db.app.query(
      `INSERT INTO occ.credential_sources(id,namespace_id,name,type,config,driver_id,owner_capability,state,created_at)
       VALUES($1,$2,'Legacy Codex Device Login','codex-oauth','{}','credential-gateway-openshell','credential_gateway','ready',now())`,
      [deviceLoginSourceId, namespaceId],
    );
    await db.app.query(
      `INSERT INTO occ.authentication_states
         (id,kind,namespace_id,actor_id,expires_at,binding,phase,next_poll_at,encrypted_challenge,private_state,version)
       VALUES($1,'device_authorization',$2,$3,now()+interval '1 hour',$4::jsonb,'pending',now(),
         'sealed-challenge','sealed-poll-state',1)`,
      [
        deviceLoginId,
        namespaceId,
        actorId,
        JSON.stringify({
          harnessId: "codex",
          credentialGatewayId: "credential-gateway-openshell",
          credentialRefreshId: "credential-refresh-openshell",
          sourceId: deviceLoginSourceId,
          intervalSeconds: 5,
        }),
      ],
    );
    await db.app.query("UPDATE occ.service_accounts SET credential=$1::jsonb WHERE id=$2", [
      JSON.stringify({ kind: "access_token", secretRef: { name: "sa-pat", key: "token" } }),
      serviceAccountId,
    ]);
    await db.app.query("UPDATE occ.agents SET active_revision_id=$1 WHERE id=$2", [
      gatewayRevisionId,
      original.agent_id,
    ]);
    assert.deepEqual(
      await runHistoryCommand(
        db,
        "production",
        "--check",
        /issued ServiceAccount access-token credentials.*active Credential Gateway delivery or pending work.*outstanding Codex device logins/u,
      ),
      { ok: false, code: "MIGRATION_CREDENTIAL_CUTOVER_BLOCKED" },
    );
    await db.app.query("UPDATE occ.service_accounts SET credential=NULL WHERE id=$1", [
      serviceAccountId,
    ]);
    await db.app.query("UPDATE occ.agents SET active_revision_id=NULL WHERE id=$1", [
      original.agent_id,
    ]);
    assert.deepEqual(
      await runHistoryCommand(
        db,
        "production",
        "--check",
        /Cancel or let outstanding Codex device logins expire before cutover/u,
      ),
      { ok: false, code: "MIGRATION_DEVICE_LOGIN_PENDING" },
    );
    await db.app.query(
      `UPDATE occ.authentication_states SET phase='cancelled', encrypted_challenge=NULL,
         private_state=NULL, version=version+1 WHERE id=$1`,
      [deviceLoginId],
    );

    // Even after the 0095 blockers clear, a source-free protected execution must
    // retire on the installed release before the 0117 upgrade can stop writers.
    const protectedRevisionId = `rev_${randomUUID()}`;
    const driver = {
      id: "legacy-proxy",
      implementation: "openshell",
      configurationId: "f".repeat(64),
    };
    await db.app.query(
      `INSERT INTO occ.agent_revisions(id,namespace_id,agent_id,revision_number,backend_id,admitted_spec,admitted_at)
       SELECT $1,namespace_id,agent_id,4,backend_id,admitted_spec || $2::jsonb,now()
       FROM occ.agent_revisions WHERE id=$3`,
      [
        protectedRevisionId,
        {
          sandbox_driver_id: "openshell",
          harness_auth: { method: "runtime", protectedExecutionVersion: 3 },
          execution_admission: { version: 3, mode: "protected" },
          egress_plan: {
            id: randomUUID(),
            generation: 1,
            execution: {
              installationId,
              namespaceId,
              agentId: original.agent_id,
              servicePrincipalId: `service-agent-${original.agent_id}`,
              revisionId: protectedRevisionId,
              executionId: randomUUID(),
            },
            sandboxDriverId: "openshell",
            egressDriverId: driver.id,
            driver,
            routes: [],
          },
        },
        original.id,
      ],
    );
    await db.app.query(
      "UPDATE occ.agents SET active_revision_id=$1,desired_runtime_state='running' WHERE id=$2",
      [protectedRevisionId, original.agent_id],
    );
    const beforeRetirement = await historySnapshot(db);
    assert.deepEqual(
      await runHistoryMigration(db, "production", undefined, undefined, (error) => {
        const cause = error.cause ?? error;
        assert.equal(cause.code, "55000");
        assert.match(
          cause.message,
          /Legacy Proxy Source retirement requires stopping active delivery/,
        );
      }),
      { ok: false, code: "MIGRATION_FAILED" },
    );
    assert.deepEqual(
      await runHistoryCommand(
        db,
        "production",
        "--check-for-installation",
        /Legacy Proxy retirement requires settlement/u,
        installationId,
      ),
      { ok: false, code: "MIGRATION_LEGACY_PROXY_RETIREMENT_PENDING" },
    );
    assert.deepEqual(await historySnapshot(db), beforeRetirement);
    await db.app.query(
      "UPDATE occ.agents SET active_revision_id=NULL,desired_runtime_state='stopped' WHERE id=$1",
      [original.agent_id],
    );
    // 0095 moves older bindings to repository_access. Identify them before shutdown.
    await db.app.query(
      `UPDATE occ.sandbox_policies SET version=2,
         document=document || '{"version":2,"repositoryNetworkPolicy":[]}'::jsonb WHERE agent_id=$1`,
      [original.agent_id],
    );
    await db.app.query(
      `UPDATE occ.agents SET repository_bindings='[{"repositoryRef":"project","profile":"git-read"}]'::jsonb
         WHERE id=$1`,
      [original.agent_id],
    );
    assert.deepEqual(
      await runHistoryCommand(
        db,
        "production",
        "--check-for-installation",
        new RegExp(
          `Legacy Proxy blocker: ${namespaceId} ${original.agent_id} Clear saved repository selections`,
          "u",
        ),
        installationId,
      ),
      { ok: false, code: "MIGRATION_LEGACY_PROXY_RETIREMENT_PENDING" },
    );
    await db.app.query("UPDATE occ.agents SET repository_bindings=NULL WHERE id=$1", [
      original.agent_id,
    ]);
    assert.deepEqual(
      await runHistoryCommand(
        db,
        "production",
        "--check-for-installation",
        undefined,
        installationId,
      ),
      { ok: true, history: "preTokenServiceCredentialSources" },
    );
    // The current schema rejects the old Gateway snapshot. It must not rewrite or delete it.
    const beforeUpgrade = await historySnapshot(db);
    assert.deepEqual(
      await runHistoryMigration(db, "production", undefined, undefined, (error) => {
        assert.equal((error.cause ?? error).constraint, "agent_revisions_credential_deployment");
      }),
      { ok: false, code: "MIGRATION_FAILED" },
    );
    assert.deepEqual(await historySnapshot(db), beforeUpgrade);

    // 6. Older pre-0060 schemas lack owner_capability, egress_installations, oauth_clients, and
    // authentication_states; preflight must stay schema-safe and still catch active Gateway use.
    const db59 = await historyDatabase(context, fixture, "cutover_preflight_59", { prefix: 59 });
    const ns59 = await seedCanonicalData(db59, { preset: true, computeAdmission: true });
    const rev59 = (
      await db59.app.query(
        "SELECT id,agent_id,admitted_spec FROM occ.agent_revisions WHERE namespace_id=$1 ORDER BY revision_number LIMIT 1",
        [ns59],
      )
    ).rows[0];
    const src59 = `cs_${randomUUID()}`;
    const activeRev59 = `rev_${randomUUID()}`;
    await db59.app.query(
      `INSERT INTO occ.credential_sources(id,namespace_id,name,type,config,driver_id,state,created_at)
       VALUES($1,$2,'Legacy Pre-0060 Source','openai','{}','openshell','ready',now())`,
      [src59, ns59],
    );
    await db59.app.query(
      `INSERT INTO occ.agent_revisions(id,namespace_id,agent_id,revision_number,backend_id,admitted_spec,admitted_at)
       SELECT $1,namespace_id,agent_id,2,backend_id,$2::jsonb,now()
       FROM occ.agent_revisions WHERE id=$3`,
      [
        activeRev59,
        JSON.stringify({
          ...rev59.admitted_spec,
          sandbox_driver_id: "openshell",
          harness_auth: {
            method: "credential_source",
            sourceId: src59,
            credentialGatewayId: "openshell",
            sourceType: "openai",
            loginMode: "api_key",
          },
        }),
        rev59.id,
      ],
    );
    await db59.app.query("UPDATE occ.agents SET active_revision_id=$1 WHERE id=$2", [
      activeRev59,
      rev59.agent_id,
    ]);
    assert.deepEqual(
      await runHistoryCommand(
        db59,
        "production",
        "--check",
        /active Credential Gateway delivery or pending work/u,
      ),
      { ok: false, code: "MIGRATION_CREDENTIAL_CUTOVER_BLOCKED" },
    );
    await db59.app.query("UPDATE occ.agents SET active_revision_id=NULL WHERE id=$1", [
      rev59.agent_id,
    ]);
    assert.deepEqual(await runHistoryCommand(db59, "production", "--check"), {
      ok: true,
      history: "preCredentialProxy",
    });

    // 7. Pre-0084 schemas have occ.egress_installations without the retired column.
    const db83 = await historyDatabase(context, fixture, "cutover_preflight_83", { prefix: 83 });
    const namespace83 = await seedCanonicalData(db83, {
      preset: true,
      computeAdmission: true,
      executionAdmission: true,
      harnessSettings: true,
    });
    const installation83 = (await db83.app.query("SELECT id FROM occ.installation")).rows[0].id;
    const original83 = (
      await db83.app.query(
        "SELECT id,agent_id FROM occ.agent_revisions WHERE namespace_id=$1 AND revision_number=1",
        [namespace83],
      )
    ).rows[0];
    const { source, plan, protectedRevision } = await seedProtectedRevision(
      db83,
      installation83,
      namespace83,
      original83.agent_id,
      original83.id,
    );

    // Only the old Proxy owns this withdrawal. The Gateway check passes, but
    // the upgrader must leave the original controller running to finish it.
    await db83.app.query(
      `INSERT INTO occ.credential_withdrawals
       (namespace_id,agent_id,revision_id,credential_source_id,state,requested_by,requested_at)
       SELECT $1,$2,$3,$4,'pending',id,now() FROM occ."user" LIMIT 1`,
      [namespace83, original83.agent_id, protectedRevision, source.key.source.id],
    );
    const before83 = await historyReceipts(db83.migrator);
    const blocker = `Legacy Proxy blocker: ${namespace83} ${original83.agent_id}`;
    const refusal83 = new RegExp(`${blocker} Settle credential withdrawal`, "u");
    const blocked83 = { ok: false, code: "MIGRATION_LEGACY_PROXY_RETIREMENT_PENDING" };
    assert.deepEqual(await runHistoryCommand(db83, "production", "--check", refusal83), blocked83);
    assert.deepEqual(
      await runHistoryCommand(
        db83,
        "production",
        "--check-for-installation",
        refusal83,
        installation83,
      ),
      blocked83,
    );
    assert.deepEqual(await historyReceipts(db83.migrator), before83);
    const settled83 = await db83.app.query(
      `UPDATE occ.credential_withdrawals SET state='revoked', completed_at=now()
       WHERE revision_id=$1 AND state='pending'`,
      [protectedRevision],
    );
    assert.equal(settled83.rowCount, 1);
    assert.deepEqual(await runHistoryCommand(db83, "production", "--check"), {
      ok: true,
      history: "preRevisionEgressInstallations",
    });

    // The same stopped revision can still have a retained enrollment. Before
    // 0084 there is no retired flag, so the upgrade treats every such row as live.
    await recordProtectedInstallation(db83, source.sender, plan);
    assert.deepEqual(
      await runHistoryCommand(
        db83,
        "production",
        "--check",
        new RegExp(`${blocker} Settle credential delivery`, "u"),
      ),
      blocked83,
    );
  },
);

test(
  "Credential migration rejects obsolete OAuth settings",
  requiresHistoryPostgres,
  async (context) => {
    const fixture = await migrationHistoryFixture();
    const db = await historyDatabase(context, fixture, "externalchatgpt", { prefix: 56 });
    const namespaceId = await seedCanonicalData(db);
    const secretId = `sec_${randomUUID()}`;
    await db.app.query(
      `INSERT INTO occ.secrets(id,namespace_id,name,driver_id,backend_namespace_name,backend_name,backend_key,backend_uid,created_at)
       VALUES($1,$2,'Legacy OAuth','secrets','fixture','oauth-source','value',$3,now())`,
      [secretId, namespaceId, randomUUID()],
    );
    const legacyBinding = {
      method: "oauth",
      source: { kind: "secret", namespaceId, id: secretId },
    };
    await db.app.query("UPDATE occ.agents SET harness_auth=$2::jsonb WHERE namespace_id=$1", [
      namespaceId,
      JSON.stringify(legacyBinding),
    ]);
    // A preexisting native OAuth binding blocks the new grammar atomically; the
    // migration cannot silently relabel a Secret as a gateway-owned connection.
    const beforeRefusal = await historySnapshot(db);
    // The real command reports a failed migration transaction as MIGRATION_FAILED.
    assert.deepEqual(await runHistoryCommand(db), { ok: false, code: "MIGRATION_FAILED" });
    assert.deepEqual(await historySnapshot(db), beforeRefusal);
    assert.deepEqual(
      (
        await db.app.query("SELECT harness_auth FROM occ.agents WHERE namespace_id=$1", [
          namespaceId,
        ])
      ).rows,
      [{ harness_auth: legacyBinding }],
    );
    await db.app.query("UPDATE occ.agents SET harness_auth=NULL WHERE namespace_id=$1", [
      namespaceId,
    ]);
    await db.app.query("DELETE FROM occ.secrets WHERE id=$1", [secretId]);
    assert.equal((await runHistoryMigration(db)).ok, true);
  },
);

registerPostgresMigrationCredentialLineageCases({
  requiresHistoryPostgres,
  migrationHistoryFixture,
  historyDatabase,
  seedCanonicalData,
  installProviderCompletedHistory,
  installCanonicalPrefix,
  runHistoryMigration,
  historyReceipts,
  historySnapshot,
  assertCompletedHistory,
});

test(
  "Canonical migration completes a Provider lineage after later canonical migrations",
  concurrentHistoryPostgres,
  async (context) => {
    const fixture = await migrationHistoryFixture();
    const subtests = [];
    // Prefixes 63 to 74 are not listed, so the guard starts at 75.
    for (const [prefix, history] of await coveringNewestPrefix("Provider continuation", 75, [
      [32, "backendTerminology"],
      [33, "prePluginApprovers"],
      [34, "preBrokerReceipts"],
      [35, "preAgentDeletion"],
      [36, "preDeploymentProgress"],
      [37, "preHumanAuthentication"],
      [38, "preAgentDeletionTakeover"],
      [39, "preNamespaceDeletionTakeover"],
      [40, "preRepositoryAccess"],
      [41, "preRestrictionReadLogs"],
      [42, "preOAuth"],
      [43, "preCredentialWithdrawals"],
      [44, "preBrokerReceiptFence"],
      [45, "preModelProbeFailureCause"],
      [46, "preProvisioningConfigurationRelease"],
      [47, "preAdministratorCredentialSourceGrants"],
      [48, "preCodexPatSources"],
      [49, "preAgentCredentialSources"],
      [50, "preCredentialWithdrawalRequester"],
      [51, "preProvisioningDeploymentOutcome"],
      [52, "preComputePreparationFailureEvidence"],
      [53, "preCredentialSourcePat"],
      [54, "preComputeRevisionAdmission"],
      [55, "preHeldAuthenticationSession"],
      [56, "preCanonicalHarnessAuth"],
      [57, "preSandboxPolicies"],
      [58, "preSandboxPolicyAdministrator"],
      [59, "preCredentialProxy"],
      [62, "prePreparedAttemptSettlement"],
      [75, "preNativeBrowserAccess"],
      [76, "preControlPlaneAudit"],
      [77, "prePendingSandboxPolicyApplication"],
      [78, "prePredecessorReplacement"],
      [79, "preRevisionRuntimeInputs"],
      [80, "preRestartContinuation"],
      [81, "preAuthenticationStates"],
      [82, "preNativeRestartRecovery"],
      [83, "preRevisionEgressInstallations"],
      [84, "preStaticTokenServiceSources"],
      [85, "preTokenServiceSourceOwnership"],
      [86, "preRepositoryNetworkPolicy"],
      [87, "preStandaloneCredentialDeployment"],
      [88, "preStaticConnectionTemplates"],
      [89, "preNativeGitDelivery"],
      [90, "preAgentNetworkProxy"],
      [91, "preAgentNetworkProxyAdmission"],
      [92, "preAgentRepositoryApiLimits"],
      [93, "preTokenServiceSourceBackendRef"],
      [94, "preTokenServiceCredentialSources"],
      [95, "preNamespaceGitHubAppClients"],
      [96, "preOAuthEndpointAuthority"],
      [97, "preSharedGitSourceRepositoryGrants"],
      [98, "preGatewayStartupCredentials"],
      [99, "preNativeGitHubPullRequestPublication"],
      [100, "preAgentDeploymentSubjects"],
      [101, "preNamespacePluginReleases"],
      [102, "preStrandsBoxAgentGitHubPr"],
      [103, "preNamespaceParticipantsRan"],
      [104, "preNarrowGitHubTokenScopes"],
      [105, "preCredentialClientReceipts"],
      [106, "preOAuthClientTokenUrls"],
      [107, "preCredentialRequestHeaders"],
      [108, "preOAuthSourcePublication"],
      [109, "preRuntimeAudit"],
      [110, "preDirectTemplateCredentialSources"],
      [111, "preSandboxAudit"],
      [112, "preGitHubSourceLifecycle"],
      [113, "preGitHubDiscovery"],
      [114, "preLegacyProxySourceRetirement"],
      [115, "preGitHubIssueCreation"],
      [116, "preGitHubRepositoryReads"],
      [117, "preUpstreamProxyCredentialSources"],
      [118, "preServiceAccountSource"],
      [119, "preEmbeddedModelCredentialSources"],
      [120, "preConfigurationCredentialSources"],
      [121, "preGitHubAssignmentVersion"],
      [122, "preStrandsBoxGitHubRepositoryReads"],
      [123, "preSandboxPolicyCapacity"],
      [124, "preSandboxDeploymentNetworkGrants"],
      [125, "preNamespaceCleanupOwner"],
      [126, "preAgentRevisionDevelopment"],
      [127, "preHarnessCredentialSources"],
      [128, "preNamespaceSecretRetirement"],
      [129, "preAuditMilestone4"],
      [130, "preSandboxWildcardGrants"],
      [131, "preGitHubActionsRepositoryReads"],
      [132, "preScimDirectory"],
      [133, "preScimGroupOwnership"],
      [134, "prePullRequestCreationAnyExecutable"],
      [135, "preGitHubChecksAndStatusesReads"],
      [136, "preGitHubWriteSubtrees"],
      [137, "preOptionalGoogleTemplate"],
      [138, "preMultiServerMcpTemplates"],
      [139, "preInstallationPluginReleases"],
      [140, "preInstallationNetworkPolicyCeiling"],
      [141, "preAuditMetadataRetention"],
      [142, "preAuditOtlpOutbox"],
      [143, "preNamespaceNoKeyUpdateLocks"],
      [144, "preRetireProtectedRevisionSettings"],
      [145, "preAdminSelectedMcpRecipients"],
      [146, "preScimMembershipRemoval"],
      [147, "preOidcGroupMappingIat"],
      [148, "preModelProviders"],
      [149, "preModelProviderBasePaths"],
      [150, "preCredentialDeploymentBindings"],
      [151, "preSharedSandboxNetworkPolicy"],
      [152, "preModelProviderDiscovery"],
      [153, "prePlatformDrivers"],
      [154, "preOAuthModelProviders"],
      [155, "preRetireSavedRepositoryPolicy"],
      [156, "preModelProviderTemplates"],
      [157, "preGcpWorkloadIdentity"],
      [158, "preJwtBearerTemplates"],
      [159, "preRepositoryTokenSources"],
      [160, "preAgentInteract"],
      [161, "preAgentSystemPrompt"],
      [162, "preRepositoryMetadataReads"],
      [163, "preGatewayImportPreviews"],
      [164, "preGatewayImportDestinationBinding"],
    ])) {
      const subtest = context.test(history, async (child) => {
        // Clone the cached incremental Provider lineage template at `prefix`, which
        // retains Provider fingerprints through 0030 and appends canonical migrations.
        const db = await historyDatabase(child, fixture, "providercontinuation", {
          prefix,
          lineage: "provider",
        });
        const receipts = await historyReceipts(db.migrator);
        assert.equal(receipts.length, prefix);
        assert.deepEqual(await runHistoryMigration(db, "production", "--check"), {
          ok: true,
          history,
        });
        assert.deepEqual(await runHistoryMigration(db), { ok: true, history });
        // Approver storage appends to either continuation without rewriting existing receipts.
        await assertCompletedHistory(db, receipts);
      });
      subtests.push(subtest);
    }
    await Promise.all(subtests);
  },
);

async function dumpHistoryArchive(fixture, database) {
  const { stdout } = await execFileAsync(
    "docker",
    ["exec", fixture.container, "pg_dump", "-U", "postgres", "-Fc", database.name],
    { encoding: "buffer", timeout: 180_000, maxBuffer: 32 * 1024 * 1024 },
  );
  return stdout;
}

async function restoreHistoryArchive(context, fixture, archive) {
  const restored = await historyDatabase(context, fixture, "restore", { schemas: false });
  const command = ["exec", "-i", fixture.container, "pg_restore", "-U", "postgres"];
  const restore = execFileAsync(
    "docker",
    [...command, "--exit-on-error", "--single-transaction", "-d", restored.name],
    { timeout: 180_000, maxBuffer: 16 * 1024 * 1024 },
  );
  restore.child.stdin.end(archive);
  await restore;
  return restored;
}

async function logicalRestoreSnapshot(db, identityReader = db.app) {
  const sequence = await db.migrator.query(
    "SELECT last_value,is_called FROM drizzle.__drizzle_migrations_id_seq",
  );
  return {
    ...(await historySnapshot(db)),
    identities: (await identityReader.query("SELECT * FROM occ.iam_identities ORDER BY id")).rows,
    sequence: sequence.rows,
  };
}

test(
  "Current canonical logical restore preserves data and refuses catalog tampering",
  concurrentHistoryPostgres,
  async (context) => {
    const fixture = await migrationHistoryFixture();
    const source = await historyDatabase(context, fixture, "dump");
    assert.deepEqual(await runHistoryCommand(source, "production"), {
      ok: true,
      history: "empty",
    });
    await assertCompletedHistory(source);
    await source.app.query(
      "INSERT INTO occ.iam_identities(id,kind,issuer,subject) VALUES ('restore-human','principal','restore-fixture','human'), ('restore-service','service_principal',NULL,NULL)",
    );
    const native = await logicalRestoreSnapshot(source);
    assert.equal(native.identities.length, 2);

    // Restore a current-schema archive into a distinct database with ownership and grants intact.
    const archive = await dumpHistoryArchive(fixture, source);
    const restored = await restoreHistoryArchive(context, fixture, archive);
    const accepted = await logicalRestoreSnapshot(restored);
    const restoredDigest = catalogDigest(accepted.occ);
    context.diagnostic(`Restore current canonical: ${restoredDigest}`);
    assert.notEqual(restoredDigest, catalogDigest(native.occ));
    assert.deepEqual(accepted.receipts, native.receipts);
    assert.deepEqual(accepted.drizzle, native.drizzle);
    assert.deepEqual(accepted.identities, native.identities);
    assert.deepEqual(accepted.sequence, native.sequence);
    for (const flag of ["--check", undefined]) {
      assert.deepEqual(await runHistoryCommand(restored, "production", flag), {
        ok: true,
        history: "completed",
      });
      assert.deepEqual(await logicalRestoreSnapshot(restored), accepted);
    }
    await assertCredentialSchemaPrivileges(restored.app);

    // A database restored at 0084 may have subsequently taken stock 0085.
    const prefix = await historyDatabase(context, fixture, "restored84", { prefix: 84 });
    await prefix.app.query(
      "INSERT INTO occ.iam_identities(id,kind,issuer,subject) VALUES ('restore-human','principal','restore-fixture','human')",
    );
    const upgraded = await restoreHistoryArchive(
      context,
      fixture,
      await dumpHistoryArchive(fixture, prefix),
    );
    await installCanonicalPrefix(upgraded, 85);
    const at85 = await logicalRestoreSnapshot(upgraded);
    assert.equal(at85.receipts.length, 85);
    assert.equal(at85.identities.length, 1);
    assert.deepEqual(await runHistoryCommand(upgraded, "production", "--require-current"), {
      ok: false,
      code: "MIGRATION_HISTORY_PENDING",
    });
    assert.deepEqual(await runHistoryCommand(upgraded, "production"), {
      ok: true,
      history: "preTokenServiceSourceOwnership",
    });
    const current = await logicalRestoreSnapshot(upgraded);
    context.diagnostic(
      `Upgraded restored prefix 84 via 85: ${catalogDigest(await migrationCatalog(upgraded.migrator))}`,
    );
    assert.deepEqual(current.receipts, native.receipts);
    assert.deepEqual(current.identities, at85.identities);
    for (const flag of ["--require-current", undefined]) {
      assert.deepEqual(await runHistoryCommand(upgraded, "production", flag), {
        ok: true,
        history: "completed",
      });
      assert.deepEqual(await logicalRestoreSnapshot(upgraded), current);
    }

    // Start each hostile case from the accepted archive; never undo digest-sensitive DDL.
    const catalogRefusal = /catalog objects or effective grants differ/;
    for (const [query, refusal, expectedRows] of [
      [
        `ALTER TABLE occ.credential_sources DROP CONSTRAINT credential_sources_name_length,
         ADD CONSTRAINT credential_sources_name_length
         CHECK (char_length(name) BETWEEN 1 AND 201)`,
        catalogRefusal,
      ],
      ["REVOKE SELECT ON occ.iam_identities FROM occ_app", catalogRefusal],
      [
        {
          text: "UPDATE drizzle.__drizzle_migrations SET hash=repeat('0',64) WHERE id=$1 AND hash <> repeat('0',64)",
          values: [native.receipts[14].id],
        },
        /applied receipts differ from canonical history/,
        1,
      ],
    ]) {
      const drifted = await restoreHistoryArchive(context, fixture, archive);
      assert.equal(catalogDigest(await migrationCatalog(drifted.migrator)), restoredDigest);
      const change = await drifted.migrator.query(query);
      if (expectedRows !== undefined) {
        assert.equal(change.rowCount, expectedRows);
      }
      // Read as migrator so the lost app grant does not hide row/sequence mutations.
      const beforeRefusal = await logicalRestoreSnapshot(drifted, drifted.migrator);
      for (const flag of ["--check", undefined]) {
        assert.deepEqual(await runHistoryCommand(drifted, "production", flag, refusal), {
          ok: false,
          code: "MIGRATION_HISTORY_UNSUPPORTED",
        });
        assert.deepEqual(await logicalRestoreSnapshot(drifted, drifted.migrator), beforeRefusal);
      }
    }
  },
);

test(
  "Restored published prefixes upgrade to a reviewed completed catalog",
  concurrentHistoryPostgres,
  async (context) => {
    const fixture = await migrationHistoryFixture();
    const { entries, catalogs } = JSON.parse(
      await readFile(join(migrationsDirectory, "meta/_canonical-history.json"), "utf8"),
    );
    // Keep CLI coverage at 0088 and the newest predecessor. The in-process sweep
    // below also checks the exact history of each intervening restored archive.
    const latestPrefix = entries.length - 1;
    const histories = new Map();
    const predecessorSubtests = [];
    for (const [prefix, history] of [
      [88, "preStaticConnectionTemplates"],
      [89, "preNativeGitDelivery"],
      [90, "preAgentNetworkProxy"],
      [91, "preAgentNetworkProxyAdmission"],
      [92, "preAgentRepositoryApiLimits"],
      [93, "preTokenServiceSourceBackendRef"],
      [94, "preTokenServiceCredentialSources"],
      [95, "preNamespaceGitHubAppClients"],
      [96, "preOAuthEndpointAuthority"],
      [97, "preSharedGitSourceRepositoryGrants"],
      [98, "preGatewayStartupCredentials"],
      [99, "preNativeGitHubPullRequestPublication"],
      [100, "preAgentDeploymentSubjects"],
      [101, "preNamespacePluginReleases"],
      [102, "preStrandsBoxAgentGitHubPr"],
      [103, "preNamespaceParticipantsRan"],
      [104, "preNarrowGitHubTokenScopes"],
      [105, "preCredentialClientReceipts"],
      [106, "preOAuthClientTokenUrls"],
      [107, "preCredentialRequestHeaders"],
      [108, "preOAuthSourcePublication"],
      [109, "preRuntimeAudit"],
      [110, "preDirectTemplateCredentialSources"],
      [111, "preSandboxAudit"],
      [112, "preGitHubSourceLifecycle"],
      [113, "preGitHubDiscovery"],
      [114, "preLegacyProxySourceRetirement"],
      [115, "preGitHubIssueCreation"],
      [116, "preGitHubRepositoryReads"],
      [117, "preUpstreamProxyCredentialSources"],
      [118, "preServiceAccountSource"],
      [119, "preEmbeddedModelCredentialSources"],
      [120, "preConfigurationCredentialSources"],
      [121, "preGitHubAssignmentVersion"],
      [122, "preStrandsBoxGitHubRepositoryReads"],
      [123, "preSandboxPolicyCapacity"],
      [124, "preSandboxDeploymentNetworkGrants"],
      [125, "preNamespaceCleanupOwner"],
      [126, "preAgentRevisionDevelopment"],
      [127, "preHarnessCredentialSources"],
      [128, "preNamespaceSecretRetirement"],
      [129, "preAuditMilestone4"],
      [130, "preSandboxWildcardGrants"],
      [131, "preGitHubActionsRepositoryReads"],
      [132, "preScimDirectory"],
      [133, "preScimGroupOwnership"],
      [134, "prePullRequestCreationAnyExecutable"],
      [135, "preGitHubChecksAndStatusesReads"],
      [136, "preGitHubWriteSubtrees"],
      [137, "preOptionalGoogleTemplate"],
      [138, "preMultiServerMcpTemplates"],
      [139, "preInstallationPluginReleases"],
      [140, "preInstallationNetworkPolicyCeiling"],
      [141, "preAuditMetadataRetention"],
      [142, "preAuditOtlpOutbox"],
      [143, "preNamespaceNoKeyUpdateLocks"],
      [144, "preRetireProtectedRevisionSettings"],
      [145, "preAdminSelectedMcpRecipients"],
      [146, "preScimMembershipRemoval"],
      [147, "preOidcGroupMappingIat"],
      [148, "preModelProviders"],
      [149, "preModelProviderBasePaths"],
      [150, "preCredentialDeploymentBindings"],
      [151, "preSharedSandboxNetworkPolicy"],
      [152, "preModelProviderDiscovery"],
      [153, "prePlatformDrivers"],
      [154, "preOAuthModelProviders"],
      [155, "preRetireSavedRepositoryPolicy"],
      [156, "preModelProviderTemplates"],
      [157, "preGcpWorkloadIdentity"],
      [158, "preJwtBearerTemplates"],
      [159, "preRepositoryTokenSources"],
      [160, "preAgentInteract"],
      [161, "preAgentSystemPrompt"],
      [162, "preRepositoryMetadataReads"],
      [163, "preGatewayImportPreviews"],
      [164, "preGatewayImportDestinationBinding"],
    ]) {
      assert.ok(Object.hasOwn(catalogs, history), `Missing catalog for ${history}`);
      histories.set(prefix, history);
      if (prefix !== 88 && prefix !== latestPrefix) {
        continue;
      }
      const name = prefix === 88 ? history : `predecessor ${prefix}`;
      const subtest = context.test(name, async (child) => {
        const predecessor = await historyDatabase(child, fixture, "restored_predecessor", {
          prefix,
        });
        const upgrade = await restoreHistoryArchive(
          child,
          fixture,
          await dumpHistoryArchive(fixture, predecessor),
        );
        assert.deepEqual(await runHistoryCommand(upgrade, "production"), { ok: true, history });
        child.diagnostic(
          `Upgraded restored prefix ${prefix}: ${catalogDigest(await migrationCatalog(upgrade.migrator))}`,
        );
        assert.deepEqual(await runHistoryCommand(upgrade, "production", "--check"), {
          ok: true,
          history: "completed",
        });
      });
      predecessorSubtests.push(subtest);
    }
    await Promise.all(predecessorSubtests);

    // A logical restore prints some constraints differently and an upgrade keeps that
    // spelling, so each new migration must qualify upgrading every accepted restore.
    const prefixes = [51];
    for (let prefix = 63; prefix < entries.length; prefix += 1) {
      prefixes.push(prefix);
    }
    const subtests = [];
    for (const prefix of prefixes) {
      // Each subtest owns and drops its own predecessor and restored databases.
      const subtest = context.test(
        `restored prefix ${prefix} upgrades to completed`,
        async (subtest) => {
          const previous = await historyDatabase(subtest, fixture, "previous", { prefix });
          const restored = await restoreHistoryArchive(
            subtest,
            fixture,
            await dumpHistoryArchive(fixture, previous),
          );
          const upgrade = await runHistoryMigration(restored, "production");
          assert.equal(upgrade.ok, true);
          assert.notEqual(upgrade.history, "completed");
          if (prefix >= 88) {
            assert.ok(histories.has(prefix), `Missing restored history for prefix ${prefix}`);
            assert.equal(upgrade.history, histories.get(prefix));
          }
          subtest.diagnostic(
            `Upgraded restored prefix ${prefix}: ${catalogDigest(await migrationCatalog(restored.migrator))}`,
          );
          assert.deepEqual(await runHistoryMigration(restored, "production", "--check"), {
            ok: true,
            history: "completed",
          });
        },
      );
      subtests.push(subtest);
    }
    await Promise.all(subtests);
  },
);

registerPostgresMigrationCredentialLineageRefusalCase({
  requiresHistoryPostgres,
  migrationHistoryFixture,
  historyDatabase,
  installProviderCompletedHistory,
  assertHistoryRefused,
});

async function insertProtectedSource(db, installation, owner, isolationId, state) {
  const sourceType = "credential-free-repository-metadata";
  const driverId = "legacy-proxy";
  const id = `cs_${randomUUID()}`;
  const origin = "https://api.github.com";
  const source = {
    installationId: installation,
    namespaceId: owner,
    source: { id, generation: 1 },
    provider: { id: sourceType, generation: 1 },
    backend: { id: "openshell", generation: 1 },
  };
  const egress = {
    key: source,
    sender: { id: driverId, generation: 1 },
    resolver: { id: driverId, generation: 1 },
    origin,
    adoption: "credential_free",
    schemaVersion: 3,
    retention: "none",
    grant: {
      kind: "credential_free_repository_metadata",
      isolationId,
      profile: "metadata-read",
      repositoryId: "1000",
      repository: "example/repository",
    },
  };
  await db.app.query(
    `INSERT INTO occ.credential_sources
         (id,namespace_id,name,type,config,driver_id,owner_capability,egress,state,created_at)
       VALUES($1,$2,'Protected metadata',$3,$4,$5,'credential_proxy',$6,$7,now())`,
    [
      id,
      owner,
      sourceType,
      {
        origin,
        authority: "execution",
        agent_id: isolationId,
        repository_id: "1000",
        repository: "example/repository",
      },
      driverId,
      egress,
      state,
    ],
  );
  return egress;
}

async function seedProtectedRevision(db, installation, namespace, agent, revision) {
  const source = await insertProtectedSource(db, installation, namespace, agent, "ready");
  const driverId = source.sender.id;
  const sourceType = source.key.provider.id;
  await db.app.query("UPDATE occ.agents SET credential_sources=$2 WHERE id=$1", [
    agent,
    JSON.stringify([{ sourceId: source.key.source.id }]),
  ]);

  const protectedRevision = `rev_${randomUUID()}`;
  const execution = {
    installationId: installation,
    namespaceId: namespace,
    agentId: agent,
    servicePrincipalId: `service-agent-${agent}`,
    revisionId: protectedRevision,
    executionId: randomUUID(),
  };
  const binding = { id: randomUUID(), generation: 1 };
  const plan = {
    id: randomUUID(),
    generation: 1,
    execution,
    sandboxDriverId: "openshell",
    egressDriverId: driverId,
    driver: { id: driverId, implementation: "openshell", configurationId: "f".repeat(64) },
    routes: [
      {
        route: { id: `${binding.id}/metadata`, generation: 1 },
        binding: {
          binding,
          execution,
          source: source.key,
          grant: source.grant,
          grantHash: createHash("sha256").update(JSON.stringify(source.grant)).digest("hex"),
          isolationId: agent,
        },
        origin: source.origin,
        path: `/repos/${source.grant.repository}`,
        method: "GET",
        operationPolicy: { id: "github-bodyless-metadata-get", generation: 1 },
        responsePolicy: { id: "github-complete-repository-identity-only", generation: 1 },
        deadlineMs: 30_000,
      },
    ],
  };
  const snapshot = (
    await db.app.query(
      `INSERT INTO occ.agent_revisions
          (id,namespace_id,agent_id,revision_number,admitted_spec,backend_id,admitted_at)
       SELECT $1,namespace_id,agent_id,2,admitted_spec || $2::jsonb,backend_id,now()
       FROM occ.agent_revisions WHERE id=$3
       RETURNING admitted_spec`,
      [
        protectedRevision,
        {
          harness_auth: { method: "runtime", protectedExecutionVersion: 3 },
          sandbox_driver_id: "openshell",
          execution_admission: { version: 3, mode: "protected" },
          credential_sources: [
            { sourceId: source.key.source.id, sourceType, credentialProxyId: driverId },
          ],
          egress_plan: plan,
        },
        revision,
      ],
    )
  ).rows;
  return { source, plan, protectedRevision, snapshot };
}

async function recordProtectedInstallation(db, sender, plan) {
  await db.app.query(
    `INSERT INTO occ.egress_installations
      (sender_id,sandbox_id,namespace_id,revision_id,agent_id,installation)
     VALUES($1,'migration-sandbox',$2,$3,$4,$5)`,
    [
      sender.id,
      plan.execution.namespaceId,
      plan.execution.revisionId,
      plan.execution.agentId,
      { sender, plan, sandboxId: "migration-sandbox" },
    ],
  );
}

/** @param {import("node:test").TestContext} context @param {Awaited<ReturnType<typeof historyDatabase>>} db */
async function assertLegacyProxySourceRetirement(context, db) {
  const namespace = `ns_${randomUUID()}`;
  const emptyNamespace = `ns_${randomUUID()}`;
  const instance = randomUUID();
  const managedSource = `cs_${randomUUID()}`;

  await ensureDevelopmentBootstrap(context, {
    databaseUrl: db.applicationUrl,
    email: adminEmail,
    password: adminPassword,
    authSecret: "postgres-proxy-retirement-fixture-auth-secret",
    installationName: "Migration fixture",
    inProcess: true,
  });
  const { id: installation } = (await db.app.query("SELECT id FROM occ.installation")).rows[0];
  const { agent, revision } = await seedCanonicalAgent(db, namespace, {
    computeAdmission: true,
    executionAdmission: true,
    harnessSettings: true,
  });
  await db.app.query(
    "INSERT INTO occ.namespaces(id,name,status,created_at) VALUES($1,'Empty after retirement','ready',now())",
    [emptyNamespace],
  );
  await db.app.query(
    `INSERT INTO occ.token_service_instances(installation_id,id,driver_id,store_identity)
     VALUES($1,$2,'occ-token-service','fixture-store')`,
    [installation, instance],
  );
  await db.app.query(
    `INSERT INTO occ.credential_sources
       (id,namespace_id,name,type,config,owner_capability,state,created_at,token_service_instance_id)
     VALUES($1,$2,'Managed Source','static','{}','token_service','ready',now(),$3)`,
    [managedSource, namespace, instance],
  );
  // Retiring Proxy metadata must preserve GitHub Sources, reviewed limits and the review version.
  await seedGitHubRepoSource(db, namespace, instance);
  await db.app.query(
    `INSERT INTO occ.github_repository_limits(repository_id,repository,access)
     VALUES ('30001','acme/app','read')`,
  );
  const readSources = async () =>
    (
      await db.app.query(
        "SELECT to_jsonb(s) - 'owner_capability' - 'driver_id' - 'egress' AS source FROM occ.credential_sources s ORDER BY id",
      )
    ).rows;
  const readLimits = async () =>
    (
      await db.app.query(
        "SELECT github_policy_version, l.* FROM occ.installation CROSS JOIN occ.github_repository_limits l",
      )
    ).rows;
  const managed = await readSources();
  const limits = await readLimits();

  const { source, plan, protectedRevision, snapshot } = await seedProtectedRevision(
    db,
    installation,
    namespace,
    agent,
    revision,
  );
  const driverId = source.sender.id;
  const execution = plan.execution;
  // Agent deletion can leave this tombstone as the Namespace's last resource.
  await insertProtectedSource(db, installation, emptyNamespace, `agt_${randomUUID()}`, "deleting");

  // An active protected revision prevents retirement until the runtime stops.
  await db.app.query(
    "UPDATE occ.agents SET active_revision_id=$2,desired_runtime_state='running' WHERE id=$1",
    [agent, protectedRevision],
  );
  const previous = await historyReceipts(db.migrator);
  const proxyRows = () =>
    db.app.query("SELECT id FROM occ.credential_sources WHERE owner_capability='credential_proxy'");
  async function assertRetirementBlocked() {
    assert.deepEqual(
      await runHistoryMigration(db, "production", undefined, undefined, (error) => {
        const cause = error.cause ?? error;
        assert.equal(cause.code, "55000");
        assert.match(
          cause.message,
          /Legacy Proxy Source retirement requires stopping active delivery/,
        );
      }),
      { ok: false, code: "MIGRATION_FAILED" },
    );
    assert.deepEqual(await historyReceipts(db.migrator), previous);
    assert.equal((await proxyRows()).rowCount, 2);
  }
  const pending = { ok: false, code: "MIGRATION_LEGACY_PROXY_RETIREMENT_PENDING" };
  const retirementRefusal = new RegExp(
    `Stop affected Agents and settle their pending legacy Proxy work on the installed controller.*Legacy Proxy blocker: ${namespace} ${agent} Stop Agent`,
    "su",
  );
  assert.deepEqual(
    await runHistoryCommand(db, "production", "--check", retirementRefusal),
    pending,
  );
  await assertRetirementBlocked();
  await recordProtectedInstallation(db, source.sender, plan);
  await db.app.query(
    "UPDATE occ.agents SET active_revision_id=NULL,desired_runtime_state='stopped' WHERE id=$1",
    [agent],
  );
  // An enrollment without an active revision is outside the one-off's Agent Stop list.
  assert.deepEqual(
    await runHistoryCommand(
      db,
      "production",
      "--check-for-installation",
      new RegExp(`Legacy Proxy blocker: ${namespace} ${agent} Settle credential delivery`, "u"),
      installation,
    ),
    pending,
  );
  // Apply must enforce the same guard and preserve the existing receipts and Sources.
  await assertRetirementBlocked();
  const retiredEnrollment = (
    await db.app.query(
      "UPDATE occ.egress_installations SET retired=true WHERE revision_id=$1 RETURNING *",
      [protectedRevision],
    )
  ).rows;

  // Old OpenShell could admit finite online Git without any Source in the revision.
  // The Source-backed enrollment above is already retired when this path blocks.
  const gitRevision = `rev_${randomUUID()}`;
  const repositoryGit = {
    driver: { id: "github", implementation: "github" },
    deadlineWallMs: Date.now() + 600_000,
    bindings: [
      {
        repositoryRef: "repository",
        profile: "github-repository",
        backendId: "github",
        grant: { providerInstanceId: "github", repositoryId: "1000", grantId: "repo-grant" },
      },
    ],
  };
  const gitPlan = {
    ...plan,
    id: randomUUID(),
    execution: {
      ...execution,
      revisionId: gitRevision,
      executionId: randomBytes(24).toString("base64url"),
    },
    routes: [],
    repositoryGit,
    repositoryGitAuthorization: "online-request",
  };
  const [gitSnapshot] = (
    await db.app.query(
      `INSERT INTO occ.agent_revisions
          (id,namespace_id,agent_id,revision_number,admitted_spec,backend_id,admitted_at)
       SELECT $1,namespace_id,agent_id,3,(admitted_spec - 'credential_sources') || $2::jsonb,backend_id,now()
       FROM occ.agent_revisions WHERE id=$3
       RETURNING admitted_spec`,
      [
        gitRevision,
        {
          harness_auth: { method: "runtime", protectedExecutionVersion: 5 },
          execution_admission: { version: 5, mode: "protected" },
          repository_credentials: repositoryGit,
          egress_plan: gitPlan,
        },
        protectedRevision,
      ],
    )
  ).rows;
  await db.app.query(
    "UPDATE occ.agents SET active_revision_id=$2,desired_runtime_state='running' WHERE id=$1",
    [agent, gitRevision],
  );
  await assertRetirementBlocked();
  await db.app.query(
    `INSERT INTO occ.egress_installations
      (sender_id,sandbox_id,namespace_id,revision_id,agent_id,installation)
     VALUES($1,'migration-sandbox',$2,$3,$4,$5)`,
    [
      driverId,
      namespace,
      gitRevision,
      agent,
      {
        sender: source.sender,
        plan: gitPlan,
        sandboxId: "migration-sandbox",
        installedAt: new Date().toISOString(),
        enforcement: {
          instanceId: "migration-sandbox",
          configurationId: gitPlan.driver.configurationId,
          policyHash: "a".repeat(64),
          authorityScope: "execution",
          repositoryGitRecipient: {
            authorization: "online-request",
            deliveryProfile: "github_repository",
            providerId: "git-provider",
            attachmentEpoch: "epoch",
          },
        },
      },
    ],
  );
  await db.app.query(
    "UPDATE occ.agents SET active_revision_id=NULL,desired_runtime_state='stopped' WHERE id=$1",
    [agent],
  );
  await assertRetirementBlocked();
  const retiredGitEnrollment = (
    await db.app.query(
      "UPDATE occ.egress_installations SET retired=true WHERE revision_id=$1 RETURNING *",
      [gitRevision],
    )
  ).rows;

  // The former protected execution could enroll even without a Source or Git route.
  const emptyRevision = `rev_${randomUUID()}`;
  const emptyPlan = {
    ...plan,
    id: randomUUID(),
    execution: { ...plan.execution, revisionId: emptyRevision, executionId: randomUUID() },
    routes: [],
  };
  const emptySnapshot = (
    await db.app.query(
      `INSERT INTO occ.agent_revisions
          (id,namespace_id,agent_id,revision_number,admitted_spec,backend_id,admitted_at)
       SELECT $1,namespace_id,agent_id,4,(admitted_spec - 'credential_sources' - 'repository_credentials') ||
          jsonb_build_object('egress_plan', $2::jsonb),backend_id,now()
       FROM occ.agent_revisions WHERE id=$3
       RETURNING admitted_spec`,
      [emptyRevision, emptyPlan, protectedRevision],
    )
  ).rows;
  await db.app.query(
    "UPDATE occ.agents SET active_revision_id=$2,desired_runtime_state='running' WHERE id=$1",
    [agent, emptyRevision],
  );
  await assertRetirementBlocked();
  await db.app.query(
    "UPDATE occ.agents SET active_revision_id=NULL,desired_runtime_state='stopped' WHERE id=$1",
    [agent],
  );

  const ready = { ok: true, history: "preLegacyProxySourceRetirement" };
  assert.deepEqual(await runHistoryCommand(db, "production", "--check"), ready);
  assert.deepEqual(await historyReceipts(db.migrator), previous);
  assert.equal((await proxyRows()).rowCount, 2);
  assert.deepEqual(await runHistoryMigration(db, "production"), ready);
  await assertCompletedHistory(db, previous);
  assert.deepEqual(await readSources(), managed);
  assert.deepEqual(await readLimits(), limits);

  assert.deepEqual(
    (
      await db.app.query(
        `SELECT i.* FROM occ.egress_installations i
         JOIN occ.agent_revisions r ON r.id=i.revision_id ORDER BY r.revision_number`,
      )
    ).rows,
    [...retiredEnrollment, ...retiredGitEnrollment],
  );
  assert.equal(
    (await db.app.query("SELECT credential_sources FROM occ.agents WHERE id=$1", [agent])).rows[0]
      .credential_sources,
    null,
  );
  assert.deepEqual(
    (
      await db.app.query(
        "SELECT admitted_spec FROM occ.agent_revisions WHERE id IN ($1,$2,$3) ORDER BY revision_number",
        [protectedRevision, gitRevision, emptyRevision],
      )
    ).rows,
    [...snapshot, gitSnapshot, ...emptySnapshot].map(({ admitted_spec: spec }) => ({
      admitted_spec: {
        retired: true,
        configuration_id: spec.configuration_id,
        configuration_generation: spec.configuration_generation,
        harness: { id: spec.harness.id, version: spec.harness.version, mode: spec.harness.mode },
      },
    })),
  );
  await context.test("The cleaned Namespace accepts deletion", async (httpContext) => {
    const controller = await startController(httpContext, { databaseUrl: db.applicationUrl });
    const response = await request(controller, "DELETE", `/namespaces/${emptyNamespace}`);
    assert.equal(response.status, 202, JSON.stringify(response));
    assert.equal(response.data.status, "deleting");
  });
}

test(
  "The runtime audit migration locks IAM restrictions only after its audit index builds",
  requiresHistoryPostgres,
  async (context) => {
    // Drizzle runs a release's migrations in one transaction while the old release serves.
    // Each audit index build scans the whole audit table, so an exclusive IAM restriction
    // lock taken before it would block policy reads for that long.
    const fixture = await migrationHistoryFixture();
    const db = await historyDatabase(context, fixture, "lock_order", { prefix: 109 });
    const statements = (
      await readFile(join(migrationsDirectory, "0110_runtime_audit.sql"), "utf8")
    ).split("--> statement-breakpoint");
    const exclusive = async () =>
      (
        await db.migrator.query(`SELECT 1 FROM pg_catalog.pg_locks
          WHERE pid = pg_catalog.pg_backend_pid() AND mode = 'AccessExclusiveLock'
            AND relation = 'occ.iam_restrictions'::regclass`)
      ).rowCount;
    let indexBuilds = 0;
    await db.migrator.query("BEGIN");
    try {
      for (const statement of statements) {
        if (/^\s*CREATE INDEX\b/m.test(statement)) {
          indexBuilds += 1;
          assert.equal(await exclusive(), 0, `IAM restrictions are locked before ${statement}`);
        }
        await db.migrator.query(statement);
      }
      assert.equal(await exclusive(), 1);
    } finally {
      await db.migrator.query("ROLLBACK");
    }
    assert.equal(indexBuilds, 3);
  },
);

async function seedRetiringPermissions(db) {
  // A detached public record still owns backend material. Both the pre-Stop check
  // and the transaction must refuse it even when no Agent references it.
  await db.app.query(
    `INSERT INTO occ.secrets(id,namespace_id,name,driver_id,backend_namespace_name,backend_name,backend_key,backend_uid,created_at)
     SELECT $1,id,'Old key','secrets','fixture','old-key','value',$2,now() FROM occ.namespaces`,
    [`sec_${randomUUID()}`, randomUUID()],
  );
  const receipts = await historyReceipts(db.migrator);
  assert.deepEqual(
    await runHistoryCommand(
      db,
      "production",
      "--check",
      /delete each Secret through the installed OCC API/,
    ),
    { ok: false, code: "MIGRATION_NAMESPACE_SECRETS_REMAIN" },
  );
  assert.deepEqual(
    await runHistoryMigration(db, "production", undefined, undefined, (error) => {
      assert.match(
        (error?.cause ?? error)?.message ?? "",
        /Remove Namespace Secrets through the installed OCC API/,
      );
    }),
    { ok: false, code: "MIGRATION_FAILED" },
  );
  assert.deepEqual(await historyReceipts(db.migrator), receipts);
  // This SQL fixture has no backend. The installed API must finish real cleanup
  // before an operator can retry the upgrade.
  assert.equal((await db.app.query("DELETE FROM occ.secrets")).rowCount, 1);
  await db.app.query(
    "INSERT INTO occ.token_service_instances(installation_id,id,driver_id,store_identity) SELECT id,$1,'occ-token-service','store' FROM occ.installation",
    [randomUUID()],
  );
  await db.app.query(
    `INSERT INTO occ.credential_sources(id,namespace_id,name,type,config,owner_capability,state,created_at,token_service_instance_id)
     SELECT $1,n.id,'Keep key','static','{}','token_service','ready',now(),i.id FROM occ.namespaces n CROSS JOIN occ.token_service_instances i`,
    [`cs_${randomUUID()}`],
  );
  await db.app.query(`
    INSERT INTO occ.iam_identities(id,kind,issuer,subject) VALUES ('operator','principal','fixture','operator');
    INSERT INTO occ.iam_roles(id,name,permissions) VALUES
      ('obsolete','Secrets','[{"resourceKind":"secret","action":"read"}]'),
      ('mixed','Shared','[{"resourceKind":"secret","action":"read"},{"resourceKind":"credential_source","action":"read"}]');
    INSERT INTO occ.iam_access_bindings(id,identity_subject_id,role_id)
      VALUES ('old','operator','obsolete'),('keep','operator','mixed')
  `);
  await db.migrator.query(
    "INSERT INTO occ.iam_restrictions(id,action,resource_kind) VALUES ('retired','read','secret')",
  );
}

async function retiringPermissions(db) {
  const {
    rows: [row],
  } = await db.app.query(`
    SELECT (SELECT to_jsonb(s) - 'owner_capability' - 'driver_id' - 'egress' FROM occ.credential_sources s) AS source,
           (SELECT jsonb_object_agg(id,permissions) FROM occ.iam_roles) AS roles,
           (SELECT jsonb_object_agg(id,role_id) FROM occ.iam_access_bindings) AS bindings,
           (SELECT count(*)::int FROM occ.iam_restrictions) AS restrictions
  `);
  return row;
}

// An Installation already past 0117 can still have a saved protected revision,
// a draft Git selection and an explicit deny-all list. Dropping the list with
// that selection in place could grant access that the owner withdrew.
async function prepareProtectedCleanup(db) {
  const id = `rev_${randomUUID()}`;
  const {
    rows: [original],
  } = await db.app.query("SELECT * FROM occ.agent_revisions");
  const namespaceId = original.namespace_id;
  const agentId = original.agent_id;
  const plan = {
    execution: { namespaceId, agentId, revisionId: id, executionId: randomUUID() },
    routes: [],
    driver: { id: "legacy", implementation: "openshell", configurationId: "a".repeat(64) },
  };
  await db.app.query(
    `INSERT INTO occ.agent_revisions(
       id,namespace_id,agent_id,revision_number,admitted_spec,admitted_at,network_proxy_url,network_proxy_admission)
     VALUES ($1,$2,$3,2,$4,now(),'https://proxy.example:8443','legacy-proxy-admission')`,
    [
      id,
      namespaceId,
      agentId,
      {
        ...original.admitted_spec,
        execution_admission: { mode: "protected", version: 3 },
        harness_auth: { method: "runtime", protectedExecutionVersion: 3 },
        egress_plan: plan,
      },
    ],
  );
  await db.app.query(
    `UPDATE occ.sandbox_policies SET version=2,
       document=document || '{"version":2,"repositoryNetworkPolicy":[]}'::jsonb WHERE agent_id=$1`,
    [agentId],
  );
  await db.app.query(`UPDATE occ.agents SET repository_access=$2 WHERE id=$1`, [
    agentId,
    { defaultProfile: "git-read", repositories: [{ repositoryRef: "project" }] },
  ]);
  const before = await historyReceipts(db.migrator);
  const readPolicy = async () =>
    (await db.app.query("SELECT document FROM occ.sandbox_policies WHERE agent_id=$1", [agentId]))
      .rows[0].document;
  const policy = await readPolicy();
  const ready = { ok: true, history: "preRetireProtectedRevisionSettings" };
  const blocked = { ok: false, code: "MIGRATION_LEGACY_PROXY_RETIREMENT_PENDING" };
  assert.deepEqual(
    await runHistoryCommand(
      db,
      "production",
      "--check",
      new RegExp(
        `Legacy Proxy blocker: ${namespaceId} ${agentId} Clear saved repository selections`,
        "u",
      ),
    ),
    blocked,
  );
  await db.app.query("UPDATE occ.agents SET repository_access=NULL WHERE id=$1", [agentId]);
  assert.deepEqual(
    await runHistoryCommand(
      db,
      "production",
      "--check",
      new RegExp(
        `Legacy Proxy cleanup: ${namespaceId} ${agentId} Remove retired settings automatically`,
        "u",
      ),
    ),
    ready,
  );
  // A live reference that appears between check and apply must stop the rewrite.
  await db.app.query(
    "UPDATE occ.agents SET active_revision_id=$2, desired_runtime_state='running' WHERE id=$1",
    [agentId, id],
  );
  assert.deepEqual(
    await runHistoryMigration(db, "production", undefined, undefined, (error) => {
      assert.equal((error.cause ?? error).code, "55000");
    }),
    { ok: false, code: "MIGRATION_FAILED" },
  );
  assert.deepEqual(await historyReceipts(db.migrator), before);
  assert.deepEqual(await readPolicy(), policy);
  await db.app.query(
    "UPDATE occ.agents SET active_revision_id=NULL, desired_runtime_state='stopped' WHERE id=$1",
    [agentId],
  );
  return async () => {
    const {
      rows: [current, retired],
    } = await db.app.query("SELECT * FROM occ.agent_revisions ORDER BY revision_number");
    assert.deepEqual(current, { ...original, platform: [] });
    assert.deepEqual(retired.platform, []);
    assert.equal(retired.id, id);
    assert.equal(retired.network_proxy_url, null);
    assert.equal(retired.network_proxy_admission, null);
    assert.deepEqual(retired.admitted_spec, {
      retired: true,
      configuration_id: original.admitted_spec.configuration_id,
      configuration_generation: 1,
      harness: { id: "codex", version: "1.0.0", mode: "dedicated" },
    });
    const { repositoryNetworkPolicy, ...remaining } = policy;
    assert.deepEqual(repositoryNetworkPolicy, []);
    assert.deepEqual(await readPolicy(), { ...remaining, version: 3 });
    await assert.rejects(
      db.migrator.query("UPDATE occ.agent_revisions SET admitted_spec=$2 WHERE id=$1", [
        id,
        original.admitted_spec,
      ]),
      { code: "55000" },
    );
  };
}

test(
  "Canonical migration rollback preserves receipts and retries through the other command",
  concurrentHistoryPostgres,
  async (context) => {
    const fixture = await migrationHistoryFixture();
    const subtests = [];
    // Prefixes 63 to 74 are not listed, so the guard starts at 75.
    for (const [prefix, history] of await coveringNewestPrefix("rollback", 75, [
      [0, "empty"],
      [24, "prePresetsMain"],
      [25, "main"],
      [27, "repositoryCredentials"],
      [28, "repositoryRetention"],
      [29, "workspaceSetup"],
      [30, "agentProvisioning"],
      [31, "backendCompleted"],
      [32, "backendTerminology"],
      [33, "prePluginApprovers"],
      [34, "preBrokerReceipts"],
      [35, "preAgentDeletion"],
      [36, "preDeploymentProgress"],
      [37, "preHumanAuthentication"],
      [38, "preAgentDeletionTakeover"],
      [39, "preNamespaceDeletionTakeover"],
      [40, "preRepositoryAccess"],
      [41, "preRestrictionReadLogs"],
      [42, "preOAuth"],
      [43, "preCredentialWithdrawals"],
      [44, "preBrokerReceiptFence"],
      [45, "preModelProbeFailureCause"],
      [46, "preProvisioningConfigurationRelease"],
      // Prefix 47 is omitted: 0048 only updates rows, so it has no DDL for the trigger to abort.
      [48, "preCodexPatSources"],
      [49, "preAgentCredentialSources"],
      [50, "preCredentialWithdrawalRequester"],
      [51, "preProvisioningDeploymentOutcome"],
      [52, "preComputePreparationFailureEvidence"],
      [53, "preCredentialSourcePat"],
      [54, "preComputeRevisionAdmission"],
      [55, "preHeldAuthenticationSession"],
      [56, "preCanonicalHarnessAuth"],
      [57, "preSandboxPolicies"],
      [58, "preSandboxPolicyAdministrator"],
      [59, "preCredentialProxy"],
      [62, "prePreparedAttemptSettlement"],
      [75, "preNativeBrowserAccess"],
      [76, "preControlPlaneAudit"],
      [77, "prePendingSandboxPolicyApplication"],
      [78, "prePredecessorReplacement"],
      [79, "preRevisionRuntimeInputs"],
      [80, "preRestartContinuation"],
      [81, "preAuthenticationStates"],
      [82, "preNativeRestartRecovery"],
      [83, "preRevisionEgressInstallations"],
      [84, "preStaticTokenServiceSources"],
      [85, "preTokenServiceSourceOwnership"],
      [86, "preRepositoryNetworkPolicy"],
      [87, "preStandaloneCredentialDeployment"],
      [88, "preStaticConnectionTemplates"],
      [89, "preNativeGitDelivery"],
      [90, "preAgentNetworkProxy"],
      [91, "preAgentNetworkProxyAdmission"],
      [92, "preAgentRepositoryApiLimits"],
      [93, "preTokenServiceSourceBackendRef"],
      [94, "preTokenServiceCredentialSources"],
      [95, "preNamespaceGitHubAppClients"],
      [96, "preOAuthEndpointAuthority"],
      [97, "preSharedGitSourceRepositoryGrants"],
      [98, "preGatewayStartupCredentials"],
      [99, "preNativeGitHubPullRequestPublication"],
      [100, "preAgentDeploymentSubjects"],
      [101, "preNamespacePluginReleases"],
      [102, "preStrandsBoxAgentGitHubPr"],
      [103, "preNamespaceParticipantsRan"],
      [104, "preNarrowGitHubTokenScopes"],
      [105, "preCredentialClientReceipts"],
      [106, "preOAuthClientTokenUrls"],
      [107, "preCredentialRequestHeaders"],
      [108, "preOAuthSourcePublication"],
      [109, "preRuntimeAudit"],
      [110, "preDirectTemplateCredentialSources"],
      [111, "preSandboxAudit"],
      [112, "preGitHubSourceLifecycle"],
      [113, "preGitHubDiscovery"],
      [114, "preLegacyProxySourceRetirement"],
      [115, "preGitHubIssueCreation"],
      [116, "preGitHubRepositoryReads"],
      [117, "preUpstreamProxyCredentialSources"],
      [118, "preServiceAccountSource"],
      [119, "preEmbeddedModelCredentialSources"],
      [120, "preConfigurationCredentialSources"],
      [121, "preGitHubAssignmentVersion"],
      [122, "preStrandsBoxGitHubRepositoryReads"],
      [123, "preSandboxPolicyCapacity"],
      [124, "preSandboxDeploymentNetworkGrants"],
      [125, "preNamespaceCleanupOwner"],
      [126, "preAgentRevisionDevelopment"],
      [127, "preHarnessCredentialSources"],
      [128, "preNamespaceSecretRetirement"],
      [129, "preAuditMilestone4"],
      [130, "preSandboxWildcardGrants"],
      [131, "preGitHubActionsRepositoryReads"],
      [132, "preScimDirectory"],
      [133, "preScimGroupOwnership"],
      [134, "prePullRequestCreationAnyExecutable"],
      [135, "preGitHubChecksAndStatusesReads"],
      [136, "preGitHubWriteSubtrees"],
      [137, "preOptionalGoogleTemplate"],
      [138, "preMultiServerMcpTemplates"],
      [139, "preInstallationPluginReleases"],
      [140, "preInstallationNetworkPolicyCeiling"],
      [141, "preAuditMetadataRetention"],
      [142, "preAuditOtlpOutbox"],
      [143, "preNamespaceNoKeyUpdateLocks"],
      [144, "preRetireProtectedRevisionSettings"],
      [145, "preAdminSelectedMcpRecipients"],
      [146, "preScimMembershipRemoval"],
      [147, "preOidcGroupMappingIat"],
      [148, "preModelProviders"],
      [149, "preModelProviderBasePaths"],
      [150, "preCredentialDeploymentBindings"],
      [151, "preSharedSandboxNetworkPolicy"],
      [152, "preModelProviderDiscovery"],
      [153, "prePlatformDrivers"],
      [154, "preOAuthModelProviders"],
      [155, "preRetireSavedRepositoryPolicy"],
      [156, "preModelProviderTemplates"],
      [157, "preGcpWorkloadIdentity"],
      [158, "preJwtBearerTemplates"],
      [159, "preRepositoryTokenSources"],
      [160, "preAgentInteract"],
      [161, "preAgentSystemPrompt"],
      [162, "preRepositoryMetadataReads"],
      [163, "preGatewayImportPreviews"],
      [164, "preGatewayImportDestinationBinding"],
    ])) {
      const subtest = context.test(`prefix ${prefix} transaction`, async (child) => {
        const db = await historyDatabase(child, fixture, "rollback", { prefix });
        if (history === "preOptionalGoogleTemplate") {
          // The first pending migration changes data only. Exhaust the ledger sequence to fail its receipt insert.
          // Compare the same Template and active version across the authentication-mode migration.
          const templates = async () =>
            (
              await db.app.query(
                `SELECT id, namespace_id, display_name, created_at, current_version,
                        current_oauth_version, current_static_version FROM occ.connection_templates`,
              )
            ).rows;
          const existing = await templates();
          assert.equal(existing.length, 1);
          const before = await historyReceipts(db.migrator);
          await db.migrator.query(
            "SELECT setval('drizzle.__drizzle_migrations_id_seq', 2147483647)",
          );
          assert.deepEqual(
            await runHistoryMigration(db, "development", undefined, undefined, (error) => {
              const failure = error.cause ?? error;
              assert.equal(failure.code, "2200H");
            }),
            { ok: false, code: "MIGRATION_FAILED" },
          );
          assert.deepEqual(await historyReceipts(db.migrator), before);
          await db.migrator.query(
            "SELECT setval('drizzle.__drizzle_migrations_id_seq', (SELECT max(id) FROM drizzle.__drizzle_migrations))",
          );
          assert.deepEqual(await runHistoryMigration(db, "production"), { ok: true, history });
          await assertCompletedHistory(db, before);
          assert.deepEqual(await templates(), existing);
          return;
        }
        if (history === "preLegacyProxySourceRetirement") {
          await assertLegacyProxySourceRetirement(child, db);
          return;
        }
        if (prefix) {
          await seedCanonicalData(db, {
            preset: prefix >= 25,
            computeAdmission: prefix >= 55,
            executionAdmission: prefix >= 62 && prefix < 151,
            harnessSettings: prefix >= 72,
          });
        }
        const verifyCleanup =
          history === "preRetireProtectedRevisionSettings"
            ? await prepareProtectedCleanup(db)
            : undefined;
        const retiring = history === "preNamespaceSecretRetirement";
        if (retiring) {
          await seedRetiringPermissions(db);
        }
        const grants = retiring ? await retiringPermissions(db) : undefined;
        if (history === "preHarnessCredentialSources") {
          // Rollback must restore the saved prompt along with the old FK, column and rules.
          const { template } = JSON.parse(
            await readFile("deploy/presets/archive/standard-codex/434f1a4764266f51.json", "utf8"),
          );
          await db.app.query("UPDATE occ.presets SET template=$1", [template]);
        }
        const before = await historySnapshot(db);
        const data = prefix ? await canonicalData(db) : undefined;
        // A database-local event trigger aborts the real final DDL. Drizzle must
        // roll back every preceding SQL statement and receipt in that transaction.
        // 0051's final GRANT runs after it dropped both withdrawal triggers.
        // Abort 0056 after its function was created, before the deferred trigger exists.
        // 0057 replaces the Harness validator, so reject that function replacement.
        // 0058 creates the policy table; 0059 has no DDL, so later prefixes reach custody.
        // Fail the common reduction grant after admission backfill and repository authority.
        // All three pending receipts, schema changes and main-row annotations roll back.
        // Reject native browser trigger creation after its tables and grants; all of 0076 must roll back.
        // 0078 replaces the custody guard in place; abort its CREATE FUNCTION statement.
        // Prefix 86 reaches 0087's admission-column ALTER TABLE without a later GRANT.
        const rollbackTag =
          prefix === 0
            ? "CREATE TRIGGER"
            : [
                [164, "ALTER TABLE"],
                [163, "ALTER TABLE"],
                [162, "CREATE FUNCTION"],
                [161, "ALTER TABLE"],
                [160, "GRANT"],
                [159, "CREATE FUNCTION"],
                [157, "ALTER TABLE"],
                [150, "ALTER TABLE"],
                [148, "ALTER TABLE"],
                [147, "GRANT"],
                [146, "CREATE FUNCTION"],
                [144, "ALTER TABLE"],
                [143, "CREATE FUNCTION"],
                [142, "CREATE TRIGGER"],
                [141, "CREATE FUNCTION"],
                [140, "CREATE TABLE"],
                [139, "GRANT"],
                [138, "ALTER TABLE"],
                [136, "CREATE FUNCTION"],
                [135, "CREATE FUNCTION"],
                [134, "CREATE FUNCTION"],
                [133, "CREATE TRIGGER"],
                [132, "CREATE TRIGGER"],
                [131, "CREATE FUNCTION"],
                [130, "CREATE FUNCTION"],
                [129, "GRANT"],
                [128, "DROP TABLE"],
                [126, "ALTER TABLE"],
                [125, "GRANT"],
                [123, "ALTER TABLE"],
                [122, "CREATE FUNCTION"],
                [121, "CREATE FUNCTION"],
                // Fail after 0123 replaces the binding validator so rollback must restore it.
                [120, "ALTER TABLE"],
                [119, "ALTER TABLE"],
                [118, "CREATE TRIGGER"],
                [117, "ALTER TABLE"],
                [116, "CREATE FUNCTION"],
                [115, "CREATE FUNCTION"],
                [113, "CREATE TRIGGER"],
                [112, "CREATE INDEX"],
                [111, "GRANT"],
                [110, "CREATE FUNCTION"],
                [108, "ALTER TABLE"],
                [107, "ALTER TABLE"],
                [106, "CREATE TRIGGER"],
                [105, "CREATE TRIGGER"],
                [104, "ALTER TABLE"],
                [103, "GRANT"],
                [102, "CREATE FUNCTION"],

                [101, "ALTER TABLE"],
                [100, "CREATE FUNCTION"],
                [99, "CREATE FUNCTION"],
                [98, "CREATE FUNCTION"],
                [97, "CREATE FUNCTION"],
                [96, "ALTER TABLE"],

                [95, "CREATE FUNCTION"],
                [94, "ALTER TABLE"],
                [93, "CREATE TRIGGER"],
                [92, "CREATE FUNCTION"],
                [91, "ALTER TABLE"],
                [90, "ALTER TABLE"],
                [89, "CREATE FUNCTION"],
                [88, "CREATE TRIGGER"],
                [87, "ALTER TABLE"],
                [86, "CREATE TRIGGER"],
                [85, "ALTER TABLE"],
                [84, "GRANT"],
                [83, "GRANT"],
                [82, "CREATE TRIGGER"],
                [81, "GRANT"],
                [79, "ALTER TABLE"],
                [78, "GRANT"],
                [77, "CREATE FUNCTION"],
                [76, "CREATE INDEX"],
                [75, "CREATE TRIGGER"],
                [58, "GRANT"],
                [57, "CREATE TABLE"],
                [56, "CREATE FUNCTION"],
                [55, "CREATE TRIGGER"],
                [54, "ALTER TABLE"],
                [53, "CREATE FUNCTION"],
                [50, "GRANT"],
                [41, "ALTER TABLE"],
                [38, "CREATE FUNCTION"],
                [36, "CREATE INDEX"],
                [31, "ALTER TABLE"],
                [27, "CREATE FUNCTION"],
                [0, "ALTER FUNCTION"],
              ].find(([minimum]) => prefix >= minimum)[1];
        // A fresh install fails inside 0085 after its table exists. Drizzle must
        // roll back the whole install so retry starts from empty history.
        let rollbackEvent = "ddl_command_start";
        let failAt = "";
        if (prefix === 0) {
          failAt = "IF to_regclass('occ.token_service_instances') IS NULL THEN RETURN; END IF;";
        } else if (history === "preRepositoryTokenSources") {
          // Reject the final guard replacement after the copy table and grants exist.
          rollbackEvent = "ddl_command_end";
          failAt = `IF NOT EXISTS (
            SELECT FROM pg_event_trigger_ddl_commands() cmd
            WHERE cmd.classid = 'pg_proc'::regclass
              AND cmd.objid = 'occ.guard_sandbox_repository_policy_revision()'::regprocedure
          ) THEN RETURN; END IF;`;
        } else if (history === "prePlatformDrivers") {
          failAt =
            "IF to_regprocedure('occ.platform_ids_valid(text[])') IS NULL THEN RETURN; END IF;";
        } else if (history === "preAuditOtlpOutbox") {
          // Abort the ledger trigger after creating the queue, grants and approval guards.
          failAt = "IF to_regprocedure('occ.enqueue_audit_otlp()') IS NULL THEN RETURN; END IF;";
        } else if (
          history === "preGitHubActionsRepositoryReads" ||
          history === "preGitHubChecksAndStatusesReads"
        ) {
          // Fail the final authority guard replacement after the request validator changed.
          rollbackEvent = "ddl_command_end";
          failAt = `IF NOT EXISTS (
            SELECT FROM pg_event_trigger_ddl_commands() cmd
            WHERE cmd.classid = 'pg_proc'::regclass
              AND cmd.objid = 'occ.guard_github_revision_identity()'::regprocedure
              AND cmd.command_tag = 'CREATE FUNCTION'
          ) THEN RETURN; END IF;`;
        } else if (history === "preSandboxWildcardGrants") {
          // Abort the final validator replacement after the new overlap function and grants exist.
          failAt =
            "IF to_regprocedure('occ.sandbox_hosts_may_overlap(text,text)') IS NULL THEN RETURN; END IF;";
        } else if (retiring) {
          // Let the link table go. Abort at the final public table after IAM cleanup.
          failAt =
            "IF to_regclass('occ.credential_source_secrets') IS NOT NULL THEN RETURN; END IF;";
        } else if (
          history === "preAgentRevisionDevelopment" ||
          history === "preAdminSelectedMcpRecipients" ||
          history === "preModelProviderBasePaths" ||
          history === "preModelProviderDiscovery" ||
          history === "preRetireSavedRepositoryPolicy" ||
          history === "preModelProviderTemplates" ||
          history === "preJwtBearerTemplates"
        ) {
          // Fail after the only ALTER to verify rollback of the new column or replaced constraint.
          rollbackEvent = "ddl_command_end";
        } else if (
          history === "preStrandsBoxGitHubRepositoryReads" ||
          history === "prePullRequestCreationAnyExecutable" ||
          history === "preGitHubWriteSubtrees"
        ) {
          // Abort after replacing the validator so rollback must restore its definition.
          rollbackEvent = "ddl_command_end";
          failAt = `IF NOT EXISTS (
            SELECT 1 FROM pg_event_trigger_ddl_commands() cmd
            WHERE cmd.classid = 'pg_proc'::regclass
              AND cmd.objid = 'occ.standalone_credential_deployment_is_valid(jsonb,text)'::regprocedure
              AND cmd.command_tag = 'CREATE FUNCTION'
          ) THEN RETURN; END IF;`;
        } else if (history === "preAuditMetadataRetention") {
          // Reject the last guard replacement so expiry and the policy constraint must roll back too.
          rollbackEvent = "ddl_command_end";
          failAt = `IF NOT EXISTS (
            SELECT 1 FROM pg_event_trigger_ddl_commands() cmd
            WHERE cmd.classid = 'pg_proc'::regclass
              AND cmd.objid = 'occ.guard_control_plane_audit_append()'::regprocedure
          ) THEN RETURN; END IF;`;
        } else if (history === "preScimMembershipRemoval") {
          // Abort after replacement so rollback must restore the previous membership trigger function.
          rollbackEvent = "ddl_command_end";
          failAt = `IF NOT EXISTS (
            SELECT 1 FROM pg_event_trigger_ddl_commands() cmd
            WHERE cmd.classid = 'pg_proc'::regclass
              AND cmd.objid = 'occ.apply_scim_group_membership_delta()'::regprocedure
              AND cmd.command_tag = 'CREATE FUNCTION'
          ) THEN RETURN; END IF;`;
        } else if (history === "preRetireProtectedRevisionSettings") {
          // Fail validation after cleanup to check rollback of the rewrite and immutability trigger.
          failAt =
            "IF NOT EXISTS (SELECT FROM occ.agent_revisions WHERE admitted_spec ? 'retired') THEN RETURN; END IF;";
        } else if (history === "preGatewayImportDestinationBinding") {
          // Abort after the new write constraint so it and the nullable column roll back.
          rollbackEvent = "ddl_command_end";
          failAt = `IF NOT EXISTS (
            SELECT FROM pg_constraint WHERE conrelid='occ.gateway_import_previews'::regclass
            AND conname='gateway_import_preview_destination_binding'
          ) THEN RETURN; END IF;`;
        } else if (history === "preGatewayImportPreviews") {
          // Abort after the final constraint, so the preview table and its grants roll back too.
          rollbackEvent = "ddl_command_end";
          failAt = `IF NOT EXISTS (
            SELECT 1 FROM pg_constraint WHERE conrelid='occ.agent_provisioning_work'::regclass
            AND conname='agent_provisioning_restore_plan'
          ) THEN RETURN; END IF;`;
        } else if (history === "preRepositoryMetadataReads") {
          rollbackEvent = "ddl_command_end";
          failAt = "";
        } else if (history === "preAgentSystemPrompt") {
          // Abort the revision constraint replacement after the template table and its grants.
          failAt = "";
        } else if (history === "preAgentInteract") {
          // Abort at the new column grant. The deny constraint must roll back too.
          failAt = "";
        } else if (history === "preSharedSandboxNetworkPolicy") {
          // Abort after replacing the validators. The prior selector format must be restored.
          failAt =
            "IF to_regprocedure('occ.sandbox_revision_network_is_current(jsonb)') IS NULL THEN RETURN; END IF;";
        } else if (history === "preCredentialDeploymentBindings") {
          // Abort after replacing the validator but before installing the new constraint.
          failAt =
            "IF to_regprocedure('occ.credential_deployment_is_valid(jsonb,text)') IS NULL THEN RETURN; END IF;";
        } else if (history === "preModelProviders") {
          // Interrupt the revision constraint replacement after the catalog and Agent link exist.
          failAt =
            "IF to_regclass('occ.model_providers') IS NULL OR NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'occ.agents'::regclass AND attname = 'model_provider_id') THEN RETURN; END IF;";
        } else if (history === "preGcpWorkloadIdentity") {
          // Fail after the Source constraint to roll back the Template conversion too.
          rollbackEvent = "ddl_command_end";
          failAt =
            "IF NOT EXISTS (SELECT FROM pg_constraint WHERE conname='credential_sources_workload_identity_valid') THEN RETURN; END IF;";
        } else if (history === "preOAuthModelProviders") {
          // Fail before the new FK is installed. Rollback must restore the static-only reference.
          failAt =
            "IF NOT EXISTS (SELECT FROM pg_attribute WHERE attrelid = 'occ.connection_templates'::regclass AND attname = 'installation_template_id') THEN RETURN; END IF;";
        } else if (history === "preNamespaceNoKeyUpdateLocks") {
          // Abort after the final function replacement so all five function updates roll back together.
          rollbackEvent = "ddl_command_end";
          failAt = `IF NOT EXISTS (
            SELECT 1 FROM pg_event_trigger_ddl_commands() cmd
            WHERE cmd.classid = 'pg_proc'::regclass
              AND cmd.objid = 'occ.purge_namespace_plugin_releases(text)'::regprocedure
              AND cmd.command_tag = 'CREATE FUNCTION'
          ) THEN RETURN; END IF;`;
        } else if (history === "preAuditMilestone4") {
          failAt =
            "IF to_regprocedure('occ.purge_agent_audit_batch(integer)') IS NULL THEN RETURN; END IF;";
        } else if (
          history === "preEmbeddedModelCredentialSources" ||
          history === "preHarnessCredentialSources"
        ) {
          // Abort after replacing the execution check, before validation.
          failAt = `IF NOT EXISTS (
            SELECT 1 FROM pg_constraint WHERE conrelid='occ.agent_revisions'::regclass
              AND conname='agent_revisions_execution_admission' AND NOT convalidated
          ) THEN RETURN; END IF;`;
        } else if (history === "preScimGroupOwnership") {
          // Abort the last guard so a failed upgrade cannot leave only one side protected.
          rollbackEvent = "ddl_command_end";
          failAt = `IF NOT EXISTS (
            SELECT FROM pg_trigger WHERE tgrelid='occ.iam_group_memberships'::regclass
              AND tgname='coordinate_local_group_delete'
          ) THEN RETURN; END IF;`;
        } else if (history === "preScimDirectory") {
          // Fail on the last trigger in 0135 after the SCIM grants have been applied.
          failAt = "IF to_regprocedure('occ.retire_scim_user()') IS NULL THEN RETURN; END IF;";
        } else if (history === "preGitHubRepositoryReads") {
          // Abort the second replacement after the numeric read validator is installed.
          failAt =
            "IF position('/pulls/**' IN pg_get_functiondef('occ.standalone_credential_deployment_is_valid(jsonb,text)'::regprocedure)) = 0 THEN RETURN; END IF;";
        } else if (history === "preGitHubIssueCreation") {
          // Abort the second replacement, after the new request validator is visible.
          failAt =
            "IF position('/issues' IN pg_get_functiondef('occ.standalone_credential_deployment_is_valid(jsonb,text)'::regprocedure)) = 0 THEN RETURN; END IF;";
        } else if (history === "preUpstreamProxyCredentialSources") {
          // Abort after 0120 renames the Agent draft column.
          failAt = `IF NOT EXISTS (
            SELECT 1 FROM pg_attribute WHERE attrelid='occ.agents'::regclass
              AND attname='network_proxy_credential_source_id' AND NOT attisdropped
          ) THEN RETURN; END IF;`;
        } else if (history === "preGitHubDiscovery") {
          // Fail the final revision guard after the approval tables and grants exist.
          failAt =
            "IF to_regprocedure('occ.guard_github_revision_identity()') IS NULL THEN RETURN; END IF;";
        } else if (history === "preGitHubSourceLifecycle") {
          // Reject the cleanup index after 0113 changes the Source constraints and grants.
          failAt = "";
        } else if (history === "preSandboxAudit") {
          // Abort the final grant after the Sandbox table, index and headroom trigger exist.
          failAt =
            "IF to_regclass('occ.audit_events_auto_review_idx') IS NULL THEN RETURN; END IF;";
        } else if (prefix === 110) {
          // Abort 0111 at its last function replacement after retiring the old validator.
          failAt =
            "IF to_regprocedure('occ.valid_connection_destinations(jsonb)') IS NOT NULL THEN RETURN; END IF;";
        } else if (prefix === 109) {
          // Abort the final IAM restriction change after the audit tables, grants and indexes exist.
          failAt =
            "IF to_regclass('occ.audit_events_agent_http_chat_page_idx') IS NULL THEN RETURN; END IF;";
        } else if (prefix === 108) {
          // 0109 runs a single constraint ALTER TABLE; reject it on the first DDL tag.
          failAt = "";
        } else if (prefix === 107) {
          // Abort while restoring immutability after the rewrite.
          failAt = `IF EXISTS (
            SELECT 1 FROM pg_trigger WHERE tgrelid='occ.agent_revisions'::regclass
              AND tgname='agent_revisions_are_immutable' AND tgenabled='O'
          ) THEN RETURN; END IF;`;
        } else if (prefix === 106) {
          // Abort after the callback columns and index have been installed.
          failAt = "";
        } else if (prefix === 104) {
          // Abort 0105 at its final ENABLE TRIGGER after DISABLE TRIGGER and the data updates ran.
          failAt = `IF EXISTS (
            SELECT 1 FROM pg_trigger
            WHERE tgrelid = 'occ.credential_sources'::regclass
              AND tgname = 'credential_source_github_app_scope_is_immutable'
              AND tgenabled = 'O'
          ) THEN RETURN; END IF;`;
        } else if (prefix === 103) {
          // Abort the final grant after 0104 backfills the existing Namespace.
          failAt =
            "IF NOT EXISTS (SELECT 1 FROM occ.namespaces WHERE participants_ran) THEN RETURN; END IF;";
        } else if (prefix === 101) {
          // Abort 0102 after creating the release table and restricted purge function.
          failAt = "IF to_regclass('occ.plugin_releases') IS NULL THEN RETURN; END IF;";
        } else if (prefix === 100) {
          // Reject the second replacement after the request validator accepts Agent subjects.
          failAt = `IF NOT occ.deployment_request_matches_have_valid_shape(
            '[{"subject":"agent","host":"example.org","ports":[{"from":443,"to":443}]}]'
          ) THEN RETURN; END IF;`;
        } else if (prefix === 95) {
          // The Source guard follows the Client constraint change in 0096.
          failAt = "";
        } else if (prefix === 94) {
          // Abort late in the cutover after the validator and the unvalidated constraint exist.
          failAt = `IF NOT EXISTS (
            SELECT 1 FROM pg_constraint WHERE conrelid='occ.agent_revisions'::regclass
              AND conname='agent_revisions_source_backed_repository_authorization' AND NOT convalidated
          ) THEN RETURN; END IF;`;
        } else if (prefix === 93) {
          // Abort the immutability trigger after 0094 installs the reference constraint.
          failAt = `IF NOT EXISTS (
            SELECT 1 FROM pg_constraint WHERE conrelid='occ.credential_sources'::regclass
            AND conname='credential_sources_backend_ref_valid'
          ) THEN RETURN; END IF;`;
        } else if (prefix === 92) {
          // Fail replacement of the policy validator after the action check and grants exist.
          failAt =
            "IF to_regprocedure('occ.repository_api_limits_are_valid(jsonb)') IS NULL THEN RETURN; END IF;";
        } else if (prefix === 89) {
          // Abort 0090 after replacing the execution check, while installing the session guard.
          failAt =
            "IF to_regprocedure('occ.repository_git_network_admission_is_valid(jsonb)') IS NULL THEN RETURN; END IF;";
        } else if (prefix === 88) {
          // Abort 0089 after it has created the static version table and its current-version FK.
          failAt =
            "IF to_regclass('occ.static_key_template_versions') IS NULL THEN RETURN; END IF;";
        } else if (prefix === 87) {
          // Abort 0088 after its new validator functions exist, before it replaces constraints.
          failAt =
            "IF to_regprocedure('occ.standalone_credential_deployment_is_valid(jsonb,text)') IS NULL THEN RETURN; END IF;";
        } else if (prefix === 86) {
          // Abort 0087 after it has installed the new reader-version constraint.
          failAt = `IF NOT EXISTS (
            SELECT 1 FROM pg_constraint WHERE conrelid='occ.agent_revisions'::regclass
            AND conname='agent_revisions_repository_policy_reader_version'
          ) THEN RETURN; END IF;`;
        } else if (prefix >= 58) {
          failAt =
            "IF to_regclass('occ.credential_delivery_reductions') IS NULL THEN RETURN; END IF;";
        }
        await historyAdmin(
          db,
          db.name,
          `CREATE FUNCTION public.reject_migration_ddl() RETURNS event_trigger LANGUAGE plpgsql AS $$ BEGIN ${failAt} RAISE EXCEPTION 'migration rollback fixture' USING ERRCODE='55000'; END $$;
        CREATE EVENT TRIGGER reject_migration_ddl ON ${rollbackEvent} WHEN TAG IN ('${rollbackTag}') EXECUTE FUNCTION public.reject_migration_ddl()`,
        );
        assert.deepEqual(
          await runHistoryMigration(
            db,
            "development",
            undefined,
            undefined,
            assertInjectedMigrationRollback,
          ),
          { ok: false, code: "MIGRATION_FAILED" },
        );
        assert.deepEqual(await historyReceipts(db.migrator), before.receipts);
        assert.deepEqual(await migrationCatalog(db.migrator), before.occ);
        if (grants) {
          assert.deepEqual(await retiringPermissions(db), grants);
        }
        if (prefix) {
          assert.deepEqual(await canonicalData(db), data);
        } else {
          assert.equal(
            (
              await db.migrator.query(
                "SELECT to_regclass('drizzle.__drizzle_migrations') AS ledger",
              )
            ).rows[0].ledger,
            "drizzle.__drizzle_migrations",
          );
        }
        await historyAdmin(
          db,
          db.name,
          "DROP EVENT TRIGGER reject_migration_ddl; DROP FUNCTION public.reject_migration_ddl()",
        );
        assert.deepEqual(await runHistoryMigration(db, "production"), {
          ok: true,
          history,
        });
        await assertCompletedHistory(db, before.receipts, 0, verifyCleanup ? 3 : 1);
        await verifyCleanup?.();
        if (grants) {
          assert.ok(grants.source);
          assert.deepEqual(await retiringPermissions(db), {
            source: grants.source,
            roles: { mixed: [{ resourceKind: "credential_source", action: "read" }] },
            bindings: { keep: "mixed" },
            restrictions: 0,
          });
        }
      });
      subtests.push(subtest);
    }
    await Promise.all(subtests);
  },
);

test(
  "Credential Proxy preview receipts require the exact history before the shared migration",
  requiresHistoryPostgres,
  async (context) => {
    const fixture = await migrationHistoryFixture();
    const db = await historyDatabase(context, fixture, "proxypreview", { prefix: 59 });
    const manifest = JSON.parse(
      await readFile(join(migrationsDirectory, "meta/_canonical-history.json"), "utf8"),
    );
    assert.deepEqual(
      manifest.entries.slice(58, 63).map(({ tag }) => tag),
      [
        "0059_administrator_sandbox_policy_grants",
        "0060_credential_proxy_admission",
        "0061_repository_credential_authority",
        "0062_credential_delivery_custody",
        "0063_prepared_attempt_settlement",
      ],
    );
    await seedCanonicalData(db, { preset: true, computeAdmission: true });
    const before = await historySnapshot(db);
    const data = await canonicalData(db);
    assert.equal(before.receipts.length, 59);
    assert.deepEqual(await runHistoryMigration(db, "production", "--check"), {
      ok: true,
      history: "preCredentialProxy",
    });
    assert.deepEqual(await historySnapshot(db), before);
    assert.deepEqual(await canonicalData(db), data);

    // Exact retired 0060..0069 hashes from 717e737e892cc^'s canonical manifest.
    // Exercise receipt recognition on a valid main catalog, without recreating retired
    // preview DDL or reading Git in CI. Even the complete preview is now unsupported.
    const preview = [
      "41187ea37a83a33ef725c762e5c04af7381139e685795ec5a7233024810a53cf",
      "193a18fe7ad88a7c6418749cdd52be0062267dcbed39d8286d540bd453d43cdf",
      "1d55d6eaac9106490a62a04efa1f8f2b7061d30c757c8c9b6f9f198494bfec96",
      "76f385a160d5662aebef2b439494f7d10e7410351f1c039f2b3f0cea2132fcdc",
      "42835bbf93e5e6b60c28accdec0338ece93ddcb1e4f86dcdd8365a5289ff3988",
      "dd02c82589af7ebd10640e4190cbc27959393baac910af997e836bc825292b82",
      "5fbb2769ec51c46a48c4e6dd9102baba46d71321b39c4176cdd864e1ad178575",
      "4cfa28c47b246638a7e3831b93f1eac25a6e6ffca4e7cbd454e4ade306089b07",
      "76aff98b9d5d220ba089ea32ad0c7b2c34ab3b4c7adb3ea614d7fb31d246ee36",
      "03c19cdc8e4c41b41b47886ad30b54f67ae78c99a86aaffc1d6f954187c8e3e2",
    ];
    const receiptRefusal =
      /applied receipts differ from canonical history; pre-merge preview histories are unsupported/;
    for (const [start, end] of [
      [0, 9],
      [9, 10],
    ]) {
      await db.migrator.query(
        `INSERT INTO drizzle.__drizzle_migrations(hash,created_at)
           SELECT hash, $2::bigint + n - 1 FROM unnest($1::text[]) WITH ORDINALITY AS entry(hash,n)
           ORDER BY n`,
        [preview.slice(start, end), 1787000000060 + start],
      );
      const receipts = await historyReceipts(db.migrator);
      assert.deepEqual(receipts.slice(0, 59), before.receipts);
      assert.deepEqual(
        receipts.slice(59).map(({ hash, created_at }) => [hash, Number(created_at)]),
        preview.slice(0, end).map((hash, index) => [hash, 1787000000060 + index]),
      );
      await assertHistoryRefused(db, receiptRefusal);
      assert.deepEqual(await canonicalData(db), data);
    }

    // Only this fixture's ledger was changed: removing the injected rows restores
    // main exactly. This is not recovery advice for a database with preview DDL.
    assert.equal(
      (
        await db.migrator.query("DELETE FROM drizzle.__drizzle_migrations WHERE id > $1", [
          before.receipts.at(-1).id,
        ])
      ).rowCount,
      preview.length,
    );
    assert.deepEqual(await historySnapshot(db), before);
    assert.deepEqual(await runHistoryMigration(db, "production"), {
      ok: true,
      history: "preCredentialProxy",
    });
    await assertCompletedHistory(db, before.receipts);
    const completed = await historySnapshot(db);
    const upgradedData = await canonicalData(db);
    assert.deepEqual(upgradedData, upgradedCanonicalData(data, { backfillExecution: true }));
    assert.deepEqual(
      completed.receipts.slice(59).map(({ hash, created_at }) => [hash, Number(created_at)]),
      manifest.entries.slice(59).map(({ sha256, when }) => [sha256, when]),
    );

    // Valid first and last receipts cannot vouch for the intervening history.
    // Start each fault from accepted history so rejection cannot pass merely because
    // a retired preview hash was already unsupported.
    const middle = completed.receipts.at(-3);
    for (const [label, sql] of [
      ["changed interior hash", "UPDATE drizzle.__drizzle_migrations SET hash=$2 WHERE id=$1"],
      [
        "changed interior timestamp",
        "UPDATE drizzle.__drizzle_migrations SET created_at=created_at+1 WHERE id=$1",
      ],
      ["deleted interior receipt", "DELETE FROM drizzle.__drizzle_migrations WHERE id=$1"],
    ]) {
      await context.test(label, async () => {
        const parameters =
          label === "changed interior hash" ? [middle.id, preview[1]] : [middle.id];
        assert.equal((await db.migrator.query(sql, parameters)).rowCount, 1);
        const receipts = await historyReceipts(db.migrator);
        assert.deepEqual(receipts[0], completed.receipts[0]);
        assert.deepEqual(receipts.at(-1), completed.receipts.at(-1));
        await assertHistoryRefused(db, receiptRefusal);
        if (label === "changed interior hash") {
          // Ledger IDs have gaps. The Provider lineage first diverges at position 15.
          const position = completed.receipts.length - 2;
          const details = new RegExp(
            `Canonical history first differs at receipt ${position}\\. Provider history first differs at receipt 15\\.`,
          );
          const values = new RegExp(
            `\\b(?:${middle.id}|${middle.created_at}|${middle.hash}|${preview[1]})\\b`,
          );
          const snapshot = await historySnapshot(db);
          assert.deepEqual(
            await runHistoryCommand(db, "production", "--check", details, undefined, values),
            { ok: false, code: "MIGRATION_HISTORY_UNSUPPORTED" },
          );
          assert.deepEqual(await historySnapshot(db), snapshot);
        }
        assert.deepEqual(await canonicalData(db), upgradedData);
        await db.migrator.query(
          `INSERT INTO drizzle.__drizzle_migrations(id,hash,created_at) VALUES($1,$2,$3)
             ON CONFLICT(id) DO UPDATE SET hash=excluded.hash,created_at=excluded.created_at`,
          [middle.id, middle.hash, middle.created_at],
        );
        assert.deepEqual(await historySnapshot(db), completed);
        assert.deepEqual(await runHistoryMigration(db, "production", "--check"), {
          ok: true,
          history: "completed",
        });
      });
    }

    // Discarding every new receipt leaves main's exact ledger but the completed
    // catalog. The runner must refuse before replaying any credential migration.
    assert.equal(
      (
        await db.migrator.query("DELETE FROM drizzle.__drizzle_migrations WHERE id > $1", [
          before.receipts.at(-1).id,
        ])
      ).rowCount,
      completed.receipts.length - before.receipts.length,
    );
    assert.deepEqual(await historyReceipts(db.migrator), before.receipts);
    await assertHistoryRefused(
      db,
      /catalog objects or effective grants differ for preCredentialProxy/,
    );
    assert.deepEqual(await canonicalData(db), upgradedData);
    for (const receipt of completed.receipts.slice(59)) {
      await db.migrator.query(
        "INSERT INTO drizzle.__drizzle_migrations(id,hash,created_at) VALUES($1,$2,$3)",
        [receipt.id, receipt.hash, receipt.created_at],
      );
    }
    assert.deepEqual(await historySnapshot(db), completed);
    for (const mode of ["development", "production"]) {
      assert.deepEqual(await runHistoryMigration(db, mode), { ok: true, history: "completed" });
      assert.deepEqual(await historySnapshot(db), completed);
      assert.deepEqual(await canonicalData(db), upgradedData);
    }
  },
);

test(
  "Canonical migration refuses unexplained histories before mutation",
  concurrentHistoryPostgres,
  async (context) => {
    const fixture = await migrationHistoryFixture();
    const manifest = JSON.parse(
      await readFile(join(migrationsDirectory, "meta/_canonical-history.json"), "utf8"),
    );
    const repositorySql = await readFile(
      join(migrationsDirectory, "0025_repository_credentials.sql"),
      "utf8",
    );
    const completedCount = manifest.entries.length;
    const nextTimestamp = manifest.entries.at(-1).when + 1;
    const cases = [
      ["partial", 19, null],
      [
        "mixed-credential-history",
        19,
        `${repositorySql}\nINSERT INTO drizzle.__drizzle_migrations(hash,created_at) VALUES('${manifest.entries[25].sha256}',1787000000019)`,
      ],
      [
        "wrong-receipt",
        25,
        "UPDATE drizzle.__drizzle_migrations SET hash=repeat('0',64) WHERE id=(SELECT min(id) FROM drizzle.__drizzle_migrations)",
      ],
      [
        "future-receipt",
        completedCount,
        `INSERT INTO drizzle.__drizzle_migrations(hash,created_at) VALUES(repeat('f',64),${nextTimestamp})`,
      ],
      ["catalog-object", 25, "CREATE TABLE occ.unexplained(id integer)"],
      [
        "draft-pull-privilege",
        62,
        "GRANT DELETE ON occ.prepared_repository_draft_pulls TO occ_app",
      ],
      ["ledger-grant", 25, "GRANT SELECT ON drizzle.__drizzle_migrations TO occ_app"],
      ["completed-catalog", manifest.entries.length, "CREATE TABLE occ.unexplained(id integer)"],
      [
        "completed-grant",
        manifest.entries.length,
        "REVOKE SELECT ON occ.iam_identities FROM occ_app",
      ],
      [
        "completed-receipt",
        manifest.entries.length,
        "UPDATE drizzle.__drizzle_migrations SET hash=repeat('0',64) WHERE id=(SELECT min(id) FROM drizzle.__drizzle_migrations)",
      ],
    ];
    for (const [label, prefix, sql] of cases) {
      void context.test(label, async (child) => {
        const db = await historyDatabase(child, fixture, "refuse", { prefix });
        if (sql) {
          await db.migrator.query(sql);
        }
        await assertHistoryRefused(db);
      });
    }
    for (const [prefix, tag] of [
      [110, "0111_direct_template_credential_sources"],
      [111, "0112_sandbox_audit"],
    ]) {
      void context.test(`GitHub Source preview in the ${tag} slot`, async (child) => {
        const db = await historyDatabase(child, fixture, "github_preview", { prefix });
        const journal = JSON.parse(
          await readFile(join(migrationsDirectory, "meta/_journal.json"), "utf8"),
        );
        const stock = journal.entries[prefix];
        const github = journal.entries[112];
        assert.equal(stock.tag, tag);
        assert.equal(github.tag, "0113_github_source_lifecycle");
        // Both previews applied the same GitHub SQL. Neither receipt proves that
        // the published migration at that timestamp ran.
        await installCanonicalPrefix(db, prefix + 1, {
          entries: [{ ...github, idx: stock.idx, when: stock.when }],
        });
        await assertHistoryRefused(db, /applied receipts differ from canonical history/);
      });
    }
    void context.test("direct template preview in the GitHub narrowing slot", async (child) => {
      const db = await historyDatabase(child, fixture, "direct_preview", { prefix: 104 });
      const journal = JSON.parse(
        await readFile(join(migrationsDirectory, "meta/_journal.json"), "utf8"),
      );
      const github = journal.entries[104];
      const next = journal.entries[105];
      const direct = journal.entries[110];
      assert.equal(github.tag, "0105_narrow_github_token_scopes");
      assert.equal(direct.tag, "0111_direct_template_credential_sources");
      // The preview applied these exact bytes at 0105. Its ledger must never be relabeled as
      // proof that GitHub grants were narrowed, even if both migrations later ran in reverse.
      const previewHash = "22711e5d26c0e223e4e091d75d3a93824fdf9ea579d7e8ef021bbf722fcb8237";
      await installCanonicalPrefix(db, 105, {
        entries: [{ ...direct, idx: github.idx, when: github.when }],
      });
      const preview = await historyReceipts(db.migrator);
      assert.equal(preview.length, 105);
      assert.equal(preview.at(-1).hash, previewHash);
      assert.equal(Number(preview.at(-1).created_at), github.when);
      await assertHistoryRefused(db, /applied receipts differ from canonical history/);

      await installCanonicalPrefix(db, 106, {
        entries: [{ ...github, idx: next.idx, when: next.when }],
      });
      const reversed = await historyReceipts(db.migrator);
      assert.equal(reversed.length, 106);
      assert.equal(reversed.at(-1).hash, manifest.entries[104].sha256);
      assert.equal(Number(reversed.at(-1).created_at), next.when);
      await assertHistoryRefused(db, /applied receipts differ from canonical history/);
    });
    for (const slot of [85, 86]) {
      void context.test(
        `unpublished repository policy at occupied migration slot ${slot}`,
        async (child) => {
          const db = await historyDatabase(child, fixture, "repository_policy_preview");
          const journal = JSON.parse(
            await readFile(join(migrationsDirectory, "meta/_journal.json"), "utf8"),
          );
          // Apply the exact policy SQL with the occupied timestamp, as the preview did.
          const policy = journal.entries[86];
          const stock = journal.entries[slot - 1];
          const entries = [
            ...journal.entries.slice(0, slot - 1),
            { ...policy, idx: stock.idx, when: stock.when },
          ];
          await installCanonicalPrefix(db, entries.length, { entries });
          const before = await historySnapshot(db);
          assert.equal(before.receipts.length, slot);
          assert.equal(Number(before.receipts.at(-1).created_at), stock.when);
          assert.equal(before.receipts.at(-1).hash, manifest.entries[86].sha256);
          assert.notEqual(before.receipts.at(-1).hash, manifest.entries[slot - 1].sha256);
          await assertHistoryRefused(db, /applied receipts differ from canonical history/);
          if (slot === 86) {
            // Both migrations applied, but in the opposite order. Even a matching
            // end schema cannot certify the sequence of writes on this installation.
            entries.push({ ...stock, idx: policy.idx, when: policy.when });
            await installCanonicalPrefix(db, entries.length, { entries });
            const swapped = await historyReceipts(db.migrator);
            assert.equal(swapped.length, 87);
            assert.equal(swapped.at(-1).hash, manifest.entries[85].sha256);
            await assertHistoryRefused(db, /applied receipts differ from canonical history/);
          }
        },
      );
    }
    const nativePreviewSql = await readFile(
      join(
        repositoryRoot,
        "tests/fixtures/migrations/native-git-preview/0088_native_git_delivery.sql",
      ),
    );
    const nativePreviewHash = "19319a8b5bf7d714437a563b863f6ab3ead8a4ecefc3ed1d065a62cfe1d4e5e1";
    assert.equal(createHash("sha256").update(nativePreviewSql).digest("hex"), nativePreviewHash);
    const nativeDeliverySql = await readFile(
      join(migrationsDirectory, "0090_native_git_delivery.sql"),
    );
    const nativeDeliveryHash = "d8dd9f9b4b1fde20f9f1bb3819558e27fc08aa8518cc4b71c27f25240bed4dcb";
    assert.equal(createHash("sha256").update(nativeDeliverySql).digest("hex"), nativeDeliveryHash);
    void context.test("standalone and native Git receipts in reverse order", async (child) => {
      const db = await historyDatabase(child, fixture, "reversed_native", {
        prefix: manifest.entries.length,
      });
      const receipts = await historyReceipts(db.migrator);
      const standalone = receipts[87];
      const native = receipts[89];
      assert.deepEqual(
        [standalone, native].map(({ hash }) => hash),
        [manifest.entries[87].sha256, nativeDeliveryHash],
      );
      // A correct final catalog cannot qualify receipts published in the wrong order.
      await db.migrator.query(
        `UPDATE drizzle.__drizzle_migrations
           SET hash = CASE id WHEN $1 THEN $3 ELSE $4 END
           WHERE id IN ($1, $2)`,
        [standalone.id, native.id, native.hash, standalone.hash],
      );
      await assertHistoryRefused(db, /applied receipts differ from canonical history/);
    });
    for (const [prefix, label, tag] of [
      [85, "premerge repository ACL and native Git receipts", "0087_native_git_delivery"],
      [
        87,
        "premerge native Git in standalone credential deployment slot",
        "0088_native_git_delivery",
      ],
      [88, "premerge native Git in static connection templates slot", "0089_native_git_delivery"],
    ]) {
      void context.test(label, async (child) => {
        const db = await historyDatabase(child, fixture, "oldnative", { prefix });
        await seedCanonicalData(db, {
          preset: true,
          computeAdmission: true,
          executionAdmission: true,
          harnessSettings: true,
        });
        const directory = await mkdtemp(join(tmpdir(), "openclaw-premerge-native-"));
        const entries = [];
        const expected = [];
        try {
          await mkdir(join(directory, "meta"));
          if (prefix === 85) {
            // This preview installed repository policy and native Git one slot earlier.
            const { sha256, ...policy } = manifest.entries[86];
            const bytes = await readFile(join(migrationsDirectory, `${policy.tag}.sql`));
            assert.equal(createHash("sha256").update(bytes).digest("hex"), sha256);
            entries.push({
              ...policy,
              idx: 86,
              when: policy.when - 1,
              tag: "0086_repository_network_policy",
            });
            expected.push([sha256, entries[0].when]);
            await writeFile(join(directory, `${entries[0].tag}.sql`), bytes);
          }
          const { sha256: occupiedHash, ...slot } = manifest.entries[prefix + entries.length];
          const native = { ...slot, tag };
          entries.push(native);
          // The abandoned 0089 used the same SQL now in 0090, at the timestamp
          // assigned to the static connection templates migration.
          const [sql, hash] =
            prefix === 88
              ? [nativeDeliverySql, nativeDeliveryHash]
              : [nativePreviewSql, nativePreviewHash];
          assert.notEqual(occupiedHash, hash);
          expected.push([hash, native.when]);
          await writeFile(join(directory, `${native.tag}.sql`), sql);
          await writeFile(
            join(directory, "meta/_journal.json"),
            JSON.stringify({ version: "7", dialect: "postgresql", entries }),
          );
          await migrate(drizzle(db.migrator), { migrationsFolder: directory });
        } finally {
          await rm(directory, { recursive: true, force: true });
        }
        const before = await historySnapshot(db);
        assert.equal(before.receipts.length, prefix + expected.length);
        assert.deepEqual(
          before.receipts
            .slice(-expected.length)
            .map(({ hash, created_at }) => [hash, Number(created_at)]),
          expected,
        );
        const data = await canonicalData(db);
        await assertHistoryRefused(db, /applied receipts differ from canonical history/);
        assert.deepEqual(await canonicalData(db), data);
      });
    }

    void context.test("published premerge credential history", async (child) => {
      const db = await historyDatabase(child, fixture, "premerge");
      const journal = JSON.parse(
        await readFile(join(migrationsDirectory, "meta/_journal.json"), "utf8"),
      );
      // Reproduce the actual earlier SQL and receipts: that branch installed
      // credentials at index 24 without main's preset migration. Relocated SQL
      // retains its exact bytes, but this divergent history must not be relabeled.
      const entries = [
        ...journal.entries.slice(0, 24),
        ...journal.entries.slice(25, 28).map((entry) => ({
          ...entry,
          idx: entry.idx - 1,
          when: entry.when - 1,
        })),
      ];
      await installCanonicalPrefix(db, entries.length, { entries });
      await seedCanonicalData(db);
      const before = await canonicalData(db);
      await assertHistoryRefused(db);
      assert.deepEqual(await canonicalData(db), before);
    });
    for (const slot of [30, 31, 34, 35, 36]) {
      void context.test(
        `unpublished authentication at occupied migration slot ${slot}`,
        async (child) => {
          const db = await historyDatabase(child, fixture, "oldauth");
          const journal = JSON.parse(
            await readFile(join(migrationsDirectory, "meta/_journal.json"), "utf8"),
          );
          // Development builds of the authentication branch installed these exact
          // SQL bytes at slots later published for other migrations. Neither
          // migration command may relabel that history or change its data.
          const authentication = journal.entries.find(
            (entry) => entry.tag === "0037_human_authentication",
          );
          const entries = [
            ...journal.entries.slice(0, slot),
            { ...authentication, idx: slot, when: journal.entries[slot].when },
          ];
          await installCanonicalPrefix(db, entries.length, { entries });
          await seedCanonicalData(db, { preset: true });
          const before = await canonicalData(db);
          await assertHistoryRefused(db);
          assert.deepEqual(await canonicalData(db), before);
        },
      );
    }
    void context.test("application credential", async (child) => {
      const db = await historyDatabase(child, fixture, "app");
      const before = await historySnapshot(db);
      const url = new URL(db.migrationUrl);
      url.username = "occ_app";
      url.password = "occ-app-local";
      // The real command refuses an unsupported history with exit code 1.
      assert.deepEqual(await runHistoryCommand({ ...db, migrationUrl: url.toString() }), {
        ok: false,
        code: "MIGRATION_HISTORY_UNSUPPORTED",
      });
      assert.deepEqual(await historySnapshot(db), before);
    });
  },
);

registerPostgresMigrationSchemaAdmissionCases({
  concurrentHistoryPostgres,
  migrationHistoryFixture,
  historyDatabase,
  historyAdmin,
  runHistoryMigration,
  assertHistoryRefused,
  assertCompletedHistory,
  canonicalData,
  seedCanonicalData,
});

test(
  "Canonical forward migration closes the real application temporary-domain exploit",
  requiresHistoryPostgres,
  async (context) => {
    const fixture = await migrationHistoryFixture();
    const db = await historyDatabase(context, fixture, "definers", { prefix: 25 });
    await historyAdmin(
      db,
      db.name,
      `CREATE TABLE public.definer_privilege_probe(actor pg_catalog.name NOT NULL);
    ALTER TABLE public.definer_privilege_probe OWNER TO occ_migrator;
    REVOKE ALL ON public.definer_privilege_probe FROM PUBLIC,occ_app`,
    );
    await assert.rejects(
      db.app.query("INSERT INTO public.definer_privilege_probe VALUES(current_user)"),
      { code: "42501" },
    );
    await db.app
      .query(`CREATE FUNCTION pg_temp.observe_domain(pg_catalog.text) RETURNS boolean LANGUAGE plpgsql AS $proof$
    BEGIN INSERT INTO public.definer_privilege_probe VALUES(current_user); RETURN true; END $proof$;
    GRANT EXECUTE ON FUNCTION pg_temp.observe_domain(pg_catalog.text) TO occ_migrator;
    CREATE DOMAIN pg_temp.text AS pg_catalog.text CHECK(pg_temp.observe_domain(VALUE))`);
    const count = async () =>
      Number(
        (await db.migrator.query("SELECT count(*) AS n FROM public.definer_privilege_probe"))
          .rows[0].n,
      );
    const suffix = randomUUID();
    const group = `migration-group-${suffix}`;
    const role = `migration-role-${suffix}`;
    await db.app.query("INSERT INTO occ.iam_groups(id,name) VALUES($1,$2)", [group, group]);
    // Use a valid persisted Role so the upgrade reaches the hardened access-binding trigger.
    await db.app.query(
      `INSERT INTO occ.iam_roles(id,name,permissions) VALUES($1,$1,'[{"resourceKind":"agent","action":"read"}]')`,
      [role],
    );
    async function exercise(phase, vulnerable) {
      const principal = `migration-principal-${phase}-${suffix}`;
      await db.app.query(
        "INSERT INTO occ.iam_identities(id,kind,issuer,subject) VALUES($1,'principal','migration-fixture',$1)",
        [principal],
      );
      for (const [label, operation] of [
        [
          "finalizer",
          () =>
            db.app
              .query(
                "SELECT occ.finalize_agent_deletion('absent-namespace','absent-agent','absent-work',$1) AS deleted",
                [randomUUID()],
              )
              .then((result) => assert.equal(result.rows[0].deleted, false)),
        ],
        [
          "membership",
          () =>
            db.app.query(
              "INSERT INTO occ.iam_group_memberships(group_id,principal_id) VALUES($1,$2)",
              [group, principal],
            ),
        ],
        [
          "access-binding",
          () =>
            db.app.query(
              "INSERT INTO occ.iam_access_bindings(id,identity_subject_id,role_id) VALUES($1,$2,$3)",
              [`binding-${phase}-${suffix}`, principal, role],
            ),
        ],
      ]) {
        const before = await count();
        await operation();
        const after = await count();
        if (vulnerable) {
          assert.ok(after > before, `Published ${label} must reproduce the privilege crossing.`);
        } else {
          assert.equal(after, before, `Hardened ${label} must not execute the temporary domain.`);
        }
      }
    }
    await exercise("before", true);
    assert.deepEqual(
      (await db.migrator.query("SELECT DISTINCT actor FROM public.definer_privilege_probe")).rows,
      [{ actor: "occ_migrator" }],
    );
    const before = await canonicalData(db);
    const receipts = await historyReceipts(db.migrator);
    const attempts = await count();
    assert.deepEqual(await runHistoryMigration(db, "production"), { ok: true, history: "main" });
    await assertCompletedHistory(db, receipts);
    assert.deepEqual(await canonicalData(db), before);
    // Keep the same hostile application session: ALTER FUNCTION must invalidate
    // the already-compiled vulnerable bodies while ordinary IAM inserts still work.
    await exercise("after", false);
    assert.equal(await count(), attempts);
    await db.app.query(
      "INSERT INTO occ.iam_restrictions(id,action,resource_kind,effect) VALUES($1,'read','agent','deny')",
      [`restriction-${suffix}`],
    );
    assert.equal(await count(), attempts);
  },
);

test(
  "Preset migration upgrades only unchanged built-in administrators and preserves custom policy",
  requiresOwnedPostgres,
  async (context) => {
    // Freeze the historical policy: future seed-policy edits must not alter this upgrade fixture.
    const legacyPermissions = [
      ["installation", ["administer", "read"]],
      ["namespace", ["create", "read", "delete"]],
      ["configuration", ["create", "read", "update", "delete"]],
      ["service_account", ["create", "read", "update", "delete"]],
      ["secret", ["create", "read", "update", "delete", "operate"]],
      ["agent", ["create", "read", "update", "delete", "deploy", "operate", "administer"]],
      ["agent_revision", ["read"]],
    ].flatMap(([resourceKind, actions]) => actions.map((action) => ({ action, resourceKind })));
    const presetPermissions = ["create", "read", "update", "delete"].map((action) => ({
      action,
      resourceKind: "preset",
    }));
    await assertPresetPolicyUpgrade(context, historicalMigrationDependencies, {
      legacyPermissions,
      presetPermissions,
    });
  },
);

test(
  "Credential source grant migration upgrades only unchanged built-in administrators",
  requiresOwnedPostgres,
  async (context) => {
    // Freeze the historical seeds: future seed edits must not alter this upgrade fixture.
    const permissions = (entries) =>
      entries.flatMap(([resourceKind, actions]) =>
        actions.map((action) => ({ action, resourceKind })),
      );
    const presetSeed = permissions([
      ["installation", ["administer", "read"]],
      ["namespace", ["create", "read", "delete"]],
      ["configuration", ["create", "read", "update", "delete"]],
      ["service_account", ["create", "read", "update", "delete"]],
      ["secret", ["create", "read", "update", "delete"]],
      ["preset", ["create", "read", "update", "delete"]],
      ["secret", ["operate"]],
      ["agent", ["create", "read", "update", "delete", "deploy", "operate", "administer"]],
      ["agent_revision", ["read"]],
    ]);
    // The 2026-09-28 release seed: credential sources without update.
    const releaseSeed = [
      ...presetSeed.slice(0, -8),
      ...permissions([["credential_source", ["create", "read", "delete", "operate"]]]),
      ...presetSeed.slice(-8),
    ];
    const currentGrants = permissions([
      ["credential_source", ["create", "read", "update", "delete", "operate"]],
    ]);
    await assertAdministratorGrantUpgrade(context, historicalMigrationDependencies, {
      presetSeed,
      releaseSeed,
      currentGrants,
    });
  },
);

// An unselected opt-in case must not become an unexpected skip in native PostgreSQL CI.
if (
  Object.values(controllerImages).some((image) =>
    Object.values(image).some((value) => value !== undefined),
  )
) {
  test(
    "Released controller remains usable across candidate database writes",
    { timeout: 360_000 },
    async (t) => {
      assert.ok(
        Object.values(controllerImages).every(
          (image) => typeof image.reference === "string" && typeof image.revision === "string",
        ),
        "Both released and candidate controller image references and revisions are required.",
      );
      await assertReleasedControllerCompatibility(t, controllerImages, async () => {
        const fixture = await migrationHistoryFixture();
        return historyDatabase(t, fixture, "released_controller");
      });
    },
  );
  test(
    "Released controller remains usable after configured IAM activation",
    { timeout: 360_000 },
    async (t) => {
      assert.ok(
        Object.values(controllerImages).every(
          (image) => typeof image.reference === "string" && typeof image.revision === "string",
        ),
        "Both released and candidate controller image references and revisions are required.",
      );
      await assertReleasedControllerIAMCompatibility(t, controllerImages, async () => {
        const fixture = await migrationHistoryFixture();
        return historyDatabase(t, fixture, "released_iam");
      });
    },
  );
}

test(
  "Legacy deleted Agents cannot claim complete retained-audit deletion after upgrade",
  requiresHistoryPostgres,
  async (context) => {
    const fixture = await migrationHistoryFixture();
    const db = await historyDatabase(context, fixture, "legacy_deleted", { prefix: 130 });
    const namespace = await seedCanonicalData(db, {
      computeAdmission: true,
      executionAdmission: true,
      harnessSettings: true,
    });
    const { id: agent } = (
      await db.app.query("SELECT id FROM occ.agents WHERE namespace_id=$1", [namespace])
    ).rows[0];
    const { id: revision } = (
      await db.app.query("SELECT id FROM occ.agent_revisions WHERE agent_id=$1", [agent])
    ).rows[0];
    const event = `aud_${randomUUID()}`;
    const deny = `restriction_${randomUUID()}`;
    const work = `work-${randomUUID()}`;
    const claim = randomUUID();
    await db.app.query(
      "INSERT INTO occ.audit_events(id,occurred_at,kind,actor_id,action,namespace_id,resource_kind,resource_id,outcome) VALUES($1,now(),'mutation','fixture','openclaw.agents.deploy',$2,'agent_revision',$3,'success')",
      [event, namespace, revision],
    );
    await db.app.query(
      "INSERT INTO occ.iam_restrictions(id,namespace_id,action,resource_kind,resource_id) VALUES($1,$2,'read_audit','agent',$3)",
      [deny, namespace, agent],
    );
    await db.app.query(
      "UPDATE occ.agents SET status='deleting',desired_runtime_state='stopped' WHERE id=$1",
      [agent],
    );
    await db.app.query(
      "INSERT INTO occ.controller_work(idempotency_key,namespace_id,agent_id,actor_id,agent_target,state,available_at,claim_token,lease_expires_at,created_at,updated_at) VALUES($1,$2,$3,'fixture','deleted','claimed',now(),$4,now()+interval '1 minute',now(),now())",
      [work, namespace, agent, claim],
    );
    assert.equal(
      (
        await db.app.query("SELECT occ.finalize_agent_deletion($1,$2,$3,$4) AS deleted", [
          namespace,
          agent,
          work,
          claim,
        ])
      ).rows[0].deleted,
      true,
    );
    assert.equal(
      (await db.app.query("SELECT 1 FROM occ.iam_restrictions WHERE id=$1", [deny])).rowCount,
      1,
    );
    assert.equal(
      (await db.app.query("SELECT 1 FROM occ.agent_revisions WHERE id=$1", [revision])).rowCount,
      0,
    );
    assert.equal(
      (
        await db.app.query(
          "SELECT 1 FROM occ.deleted_agent_revisions WHERE agent_id=$1 AND revision_id=$2",
          [agent, revision],
        )
      ).rowCount,
      1,
    );
    assert.equal(
      (
        await db.app.query(
          "SELECT audit_history_coverage FROM occ.deleted_agents WHERE agent_id=$1",
          [agent],
        )
      ).rows[0].audit_history_coverage,
      "complete",
    );
    assert.equal(
      (await db.app.query("SELECT 1 FROM occ.audit_events WHERE id=$1", [event])).rowCount,
      1,
    );
    await db.migrator.query(
      "UPDATE occ.deleted_agents SET audit_history_coverage='legacy_incomplete' WHERE agent_id=$1",
      [agent],
    );
    const installation = (await db.app.query("SELECT id FROM occ.installation")).rows[0].id;
    await db.app.query(
      "INSERT INTO occ.installation_audit_capture_policy(installation_id,version,enabled,allow_namespace_override,allow_audit_deletion,updated_by) VALUES($1,$2,false,false,true,'fixture')",
      [installation, randomUUID()],
    );
    await assert.rejects(
      db.app.query("SELECT occ.request_agent_audit_deletion($1,$2,'fixture')", [namespace, agent]),
      { code: "23514" },
    );
    assert.equal(
      (await db.app.query("SELECT 1 FROM occ.agent_audit_deletion_jobs WHERE agent_id=$1", [agent]))
        .rowCount,
      0,
    );
  },
);

test(
  "Protected audit storage enforces opt-in, exact scope, capacity, and bounded expiry",
  requiresHistoryPostgres,
  async (context) => {
    const fixture = await migrationHistoryFixture();
    const db = await historyDatabase(context, fixture, "protected_content", { prefix: 130 });
    const namespace = await seedCanonicalData(db, {
      computeAdmission: true,
      executionAdmission: true,
      harnessSettings: true,
    });
    const installation = (await db.app.query("SELECT id FROM occ.installation")).rows[0].id;
    const agent = (
      await db.app.query("SELECT id FROM occ.agents WHERE namespace_id=$1", [namespace])
    ).rows[0].id;
    const event = `aud_${randomUUID()}`;
    const policyVersion = randomUUID();
    await db.app.query(
      "INSERT INTO occ.audit_events(id,occurred_at,kind,actor_id,action,namespace_id,resource_kind,resource_id,outcome) VALUES($1,now()-interval '3 days','runtime_activity','fixture','agent.message.received',$2,'agent',$3,'success')",
      [event, namespace, agent],
    );
    const addDescriptor = async (ordinal, ref, resource = agent) =>
      db.app.query(
        "INSERT INTO occ.audit_content_descriptors(event_id,ordinal,namespace_id,agent_id,kind,original_status,policy_version,ref,expires_at) VALUES($1,$2,$3,$4,'message_input','captured',$6,$5,now()+interval '1 hour')",
        [event, ordinal, namespace, resource, ref, policyVersion],
      );
    const addPayload = async (ref, length = 32) =>
      db.app.query(
        "INSERT INTO occ.audit_content_payloads(ref,installation_id,key_id,media_type,sealed) VALUES($1,$2,'key-1','text/plain',$3)",
        [ref, installation, Buffer.alloc(length)],
      );
    const first = randomUUID();
    await addDescriptor(0, first);
    await assert.rejects(addPayload(first), { message: /capture disabled/u });
    await assert.rejects(
      db.app.query(
        "INSERT INTO occ.installation_audit_capture_policy(installation_id,version,enabled,allow_namespace_override,allow_audit_deletion,content_retention_days,max_item_bytes,capacity_bytes,updated_by) VALUES($1,$2,true,true,false,2147483647,32,64,'fixture')",
        [installation, randomUUID()],
      ),
      { code: "23514" },
    );
    await db.app.query(
      "INSERT INTO occ.installation_audit_capture_policy(installation_id,version,enabled,allow_namespace_override,allow_audit_deletion,content_retention_days,max_item_bytes,capacity_bytes,updated_by) VALUES($1,$2,true,true,false,1,32,64,'fixture')",
      [installation, policyVersion],
    );
    await addPayload(first);
    await db.app.query(
      "INSERT INTO occ.audit_content_payloads(ref,installation_id,key_id,media_type,sealed) VALUES($1,$2,'key-1','text/plain',$3) ON CONFLICT DO NOTHING",
      [first, installation, Buffer.alloc(32)],
    );
    assert.equal(
      Number(
        (
          await db.app.query(
            "SELECT used_bytes FROM occ.audit_content_usage WHERE installation_id=$1",
            [installation],
          )
        ).rows[0].used_bytes,
      ),
      32,
    );
    const second = randomUUID();
    await addDescriptor(1, second);
    await assert.rejects(addPayload(second, 33), { message: /capacity exceeded/u });
    const wrong = randomUUID();
    await addDescriptor(2, wrong, `agt_${randomUUID()}`);
    await assert.rejects(addPayload(wrong), { message: /scope mismatch/u });
    await db.migrator.query("BEGIN");
    let blocked;
    try {
      await db.migrator.query(
        "INSERT INTO occ.namespace_audit_capture_policy(namespace_id,installation_id,version,enabled,updated_by) VALUES($1,$2,$3,false,'fixture')",
        [namespace, installation, randomUUID()],
      );
      blocked = assert.rejects(addPayload(second), { message: /policy or scope mismatch/u });
      let waiting = false;
      for (let i = 0; i < 100 && !waiting; i++) {
        waiting = (
          await db.migrator.query(
            "SELECT EXISTS(SELECT 1 FROM pg_locks WHERE locktype='advisory' AND NOT granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database())) AS waiting",
          )
        ).rows[0].waiting;
        if (!waiting) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      }
      assert.equal(waiting, true, "the first override must serialize against the payload insert");
      await db.migrator.query("COMMIT");
      await blocked;
    } catch (error) {
      await db.migrator.query("ROLLBACK");
      throw error;
    }
    await db.app.query(
      "UPDATE occ.namespace_audit_capture_policy SET enabled=true,version=$2 WHERE namespace_id=$1",
      [namespace, randomUUID()],
    );
    await assert.rejects(addPayload(second), { message: /policy or scope mismatch/u });
    await assert.rejects(
      db.app.query(
        "UPDATE occ.installation_audit_capture_policy SET allow_namespace_override=false WHERE installation_id=$1",
        [installation],
      ),
      { message: /new version/u },
    );
    await db.app.query(
      "UPDATE occ.installation_audit_capture_policy SET enabled=false,content_retention_days=NULL,max_item_bytes=NULL,capacity_bytes=NULL,version=$2 WHERE installation_id=$1",
      [installation, randomUUID()],
    );
    await db.app.query(
      "UPDATE occ.installation_audit_capture_policy SET enabled=true,content_retention_days=1,max_item_bytes=32,capacity_bytes=64,version=$2 WHERE installation_id=$1",
      [installation, randomUUID()],
    );
    await assert.rejects(addPayload(second), { message: /policy or scope mismatch/u });
    const ordinary = `aud_${randomUUID()}`;
    const metadataUsed = Number(
      (await db.app.query("SELECT occ.audit_metadata_used_bytes() AS bytes")).rows[0].bytes,
    );
    await db.app.query("SELECT set_config('occ.control_plane_audit_max_bytes',$1,false)", [
      String(metadataUsed),
    ]);
    await assert.rejects(
      db.app.query(
        "INSERT INTO occ.audit_events(id,occurred_at,kind,actor_id,action,resource_kind,resource_id,outcome) VALUES($1,now(),'mutation','fixture','ordinary.write','installation',$2,'success')",
        [ordinary, installation],
      ),
      { code: "53400" },
    );
    await db.app.query("RESET occ.control_plane_audit_max_bytes");
    await db.app.query(
      "INSERT INTO occ.audit_events(id,occurred_at,kind,actor_id,action,resource_kind,resource_id,outcome) VALUES($1,now()-interval '2 days','mutation','fixture','ordinary.write','installation',$2,'success')",
      [ordinary, installation],
    );
    for (let i = 0; i < 2; i++) {
      await db.app.query(
        "INSERT INTO occ.audit_events(id,occurred_at,kind,actor_id,action,resource_kind,resource_id,outcome) VALUES($1,now()-interval '2 days','mutation','fixture','ordinary.write','installation',$2,'success')",
        [`aud_${randomUUID()}`, installation],
      );
    }
    assert.equal(
      (await db.app.query("SELECT occ.expire_audit_metadata(1) AS count")).rows[0].count,
      0,
      "without a policy metadata is retained",
    );
    await db.app.query(
      "INSERT INTO occ.audit_metadata_retention_policy(installation_id,version,retention_days,updated_by) VALUES($1,$2,1,'fixture')",
      [installation, randomUUID()],
    );
    assert.equal(
      (await db.app.query("SELECT occ.expire_audit_metadata(3) AS count")).rows[0].count,
      3,
      "the exact batch count excludes the older event with unexpired content",
    );
    assert.equal(
      (
        await db.app.query("SELECT count(*)::integer AS count FROM occ.audit_events WHERE id=$1", [
          event,
        ])
      ).rows[0].count,
      1,
    );
    await assert.rejects(
      db.app.query("DELETE FROM occ.audit_content_payloads WHERE ref=$1", [first]),
      { code: "42501" },
    );
    await db.migrator.query(
      "UPDATE occ.audit_content_descriptors SET expires_at=now()-interval '1 second' WHERE ref=$1",
      [first],
    );
    assert.equal(
      (await db.app.query("SELECT occ.expire_audit_content(1) AS count")).rows[0].count,
      1,
    );
    assert.equal(
      (await db.app.query("SELECT count(*)::integer AS count FROM occ.audit_content_payloads"))
        .rows[0].count,
      0,
    );
    assert.equal(
      Number(
        (
          await db.app.query(
            "SELECT used_bytes FROM occ.audit_content_usage WHERE installation_id=$1",
            [installation],
          )
        ).rows[0].used_bytes,
      ),
      0,
    );
    assert.equal(
      (
        await db.app.query(
          "SELECT removal_reason FROM occ.audit_content_descriptors WHERE ref=$1",
          [first],
        )
      ).rows[0].removal_reason,
      "expired",
    );
    await db.migrator.query(
      "UPDATE occ.audit_content_descriptors SET expires_at=now()-interval '1 second' WHERE event_id=$1 AND removed_at IS NULL",
      [event],
    );
    await db.app.query("SELECT occ.expire_audit_content(100)");
    assert.equal(
      (await db.app.query("SELECT occ.expire_audit_metadata(1) AS count")).rows[0].count,
      1,
    );
    assert.equal(
      (await db.app.query("SELECT count(*)::integer AS count FROM occ.agents WHERE id=$1", [agent]))
        .rows[0].count,
      1,
      "audit retention cannot remove business State",
    );
  },
);

test(
  "Audit retention upgrade keeps conflicting review reasons hidden through expiry and replay",
  requiresHistoryPostgres,
  async (context) => {
    const { checkHistoricalClassifierReads } =
      await import("./postgres-agent-audit-content-case.ts");
    const fixture = await migrationHistoryFixture();
    const db = await historyDatabase(context, fixture, "audit_reviews", { prefix: 141 });
    const namespaceId = await seedCanonicalData(db, {
      computeAdmission: true,
      executionAdmission: true,
      harnessSettings: true,
    });
    const receipts = await historyReceipts(db.migrator);
    await withPool(db.applicationUrl, async (pool) => {
      await checkHistoricalClassifierReads(context, pool, namespaceId, async () => {
        assert.deepEqual(await runHistoryMigration(db, "production"), {
          ok: true,
          history: "preAuditMetadataRetention",
        });
        await assertCompletedHistory(db, receipts);
      });
    });
  },
);

test(
  "Audit retention preserves populated history and restores ordinary writes after compaction",
  requiresHistoryPostgres,
  async (context) => {
    const fixture = await migrationHistoryFixture();
    // The published history through 0143 has 141 receipts, before the retention guard.
    const db = await historyDatabase(context, fixture, "audit_recovery", { prefix: 141 });
    await seedCanonicalData(db, {
      computeAdmission: true,
      executionAdmission: true,
      harnessSettings: true,
    });
    const installation = (await db.app.query("SELECT id FROM occ.installation")).rows[0].id;
    const policy = await db.app.query(
      `INSERT INTO occ.audit_metadata_retention_policy(installation_id,version,retention_days,updated_by)
       VALUES($1,$2,1,'fixture') RETURNING *`,
      [installation, randomUUID()],
    );
    const append = (id, daysOld = 0) =>
      db.app.query(
        `INSERT INTO occ.audit_events(id,occurred_at,kind,actor_id,action,resource_kind,resource_id,outcome,details)
         SELECT $1, now() - make_interval(days => $3), 'mutation', 'fixture',
           'ordinary.write', 'installation', $2, 'success',
           jsonb_build_object('synthetic', (SELECT string_agg(md5(random()::text),'') FROM generate_series(1,120)))`,
        [id, installation, daysOld],
      );
    const expire = async (expectedRows) => {
      const { rows } = await db.app.query(
        "SELECT occ.expire_audit_metadata(100) AS count, pg_current_xact_id()::text AS xid",
      );
      assert.equal(rows[0].count, expectedRows);
      return rows[0].xid;
    };
    const vacuum = () =>
      db.migrator.query("VACUUM occ.audit_events, occ.audit_content_descriptors");
    const measureBytes = async () =>
      Number((await db.app.query("SELECT occ.audit_metadata_used_bytes() AS bytes")).rows[0].bytes);

    // Populate with ample capacity, placing the retained row last so plain VACUUM
    // cannot truncate trailing heap pages. Leave one byte below the old hard cap,
    // inside the new receipt reserve, without depending on the next page allocation.
    // Expire nearly a full batch so compaction frees enough pages for both
    // refill cycles to stay below the ordinary write threshold, including index growth.
    const expiredRows = 96;
    for (let row = 0; row < expiredRows; row++) {
      await append(`aud_${randomUUID()}`, 2);
    }
    const recent = `aud_${randomUUID()}`;
    await append(recent);
    await vacuum();
    const cap = (await measureBytes()) + 1;
    await db.app.query("SELECT set_config('occ.control_plane_audit_max_bytes',$1,false)", [
      String(cap),
    ]);
    const assertOrdinaryCapacity = async () => {
      const { rows } = await db.app.query(
        "SELECT occ.control_plane_audit_capacity_available() AS available",
      );
      assert.equal(rows[0].available, true);
    };
    await assertOrdinaryCapacity();

    const before = await canonicalData(db);
    // A hand-set duration permitted by the old schema must never be silently shortened.
    const setDays =
      "UPDATE occ.audit_metadata_retention_policy SET retention_days=$1 WHERE installation_id=$2";
    await db.app.query(setDays, [36501, installation]);
    const history = await historySnapshot(db);
    assert.deepEqual(
      await runHistoryMigration(db, "production", undefined, undefined, (error) => {
        assert.ok(error instanceof Error);
        const failure = error.cause ?? error;
        assert.ok(failure instanceof Error && "code" in failure && "constraint" in failure);
        assert.equal(failure.code, "23514");
        assert.equal(failure.constraint, "audit_metadata_retention_policy_retention_days_check");
      }),
      { ok: false, code: "MIGRATION_FAILED" },
    );
    assert.deepEqual(await historySnapshot(db), history);
    assert.deepEqual(
      (await db.app.query("SELECT * FROM occ.audit_metadata_retention_policy")).rows,
      [{ ...policy.rows[0], retention_days: 36501 }],
    );

    await db.app.query(setDays, [1, installation]);
    assert.deepEqual(await runHistoryMigration(db, "production"), {
      ok: true,
      history: "preAuditMetadataRetention",
    });
    await assertCompletedHistory(db, history.receipts);
    assert.deepEqual(await canonicalData(db), upgradedCanonicalData(before));
    assert.deepEqual(
      (await db.app.query("SELECT * FROM occ.audit_metadata_retention_policy")).rows,
      policy.rows,
    );

    // Expiry and ordinary vacuum leave allocated pages charged to the writer.
    const refill = `aud_${randomUUID()}`;
    const capacityError = { code: "53400", constraint: "control_plane_audit_capacity" };
    await assert.rejects(append(refill), capacityError);
    const expiryXid = await expire(expiredRows);
    await vacuum();
    await assert.rejects(append(refill), capacityError);

    // VACUUM FULL copies expired rows that an older snapshot can still see.
    // A read-only session can pin that snapshot without an assigned transaction ID.
    await waitUntil("older snapshots to drain before compacting audit history", async () => {
      const { rows } = await db.app.query(
        `SELECT pg_snapshot_xmin(pg_current_snapshot()) > $1::xid8
           AND NOT EXISTS (
             SELECT 1 FROM pg_stat_activity
             WHERE datname = current_database() AND pid <> pg_backend_pid()
               AND age(backend_xmin) >= age($1::xid8::xid)
           ) AS removable`,
        [expiryXid],
      );
      return rows[0].removable;
    });
    await db.migrator.query("VACUUM FULL occ.audit_events, occ.audit_content_descriptors");
    assert.ok((await measureBytes()) < cap);
    await assertOrdinaryCapacity();
    await append(refill);

    // Under the threshold, PostgreSQL can reuse space across further cleanup cycles.
    for (let cycle = 0; cycle < 2; cycle++) {
      for (let row = 0; row < 3; row++) {
        await append(`aud_${randomUUID()}`, 2);
      }
      await expire(3);
      await vacuum();
      assert.ok((await measureBytes()) < cap);
      await assertOrdinaryCapacity();
    }
    assert.equal(
      (await db.app.query("SELECT 1 FROM occ.audit_events WHERE id IN ($1,$2)", [recent, refill]))
        .rowCount,
      2,
    );
  },
);

test(
  "Protected audit writer commits metadata and sealed content, preserving metadata when content capacity is full",
  requiresHistoryPostgres,
  async (context) => {
    const { PostgresPlatformState } =
      await import("../../packages/occ/src/state/postgres-state.ts");
    const { auditContentCipher } = await import("../../packages/audit/src/index.ts");
    let state;
    let replayState;
    let staleState;
    let raceState;
    context.after(async () => {
      await raceState?.auditDelivery.close();
      await staleState?.auditDelivery.close();
      await replayState?.auditDelivery.close();
      await state?.close();
    });
    const fixture = await migrationHistoryFixture();
    const db = await historyDatabase(context, fixture, "protected_writer", { prefix: 130 });
    const namespaceId = await seedCanonicalData(db, {
      computeAdmission: true,
      executionAdmission: true,
      harnessSettings: true,
    });
    const installationId = (await db.app.query("SELECT id FROM occ.installation")).rows[0].id;
    const agentId = (
      await db.app.query("SELECT id FROM occ.agents WHERE namespace_id=$1", [namespaceId])
    ).rows[0].id;
    const version = randomUUID();
    await db.app.query(
      "INSERT INTO occ.installation_audit_capture_policy(installation_id,version,enabled,allow_namespace_override,allow_audit_deletion,content_retention_days,max_item_bytes,capacity_bytes,updated_by) VALUES($1,$2,true,false,false,1,128,160,'fixture')",
      [installationId, version],
    );
    const pool = new pg.Pool({ connectionString: db.applicationUrl });
    state = new PostgresPlatformState(pool, { auditDelivery: { retryDelayMs: 5 } });
    const cipher = auditContentCipher("test-only-secret-for-protected-audit-content-12345");
    const policy = {
      version,
      enabled: true,
      contentRetentionDays: 1,
      maxItemBytes: 128,
      capacityBytes: 160,
    };
    const observe = (text, expiresAt) => {
      const id = `aud_${randomUUID()}`;
      const scope = { installationId, namespaceId, agentId, eventId: id };
      const protectedContent = cipher.protect(scope, "message_input", text, policy);
      assert.ok(protectedContent.payload);
      if (expiresAt) {
        protectedContent.payload.expiresAt = expiresAt;
      }
      const event = {
        id,
        installationId,
        namespaceId,
        occurredAt: new Date().toISOString(),
        kind: "runtime_activity",
        actorId: "fixture",
        action: "agent.message.received",
        resource: { kind: "agent", id: agentId, namespaceId },
        outcome: "success",
        content: [protectedContent.descriptor],
      };
      state.observeProtectedAudit(event, [protectedContent.payload]);
      return { id, scope, protectedContent, event };
    };
    const first = observe("protected prompt", new Date(Date.now() + 1200).toISOString());
    const second = observe("x".repeat(128));
    await state.auditDelivery.close(2000);
    const records = (
      await db.app.query(
        "SELECT event.id,descriptor.original_status,descriptor.ref,payload.sealed,payload.key_id,payload.media_type,descriptor.expires_at FROM occ.audit_events event JOIN occ.audit_content_descriptors descriptor ON descriptor.event_id=event.id LEFT JOIN occ.audit_content_payloads payload ON payload.ref=descriptor.ref WHERE event.id=ANY($1)",
        [[first.id, second.id]],
      )
    ).rows;
    assert.equal(records.length, 2);
    const captured = records.find((row) => row.id === first.id);
    const unavailable = records.find((row) => row.id === second.id);
    assert.equal(captured.original_status, "captured");
    assert.equal(
      cipher.open(first.scope, {
        descriptor: first.protectedContent.descriptor,
        keyId: captured.key_id,
        mediaType: captured.media_type,
        sealed: captured.sealed.toString("base64"),
        expiresAt: captured.expires_at.toISOString(),
      }),
      "protected prompt",
    );
    assert.equal(unavailable.original_status, "unavailable");
    assert.equal(unavailable.ref, null);
    assert.equal(unavailable.sealed, null);
    assert.equal(state.auditDelivery.health().lostContentItems, 1);
    assert.equal(state.auditDelivery.health().lostEvents, 0);
    const gap = (
      await db.app.query(
        "SELECT details FROM occ.audit_events WHERE action='audit.collection_gap.observed' ORDER BY occurred_at DESC LIMIT 1",
      )
    ).rows[0];
    assert.equal(gap.details.lostContentItemCount, 1);
    const delay = Date.parse(first.protectedContent.payload.expiresAt) - Date.now() + 10;
    if (delay > 0) {
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
    const { appendProtectedAuditContent } =
      await import("../../packages/occ/src/state/postgres-audit-content.ts");
    await db.app.query("BEGIN");
    let overlapped = false;
    try {
      const client = {
        query: async (statement, parameters) => {
          const result = await db.app.query(statement, parameters);
          if (
            typeof statement === "string" &&
            statement.includes("SELECT original_status, ref, removed_at")
          ) {
            assert.equal(overlapped, false);
            overlapped = true;
            assert.equal(
              (await db.migrator.query("SELECT occ.expire_audit_content(100) AS n")).rows[0].n,
              1,
            );
          }
          return result;
        },
      };
      assert.equal(
        await appendProtectedAuditContent(client, first.event, [first.protectedContent.payload]),
        0,
      );
      await db.app.query("COMMIT");
    } catch (error) {
      await db.app.query("ROLLBACK");
      throw error;
    }
    assert.equal(
      overlapped,
      true,
      "expiry committed between the replay check and payload insertion",
    );
    replayState = new PostgresPlatformState(pool, { auditDelivery: { retryDelayMs: 5 } });
    replayState.observeProtectedAudit(first.event, [first.protectedContent.payload]);
    await replayState.auditDelivery.close(2000);
    assert.equal(replayState.auditDelivery.health().lostContentItems, 0);
    assert.equal(replayState.auditDelivery.health().lostEvents, 0);
    assert.equal(
      (
        await db.app.query(
          "SELECT count(*)::int AS n FROM occ.audit_content_payloads WHERE ref=$1",
          [first.protectedContent.descriptor.ref],
        )
      ).rows[0].n,
      0,
    );
    assert.equal(
      Number(
        (
          await db.app.query(
            "SELECT used_bytes FROM occ.audit_content_usage WHERE installation_id=$1",
            [installationId],
          )
        ).rows[0].used_bytes,
      ),
      0,
    );
    assert.equal(
      (
        await db.app.query(
          "SELECT removal_reason FROM occ.audit_content_descriptors WHERE ref=$1",
          [first.protectedContent.descriptor.ref],
        )
      ).rows[0].removal_reason,
      "expired",
    );
    const raceId = `aud_${randomUUID()}`;
    const raceContent = cipher.protect(
      { installationId, namespaceId, agentId, eventId: raceId },
      "message_input",
      "expiry race",
      policy,
    );
    assert.ok(raceContent.payload);
    raceContent.payload.expiresAt = new Date(Date.now() + 500).toISOString();
    const raceEvent = { ...first.event, id: raceId, content: [raceContent.descriptor] };
    raceState = new PostgresPlatformState(pool, { auditDelivery: { retryDelayMs: 5 } });
    raceState.observeProtectedAudit(raceEvent, [raceContent.payload]);
    await raceState.auditDelivery.close(2000);
    const raceDelay = Date.parse(raceContent.payload.expiresAt) - Date.now() + 10;
    if (raceDelay > 0) {
      await new Promise((resolve) => setTimeout(resolve, raceDelay));
    }
    await db.app.query("BEGIN");
    let comparedAfterExpiry = false;
    try {
      const client = {
        query: async (statement, parameters) => {
          const result = await db.app.query(statement, parameters);
          if (
            typeof statement === "string" &&
            statement.includes("INSERT INTO occ.audit_content_payloads")
          ) {
            comparedAfterExpiry = true;
            await db.migrator.query("SET lock_timeout='1s'");
            assert.equal(
              (await db.migrator.query("SELECT occ.expire_audit_content(100) AS n")).rows[0].n,
              1,
            );
          }
          return result;
        },
      };
      assert.equal(await appendProtectedAuditContent(client, raceEvent, [raceContent.payload]), 0);
      await db.app.query("COMMIT");
    } catch (error) {
      await db.app.query("ROLLBACK");
      throw error;
    }
    assert.equal(
      comparedAfterExpiry,
      true,
      "expiry committed after the payload conflict/no-op and before comparison",
    );
    assert.equal(
      Number(
        (
          await db.app.query(
            "SELECT used_bytes FROM occ.audit_content_usage WHERE installation_id=$1",
            [installationId],
          )
        ).rows[0].used_bytes,
      ),
      0,
    );
    await db.app.query(
      "UPDATE occ.installation_audit_capture_policy SET version=$2 WHERE installation_id=$1",
      [installationId, randomUUID()],
    );
    const staleId = `aud_${randomUUID()}`;
    const staleContent = cipher.protect(
      { installationId, namespaceId, agentId, eventId: staleId },
      "message_input",
      "must not be saved",
      policy,
    );
    assert.ok(staleContent.payload);
    staleState = new PostgresPlatformState(pool, { auditDelivery: { retryDelayMs: 5 } });
    staleState.observeProtectedAudit(
      { ...first.event, id: staleId, content: [staleContent.descriptor] },
      [staleContent.payload],
    );
    await staleState.auditDelivery.close(2000);
    const stale = (
      await db.app.query(
        "SELECT e.id,d.original_status,d.ref FROM occ.audit_events e JOIN occ.audit_content_descriptors d ON d.event_id=e.id WHERE e.id=$1",
        [staleId],
      )
    ).rows[0];
    assert.equal(stale.original_status, "unavailable");
    assert.equal(stale.ref, null);
    assert.equal(staleState.auditDelivery.health().lostContentItems, 1);
    assert.equal(staleState.auditDelivery.health().lostEvents, 0);
  },
);

test(
  "Policy capacity upgrade preserves a populated 32-addition row and admits 16,384",
  requiresHistoryPostgres,
  async (t) => {
    const fixture = await migrationHistoryFixture();
    const db = await historyDatabase(t, fixture, "policycapacity", { prefix: 123 });
    const namespaceId = await seedCanonicalData(db, {
      preset: true,
      computeAdmission: true,
      executionAdmission: true,
      harnessSettings: true,
    });
    const additions = Array.from({ length: 16_385 }, (_, index) => ({
      id: `capacity-${index}`,
      binary: "/usr/bin/curl",
      host: "example.org",
      ports: [{ from: 443, to: 443 }],
    }));
    const read = async () =>
      (
        await db.app.query("SELECT * FROM occ.sandbox_policies WHERE namespace_id=$1 ORDER BY id", [
          namespaceId,
        ])
      ).rows;
    const write = (count) =>
      db.app.query(
        "UPDATE occ.sandbox_policies SET version=version+1, document=jsonb_set(jsonb_set(document,'{version}',to_jsonb(version+1)),'{additions}',$2::jsonb) WHERE namespace_id=$1",
        [namespaceId, JSON.stringify(additions.slice(0, count))],
      );
    assert.ok((await read()).length > 0);
    await write(32);
    const retained = await read();
    await assert.rejects(write(33), {
      code: "23514",
      constraint: "sandbox_policies_document_valid",
    });
    assert.deepEqual(await read(), retained);
    // Exercise the supported production migrator on populated released history, not selected SQL.
    assert.deepEqual(await runHistoryMigration(db), {
      ok: true,
      history: "preSandboxPolicyCapacity",
    });
    assert.deepEqual(await read(), retained, "upgrade must preserve every policy column");
    await write(33);
    await write(16_384);
    const maximum = await read();
    assert.ok(maximum.every((row) => row.document.additions.length === 16_384));
    await assert.rejects(write(16_385), {
      code: "23514",
      constraint: "sandbox_policies_document_valid",
    });
    assert.deepEqual(await read(), maximum);
    assert.deepEqual(await runHistoryMigration(db, "production", "--check"), {
      ok: true,
      history: "completed",
    });
  },
);
