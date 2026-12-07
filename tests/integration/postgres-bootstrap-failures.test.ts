import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { Check } from "typebox/value";

import type { PostgresDevelopmentConfig } from "../../apps/controller/src/composition/development-postgres.ts";
import {
  loadInstallationConfiguration,
  type InstallationRuntimeDrivers,
} from "../../apps/controller/src/composition/installation-config.ts";
import type { createFastifyApp } from "../../apps/controller/src/index.ts";
import {
  ConfigurationValues,
  JsonValue,
  SecretReference,
} from "../../packages/contracts/src/api/common.ts";
import { asRecord } from "../../packages/utils/src/index.ts";
import { composePostgresDevelopment } from "../helpers/password-hasher.ts";
import { NativeIAMDriver } from "../../packages/iam/src/index.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import { createInstallationDriverConfiguration } from "../helpers/installation-driver-configuration.ts";
import { createControllerWorker } from "../../apps/controller/src/worker.ts";
import { workerEnvironmentSettings } from "../../apps/controller/src/worker/timer-settings.ts";
import { createTestSecretDriver } from "../helpers/secret-driver.ts";
import { injectJson } from "../helpers/inject-json.ts";
import { jsonLines as parseJsonLines } from "../helpers/json-lines.ts";
import { withPool } from "../helpers/postgres-database.mjs";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";
import { waitFor } from "../helpers/wait-for.ts";
import {
  admittedLoggingLevel,
  type ComputeDriver,
  type OpenClawConfigurationDocument,
} from "../../packages/contracts/src/index.ts";
import { createReadyComputeDriver } from "../helpers/development.ts";
import { createTestConfigurationDriver } from "../helpers/configuration-driver.ts";
import { createTestKubernetesComputeDriver } from "../helpers/kubernetes-compute.ts";
import {
  bootstrapInstallationInProcess,
  developmentBootstrapEnvironment,
  productionBootstrapEnvironment,
  runBootstrapInstallation,
} from "../helpers/bootstrap-installation.mjs";

type ControllerApp = Awaited<ReturnType<typeof createFastifyApp>>;
type ChildEnvironment = NodeJS.ProcessEnv;
interface BootstrapEnvironment extends ChildEnvironment {
  NODE_ENV: string;
  OCC_DATABASE_URL: string;
  OCC_AUTH_BASE_URL: string;
  OCC_AGENT_NATIVE_ADMIN_DOMAIN: string;
  OCC_AUTH_SECRET: string;
  OCC_BOOTSTRAP_SERVICE_KEY_INPUT_FILE: string;
  OCC_BOOTSTRAP_ADMIN_PASSWORD_INPUT_FILE: string;
}

interface BootstrapEnvironmentOptions {
  directory: string;
  email: string;
  name: string;
}

interface BootstrapResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

type BootstrapCounts = {
  installations: number;
  bootstrap_audits: number;
  principals: number;
  service_principals: number;
  bindings: number;
  service_keys: number;
  users: number;
  namespaces: number;
  namespace_work: number;
};

function jsonRecord(value: unknown): Record<string, unknown> {
  const record = asRecord(value);
  assert.ok(record, "expected a JSON object");
  return record;
}

function stringField(record: Record<string, unknown>, field: string): string {
  const value = record[field];
  assert.ok(typeof value === "string", `expected string field ${field}`);
  return value;
}

function jsonLines(output: string): Record<string, unknown>[] {
  const lines: unknown[] = parseJsonLines(output);
  return lines.map(jsonRecord);
}

function jsonEvent(output: string, event: string): Record<string, unknown> {
  const line = jsonLines(output).find((record) => record.event === event);
  assert.ok(line, output);
  return line;
}

async function assertStoredAttempt(attempt: Record<string, unknown>) {
  await withPool(failureDatabaseUrl, async (pool: Pool) => {
    const stored = await pool.query(
      "SELECT reference_id, metadata, expires_at FROM occ.apikey WHERE id = $1",
      [stringField(attempt, "serviceKeyId")],
    );
    assert.equal(stored.rowCount, 1);
    assert.equal(stored.rows[0].reference_id, attempt.servicePrincipalId);
    const metadata = jsonRecord(JSON.parse(stored.rows[0].metadata));
    assert.equal(metadata.installationId, attempt.installationId);
    assert.equal(new Date(stored.rows[0].expires_at).toISOString(), attempt.serviceKeyExpiresAt);
  });
}

function isConfigurationDocument(value: unknown): value is OpenClawConfigurationDocument {
  return Check({ SafeJsonValue: JsonValue }, ConfigurationValues, value);
}

const failureDatabaseUrl = process.env.OCC_BOOTSTRAP_FAILURE_DATABASE_URL;
const commitAcknowledgementFaultFixture = fileURLToPath(
  new URL("../fixtures/postgres-commit-ack-fault.ts", import.meta.url),
);
const requiresFailurePostgres = {
  skip: failureDatabaseUrl
    ? false
    : "Set OCC_BOOTSTRAP_FAILURE_DATABASE_URL to a migrated disposable PostgreSQL failure database.",
};
const loopbackHosts = new Set(["127.0.0.1", "localhost", "::1"]);

const RESET_TABLES = [
  "occ.session",
  "occ.account",
  "occ.apikey",
  "occ.verification",
  'occ."user"',
  "occ.controller_work",
  "occ.audit_events",
  "occ.agent_revisions",
  "occ.agents",
  "occ.configurations",
  "occ.secrets",
  "occ.service_account_driver_bindings",
  "occ.service_accounts",
  "occ.namespaces",
  "occ.iam_access_bindings",
  "occ.iam_group_memberships",
  "occ.iam_groups",
  "occ.iam_restrictions",
  "occ.iam_roles",
  "occ.iam_identities",
  "occ.installation",
].join(", ");

function migratorDatabaseUrl() {
  const application = validatedFailureDatabaseUrl();
  const explicit = process.env.OCC_BOOTSTRAP_FAILURE_MIGRATION_DATABASE_URL;
  if (explicit !== undefined && explicit.trim().length > 0) {
    const migration = new URL(explicit);
    if (
      migration.hostname !== application.hostname ||
      migration.port !== application.port ||
      migration.pathname !== application.pathname
    ) {
      throw new Error(
        "OCC_BOOTSTRAP_FAILURE_MIGRATION_DATABASE_URL must target the same host, port, and database as OCC_BOOTSTRAP_FAILURE_DATABASE_URL.",
      );
    }
    return explicit;
  }
  const parsed = new URL(application);
  if (parsed.username !== "occ_app") {
    throw new Error(
      "OCC_BOOTSTRAP_FAILURE_MIGRATION_DATABASE_URL must be set when the failure database URL does not use the local occ_app role.",
    );
  }
  parsed.username = "occ_migrator";
  parsed.password = "occ-migrator-local";
  return parsed.toString();
}

function validatedFailureDatabaseUrl() {
  assert.ok(failureDatabaseUrl, "the bootstrap failure database must be configured");
  const parsed = new URL(failureDatabaseUrl);
  if (parsed.protocol !== "postgresql:" && parsed.protocol !== "postgres:") {
    throw new Error("OCC_BOOTSTRAP_FAILURE_DATABASE_URL must be a PostgreSQL URL.");
  }
  if (!loopbackHosts.has(parsed.hostname)) {
    throw new Error("OCC_BOOTSTRAP_FAILURE_DATABASE_URL must target loopback PostgreSQL.");
  }
  const database = parsed.pathname.replace(/^\//, "");
  if (!database.startsWith("openclaw_failures_")) {
    throw new Error(
      "OCC_BOOTSTRAP_FAILURE_DATABASE_URL must target a dedicated openclaw_failures_* database.",
    );
  }
  return parsed;
}

async function resetFailureDatabase() {
  validatedFailureDatabaseUrl();
  await withPool(migratorDatabaseUrl(), async (pool: Pool) => {
    await pool.query(
      "ALTER TABLE occ.audit_events DROP CONSTRAINT IF EXISTS reject_bootstrap_receipt",
    );
    await pool.query("DROP TRIGGER IF EXISTS bootstrap_known_failure ON occ.installation");
    await pool.query("DROP FUNCTION IF EXISTS occ.bootstrap_known_failure()");
    await pool.query("DROP TRIGGER IF EXISTS bootstrap_failure_delay ON occ.installation");
    await pool.query("DROP FUNCTION IF EXISTS occ.bootstrap_failure_delay()");
    await pool.query(`TRUNCATE ${RESET_TABLES} RESTART IDENTITY CASCADE`);
  });
}

async function installKnownInstallationFailure() {
  validatedFailureDatabaseUrl();
  await withPool(migratorDatabaseUrl(), async (pool: Pool) => {
    await pool.query(`
      CREATE OR REPLACE FUNCTION occ.bootstrap_known_failure() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'forced bootstrap insert failure';
      END;
      $$
    `);
    await pool.query(`
      CREATE TRIGGER bootstrap_known_failure
      BEFORE INSERT ON occ.installation
      FOR EACH ROW EXECUTE FUNCTION occ.bootstrap_known_failure()
    `);
  });
}

async function installInstallationDelay() {
  validatedFailureDatabaseUrl();
  await withPool(migratorDatabaseUrl(), async (pool: Pool) => {
    await pool.query(`
      CREATE OR REPLACE FUNCTION occ.bootstrap_failure_delay() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM pg_sleep(0.35);
        RETURN NEW;
      END;
      $$
    `);
    await pool.query("DROP TRIGGER IF EXISTS bootstrap_failure_delay ON occ.installation");
    await pool.query(`
      CREATE TRIGGER bootstrap_failure_delay
      BEFORE INSERT ON occ.installation
      FOR EACH ROW EXECUTE FUNCTION occ.bootstrap_failure_delay()
    `);
  });
}

async function rowCounts(): Promise<BootstrapCounts> {
  return withPool(failureDatabaseUrl, async (pool: Pool) => {
    const result = await pool.query<BootstrapCounts>(`
      SELECT
        (SELECT count(*)::integer FROM occ.installation) AS installations,
        (SELECT count(*)::integer FROM occ.audit_events WHERE kind = 'bootstrap') AS bootstrap_audits,
        (SELECT count(*)::integer FROM occ.iam_identities WHERE kind = 'principal') AS principals,
        (SELECT count(*)::integer FROM occ.iam_identities WHERE kind = 'service_principal') AS service_principals,
        (SELECT count(*)::integer FROM occ.iam_access_bindings) AS bindings,
        (SELECT count(*)::integer FROM occ.apikey) AS service_keys,
        (SELECT count(*)::integer FROM occ."user") AS users,
        (SELECT count(*)::integer FROM occ.namespaces) AS namespaces,
        (SELECT count(*)::integer FROM occ.controller_work) AS namespace_work
    `);
    const [counts] = result.rows;
    assert.ok(counts, "expected one bootstrap count row");
    return counts;
  });
}

async function privateOutputDirectory(prefix: string) {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  await chmod(directory, 0o700);
  return directory;
}

async function prepareBootstrapFailureFixture(context: TestContext, label: string) {
  await resetFailureDatabase();
  const directory = await privateOutputDirectory(`openclaw-bootstrap-${label}-`);
  context.after(async () => {
    const errors: unknown[] = [];
    try {
      await resetFailureDatabase();
    } catch (error) {
      errors.push(error);
    }
    try {
      await rm(directory, { recursive: true, force: true });
    } catch (error) {
      errors.push(error);
    }
    if (errors.length === 1) {
      throw errors[0];
    }
    if (errors.length > 1) {
      throw new AggregateError(errors, "Failed to clean up bootstrap test resources");
    }
  });
  return directory;
}

function productionEnvironment({
  directory,
  email,
  name,
}: BootstrapEnvironmentOptions): BootstrapEnvironment {
  assert.ok(failureDatabaseUrl);
  return productionBootstrapEnvironment({
    databaseUrl: failureDatabaseUrl,
    directory,
    email,
    authSecret: "bootstrap-failure-auth-secret-at-least-32-bytes",
    installationName: name,
  });
}

function developmentEnvironment({
  directory,
  email,
  name,
}: BootstrapEnvironmentOptions): BootstrapEnvironment {
  assert.ok(failureDatabaseUrl);
  return developmentBootstrapEnvironment({
    databaseUrl: failureDatabaseUrl,
    directory,
    email,
    password: "postgres-local-development-password",
    authSecret: "openclaw-postgres-local-auth-secret-minimum-32-bytes",
    installationName: name,
  });
}

// Most cases run the Job's code in this process (bootstrapInstallationInProcess, the function
// scripts/bootstrap-installation.mjs runs), which saves a Node start per run. These run the
// real script, for its exit status and its output streams: the lost COMMIT acknowledgement
// (its fault loads with --import), the known failure, the fresh
// full path and the fast path.
async function runBootstrap(environment: ChildEnvironment): Promise<BootstrapResult> {
  return bootstrapInstallationInProcess(environment);
}

async function runBootstrapScript(
  environment: ChildEnvironment,
  args: string[] = [],
): Promise<BootstrapResult> {
  const result = await runBootstrapInstallation(environment, { args });
  const stdout: unknown = result.stdout;
  const stderr: unknown = result.stderr;
  assert.ok(typeof stdout === "string" && typeof stderr === "string");
  return { ok: result.ok, stdout, stderr };
}

async function assertPrivateInputs(environment: BootstrapEnvironment, result: BootstrapResult) {
  for (const path of [
    environment.OCC_BOOTSTRAP_ADMIN_PASSWORD_INPUT_FILE,
    environment.OCC_BOOTSTRAP_SERVICE_KEY_INPUT_FILE,
  ]) {
    const credential = (await readFile(path, "utf8")).trim();
    assert.ok(
      credential && !(result.stdout + result.stderr).includes(credential),
      "credential disclosed",
    );
    assert.ok(!(result.stdout + result.stderr).includes(path), "credential path disclosed");
  }
}

async function bootstrapWithLostCommitAcknowledgement(environment: BootstrapEnvironment) {
  // The child completes the real SQL COMMIT before its preload injects SQLSTATE 08006.
  const result = await runBootstrapScript({
    ...environment,
    NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=${commitAcknowledgementFaultFixture}`]
      .filter(Boolean)
      .join(" "),
    OCC_TEST_POSTGRES_COMMIT_ACK_FAULT: "installation-bootstrap",
  });
  assert.equal(result.ok, false);
  const failure = jsonEvent(result.stderr, "installation.bootstrap-failed");
  assert.equal(failure.code, "COMMIT_OUTCOME_UNKNOWN");
  assert.equal(result.stdout.includes("installation.bootstrapped"), false);
  await assertPrivateInputs(environment, result);
  const attempt = jsonRecord(failure.attempt);
  await assertStoredAttempt(attempt);
  // The logged attempt keeps the IDs the run assigned, each in its OCC format (finding 2246).
  assert.match(stringField(attempt, "installationId"), /^ins_[0-9a-f-]{36}$/);
  assert.match(stringField(attempt, "principalId"), /^prn_[0-9a-f-]{36}$/);
  assert.match(stringField(attempt, "servicePrincipalId"), /^spn_[0-9a-f-]{36}$/);
  const counts = await rowCounts();
  assert.deepEqual(counts, {
    installations: 1,
    bootstrap_audits: 1,
    principals: 1,
    service_principals: 1,
    bindings: 2,
    service_keys: 1,
    users: 1,
    namespaces: 1,
    namespace_work: 1,
  });
  // Match both committed administrator bindings and the initial Namespace to the
  // failed attempt. The receipt identifies the grant even without a success reply.
  const receipt = () =>
    withPool(failureDatabaseUrl, async (pool: Pool) => {
      const { rows } = await pool.query<{
        id: string;
        namespace_id: string;
        details: unknown;
      }>(
        `SELECT e.id, n.id AS namespace_id, e.details
         FROM occ.audit_events e
         JOIN occ.installation i ON e.resource_kind = 'installation' AND e.resource_id = i.id
         JOIN occ.iam_access_bindings human ON human.identity_subject_id = e.actor_id
         JOIN occ.iam_access_bindings service ON service.role_id = human.role_id
         JOIN occ.namespaces n ON n.id = e.details->>'defaultNamespaceId'
        WHERE e.kind = 'bootstrap' AND e.outcome = 'success' AND e.action = 'administer'
          AND i.id = $1 AND e.actor_id = $2 AND service.identity_subject_id = $3`,
        [attempt.installationId, attempt.principalId, attempt.servicePrincipalId],
      );
      assert.equal(rows.length, 1);
      const [row] = rows;
      assert.ok(row);
      assert.match(row.id, /^aud_[0-9a-f-]{36}$/);
      assert.deepEqual(row.details, {
        kind: "bootstrap",
        source: `${environment.NODE_ENV}-installation-job`,
        servicePrincipalId: attempt.servicePrincipalId,
        serviceKeyId: attempt.serviceKeyId,
        defaultNamespaceId: row.namespace_id,
        __occAuditMetadata: { source: "occ" },
      });
      return row.id;
    });
  const id = await receipt();
  const verified = await runBootstrapScript(
    environment,
    environment.NODE_ENV === "production"
      ? ["--verify-existing", stringField(attempt, "installationId")]
      : [],
  );
  assert.equal(verified.ok, true, verified.stderr);
  assert.equal(await receipt(), id);
  assert.deepEqual(await rowCounts(), counts);
}

async function request(
  app: ControllerApp,
  method: string,
  url: string,
  apiKey: string,
  status: number,
  body?: unknown,
) {
  const response: Awaited<ReturnType<ControllerApp["inject"]>> = await injectJson(
    app,
    method,
    url,
    { key: apiKey, body },
  );
  assert.equal(response.statusCode, status, response.body);
  const parsed: unknown = response.json();
  return jsonRecord(jsonRecord(parsed).data);
}

async function markNamespaceReady(namespaceId: string) {
  await withPool(failureDatabaseUrl, async (pool: Pool) => {
    await pool.query("UPDATE occ.namespaces SET status = 'ready' WHERE id = $1", [namespaceId]);
  });
}

function passiveComputeDriver(): ComputeDriver {
  const harnessAuthDriver = createTestKubernetesComputeDriver(
    "compute-bootstrap-failure-passive-auth",
  );

  return createReadyComputeDriver("compute-bootstrap-failure-passive", {
    implementation: "bootstrap-failure-passive",
    validateHarnessAuth: harnessAuthDriver.validateHarnessAuth.bind(harnessAuthDriver),
    async preflight() {},
  });
}

async function passiveDrivers(): Promise<InstallationRuntimeDrivers> {
  const configured = await loadInstallationConfiguration({
    mode: "production",
    environment: {},
    startupConfiguration: {
      configuration: createInstallationDriverConfiguration(),
      logging: { level: "info" },
    },
  });
  assert.ok(configured);
  const { installation } = configured;
  return {
    installation,
    computeDriver: passiveComputeDriver(),
    configurationDriver: createTestConfigurationDriver(),
    secretDriver: createTestSecretDriver({ id: installation.drivers.secret.id }),
    createIAMDriver(state) {
      return new NativeIAMDriver(state, { id: installation.drivers.iam.id });
    },
  };
}

function assertBootstrapRaceOutcome(results: BootstrapResult[]) {
  const successful = results.filter((result) => result.ok === true);
  const failed = results.filter((result) => result.ok === false);
  assert.equal(successful.length, 1, "expected one successful bootstrap");
  assert.equal(failed.length, 1, "expected one failed bootstrap");
  const [winner] = successful;
  const [loser] = failed;
  assert.ok(winner && loser);
  const bootstrapped = jsonLines(winner.stdout).filter(
    (line) => line.event === "installation.bootstrapped",
  );
  assert.equal(bootstrapped.length, 1, "expected one installation.bootstrapped event");
  const failure = jsonLines(loser.stderr).find(
    (line) => line.event === "installation.bootstrap-failed",
  );
  assert.ok(failure, "expected an installation.bootstrap-failed event");
  assert.ok(failure.attempt, "expected a failed bootstrap attempt");
  const [winnerEvent] = bootstrapped;
  assert.ok(winnerEvent);
  return { winnerIndex: results.indexOf(winner), winnerEvent };
}

async function assertRaceAuthenticationState(results: BootstrapResult[], counts: BootstrapCounts) {
  const loser = results.find((result) => !result.ok);
  assert.ok(loser);
  const attempt = jsonRecord(jsonEvent(loser.stderr, "installation.bootstrap-failed").attempt);
  await withPool(failureDatabaseUrl, async (pool: Pool) => {
    // The attempt receipt, not the presence of a precreated file, identifies any partial effects.
    const users = await pool.query('SELECT id FROM occ."user" WHERE id = $1', [
      attempt.authAccountId,
    ]);
    const keys = await pool.query("SELECT id FROM occ.apikey WHERE id = $1", [
      attempt.serviceKeyId,
    ]);
    assert.equal(counts.users, 1 + users.rows.length);
    assert.equal(counts.service_keys, 1 + keys.rows.length);
    if (keys.rowCount === 1) {
      await assertStoredAttempt(attempt);
    }
  });
}

function assertSingleDurableBootstrapSeed(counts: BootstrapCounts) {
  assert.deepEqual(
    {
      installations: counts.installations,
      bootstrap_audits: counts.bootstrap_audits,
      principals: counts.principals,
      service_principals: counts.service_principals,
      bindings: counts.bindings,
      namespaces: counts.namespaces,
      namespace_work: counts.namespace_work,
    },
    {
      installations: 1,
      bootstrap_audits: 1,
      principals: 1,
      service_principals: 1,
      bindings: 2,
      namespaces: 1,
      namespace_work: 1,
    },
  );
}

for (const sharedInputs of [false, true]) {
  test(
    `concurrent production bootstraps ${sharedInputs ? "with shared inputs" : "with separate inputs"} commit at most one seed`,
    requiresFailurePostgres,
    async (context) => {
      await resetFailureDatabase();
      await installInstallationDelay();
      const firstDirectory = await privateOutputDirectory("openclaw-bootstrap-race-a-");
      const directories = [
        firstDirectory,
        sharedInputs ? firstDirectory : await privateOutputDirectory("openclaw-bootstrap-race-b-"),
      ];
      context.after(async () => {
        await resetFailureDatabase();
        await Promise.all(
          [...new Set(directories)].map((directory) =>
            rm(directory, { recursive: true, force: true }),
          ),
        );
      });

      const environments = directories.map((directory, index) =>
        productionEnvironment({
          directory,
          email: `bootstrap-race-${index}-${randomUUID()}@example.test`,
          name: `Bootstrap race ${index}`,
        }),
      );

      const results = await Promise.all(environments.map((env) => runBootstrap(env)));
      const { winnerEvent: winner } = assertBootstrapRaceOutcome(results);
      const counts = await rowCounts();
      assertSingleDurableBootstrapSeed(counts);
      await assertRaceAuthenticationState(results, counts);
      await assertStoredAttempt(winner);
      await withPool(failureDatabaseUrl, async (pool: Pool) => {
        const incumbent = await pool.query("SELECT id FROM occ.installation");
        assert.equal(incumbent.rows[0].id, winner.installationId);
        const binding = await pool.query(
          "SELECT identity_subject_id FROM occ.iam_access_bindings WHERE identity_subject_id = $1",
          [winner.servicePrincipalId],
        );
        assert.equal(binding.rowCount, 1);
      });
    },
  );
}

test(
  "concurrent development bootstraps reject the loser and reload the committed winner",
  requiresFailurePostgres,
  async (context) => {
    await resetFailureDatabase();
    await installInstallationDelay();
    const directories = [
      await privateOutputDirectory("openclaw-development-race-a-"),
      await privateOutputDirectory("openclaw-development-race-b-"),
    ];
    const apps: ControllerApp[] = [];
    context.after(async () => {
      await Promise.all(apps.map((app) => app.close()));
      await resetFailureDatabase();
      await Promise.all(
        directories.map((directory) => rm(directory, { recursive: true, force: true })),
      );
    });

    const environments = directories.map((directory, index) =>
      developmentEnvironment({
        directory,
        email: `development-race-${index}-${randomUUID()}@openclaw.local`,
        name: `Development bootstrap race ${index}`,
      }),
    );
    const results = await Promise.all(environments.map((env) => runBootstrap(env)));
    const { winnerIndex, winnerEvent } = assertBootstrapRaceOutcome(results);
    const loserIndex = winnerIndex === 0 ? 1 : 0;
    const winnerEnvironment = environments[winnerIndex];
    const loserEnvironment = environments[loserIndex];
    assert.ok(winnerEnvironment && loserEnvironment);
    const winnerPath = winnerEnvironment.OCC_BOOTSTRAP_SERVICE_KEY_INPUT_FILE;
    const apiKey = await readFile(winnerPath, "utf8");
    await assertStoredAttempt(winnerEvent);

    const counts = await rowCounts();
    assertSingleDurableBootstrapSeed(counts);
    await assertRaceAuthenticationState(results, counts);

    const reloaded = await composePostgresDevelopment(
      {
        mode: "development",
        host: "127.0.0.1",
        databaseUrl: winnerEnvironment.OCC_DATABASE_URL,
        poolMax: 2,
        authBaseURL: winnerEnvironment.OCC_AUTH_BASE_URL,
        nativeAdmin: {
          enabled: false,
          domain: winnerEnvironment.OCC_AGENT_NATIVE_ADMIN_DOMAIN,
        },
        authSecret: winnerEnvironment.OCC_AUTH_SECRET,
        logging: { level: "warn" },
      } satisfies PostgresDevelopmentConfig,
      await passiveDrivers(),
    );
    apps.push(reloaded);
    // Report only the comparison result, never either credential value on failure.
    assert.equal(
      (await readFile(winnerPath, "utf8")) === apiKey,
      true,
      "bootstrap key input changed",
    );
    const installation = await request(reloaded, "GET", "/installation", apiKey, 200);
    assert.equal(installation.id, winnerEvent.installationId);
    const namespace = await request(reloaded, "POST", "/namespaces", apiKey, 201, {
      name: "Logging admission",
    });
    const namespaceId = stringField(namespace, "id");
    await markNamespaceReady(namespaceId);
    const configuration = await request(
      reloaded,
      "POST",
      `/namespaces/${namespaceId}/configurations`,
      apiKey,
      201,
      { kind: "agent", values: createHarnessConfiguration("openclaw", "gpt-4.1") },
    );
    const configurationId = stringField(configuration, "id");
    const secret = await request(
      reloaded,
      "POST",
      `/namespaces/${namespaceId}/secrets`,
      apiKey,
      201,
      {
        name: "bootstrap-logging-model-key",
        value: "synthetic-bootstrap-logging-model-key",
      },
    );
    const secretId = stringField(secret, "id");
    assert.ok(Check(SecretReference, secret.ref));
    const agent = await request(
      reloaded,
      "POST",
      `/namespaces/${namespaceId}/agents`,
      apiKey,
      201,
      {
        name: "Logging Agent",
        configurationId,
        harnessAuth: { method: "api_key", source: secret.ref },
        gatewayManagedMode: false,
      },
    );
    const agentId = stringField(agent, "id");
    await withPool(failureDatabaseUrl, async (pool: Pool) => {
      const roleId = `role-${randomUUID()}`;
      await pool.query(
        `INSERT INTO occ.iam_roles (id, namespace_id, name, permissions)
         VALUES ($1, $2, 'Bootstrap logging model delivery', $3::jsonb)`,
        [roleId, namespaceId, JSON.stringify([{ action: "operate", resourceKind: "secret" }])],
      );
      await pool.query(
        `INSERT INTO occ.iam_access_bindings
          (id, namespace_id, identity_subject_id, role_id, resource_kind, resource_id)
         SELECT $1, namespace_id, service_principal_id, $4, 'secret', $5
         FROM occ.agents WHERE namespace_id = $2 AND id = $3`,
        [`binding-${randomUUID()}`, namespaceId, agentId, roleId, secretId],
      );
    });
    const revision = await request(
      reloaded,
      "POST",
      `/namespaces/${namespaceId}/agents/${agentId}/deploy`,
      apiKey,
      202,
    );
    assert.ok(isConfigurationDocument(revision.configuration));
    assert.equal(admittedLoggingLevel(revision.configuration), "warn");
    // A losing attempt's supplied key must never acquire the winner's IAM grants.
    const rejectedInstallation: Awaited<ReturnType<ControllerApp["inject"]>> = await injectJson(
      reloaded,
      "GET",
      "/installation",
      {
        key: await readFile(loserEnvironment.OCC_BOOTSTRAP_SERVICE_KEY_INPUT_FILE, "utf8"),
      },
    );
    assert.ok([401, 403].includes(rejectedInstallation.statusCode), rejectedInstallation.body);
  },
);

test(
  "production bootstrap preserves committed credentials when COMMIT acknowledgement is lost",
  requiresFailurePostgres,
  async (context) => {
    const directory = await prepareBootstrapFailureFixture(context, "unknown-production");

    const environment = productionEnvironment({
      directory,
      email: `bootstrap-unknown-${randomUUID()}@example.test`,
      name: "Bootstrap unknown production",
    });
    await bootstrapWithLostCommitAcknowledgement(environment);
    const repeated = await runBootstrap(environment);
    assert.equal(repeated.ok, true, repeated.stderr);
    assert.equal(alreadyBootstrappedEvent(repeated)?.step, "fast-path");
  },
);

test(
  "invalid bootstrap credential inputs create no authentication or Installation state",
  requiresFailurePostgres,
  async (context) => {
    const directory = await prepareBootstrapFailureFixture(context, "invalid-inputs");
    const empty = await rowCounts();
    // Exercise the real initializer against PostgreSQL. In particular, rejecting a
    // bad key must happen before persisting the otherwise valid human account.
    for (const setting of [
      "OCC_BOOTSTRAP_ADMIN_PASSWORD_INPUT_FILE",
      "OCC_BOOTSTRAP_SERVICE_KEY_INPUT_FILE",
    ] as const) {
      for (const kind of [
        "unset",
        "missing",
        "relative",
        "directory",
        "oversized",
        "empty",
        "invalid-utf8",
        "nul",
        "embedded-newline",
        "invalid-value",
      ] as const) {
        await context.test(`${setting}: ${kind}`, async () => {
          const options = {
            directory,
            email: `bootstrap-invalid-${randomUUID()}@example.test`,
            name: "Invalid bootstrap input",
          };
          const environment: ChildEnvironment =
            setting === "OCC_BOOTSTRAP_ADMIN_PASSWORD_INPUT_FILE"
              ? productionEnvironment(options)
              : developmentEnvironment(options);
          const passwordPath = environment.OCC_BOOTSTRAP_ADMIN_PASSWORD_INPUT_FILE;
          const keyPath = environment.OCC_BOOTSTRAP_SERVICE_KEY_INPUT_FILE;
          assert.ok(passwordPath && keyPath);
          const password = await readFile(passwordPath, "utf8");
          const key = await readFile(keyPath, "utf8");
          const path = join(directory, "invalid-input");
          environment[setting] = path;
          switch (kind) {
            case "unset":
              delete environment[setting];
              break;
            case "missing":
              environment[setting] = join(directory, "does-not-exist");
              break;
            case "relative":
              environment[setting] = "relative-credential-input";
              break;
            case "directory":
              environment[setting] = directory;
              break;
            default: {
              const contents = {
                oversized: Buffer.alloc(4097, "x"),
                empty: Buffer.alloc(0),
                "invalid-utf8": Buffer.from([0xff]),
                nul: Buffer.from("private\u0000input"),
                "embedded-newline": Buffer.from("private\ninput"),
                "invalid-value": Buffer.from("invalid"),
              }[kind];
              assert.ok(contents);
              await writeFile(path, contents, { mode: 0o600 });
            }
          }
          const result = await runBootstrapScript(environment);
          assert.equal(result.ok, false);
          const failure = jsonEvent(result.stderr, "installation.bootstrap-failed");
          assert.equal(failure.code, "BOOTSTRAP_INPUT_INVALID");
          assert.equal(
            failure.attempt,
            undefined,
            "input validation must precede account creation",
          );
          assert.deepEqual(await rowCounts(), empty);
          for (const credential of [password, key]) {
            assert.ok(
              !(result.stdout + result.stderr).includes(credential),
              "credential disclosed",
            );
          }
        });
      }
    }
  },
);

async function bootstrapWithLockedLedger(environment: BootstrapEnvironment) {
  return withPool(migratorDatabaseUrl(), async (pool: Pool) => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("LOCK TABLE occ.audit_events IN SHARE MODE");
      // The Job must report the refusal while the lock is still held.
      // The harness killing a stalled Job cannot produce that diagnostic.
      return await runBootstrapScript(environment);
    } finally {
      client.release(true);
    }
  });
}

for (const [fault, description] of [
  ["installation", "a rejected Installation insert"],
  ["receipt", "a rejected bootstrap receipt insert"],
  ["lock", "a blocked bootstrap receipt insert"],
] as const) {
  test(
    `${description} rolls back the grant and preserves credentials`,
    requiresFailurePostgres,
    async (context) => {
      const directory = await prepareBootstrapFailureFixture(context, "known-failure");
      if (fault === "installation") {
        await installKnownInstallationFailure();
      } else if (fault === "receipt") {
        // Fail after IAM and Namespace creation to test rollback of the entire grant.
        await withPool(migratorDatabaseUrl(), (pool: Pool) =>
          pool.query(`ALTER TABLE occ.audit_events ADD CONSTRAINT reject_bootstrap_receipt
          CHECK (kind <> 'bootstrap') NOT VALID`),
        );
      }

      const environment = productionEnvironment({
        directory,
        email: `bootstrap-cleanup-${randomUUID()}@example.test`,
        name: "Bootstrap cleanup diagnostics",
      });
      const result =
        fault === "lock"
          ? await bootstrapWithLockedLedger(environment)
          : await runBootstrapScript(environment);
      assert.equal(result.ok, false);
      const failure = jsonEvent(result.stderr, "installation.bootstrap-failed");
      assert.equal(failure.code, "BOOTSTRAP_FAILED");
      assert.equal("cleanupFailures" in failure, false);
      assert.doesNotMatch(result.stderr, /^occ_/m);
      const attempt = jsonRecord(failure.attempt);
      await assertStoredAttempt(attempt);
      assert.equal("passwordFile" in attempt, false);
      assert.equal("serviceKeyFile" in attempt, false);
      assert.equal(result.stdout.includes("installation.bootstrapped"), false);
      await assertPrivateInputs(environment, result);

      const counts = await rowCounts();
      assert.deepEqual(counts, {
        installations: 0,
        bootstrap_audits: 0,
        principals: 0,
        service_principals: 0,
        bindings: 0,
        service_keys: 1,
        users: 1,
        namespaces: 0,
        namespace_work: 0,
      });
    },
  );
}

test(
  "production and development bootstrap refuse an Installation name outside the Name rule before creating anything",
  requiresFailurePostgres,
  async (context) => {
    const directory = await prepareBootstrapFailureFixture(context, "installation-name");

    // PostgreSQL's name check accepts a trailing NBSP and a line separator; the API's Name
    // rule refuses both. Development bootstrap reads its name from OPENCLAW_DEV_INSTALLATION_NAME.
    for (const environment of [
      productionEnvironment({
        directory,
        email: `bootstrap-installation-name-${randomUUID()}@example.test`,
        name: "Installation\u00a0",
      }),
      developmentEnvironment({
        directory,
        email: `bootstrap-installation-name-${randomUUID()}@example.test`,
        name: "Installation\u2028name",
      }),
    ]) {
      const label = environment.NODE_ENV;
      const result = await runBootstrap(environment);
      assert.equal(result.ok, false, label);
      const failure = jsonLines(result.stderr).find(
        (line) => line.event === "installation.bootstrap-failed",
      );
      assert.equal(failure?.code, "INSTALLATION_NAME_INVALID", `${label}: ${result.stderr}`);
      assert.deepEqual(
        await rowCounts(),
        {
          installations: 0,
          bootstrap_audits: 0,
          principals: 0,
          service_principals: 0,
          bindings: 0,
          service_keys: 0,
          users: 0,
          namespaces: 0,
          namespace_work: 0,
        },
        label,
      );
    }
  },
);

test(
  "API and worker startup refuse a stored Installation name outside the Name rule",
  requiresFailurePostgres,
  async (context) => {
    const { environment } = await bootstrapExistingInstallation(context, "stored-name");
    const configurationRoot = await temporaryDirectory(context, "openclaw-bootstrap-stored-name-");
    // An Installation stored before OCC applied the Name rule can hold a trailing NBSP:
    // PostgreSQL's name check accepts it.
    await withPool(migratorDatabaseUrl(), (pool: Pool) =>
      pool.query("UPDATE occ.installation SET name = $1", ["Installation\u00a0"]),
    );
    const started = spawnSync(process.execPath, ["apps/controller/src/server.mjs"], {
      cwd: fileURLToPath(new URL("../../", import.meta.url)),
      env: {
        ...process.env,
        NODE_ENV: "development",
        OCC_HOST: "127.0.0.1",
        OCC_PORT: "39999",
        OCC_DATABASE_URL: environment.OCC_DATABASE_URL,
        OCC_AUTH_BASE_URL: environment.OCC_AUTH_BASE_URL,
        OCC_AGENT_NATIVE_ADMIN_DOMAIN: environment.OCC_AGENT_NATIVE_ADMIN_DOMAIN,
        OCC_AUTH_SECRET: environment.OCC_AUTH_SECRET,
        // Development composition builds these Drivers before it reads the Installation.
        OCC_DOCKER_RUNTIME_IMAGE: "openclaw-enterprise-runtime:not-used-by-this-test",
        OCC_DEVELOPMENT_CONFIGURATION_ROOT: configurationRoot,
      },
      encoding: "utf8",
      timeout: 20_000,
    });
    assert.equal(started.status, 1, started.stderr);
    const failure = jsonLines(started.stderr).find((line) => line.event === "startup-error");
    assert.equal(failure?.code, "INSTALLATION_NAME_INVALID", started.stderr);

    // The development worker entrypoint needs a Docker runtime image before it reads the
    // Installation, so start the worker itself with passive Drivers.
    const pool = new Pool({ connectionString: environment.OCC_DATABASE_URL, max: 2 });
    const worker = createControllerWorker({
      pool,
      mode: "production",
      drivers: await passiveDrivers(),
      emit: () => {},
    });
    try {
      await assert.rejects(
        worker.start(),
        /The stored Installation name breaks the Name rule: 1 to 200 characters/,
      );
    } finally {
      await worker.stop().catch(() => {});
      await pool.end().catch(() => {});
    }

    // The production worker entrypoint builds its configured Drivers without contacting them,
    // so it reaches the stored Installation and names the code.
    const configPath = join(configurationRoot, "installation.yaml");
    await writeFile(configPath, JSON.stringify(createInstallationDriverConfiguration()), "utf8");
    const workerProcess = spawnSync(process.execPath, ["apps/controller/src/worker.mjs"], {
      cwd: fileURLToPath(new URL("../../", import.meta.url)),
      env: {
        PATH: process.env.PATH,
        NODE_ENV: "production",
        OCC_CONFIG_PATH: configPath,
        OCC_DATABASE_URL: environment.OCC_DATABASE_URL,
      },
      encoding: "utf8",
      timeout: 20_000,
    });
    assert.equal(workerProcess.status, 1, `${workerProcess.error ?? ""}\n${workerProcess.stderr}`);
    const workerFailure = jsonLines(workerProcess.stderr).find(
      (line) => line.event === "worker.startup-error",
    );
    assert.equal(workerFailure?.code, "INSTALLATION_NAME_INVALID", workerProcess.stderr);
  },
);

test(
  "development bootstrap preserves credentials when COMMIT acknowledgement is lost",
  requiresFailurePostgres,
  async (context) => {
    const directory = await prepareBootstrapFailureFixture(context, "unknown-development");

    const environment = developmentEnvironment({
      directory,
      email: `bootstrap-development-${randomUUID()}@openclaw.local`,
      name: "Bootstrap unknown development",
    });
    await bootstrapWithLostCommitAcknowledgement(environment);
  },
);

const ADMINISTRATOR_PRINCIPAL = "(SELECT id FROM occ.iam_identities WHERE kind = 'principal')";

// Each case breaks one invariant the existing-Installation check verifies. The fast
// check must not accept any of them; the full check then fails exactly as before.
const PARTIAL_INSTALLATIONS: readonly (readonly [string, string])[] = [
  ["administrator account", `UPDATE occ."user" SET email = 'moved-' || email`],
  [
    "Principal subject",
    "UPDATE occ.iam_identities SET subject = 'another-user' WHERE kind = 'principal'",
  ],
  [
    "Principal issuer",
    "UPDATE occ.iam_identities SET issuer = issuer || ':moved' WHERE kind = 'principal'",
  ],
  [
    "administrator binding",
    `DELETE FROM occ.iam_access_bindings WHERE identity_subject_id = ${ADMINISTRATOR_PRINCIPAL}`,
  ],
  ...["administer", "read"].map(
    (action) =>
      [
        `${action} installation permission`,
        `UPDATE occ.iam_roles AS role SET permissions = (
       SELECT jsonb_agg(permission) FROM jsonb_array_elements(role.permissions) AS permission
       WHERE NOT (permission->>'action' = '${action}' AND permission->>'resourceKind' = 'installation'))
     WHERE id IN (SELECT role_id FROM occ.iam_access_bindings
       WHERE identity_subject_id = ${ADMINISTRATOR_PRINCIPAL})`,
      ] as const,
  ),
  [
    "readable IAM state",
    `UPDATE occ.iam_access_bindings SET resource_kind = 'unknown-kind', resource_id = 'x'
     WHERE identity_subject_id = ${ADMINISTRATOR_PRINCIPAL}`,
  ],
];

async function bootstrapExistingInstallation(
  context: TestContext,
  label: string,
  run: (environment: ChildEnvironment) => Promise<BootstrapResult> = runBootstrap,
) {
  const directory = await prepareBootstrapFailureFixture(context, label);
  const environment = productionEnvironment({
    directory,
    email: `bootstrap-${label}-${randomUUID()}@example.test`,
    name: `Bootstrap ${label}`,
  });
  const fresh = await run(environment);
  assert.equal(fresh.ok, true, fresh.stderr);
  return { environment, fresh };
}

const reconciledBootstrapNamespace = { outcome: "success", code: "NAMESPACE_RECONCILED" };

for (const { name, initiallyReady, extendTimeout = false, firstPass } of [
  {
    name: "fails on its first incomplete observation after the deadline",
    initiallyReady: false,
    firstPass: { outcome: "permanent", code: "CONVERGENCE_DEADLINE_EXCEEDED" },
  },
  {
    name: "reaches ready when its first observation is complete after the deadline",
    initiallyReady: true,
    firstPass: reconciledBootstrapNamespace,
  },
  {
    name: "reaches ready after deferral when the timeout covers its queue age",
    initiallyReady: false,
    extendTimeout: true,
    firstPass: { outcome: "pending", code: "NAMESPACE_INCOMPLETE" },
  },
]) {
  test(`the bootstrap Namespace ${name}`, requiresFailurePostgres, async (context) => {
    const { environment, fresh } = await bootstrapExistingInstallation(context, "namespace-age");
    const actorId = stringField(
      jsonEvent(fresh.stdout, "installation.bootstrapped"),
      "principalId",
    );
    const database = environment.OCC_DATABASE_URL;
    const drivers = await passiveDrivers();
    const { convergenceTimeoutMs } = workerEnvironmentSettings({});
    const parkedAgeMs = convergenceTimeoutMs + 60_000;

    // Age only the original, unclaimed bootstrap work on PostgreSQL's clock.
    const { rows } = await withPool(migratorDatabaseUrl(), (pool) =>
      pool.query<{ namespace_id: string; idempotency_key: string }>(
        `UPDATE occ.controller_work
         SET created_at = clock_timestamp() - $1::double precision * interval '1 millisecond'
         WHERE actor_id = $2 AND namespace_target = 'ready'
           AND state = 'queued' AND attempt_count = 0 AND claim_token IS NULL
           AND namespace_id = (
             SELECT details ->> 'defaultNamespaceId' FROM occ.audit_events
             WHERE kind = 'bootstrap' AND outcome = 'success' AND actor_id = $2
           )
         RETURNING namespace_id, idempotency_key`,
        [parkedAgeMs, actorId],
      ),
    );
    assert.equal(rows.length, 1);
    const [work] = rows;
    assert.ok(work);

    let ready = initiallyReady;
    const observations: string[] = [];
    const passes: Array<{ outcome: unknown; code: unknown }> = [];
    const worker = createControllerWorker({
      mode: "production",
      pool: new Pool({ connectionString: database, max: 2 }),
      pollIntervalMs: 20,
      convergenceTimeoutMs: extendTimeout ? parkedAgeMs + 60_000 : convergenceTimeoutMs,
      drivers: {
        ...drivers,
        computeDriver: {
          ...drivers.computeDriver,
          async ensureNamespace(namespace) {
            observations.push(namespace.id);
            return { namespaceId: namespace.id, namespaceReady: ready };
          },
        },
      },
      emit({ event, workId, outcome, code }) {
        if (event === "worker.completed" && workId === work.idempotency_key) {
          passes.push({ outcome, code });
          // The pending pass has committed its deferral before the Driver becomes ready.
          if (extendTimeout && outcome === "pending") {
            ready = true;
          }
        }
      },
    });
    try {
      await worker.start();
      assert.deepEqual(await waitFor("first bootstrap Namespace pass", () => passes[0]), firstPass);
      if (extendTimeout) {
        assert.deepEqual(
          await waitFor("bootstrap Namespace pass after deferral", () => passes[1]),
          reconciledBootstrapNamespace,
        );
      }
    } finally {
      await worker.stop();
    }

    assert.deepEqual(
      observations,
      extendTimeout ? [work.namespace_id, work.namespace_id] : [work.namespace_id],
    );
    const failed = firstPass.outcome === "permanent";
    const saved = await withPool(database, (pool) =>
      pool.query(
        `SELECT n.status, w.state, w.attempt_count, w.reason_code
         FROM occ.namespaces n JOIN occ.controller_work w ON w.namespace_id = n.id
         WHERE w.idempotency_key = $1 AND w.actor_id = $2 AND n.id = $3`,
        [work.idempotency_key, actorId, work.namespace_id],
      ),
    );
    assert.deepEqual(saved.rows, [
      {
        status: failed ? "failed" : "ready",
        state: failed ? "failed_permanent" : "succeeded",
        attempt_count: 1,
        reason_code: failed ? firstPass.code : "RECONCILE_SUCCEEDED",
      },
    ]);
  });
}

test(
  "verification-only bootstrap binds the incumbent ID and administrator without initializing or repairing",
  requiresFailurePostgres,
  async (t) => {
    const directory = await prepareBootstrapFailureFixture(t, "verify-existing");
    const env = productionEnvironment({
      directory,
      email: "verify-bootstrap@example.test",
      name: "Verify existing",
    });
    const verify = (id: string, environment: ChildEnvironment = env) =>
      runBootstrapScript(environment, ["--verify-existing", id]);
    const other = `ins_${randomUUID()}`;

    const empty = await rowCounts();
    const missing = await verify(other);
    assert.equal(missing.ok, false);
    assert.match(missing.stderr, /No existing Installation to verify/);
    assert.deepEqual(await rowCounts(), empty);
    assert.deepEqual((await readdir(directory)).sort(), [
      "admin-password-input",
      "admin-service-key-input",
    ]);

    const fresh = await runBootstrap(env);
    assert.equal(fresh.ok, true, fresh.stderr);
    const installationId = stringField(
      jsonEvent(fresh.stdout, "installation.bootstrapped"),
      "installationId",
    );
    const counts = await rowCounts();
    const files = await readdir(directory);
    const inputs = await Promise.all(files.map((file) => readFile(join(directory, file))));
    const readonlyEnv: ChildEnvironment = { ...env };
    delete readonlyEnv.OCC_BOOTSTRAP_ADMIN_PASSWORD_INPUT_FILE;
    delete readonlyEnv.OCC_BOOTSTRAP_SERVICE_KEY_INPUT_FILE;
    delete readonlyEnv.OCC_BOOTSTRAP_INSTALLATION_NAME;
    const matched = await verify(installationId, readonlyEnv);
    assert.equal(matched.ok, true, matched.stderr);
    assert.deepEqual(jsonEvent(matched.stdout, "installation.bootstrap-verified"), {
      event: "installation.bootstrap-verified",
      installationId,
    });
    const mismatched = await verify(other, env);
    assert.equal(mismatched.ok, false);
    assert.match(mismatched.stderr, /does not match the expected Installation ID/);
    assert.equal(mismatched.stdout, "");
    const wrongAdmin = await verify(installationId, {
      ...readonlyEnv,
      OCC_BOOTSTRAP_ADMIN_EMAIL: "other@example.test",
    });
    assert.equal(wrongAdmin.ok, false);
    assert.match(wrongAdmin.stderr, /configured bootstrap administrator/);
    assert.equal(wrongAdmin.stdout, "");
    assert.deepEqual(await rowCounts(), counts);
    assert.deepEqual(await readdir(directory), files);
    assert.deepEqual(
      await Promise.all(files.map((file) => readFile(join(directory, file)))),
      inputs,
    );
  },
);

function alreadyBootstrappedEvent(result: BootstrapResult) {
  return jsonLines(result.stderr).find(
    (line) => line.event === "installation.already-bootstrapped",
  );
}

test(
  "production bootstrap of a fresh database takes the full path",
  requiresFailurePostgres,
  async (context) => {
    const { fresh } = await bootstrapExistingInstallation(context, "fresh-path", (environment) =>
      runBootstrapScript(environment, ["--require-fresh"]),
    );
    const result = jsonEvent(fresh.stdout, "installation.bootstrapped");
    // The log line names the new Installation too (finding 2245).
    const logged = jsonLines(fresh.stderr).find(
      (line) => line.event === "installation.bootstrapped",
    );
    assert.match(stringField(result, "installationId"), /^ins_[0-9a-f-]{36}$/);
    assert.equal(logged?.installationId, result.installationId, fresh.stderr);
    assert.equal(alreadyBootstrappedEvent(fresh), undefined);
  },
);

test(
  "production bootstrap of a complete Installation verifies it without the auth stack",
  requiresFailurePostgres,
  async (context) => {
    const { environment, fresh } = await bootstrapExistingInstallation(context, "fast-path");
    const counts = await rowCounts();
    const inputs = [
      environment.OCC_BOOTSTRAP_ADMIN_PASSWORD_INPUT_FILE,
      environment.OCC_BOOTSTRAP_SERVICE_KEY_INPUT_FILE,
    ];
    // Changed sources are not rotation. The existing-Installation path must not read/import them.
    await Promise.all(inputs.map((path) => writeFile(path, "not-a-valid-bootstrap-credential")));

    // A new install must not advertise new generated credentials after merely
    // verifying an older Installation, even when its source files are invalid.
    const refused = await runBootstrapScript(environment, ["--require-fresh"]);
    assert.equal(refused.ok, false);
    assert.match(refused.stderr, /Fresh installation requires a database without an Installation/);
    assert.equal(refused.stdout, "");
    assert.deepEqual(await rowCounts(), counts);

    const repeated = await runBootstrapScript(environment);
    assert.equal(repeated.ok, true, repeated.stderr);
    assert.ok(
      jsonLines(repeated.stdout).some((line) => line.event === "installation.already-bootstrapped"),
      repeated.stdout,
    );
    assert.equal(alreadyBootstrappedEvent(repeated)?.step, "fast-path", repeated.stderr);
    assert.equal(
      alreadyBootstrappedEvent(repeated)?.installationId,
      jsonLines(fresh.stdout).find((line) => line.event === "installation.bootstrapped")
        ?.installationId,
      repeated.stderr,
    );
    assert.deepEqual(await rowCounts(), counts);
    await Promise.all(inputs.map((path) => rm(path)));
    const withoutFiles = await runBootstrap(environment);
    assert.equal(withoutFiles.ok, true, withoutFiles.stderr);
    assert.deepEqual(await rowCounts(), counts);
  },
);

test(
  "production bootstrap takes the fast path whatever the administrator's sign-in accounts",
  requiresFailurePostgres,
  async (context) => {
    // Both checks look up the user only; its credential accounts do not count.
    const { environment } = await bootstrapExistingInstallation(context, "no-accounts");
    await withPool(migratorDatabaseUrl(), (pool: Pool) => pool.query("DELETE FROM occ.account"));
    const repeated = await runBootstrap(environment);
    assert.equal(repeated.ok, true, repeated.stderr);
    assert.equal(alreadyBootstrappedEvent(repeated)?.step, "fast-path", repeated.stderr);
  },
);

test(
  "production bootstrap of a complete Installation still rejects a non-origin auth base URL",
  requiresFailurePostgres,
  async (context) => {
    const { environment } = await bootstrapExistingInstallation(context, "base-url");
    const repeated = await runBootstrap({
      ...environment,
      OCC_AUTH_BASE_URL: "http://127.0.0.1:0/auth",
    });
    assert.equal(repeated.ok, false, repeated.stdout);
    assert.equal(alreadyBootstrappedEvent(repeated), undefined, repeated.stderr);
    const failure = jsonLines(repeated.stderr).find(
      (line) => line.event === "installation.bootstrap-failed",
    );
    assert.equal(failure?.code, "AUTH_BASE_URL_INVALID", repeated.stderr);
  },
);

for (const [invariant, breakInvariant] of PARTIAL_INSTALLATIONS) {
  test(
    `production bootstrap without the ${invariant} takes the full path and fails`,
    requiresFailurePostgres,
    async (context) => {
      const { environment } = await bootstrapExistingInstallation(
        context,
        `partial-${invariant.toLowerCase().replaceAll(/[^a-z]+/g, "-")}`,
      );
      await withPool(migratorDatabaseUrl(), (pool: Pool) => pool.query(breakInvariant));
      const counts = await rowCounts();

      const repeated = await runBootstrap(environment);
      assert.equal(repeated.ok, false, repeated.stdout);
      assert.equal(alreadyBootstrappedEvent(repeated), undefined, repeated.stderr);
      const failure = jsonLines(repeated.stderr).find(
        (line) => line.event === "installation.bootstrap-failed",
      );
      assert.ok(failure);
      assert.equal(failure.code, "BOOTSTRAP_FAILED", repeated.stderr);
      assert.equal(failure.attempt, undefined);
      // The existing-Installation path never repairs.
      assert.deepEqual(await rowCounts(), counts);
    },
  );
}
