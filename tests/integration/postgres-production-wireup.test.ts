import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import type { App, Request, Session } from "./postgres-production-sharing-cases.ts";
import type { InstallationRuntimeDrivers } from "../../apps/controller/src/composition/installation-config.ts";
import type { ProductionStartupPhase } from "../../apps/controller/src/composition/production.ts";
import {
  runSharingCases,
  recordId,
  record,
  records,
  text,
  parsePrivateJson,
  row,
} from "./postgres-production-sharing-cases.ts";
import { join } from "node:path";
import test from "node:test";
import { createServer } from "node:net";
import { apiAuditSettings } from "../../apps/controller/src/composition/control-plane-audit.ts";
import { startApi } from "../../apps/controller/src/api-startup.ts";
import { listen } from "../helpers/listen.ts";
import { setEnvironment } from "../helpers/environment.ts";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, promisify } from "node:util";
import { NativeIAMDriver } from "../../packages/iam/src/index.ts";
import { FilesystemConfigurationDriver } from "../../apps/controller/src/drivers/configuration/filesystem/index.ts";
import { createControllerWorker } from "../../apps/controller/src/worker.ts";
import { setTimeout as delay } from "node:timers/promises";
import { composePostgresDevelopment, composeProduction } from "../helpers/password-hasher.ts";
import { loadInstallationConfiguration } from "../../apps/controller/src/composition/installation-config.ts";
import { createOccLogger } from "../../apps/controller/src/logging.ts";
import { createTestConfigurationDriver } from "../helpers/configuration-driver.ts";
import { createReadyComputeDriver } from "../helpers/development.ts";
import {
  createConsoleFixtureTransport,
  fetchLoopback,
} from "../helpers/console-fixture-transport.ts";
import {
  authenticatedHeaders,
  signInWithEmailPassword as signInThroughTransport,
} from "../helpers/auth-session.ts";
import { createInstallationDriverConfiguration } from "../helpers/installation-driver-configuration.ts";
import { jsonLineDestination } from "../helpers/json-lines.ts";
import { createTestSecretDriver } from "../helpers/secret-driver.ts";
import {
  normalizePresetTemplate,
  type CredentialProxyDriver,
  type SandboxDriver,
} from "../../packages/contracts/src/index.ts";
import {
  BOOTSTRAP_DEFAULT_NAMESPACE_NAME,
  PostgresPlatformState,
  InstalledDriver,
  OpenClawController,
} from "../../packages/occ/src/index.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.mjs";
import { productionBootstrapEnvironment } from "../helpers/bootstrap-installation.mjs";
import { waitForLockWaiter } from "../helpers/postgres-locks.ts";
import { disposableMigrationUrl, withPool } from "../helpers/postgres-database.mjs";
import { waitFor, waitUntil, within } from "../helpers/wait-for.ts";
import { DEDICATED_OPENCLAW_SUPPORT } from "../helpers/sandbox-driver.ts";

const databaseUrl = process.env.OCC_PRODUCTION_WIREUP_DATABASE_URL;
const repository = fileURLToPath(new URL("../../", import.meta.url));
const run = promisify(execFile);
const adminEmail = "admin@example.test";
const authSecret = "production-wireup-auth-secret-at-least-32-bytes";
const authBaseURL = "https://console.oce.localhost";
const nativeAdmin = { enabled: false, domain: "agents.oce.localhost" };

async function signInWithEmailPassword({
  origin: transportOrigin,
  ...options
}: {
  origin: string;
  email: string;
  password: string;
  path?: string;
}): Promise<Session> {
  const transport = createConsoleFixtureTransport(authBaseURL, transportOrigin);
  const session = await signInThroughTransport({
    ...options,
    origin: authBaseURL,
    rememberMe: undefined,
    fetch: async (input, init) => {
      const response = await transport.fetchThroughLoopback(new Request(input, init));
      // A broken sign-in response could echo the submitted password. Report only its status.
      if (!response.ok) {
        throw new Error(`Better Auth email/password sign-in failed with HTTP ${response.status}`);
      }
      return response;
    },
  });
  const setCookie: unknown = session.setCookie;
  assert.ok(
    Array.isArray(setCookie) && setCookie.every((value: unknown) => typeof value === "string"),
  );
  return { ...session, setCookie };
}

async function defaultNamespaceRows(pool: Pool) {
  return (
    await pool.query<Record<string, unknown>>(
      `SELECT namespace.id, namespace.name, namespace.status, work.idempotency_key
       FROM occ.namespaces AS namespace
       JOIN occ.controller_work AS work ON work.namespace_id = namespace.id
       WHERE namespace.name = $1`,
      [BOOTSTRAP_DEFAULT_NAMESPACE_NAME],
    )
  ).rows;
}

async function iamPolicySnapshot(pool: Pool) {
  const result = await pool.query<{ policy: string; audit: string }>(`
    SELECT jsonb_build_object(
      'identities', (SELECT COALESCE(jsonb_agg(row ORDER BY id), '[]'::jsonb) FROM occ.iam_identities row),
      'roles', (SELECT COALESCE(jsonb_agg(row ORDER BY id), '[]'::jsonb) FROM occ.iam_roles row),
      'groups', (SELECT COALESCE(jsonb_agg(row ORDER BY id), '[]'::jsonb) FROM occ.iam_groups row),
      'memberships', (SELECT COALESCE(jsonb_agg(row ORDER BY group_id, principal_id), '[]'::jsonb) FROM occ.iam_group_memberships row),
      'bindings', (SELECT COALESCE(jsonb_agg(row ORDER BY id), '[]'::jsonb) FROM occ.iam_access_bindings row),
      'restrictions', (SELECT COALESCE(jsonb_agg(row ORDER BY id), '[]'::jsonb) FROM occ.iam_restrictions row)
    )::text AS policy,
    (SELECT COALESCE(jsonb_agg(row ORDER BY id), '[]'::jsonb)::text
     FROM occ.audit_events row
     WHERE kind = 'mutation' AND action LIKE 'openclaw.iam.%') AS audit
  `);
  assert.equal(result.rows.length, 1);
  return result.rows[0]!;
}

function createPassiveComputeDriver() {
  return createReadyComputeDriver("compute-production-wireup", {
    implementation: "production-wireup-memory-compute",
    async preflight() {
      return {
        warnings: [
          {
            code: "KUBERNETES_VERSION_BELOW_MINIMUM",
            message: "Kubernetes 1.34.12 is below the supported minimum 1.35.0.",
          },
        ],
      };
    },
  });
}

function memoryLog() {
  const lines: unknown[] = [];
  return {
    lines,
    logger: createOccLogger({
      component: "occ-api-production-wireup",
      destination: jsonLineDestination(lines),
    }),
  };
}

async function runSuccessfulBootstrap(
  environment: NodeJS.ProcessEnv,
  event: "installation.bootstrapped" | "installation.already-bootstrapped",
) {
  const result = await run(process.execPath, ["scripts/bootstrap-installation.mjs"], {
    cwd: repository,
    env: environment,
  }).catch(() => {
    throw new Error(`bootstrap command failed while expecting ${event}`);
  });
  assert.ok(result.stdout.includes(event), `bootstrap output must contain ${event}`);
  return result;
}

function parseLogEvents(stderr: string) {
  return stderr
    .trim()
    .split(/\r?\n/)
    .filter((line) => line.length > 0)
    .map((line) => record(parsePrivateJson(line, "bootstrap error log")));
}

type DriverOptions = {
  includeDefaults?: boolean;
  files?: string[];
  configurationRoot?: string;
  iam?: Record<string, unknown>;
};

async function productionDrivers({
  includeDefaults = false,
  files,
  configurationRoot,
  iam,
}: DriverOptions = {}): Promise<InstallationRuntimeDrivers> {
  const base = createInstallationDriverConfiguration();
  const configuration = {
    ...base,
    drivers: { ...base.drivers, plugin: [{ id: "occ-plugin", configuration: {} }] },
    ...(iam === undefined ? {} : { iam }),
    presets: { includeDefaults, ...(files === undefined ? {} : { files }) },
  };
  configuration.drivers.compute.id = "compute-production-wireup";
  configuration.drivers.iam.id = "native-iam";
  const runtime = await loadInstallationConfiguration({
    mode: "production",
    environment: {},
    startupConfiguration: {
      configuration,
      logging: { level: "info" },
    },
  });
  assert.ok(runtime);
  const { installation } = runtime;
  assert.ok(installation.drivers.secret);
  return {
    installation,
    pluginDrivers: runtime.pluginDrivers ?? [],
    ...(runtime.defaultPresets === undefined ? {} : { defaultPresets: runtime.defaultPresets }),
    ...(runtime.shadowedDefaultPresets === undefined
      ? {}
      : { shadowedDefaultPresets: runtime.shadowedDefaultPresets }),
    ...(runtime.bundledPresetVersions === undefined
      ? {}
      : { bundledPresetVersions: runtime.bundledPresetVersions }),
    computeDriver: createPassiveComputeDriver(),
    configurationDriver: configurationRoot
      ? new FilesystemConfigurationDriver(configurationRoot)
      : createTestConfigurationDriver({ id: installation.drivers.configuration.id }),
    secretDriver: createTestSecretDriver({
      id: installation.drivers.secret.id,
    }),
    createIAMDriver(state) {
      return new NativeIAMDriver(state, {
        id: installation.drivers.iam.id,
        implementation: installation.drivers.iam.implementation,
      });
    },
  };
}

function withCredentialDeliveryRegistration(
  runtime: InstallationRuntimeDrivers,
  close: () => Promise<void>,
): InstallationRuntimeDrivers {
  const selection = {
    id: "cleanup-fixture",
    implementation: "cleanup-fixture",
    configuration: {},
    definition: {
      configurationSchema: { type: "object", additionalProperties: false },
      validateConfiguration: () => [],
    },
  } as const;
  const sandbox: SandboxDriver = {
    id: selection.id,
    implementation: selection.implementation,
    capability: "sandbox",
    facets: ["networking"],
    supportsHarnessExecutionMode: DEDICATED_OPENCLAW_SUPPORT,
    async cleanup() {},
  };
  const proxy: CredentialProxyDriver = {
    id: sandbox.id,
    implementation: sandbox.implementation,
    capability: "credential_proxy",
    async deployProxy() {
      assert.fail("Startup does not deploy credentials.");
    },
    async configureDeployment() {
      assert.fail("Startup does not configure credentials.");
    },
    async getDeploymentStatus() {
      assert.fail("Startup does not observe a deployment.");
    },
    async retireSource() {
      assert.fail("Startup does not retire credentials.");
    },
    async removeDeployment() {
      assert.fail("Shutdown does not remove deployments.");
    },
  };
  const registration = new InstalledDriver(selection, {
    capabilities: { sandbox, credential_proxy: proxy },
    close,
  });
  return {
    ...runtime,
    installation: {
      ...runtime.installation,
      drivers: { ...runtime.installation.drivers, sandbox: selection, credential_proxy: selection },
    },
    sandboxDriver: sandbox,
    sandboxRegistration: registration,
    credentialDeliveryRegistration: registration,
  };
}

test(
  "production bootstrap registers supplied administrator credentials that can authenticate",
  {
    skip: databaseUrl
      ? false
      : "Set OCC_PRODUCTION_WIREUP_DATABASE_URL for real PostgreSQL production bootstrap proof.",
  },
  async (t) => {
    assert.ok(databaseUrl);
    const passwordDirectory = await temporaryDirectory(t, "openclaw-enterprise-bootstrap-inputs-");
    const environment = productionBootstrapEnvironment({
      databaseUrl,
      directory: passwordDirectory,
      authSecret,
      authBaseURL,
      agentDomain: nativeAdmin.domain,
      email: adminEmail,
      installationName: "openclaw-enterprise",
    });
    const passwordFile = environment.OCC_BOOTSTRAP_ADMIN_PASSWORD_INPUT_FILE;
    const serviceKeyFile = environment.OCC_BOOTSTRAP_SERVICE_KEY_INPUT_FILE;
    const password = await readFile(passwordFile, "utf8");
    const serviceKey = await readFile(serviceKeyFile, "utf8");
    let app: App | undefined;
    let endpoint = "";
    let pool: Pool | undefined;
    try {
      // Run the actual production Job with operator-supplied credential files.
      const bootstrapped = await runSuccessfulBootstrap(environment, "installation.bootstrapped");
      assert.deepEqual(
        (await readdir(passwordDirectory)).sort(),
        ["admin-password-input", "admin-service-key-input"],
        "initialization must not write credential outputs",
      );

      pool = new Pool({ connectionString: databaseUrl });
      // Creating an administrator is not signing in: no usable session may exist yet.
      const bootstrapSessions = await pool.query<Record<string, unknown>>(
        "SELECT count(*)::integer AS count FROM occ.session",
      );
      assert.equal(row(bootstrapSessions).count, 0);
      const defaultNamespace = await defaultNamespaceRows(pool);
      assert.equal(defaultNamespace.length, 1);
      const defaultNamespaceRow = record(defaultNamespace[0]);
      const defaultNamespaceId = text(defaultNamespaceRow.id);
      assert.match(defaultNamespaceId, /^ns_/);
      assert.equal(defaultNamespaceRow.name, BOOTSTRAP_DEFAULT_NAMESPACE_NAME);
      assert.equal(defaultNamespaceRow.status, "provisioning");
      assert.equal(
        defaultNamespaceRow.idempotency_key,
        `namespace:${defaultNamespaceId}:reconcile:ready`,
      );

      assert.ok(
        password !== adminEmail,
        "bootstrap password must differ from the administrator email",
      );
      assert.ok(
        password !== authSecret,
        "bootstrap password must differ from the authentication secret",
      );
      const confirmed = parseLogEvents(bootstrapped.stdout).find(
        (event) => event.event === "installation.bootstrapped",
      );
      assert.ok(confirmed);
      assert.ok(
        text(confirmed.servicePrincipalId).startsWith("spn_"),
        "invalid bootstrap principal ID",
      );
      assert.ok(
        serviceKey.startsWith("occ_") &&
          serviceKey.length > "occ_".length &&
          !/[^!-~]/.test(serviceKey),
        "invalid bootstrap service-key format",
      );
      assert.equal(text(confirmed.installationId).startsWith("ins_"), true);
      assert.equal(
        bootstrapped.stdout.includes(password),
        false,
        "stdout must not contain password",
      );
      assert.equal(
        bootstrapped.stdout.includes(serviceKey),
        false,
        "stdout must not contain service key",
      );
      assert.equal(
        bootstrapped.stderr.includes(password),
        false,
        "stderr must not contain password",
      );
      assert.equal(
        bootstrapped.stderr.includes(serviceKey),
        false,
        "stderr must not contain service key",
      );

      async function assertBootstrapInputsUnchanged() {
        // Compare without including either credential in a test failure.
        assert.ok(
          (await readFile(passwordFile, "utf8")) === password,
          "bootstrap password input changed",
        );
        assert.ok(
          (await readFile(serviceKeyFile, "utf8")) === serviceKey,
          "bootstrap key input changed",
        );
      }

      // Helm upgrades and Job retries must not rotate the bootstrap credential.
      await runSuccessfulBootstrap(environment, "installation.already-bootstrapped");
      assert.deepEqual(await defaultNamespaceRows(pool), defaultNamespace);
      await assertBootstrapInputsUnchanged();
      const existingOnlyEnvironment: NodeJS.ProcessEnv = { ...environment };
      delete existingOnlyEnvironment.OCC_BOOTSTRAP_INSTALLATION_NAME;
      delete existingOnlyEnvironment.OCC_BOOTSTRAP_ADMIN_PASSWORD_INPUT_FILE;
      delete existingOnlyEnvironment.OCC_BOOTSTRAP_SERVICE_KEY_INPUT_FILE;
      await runSuccessfulBootstrap(existingOnlyEnvironment, "installation.already-bootstrapped");
      assert.deepEqual(await defaultNamespaceRows(pool), defaultNamespace);
      await assertBootstrapInputsUnchanged();

      // A different configured administrator must not silently adopt the existing Installation.
      const administratorMismatch = await run(
        process.execPath,
        ["scripts/bootstrap-installation.mjs"],
        {
          cwd: repository,
          env: { ...environment, OCC_BOOTSTRAP_ADMIN_EMAIL: "different-admin@example.test" },
        },
      ).then(
        () => undefined,
        (error: unknown) => error,
      );
      assert.ok(administratorMismatch instanceof Error);
      const administratorStderr = text(record(administratorMismatch).stderr);
      const bootstrapFailure = parseLogEvents(administratorStderr).find(
        (line) => line.event === "installation.bootstrap-failed",
      );
      assert.ok(bootstrapFailure, "bootstrap refusal must emit its failure event");
      assert.ok(
        bootstrapFailure.severity === "ERROR" &&
          bootstrapFailure.service === "occ-bootstrap" &&
          bootstrapFailure.code === "BOOTSTRAP_FAILED",
        "bootstrap refusal must identify its service, severity, and failure code",
      );

      const rejectedAdministrator = await pool.query<Record<string, unknown>>(
        'SELECT id FROM occ."user" WHERE email = $1',
        ["different-admin@example.test"],
      );
      assert.equal(rejectedAdministrator.rowCount, 0);

      // Verify persisted Better Auth ownership, the real IAM Principal, and bootstrap audit evidence.
      const installation = await pool.query<Record<string, unknown>>(
        "SELECT id, count(*) OVER()::integer AS count FROM occ.installation",
      );
      assert.equal(installation.rows.length, 1);
      assert.equal(row(installation).count, 1);
      assert.ok(
        confirmed.installationId === recordId(row(installation)),
        "bootstrap service key must belong to the installed Installation",
      );
      const user = await pool.query<Record<string, unknown>>(
        `SELECT id, email, email_verified
         FROM occ."user" WHERE email = $1`,
        [adminEmail],
      );
      assert.equal(user.rows.length, 1);
      assert.equal(row(user).email_verified, true);
      const account = await pool.query<Record<string, unknown>>(
        `SELECT provider_id, account_id, password
         FROM occ.account WHERE user_id = $1`,
        [recordId(row(user))],
      );
      assert.equal(account.rows.length, 1);
      assert.equal(row(account).provider_id, "credential");
      assert.equal(row(account).account_id, recordId(row(user)));
      assert.equal(typeof row(account).password, "string");
      assert.ok(row(account).password !== password, "bootstrap password was stored in plaintext");
      const identity = await pool.query<Record<string, unknown>>(
        "SELECT id, kind, issuer, subject FROM occ.iam_identities WHERE subject = $1",
        [recordId(row(user))],
      );
      assert.equal(identity.rows.length, 1);
      assert.equal(row(identity).kind, "principal");
      assert.match(text(row(identity).issuer), /^occ:installation:/);
      const audit = await pool.query<Record<string, unknown>>(
        "SELECT kind, actor_id FROM occ.audit_events WHERE kind = 'bootstrap' AND actor_id = $1",
        [recordId(row(identity))],
      );
      assert.deepEqual(audit.rows, [{ kind: "bootstrap", actor_id: recordId(row(identity)) }]);
      const bootstrapServicePrincipal = await pool.query<Record<string, unknown>>(
        `SELECT identity.id, binding.role_id
         FROM occ.iam_identities identity
         JOIN occ.iam_access_bindings binding ON binding.identity_subject_id = identity.id
         WHERE identity.id = $1
           AND identity.kind = 'service_principal'
           AND identity.namespace_id IS NULL
           AND identity.agent_id IS NULL`,
        [confirmed.servicePrincipalId],
      );
      assert.equal(bootstrapServicePrincipal.rowCount, 1);
      const humanBinding = await pool.query<Record<string, unknown>>(
        `SELECT role_id FROM occ.iam_access_bindings WHERE identity_subject_id = $1`,
        [recordId(row(identity))],
      );
      assert.equal(text(row(bootstrapServicePrincipal).role_id), text(row(humanBinding).role_id));
      const storedServiceKey = await pool.query<Record<string, unknown>>(
        `SELECT key, reference_id, name, metadata
         FROM occ.apikey WHERE id = $1`,
        [text(confirmed.serviceKeyId)],
      );
      assert.equal(storedServiceKey.rowCount, 1);
      assert.ok(
        row(storedServiceKey).key !== serviceKey,
        "bootstrap service key was stored in plaintext",
      );
      assert.ok(
        row(storedServiceKey).reference_id === confirmed.servicePrincipalId,
        "stored bootstrap service key must belong to the bootstrap principal",
      );
      assert.ok(
        row(storedServiceKey).name === "bootstrap-admin",
        "incorrect stored bootstrap service-key name",
      );
      assert.ok(
        isDeepStrictEqual(
          parsePrivateJson(
            text(row(storedServiceKey).metadata),
            "stored bootstrap service-key metadata",
          ),
          {
            installationId: recordId(row(installation)),
          },
        ),
        "stored bootstrap service-key metadata must identify only its Installation",
      );
      const leakedAudit = await pool.query<Record<string, unknown>>(
        `SELECT count(*)::integer AS count
         FROM occ.audit_events
         WHERE details::text LIKE $1 OR details::text LIKE $2 OR details::text LIKE $3`,
        [`%${password}%`, `%${row(account).password}%`, `%${serviceKey}%`],
      );
      assert.equal(row(leakedAudit).count, 0);

      // The application role cannot gain schema ownership through authentication or bootstrap.
      const privileges = await pool.query<Record<string, unknown>>(
        "SELECT has_schema_privilege(current_user, 'occ', 'CREATE') AS can_create_schema",
      );
      assert.equal(row(privileges).can_create_schema, false);

      await t.test(
        "invalid production auth leaves configured IAM policy and audit unchanged",
        async () => {
          assert.ok(pool);
          const roleName = "startup-namespace-reader";
          const groupName = "startup-readers";
          const iam = {
            roles: [{ id: roleName, permissions: ["namespace:read"] }],
            defaultUserGroups: [],
            roleBindings: [{ group: groupName, role: roleName, scope: "installation" }],
          };
          const before = await iamPolicySnapshot(pool);
          const config = {
            mode: "production" as const,
            host: "127.0.0.1",
            databaseUrl,
            authBaseURL,
            nativeAdmin,
          };
          // The existing Installation has no such policy. A refused restart must not
          // commit it for other API or worker processes sharing this database.
          await assert.rejects(
            composeProduction({
              ...config,
              authSecret: "insecure",
              drivers: await productionDrivers({ iam }),
            }),
            /OCC_AUTH_SECRET/,
          );
          assert.deepEqual(
            await iamPolicySnapshot(pool),
            before,
            "refused startup must preserve every IAM row and IAM mutation audit record",
          );

          // The same admitted configuration must still apply through the locked writer.
          const validSecret = randomBytes(32).toString("base64url");
          const started = await composeProduction({
            ...config,
            authSecret: validSecret,
            drivers: await productionDrivers({ iam }),
          });
          await started.close();
          const roleId = `role_config_${roleName}`;
          const groupId = `group_config_${groupName}`;
          const appliedRole = await pool.query<{ permissions: unknown }>(
            "SELECT permissions FROM occ.iam_roles WHERE id = $1",
            [roleId],
          );
          assert.deepEqual(appliedRole.rows, [
            { permissions: [{ action: "read", resourceKind: "namespace" }] },
          ]);
          const appliedBinding = await pool.query<{ group_subject_id: string; role_id: string }>(
            "SELECT group_subject_id, role_id FROM occ.iam_access_bindings WHERE group_subject_id = $1 AND role_id = $2",
            [groupId, roleId],
          );
          assert.deepEqual(appliedBinding.rows, [{ group_subject_id: groupId, role_id: roleId }]);
          const policyAudit = await pool.query<{ action: string }>(
            `SELECT action FROM occ.audit_events
           WHERE details->>'reason' = 'installation_configuration'
             AND (details->>'roleId' = $1 OR details->>'groupId' = $2)
           ORDER BY action`,
            [roleId, groupId],
          );
          assert.deepEqual(
            policyAudit.rows.map(({ action }) => action),
            [
              "openclaw.iam.access_bindings.create",
              "openclaw.iam.groups.create",
              "openclaw.iam.roles.create",
            ],
          );
          const applied = await iamPolicySnapshot(pool);
          assert.notEqual(applied.policy, before.policy);
          assert.notEqual(applied.audit, before.audit);
          const restarted = await composeProduction({
            ...config,
            authSecret: validSecret,
            drivers: await productionDrivers({ iam }),
          });
          await restarted.close();
          assert.deepEqual(
            await iamPolicySnapshot(pool),
            applied,
            "unchanged restart must not rewrite IAM policy",
          );
        },
      );

      await t.test("the first restart must preserve migrated Agent chat grants", async () => {
        assert.ok(pool);
        const restart = async (options: DriverOptions) => {
          const started = await composeProduction({
            mode: "production",
            host: "127.0.0.1",
            databaseUrl,
            authSecret,
            authBaseURL,
            nativeAdmin,
            drivers: await productionDrivers(options),
          });
          await started.close();
        };
        const reader = { id: "chat-reader", permissions: ["agent:read"] };
        const owner = { id: "chat-owner", permissions: ["agent:operate"] };
        const previous = {
          roles: [reader, owner],
          ownerRole: owner.id,
          defaultUserGroups: ["chat-readers"],
          roleBindings: [{ group: "chat-readers", role: reader.id, scope: "installation" }],
        };
        const converted = {
          ...previous,
          roles: [reader, { ...owner, permissions: ["agent:operate", "agent:interact"] }],
        };

        // Start at the state after SQL commit and before the first upgraded API starts.
        await restart({ iam: converted });
        await pool.query("UPDATE occ.installation SET agent_interact_pending = true");
        const migrated = await iamPolicySnapshot(pool);
        for (const candidate of [
          { iam: previous },
          {},
          { iam: { ...converted, defaultUserGroups: ["chat-readers", "extra"] } },
          { iam: { ...converted, roleBindings: [] } },
        ]) {
          await assert.rejects(restart(candidate), /differ from the migrated policy/);
          assert.deepEqual(await iamPolicySnapshot(pool), migrated);
        }
        await restart({ iam: converted });
        assert.deepEqual(await iamPolicySnapshot(pool), migrated);

        // Once the correct file has been admitted, an operator can remove chat alone.
        await restart({ iam: previous });
        await restart({ iam: previous });
        const role = await pool.query<{ permissions: unknown }>(
          "SELECT permissions FROM occ.iam_roles WHERE id = $1",
          [`role_config_${owner.id}`],
        );
        assert.deepEqual(role.rows, [
          { permissions: [{ action: "operate", resourceKind: "agent" }] },
        ]);
      });

      // Exercise both API builders against PostgreSQL while failures at owned Driver seams
      // verify that shutdown and failed startup still release later owners.
      for (const [mode, failure] of [
        ["production", "shutdown"],
        ["development", "shutdown"],
        ["production", "routes"],
      ] as const) {
        await t.test(`${mode} cleanup after ${failure} failure`, async () => {
          const events: string[] = [];
          const first = mode === "production" ? 0 : new Error("first cleanup failure");
          const startup = new Error("original startup failure");
          const runtime = withCredentialDeliveryRegistration(
            await productionDrivers(),
            async () => {
              events.push("driver");
              throw first;
            },
          );
          const closePool: (this: Pool) => Promise<void> = Pool.prototype.end;
          const observePool = t.mock.method(Pool.prototype, "end", function (this: Pool) {
            events.push(this.options.max === 1 ? "audit pool" : "application pool");
            return closePool.call(this);
          });
          const config = {
            host: "127.0.0.1",
            databaseUrl,
            authSecret,
            authBaseURL,
            nativeAdmin,
          } satisfies Omit<Parameters<typeof composePostgresDevelopment>[0], "mode">;
          const build = () =>
            mode === "production"
              ? composeProduction({
                  ...config,
                  mode,
                  drivers: runtime,
                  onStartupPhase(phase: ProductionStartupPhase) {
                    if (failure === "routes" && phase === "routes") {
                      throw startup;
                    }
                  },
                })
              : composePostgresDevelopment({ ...config, mode }, runtime);
          try {
            if (failure === "shutdown") {
              const instance = await build();
              await assert.rejects(
                () => instance.close(),
                (error) =>
                  first === 0
                    ? error instanceof Error &&
                      error.message === "Resource cleanup failed." &&
                      error.cause === first
                    : error === first,
              );
            } else {
              await assert.rejects(build, (error) => error === startup);
            }
            assert.deepEqual(events, ["driver", "audit pool", "application pool"]);
            assert.equal(observePool.mock.callCount(), 2);
          } finally {
            observePool.mock.restore();
          }
        });
      }

      // The worker owns its credential delivery registration and its pool. A Driver that fails to close
      // must not strand the worker's PostgreSQL connections at shutdown.
      await t.test(
        "worker stop closes its pool after a credential delivery Driver close failure",
        async () => {
          const driverFailure = new Error("credential delivery Driver cleanup failure");
          const runtime = withCredentialDeliveryRegistration(
            await productionDrivers(),
            async () => {
              throw driverFailure;
            },
          );
          const workerPool = new Pool({ connectionString: databaseUrl });
          const worker = createControllerWorker({
            pool: workerPool,
            mode: "production",
            drivers: runtime,
            pollIntervalMs: 20,
            emit: () => {},
          });
          try {
            await worker.start();
            await assert.rejects(worker.stop(), (error) => error === driverFailure);
            assert.equal(
              workerPool.ended,
              true,
              "the worker pool must close after the Driver fails",
            );
          } finally {
            if (!workerPool.ended) {
              await workerPool.end();
            }
          }
        },
      );

      await t.test("API listen failure survives completed PostgreSQL cleanup", async (t) => {
        const port = await listen(t, createServer());
        // These constructors need settings; no Docker operation runs during this startup.
        setEnvironment(t, {
          OCC_DOCKER_RUNTIME_IMAGE: "unused-startup-fixture",
          OCC_DEVELOPMENT_CONFIGURATION_ROOT: passwordDirectory,
        });
        const signals = ["SIGINT", "SIGTERM"];
        const previous = new Set(signals.flatMap((signal) => process.listeners(signal)));
        t.after(() => {
          for (const signal of signals) {
            for (const listener of process.listeners(signal)) {
              if (!previous.has(listener)) {
                process.removeListener(signal, listener);
              }
            }
          }
        });
        const close = PostgresPlatformState.prototype.close;
        const cleanupError = new Error("unrelated PostgreSQL cleanup error");
        let completed = false;
        const mockedClose = t.mock.method(
          PostgresPlatformState.prototype,
          "close",
          async function (this: PostgresPlatformState) {
            await delay(0);
            await close.call(this);
            completed = true;
            throw cleanupError;
          },
        );
        await assert.rejects(
          startApi({
            NODE_ENV: "development",
            OCC_DATABASE_URL: databaseUrl,
            OCC_HOST: "127.0.0.1",
            OCC_PORT: String(port),
            OCC_AUTH_SECRET: authSecret,
            OCC_AUTH_BASE_URL: authBaseURL,
            OCC_AGENT_NATIVE_ADMIN_DOMAIN: nativeAdmin.domain,
          }),
          (error) => error !== cleanupError && record(error).code === "EADDRINUSE",
        );
        assert.equal(mockedClose.mock.callCount(), 1);
        assert.equal(completed, true, "startup must await the real pool close");
      });

      const apiLog = memoryLog();
      const startupPhases: { phase: ProductionStartupPhase; durationMs: number }[] = [];
      const startupDrivers = await productionDrivers({
        includeDefaults: true,
        configurationRoot: join(passwordDirectory, "configurations"),
      });
      app = await composeProduction({
        mode: "production",
        host: "127.0.0.1",
        databaseUrl,
        authSecret,
        authBaseURL,
        nativeAdmin,
        onStartupPhase: (phase: ProductionStartupPhase, durationMs: number) =>
          startupPhases.push({ phase, durationMs }),
        drivers: startupDrivers,
        logger: apiLog.logger,
      });
      assert.deepEqual(
        records(apiLog.lines)
          .filter(({ event }) => event === "compute.preflight-warning")
          .map(({ event, severity, computeDriverId, code, message }) => ({
            event,
            severity,
            computeDriverId,
            code,
            message,
          })),
        [
          {
            event: "compute.preflight-warning",
            severity: "WARN",
            computeDriverId: "compute-production-wireup",
            code: "KUBERNETES_VERSION_BELOW_MINIMUM",
            message: "Kubernetes 1.34.12 is below the supported minimum 1.35.0.",
          },
        ],
        "production API composition must emit the Compute warning and continue startup",
      );
      // The API's `listening` line reports these, so an operator can see which phase was slow.
      assert.deepEqual(
        startupPhases.map(({ phase }) => phase),
        ["database", "identity", "computePreflight", "authentication", "controller", "routes"],
      );
      assert.ok(startupPhases.every(({ durationMs }) => Number.isSafeInteger(durationMs)));
      endpoint = await app.listen({ port: 0, host: "127.0.0.1" });

      await assert.rejects(
        signInWithEmailPassword({
          origin: endpoint,
          path: "/api/auth/sign-in/email",
          email: adminEmail,
          password: `${password}-wrong`,
        }),
        /HTTP 401/,
      );
      const session = await signInWithEmailPassword({
        origin: endpoint,
        path: "/api/auth/sign-in/email",
        email: adminEmail,
        password,
      });
      assert.ok(
        /(?:^|; )__Secure-openclaw_occ_shared\.session_token=/.test(session.cookie),
        "sign-in must set the secure session cookie",
      );
      assert.ok(
        /Domain=oce\.localhost/i.test(session.setCookie.join("\n")),
        "incorrect session cookie domain",
      );

      const anonymousSession = await fetch(`${endpoint}/api/auth/session`);
      assert.equal(anonymousSession.status, 200);
      assert.ok(
        record(parsePrivateJson(await anonymousSession.text(), "anonymous session response"))
          .data === null,
        "anonymous session response must have no session data",
      );

      // The optional session endpoint must never turn its HttpOnly cookie into a readable bearer token.
      const sessionResponse = await fetch(`${endpoint}/api/auth/session`, {
        headers: authenticatedHeaders(session),
      });
      assert.equal(sessionResponse.status, 200);
      const visibleSession = await sessionResponse.text();
      const activeSession = await pool.query<Record<string, unknown>>(
        "SELECT token FROM occ.session WHERE user_id = $1",
        [recordId(row(user))],
      );
      assert.equal(activeSession.rows.length, 1);
      assert.ok(
        !/token|password|credential/i.test(visibleSession),
        "session response exposed credential fields",
      );
      assert.equal(visibleSession.includes(text(row(activeSession).token)), false);
      assert.equal(visibleSession.includes(session.cookie), false);

      const authorized = await fetch(`${endpoint}/installation`, {
        headers: authenticatedHeaders(session),
      });
      assert.equal(authorized.status, 200);
      async function assertBootstrapInstallationResponse(response: Response) {
        const payload = record(parsePrivateJson(await response.text(), "installation response"));
        assert.ok(
          recordId(payload.data) === recordId(row(installation)),
          "credential must authorize the bootstrapped Installation",
        );
      }
      await assertBootstrapInstallationResponse(authorized);
      // Production requires an explicit opt-in before it records these HTTP events.
      const defaultAudit = await pool.query(
        "SELECT id FROM occ.audit_events WHERE kind = 'api_request'",
      );
      assert.equal(defaultAudit.rowCount, 0);
      function requestWithBootstrapKey(path: "/installation" | "/namespaces", init: RequestInit) {
        // The credential belongs only to this disposable loopback Controller.
        const address = new URL(endpoint);
        assert.equal(address.protocol, "http:");
        assert.equal(address.hostname, "127.0.0.1");
        const headers = new Headers(init.headers);
        headers.set("x-api-key", serviceKey);
        return fetchLoopback(new URL(path, address).href, {
          ...init,
          headers,
          signal: AbortSignal.timeout(5000),
        });
      }
      const serviceAuthorized = await requestWithBootstrapKey("/installation", { method: "GET" });
      assert.equal(serviceAuthorized.status, 200);
      await assertBootstrapInstallationResponse(serviceAuthorized);

      // Prove all production ServiceAccount grants through the real cookie-authenticated HTTP boundary.
      const request: Request = async (method, path, payload, caller = session) => {
        const response = await fetch(`${endpoint}${path}`, {
          method,
          headers: authenticatedHeaders(caller, {
            // Browser mutations use the configured HTTPS origin over private loopback transport.
            origin: authBaseURL,
            ...(payload === undefined ? {} : { "content-type": "application/json" }),
          }),
          ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
        });
        return {
          status: response.status,
          ...(response.status === 204
            ? {}
            : {
                data: record(parsePrivateJson(await response.text(), "Controller response")).data,
              }),
        };
      };

      const presetPath = `/namespaces/${defaultNamespaceId}/presets`;
      const defaults = await request("GET", presetPath);
      assert.equal(defaults.status, 200);
      assert.deepEqual(
        records(defaults.data)
          .map((preset) => preset.name)
          .sort(),
        ["Standard Codex", "Standard OpenClaw", "default-codex"],
      );
      // The list returns summaries; the exact read carries each template.
      const exactPreset = async (summary: Record<string, unknown> | undefined) =>
        summary && record((await request("GET", `${presetPath}/${recordId(summary)}`)).data);
      const copied = await exactPreset(
        records(defaults.data).find((preset) => preset.name === "Standard Codex"),
      );
      const copiedOpenClaw = await exactPreset(
        records(defaults.data).find((preset) => preset.name === "Standard OpenClaw"),
      );
      assert.ok(copied, "missing Standard Codex");
      assert.ok(copiedOpenClaw, "missing Standard OpenClaw");
      const worker = createControllerWorker({
        pool: new Pool({ connectionString: databaseUrl }),
        mode: "production",
        drivers: await productionDrivers(),
        pollIntervalMs: 20,
        emit: () => {},
      });
      try {
        await worker.start();
        await waitUntil(
          "the default Namespace to become ready",
          async () =>
            record((await request("GET", `/namespaces/${defaultNamespaceId}`)).data).status ===
            "ready",
        );
      } finally {
        await worker.stop();
      }
      // Production composition must retain the same contract-sized route budget as development.
      const workspaceContent = (
        "# Workspace guidance\n" + "Routine fixture instructions.\n".repeat(600)
      ).slice(0, 16 * 1024);
      const workspaceTemplate = {
        agent: {
          initialWorkspaceFiles: Object.fromEntries(
            ["AGENTS.md", "SOUL.md", "IDENTITY.md", "USER.md"].map((name) => [
              name,
              workspaceContent,
            ]),
          ),
        },
      };
      const largePreset = await request("POST", presetPath, {
        name: "Full workspace",
        template: workspaceTemplate,
      });
      assert.equal(largePreset.status, 201);
      const replacedPreset = await request("PATCH", `${presetPath}/${recordId(largePreset.data)}`, {
        name: "Full workspace updated",
        template: workspaceTemplate,
      });
      assert.equal(replacedPreset.status, 200);
      assert.deepEqual(
        record((await request("GET", `${presetPath}/${recordId(largePreset.data)}`)).data).template,
        workspaceTemplate,
      );
      assert.equal(
        (await request("DELETE", `${presetPath}/${recordId(largePreset.data)}`)).status,
        204,
      );

      const customized = await request("PATCH", `${presetPath}/${recordId(copied)}`, {
        template: { agent: { name: "Kept across restart" } },
      });
      assert.equal(customized.status, 200);
      // Roll Standard OpenClaw back to an earlier shipped version, as a Namespace seeded
      // by that release holds it. The restart below must refresh it in place.
      // The loader represents archived templates in the format the database upgrade preserves.
      const archivedPreset = (file: string, version: string) => {
        const preset = startupDrivers.bundledPresetVersions?.find(
          (entry) => entry.file === file && entry.version === version,
        );
        assert.ok(preset);
        return preset;
      };
      const earlierOpenClaw = archivedPreset("standard-openclaw.json", "ed4bae5153f86b94");
      const rolledBack = await request("PATCH", `${presetPath}/${recordId(copiedOpenClaw)}`, {
        template: earlierOpenClaw.template,
      });
      assert.equal(rolledBack.status, 200);
      assert.notDeepEqual(record(rolledBack.data).template, copiedOpenClaw.template);
      const restart = async (
        drivers: DriverOptions,
        logger?: ReturnType<typeof memoryLog>["logger"],
        controlPlaneAuditEnabled = false,
      ) => {
        assert.ok(app);
        await app.close();
        app = await composeProduction({
          mode: "production",
          host: "127.0.0.1",
          databaseUrl,
          authSecret,
          authBaseURL,
          nativeAdmin,
          controlPlaneAuditEnabled,
          drivers: await productionDrivers({
            ...drivers,
            configurationRoot: join(passwordDirectory, "configurations"),
          }),
          ...(logger === undefined ? {} : { logger }),
        });
        endpoint = await app.listen({ port: 0, host: "127.0.0.1" });
      };
      const readOpenClaw = async () =>
        (await request("GET", `${presetPath}/${recordId(copiedOpenClaw)}`)).data;
      // The same file seeded through presets.files, with includeDefaults off, is never refreshed.
      await restart({
        includeDefaults: false,
        files: [
          fileURLToPath(new URL("../../deploy/presets/standard-openclaw.json", import.meta.url)),
        ],
      });
      assert.deepEqual(await readOpenClaw(), rolledBack.data);
      await restart({ includeDefaults: true });
      const afterRestart = await request("GET", presetPath);
      assert.deepEqual(
        records(afterRestart.data)
          .map((preset) => preset.name)
          .sort(),
        ["Standard Codex", "Standard OpenClaw", "default-codex"],
      );
      assert.deepEqual(
        await exactPreset(
          records(afterRestart.data).find((preset) => preset.name === "Standard Codex"),
        ),
        customized.data,
      );
      // Refreshed from the stored JSONB: same ID, current template. The edit above stays.
      assert.deepEqual(
        await exactPreset(
          records(afterRestart.data).find((preset) => preset.name === "Standard OpenClaw"),
        ),
        copiedOpenClaw,
      );
      // A Restriction freezing the Namespace's Presets keeps an earlier copy, and startup
      // only warns. It stays for the rest of this test, which never updates these Presets.
      const refrozen = await request("PATCH", `${presetPath}/${recordId(copiedOpenClaw)}`, {
        template: earlierOpenClaw.template,
      });
      assert.equal(refrozen.status, 200);
      const freezeId = `freeze-presets-${randomUUID()}`;
      await pool.query<Record<string, unknown>>(
        "INSERT INTO occ.iam_restrictions (id, namespace_id, action, resource_kind) VALUES ($1, $2, 'update', 'preset')",
        [freezeId, defaultNamespaceId],
      );
      const skippedRefreshes = ({ lines }: ReturnType<typeof memoryLog>) =>
        records(lines)
          .filter(({ event }) => event === "presets.default-refresh-skipped")
          .map(({ severity, namespaceId, presetId, presetName, reason, restrictionIds }) => ({
            severity,
            namespaceId,
            presetId,
            presetName,
            reason,
            restrictionIds,
          }));
      const frozenWarning = [
        {
          severity: "WARN",
          namespaceId: defaultNamespaceId,
          presetId: copiedOpenClaw.id,
          presetName: "Standard OpenClaw",
          reason: "An applicable Restriction denies the exact action and resource.",
          restrictionIds: [freezeId],
        },
      ];
      const frozenLog = memoryLog();
      await restart({ includeDefaults: true }, frozenLog.logger);
      assert.deepEqual(await readOpenClaw(), refrozen.data);
      assert.deepEqual(skippedRefreshes(frozenLog), frozenWarning);
      // Development PostgreSQL startup passes the same warning to its logger.
      const developmentLog = memoryLog();
      const developmentRuntime = {
        ...(await productionDrivers({
          includeDefaults: true,
          configurationRoot: join(passwordDirectory, "configurations"),
        })),
      };
      const factory = t.mock.method(OpenClawController, "forInstallation");
      let development: Awaited<ReturnType<typeof composePostgresDevelopment>> | undefined;
      try {
        development = await composePostgresDevelopment(
          {
            mode: "development",
            host: "127.0.0.1",
            databaseUrl,
            authSecret,
            authBaseURL,
            nativeAdmin,
            logger: developmentLog.logger,
          },
          developmentRuntime,
        );
        assert.equal(factory.mock.callCount(), 1);
        const factoryCall = factory.mock.calls[0];
        assert.ok(factoryCall);
        const [persistedInstallation, controllerOptions] = factoryCall.arguments;
        assert.equal(persistedInstallation.id, recordId(row(installation)));
        assert.ok(controllerOptions.state instanceof PostgresPlatformState);
      } finally {
        factory.mock.restore();
        await development?.close();
      }
      assert.deepEqual(await readOpenClaw(), refrozen.data);
      assert.deepEqual(skippedRefreshes(developmentLog), frozenWarning);
      // An operator file named like a bundled default (default-codex was bundled after
      // operators could already use the name) replaces it: startup warns instead of stopping.
      const operatorCodexPath = join(passwordDirectory, "operator-default-codex.json");
      const operatorCodexTemplate = {
        agent: { name: "Operator Codex", executionMode: "dedicated" },
      };
      await writeFile(
        operatorCodexPath,
        JSON.stringify({ name: "default-codex", template: operatorCodexTemplate }),
      );
      const bundledCodexCopy = async () =>
        exactPreset(
          records((await request("GET", presetPath)).data).find(
            (preset) => preset.name === "default-codex",
          ),
        );
      const seededCodex = await bundledCodexCopy();
      const shadowLog = memoryLog();
      await restart({ includeDefaults: true, files: [operatorCodexPath] }, shadowLog.logger);
      // The copy seeded earlier from the bundled template stays as it was.
      assert.deepEqual(await bundledCodexCopy(), seededCodex);
      assert.deepEqual(
        records(shadowLog.lines)
          .filter(({ event }) => event === "presets.bundled-default-shadowed")
          .map(({ severity, presetName, presetFile }) => ({ severity, presetName, presetFile })),
        [{ severity: "WARN", presetName: "default-codex", presetFile: operatorCodexPath }],
      );
      const newNamespace = await request("POST", "/namespaces", {
        name: "Preset startup namespace",
      });
      assert.equal(newNamespace.status, 201);
      const newPresets = await request("GET", `/namespaces/${recordId(newNamespace.data)}/presets`);
      assert.deepEqual(
        records(newPresets.data)
          .map((preset) => preset.name)
          .sort(),
        ["Standard Codex", "Standard OpenClaw", "default-codex"],
      );
      // A new Namespace receives the operator's template, not the bundled one. The list
      // returns summaries, so read the exact Preset for its template.
      const newCodex = records(newPresets.data).find((preset) => preset.name === "default-codex");
      assert.ok(newCodex);
      const newCodexPreset = await request(
        "GET",
        `/namespaces/${recordId(newNamespace.data)}/presets/${recordId(newCodex)}`,
      );
      assert.equal(
        record(record(record(newCodexPreset.data).template).agent).name,
        operatorCodexTemplate.agent.name,
      );
      assert.notEqual(
        recordId(records(newPresets.data).find((preset) => preset.name === "Standard Codex")),
        copied.id,
      );
      assert.notEqual(
        recordId(records(newPresets.data).find((preset) => preset.name === "Standard OpenClaw")),
        copiedOpenClaw.id,
      );
      // An earlier release seeded this default under a name the bundle no longer ships.
      // The Namespace is still provisioning, so write the row as that seeding did.
      const earlierCodex = archivedPreset("standard-codex.json", "a07d1e2070d95c99");
      await pool.query<Record<string, unknown>>(
        "INSERT INTO occ.presets (id, namespace_id, name, template, created_at) VALUES ($1, $2, $3, $4, now())",
        [
          `pre_${randomUUID()}`,
          recordId(newNamespace.data),
          earlierCodex.name,
          JSON.stringify(
            normalizePresetTemplate(earlierCodex.template, recordId(newNamespace.data)),
          ),
        ],
      );
      // Only unmodified seeded defaults remain, so deletion removes them with the Namespace.
      const deletedNamespace = await request(
        "DELETE",
        `/namespaces/${recordId(newNamespace.data)}`,
      );
      assert.equal(deletedNamespace.status, 202);
      assert.equal(record(deletedNamespace.data).status, "deleting");
      const remainingPresets = await pool.query<Record<string, unknown>>(
        "SELECT id FROM occ.presets WHERE namespace_id = $1",
        [recordId(newNamespace.data)],
      );
      assert.deepEqual(remainingPresets.rows, []);

      const defaultConfiguration = await request(
        "POST",
        `/namespaces/${defaultNamespaceId}/configurations`,
        {
          kind: "agent",
          values: { model: "preserved-default" },
        },
      );
      assert.equal(defaultConfiguration.status, 201);
      const defaultAgent = await request("POST", `/namespaces/${defaultNamespaceId}/agents`, {
        name: `default-agent-${randomUUID()}`,
        configurationId: recordId(defaultConfiguration.data),
      });
      assert.equal(defaultAgent.status, 201);
      const persistedDefaultNamespace = await request("GET", `/namespaces/${defaultNamespaceId}`);
      assert.equal(persistedDefaultNamespace.status, 200);
      const persistedDefaultConfiguration = await request(
        "GET",
        `/namespaces/${defaultNamespaceId}/configurations/${recordId(defaultConfiguration.data)}`,
      );
      assert.equal(persistedDefaultConfiguration.status, 200);
      assert.deepEqual(record(persistedDefaultConfiguration.data).values, {
        model: "preserved-default",
      });
      const persistedDefaultAgent = await request(
        "GET",
        `/namespaces/${defaultNamespaceId}/agents/${recordId(defaultAgent.data)}`,
      );
      assert.equal(persistedDefaultAgent.status, 200);
      assert.equal(
        record(persistedDefaultAgent.data).configurationId,
        recordId(defaultConfiguration.data),
      );
      await runSuccessfulBootstrap(existingOnlyEnvironment, "installation.already-bootstrapped");
      assert.deepEqual(
        await defaultNamespaceRows(pool),
        defaultNamespace.map((namespace) => ({ ...namespace, status: "ready" })),
      );
      assert.deepEqual(
        await request("GET", `/namespaces/${defaultNamespaceId}`),
        persistedDefaultNamespace,
      );
      assert.deepEqual(
        await request(
          "GET",
          `/namespaces/${defaultNamespaceId}/configurations/${recordId(defaultConfiguration.data)}`,
        ),
        persistedDefaultConfiguration,
      );
      assert.deepEqual(
        await request(
          "GET",
          `/namespaces/${defaultNamespaceId}/agents/${recordId(defaultAgent.data)}`,
        ),
        persistedDefaultAgent,
      );

      const namespace = await request("POST", "/namespaces", {
        name: `production-service-account-${randomUUID()}`,
      });
      assert.equal(namespace.status, 201);
      const accountsPath = `/namespaces/${recordId(namespace.data)}/service-accounts`;
      const createdAccount = await request("POST", accountsPath, {
        name: "production-model-provider",
      });
      assert.equal(createdAccount.status, 201);
      const accountPath = `${accountsPath}/${recordId(createdAccount.data)}`;
      assert.deepEqual((await request("GET", accountPath)).data, createdAccount.data);
      // The administrator passes both issuance grants. This installation has no issuer.
      assert.equal((await request("POST", `${accountPath}/credentials`, {})).status, 409);
      assert.equal((await request("DELETE", accountPath)).status, 204);
      assert.equal((await request("GET", accountPath)).status, 404);
      const serviceNamespace = await requestWithBootstrapKey("/namespaces", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: `bootstrap-admin-key-${randomUUID()}` }),
      });
      assert.equal(serviceNamespace.status, 201);

      const bearer = await fetch(`${endpoint}/installation`, {
        headers: { authorization: "Bearer no-longer-supported" },
      });
      assert.equal(bearer.status, 401);

      const publicSignup = await fetch(`${endpoint}/api/auth/sign-up/email`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "public@example.test",
          password: "public-signup-disabled",
          name: "Public",
        }),
      });
      assert.equal(publicSignup.status, 404);

      await t.test(
        "persisted sharing follows real cookie sessions across restart and revocation",
        async (sharingTest) => {
          assert.ok(pool);
          await runSharingCases(sharingTest, {
            pool,
            request,
            signInWithEmailPassword,
            productionDrivers,
            apiLog,
            databaseUrl,
            authSecret,
            authBaseURL,
            nativeAdmin,
            adminEmail,
            password,
            namespaceId: defaultNamespaceId,
            agentId: recordId(defaultAgent.data),
            configurationId: recordId(defaultConfiguration.data),
            get app() {
              assert.ok(app);
              return app;
            },
            set app(value) {
              app = value;
            },
            get endpoint() {
              return endpoint;
            },
            set endpoint(value) {
              endpoint = value;
            },
          });
        },
      );
      await restart({ includeDefaults: true }, apiLog.logger, true);
      const optedIn = await fetch(`${endpoint}/namespaces/${defaultNamespaceId}`, {
        headers: authenticatedHeaders(session),
      });
      assert.equal(optedIn.status, 200);
      const optedInBody = record(parsePrivateJson(await optedIn.text(), "Namespace response"));
      assert.equal(recordId(optedInBody.data), defaultNamespaceId);
      const requestId = optedIn.headers.get("x-request-id");
      assert.ok(requestId);
      const observer = pool;
      const optedInAudit = await waitFor("opted-in request records", async () => {
        const observed = await observer.query(
          `SELECT action, resource_kind, resource_id
         FROM occ.audit_events
         WHERE kind = 'api_request' AND details->'__occAuditMetadata'->>'requestId' = $1
         ORDER BY occurred_at, id`,
          [requestId],
        );
        return observed.rows.length >= 2 ? observed : undefined;
      });
      assert.deepEqual(optedInAudit.rows, [
        {
          action: "openclaw.api.request.admitted",
          resource_kind: "installation",
          resource_id: recordId(row(installation)),
        },
        {
          action: "openclaw.api.request.result",
          resource_kind: "namespace",
          resource_id: defaultNamespaceId,
        },
      ]);

      const migrationUrl = disposableMigrationUrl(
        process.env.OCC_PRODUCTION_WIREUP_MIGRATION_DATABASE_URL,
        /^\/openclaw_ci_postgres_production_wireup_production_[a-f0-9]{12}$/,
        "Only the dedicated disposable production fixture may lock the ledger.",
        databaseUrl,
      );
      const iamPath = `/namespaces/${defaultNamespaceId}/iam`;
      const agentId = recordId(defaultAgent.data);
      const role = await request("POST", `${iamPath}/roles`, {
        permissions: [{ action: "read_audit", resourceKind: "agent" }],
      });
      assert.equal(role.status, 201);
      const grant = await request("POST", `${iamPath}/access-bindings`, {
        subjectKind: "identity",
        subjectId: recordId(row(identity)),
        roleId: recordId(role.data),
        resourceKind: "agent",
        resourceId: agentId,
      });
      assert.equal(grant.status, 201);
      for (const [mode, recording] of [
        ["production", "default"],
        ["production", "opt-in"],
        ["development", "opt-in"],
      ] as const) {
        await t.test(
          `${mode} (${recording}) permits mutations and concurrent reads while audit inserts are locked`,
          async () => {
            const drivers = await productionDrivers();
            const config = {
              host: "127.0.0.1" as const,
              databaseUrl,
              authSecret,
              authBaseURL,
              nativeAdmin,
              ...apiAuditSettings(
                mode,
                recording === "default"
                  ? {}
                  : {
                      OCC_CONTROL_PLANE_AUDIT_ENABLED: "true",
                      OCC_CONTROL_PLANE_AUDIT_REQUIRE_DISCLOSURE_RECEIPT: "true",
                    },
              ),
              poolMax: 1,
            };
            const isolated =
              mode === "production"
                ? await composeProduction({ ...config, mode, drivers })
                : await composePostgresDevelopment({ ...config, mode }, drivers);
            try {
              const origin = await isolated.listen({ port: 0, host: "127.0.0.1" });
              const transport = createConsoleFixtureTransport(authBaseURL, origin);
              const read = (allowed = true) =>
                transport.fetchThroughLoopback(
                  new Request(
                    `${authBaseURL}/installation`,
                    allowed ? { headers: authenticatedHeaders(session) } : {},
                  ),
                );
              const auditPage = () =>
                transport.fetchThroughLoopback(
                  new Request(
                    `${authBaseURL}/namespaces/${defaultNamespaceId}/agents/${agentId}/audit-events`,
                    { headers: authenticatedHeaders(session) },
                  ),
                );
              if (recording !== "default") {
                assert.equal((await auditPage()).status, 200);
              }
              const { ids, namespaceId } = await withPool(migrationUrl, async (migrator: Pool) => {
                const lock = await migrator.connect();
                try {
                  await lock.query("BEGIN");
                  await lock.query("LOCK TABLE occ.audit_events IN SHARE MODE");
                  const holder = (await lock.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
                  const created = await within(
                    transport.fetchThroughLoopback(
                      new Request(`${authBaseURL}/namespaces`, {
                        method: "POST",
                        headers: {
                          ...authenticatedHeaders(session),
                          "content-type": "application/json",
                        },
                        body: JSON.stringify({ name: `Locked writer ${randomUUID()}` }),
                      }),
                    ),
                    "Namespace creation under ledger lock",
                  );
                  assert.equal(created.status, 201);
                  const namespaceId = recordId(record(await created.json()).data);
                  assert.equal(
                    (
                      await observer.query("SELECT id FROM occ.namespaces WHERE id=$1", [
                        namespaceId,
                      ])
                    ).rowCount,
                    1,
                  );
                  const first = await within(read(), "first permitted read");
                  assert.equal(first.status, 200);
                  await waitForLockWaiter(
                    observer,
                    holder,
                    "audit INSERT blocked behind our ledger lock",
                    { queryLike: "INSERT INTO occ.audit_events%" },
                  );
                  // Both API compositions must enforce the receipt setting. The
                  // same lock leaves ordinary reads and mutations available.
                  if (recording !== "default") {
                    const blocked = await auditPage();
                    assert.equal(blocked.status, 503);
                    assert.equal(record(await blocked.json()).data, undefined);
                  }
                  // The only business connection must remain usable even while the writer waits.
                  const [denied, ...permitted] = await within(
                    Promise.all([read(false), read(), read(), read()]),
                    "concurrent reads with locked audit table",
                  );
                  assert.equal(denied.status, 401);
                  const ids: string[] = [];
                  for (const response of [first, ...permitted]) {
                    assert.equal(response.status, 200);
                    await assertBootstrapInstallationResponse(response);
                    const id = response.headers.get("x-request-id");
                    assert.ok(id);
                    ids.push(id);
                  }
                  return { ids, namespaceId };
                } finally {
                  try {
                    await lock.query("ROLLBACK");
                  } finally {
                    lock.release();
                  }
                }
              });
              await waitUntil("creation recorded after unlock", async () => {
                const rows = await observer.query(
                  "SELECT id FROM occ.audit_events WHERE action='openclaw.namespaces.create' AND resource_id=$1 AND outcome='success'",
                  [namespaceId],
                );
                return rows.rowCount === 1;
              });
              if (recording === "default") {
                // The default still records mutations without optional HTTP observations.
                return;
              }
              await waitUntil("locked requests recorded after recovery", async () => {
                const result = await observer.query(
                  `SELECT details->'__occAuditMetadata'->>'requestId' AS id
                FROM occ.audit_events WHERE action = 'openclaw.api.request.result'
                  AND details->'__occAuditMetadata'->>'requestId' = ANY($1::text[])`,
                  [ids],
                );
                if (result.rows.length < ids.length) {
                  return false;
                }
                assert.deepEqual(result.rows.map(({ id }) => id).sort(), [...ids].sort());
                return true;
              });
            } finally {
              await isolated.close();
            }
          },
        );
      }
    } finally {
      if (app !== undefined) {
        await app.close();
      }
      if (pool !== undefined) {
        await pool.end();
      }
    }
  },
);
