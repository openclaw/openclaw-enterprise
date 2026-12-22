import { selectedImageMigrationEntry } from "../../scripts/lib/selected-image-migration.ts";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { constants, existsSync, readFileSync } from "node:fs";
import {
  chmod,
  open,
  readdir,
  readFile,
  rename,
  rm,
  rmdir,
  stat,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";
import {
  kubernetesGatewayNamespaceName,
  kubernetesNamespaceName,
} from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import { asRecord } from "../../packages/utils/src/objects.ts";
import { continuityNamespace } from "../helpers/production-upgrade-continuity-fixture.ts";
import {
  assertStoppedBeforeWriters,
  runWithInjectedFault,
} from "../helpers/production-upgrade-recovery-evidence.ts";
import type {
  RecoveryFixture,
  RecoveryFixtureFactory,
  RecoveryFixtureOptions,
} from "../helpers/production-upgrade-recovery-fixture.ts";
import { renderedDocuments, yamlFile } from "../helpers/production-upgrade-recovery-render.ts";
import {
  field,
  list,
  requireRecoveryPreflight,
} from "../helpers/production-upgrade-recovery-state.ts";
import {
  controller,
  execute,
  newController,
  skipWithoutHelm,
} from "../helpers/production-upgrade-recovery-tools.ts";
import { restartInventory } from "../helpers/production-upgrade-retained-fleet-preflight.ts";
import { registerPreflightCleanupTests } from "../helpers/production-upgrade-preflight-cleanup.ts";
import { createCredentialProxyInstallationConfiguration } from "../helpers/installation-driver-configuration.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";
import { registerUpgradePreflightDraftBudgetTest } from "./production-upgrade-preflight-draft-budget.ts";

type StartupPreflightCases = {
  fixture: RecoveryFixtureFactory;
  realHelm: string | null;
  repository: string;
};

const proxyNamespace = "ns_11111111-1111-4111-8111-111111111111";
const automaticCleanup = `Legacy Proxy cleanup: ${proxyNamespace} agt_33333333-3333-4333-8333-333333333333 Remove retired settings automatically`;

const privateStatusAdvisory =
  /^Upgrade: .*network\.pluginStatusProxySourceCidrs.*docs\/guides\/operate\/network-isolation\.md#check-the-status-port\./m;

function commandStderr(error: unknown): string {
  const stderr = asRecord(error)?.stderr;
  assert.ok(typeof stderr === "string");
  return stderr;
}

function commandStdout(error: unknown): string {
  const stdout = asRecord(error)?.stdout;
  assert.ok(typeof stdout === "string");
  return stdout;
}

async function runForFailure(run: (...args: string[]) => Promise<unknown>, ...args: string[]) {
  try {
    await run(...args);
  } catch (error) {
    const code = asRecord(error)?.code;
    assert.ok(typeof code === "number");
    return { code, stderr: commandStderr(error), error };
  }
  assert.fail("expected the upgrade command to reject");
}

function evidenceObject(value: unknown, label: string) {
  const record = asRecord(value);
  assert.ok(record, `expected an object for ${label}`);
  return record;
}

function evidenceArray(value: unknown, label: string): unknown[] {
  assert.ok(Array.isArray(value), `expected an array for ${label}`);
  return value;
}

function jobTemplate(spec: Record<string, unknown>) {
  const template = evidenceObject(spec.template, "Job Pod template");
  return {
    spec: evidenceObject(template.spec, "Pod spec"),
    metadata: evidenceObject(template.metadata, "Pod metadata"),
  };
}

function podContainers(spec: Record<string, unknown>, field = "containers") {
  return evidenceArray(spec[field], field).map((value) => evidenceObject(value, field));
}

function podVolumes(spec: Record<string, unknown>) {
  return evidenceArray(spec.volumes, "volumes").map((value) => evidenceObject(value, "volume"));
}

function containerEnvironment(container: Record<string, unknown>) {
  return evidenceArray(container.env, "container environment").map((value) =>
    evidenceObject(value, "environment variable"),
  );
}

function readJsonObject(raw: string, label: string) {
  const value: unknown = JSON.parse(raw);
  return evidenceObject(value, label);
}

async function readEvidenceObject(fixture: Pick<RecoveryFixture, "readEvidence">, name: string) {
  return readJsonObject(await fixture.readEvidence(name), name);
}

async function readPreflightPod(fixture: Pick<RecoveryFixture, "readEvidence">, component: string) {
  const job = await readEvidenceObject(fixture, `preflight-${component}-job.json`);
  return jobTemplate(evidenceObject(job.spec, "Job spec"));
}

async function readStatus(fixture: Pick<RecoveryFixture, "readEvidence">, name: string) {
  return evidenceObject((await readEvidenceObject(fixture, name)).status, `${name} status`);
}

function openShellBackend(installation: Record<string, unknown>) {
  return evidenceObject(
    evidenceArray(installation.backend, "Installation backends")[0],
    "OpenShell Backend",
  );
}

function renderUpgradeChart(
  helm: string,
  repository: string,
  valuesPath: string,
  ...helmFlags: string[]
) {
  return execute(
    helm,
    [
      "template",
      "oce",
      "deploy/helm/openclaw-enterprise",
      "--namespace",
      "system",
      ...helmFlags,
      "--values",
      valuesPath,
    ],
    { cwd: repository },
  );
}

function chartInitializer(documents: readonly unknown[]) {
  return documents.find(
    (resource) =>
      asRecord(resource)?.kind === "Job" &&
      asRecord(asRecord(resource)?.metadata)?.name === "oce-initialization",
  );
}

async function installChartInitializer(f: RecoveryFixture, rendered: string) {
  const initializer = chartInitializer(renderedDocuments(rendered));
  assert.ok(initializer, "expected the installed chart's initializer");
  await writeFile(
    join(f.directory, "state.json"),
    JSON.stringify({
      ...(await f.state()),
      installationRelease: { hooks: [{ manifest: JSON.stringify(initializer) }] },
    }),
  );
  return initializer;
}

async function readDeleteRequests(f: RecoveryFixture) {
  const path = join(f.directory, "delete-requests.jsonl");
  if (!existsSync(path)) {
    return [];
  }
  return (await readFile(path, "utf8"))
    .trimEnd()
    .split("\n")
    .map((line) => readJsonObject(line, "Kubernetes DELETE request"));
}

async function readMigrationStages(f: RecoveryFixture) {
  const raw = await readFile(`${f.evidence}.migration-state.json`, "utf8");
  return evidenceObject(readJsonObject(raw, "migration journal").stages, "journal stages");
}

async function separateMigrationFixture(
  t: TestContext,
  fixture: RecoveryFixtureFactory,
  helm: string,
  repository: string,
) {
  const f = await fixture(t, {
    controllerOnly: true,
    candidates: true,
    migrationSecrets: true,
    chart: { installation: (installation) => installation },
  });
  await writeFile(
    join(f.directory, "candidate-installation.json"),
    await readFile(join(f.directory, "installation.json")),
  );
  const valuesPath = join(f.directory, "values.json");
  const candidatePath = join(f.directory, "candidate-values.json");
  const values = evidenceObject(await yamlFile(valuesPath), "installed values");
  await writeFile(
    candidatePath,
    JSON.stringify({
      ...values,
      database: {
        ...evidenceObject(values.database, "database values"),
        upgradeMigration: "separate",
      },
    }),
  );
  const { stdout } = await renderUpgradeChart(helm, repository, valuesPath);
  const initializer = await installChartInitializer(f, stdout);
  const originalSecrets = evidenceObject(
    requireRecoveryPreflight(await f.state()).secrets,
    "original migration Secrets",
  );
  assert.equal(Object.keys(originalSecrets).length, 2, "fixture needs the migrator and CA Secrets");
  return { f, initializer, originalSecrets };
}

async function prepareSeparateMigration(
  t: TestContext,
  fixture: RecoveryFixtureFactory,
  helm: string,
  repository: string,
) {
  const { f, initializer, originalSecrets } = await separateMigrationFixture(
    t,
    fixture,
    helm,
    repository,
  );
  const statePath = join(f.directory, "state.json");
  await assert.rejects(f.run(), { code: 3, stderr: /separate database deployment/ });
  const frozen = await f.state();
  const preflight = requireRecoveryPreflight(frozen);
  const installedPod = jobTemplate(evidenceObject(asRecord(initializer)?.spec, "initializer spec"));
  const installedMigration = podContainers(installedPod.spec, "initContainers").find(
    ({ name }) => name === "migration",
  );
  assert.ok(installedMigration);
  const databaseEnv = containerEnvironment(installedMigration).find(
    ({ name }) => name === "OCC_MIGRATION_DATABASE_URL",
  );
  assert.ok(databaseEnv);
  const secretRef = evidenceObject(
    evidenceObject(databaseEnv.valueFrom, "migrator value source").secretKeyRef,
    "migrator Secret reference",
  );
  const databaseSecretName = secretRef.name;
  assert.ok(typeof databaseSecretName === "string");
  const secretIdentity = (name: string) => ({
    metadata: {
      name,
      namespace: "system",
      uid: `migration-secret-${name}`,
      resourceVersion: "1",
    },
  });
  const databaseSecret = secretIdentity(databaseSecretName);
  const migrationMounts = evidenceArray(
    installedMigration.volumeMounts ?? [],
    "migrator volume mounts",
  );
  const caSecrets = podVolumes(installedPod.spec)
    .filter(({ name }) => migrationMounts.some((mount) => field(mount, "name") === name))
    .map(({ secret }) => {
      const name = evidenceObject(secret, "mounted migrator CA Secret").secretName;
      assert.ok(typeof name === "string");
      return [name, secretIdentity(name)] as const;
    });
  const migrationSecrets = {
    ...Object.fromEntries(caSecrets),
    [databaseSecretName]: databaseSecret,
  };
  assert.deepEqual(originalSecrets, migrationSecrets);
  assert.deepEqual(preflight.secrets, originalSecrets);
  const beforeJobs = evidenceArray(preflight.created, "preflight creations").length;
  const attempt = () => f.run("--migration-apply-only");
  const assertHeld = async (created: number) => {
    const current = await f.state();
    assert.deepEqual([current.api, current.worker], [0, 0]);
    assert.equal(current.helmSubmissions ?? 0, 0);
    assert.equal(existsSync(join(f.evidence, "helm-started")), false);
    assert.equal(
      evidenceArray(requireRecoveryPreflight(current).created, "preflight creations").length,
      beforeJobs + created,
    );
    return requireRecoveryPreflight(current);
  };
  return {
    f,
    initializer,
    statePath,
    frozen,
    stopped: frozen,
    databaseSecretName,
    databaseSecret,
    migrationSecrets,
    beforeJobs,
    attempt,
    assertHeld,
  };
}

async function clearSettledMigrationLock(f: RecoveryFixture) {
  const lock = join(f.evidence, ".upgrade-lock");
  assert.ok((await stat(lock)).isDirectory(), "an unresolved write must retain its lock");
  // The test has joined the previous process and reconciled the original
  // operation. Leave the journal and Job receipts available for readback.
  await rmdir(lock);
}

async function stopAtApplyCleanup(prepared: Awaited<ReturnType<typeof prepareSeparateMigration>>) {
  const { f, statePath, stopped, attempt, assertHeld } = prepared;
  // The Job and Pod are terminal, but the original UID-guarded DELETE is refused.
  await writeFile(
    statePath,
    JSON.stringify({
      ...stopped,
      preflightFault: { target: "job.batch", mode: "delete-refused" },
      preflightResults: {
        "--apply-for-installation": {
          phase: "Succeeded",
          log: '{"event":"migration.completed","history":"preAuthenticationStates"}\n',
        },
        "--require-current-for-installation": {
          phase: "Succeeded",
          log: '{"event":"migration.checked","history":"completed"}\n',
        },
      },
    }),
  );
  await assert.rejects(attempt(), /migration Job or Pod cleanup is unresolved/);
  await assert.rejects(attempt(), /evidence directory is locked/);
  const preflight = await assertHeld(1);
  const stages = await readMigrationStages(f);
  assert.deepEqual(Object.keys(stages), ["apply"]);
  const apply = evidenceObject(stages.apply, "apply journal entry");
  assert.equal(apply.state, "cleaning");
  assert.equal(apply.history, "preAuthenticationStates");
  const job = await readEvidenceObject(
    f,
    "migration-deploy-apply/preflight-migration-identity.json",
  );
  const pod = await readEvidenceObject(
    f,
    "migration-deploy-apply/preflight-migration-pod-identity.json",
  );
  assert.deepEqual({ job: apply.job, pod: apply.pod }, { job, pod });
  assert.deepEqual(Object.keys(evidenceObject(preflight.jobs, "retained Jobs")), [job.name]);
  assert.deepEqual(Object.keys(evidenceObject(preflight.pods, "retained Pods")), [pod.name]);
  return { known: await f.state(), preflight, job, pod };
}

export function registerStartupPreflightCases({
  fixture,
  realHelm,
  repository,
}: StartupPreflightCases): void {
  test("migration check uses the reviewed candidate without changing the deployed release", async (t) => {
    if (skipWithoutHelm(t, realHelm)) {
      return;
    }
    assert.ok(realHelm);
    const checked = (history: string | null) =>
      JSON.stringify({ event: "migration.checked", history }) + "\n";
    // Kubernetes combines the migrator's result with its structured stderr log.
    const telemetry = JSON.stringify({
      severity: "INFO",
      time: "2026-01-01T00:00:00.000Z",
      service: "occ-migration",
      event: "migration.checked",
    });
    const valid = checked("providerCompleted");
    for (const [scenario, log] of [
      [
        "configuration change",
        `Starting migration check\n${automaticCleanup}\n${valid}${telemetry}\n`,
      ],
      ["different CA key", null],
      ["empty history", checked("empty")],
      ["empty history with a trailing newline", checked("empty\n")],
      ["malformed and valid check results", checked(null) + valid],
      ["lost create", null],
    ] as const) {
      await t.test(scenario, async (t) => {
        const f = await fixture(t, {
          controllerOnly: true,
          chart: {
            values: (values) => ({
              ...values,
              database: { ...values.database, caSecretName: "database-ca", caKey: "ca.crt" },
            }),
            installation: (installation) => installation,
          },
          environment: { OCC_URL: "", OCC_SERVICE_KEY_FILE: "", OCC_CA_BUNDLE: "/missing-occ-ca" },
          preflightResults: log === null ? null : { migration: { phase: "Succeeded", log } },
          preflightFault: scenario === "lost create" ? { target: "migration", mode: "lost" } : null,
        });
        const valuesPath = join(f.directory, "values.json");
        const { stdout } = await renderUpgradeChart(realHelm, repository, valuesPath);
        await installChartInitializer(f, stdout);
        const baseline = await readFile(valuesPath, "utf8");
        const values = evidenceObject(await yamlFile(valuesPath), "installed values");
        const api = evidenceObject(values.api, "installed API values");
        const candidatePath = join(f.directory, "migration-candidate.json");
        await writeFile(
          candidatePath,
          JSON.stringify({
            ...values,
            api: { ...api, consoleTheme: { configMapName: "reviewed-theme" } },
            ...(scenario === "different CA key"
              ? {
                  database: {
                    ...evidenceObject(values.database, "installed database values"),
                    caKey: "other.crt",
                  },
                }
              : {}),
          }),
          { mode: 0o600 },
        );

        const check = f.run("--migration-check-only", "--candidate-values", candidatePath);
        if (scenario === "different CA key") {
          await assert.rejects(
            check,
            /candidate changes the deployed release's migrator database connection inputs/,
          );
          assert.equal(
            f.commands.includes("kubectl"),
            false,
            "the refusal must precede Job creation",
          );
        } else if (scenario === "lost create") {
          await assert.rejects(
            check,
            /reconcile the original Job create before starting another check/,
          );
          assert.ok(existsSync(join(f.evidence, ".upgrade-lock")));
          await assert.rejects(
            f.cleanup("--previous-process-settled", "--evidence-unrestored"),
            /preflight cleanup is incomplete/,
          );
          const preflight = requireRecoveryPreflight(await f.state());
          assert.equal(Object.keys(evidenceObject(preflight.jobs, "retained Jobs")).length, 1);
          assert.deepEqual(preflight.deleted ?? [], []);
        } else if (scenario !== "configuration change") {
          await assert.rejects(check, {
            code: 1,
            stderr: /did not report one nonempty, recognized migration history/,
          });
          const preflight = requireRecoveryPreflight(await assertStoppedBeforeWriters(f));
          assert.equal(evidenceArray(preflight.created, "preflight creations").length, 1);
        } else {
          const { stdout, stderr } = await check;
          assert.ok(stderr.includes(automaticCleanup), stderr);
          assert.match(stdout, /Migration check passed \(history: providerCompleted\)/);
          assert.equal(await f.readEvidence("migration-check-passed"), "providerCompleted\n");
          const [attempt] = (await readdir(f.evidence)).filter((name) =>
            name.startsWith("migration-preflight."),
          );
          assert.ok(attempt, "expected the migration check evidence directory");
          const job = await readEvidenceObject(f, join(attempt, "preflight-migration-job.json"));
          const pod = jobTemplate(evidenceObject(job.spec, "migration Job spec"));
          assert.equal(podContainers(pod.spec).length, 1);
          assert.equal(pod.spec.initContainers, undefined);
          const [migrator] = podContainers(pod.spec);
          assert.deepEqual(migrator?.args, [...selectedImageMigrationEntry, "--check"]);
          assert.equal(migrator?.image, newController);
          const preflight = requireRecoveryPreflight(await assertStoppedBeforeWriters(f));
          assert.equal(evidenceArray(preflight.created, "preflight creations").length, 1);
          assert.equal(await readFile(valuesPath, "utf8"), baseline);
        }
        assert.equal(f.commands.includes("occ"), false);
        assert.equal(existsSync(join(f.evidence, "prepared")), false);
        assert.equal(existsSync(join(f.evidence, "helm-started")), false);
        assert.equal(
          existsSync(join(f.evidence, "migration-check-passed")),
          scenario === "configuration change",
        );
        assert.deepEqual(await f.events(), []);
      });
    }
  });

  test("ordinary migration-check cleanup deletes its Job even with observe-only exported", async (t) => {
    if (skipWithoutHelm(t, realHelm)) {
      return;
    }
    assert.ok(realHelm);
    const f = await fixture(t, {
      controllerOnly: true,
      chart: { installation: (installation) => installation },
      environment: { preflight_cleanup_observe_only: "1" },
      preflightResults: {
        migration: {
          phase: "Succeeded",
          log: '{"event":"migration.checked","history":"completed"}\n',
        },
      },
    });
    const { stdout } = await renderUpgradeChart(
      realHelm,
      repository,
      join(f.directory, "values.json"),
    );
    await installChartInitializer(f, stdout);

    const result = await f.run("--migration-check-only");
    assert.match(result.stdout, /Migration check passed \(history: completed\)/);
    const [attempt] = (await readdir(f.evidence)).filter((name) =>
      name.startsWith("migration-preflight."),
    );
    assert.ok(attempt, "expected the migration check evidence directory");
    const job = await readEvidenceObject(f, join(attempt, "preflight-migration-identity.json"));
    assert.deepEqual(await readDeleteRequests(f), [
      { resource: `job.batch/${job.name}`, uid: job.uid, propagationPolicy: "Foreground" },
    ]);
    const preflight = requireRecoveryPreflight(await assertStoppedBeforeWriters(f));
    assert.deepEqual(preflight.jobs, {});
    assert.deepEqual(preflight.pods, {});
  });

  test("upgrade preserves legacy bootstrap values in the saved Helm release", async (t) => {
    if (skipWithoutHelm(t, realHelm)) {
      return;
    }
    const bootstrap = {
      adminEmail: "admin@example.invalid",
      password: { claimName: "occ-bootstrap-admin-password" },
      serviceKey: { fileName: "initial-admin-service-key.json" },
    };
    const f = await fixture(t, {
      controllerOnly: true,
      chart: {
        values: (values) => ({ ...values, bootstrap }),
        installation: (installation) => installation,
      },
    });

    // The ordinary upgrade renders the current chart with the predecessor's saved values.
    const { stdout } = await f.run();
    assert.match(stdout, /Upgraded controller image/);
    assert.equal((await f.state()).controller, newController);
    const installed = await yamlFile(join(f.directory, "live-values"));
    assert.deepEqual(field(installed, "bootstrap"), bootstrap);
  });

  test("migration check renders captured values after source paths are replaced", async (t) => {
    if (skipWithoutHelm(t, realHelm)) {
      return;
    }
    assert.ok(realHelm);
    const f = await fixture(t, {
      controllerOnly: true,
      chart: { installation: (installation) => installation },
      preflightResults: {
        migration: {
          phase: "Succeeded",
          log: '{"event":"migration.checked","history":"completed"}\n',
        },
      },
    });
    const valuesPath = join(f.directory, "values.json");
    const candidatePath = join(f.directory, "reviewed-values.json");
    const baseline = await readFile(valuesPath, "utf8");
    const values = readJsonObject(baseline, "installed values");
    const candidate = { ...values, bootstrap: { adminEmail: "check@example.invalid" } };
    const requested = JSON.stringify(candidate);
    await writeFile(candidatePath, requested, { mode: 0o600 });
    const { stdout: installedChart } = await renderUpgradeChart(
      realHelm,
      repository,
      valuesPath,
      "--is-upgrade",
    );
    await installChartInitializer(f, installedChart);

    // The first Helm read happens after capture. Swap both original paths at
    // that boundary. A render that reopens a source path would use the wrong bytes.
    const replacement = "{";
    await writeFile(join(f.directory, "baseline.next"), replacement, { mode: 0o600 });
    await writeFile(join(f.directory, "candidate.next"), replacement, { mode: 0o600 });
    const mockHelm = join(f.directory, "bin", "helm");
    await rename(mockHelm, `${mockHelm}.fixture`);
    await writeFile(
      mockHelm,
      `#!/bin/bash
set -eu
root=\${0%/bin/helm}
if [[ "$1" == status && -f "$root/baseline.next" ]]; then
  mv -- "$root/baseline.next" "$root/values.json"
  mv -- "$root/candidate.next" "$root/reviewed-values.json"
fi
exec "$0.fixture" "$@"
`,
      { mode: 0o700 },
    );

    const { stdout } = await f.run("--migration-check-only", "--candidate-values", candidatePath);
    assert.match(stdout, /Migration check passed \(history: completed\)/);
    await assertStoppedBeforeWriters(f);
    const [attempt] = (await readdir(f.evidence)).filter((name) =>
      name.startsWith("migration-preflight."),
    );
    assert.ok(attempt);
    const directory = join(f.evidence, attempt);
    const beforeSnapshot = join(directory, "before-values.yaml");
    const candidateSnapshot = join(directory, "requested-values.yaml");
    assert.equal(await readFile(valuesPath, "utf8"), replacement);
    assert.equal(await readFile(candidatePath, "utf8"), replacement);
    assert.equal(await readFile(beforeSnapshot, "utf8"), baseline);
    assert.equal(await readFile(candidateSnapshot, "utf8"), requested);
    assert.equal((await stat(beforeSnapshot)).mode & 0o777, 0o600);
    assert.equal((await stat(candidateSnapshot)).mode & 0o777, 0o600);
    const renderedValues = await yamlFile(join(directory, "candidate-values.yaml"));
    assert.deepEqual(field(renderedValues, "bootstrap"), candidate.bootstrap);
  });

  test(
    "separate migration requires a guarded check before stopping writers",
    { concurrency: 3 },
    async (t) => {
      if (skipWithoutHelm(t, realHelm)) {
        return;
      }
      assert.ok(realHelm);
      const helm = realHelm;
      const ordinary = {
        phase: "Succeeded",
        log: '{"event":"migration.checked","history":"providerCompleted"}\n',
      };
      const unsupported =
        '{"event":"migration.failed","code":"MIGRATION_HISTORY_UNSUPPORTED","message":"private detail"}\n';
      const login =
        '{"event":"migration.failed","code":"MIGRATION_DEVICE_LOGIN_PENDING","message":"private detail"}\n';
      const cutover =
        '{"event":"migration.failed","code":"MIGRATION_CREDENTIAL_CUTOVER_BLOCKED","message":"private detail"}\n';
      const cleanup =
        '{"event":"migration.failed","code":"MIGRATION_OAUTH_CLIENT_CLEANUP_REQUIRED","message":"private detail"}\n';
      const connections =
        '{"event":"migration.failed","code":"MIGRATION_OAUTH_CONNECTIONS_PENDING","message":"private detail"}\n';
      const runs: Promise<void>[] = [];
      for (const [scenario, guarded, refusal] of [
        [
          "old Configuration binding",
          {
            phase: "Failed",
            log: '{"event":"migration.failed","code":"MIGRATION_LEGACY_CONFIGURATION_BINDINGS"}\n',
          },
          /MIGRATION_LEGACY_CONFIGURATION_BINDINGS.*No Agent or OCC writer was stopped.*Configuration drafts.*retained revision/,
        ],
        [
          "old authenticated channel proxy",
          {
            phase: "Failed",
            log: '{"event":"migration.failed","code":"MIGRATION_LEGACY_PROXY_REFERENCES"}\n',
          },
          /MIGRATION_LEGACY_PROXY_REFERENCES.*Clear.*drafts.*settle.*provisioning.*only if a retained revision/,
        ],
        [
          "incompatible sandbox network policy",
          {
            phase: "Failed",
            log: '{"event":"migration.failed","code":"MIGRATION_SANDBOX_NETWORK_POLICY_PENDING","message":"private detail"}\n',
          },
          /MIGRATION_SANDBOX_NETWORK_POLICY_PENDING.*No Agent or OCC writer was stopped.*original Worker.*new revisions from reviewed settings/,
        ],
        [
          "Agent chat cutover without a qualified reader",
          {
            phase: "Succeeded",
            log: '{"event":"migration.checked-for-installation","history":"preAgentInteract","agentInteractPending":true}\n',
          },
          /Agent chat migration requires --controller-compatibility-results/,
        ],
        [
          "invalid Agent chat policy",
          {
            phase: "Failed",
            log: '{"event":"migration.failed","code":"MIGRATION_AGENT_INTERACT_INVALID","message":"private detail"}\n',
          },
          /MIGRATION_AGENT_INTERACT_INVALID.*IAM Role permissions.*No OCC writer was stopped/,
        ],
        [
          "credential cutover blocked",
          { phase: "Failed", log: "diagnostic\n" + cutover },
          /MIGRATION_CREDENTIAL_CUTOVER_BLOCKED.*No OCC writer was stopped.*production-upgrade-credentials\.md/,
        ],
        [
          "conflicting cutover receipt",
          { phase: "Failed", log: cutover + ordinary.log },
          /failed the guarded database migration check/,
        ],
        [
          "retained OAuth connections",
          { phase: "Failed", log: "diagnostic\n" + connections },
          /MIGRATION_OAUTH_CONNECTIONS_PENDING.*No OCC writer was stopped.*credential owner.*installed release.*consent cleanup/,
        ],
        [
          "conflicting OAuth receipts",
          { phase: "Failed", log: connections + cleanup },
          /failed the guarded database migration check/,
        ],
        [
          "confidential OAuth Client",
          { phase: "Failed", log: "diagnostic\n" + cleanup },
          /MIGRATION_OAUTH_CLIENT_CLEANUP_REQUIRED.*No OCC writer was stopped.*Client owner.*installed release.*private-material cleanup/,
        ],
        [
          "conflicting cleanup receipt",
          { phase: "Failed", log: cleanup + ordinary.log },
          /failed the guarded database migration check/,
        ],
        [
          "pending device login",
          { phase: "Failed", log: "diagnostic\n" + login },
          /MIGRATION_DEVICE_LOGIN_PENDING.*No OCC writer was stopped.*Cancel .* or wait for them to expire/,
        ],
        [
          "conflicting login receipt",
          { phase: "Failed", log: login + ordinary.log },
          /failed the guarded database migration check/,
        ],
        [
          "unsupported option",
          { phase: "Failed", log: '{"event":"migration.failed","code":"MIGRATION_FAILED"}\n' },
          /failed the guarded database migration check/,
        ],
        [
          "unsupported history",
          { phase: "Failed", log: "diagnostic\n" + unsupported },
          /does not support the installed database history \(MIGRATION_HISTORY_UNSUPPORTED\).*Preserve the database and select an image verified against this history/,
        ],
        [
          "successful Job with a conflicting failure receipt",
          {
            phase: "Succeeded",
            log:
              '{"event":"migration.checked-for-installation","history":"completed"}\n' +
              unsupported,
          },
          /did not report a successful guarded database migration check/,
        ],
        [
          "conflicting guarded receipt",
          {
            phase: "Failed",
            log:
              '{"event":"migration.checked-for-installation","history":"completed"}\n' +
              unsupported,
          },
          /failed the guarded database migration check/,
        ],
        [
          "conflicting ordinary receipt",
          { phase: "Failed", log: ordinary.log + unsupported },
          /failed the guarded database migration check/,
        ],
        [
          "ordinary receipt",
          ordinary,
          /did not report a successful guarded database migration check/,
        ],
      ] as const) {
        runs.push(
          t.test(scenario, async (t) => {
            const { f, originalSecrets } = await separateMigrationFixture(
              t,
              fixture,
              helm,
              repository,
            );
            const blocksBothModes =
              scenario === "old Configuration binding" ||
              scenario === "old authenticated channel proxy" ||
              scenario === "incompatible sandbox network policy" ||
              scenario === "invalid Agent chat policy" ||
              scenario === "credential cutover blocked" ||
              scenario === "pending device login" ||
              scenario === "confidential OAuth Client" ||
              scenario === "retained OAuth connections";
            await writeFile(
              join(f.directory, "state.json"),
              JSON.stringify({
                ...(await f.state()),
                // A confirmed migration refusal applies to both modes. An ordinary success
                // must never substitute for a guarded check before writer shutdown.
                preflightResults: {
                  "--check": blocksBothModes ? guarded : ordinary,
                  "--check-for-installation": guarded,
                },
              }),
            );
            if (scenario === "unsupported option" || blocksBothModes) {
              const check = f.run(
                "--migration-check-only",
                "--candidate-installation",
                "",
                "--evidence-dir",
                join(f.directory, "standalone-migration-check"),
              );
              if (blocksBothModes) {
                await assert.rejects(check, { code: 1, stderr: refusal });
              } else {
                assert.match((await check).stdout, /Migration check passed/);
              }
            }
            await assert.rejects(f.run(), (error: unknown) => {
              assert.ok(error instanceof Error && "code" in error && "stderr" in error);
              assert.equal(error.code, 1);
              assert.match(String(error.stderr), refusal);
              assert.doesNotMatch(String(error.stderr), /private detail/);
              if (scenario === "conflicting cutover receipt") {
                assert.doesNotMatch(String(error.stderr), /MIGRATION_CREDENTIAL_CUTOVER_BLOCKED/);
              }
              if (scenario === "conflicting cleanup receipt") {
                assert.doesNotMatch(
                  String(error.stderr),
                  /MIGRATION_OAUTH_CLIENT_CLEANUP_REQUIRED/,
                );
              }
              if (scenario === "conflicting login receipt") {
                assert.doesNotMatch(String(error.stderr), /MIGRATION_DEVICE_LOGIN_PENDING/);
              }
              return true;
            });
            await assertStoppedBeforeWriters(f, [], originalSecrets);
            const observed = await f.state();
            assert.equal(observed.helmSubmissions ?? 0, 0);
            const pod = await readPreflightPod(f, "migration");
            const [migration] = podContainers(pod.spec);
            assert.equal(migration?.image, newController);
            assert.deepEqual(migration?.args, [
              ...selectedImageMigrationEntry,
              "--check-for-installation",
              "ins_test",
            ]);
            assert.equal(existsSync(join(f.evidence, "database-migration-handoff.json")), false);
            assert.equal(existsSync(join(f.evidence, "migration-deploy-apply")), false);
            assert.equal(existsSync(`${f.evidence}.migration-state.json`), false);
            assert.equal(existsSync(join(f.evidence, "helm-started")), false);
          }),
        );
      }
      await Promise.all(runs);
    },
  );

  test("separate migration checks apply prerequisites before stopping writers", async (t) => {
    if (skipWithoutHelm(t, realHelm)) {
      return;
    }
    assert.ok(realHelm);
    const helm = realHelm;
    for (const [scenario, refusal] of [
      ["denied Secret read", /Kubernetes denied get on migration Secret system\/occ-database/],
      ["unavailable Secret review", /cannot verify Kubernetes get access to migration Secret/],
      ["unprotected journal parent", /migration journal's parent must protect files/],
    ] as const) {
      await t.test(scenario, async (t) => {
        const { f, originalSecrets } = await separateMigrationFixture(t, fixture, helm, repository);
        if (scenario === "denied Secret read") {
          await f.failNext("deny-migrator-secret-get");
        } else if (scenario === "unavailable Secret review") {
          await writeFile(
            join(f.directory, "state.json"),
            JSON.stringify({ ...(await f.state()), reviewUnavailable: true }),
          );
        }
        if (scenario === "unprotected journal parent") {
          await chmod(f.directory, 0o777);
          try {
            await assert.rejects(f.run(), { code: 1, stderr: refusal });
          } finally {
            await chmod(f.directory, 0o700);
          }
        } else {
          await assert.rejects(f.run(), { code: 1, stderr: refusal });
        }
        await assertStoppedBeforeWriters(f, [], originalSecrets);
        assert.equal(existsSync(`${f.evidence}.migration-state.json`), false);
        assert.equal(existsSync(join(f.evidence, "preflight-migration-job.json")), false);
      });
    }
  });

  test("a disconnected diagnostic reader preserves the stopped migration handoff", async (t) => {
    if (skipWithoutHelm(t, realHelm)) {
      return;
    }
    assert.ok(realHelm);
    const { f } = await separateMigrationFixture(t, fixture, realHelm, repository);

    // Exit 3 tells the caller to keep both writers stopped for the separate migration.
    await assert.rejects(f.runWithBrokenPipe(), { code: 3 });
    const state = await f.state();
    assert.deepEqual(await f.events(), ["scale-api", "scale-worker"]);
    assert.deepEqual([state.api, state.worker], [0, 0]);
    const handoff = await readEvidenceObject(f, "database-migration-handoff.json");
    const worker = await readEvidenceObject(f, "worker-stop-confirmed.json");
    assert.deepEqual(handoff.worker, { uid: worker.uid, generation: worker.generation });
    assert.equal(state.helmSubmissions ?? 0, 0);
    assert.equal(existsSync(join(f.evidence, "helm-started")), false);
  });

  test("Secret drift after handoff refuses the first migration apply", async (t) => {
    if (skipWithoutHelm(t, realHelm)) {
      return;
    }
    assert.ok(realHelm);
    const { f, statePath, stopped, migrationSecrets, attempt, assertHeld } =
      await prepareSeparateMigration(t, fixture, realHelm, repository);
    const migrationReady = {
      ...stopped,
      preflightResults: {
        "--apply-for-installation": {
          phase: "Succeeded",
          log: '{"event":"migration.completed","history":"preAuthenticationStates"}\n',
        },
        "--require-current-for-installation": {
          phase: "Succeeded",
          log: '{"event":"migration.checked","history":"completed"}\n',
        },
      },
    };
    for (const [name, secret] of Object.entries(migrationSecrets)) {
      // The named Secret still exists and is readable, but the guarded check
      // ran against an earlier version. The operator cannot approve this drift.
      await writeFile(
        statePath,
        JSON.stringify({
          ...migrationReady,
          preflight: {
            ...requireRecoveryPreflight(stopped),
            secrets: {
              ...migrationSecrets,
              [name]: {
                metadata: { ...secret.metadata, resourceVersion: "2" },
              },
            },
          },
        }),
      );
      await assert.rejects(attempt(), /migrator or database CA Secret changed/);
      await assertHeld(0);
      assert.equal(existsSync(`${f.evidence}.migration-state.json`), false);
    }
    await writeFile(statePath, JSON.stringify(migrationReady));
    const { stdout } = await attempt();
    assert.match(stdout, /Database migration verified and its Jobs and Pods are gone/);
    await assertHeld(2);
  });

  test(
    "separate migration apply holds uncertain operations before Helm",
    { concurrency: 3 },
    async (t) => {
      if (skipWithoutHelm(t, realHelm)) {
        return;
      }
      assert.ok(realHelm);
      const helm = realHelm;
      const prepare = (t: TestContext) => prepareSeparateMigration(t, fixture, helm, repository);
      const runs: Promise<void>[] = [];

      runs.push(
        t.test("a lost apply CREATE response preserves the original create witness", async (t) => {
          const { f, initializer, statePath, stopped, attempt, assertHeld } = await prepare(t);

          await chmod(f.directory, 0o777);
          try {
            await assert.rejects(attempt(), {
              stderr: /migration journal's parent must protect files/,
            });
            await assertHeld(0);
          } finally {
            await chmod(f.directory, 0o700);
          }
          // The Deployment name and zero replicas alone cannot authorize SQL.
          for (const worker of [{ uid: "replacement-worker" }, { generation: 999 }]) {
            await writeFile(
              statePath,
              JSON.stringify({
                ...stopped,
                deploymentIdentities: { ...asRecord(stopped.deploymentIdentities), worker },
              }),
            );
            await assert.rejects(attempt(), /worker Deployment changed/);
            await assertHeld(0);
          }
          // A changed migrator reference in the live hook invalidates the
          // original predecessor even with the same release revision.
          const otherInitializer = structuredClone(initializer);
          const pod = jobTemplate(
            evidenceObject(asRecord(otherInitializer)?.spec, "initializer spec"),
          );
          const migration = podContainers(pod.spec, "initContainers").find(
            ({ name }) => name === "migration",
          );
          assert.ok(migration);
          const database = containerEnvironment(migration).find(
            ({ name }) => name === "OCC_MIGRATION_DATABASE_URL",
          );
          assert.ok(database);
          evidenceObject(
            evidenceObject(database.valueFrom, "migrator value source").secretKeyRef,
            "migrator Secret reference",
          ).key = "replacement-key";
          await writeFile(
            statePath,
            JSON.stringify({
              ...stopped,
              installationRelease: { hooks: [{ manifest: JSON.stringify(otherInitializer) }] },
            }),
          );
          await assert.rejects(attempt(), /deployed Helm revision or hooks changed/);
          await assertHeld(0);

          await writeFile(
            statePath,
            JSON.stringify({
              ...stopped,
              preflightFault: { target: "migration", mode: "lost" },
            }),
          );
          const deletesBeforeApply = await readDeleteRequests(f);
          await assert.rejects(attempt(), /apply Job create outcome is unknown/);
          assert.match(
            await f.readEvidence("migration-deploy-apply/preflight-migration-create.err"),
            /create acknowledgement lost/,
          );
          const retained = await assertHeld(1);
          const jobs = evidenceObject(retained.jobs, "retained migration Jobs");
          assert.equal(Object.keys(jobs).length, 1);
          await assert.rejects(attempt(), /evidence directory is locked/);
          await assert.rejects(
            f.run("--resume", "--migration-history-checked"),
            /evidence directory is locked/,
          );
          assert.deepEqual(await readDeleteRequests(f), deletesBeforeApply);
          const stages = await readMigrationStages(f);
          const originalJob = field(stages.apply, "name");
          assert.ok(typeof originalJob === "string");
          assert.deepEqual(Object.keys(jobs), [originalJob]);
          // Explicit preflight cleanup can reconcile its own resources. It must
          // leave the SQL Job from the separate migration journal alone.
          await f.cleanup("--previous-process-settled", "--evidence-unrestored");
          assert.deepEqual((await assertHeld(1)).jobs, jobs);
          const deleted = await readDeleteRequests(f);
          assert.ok(deleted.every(({ resource }) => resource !== `job.batch/${originalJob}`));
          // The accepted Job was observed directly. Restoring local evidence
          // after the original helper exited still must not replay CREATE.
          await clearSettledMigrationLock(f);
          await rm(join(f.evidence, "migration-deploy-apply"), { recursive: true });
          await assert.rejects(attempt(), /original separate migration journal/);
          await assertHeld(1);
        }),
      );

      runs.push(
        t.test(
          "an accepted apply CREATE with failed local receipt publication keeps writers stopped",
          async (t) => {
            const { f, statePath, frozen, stopped, beforeJobs, attempt, assertHeld } =
              await prepare(t);
            assert.deepEqual([frozen.api, frozen.worker], [0, 0]);
            await writeFile(
              statePath,
              JSON.stringify({
                ...stopped,
                preflightFault: { target: "migration", mode: "migration-ack-staging" },
                preflightResults: {
                  "--apply-for-installation": {
                    phase: "Succeeded",
                    log: '{"event":"migration.completed","history":"preAuthenticationStates"}\n',
                  },
                },
              }),
            );
            const failure = await runForFailure(attempt);
            assert.equal(failure.code, 1);
            assert.match(
              failure.stderr,
              /preflight create acknowledged, but local identity evidence could not be confirmed/i,
            );
            const preflight = await assertHeld(1);
            const jobs = evidenceObject(preflight.jobs, "accepted apply Job");
            const pods = evidenceObject(preflight.pods, "accepted apply Pod");
            const [name] = Object.keys(jobs);
            assert.ok(name);
            assert.deepEqual(Object.keys(jobs), [name]);
            const uid = field(field(jobs[name], "metadata"), "uid");
            assert.ok(typeof uid === "string" && uid.length > 0);
            assert.deepEqual(
              evidenceArray(preflight.created, "preflight creations").slice(beforeJobs),
              [{ kind: "job.batch", name, uid }],
            );
            assert.deepEqual(Object.keys(pods), [`${name}-child`]);
            const child = evidenceObject(pods[`${name}-child`], "original apply Pod");
            const childMetadata = evidenceObject(child.metadata, "original apply Pod metadata");
            assert.ok(typeof childMetadata.uid === "string" && childMetadata.uid.length > 0);
            assert.deepEqual(childMetadata.ownerReferences, [
              { apiVersion: "batch/v1", kind: "Job", name, uid, controller: true },
            ]);

            const directory = "migration-deploy-apply";
            const obstacle = join(directory, ".preflight-migration-identity.json.tmp");
            assert.equal(await f.readEvidence(obstacle), uid + "\n");
            assert.equal(
              await f.readEvidence(join(directory, "preflight-migration-create.err")),
              "",
            );
            assert.equal(
              existsSync(join(f.evidence, directory, "preflight-migration-identity.json")),
              false,
            );
            const journalPath = `${f.evidence}.migration-state.json`;
            const journal = await readFile(journalPath, "utf8");
            const stages = await readMigrationStages(f);
            assert.deepEqual(Object.keys(stages), ["apply"]);
            assert.equal(field(stages.apply, "name"), name);
            assert.equal(field(stages.apply, "state"), "creating");
            assert.equal(field(stages.apply, "job"), null);
            const intentPath = join(directory, "migration-intent.json");
            const intent = await f.readEvidence(intentPath);
            assert.equal(readJsonObject(intent, "original apply intent").name, name);
            const manifestPath = join(directory, "preflight-migration-job.json");
            const manifest = await f.readEvidence(manifestPath);

            await assert.rejects(attempt(), /evidence directory is locked/);
            const retained = await assertHeld(1);
            assert.deepEqual(retained.jobs, jobs);
            assert.deepEqual(retained.pods, pods);
            assert.equal(await readFile(journalPath, "utf8"), journal);
            assert.equal(await f.readEvidence(intentPath), intent);
            assert.equal(await f.readEvidence(manifestPath), manifest);
            assert.equal(await f.readEvidence(obstacle), uid + "\n");
            assert.match(failure.stderr, /Both OCC writers \(API and worker\) are stopped/);
            assert.match(
              failure.stderr,
              /preserve the original evidence directory .*sibling migration journal/i,
            );
            assert.match(failure.stderr, /keep writers stopped/i);
            assert.doesNotMatch(failure.stderr, /no OCC writer was stopped/i);
          },
        ),
      );

      runs.push(
        t.test("recovers unreadable successful Jobs by their original UID", async (t) => {
          const { f, statePath, stopped, attempt, assertHeld } = await prepare(t);

          const failedLogRead = {
            phase: "Succeeded",
            logExitCode: 1,
            logWarning: "log stream interrupted\n",
          };
          await writeFile(
            statePath,
            JSON.stringify({
              ...stopped,
              preflightResults: {
                "--apply-for-installation": {
                  ...failedLogRead,
                  log: '{"event":"migration.completed","history":"preAuthenticationStates"}\n',
                },
                "--require-current-for-installation": {
                  ...failedLogRead,
                  log: '{"event":"migration.checked","history":"completed"}\n',
                },
              },
            }),
          );
          const receipts = new Map<string, { job: unknown; pod: unknown }>();
          for (const [index, stage] of ["apply", "verify"].entries()) {
            await assert.rejects(attempt(), /cannot read the original migration Pod logs/);
            const held = await assertHeld(index + 1);
            const stages = await readMigrationStages(f);
            assert.equal(Object.keys(stages).length, index + 1);
            const recorded = evidenceObject(stages[stage], `${stage} journal entry`);
            assert.equal(recorded.state, "creating");
            assert.equal(recorded.history, null);
            const jobs = Object.values(evidenceObject(held.jobs, "retained Jobs"));
            assert.equal(jobs.length, 1);
            const pods = Object.entries(evidenceObject(held.pods, "retained Pods"));
            const [onlyPod] = pods;
            assert.ok(pods.length === 1 && onlyPod);
            const [podName, pod] = onlyPod;
            assert.equal(field(pod, "phase"), "Succeeded");
            const attemptPath = `migration-deploy-${stage}`;
            const jobReceipt = await readEvidenceObject(
              f,
              `${attemptPath}/preflight-migration-identity.json`,
            );
            const podReceipt = await readEvidenceObject(
              f,
              `${attemptPath}/preflight-migration-pod-identity.json`,
            );
            assert.equal(jobReceipt.uid, field(field(jobs[0], "metadata"), "uid"));
            assert.equal(podReceipt.uid, field(field(pod, "metadata"), "uid"));
            assert.equal(podReceipt.name, podName);
            assert.match(
              await f.readEvidence(`${attemptPath}/preflight-migration-logs.err`),
              /log stream interrupted/,
            );
            assert.equal(
              existsSync(join(f.evidence, attemptPath, "preflight-migration.log")),
              false,
            );
            await assert.rejects(
              f.run("--resume", "--migration-history-checked"),
              /evidence directory is locked/,
            );
            receipts.set(stage, { job: jobReceipt, pod: podReceipt });
            await writeFile(
              statePath,
              JSON.stringify({
                ...(await f.state()),
                preflight: {
                  ...held,
                  pods: { [podName]: { ...evidenceObject(pod, "original Pod"), logExitCode: 0 } },
                },
              }),
            );
            // The original Job and Pod are terminal, their UIDs still match, and
            // the fixture restored log access for that same Pod.
            await clearSettledMigrationLock(f);
          }
          await attempt();
          const cleaned = await assertHeld(2);
          assert.deepEqual(cleaned.jobs, {});
          assert.deepEqual(cleaned.pods, {});
          const stages = await readMigrationStages(f);
          assert.deepEqual(Object.keys(stages).sort(), ["apply", "verify"]);
          for (const [stage, expected] of receipts) {
            const completed = evidenceObject(stages[stage], `${stage} journal entry`);
            assert.equal(completed.state, "cleaned");
            assert.deepEqual({ job: completed.job, pod: completed.pod }, expected);
          }
          assert.equal(field(stages.verify, "history"), "completed");
        }),
      );

      runs.push(
        t.test(
          "verification rejects pending history, retries only verification, and resumes",
          async (t) => {
            const {
              f,
              statePath,
              stopped,
              databaseSecretName,
              databaseSecret,
              migrationSecrets,
              attempt,
              assertHeld,
            } = await prepare(t);

            // The first Job's classification describes pre-apply history. Only
            // the verification Job may authorize the later Helm phase.
            const applyResult = {
              phase: "Succeeded",
              log: '{"event":"migration.completed","history":"preAuthenticationStates"}\n',
            };
            await writeFile(
              statePath,
              JSON.stringify({
                ...stopped,
                preflightResults: {
                  "--apply-for-installation": applyResult,
                  "--require-current-for-installation": {
                    phase: "Failed",
                    log: '{"event":"migration.failed","code":"MIGRATION_HISTORY_PENDING"}\n',
                  },
                },
              }),
            );
            await assert.rejects(attempt(), /verification Job did not report completed history/);
            const apply = await readEvidenceObject(
              f,
              "migration-deploy-apply/preflight-migration-job.json",
            );
            const verify = await readEvidenceObject(
              f,
              "migration-deploy-verify/preflight-migration-job.json",
            );
            assert.deepEqual(
              podContainers(jobTemplate(evidenceObject(apply.spec, "apply Job")).spec)[0]?.args,
              [...selectedImageMigrationEntry, "--apply-for-installation", "ins_test"],
            );
            assert.deepEqual(
              podContainers(jobTemplate(evidenceObject(verify.spec, "verify Job")).spec)[0]?.args,
              [...selectedImageMigrationEntry, "--require-current-for-installation", "ins_test"],
            );
            assert.deepEqual((await assertHeld(2)).jobs, {});
            const stages = await readMigrationStages(f);
            assert.equal(field(stages.apply, "history"), "preAuthenticationStates");
            assert.equal(field(stages.verify, "history"), "verificationFailed");
            await assert.rejects(
              f.run("--resume", "--migration-history-checked"),
              /Job outcomes or cleanup are unresolved/,
            );
            await assertHeld(2);
            const failed = await f.state();
            await writeFile(
              statePath,
              JSON.stringify({
                ...failed,
                preflightResults: {
                  "--require-current-for-installation": {
                    phase: "Succeeded",
                    log: '{"event":"migration.checked","history":"completed"}\n',
                  },
                },
              }),
            );
            await attempt();
            assert.deepEqual((await assertHeld(3)).jobs, {});
            const retried = await readEvidenceObject(
              f,
              "migration-deploy-verify-2/preflight-migration-job.json",
            );
            assert.notEqual(field(retried.metadata, "name"), field(verify.metadata, "name"));
            assert.deepEqual(
              podContainers(jobTemplate(evidenceObject(retried.spec, "retry Job")).spec)[0]?.args,
              [...selectedImageMigrationEntry, "--require-current-for-installation", "ins_test"],
            );

            // The migrator can now reach an older copy of the same Installation.
            // Its pending history contradicts the successful verification on disk.
            const resume = ["--resume", "--migration-history-checked"];
            const values = join(f.directory, "values.json");
            const originalValues = await stat(values);
            const journal = f.evidence + ".migration-state.json";
            const verified = await readFile(journal);
            await assert.rejects(f.run(...resume), { code: 1, stderr: /pending migrations/ });
            const held = await f.state();
            assert.deepEqual([held.api, held.worker, held.helmSubmissions ?? 0], [0, 0, 0]);
            assert.equal(existsSync(join(f.evidence, "helm-started")), false);
            assert.equal((await stat(values)).ino, originalValues.ino);
            assert.deepEqual(held.secret, stopped.secret);
            assert.deepEqual(await readFile(journal), verified);

            // Resume the same attempt once the database reports the completed history.
            await writeFile(
              statePath,
              JSON.stringify({
                ...held,
                preflightResults: {
                  "--check-for-installation": {
                    phase: "Succeeded",
                    log: '{"event":"migration.checked-for-installation","history":"completed"}\n',
                  },
                },
              }),
            );
            const created = async () =>
              list(requireRecoveryPreflight(await f.state()).created, "preflight creations").length;
            const beforeRejection = await created();
            await runWithInjectedFault(f, "reject-helm-submission", ...resume);
            const rejected = await f.state();
            assert.equal(rejected.helmSubmissions, 1);
            const resumeCreations = (await created()) - beforeRejection;
            assert.ok(resumeCreations > 0);
            assert.equal(existsSync(join(f.evidence, "helm-started")), true);
            await writeFile(
              statePath,
              JSON.stringify({
                ...rejected,
                preflight: {
                  ...requireRecoveryPreflight(rejected),
                  secrets: {
                    ...migrationSecrets,
                    [databaseSecretName]: {
                      metadata: { ...databaseSecret.metadata, resourceVersion: "2" },
                    },
                  },
                },
              }),
            );
            await assert.rejects(f.run(...resume), /migrator or database CA Secret changed/);
            assert.equal((await f.state()).helmSubmissions, 1);

            const writers = evidenceObject(
              rejected.deploymentIdentities,
              "stopped writer Deployment identities",
            );
            const api = evidenceObject(writers.api, "stopped API Deployment identity");
            const worker = evidenceObject(writers.worker, "stopped worker Deployment identity");
            const handoff = await readEvidenceObject(f, "database-migration-handoff.json");
            const generation = field(handoff.api, "generation");
            const workerGeneration = field(handoff.worker, "generation");
            assert.ok(typeof generation === "number" && typeof workerGeneration === "number");
            const restoreWriters = async (status: string, identities = writers) => {
              const state = await f.state();
              await writeFile(
                statePath,
                JSON.stringify({
                  ...state,
                  helmStatus: status,
                  preflight: { ...requireRecoveryPreflight(state), secrets: migrationSecrets },
                  deploymentIdentities: identities,
                }),
              );
            };
            const stoppedState = async () => {
              const { version, helmSubmissions, dispatches, api, worker } = await f.state();
              return {
                version,
                helmSubmissions,
                dispatches,
                api,
                worker,
                events: await f.events(),
              };
            };
            const protectedState = async () =>
              Promise.all(
                [
                  join(f.directory, "values.json"),
                  join(f.directory, "installation.json"),
                  join(f.evidence, "helm-started"),
                  join(f.evidence, "database-migration-handoff.json"),
                  `${f.evidence}.migration-state.json`,
                ].map(async (path) => ({
                  digest: createHash("sha256")
                    .update(await readFile(path))
                    .digest("hex"),
                  inode: (await stat(path)).ino,
                })),
              );
            const progress = async () => ({
              attempts: (await readdir(join(f.evidence, "helm-attempts"))).length,
              preflights: (await readdir(f.evidence)).filter((name) =>
                name.startsWith("upgrade-preflight-resume."),
              ).length,
              created: await created(),
            });

            // A rejected Helm submission can leave the same revision failed. A
            // replacement API Deployment must refuse before allocating another attempt.
            const stoppedRelease = await stoppedState();
            const originalFiles = await protectedState();
            const beforeRetry = await progress();
            const apiChanged = { code: 1, stderr: /api Deployment changed/i };
            for (const [identities, refusal] of [
              [{ ...writers, api: { ...api, uid: "replacement-api" } }, apiChanged],
              [
                {
                  ...writers,
                  worker: {
                    ...worker,
                    generation: workerGeneration + 1,
                    resourceVersion: String(Number(worker.resourceVersion) + 1),
                  },
                },
                { code: 1, stderr: /worker Deployment changed/i },
              ],
            ] as const) {
              await restoreWriters("failed", identities);
              await assert.rejects(f.run(...resume), refusal);
              assert.deepEqual(await progress(), beforeRetry);
              assert.deepEqual(await stoppedState(), stoppedRelease);
              assert.deepEqual(await protectedState(), originalFiles);
            }

            // Let the next resume pass startup preflight and read the drained Pods
            // before the API Deployment rolls to a new generation.
            await restoreWriters("deployed");
            const kubectl = join(f.directory, "bin", "kubectl");
            const marker = join(f.directory, "changed-api-generation");
            const passed = (await readdir(f.evidence)).filter(
              (name) =>
                name.startsWith("upgrade-preflight-resume.") &&
                existsSync(join(f.evidence, name, "startup-preflight-passed")),
            ).length;
            await rename(kubectl, `${kubectl}.fixture`);
            await writeFile(
              kubectl,
              `#!/bin/bash
set -eu
root=\${0%/bin/kubectl}
case " $* " in
  *" get pods --selector app.kubernetes.io/name=openclaw-enterprise,"*)
    shopt -s nullglob
    passed=("$root"/evidence/upgrade-preflight-resume.*/startup-preflight-passed)
    if [[ ! -f "$root/changed-api-generation" ]] && ((\${#passed[@]} > ${passed})); then
      "$0.fixture" "$@"
      jq --argjson generation ${generation + 1} '.deploymentIdentities.api |=
        (.generation = $generation | .resourceVersion |= (tonumber + 1 | tostring))' \\
        "$root/state.json" >"$root/state.next"
      mv "$root/state.next" "$root/state.json"
      touch "$root/changed-api-generation"
      exit 0
    fi
    ;;
esac
exec "$0.fixture" "$@"
`,
              { mode: 0o700 },
            );
            await assert.rejects(f.run(...resume), apiChanged);
            assert.ok(existsSync(marker), "expected the generation change after writer drain");
            assert.deepEqual(await progress(), {
              attempts: beforeRetry.attempts + 1,
              preflights: beforeRetry.preflights + 1,
              created: beforeRetry.created + resumeCreations,
            });
            assert.deepEqual(await stoppedState(), stoppedRelease);
            assert.deepEqual(await protectedState(), originalFiles);

            // Retry with the original handoff. Losing Helm's success response must
            // not replay the accepted submission or the migration Jobs.
            await restoreWriters("failed");
            await runWithInjectedFault(f, "lost-helm-response", ...resume);
            const accepted = await f.state();
            assert.equal(accepted.helmSubmissions, 2);
            assert.equal(accepted.version, Number(rejected.version) + 1);
            const acceptedProgress = await progress();
            const acceptedFiles = await protectedState();
            await restoreWriters("deployed", {
              ...writers,
              api: {
                ...api,
                generation: generation + 1,
                resourceVersion: String(Number(api.resourceVersion) + 1),
              },
            });
            await f.run("--resume");
            assert.deepEqual(await progress(), acceptedProgress);
            assert.deepEqual(await protectedState(), acceptedFiles);
            assert.deepEqual(await stoppedState(), {
              ...stoppedRelease,
              version: accepted.version,
              helmSubmissions: 2,
              api: 1,
              worker: 1,
              events: [...stoppedRelease.events, "migration"],
            });
            assert.deepEqual(acceptedFiles.at(-1), originalFiles.at(-1));
          },
        ),
      );

      const busy = '{"event":"migration.failed","code":"MIGRATION_DATABASE_BUSY"}\n';
      const completed = '{"event":"migration.completed","history":"completed"}\n';
      for (const [name, phase, log] of [
        ["busy migration names the lock while keeping the original Job", "Failed", busy],
        [
          "a check result alongside completion holds the original apply Job",
          "Succeeded",
          completed + '{"event":"migration.checked","history":"providerCompleted"}\n',
        ],
        ["conflicting apply receipts hold a successful Job", "Succeeded", completed + busy],
        ["conflicting apply receipts do not diagnose a lock", "Failed", busy + completed],
      ] as const) {
        runs.push(
          t.test(name, async (t) => {
            const { f, statePath, stopped, attempt, assertHeld } = await prepare(t);
            const marker = "private-job-marker";
            await writeFile(
              statePath,
              JSON.stringify({
                ...stopped,
                preflightResults: {
                  "--apply-for-installation": {
                    phase,
                    log: marker + "\n" + log,
                  },
                },
              }),
            );
            await assert.rejects(attempt(), (error: Error & { stderr?: string }) => {
              const message = error.stderr ?? "";
              assert.equal(message.includes("MIGRATION_DATABASE_BUSY"), log === busy);
              assert.match(message, /migration-deploy-apply\/preflight-migration\.log/);
              assert.match(message, /Do not replay the Job/);
              assert.equal(message.includes(marker), false);
              return true;
            });
            assert.equal(field((await readMigrationStages(f)).apply, "state"), "creating");
            await assert.rejects(attempt(), /evidence directory is locked/);
            await assertHeld(1);
          }),
        );
      }

      runs.push(
        t.test("an older candidate rejecting guarded apply never advances", async (t) => {
          const { f, statePath, stopped, attempt, assertHeld } = await prepare(t);

          await writeFile(
            statePath,
            JSON.stringify({
              ...stopped,
              preflightResults: {
                "--apply-for-installation": {
                  phase: "Failed",
                  log: '{"event":"migration.failed","code":"MIGRATION_FAILED"}\n',
                },
              },
            }),
          );
          await assert.rejects(
            attempt(),
            /apply Job did not succeed with a valid migration result/,
          );
          const retained = await assertHeld(1);
          assert.equal(Object.keys(evidenceObject(retained.jobs, "retained apply Job")).length, 1);
          const apply = await readEvidenceObject(
            f,
            "migration-deploy-apply/preflight-migration-job.json",
          );
          assert.deepEqual(
            podContainers(jobTemplate(evidenceObject(apply.spec, "apply Job")).spec)[0]?.args,
            [...selectedImageMigrationEntry, "--apply-for-installation", "ins_test"],
          );
          const stages = await readMigrationStages(f);
          assert.deepEqual(Object.keys(stages), ["apply"]);
          assert.equal(field(stages.apply, "state"), "creating");
          assert.equal(field(stages.apply, "history"), null);
          await assert.rejects(attempt(), /evidence directory is locked/);
          await assertHeld(1);
        }),
      );

      runs.push(
        t.test("credential rotation refuses verification after apply cleanup starts", async (t) => {
          const prepared = await prepare(t);
          const {
            f,
            statePath,
            databaseSecretName,
            databaseSecret,
            migrationSecrets,
            attempt,
            assertHeld,
          } = prepared;
          const { known, preflight } = await stopAtApplyCleanup(prepared);
          // Independently settle the original Job and Pod, then rotate the credential.
          await writeFile(
            statePath,
            JSON.stringify({
              ...known,
              preflightFault: null,
              preflight: {
                ...preflight,
                jobs: {},
                pods: {},
                secrets: {
                  ...migrationSecrets,
                  [databaseSecretName]: {
                    metadata: { ...databaseSecret.metadata, resourceVersion: "2" },
                  },
                },
              },
            }),
          );
          await clearSettledMigrationLock(f);
          await assert.rejects(attempt(), /migrator or database CA Secret changed/);
          await assertHeld(1);
        }),
      );

      runs.push(
        t.test(
          "cleaning-state recovery observes the original Job and Pod without deleting them again",
          async (t) => {
            const prepared = await prepare(t);
            const { f, statePath, migrationSecrets, attempt, assertHeld } = prepared;
            const { known, preflight, job, pod } = await stopAtApplyCleanup(prepared);
            const originalResource = `job.batch/${job.name}`;
            const beforeCleanup = await readDeleteRequests(f);
            const originalDelete = {
              resource: originalResource,
              uid: job.uid,
              propagationPolicy: "Foreground",
            };
            assert.deepEqual(
              beforeCleanup.filter(({ resource }) => resource === originalResource),
              [originalDelete],
            );
            const credentials = await f.readEvidence("migration-secret-identities.json");
            assert.deepEqual(preflight.secrets, migrationSecrets);
            // An independent actor settled the original objects after the prior process exited.
            // Recovery may now verify the database, but must not replay DELETE for either object.
            await writeFile(
              statePath,
              JSON.stringify({
                ...known,
                preflightFault: null,
                preflight: { ...preflight, jobs: {}, pods: {} },
              }),
            );
            await clearSettledMigrationLock(f);
            await attempt();
            const cleaned = await assertHeld(2);
            assert.deepEqual(cleaned.jobs, {});
            assert.deepEqual(cleaned.pods, {});
            assert.deepEqual(cleaned.secrets, migrationSecrets);
            assert.equal(await f.readEvidence("migration-secret-identities.json"), credentials);

            const stages = await readMigrationStages(f);
            assert.deepEqual(Object.keys(stages).sort(), ["apply", "verify"]);
            assert.equal(field(stages.apply, "state"), "cleaned");
            assert.deepEqual(field(stages.apply, "job"), job);
            assert.deepEqual(field(stages.apply, "pod"), pod);
            assert.equal(field(stages.verify, "state"), "cleaned");
            assert.equal(field(stages.verify, "history"), "completed");
            const verify = evidenceObject(field(stages.verify, "job"), "verification Job receipt");
            assert.notEqual(verify.uid, job.uid);
            assert.deepEqual((await readDeleteRequests(f)).slice(beforeCleanup.length), [
              {
                resource: `job.batch/${verify.name}`,
                uid: verify.uid,
                propagationPolicy: "Foreground",
              },
            ]);
          },
        ),
      );

      await Promise.all(runs);
    },
  );

  test("upgrade startup checks both writers for direct access and shared public routing", async (t) => {
    if (skipWithoutHelm(t, realHelm)) {
      return;
    }
    const channels = { purpose: "channels", hostname: "channels.preview.example.net" };
    const sandbox = { purpose: "sandbox", hostname: "*.preview.example.net" };
    // Private-only and converted preview-only releases have separate coverage below.
    for (const domains of [[], [channels], [sandbox, channels]]) {
      const enabled = domains.length > 0;
      await t.test(
        enabled ? domains.map((domain) => domain.purpose).join(" and ") : "direct",
        async (t) => {
          const f = await fixture(t, {
            controllerOnly: true,
            chart: {
              values: (values) => ({
                ...values,
                agentNativeAdmin: { ...asRecord(values.agentNativeAdmin), enabled },
                gatewayRouting: enabled
                  ? {
                      ...values.gatewayRouting,
                      public: {
                        domains,
                        tlsSecretName: "public-tls",
                        ingressPeers: [{ namespaceSelector: { matchLabels: { team: "ingress" } } }],
                      },
                    }
                  : { enabled: false },
              }),
              installation: (installation) => {
                if (!enabled) {
                  installation.drivers.compute.configuration.network.gatewayClients = [
                    { namespace: "system", podLabels: { app: "operator" } },
                  ];
                }
                return installation;
              },
            },
          });
          await f.run("--preflight-only");
          for (const component of ["api", "worker"]) {
            assert.match(
              await f.readEvidence(`preflight-${component}.log`),
              /installation-startup-ready/,
            );
          }
          await assertStoppedBeforeWriters(f);
        },
      );
    }
  });

  test("a preview conversion survives a lost Helm response and preserves Installation identity", async (t) => {
    if (skipWithoutHelm(t, realHelm)) {
      return;
    }
    const ingressPeers = [{ namespaceSelector: { matchLabels: { team: "edge" } } }];
    const f = await fixture(t, {
      controllerOnly: true,
      chart: {
        values: (values) => ({
          ...values,
          gatewayRouting: {
            gatewayClassName: "eg",
            apiKeySecretName: "occ-private-gateway-key",
            envoyHttpsTargetPort: "10443",
            tenantGatewayPort: "8080",
            sandbox: {
              enabled: true,
              domain: "preview.example.net",
              listenerPort: 9443,
              tlsSecretName: "preview-tls",
              ingressPeers,
            },
          },
        }),
        installation: (installation) => {
          // A package-free selection can name its Kubernetes Driver locally.
          installation.drivers.compute.id = "regional-compute";
          installation.drivers.compute.configuration.gatewayRouting = {
            gatewayNamespace: "system",
            gatewayName: "oce-agent-gateways",
            envoyNamespace: "envoy-gateway-system",
            endpointPort: 4443,
            envoyHttpsTargetPort: 10443,
            sandbox: { domain: "preview.example.net", publicPort: 7443 },
          };
          return installation;
        },
      },
    });
    const values = evidenceObject(
      await yamlFile(join(f.directory, "values.json")),
      "legacy values",
    );
    const installation = evidenceObject(
      await yamlFile(join(f.directory, "installation.json")),
      "legacy Installation",
    );
    const compute = evidenceObject(field(installation.drivers, "compute"), "Compute");
    delete evidenceObject(compute.configuration, "configuration").gatewayRouting;
    const domains = [{ hostname: "*.preview.example.net", purpose: "sandbox" }];
    values.gatewayRouting = {
      gatewayClassName: "eg",
      tenantGatewayPort: "8080",
      private: {
        apiKeySecretName: "occ-private-gateway-key",
        listenerPort: 443,
        endpointPort: 4443,
      },
      public: {
        listenerPort: 9443,
        externalPort: 7443,
        tlsSecretName: "preview-tls",
        ingressPeers,
        domains,
      },
    };
    const proposed = join(f.directory, "converted-values.json");
    const config = join(f.directory, "converted-installation.json");
    await writeFile(proposed, JSON.stringify(values), { mode: 0o600 });
    await writeFile(config, JSON.stringify(installation), { mode: 0o600 });
    const args = ["--candidate-values", proposed, "--candidate-installation", config];
    const before = evidenceObject((await f.state()).secret, "original Secret");
    // Helm renders the release and both Jobs run the real candidate startup code.
    // The fixture loses the Helm acknowledgement after accepting the submission.
    await runWithInjectedFault(f, "lost-helm-response", ...args);
    await f.run(...args, "--resume");
    const state = await f.state();
    assert.equal(state.helmSubmissions, 1);
    const after = evidenceObject(state.secret, "updated Secret");
    assert.equal(field(after.metadata, "uid"), field(before.metadata, "uid"));
    assert.deepEqual(field(after.metadata, "annotations"), field(before.metadata, "annotations"));
    const data = evidenceObject(after.data, "updated Secret data");
    assert.equal(data.retained, field(before.data, "retained"));
    assert.ok(typeof data["installation.yaml"] === "string");
    const bytes = Buffer.from(data["installation.yaml"], "base64");
    assert.deepEqual(JSON.parse(bytes.toString()), installation);
    const submitted = evidenceObject(
      await yamlFile(join(f.directory, "live-values")),
      "submitted values",
    );
    assert.equal(
      field(submitted.controlPlane, "installationChecksum"),
      createHash("sha256").update(bytes).digest("hex"),
    );
    for (const component of ["api", "worker"]) {
      const job = await readEvidenceObject(f, `preflight-${component}-job.json`);
      const pod = jobTemplate(evidenceObject(job.spec, "Job spec"));
      const env = containerEnvironment(podContainers(pod.spec)[0]!);
      const input = env.find((entry) => entry.name === "OCC_CHART_GATEWAY_ROUTING");
      assert.ok(typeof input?.value === "string");
      const effective = JSON.parse(input.value);
      assert.equal(effective.endpointPort, 4443);
      assert.equal(effective.envoyHttpsTargetPort, 10443);
      assert.equal(effective.tenantGatewayPort, 8080);
      assert.deepEqual(effective.public, { externalPort: 7443, domains });
      assert.match(
        await f.readEvidence(`preflight-${component}.log`),
        /installation-startup-ready/,
      );
    }
  });

  test("startup preflight runs before the chart creates runtime audit certificates", async (t) => {
    if (skipWithoutHelm(t, realHelm)) {
      return;
    }
    const f = await fixture(t, {
      controllerOnly: true,
      chart: {
        values: (values) => ({
          ...values,
          controlPlaneAudit: { enabled: true },
          gatewayRouting: { ...values.gatewayRouting, enabled: true },
        }),
        installation: (installation) => installation,
      },
    });
    // This release has a routed Gateway and audit enabled, but no runtime TLS Secrets yet.
    // Neither Job can depend on resources Helm has yet to create.
    await f.run("--preflight-only");
    for (const component of ["api", "worker"]) {
      const job = await readEvidenceObject(f, `preflight-${component}-job.json`);
      const pod = jobTemplate(evidenceObject(job.spec, "Job spec"));
      const application = podContainers(pod.spec)[0]!;
      const runtimeOnly = new Set(["runtime-audit-tls", "runtime-audit-ca"]);
      const mounts = evidenceArray(application.volumeMounts, "mounts");
      for (const volume of [...podVolumes(pod.spec), ...mounts]) {
        const name = field(volume, "name");
        assert.ok(
          typeof name === "string" && !runtimeOnly.has(name),
          `${component} Job requires ${name}`,
        );
      }
      // The startup check must still read the candidate Installation with audit enabled.
      assert.ok(podVolumes(pod.spec).some((v) => v.name === "installation-startup"));
      assert.ok(
        containerEnvironment(application).some((v) => v.name === "OCC_CHART_RUNTIME_AUDIT"),
      );
      assert.match(
        await f.readEvidence(`preflight-${component}.log`),
        /installation-startup-ready/,
      );
    }
    await assertStoppedBeforeWriters(f);
  });

  test(
    "the image-upgrade startup preflight validates the API's mounted theme before stopping writers",
    { concurrency: true },
    async (t) => {
      if (skipWithoutHelm(t, realHelm)) {
        return;
      }
      const runs: Promise<void>[] = [];
      for (const [name, theme, failure] of [
        [
          "valid",
          { schemaVersion: 1, displayName: "Example Console", colors: { accent: "#2457C5" } },
          null,
        ],
        [
          "invalid color",
          { schemaVersion: 1, colors: { accent: "blue" } },
          /colors must use supported roles/,
        ],
        [
          "missing image",
          { schemaVersion: 1, logo: "missing.png" },
          /cannot read the configured bundle/,
        ],
      ] as const) {
        runs.push(
          t.test(name, async (t) => {
            const themeName = "console-theme-reviewed";
            const f = await fixture(t, {
              controllerOnly: true,
              chart: {
                values: (values) => ({
                  ...values,
                  controlPlaneAudit: { enabled: true },
                  gatewayRouting: { ...values.gatewayRouting, enabled: true },
                  api: { ...values.api, consoleTheme: { configMapName: themeName } },
                }),
                installation: (installation) => installation,
                configMaps: { [themeName]: { data: { "theme.json": JSON.stringify(theme) } } },
              },
            });
            // Helm renders the real theme mount. The generated Pod command runs real source
            // loaders against actual files; only external cluster command protocols are fixtures.
            if (failure) {
              await assert.rejects(f.run("--preflight-only"), (error) => {
                const stderr = commandStderr(error);
                return (
                  /the selected controller image cannot start the api with the candidate Installation:/.test(
                    stderr,
                  ) &&
                  /No OCC writer was stopped/.test(stderr) &&
                  failure.test(stderr)
                );
              });
              const state = await assertStoppedBeforeWriters(f);
              assert.deepEqual(
                list(requireRecoveryPreflight(state).deleted, "preflight deletions")
                  .map((resource) => {
                    assert.ok(typeof resource === "string");
                    return resource.split("/")[0];
                  })
                  .sort(),
                [
                  "job.batch",
                  "job.batch",
                  "job.batch",
                  "networkpolicy.networking.k8s.io",
                  "secret",
                ],
              );
              assert.match(await f.readEvidence("preflight-api.log"), failure);
              assert.match(
                await f.readEvidence("preflight-worker.log"),
                /installation-startup-ready/,
              );
            } else {
              const result = await f.run("--preflight-only");
              assert.match(result.stdout, /preflight/i);
              await assertStoppedBeforeWriters(f);
            }
          }),
        );
      }
      await Promise.all(runs);
    },
  );

  // The 2026-09-28 release example offered DevDay Presets through presets.files; later
  // images no longer ship those files (finding 436). The selected controller image must
  // reject that Installation before quiescence, so the old release keeps serving.
  test("an Installation the selected controller image cannot load stops before any writer stops", async (t) => {
    if (skipWithoutHelm(t, realHelm)) {
      return;
    }
    const f = await fixture(t, {
      controllerOnly: true,
      chart: {
        installation: (installation) => ({
          ...installation,
          presets: { includeDefaults: true, files: ["/app/deploy/presets/devday.json"] },
        }),
      },
    });
    await assert.rejects(f.run(), (error) => {
      const stderr = commandStderr(error);
      return /cannot start the api with the candidate Installation: .*Preset file \/app\/deploy\/presets\/devday\.json is unavailable\..*No OCC writer was stopped/s.test(
        stderr,
      );
    });
    // All three preflight Jobs and their dependencies are removed after the refusal.
    const state = await assertStoppedBeforeWriters(f);
    // Both components fail the same way, and both logs are saved (finding 447).
    for (const component of ["api", "worker"]) {
      assert.match(
        await f.readEvidence(`preflight-${component}.log`),
        /Preset file \/app\/deploy\/presets\/devday\.json is unavailable\./,
      );
    }
    assert.deepEqual(
      list(requireRecoveryPreflight(state).deleted, "preflight deletions")
        .map((resource) => {
          assert.ok(typeof resource === "string");
          return resource.split("/")[0];
        })
        .sort(),
      ["job.batch", "job.batch", "job.batch", "networkpolicy.networking.k8s.io", "secret"],
    );
  });

  test("a Driver refusal preserves field diagnostics before upgrade quiescence", async (t) => {
    if (skipWithoutHelm(t, realHelm)) {
      return;
    }
    const f = await fixture(t, {
      controllerOnly: true,
      chart: {
        installation: (installation) => {
          installation.drivers.compute.configuration.runtime.gatewayStorageClassName = "Bad_Class";
          return installation;
        },
      },
    });
    await assert.rejects(f.run(), (error) => {
      const stderr = commandStderr(error);
      assert.match(
        stderr,
        /cannot start the api with the candidate Installation: .*DRIVER_CONFIGURATION_INVALID.*No OCC writer was stopped/s,
      );
      assert.doesNotMatch(stderr, /Bad_Class/);
      return true;
    });
    await assertStoppedBeforeWriters(f);
    for (const component of ["api", "worker"]) {
      const log = await f.readEvidence(`preflight-${component}.log`);
      const line = log
        .split("\n")
        .find((line) => line.startsWith("DRIVER_CONFIGURATION_INVALID: "));
      assert.ok(line, log);
      assert.deepEqual(JSON.parse(line.slice("DRIVER_CONFIGURATION_INVALID: ".length)), [
        {
          path: "/runtime/gatewayStorageClassName",
          code: "INVALID_FORMAT",
          message:
            "SQLite-compatible gateway storage class must be a DNS-safe Kubernetes resource name.",
        },
      ]);
    }
  });

  // The API and worker read the stored Installation name from the database and refuse
  // one that breaks the Name rule (INSTALLATION_NAME_INVALID). The preflight Pods check
  // the name OCC returns with the selected image's rule, so the refusal comes before any
  // writer stops instead of after (dogfood D525). The Pod carries the stored name as JSON,
  // so a trailing no-break space survives and a line break (a control character) gets the
  // same refusal rather than a parse failure. Each case reads a different component's Pod.
  for (const [name, installationName, component, ...flags] of [
    [
      "a stored Installation name that breaks the Name rule stops before any writer stops",
      "Production\u00a0",
      "api",
    ],
    [
      "preflight-only refuses a stored Installation name with a line break",
      "Production\n",
      "worker",
      "--preflight-only",
    ],
  ] as const) {
    test(name, async (t) => {
      if (skipWithoutHelm(t, realHelm)) {
        return;
      }
      const f = await fixture(t, {
        controllerOnly: true,
        installationName,
        chart: { installation: (installation) => installation },
      });
      await assert.rejects(f.run(...flags), (error) => {
        const stderr = commandStderr(error);
        for (const stopped of ["api", "worker"]) {
          assert.match(
            stderr,
            new RegExp(
              `the ${stopped} startup preflight stopped: The stored Installation name breaks the Name rule: 1 to 200 characters, .*\\. \\(INSTALLATION_NAME_INVALID\\) No OCC writer was stopped; the old release keeps serving\\. Rename the Installation as in docs/guides/deploy/production-upgrade-recovery\\.md#correct-an-invalid-installation-name`,
            ),
          );
        }
        return true;
      });
      await assertStoppedBeforeWriters(f);
      const pod = await readPreflightPod(f, component);
      const container = podContainers(pod.spec)[0];
      assert.ok(container);
      assert.deepEqual(
        containerEnvironment(container).find(
          (variable) => variable.name === "OCC_UPGRADE_PREFLIGHT_INSTALLATION_NAME",
        ),
        {
          name: "OCC_UPGRADE_PREFLIGHT_INSTALLATION_NAME",
          value: JSON.stringify(installationName),
        },
      );
    });
  }

  // An OCC that returns no stored name cannot be checked, so the upgrade stops while
  // building the first preflight Pod, before it creates one or stops a writer.
  test("an Installation read without a stored name stops before any preflight Pod", async (t) => {
    if (skipWithoutHelm(t, realHelm)) {
      return;
    }
    const f = await fixture(t, {
      controllerOnly: true,
      installationName: null,
      chart: { installation: (installation) => installation },
    });
    await assert.rejects(f.run(), (error) => {
      const stderr = commandStderr(error);
      assert.match(
        stderr,
        /upgrade-startup-preflight: OCC did not return the stored Installation name\./,
      );
      assert.match(
        stderr,
        /cannot build the api startup preflight Job from the rendered chart; no OCC writer was stopped\./,
      );
      return true;
    });
    // Only the NetworkPolicy and Secret were created, and both are removed again.
    const state = await assertStoppedBeforeWriters(f);
    assert.deepEqual(
      list(requireRecoveryPreflight(state).deleted, "preflight deletions")
        .map((resource) => {
          assert.ok(typeof resource === "string");
          return resource.split("/")[0];
        })
        .sort(),
      ["networkpolicy.networking.k8s.io", "secret"],
    );
  });

  test("startup preflight checks OpenShell bearer access without operator keys", async (t) => {
    assert.ok(realHelm, "helm is required to exercise the stock chart");
    const directory = await temporaryDirectory(t, "openshell-bearer-");
    const token = join(directory, "synthetic-bearer");
    const f = await fixture(t, {
      controllerOnly: true,
      chart: {
        values: (values) => ({
          ...values,
          backend: { openshell: { operatorSecretName: "gateway-operator" } },
        }),
        installation: (installation) => {
          const selected = createCredentialProxyInstallationConfiguration();
          const backend = openShellBackend(selected);
          const configuration = evidenceObject(backend.configuration, "OpenShell configuration");
          evidenceObject(configuration.auth, "OpenShell bearer configuration").path = token;
          configuration.operatorTls = {
            certificatePath: "/etc/openclaw/openshell-operator/tls.crt",
            privateKeyPath: "/etc/openclaw/openshell-operator/tls.key",
          };
          delete evidenceObject(backend.drivers, "OpenShell Driver links").credential_proxy;
          const drivers = evidenceObject(selected.drivers, "OpenShell Drivers");
          installation.backend = selected.backend;
          installation.drivers.sandbox = drivers.sandbox;
          const compute = installation.drivers.compute.configuration;
          compute.network.excludedCidrs =
            selected.drivers.compute.configuration.network.excludedCidrs;
          compute.servicePrincipalCredentials = { mode: "disabled" };
          installation.drivers.credential_gateway = drivers.credential_gateway;
          return installation;
        },
      },
    });
    await assert.rejects(f.run("--preflight-only"), (error) => {
      const stderr = commandStderr(error);
      assert.match(stderr, /OpenShell bearer token file must be readable in this Pod/);
      assert.match(stderr, /Exact names can reach private DNS answers/);
      assert.match(stderr, /anonymous GitHub clone and fetch/);
      assert.match(stderr, /every sandbox process to GET that repository's public metadata/);
      return true;
    });
    for (const component of ["api", "worker"]) {
      const log = await f.readEvidence(`preflight-${component}.log`);
      assert.match(log, /OpenShell bearer token file must be readable/);
      assert.ok(!log.includes(token));
      // Startup checks can validate operator paths without reading Provider values.
      const pod = await readPreflightPod(f, component);
      assert.ok(!podVolumes(pod.spec).some((v) => v.name === "openshell-operator"));
      assert.ok(
        !evidenceArray(podContainers(pod.spec)[0]!.volumeMounts, "mounts").some(
          (mount) => field(mount, "name") === "openshell-operator",
        ),
      );
    }
    await assertStoppedBeforeWriters(f);

    // Run the emitted commands with a synthetic file visible to the API only.
    await writeFile(token, "synthetic-file-content", { mode: 0o644 });
    const api = await f.runIdentityCheck("api", "job", undefined, [token]);
    assert.equal(api.phase, "Succeeded", typeof api.log === "string" ? api.log : "");
    assert.ok(typeof api.log === "string", "expected api preflight output");
    assert.match(api.log, /^installation-startup-ready$/m);
    assert.ok(!api.log.includes("synthetic-file-content"));
    await rm(token);
    const worker = await f.runIdentityCheck("worker", "job");
    assert.equal(worker.phase, "Failed", typeof worker.log === "string" ? worker.log : "");
    assert.ok(typeof worker.log === "string", "expected worker preflight output");
    assert.match(worker.log, /OpenShell bearer token file must be readable/);

    // mTLS has separate certificate projections and does not select a bearer file.
    const state = await f.state();
    const data = evidenceObject(
      evidenceObject(state.secret, "live Installation Secret").data,
      "live Installation Secret data",
    );
    const encodedInstallation = data["installation.yaml"];
    assert.ok(
      typeof encodedInstallation === "string",
      "expected the live Installation Secret data",
    );
    const installation = readJsonObject(
      Buffer.from(encodedInstallation, "base64").toString("utf8"),
      "live Installation",
    );
    const backend = openShellBackend(installation);
    evidenceObject(backend.configuration, "OpenShell configuration").auth = {
      mode: "mtls",
      certificatePath: "/synthetic/tls.crt",
      privateKeyPath: "/synthetic/tls.key",
    };
    data["installation.yaml"] = Buffer.from(JSON.stringify(installation)).toString("base64");
    await writeFile(join(f.directory, "state.json"), JSON.stringify(state));
    const mtls = await f.runIdentityCheck("worker", "job");
    assert.equal(mtls.phase, "Succeeded", typeof mtls.log === "string" ? mtls.log : "");
  });

  // The installed controller refuses network.excludedCidrs and the selected one requires
  // it for OpenShell, so no separate Installation change can add the key first. The
  // refusal must name the one supported step, and that candidate must start both writers.
  test("an OpenShell Installation without cluster exclusions upgrades with them in the candidate Installation", async (t) => {
    if (skipWithoutHelm(t, realHelm)) {
      return;
    }
    let exclusions: unknown;
    const chart: NonNullable<RecoveryFixtureOptions["chart"]> = {
      installation: (installation) => {
        const network = installation.drivers.compute.configuration.network;
        exclusions = network.excludedCidrs;
        delete network.excludedCidrs;
        return installation;
      },
    };
    const unchanged = await fixture(t, { agent: true, chart });
    await assert.rejects(unchanged.run("--preflight-only"), (error) => {
      const stderr = commandStderr(error);
      // The controller's own refusal stays in the message beside the remedy.
      for (const component of ["api", "worker"]) {
        assert.ok(
          stderr.includes(
            `the selected controller image cannot start the ${component} with the candidate Installation: `,
          ),
          stderr,
        );
      }
      assert.match(stderr, /"path":"\/drivers\/compute\/configuration\/network\/excludedCidrs"/);
      assert.match(
        stderr,
        /No OCC writer was stopped; add the cluster's Pod, Service and node CIDRs as drivers\.compute\.configuration\.network\.excludedCidrs to a private copy of the Installation, pass it with --candidate-installation/,
      );
      return true;
    });
    await assertStoppedBeforeWriters(unchanged);

    const f = await fixture(t, { agent: true, candidates: true, chart });
    const candidate = readJsonObject(
      await readFile(join(f.directory, "installation.json"), "utf8"),
      "installed Installation",
    );
    const compute = evidenceObject(
      evidenceObject(candidate.drivers, "Drivers").compute,
      "Compute Driver",
    );
    const configuration = evidenceObject(compute.configuration, "Compute configuration");
    evidenceObject(configuration.network, "Compute network").excludedCidrs = exclusions;
    await writeFile(join(f.directory, "candidate-installation.json"), JSON.stringify(candidate));
    const { stdout } = await f.run("--preflight-only");
    assert.match(stdout, /^Preflight passed; no OCC writer was stopped\./m);
    for (const component of ["api", "worker"]) {
      assert.match(
        await f.readEvidence(`preflight-${component}.log`),
        /^installation-startup-ready$/m,
      );
    }
  });

  // Releases with the shared tenant namespace refuse to start on a single-cluster
  // Installation that still has split-layout Gateway storage. The startup preflight
  // runs that Compute check with the selected image before quiescence, so the old
  // release keeps serving and the operator is pointed at the documented options.
  test("split-layout Gateway storage stops the startup preflight before any writer stops", async (t) => {
    if (skipWithoutHelm(t, realHelm)) {
      return;
    }
    const namespaceId = "ns_split_00000000-0000-4000-8000-000000000001";
    const f = await fixture(t, {
      controllerOnly: true,
      chart: { installation: (installation) => installation },
      kubernetesNamespaces: [
        {
          metadata: {
            name: kubernetesGatewayNamespaceName(namespaceId),
            labels: { "openclaw.dev/gateway-namespace": namespaceId },
          },
        },
      ],
    });
    await assert.rejects(f.run(), (error) => {
      const stderr = commandStderr(error);
      for (const component of ["api", "worker"]) {
        assert.match(
          stderr,
          new RegExp(
            `the ${component} startup preflight stopped: Kubernetes Compute startup preflight refused the candidate release: Existing split-layout Gateway storage prevents this single-cluster upgrade\\..* No OCC writer was stopped\\. See docs/reference/drivers/kubernetes-compute\\.md#existing-split-layout-installations\\.`,
          ),
        );
      }
      return true;
    });
    // Each Pod refused the layout during Compute preflight, before the database identity check.
    assert.equal(f.databaseSessions.length, 0);
    assert.equal(f.kubernetesReads.filter((path) => path === "/api/v1/namespaces").length, 2);
    await assertStoppedBeforeWriters(f);
  });

  // A Kubernetes API the preflight Pod cannot use is not a refusal of the release:
  // the helper points to the evidence for the failed Pod before suggesting any access change.
  test("a denied Kubernetes API stops the startup preflight as incomplete", async (t) => {
    if (skipWithoutHelm(t, realHelm)) {
      return;
    }
    const f = await fixture(t, {
      controllerOnly: true,
      chart: { installation: (installation) => installation },
      kubernetesDenied: true,
    });
    await assert.rejects(f.run(), (error) => {
      const stderr = commandStderr(error);
      for (const component of ["api", "worker"]) {
        assert.match(
          stderr,
          new RegExp(
            `the ${component} startup preflight stopped: Kubernetes Compute startup preflight could not complete: .* No OCC writer was stopped\\. Inspect preflight-${component}\\.log, preflight-${component}-status\\.json, preflight-${component}-job\\.json and preflight-networkpolicy\\.json before changing access`,
          ),
        );
      }
      assert.doesNotMatch(stderr, /refused the candidate release|split-layout/);
      return true;
    });
    await assertStoppedBeforeWriters(f);

    // A log can end before the cause. The prefix alone cannot establish a missing grant.
    const log = await f.readEvidence("preflight-api.log");
    const prefix = "Kubernetes Compute startup preflight could not complete:";
    const start = log.indexOf(prefix);
    assert.notEqual(start, -1);
    const partial = await fixture(t, {
      controllerOnly: true,
      chart: { installation: (installation) => installation },
      preflightResults: { api: { phase: "Failed", log: log.slice(0, start + prefix.length) } },
    });
    const failure = await runForFailure(partial.run);
    assert.match(failure.stderr, /Inspect preflight-api\.log.*before changing access/);
    assert.doesNotMatch(
      failure.stderr,
      /fix its Kubernetes API access|only the chart's dependency egress/,
    );
    await assertStoppedBeforeWriters(partial);
  });

  // Two-cluster tenant grants in the execution stand-in. Both preflight Pods share
  // one kubeconfig there, so a grant set is the union of the API and worker roles.
  const tenantNamespaces = ["oce-unbound", "oce-tenant"].map((name) => ({
    metadata: { name, labels: { "openclaw.dev/namespace": `ns_${name}` } },
  }));
  const rule = (attributes: Record<string, unknown>) =>
    [
      attributes.group || "core",
      attributes.verb,
      `${attributes.resource}${attributes.subresource ? `/${attributes.subresource}` : ""}`,
    ].join(" ");
  // The openclaw-execution release-era tenant roles: API Deployment lists; worker Pod
  // reads and proxy reads (plus writes the check never asks about).
  const releaseTenantRules = [
    "apps list deployments",
    "core get pods",
    "core list pods",
    "core get pods/proxy",
  ];
  // Bootstrap Jobs use the batch API even when runtime log access is disabled.
  const currentWorkerRules = [
    "core patch pods",
    "batch get jobs",
    "batch create jobs",
    "batch delete jobs",
  ];
  const currentTenantRules = [
    ...releaseTenantRules,
    ...currentWorkerRules,
    "core get pods/log",
    "core get events",
    "core list events",
  ];
  // oce-unbound has no tenant RoleBinding, so nothing is allowed there.
  const tenantGrants = (rules: readonly string[]) => (attributes: Record<string, unknown>) =>
    attributes.namespace === "oce-tenant" && rules.includes(rule(attributes));

  // The execution chart is a separate Helm release that the helper does not upgrade.
  // Each startup preflight Pod asks the execution cluster, as its own identity, for
  // the tenant rules this release needs, so a chart left at the release-era grants
  // stops the upgrade before any writer stops and names the documented step.
  test("a two-cluster execution chart without the new tenant grants stops the startup preflight", async (t) => {
    if (skipWithoutHelm(t, realHelm)) {
      return;
    }
    const f = await fixture(t, {
      controllerOnly: true,
      chart: { installation: (installation) => installation },
      executionCluster: { namespaces: tenantNamespaces, allows: tenantGrants(releaseTenantRules) },
    });
    await assert.rejects(f.run(), (error) => {
      const stderr = commandStderr(error);
      for (const [component, missing] of [
        ["api", "get pods/log, get events, list events"],
        ["worker", "patch pods, get jobs, create jobs, delete jobs"],
      ]) {
        assert.match(
          stderr,
          new RegExp(
            `the ${component} startup preflight stopped: Kubernetes Compute startup preflight refused the candidate release: The execution cluster's tenant ${component} grant in Namespace oce-tenant lacks ${missing}\\. Upgrade the openclaw-execution chart before this release\\. No OCC writer was stopped\\. Upgrade the execution release as in docs/testing/kubernetes\\.md#upgrade-the-execution-chart`,
          ),
        );
      }
      return true;
    });
    // The unbound tenant Namespace was skipped after its baseline review.
    assert.deepEqual(
      f.accessReviews
        .filter((review) => review.namespace === "oce-unbound")
        .map(rule)
        .sort(),
      ["apps list deployments", "core get pods"],
    );
    await assertStoppedBeforeWriters(f);
  });

  test("a two-cluster execution chart with the new tenant grants passes the startup preflight", async (t) => {
    if (skipWithoutHelm(t, realHelm)) {
      return;
    }
    const f = await fixture(t, {
      controllerOnly: true,
      chart: { installation: (installation) => installation },
      executionCluster: { namespaces: tenantNamespaces, allows: tenantGrants(currentTenantRules) },
    });
    await f.run();
    assert.deepEqual(await f.events(), ["scale-api", "scale-worker", "migration"]);
    // Each component asked for its own new rules in the bound tenant Namespace.
    assert.deepEqual(
      f.accessReviews
        .filter((review) => review.namespace === "oce-tenant")
        .map(rule)
        .sort(),
      [
        "apps list deployments",
        "batch create jobs",
        "batch delete jobs",
        "batch get jobs",
        "core get events",
        "core get pods",
        "core get pods",
        "core get pods/log",
        "core get pods/proxy",
        "core list events",
        "core list pods",
        "core patch pods",
      ],
    );
    assert.ok(
      f.accessReviews.every((review) => review.allowed === (review.namespace === "oce-tenant")),
    );
    assert.ok(f.executionReads.includes("/api/v1/namespaces/kube-system"));
  });

  // An execution authorizer that cannot evaluate the reviews leaves the check incomplete:
  // mentioning a chart in its error does not establish a missing grant.
  test("an unevaluated two-cluster tenant grant review stops the startup preflight as incomplete", async (t) => {
    if (skipWithoutHelm(t, realHelm)) {
      return;
    }
    const f = await fixture(t, {
      controllerOnly: true,
      chart: { installation: (installation) => installation },
      executionCluster: {
        namespaces: tenantNamespaces,
        allows: () => ({
          allowed: false,
          evaluationError: "webhook authorizer unavailable for openclaw-execution chart",
        }),
      },
    });
    await assert.rejects(f.run(), (error) => {
      const stderr = commandStderr(error);
      for (const component of ["api", "worker"]) {
        assert.match(
          stderr,
          new RegExp(
            `the ${component} startup preflight stopped: Kubernetes Compute startup preflight could not complete: The execution cluster tenant grant review failed: could not evaluate .* in Namespace oce-unbound: webhook authorizer unavailable for openclaw-execution chart No OCC writer was stopped\\. Check why the execution cluster could not evaluate the review.*list.*Namespaces.*SelfSubjectAccessReviews`,
          ),
        );
      }
      assert.doesNotMatch(
        stderr,
        /fix that access|refused the candidate release|Upgrade the execution release|existing-split-layout-installations/,
      );
      return true;
    });
    assert.deepEqual(
      f.accessReviews.map((review) => review.allowed),
      [false, false],
    );
    await assertStoppedBeforeWriters(f);
  });

  // With runtime logs off, the release's tenant API role carries no log or Event reads, so
  // the preflight asks only for the rules that release needs.
  test("a two-cluster upgrade with runtime logs off needs no log grants in the execution chart", async (t) => {
    if (skipWithoutHelm(t, realHelm)) {
      return;
    }
    const f = await fixture(t, {
      controllerOnly: true,
      chart: {
        installation: (installation) => installation,
        values: (values) => ({ ...values, agentRuntimeLogs: { enabled: false } }),
      },
      executionCluster: {
        namespaces: tenantNamespaces,
        allows: tenantGrants([...releaseTenantRules, ...currentWorkerRules]),
      },
    });
    await f.run();
    assert.deepEqual(await f.events(), ["scale-api", "scale-worker", "migration"]);
    assert.deepEqual(
      f.accessReviews
        .filter((review) => review.namespace === "oce-tenant")
        .map(rule)
        .sort(),
      [
        "apps list deployments",
        "batch create jobs",
        "batch delete jobs",
        "batch get jobs",
        "core get pods",
        "core get pods",
        "core get pods/proxy",
        "core list pods",
        "core patch pods",
      ],
    );
  });

  test("preprovisioned Namespace canaries refuse image upgrades before cluster access", async (t) => {
    const f = await fixture(t, { controllerOnly: true });
    const path = join(f.directory, "values.json");
    const values = evidenceObject(await yamlFile(path), "saved Helm values");
    values.preprovisionedNamespace = {
      namespaceId: continuityNamespace,
      uid: "0f4c2a9e-6b1d-4c3e-9a7f-2d5e8b1c4a60",
    };
    await writeFile(path, JSON.stringify(values));
    await writeFile(join(f.directory, "live-values"), JSON.stringify(values));
    // This closed canary omits the chart-owned initializer and migrator identity;
    // the upgrade must refuse before it creates any preflight workload.
    await assert.rejects(
      f.run("--preflight-only"),
      /production image upgrades require the chart initialization Job; preprovisioned Namespace canaries manage database upgrades separately/,
    );
    assert.ok(!f.commands.includes("kubectl"));
    assert.ok(!f.commands.includes("occ"));
    assert.deepEqual(await f.events(), []);
    const state = await f.state();
    assert.deepEqual([state.api, state.worker, state.version], [1, 1, 1]);
  });

  // The helper waits for every preflight Pod and saves its status and log before it
  // reports, so a refusal names each failing component, not only the first.
  test("a failed startup preflight reports and saves every component before cleanup", async (t) => {
    const f = await fixture(t, {
      controllerOnly: true,
      preflightResults: {
        api: {
          status: {
            phase: "Pending",
            containerStatuses: [
              { name: "api", state: { waiting: { reason: "ImagePullBackOff" } } },
            ],
          },
        },
        worker: { phase: "Failed", log: "loading drivers\nworker cannot load the Installation\n" },
        migration: { phase: "Failed", log: "migration history is inconsistent\n" },
      },
    });
    await assert.rejects(f.run(), (error) => {
      const stderr = commandStderr(error);
      assert.match(
        stderr,
        /the api startup preflight Pod cannot start \(ImagePullBackOff\); no OCC writer was stopped\./,
      );
      assert.match(
        stderr,
        /cannot start the worker with the candidate Installation: loading drivers worker cannot load the Installation No OCC writer was stopped/,
      );
      assert.match(stderr, /could not confirm database migration compatibility/);
      return true;
    });
    const status = await readStatus(f, "preflight-api-status.json");
    const statuses = evidenceArray(status.containerStatuses, "container statuses");
    const container = evidenceObject(statuses[0], "API container status");
    const containerState = evidenceObject(container.state, "API container state");
    assert.equal(
      evidenceObject(containerState.waiting, "API waiting state").reason,
      "ImagePullBackOff",
    );
    assert.match(await f.readEvidence("preflight-api-logs.err"), /waiting to start/);
    assert.equal((await f.readEvidence("preflight-api.log")).trim(), "");
    assert.equal((await readStatus(f, "preflight-worker-status.json")).phase, "Failed");
    assert.equal(
      await f.readEvidence("preflight-worker.log"),
      "loading drivers\nworker cannot load the Installation\n",
    );
    assert.equal(
      await f.readEvidence("preflight-migration.log"),
      "migration history is inconsistent\n",
    );
    assert.equal((await readStatus(f, "preflight-migration-status.json")).phase, "Failed");
    const state = await assertStoppedBeforeWriters(f);
    assert.deepEqual(
      list(requireRecoveryPreflight(state).deleted, "preflight deletions")
        .map((resource) => {
          assert.ok(typeof resource === "string");
          return resource.split("/")[0];
        })
        .sort(),
      ["job.batch", "job.batch", "job.batch", "secret"],
    );
  });

  // A Pod that cannot reach the database is not refused by the Installation: its next step
  // names the database, the chart's database values and the egress policies. Other
  // refusals keep pointing at the Installation.
  test("a database connection refusal names its own inputs, not the Installation", async (t) => {
    const connection =
      "Candidate application database Installation identity could not be verified: this Pod could not open a connection to the database. Check that PostgreSQL is running and that the chart's database egress (database.cidrs) admits its current address; a refused sign-in or a failed TLS handshake also stops here.";
    const f = await fixture(t, {
      controllerOnly: true,
      preflightResults: {
        api: {
          phase: "Failed",
          log: `kubernetes-compute-preflight-passed\nagent-drafts-accepted\n${connection}\n`,
        },
        worker: { phase: "Failed", log: "loading drivers\nworker cannot load the Installation\n" },
      },
    });
    await assert.rejects(f.run(), (error) => {
      const lines = commandStderr(error).split("\n");
      const api = lines.find((line) => line.includes("cannot start the api"));
      const worker = lines.find((line) => line.includes("cannot start the worker"));
      assert.ok(api !== undefined && worker !== undefined, commandStderr(error));
      assert.ok(api.includes(connection), api);
      assert.match(
        api,
        /No OCC writer was stopped; correct the database, the chart's database values \(database\.cidrs\) or the network policies that admit this Pod's database egress, then start again with a new evidence directory\.$/,
      );
      assert.doesNotMatch(api, /correct the Installation/);
      assert.match(worker, /No OCC writer was stopped; correct the Installation and start again/);
      return true;
    });
    await assertStoppedBeforeWriters(f);
  });

  test("the upgrade checks API sign-in Secrets before stopping writers", async (t) => {
    if (skipWithoutHelm(t, realHelm)) {
      return;
    }
    const withSecret = (clientSecret: string) =>
      fixture(t, {
        controllerOnly: true,
        chart: {
          installation: (installation) => installation,
          values: (values) => ({
            ...values,
            auth: {
              ...values.auth,
              recoveryUserId: "existing-administrator",
              oidc: {
                enabled: true,
                issuer: "https://sso.example.test",
                authorizationUrl: "https://sso.example.test/authorize",
                tokenUrl: "https://sso.example.test/token",
                jwksUrl: "https://sso.example.test/jwks",
                secretName: "sign-in",
              },
            },
          }),
          environmentSecrets: {
            "sign-in": { "client-id": "fixture-login-client", "client-secret": clientSecret },
          },
        },
      });

    // Helm sees identical references. The API Job must catch the hidden character
    // in the resolved value before the upgrade stops writers.
    const invalid = await withSecret("fixture-login-\u200bcredential");
    const failure = await runForFailure(invalid.run);
    assert.equal(failure.code, 1);
    assert.match(failure.stderr, /API sign-in check failed\. No OCC writer was stopped\./);
    const log = await invalid.readEvidence("preflight-api.log");
    assert.match(log, /^API sign-in check failed\.$/m);
    assert.doesNotMatch(log, /installation-startup-ready/);
    assert.doesNotMatch(
      log + commandStdout(failure.error) + failure.stderr,
      /fixture-login-|sso\.example\.test|OCC_AUTH_OIDC_CLIENT_SECRET|control characters/,
    );
    assert.match(
      await invalid.readEvidence("preflight-worker.log"),
      /^installation-startup-ready$/m,
    );
    assert.equal(existsSync(join(invalid.evidence, "startup-preflight-passed")), false);
    assert.equal(existsSync(join(invalid.evidence, "prepared")), false);
    const state = await assertStoppedBeforeWriters(invalid);
    assert.equal(state.helmSubmissions ?? 0, 0);

    // Recovery checks the database identity even when these sign-in settings fail.
    assert.equal((await invalid.runIdentityCheck("api")).phase, "Succeeded");
    const corrected = await withSecret("fixture-login-credential");
    const result = await corrected.run("--preflight-only");
    assert.match(result.stdout, /Preflight passed/);
    const ready = await corrected.readEvidence("preflight-api.log");
    assert.match(ready, /^installation-startup-ready$/m);
    assert.doesNotMatch(ready + result.stdout + result.stderr, /fixture-login-/);
    await assertStoppedBeforeWriters(corrected);
  });

  test("startup preflight retains the failed API CA assembler's guidance", async (t) => {
    if (skipWithoutHelm(t, realHelm)) {
      return;
    }
    const guidance =
      'assemble-api-ca: auth.oidc.caSecretName Secret "idp-ca" key "ca.crt": certificate 1 of 1 has invalid base64';
    const f = await fixture(t, {
      controllerOnly: true,
      chart: {
        installation: (installation) => installation,
        values: (values) => ({
          ...values,
          auth: {
            ...values.auth,
            recoveryUserId: "existing-administrator",
            oidc: {
              enabled: true,
              issuer: "https://sso.example.test",
              authorizationUrl: "https://sso.example.test/authorize",
              tokenUrl: "https://sso.example.test/token",
              jwksUrl: "https://sso.example.test/jwks",
              caSecretName: "idp-ca",
              caSecretKey: "ca.crt",
            },
          },
        }),
      },
      preflightResults: {
        api: {
          status: {
            phase: "Failed",
            initContainerStatuses: [
              { name: "assemble-api-ca", state: { terminated: { exitCode: 1 } } },
            ],
          },
          initLogs: { "assemble-api-ca": guidance + "\n" },
        },
        worker: { phase: "Succeeded", log: "installation-startup-ready\n" },
      },
    });
    const failure = await runForFailure(f.run, "--preflight-only");
    assert.equal(failure.code, 1);
    assert.ok(failure.stderr.includes(guidance), failure.stderr);
    assert.equal(await f.readEvidence("preflight-api.log"), guidance + "\n");
    assert.equal(existsSync(join(f.evidence, "startup-preflight-passed")), false);
    await assertStoppedBeforeWriters(f);
  });

  // Bash must not remove a NUL and turn malformed output into the literal ready marker.
  test("startup preflight rejects a ready marker containing a NUL byte", async (t) => {
    const f = await fixture(t, {
      agent: true,
      controllerOnly: true,
      inventoryResponses: [restartInventory("original-worker-required")],
      preflightResults: {
        api: { phase: "Succeeded", log: "installation-startup-\0ready\n" },
      },
    });
    await assert.rejects(f.run("--preflight-only"), /cannot read the api startup preflight logs/);
    assert.equal(existsSync(join(f.evidence, "startup-preflight-passed")), false);
    assert.equal(existsSync(join(f.evidence, "preflight-blocked-original-worker")), false);
    await assertStoppedBeforeWriters(f, ["revision-read rev_old"]);
  });

  test("a disconnected diagnostic reader preserves all refusals through cleanup", async (t) => {
    const f = await fixture(t, {
      controllerOnly: true,
      preflightPolicy: true,
      preflightResults: {
        api: { phase: "Failed", log: "API refused startup\n" },
        worker: { phase: "Failed", log: "Worker refused startup\n" },
      },
      preflightFault: { target: "job.batch", mode: "delete-refused" },
    });

    // Both the first startup error and the warnings from EXIT cleanup use stderr.
    await assert.rejects(f.runWithBrokenPipe(), { code: 1 });
    assert.deepEqual(await f.events(), []);
    assert.equal(await f.readEvidence("preflight-api.log"), "API refused startup\n");
    assert.equal(await f.readEvidence("preflight-worker.log"), "Worker refused startup\n");
    const errors = await f.readEvidence("preflight-cleanup.err");
    for (const component of ["api", "worker", "migration"]) {
      const job = await readEvidenceObject(f, `preflight-${component}-identity.json`);
      assert.ok(typeof job.name === "string");
      assert.ok(errors.includes(`job.batch/${job.name}:\nError from server (Forbidden)`));
    }
    const retained = requireRecoveryPreflight(await f.state());
    assert.deepEqual(retained.deleted, []);
    assert.equal(existsSync(join(f.evidence, ".upgrade-lock")), false);
  });

  test("kubectl log warnings do not reject a valid migration check", async (t) => {
    const log = [
      "Starting migration check",
      automaticCleanup,
      "Legacy Proxy cleanup: - - Remove retired settings automatically",
      "Legacy Proxy blocker: - - Stop Agent",
      '{"event":"migration.checked","history":"preRetireProtectedRevisionSettings"}',
      "",
    ].join("\n");
    const warning = "Warning: API server warning accompanying successful logs\n";
    const f = await fixture(t, {
      preflightResults: { migration: { phase: "Succeeded", log, logWarning: warning } },
    });
    // Container output and successful kubectl diagnostics are independent streams.
    // The real helper must find the check record without accepting a wrong marker.
    const { stderr } = await f.run("--preflight-only");
    assert.deepEqual(
      stderr.split("\n").filter((line) => line.includes("Legacy Proxy")),
      [automaticCleanup],
    );
    assert.equal(await f.readEvidence("preflight-migration.log"), log);
    assert.equal(await f.readEvidence("preflight-migration-logs.err"), warning);
    const { stdout } = await execute(
      "scripts/upgrade-production",
      ["status", "--evidence-dir", f.evidence],
      { cwd: repository },
    );
    assert.match(stdout, /Candidate startup checks passed/u);
    assert.doesNotMatch(stdout, /original worker/u);
    await assertStoppedBeforeWriters(f);
  });

  test("a failed kubectl log read cannot authorize migration from partial stdout", async (t) => {
    const log = '{"event":"migration.checked","history":"completed"}\n';
    const f = await fixture(t, {
      preflightResults: {
        migration: {
          phase: "Succeeded",
          log,
          logWarning: "log stream interrupted\n",
          logExitCode: 1,
        },
      },
    });
    // A check marker received before a failed log request is not a successful observation.
    await assert.rejects(
      f.run("--preflight-only"),
      /cannot read the migration startup preflight logs/,
    );
    assert.equal(await f.readEvidence("preflight-migration.log"), log);
    assert.match(await f.readEvidence("preflight-migration-logs.err"), /log stream interrupted/);
    assert.equal(existsSync(join(f.evidence, "startup-preflight-passed")), false);
    await assertStoppedBeforeWriters(f);
  });

  test("a completed migration preflight without a valid check result leaves writers running", async (t) => {
    for (const log of [
      '{"event":"migration.completed","history":"providerCompleted"}\n',
      '{"event":"migration.checked","history":"completed"}\n' +
        '{"event":"migration.checked","history":"providerCompleted"}\n',
      '{"event":"migration.checked","history":"completed"}\n' +
        '{"event":"migration.completed","history":"providerCompleted"}\n',
      '{"event":"migration.checked","history":"preAgentInteract"}\n',
      '{"event":"migration.checked","history":"completed","agentInteractPending":true}\n',
      '{"event":"migration.checked","history":" "}\n',
      '{"event":"migration.checked","history":null}\n',
      '{"event":"migration.failed","code":"MIGRATION_FAILED"}\n' +
        '{"event":"migration.checked","history":"completed"}\n',
    ]) {
      const f = await fixture(t, {
        controllerOnly: true,
        preflightResults: { migration: { phase: "Succeeded", log } },
      });
      await assert.rejects(
        f.run("--preflight-only"),
        /migration preflight did not report a consistent migration\.checked result/,
      );
      assert.equal(existsSync(join(f.evidence, "startup-preflight-passed")), false);
      await assertStoppedBeforeWriters(f);
    }
  });

  const unscheduledPod = {
    phase: "Pending",
    conditions: [
      {
        type: "PodScheduled",
        status: "False",
        reason: "Unschedulable",
        message: "0/3 nodes are available: Insufficient cpu",
      },
    ],
  };

  test("a preflight Pod that outlives the timeout does not hide another component's failure", async (t) => {
    const f = await fixture(t, {
      controllerOnly: true,
      preflightResults: {
        api: { status: unscheduledPod },
        worker: { phase: "Failed", log: "worker cannot load the Installation\n" },
      },
    });
    await assert.rejects(f.run("--timeout-seconds", "3"), (error) => {
      const stderr = commandStderr(error);
      assert.match(
        stderr,
        /the api startup preflight did not finish before the timeout \(Unschedulable: 0\/3 nodes are available: Insufficient cpu\)/,
      );
      assert.match(stderr, /cannot start the worker with the candidate Installation/);
      return true;
    });
    assert.equal(
      await f.readEvidence("preflight-worker.log"),
      "worker cannot load the Installation\n",
    );
    await assertStoppedBeforeWriters(f);
  });

  // The Pod is scheduled but its volume never mounts, so it reports no status
  // condition; only the kubelet's event names the missing ConfigMap. The mount
  // event repeated after the other warning, so its series time must win.
  const unmountablePod = {
    status: {
      phase: "Pending",
      containerStatuses: [{ name: "api", state: { waiting: { reason: "ContainerCreating" } } }],
    },
    events: [
      {
        reason: "FailedMount",
        message:
          'MountVolume.SetUp failed for volume "repository-registry" : configmap "gone" not found',
        eventTime: "2026-11-25T14:20:00.000000Z",
        series: { count: 3, lastObservedTime: "2026-11-25T14:25:00.000000Z" },
      },
      {
        reason: "BackOff",
        message: "older than the last mount failure",
        lastTimestamp: "2026-11-25T14:21:00Z",
      },
    ],
  };

  test("a preflight Pod that cannot mount a volume names the mount failure", async (t) => {
    const f = await fixture(t, {
      controllerOnly: true,
      preflightResults: { api: unmountablePod },
    });
    await assert.rejects(f.run("--preflight-only", "--timeout-seconds", "3"), (error) => {
      assert.match(
        commandStderr(error),
        /the api startup preflight did not finish before the timeout \(FailedMount: MountVolume\.SetUp failed .*configmap "gone" not found\)/,
      );
      return true;
    });
    await assertStoppedBeforeWriters(f);
  });

  // Once the Job deadline removes the Pod, the helper can no longer ask Kubernetes why.
  test("a preflight Pod removed after a mount failure keeps its last event in the refusal", async (t) => {
    const f = await fixture(t, {
      controllerOnly: true,
      preflightFault: { target: "api", mode: "replace-after-observation" },
      preflightResults: { api: unmountablePod },
    });
    const failure = await runForFailure(f.run, "--preflight-only");
    assert.match(failure.stderr, /cannot establish the api startup preflight child Pod identity/);
    assert.match(failure.stderr, /original Pod: FailedMount: .*configmap "gone" not found/);
    await assertStoppedBeforeWriters(f);
  });

  // The deadline fails the Job while its unmountable Pod is still listed, so the
  // identity check passes and the refusal must still carry the saved mount event.
  test("a preflight Job that hits its deadline keeps the mount failure in the refusal", async (t) => {
    const f = await fixture(t, {
      controllerOnly: true,
      preflightFault: { target: "api", mode: "deadline-after-observation" },
      preflightResults: { api: unmountablePod },
    });
    const failure = await runForFailure(f.run, "--preflight-only", "--timeout-seconds", "30");
    assert.match(
      failure.stderr,
      /the api startup preflight Job failed; see preflight-api-job-status\.json/,
    );
    assert.match(failure.stderr, /original Pod: FailedMount: .*configmap "gone" not found/);
    await assertStoppedBeforeWriters(f);
  });

  test("an Installation the selected controller image loads passes the preflight and upgrades", async (t) => {
    if (skipWithoutHelm(t, realHelm)) {
      return;
    }
    // Truncating this valid release at 26 characters leaves a dot; derived Job
    // names must still meet Kubernetes admission rules after their suffix is added.
    const release = `${"a".repeat(25)}.b`;
    const f = await fixture(t, {
      controllerOnly: true,
      release,
      // A 200-character name: if Kubernetes expanded $(OCC_CONFIG_PATH) in the Pod's
      // environment, the preflight would see a longer name and refuse it.
      installationName: `${"A".repeat(182)}$(OCC_CONFIG_PATH)`,
      chart: { installation: (installation) => installation },
    });
    await f.run("--timeout-seconds", "60");
    const state = await f.state();
    assert.equal(state.controller, newController);
    assert.deepEqual(await f.events(), ["scale-api", "scale-worker", "migration"]);
    const preflight = requireRecoveryPreflight(state);
    assert.deepEqual(preflight.secrets, {});
    assert.deepEqual(preflight.pods, {});
    assert.deepEqual(preflight.jobs, {});
    const created = list(preflight.created, "preflight creations");
    const deleted = list(preflight.deleted, "preflight deletions");
    const jobs = created.filter((resource) => field(resource, "kind") === "job.batch");
    assert.equal(jobs.length, 3);
    for (const job of jobs) {
      const name = field(job, "name");
      assert.ok(typeof name === "string");
      assert.ok(name.length <= 63, "Kubernetes Job names cannot exceed 63 characters");
      assert.match(name, /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/);
      assert.ok(deleted.includes(`job.batch/${name}`));
    }
    const secret = created.find((resource) => field(resource, "kind") === "secret");
    assert.ok(secret, "expected a temporary Installation Secret");
    const secretName = field(secret, "name");
    assert.ok(
      typeof secretName === "string" && secretName.startsWith(`${release}-upgrade-preflight-`),
    );
    const job = await readEvidenceObject(f, "preflight-worker-job.json");
    const jobSpec = evidenceObject(job.spec, "worker Job spec");
    const pod = jobTemplate(jobSpec);
    assert.equal(job.apiVersion, "batch/v1");
    assert.equal(job.kind, "Job");
    assert.equal(jobSpec.backoffLimit, 0);
    assert.equal(jobSpec.parallelism, 1);
    assert.equal(jobSpec.completions, 1);
    assert.equal(jobSpec.activeDeadlineSeconds, 60);
    assert.equal(pod.spec.restartPolicy, "Never");
    // The Pod runs the selected image with the chart's service account and Installation mount.
    assert.equal(podContainers(pod.spec)[0]?.image, newController);
    assert.equal(pod.spec.serviceAccountName, "openclaw-enterprise-worker");
    const installationMount = podVolumes(pod.spec).find(
      (volume) => volume.name === "installation-startup",
    );
    assert.ok(installationMount, "expected the worker's candidate Installation volume");
    const deletedSecret = deleted.find(
      (resource): resource is string =>
        typeof resource === "string" && resource.startsWith("secret/"),
    );
    assert.ok(deletedSecret, "expected the candidate Installation Secret to be cleaned up");
    assert.equal(
      evidenceObject(installationMount.secret, "worker Installation volume Secret").secretName,
      deletedSecret.slice("secret/".length),
    );
    // Both Pods ran Kubernetes Compute preflight on this shared-layout state.
    for (const component of ["api", "worker"]) {
      const log = await f.readEvidence(`preflight-${component}.log`);
      assert.match(log, /^kubernetes-compute-preflight-passed$/m);
      assert.match(log, /^installation-startup-ready$/m);
    }
    assert.equal(f.databaseSessions.length, 2);
    for (const session of f.databaseSessions) {
      assert.equal(session.user, "candidate_app");
      assert.equal(session.queries[0], "BEGIN READ ONLY");
    }
    assert.equal(f.kubernetesReads.filter((path) => path === "/api/v1/namespaces").length, 2);
    // The chart's default-deny policy selects the preflight Pods too. The temporary
    // policy selects exactly them and grants the candidate's dependency egress.
    const policy = await readEvidenceObject(f, "preflight-networkpolicy.json");
    const policySpec = evidenceObject(policy.spec, "preflight NetworkPolicy spec");
    assert.deepEqual(
      evidenceObject(policySpec.podSelector, "preflight NetworkPolicy Pod selector").matchLabels,
      pod.metadata.labels,
    );
    const rendered = (await f.readEvidence("preflight-rendered.jsonl"))
      .split("\n")
      .filter((line) => line.trim().startsWith("{"))
      .map((line) => readJsonObject(line, "rendered chart resource"));
    const initialization = rendered.find(
      (document) =>
        document.apiVersion === "batch/v1" &&
        document.kind === "Job" &&
        asRecord(document.metadata)?.name === `${release}-initialization`,
    );
    assert.ok(initialization, "expected the chart initialization Job");
    const initializer = jobTemplate(evidenceObject(initialization.spec, "initialization Job spec"));
    const initContainers = podContainers(initializer.spec, "initContainers");
    assert.ok(
      initContainers.some((container) => container.name === "installation-check"),
      "the upgrade initialization Job includes the installation-check init container",
    );
    const migrationPod = await readPreflightPod(f, "migration");
    const migration = initContainers.find((container) => container.name === "migration");
    assert.ok(migration, "expected the chart's migration init container");
    // The read-only check uses the actual chart's migrator Secret, CA and Pod identity,
    // without replaying bootstrap or the initializer's schema-changing command.
    const migrationContainers = podContainers(migrationPod.spec);
    assert.equal(migrationContainers.length, 1);
    assert.equal(migrationPod.spec.initContainers, undefined);
    assert.deepEqual(migrationContainers[0], {
      ...migration,
      command: ["node"],
      args: [...selectedImageMigrationEntry, "--check"],
    });
    assert.ok(
      containerEnvironment(migration).some(
        (variable) =>
          variable.name === "OCC_MIGRATION_DATABASE_URL" &&
          asRecord(variable.valueFrom)?.secretKeyRef,
      ),
    );
    assert.equal(migrationPod.spec.serviceAccountName, initializer.spec.serviceAccountName);
    assert.equal(
      migrationPod.spec.automountServiceAccountToken,
      initializer.spec.automountServiceAccountToken,
    );
    assert.deepEqual(migrationPod.spec.securityContext, initializer.spec.securityContext);
    assert.deepEqual(migrationPod.metadata.labels, initializer.metadata.labels);
    const migrationMounts = evidenceArray(migration.volumeMounts, "migration volume mounts");
    assert.deepEqual(
      migrationPod.spec.volumes,
      podVolumes(initializer.spec).filter((volume) =>
        migrationMounts.some(
          (mount) => evidenceObject(mount, "migration volume mount").name === volume.name,
        ),
      ),
    );
    assert.ok(
      podVolumes(migrationPod.spec).some(
        (volume) => volume.name === "database-ca" && volume.secret,
      ),
    );
    assert.deepEqual(JSON.parse(await f.readEvidence("preflight-migration.log")), {
      event: "migration.checked",
      history: "providerCompleted",
    });
    const dependencyEgress = rendered.find(
      (document) =>
        document.kind === "NetworkPolicy" &&
        asRecord(document.metadata)?.name === "openclaw-enterprise-dependency-egress",
    );
    assert.ok(dependencyEgress, "expected the chart dependency egress NetworkPolicy");
    assert.deepEqual(
      policySpec.egress,
      evidenceObject(dependencyEgress.spec, "chart dependency egress spec").egress,
    );
    assert.deepEqual(preflight.networkpolicies, {});
    const policyName = evidenceObject(policy.metadata, "preflight NetworkPolicy metadata").name;
    assert.ok(typeof policyName === "string", "expected a named temporary NetworkPolicy");
    assert.ok(deleted.includes(`networkpolicy.networking.k8s.io/${policyName}`));
  });

  test("runtime preflight omits the private status notice when proxy sources are configured", async (t) => {
    if (skipWithoutHelm(t, realHelm)) {
      return;
    }
    const source = "192.0.2.99/32";
    const f = await fixture(t, {
      agent: true,
      chart: {
        installation: (installation) => {
          installation.drivers.compute.configuration.network.pluginStatusProxySourceCidrs = [
            source,
          ];
          return installation;
        },
      },
    });
    const { stdout, stderr } = await f.run("--preflight-only");
    assert.match(stdout, /^Preflight passed; no OCC writer was stopped\./m);
    assert.ok(!(stdout + stderr).includes(source));
    assert.ok(!(stdout + stderr).includes("pluginStatusProxySourceCidrs"));
  });

  test("image upgrades preserve single-provider OIDC dollar values", async (t) => {
    const helm = realHelm;
    if (skipWithoutHelm(t, helm)) {
      return;
    }
    assert.ok(helm);
    const changed = /single-provider OIDC settings differ after dollar expansion/;
    const uncertain = /cannot verify literal OIDC settings in the API Deployments/;
    const group = "marker$$team";
    const escaped = "marker$$$$team";
    const reference = "marker$(OCC_PORT)";
    const unresolved = "marker$(team)";
    // Hold the values file fixed and vary what Helm and Kubernetes report.
    // The real upgrade command renders the candidate independently.
    for (const [scenario, input, installed, live, refusal] of [
      ["legacy group", group, group, group, changed],
      ["scopes legacy dollar", group, group, group, changed],
      ["scopes reference", reference, reference, reference, uncertain],
      ["scopes already escaped", group, escaped, escaped, null],
      ["only Helm differs", group, group, escaped, changed],
      ["only live differs", group, escaped, group, changed],
      ["missing live enrollment", group, escaped, null, changed],
      ["issuer reference", reference, reference, reference, uncertain],
      ["unresolved reference", unresolved, unresolved, unresolved, uncertain],
      ["legacy UTF-8", "marker$é", "marker$é", "marker$é", uncertain],
      ["duplicate setting", group, escaped, escaped, uncertain],
      ["invalid manifest", group, escaped, escaped, uncertain],
      ["ordinary dollar", "marker$ops", "marker$ops", "marker$ops", null],
      ["already escaped", group, escaped, escaped, null],
      ["mixed literals", "marker$ops$(team)", "marker$$ops$$(team)", "marker$ops$$(team)", null],
    ] as const) {
      await t.test(scenario, async (t) => {
        const issuer = scenario === "issuer reference";
        const scopes = scenario.startsWith("scopes ");
        const scopeList = (token: string) => `openid ${token}`;
        const base = "https://sso.example.test";
        const enrollment = (value: string) => ({
          admission: { anyOf: [value], groupsClaim: "groups" },
        });
        // The fixture has no OIDC Secret. Script downstream startup results so a
        // refusal must come from preparation, and a safe candidate can finish.
        const ready = { phase: "Succeeded", log: "installation-startup-ready\n" };
        const f = await fixture(t, {
          controllerOnly: true,
          chart: {
            values: (values) => ({
              ...values,
              auth: {
                ...values.auth,
                recoveryUserId: "user_recovery",
                oidc: {
                  enabled: true,
                  issuer: issuer ? base + "/" + input : base,
                  authorizationUrl: base + "/authorize",
                  tokenUrl: base + "/token",
                  jwksUrl: base + "/keys",
                  enrollment: enrollment(issuer || scopes ? "team" : input),
                  ...(scopes ? { scopes: scopeList(input) } : {}),
                },
              },
            }),
            installation: (installation) => installation,
          },
          preflightResults: { api: ready, worker: ready },
        });
        const values = join(f.directory, "values.json");
        const installation = join(f.directory, "installation.json");
        const beforeValues = await readFile(values, "utf8");
        const beforeInstallation = await readFile(installation, "utf8");
        const { stdout } = await renderUpgradeChart(helm, repository, values, "--is-upgrade");
        const deployments = renderedDocuments(stdout).filter(
          (item) => asRecord(item)?.kind === "Deployment",
        );
        assert.ok(deployments.length > 1, "expected a multi-document Helm manifest");
        const api = evidenceObject(
          deployments.find(
            (item) => asRecord(asRecord(item)?.metadata)?.name === "openclaw-enterprise-api",
          ),
          "API Deployment",
        );
        const pod = jobTemplate(evidenceObject(api.spec, "Deployment spec"));
        const container = podContainers(pod.spec).find((item) => item.name === "api");
        assert.ok(container);
        const env = containerEnvironment(container);
        let name = "OCC_AUTH_OIDC_ENROLLMENT";
        if (issuer) {
          name = "OCC_AUTH_OIDC_ISSUER";
        } else if (scopes) {
          name = "OCC_AUTH_OIDC_SCOPES";
        }
        const entry = env.find((item) => item.name === name);
        assert.ok(entry);
        const setting = (value: string) => {
          if (scopes) {
            return scopeList(value);
          }
          return issuer ? base + "/" + value : JSON.stringify(enrollment(value));
        };

        const state = await f.state();
        const literals: Record<string, string> = {};
        for (const variable of env) {
          if (
            typeof variable.name === "string" &&
            variable.name.startsWith("OCC_AUTH_OIDC_") &&
            typeof variable.value === "string"
          ) {
            literals[variable.name] = variable.value;
          }
        }
        entry.value = setting(installed);
        if (live === null) {
          // A matching Deployment in another namespace cannot supply the missing rule.
          delete literals[name];
          const metadata = evidenceObject(api.metadata, "API metadata");
          state.workloadInventory = [{ ...api, metadata: { ...metadata, namespace: "other" } }];
        } else {
          literals[name] = setting(live);
        }
        state.apiLiterals = literals;
        if (scenario === "duplicate setting") {
          container.env = [...env, entry];
        }
        let manifest = deployments.map((item) => JSON.stringify(item)).join("\n---\n");
        if (scenario === "invalid manifest") {
          // Use a distinct anchor name to detect leaked YAML diagnostics.
          manifest += "\n---\ninvalid: *private-parser-marker\n";
        }
        state.installationRelease = { manifest };
        await writeFile(join(f.directory, "state.json"), JSON.stringify(state));

        const privateOutput = /marker\$|OCC_PORT|private-parser-marker|Traceback/;
        if (refusal) {
          const failure = await runForFailure(f.run, ...(issuer ? ["--preflight-only"] : []));
          assert.equal(failure.code, 1);
          assert.match(failure.stderr, refusal);
          assert.match(failure.stderr, /No OCC writer was stopped.*oidc-upgrade\.md/);
          assert.doesNotMatch(commandStdout(failure.error) + failure.stderr, privateOutput);
        } else {
          const result = await f.run("--preflight-only");
          assert.match(result.stdout, /Preflight passed/);
          assert.doesNotMatch(result.stdout + result.stderr, privateOutput);
        }

        // Cleanup can remove every object. Check creation history as well as
        // writer state, and confirm a successful preflight exercises that history.
        const after = await f.state();
        const preflight =
          after.preflight === undefined ? undefined : requireRecoveryPreflight(after);
        const created = list(preflight?.created ?? [], "preflight creations");
        if (refusal) {
          assert.deepEqual(created, []);
        } else {
          assert.ok(created.some((item) => field(item, "kind") === "job.batch"));
        }
        assert.equal(existsSync(join(f.evidence, "prepared")), false);
        assert.deepEqual([after.api, after.worker, after.version], [1, 1, 1]);
        assert.deepEqual(await f.events(), []);
        assert.equal(await readFile(values, "utf8"), beforeValues);
        assert.equal(await readFile(installation, "utf8"), beforeInstallation);
      });
    }
  });

  test("preflight-only checks the candidate without preparing or deploying it", async (t) => {
    if (skipWithoutHelm(t, realHelm)) {
      return;
    }
    const f = await fixture(t, {
      agent: true,
      chart: {
        installation: (installation) => {
          installation.drivers.compute.id = "regional-compute";
          delete installation.drivers.compute.configuration.network.pluginStatusProxySourceCidrs;
          return installation;
        },
      },
    });
    const state = await f.state();
    state.denyWorkerPatch = true;
    await writeFile(join(f.directory, "state.json"), JSON.stringify(state));
    await assert.rejects(f.run("--resume", "--preflight-only"), /cannot be combined/);
    assert.equal(existsSync(f.evidence), false);
    const { stdout, stderr } = await f.run("--preflight-only");
    assert.match(stdout, /^Preflight passed; no OCC writer was stopped\./m);
    assert.doesNotMatch(stdout, /pluginStatusProxySourceCidrs/);
    assert.match(stderr, privateStatusAdvisory);
    assert.match(await f.readEvidence("preflight-worker.log"), /^installation-startup-ready$/m);
    // The API Pod checked the recorded Agent's draft with the selected image's deploy rules.
    assert.match(await f.readEvidence("preflight-api.log"), /^agent-drafts-accepted$/m);
    assert.deepEqual(JSON.parse(await f.readEvidence("preflight-migration.log")), {
      event: "migration.checked",
      history: "providerCompleted",
    });
    assert.equal(existsSync(join(f.evidence, "prepared")), false);
    await assert.rejects(f.run("--resume"), /not a prepared deployment/);
    await assertStoppedBeforeWriters(f);
  });

  // A draft saved before the selected release retired one of its settings: deploy admission
  // refuses it, so before finding 2809 the upgrade moved the controller and then stopped at the
  // fleet deploy with the Agents on the old runtime. The API preflight Pod runs the selected
  // image's own stored-Configuration rules on each recorded Agent's draft, so the rehearsal and
  // the release itself stop before any writer stops, with OCC's deploy message for each Agent.
  for (const preflightOnly of [true, false]) {
    test(`${preflightOnly ? "preflight-only" : "the release"} refuses an Agent draft the selected image would not deploy`, async (t) => {
      if (skipWithoutHelm(t, realHelm)) {
        return;
      }
      const f = await fixture(t, {
        agent: true,
        chart: { installation: (installation) => installation },
        configurationValues: {
          cfg_agt_test: { security: { preset: "corporate" }, tools: { exec: { mode: "full" } } },
        },
      });
      await assert.rejects(f.run(...(preflightOnly ? ["--preflight-only"] : [])), (error) => {
        const stderr = commandStderr(error);
        assert.match(
          stderr,
          /the selected controller image refuses to deploy 1 recorded Agent draft\(s\):\n {2}- Agent agt_test "Mail triage" in Namespace ns_test: Configuration setting security\.preset must be removed: the OpenClaw runtime retired it \(configure the individual security controls explicitly\)\.\nNo OCC writer was stopped; the old release keeps serving\./,
        );
        return true;
      });
      const state = await assertStoppedBeforeWriters(f);
      assert.equal(state.dispatches, 0);
      assert.equal(existsSync(join(f.evidence, "prepared")), false);
      // Only the API Job receives the full Configuration values.
      const api = await readPreflightPod(f, "api");
      const worker = await readPreflightPod(f, "worker");
      assert.ok(
        podVolumes(api.spec).some((volume) => volume.name === "upgrade-preflight-agent-drafts"),
      );
      assert.ok(
        !podVolumes(worker.spec).some((volume) => volume.name === "upgrade-preflight-agent-drafts"),
      );
    });
  }

  for (const [scenario, name, denyAdmission] of [
    ["embedded", "an oversized Configuration cannot hide an Embedded deployment before Stop"],
    [
      "worker-only",
      "an oversized draft still lets a conflicting policy refuse the channel one-off before Stop",
    ],
    [
      "conservative",
      "a policy the Worker conservatively refuses blocks the channel one-off before Stop",
    ],
    [
      "both",
      "the channel one-off reaches guarded Stop with the legacy proxy and unrelated policies",
    ],
    [
      "generated-binding",
      "a policy depending on a generated binding value is deferred until channel activation",
    ],
    [
      "listener-conflict",
      "the direct-egress guard result leaves conflicting Envoy listener grants to activation",
    ],
    [
      "unspecified-destinations",
      "the channel one-off reports unspecified egress destinations before Stop",
    ],
    ["api-only", "the channel one-off accepts the API draft when only the draft fits"],
    [
      "foreign",
      "an unowned control-plane channel Gateway namespace refuses before policy reads or Stop",
    ],
    [
      "foreign-single",
      "an unowned single-cluster channel Gateway namespace refuses before policy reads or Stop",
    ],
    [
      "foreign-execution",
      "an unowned execution namespace at the expected name refuses before Stop",
    ],
    [
      "missing-execution",
      "an absent execution namespace still allows checking the healthy Gateway namespace",
    ],
    ["missing", "an absent channel Gateway namespace skips policy reads and reaches guarded Stop"],
    ["inactive", "a terminating channel Gateway namespace refuses before policy reads or Stop"],
    [
      "inactive-adopted",
      "a terminating adopted channel Gateway namespace refuses before policy reads or Stop",
    ],
    [
      "inactive-execution",
      "a terminating adopted execution namespace refuses before Stop despite a healthy Gateway namespace",
    ],
    [
      "inactive-managed-execution",
      "a terminating managed execution namespace refuses before Stop despite a healthy Gateway namespace",
    ],
    ["older", "a worker reporting the channel policy check unavailable warns and reaches Stop"],
    ["no-result", "a successful worker with no channel policy check result refuses before Stop"],
    [
      "legacy-proxy-unsettled",
      "the channel one-off refuses unsettled legacy Proxy delivery before stopping Agents or writers",
    ],
    [
      "collision",
      "the channel one-off preserves an Installation key matching the channel input filename",
    ],
    [
      "worker-patch-denied",
      "the channel one-off refuses a named Worker patch denial before Agent Stop",
    ],
    [
      "worker-admission-denied",
      "the channel one-off refuses a Worker admission denial before Agent Stop",
      "worker",
    ],
    [
      "api-admission-denied",
      "the channel one-off refuses an API admission denial before Agent Stop",
      "api",
    ],
  ] as const) {
    const conservative = scenario === "conservative";
    const unspecified = scenario === "unspecified-destinations";
    const conflict = scenario === "worker-only" || conservative || unspecified;
    const apiOnly = scenario === "api-only";
    test(
      // Use the production upgrade one-off to verify the direct-egress guard forecast before Stop.
      name,
      async (t) => {
        if (skipWithoutHelm(t, realHelm)) {
          return;
        }
        const namespace = "adopted-agents";
        const collision = scenario === "collision";
        const foreignExecution = scenario === "foreign-execution";
        const missingExecution = scenario === "missing-execution";
        const inactiveManagedExecution = scenario === "inactive-managed-execution";
        const managedExecution = inactiveManagedExecution || foreignExecution || missingExecution;
        const inactiveExecution = scenario === "inactive-execution" || inactiveManagedExecution;
        const executionName = managedExecution ? kubernetesNamespaceName("ns_test") : namespace;
        const twoCluster =
          scenario === "foreign" || inactiveExecution || foreignExecution || missingExecution;
        const foreign = scenario === "foreign" || scenario === "foreign-single";
        const missing = scenario === "missing";
        const inactive =
          scenario === "inactive" || scenario === "inactive-adopted" || inactiveExecution;
        const gatewayNamespace = twoCluster ? kubernetesGatewayNamespaceName("ns_test") : namespace;
        // Without a tenant discovery label, the worker must check the canonical name itself.
        const targetNamespace =
          scenario === "foreign-single" || missing || scenario === "inactive"
            ? kubernetesNamespaceName("ns_test")
            : gatewayNamespace;
        const workerLog =
          scenario === "older"
            ? "installation-startup-ready\nchannel-direct-egress-guard-unavailable\n"
            : scenario === "no-result"
              ? "installation-startup-ready\n"
              : undefined;
        const legacyProxyUnsettled = scenario === "legacy-proxy-unsettled";
        const proxyAgent = "agt_22222222-2222-4222-a222-222222222222";
        const stopAgent = `Legacy Proxy blocker: ${proxyNamespace} ${proxyAgent} Stop Agent`;
        const clearSelections = `Legacy Proxy blocker: ${proxyNamespace} ${proxyAgent} Clear saved repository selections`;
        const retireTokens =
          "Legacy Proxy blocker: - - Retire Git credentials with original issuer";
        const executionNamespace = {
          metadata: {
            name: executionName,
            labels: {
              ...(!foreignExecution && { "openclaw.dev/namespace": "ns_test" }),
              ...(managedExecution
                ? { "app.kubernetes.io/managed-by": "openclaw-enterprise" }
                : {
                    "pod-security.kubernetes.io/audit": "restricted",
                    "pod-security.kubernetes.io/enforce": "restricted",
                    "pod-security.kubernetes.io/warn": "restricted",
                  }),
            },
            annotations: {
              "openclaw.dev/namespace-id": "ns_test",
              ...(!managedExecution && { "openclaw.dev/namespace-lifecycle": "external" }),
            },
            ...(inactiveManagedExecution && { deletionTimestamp: "2026-01-01T00:00:00Z" }),
          },
          status: { phase: inactiveExecution ? "Terminating" : "Active" },
        } as const;
        const controlGatewayNamespace = {
          metadata: {
            name: targetNamespace,
            labels: {
              "app.kubernetes.io/managed-by": "openclaw-enterprise",
              "openclaw.dev/gateway-namespace": "ns_test",
              "openclaw-enterprise.io/gateway": createHash("sha256")
                .update("system/oce-agent-gateways")
                .digest("hex")
                .slice(0, 12),
              "pod-security.kubernetes.io/audit": "restricted",
              "pod-security.kubernetes.io/enforce": "restricted",
              "pod-security.kubernetes.io/warn": "restricted",
            },
            annotations: { "openclaw.dev/namespace-id": "ns_test" },
          },
          status: { phase: "Active" },
        } as const;
        let kubernetesNamespaces;
        if (foreign) {
          kubernetesNamespaces = [
            { metadata: { name: targetNamespace }, status: { phase: "Active" } },
          ] as const;
        } else if (missing) {
          kubernetesNamespaces = [];
        } else if (scenario === "inactive-adopted") {
          kubernetesNamespaces = [
            { ...executionNamespace, status: { phase: "Terminating" } },
          ] as const;
        } else if (scenario === "inactive") {
          kubernetesNamespaces = [
            {
              metadata: {
                name: targetNamespace,
                labels: {
                  "app.kubernetes.io/managed-by": "openclaw-enterprise",
                  "openclaw.dev/namespace": "ns_test",
                },
                annotations: { "openclaw.dev/namespace-id": "ns_test" },
              },
              status: { phase: "Terminating" },
            },
          ] as const;
        } else {
          kubernetesNamespaces = [twoCluster ? controlGatewayNamespace : executionNamespace];
        }
        const uid = "bc905e0c-2706-44f9-9273-ed997018d02d";
        const gateway = { "openclaw.dev/workload-role": "gateway" };
        const publicRule = { to: [{ ipBlock: { cidr: "0.0.0.0/0" } }] };
        const policy = (name: string, podSelector: object, egress: readonly object[]) => ({
          kind: "NetworkPolicy",
          apiVersion: "networking.k8s.io/v1",
          metadata: {
            name,
            namespace: targetNamespace,
            ...(name === "extra-gateway-egress" ? { uid } : {}),
          },
          spec: { policyTypes: ["Egress"], podSelector, egress },
        });
        const executionMode = scenario === "embedded" ? "embedded" : "dedicated";
        const inventory = restartInventory();
        const [tenant] = inventory.namespaces;
        const proxyHostname = "openclaw-enterprise-slack-proxy.system.svc";
        const channels = { slack: { enabled: true, botToken: "${SLACK_BOT_TOKEN}" } };
        const f = await fixture(t, {
          agent: true,
          controllerOnly: true,
          channelTransition: true,
          agentExecutionMode: executionMode,
          ...(workerLog && {
            preflightResults: { worker: { phase: "Succeeded", log: workerLog } },
          }),
          ...(legacyProxyUnsettled && {
            preflightResults: {
              migration: {
                phase: "Failed",
                // A candidate image's log can also contain arbitrary diagnostics or invalid IDs.
                log: [
                  "private-diagnostic",
                  automaticCleanup,
                  stopAgent,
                  clearSelections,
                  `${stopAgent} private-suffix`,
                  `Legacy Proxy blocker: ${proxyNamespace} private-id Stop Agent`,
                  `Legacy Proxy blocker: ${proxyNamespace} ${proxyAgent} private-action`,
                  retireTokens,
                  '{"event":"migration.failed","code":"MIGRATION_LEGACY_PROXY_RETIREMENT_PENDING"}',
                  "",
                ].join("\n"),
              },
            },
          }),
          ...(twoCluster && {
            executionCluster: {
              namespaces: missingExecution ? [] : [executionNamespace],
              allows: () => true,
            },
          }),
          inventoryNamespaces: [
            {
              ...tenant,
              agents: tenant!.agents.map((agent) => ({ ...agent, executionMode })),
            },
          ],
          chart: {
            installation: (installation) => {
              const runtime = installation.drivers.compute.configuration.runtime;
              delete runtime.channelEgress;
              runtime.channels = {
                proxyUrl: `http://${proxyHostname}:3128`,
                managedProxy: {
                  hostname: proxyHostname,
                  namespace: "system",
                  port: 3128,
                  podLabels: {
                    "app.kubernetes.io/name": "openclaw-enterprise",
                    "app.kubernetes.io/instance": "oce",
                    "app.kubernetes.io/component": "slack-proxy",
                  },
                },
              };
              return installation;
            },
            values: (values) => {
              const legacy: Record<string, unknown> = { ...values, slackProxy: { enabled: true } };
              delete legacy.channelEgress;
              if (collision) {
                legacy.installation = {
                  ...asRecord(values.installation),
                  key: "channel-targets.json.gz",
                };
              }
              return legacy;
            },
          },
          configurationValues: {
            cfg_agt_test: {
              ...(executionMode === "dedicated" && { channels }),
              // Exceed the Configuration budget without dropping the deployment check.
              ...((conflict || scenario === "embedded") && {
                plugins: {
                  entries: {
                    knowledge: { config: { note: randomBytes(1100 * 1024).toString("base64") } },
                  },
                },
              }),
            },
          },
          kubernetesNamespaces,
          kubernetesNetworkPolicies: {
            // The Worker guard accepts the legacy proxy peer's namespace and Pod selectors.
            [targetNamespace]: [
              policy("allow-legacy-proxy", { matchLabels: gateway }, [
                {
                  to: [
                    {
                      namespaceSelector: {
                        matchLabels: { "kubernetes.io/metadata.name": "system" },
                      },
                      podSelector: {
                        matchLabels: { "app.kubernetes.io/component": "slack-proxy" },
                      },
                    },
                  ],
                  ports: [{ port: 3128, protocol: "TCP" }],
                },
              ]),
              policy(
                "harness-egress",
                {
                  matchExpressions: [
                    { key: "openclaw.dev/workload-role", operator: "In", values: ["agent"] },
                  ],
                },
                [publicRule],
              ),
              policy(
                "old-revision-egress",
                {
                  matchLabels: { ...gateway, "openclaw.dev/revision": "rev_old" },
                },
                [publicRule],
              ),
              ...(scenario === "generated-binding"
                ? [
                    policy(
                      "generated-binding-egress",
                      {
                        matchLabels: gateway,
                        matchExpressions: [
                          {
                            key: "openclaw.dev/channel-egress-binding",
                            operator: "NotIn",
                            values: [uid],
                          },
                        ],
                      },
                      [publicRule],
                    ),
                  ]
                : []),
              ...(scenario === "listener-conflict"
                ? [
                    policy("conflicting-listeners", { matchLabels: gateway }, [
                      {
                        to: [
                          {
                            namespaceSelector: {
                              matchLabels: {
                                "kubernetes.io/metadata.name": "envoy-gateway-system",
                              },
                            },
                            podSelector: {
                              matchLabels: {
                                "gateway.envoyproxy.io/owning-gateway-name":
                                  "openclaw-channel-egress",
                                "gateway.envoyproxy.io/owning-gateway-namespace": "system",
                                "app.kubernetes.io/name": "envoy",
                              },
                            },
                          },
                        ],
                        ports: [
                          { port: 10001, protocol: "TCP" },
                          { port: 10002, protocol: "TCP" },
                        ],
                      },
                    ]),
                  ]
                : []),
              ...(conflict
                ? [
                    policy(
                      "extra-gateway-egress",
                      {
                        matchLabels: conservative
                          ? { "app.kubernetes.io/name": "supervisor" }
                          : { ...gateway, "openclaw.dev/agent": "agt_test" },
                        matchExpressions: [
                          { key: "openclaw.dev/channel-egress-binding", operator: "Exists" },
                        ],
                      },
                      conservative
                        ? [
                            {
                              // Only 172.16.0.0/12 remains. The Worker guard uses the CIDR
                              // itself and treats the workload name as unknown.
                              to: [
                                {
                                  ipBlock: {
                                    cidr: "172.0.0.0/8",
                                    except: [
                                      "172.0.0.0/12",
                                      "172.32.0.0/11",
                                      "172.64.0.0/10",
                                      "172.128.0.0/9",
                                    ],
                                  },
                                },
                              ],
                            },
                          ]
                        : unspecified
                          ? [{}]
                          : [publicRule],
                    ),
                  ]
                : []),
            ],
          },
        });
        const candidate = join(f.directory, "channel-candidate");
        // The new channel fleet must exclude the same Pods, Services and nodes as Compute.
        const { excludedCidrs } =
          createCredentialProxyInstallationConfiguration().drivers.compute.configuration.network;
        await execute(
          "python3",
          [
            "scripts/upgrade-channel-egress",
            "prepare",
            "--values",
            join(f.directory, "values.json"),
            "--installation",
            join(f.directory, "installation.json"),
            "--namespace",
            "system",
            "--release",
            "oce",
            "--out-dir",
            candidate,
            ...excludedCidrs.flatMap((cidr) => ["--excluded-cidr", cidr]),
          ],
          { cwd: repository },
        );
        const installation = join(candidate, "installation.yaml");
        if (apiOnly) {
          // Pad the candidate file without changing its YAML. The complete API draft
          // and Installation occupy exactly 1 MiB, leaving no room for the channel input.
          const apiDraft = {
            agents: [
              {
                namespaceId: "ns_test",
                agentId: "agt_test",
                name: "Mail triage",
                configurationId: "cfg_agt_test",
                workload: {
                  executionMode,
                  harnessAuth: { method: "credential_source" },
                  repositoryAccess: null,
                },
              },
            ],
            configurations: { cfg_agt_test: { channels } },
          };
          const installationFile = await open(
            installation,
            constants.O_WRONLY | constants.O_APPEND,
          );
          try {
            const padding =
              1024 * 1024 -
              gzipSync(JSON.stringify(apiDraft)).length -
              (await installationFile.stat()).size;
            await installationFile.appendFile("#" + " ".repeat(padding - 2) + "\n");
          } finally {
            await installationFile.close();
          }
        }
        if (scenario === "worker-patch-denied") {
          const state = await f.state();
          state.denyWorkerPatch = true;
          await writeFile(join(f.directory, "state.json"), JSON.stringify(state));
        }
        if (denyAdmission) {
          // Patch access is allowed, but admission refuses changing this writer to zero replicas.
          const state = await f.state();
          state[denyAdmission === "worker" ? "denyWorkerAdmission" : "denyApiAdmission"] = true;
          await writeFile(join(f.directory, "state.json"), JSON.stringify(state));
        }
        const failure = await runForFailure(
          f.run,
          "--candidate-values",
          join(candidate, "values.yaml"),
          "--candidate-installation",
          installation,
        );
        if (twoCluster) {
          assert.ok(f.executionReads.includes("/api/v1/namespaces"));
          assert.deepEqual(
            f.executionReads.filter((path) => path === `/api/v1/namespaces/${executionName}`),
            foreignExecution || missingExecution ? [`/api/v1/namespaces/${executionName}`] : [],
          );
          assert.deepEqual(
            f.executionReads.filter((path) => path.endsWith("/networkpolicies")),
            [],
          );
        }
        if (scenario === "embedded") {
          assert.match(failure.stderr, /Configuration values do not fit/);
          assert.match(
            failure.stderr,
            /Agent agt_test .*Embedded Agents share the Gateway.*deploy it manually with --development/,
          );
          assert.deepEqual(f.stopRequests, []);
          await assertStoppedBeforeWriters(f);
          return;
        }
        if (scenario === "worker-patch-denied") {
          assert.deepEqual(f.stopRequests, []);
          assert.equal(failure.code, 1);
          assert.match(
            failure.stderr,
            /Kubernetes denied patch on worker Deployment system\/openclaw-enterprise-worker\. Obtain patch access before resuming\./u,
          );
          assert.equal(existsSync(join(f.evidence, "quiescence-worker-preview.err")), false);
          assert.equal(existsSync(join(f.evidence, "quiescence-api-preview.err")), false);
          assert.equal(existsSync(join(f.evidence, "helm-started")), false);
          await assertStoppedBeforeWriters(f);
        } else if (denyAdmission) {
          const writer = denyAdmission === "worker" ? "Worker" : "API";
          assert.deepEqual(f.stopRequests, []);
          assert.equal(failure.code, 1);
          assert.ok(
            failure.stderr.includes(
              `Server-side dry-run of the ${writer} stop failed for system/openclaw-enterprise-${denyAdmission}.`,
            ),
            failure.stderr,
          );
          const previewError = await f.readEvidence(`quiescence-${denyAdmission}-preview.err`);
          assert.ok(
            previewError.includes(
              `admission webhook "writer-policy.test" denied the ${writer} stop`,
            ),
            previewError,
          );
          await assertStoppedBeforeWriters(f);
          assert.equal(existsSync(join(f.evidence, "helm-started")), false);
        } else if (foreignExecution) {
          assert.deepEqual(f.stopRequests, []);
          assert.match(
            failure.stderr,
            /Could not resolve an owned Kubernetes Namespace for the saved Agent drafts/,
          );
          await assertStoppedBeforeWriters(f);
        } else if (foreign || inactive) {
          assert.deepEqual(f.stopRequests, []);
          const reason = foreign ? "is not owned by the expected tenant" : "must be active";
          const placement = inactiveExecution
            ? `Execution Kubernetes Namespace ${executionName}`
            : `Channel Gateway Kubernetes Namespace ${targetNamespace}`;
          assert.ok(
            failure.stderr.includes(
              `Channel direct-egress guard preflight refused the candidate: ${placement} ${reason}.`,
            ),
            failure.stderr,
          );
          await assertStoppedBeforeWriters(f);
        } else if (missingExecution) {
          // The Worker can check the Gateway even though this two-cluster candidate
          // has no execution Sandbox for the API's automatic redeployment check.
          assert.match(
            await f.readEvidence("preflight-worker.log"),
            /^channel-direct-egress-guard-no-refusal$/m,
          );
          assert.match(failure.stderr, /Agent agt_test .*runs without an execution Sandbox/);
          assert.deepEqual(f.stopRequests, []);
          await assertStoppedBeforeWriters(f);
        } else if (legacyProxyUnsettled) {
          assert.equal(failure.code, 1);
          assert.match(
            failure.stderr,
            /Stop affected Agents and settle their pending legacy Proxy work on the installed controller/,
          );
          assert.match(
            failure.stderr,
            /protected Git tokens.*after Stop.*original Driver registration and issuer.*defer the upgrade/,
          );
          assert.match(failure.stderr, /No Agent or OCC writer was stopped/);
          assert.ok(failure.stderr.includes(automaticCleanup), failure.stderr);
          assert.ok(failure.stderr.includes(stopAgent), failure.stderr);
          assert.ok(failure.stderr.includes(clearSelections), failure.stderr);
          assert.ok(failure.stderr.includes(retireTokens), failure.stderr);
          assert.doesNotMatch(failure.stderr, /private-(diagnostic|suffix|id|action)/);
          assert.deepEqual(f.stopRequests, []);
          const state = await assertStoppedBeforeWriters(f);
          assert.equal(state.helmSubmissions ?? 0, 0);
        } else if (scenario === "no-result") {
          assert.deepEqual(f.stopRequests, []);
          assert.match(
            failure.stderr,
            /the worker startup preflight succeeded without reporting the channel direct-egress guard result/,
          );
          await assertStoppedBeforeWriters(f);
        } else if (conflict) {
          assert.match(failure.stderr, /Configuration values do not fit/);
          // This assertion distinguishes a real preflight refusal from later failure at Stop.
          assert.deepEqual(f.stopRequests, []);
          const reason = unspecified
            ? "an egress rule has unspecified destinations"
            : "an egress IP block falls outside the allowed ranges";
          assert.ok(
            failure.stderr.includes(
              `Channel direct-egress guard preflight refused the candidate: Candidate Worker would refuse channel activation at its direct-egress guard in Kubernetes Namespace ${targetNamespace}: ${reason}. Inspect NetworkPolicy UID ${uid}. No Agent or OCC writer was stopped.`,
            ),
            failure.stderr,
          );
          assert.match(await f.readEvidence("preflight-api.log"), /^agent-configuration-omitted$/m);
          const targets = gunzipSync(
            await readFile(join(f.evidence, "inventory", "channel-targets.json.gz")),
          );
          assert.deepEqual(JSON.parse(targets.toString("utf8")), [
            {
              namespaceId: "ns_test",
              agentId: "agt_test",
              executionMode: "dedicated",
              values: { channels: { slack: { enabled: true } } },
            },
          ]);
          const state = await assertStoppedBeforeWriters(f);
          assert.equal(state.dispatches, 0);
          assert.equal(existsSync(join(f.evidence, "prepared")), false);
          assert.doesNotMatch(
            await f.readEvidence("preflight-worker.log"),
            /extra-gateway-egress|supervisor|0\.0\.0\.0\/0|172\.0\.0\.0\/8/,
          );
        } else {
          assert.match(failure.stderr, /Agent Stop is incomplete/);
          if (scenario === "listener-conflict") {
            assert.ok(
              failure.stderr.includes(
                "The channel direct-egress forecast covers a single Worker guard. Activation checks Envoy inspection and listener conflicts after Agent Stop.",
              ),
              failure.stderr,
            );
          }
          assert.equal(f.stopRequests.length, 1);
          const [stop] = f.stopRequests;
          assert.ok(stop);
          assert.deepEqual(stop.slice(stop.indexOf("--namespace")), [
            "--namespace",
            "ns_test",
            "agent",
            "stop",
            "agt_test",
            "--if-active-revision",
            "rev_old",
          ]);
          assert.match(await f.readEvidence("preflight-api.log"), /^agent-drafts-accepted$/m);
          if (apiOnly) {
            assert.match(
              failure.stderr,
              /channel direct-egress guard forecast was skipped because its targets do not fit in the startup preflight Secret beside the candidate Installation and the recorded Agents' drafts\./,
            );
            assert.doesNotMatch(failure.stderr, /Configuration values do not fit/);
          } else if (scenario === "older") {
            assert.match(
              failure.stderr,
              /the selected controller image cannot forecast the channel direct-egress guard/,
            );
          } else {
            assert.match(
              await f.readEvidence("preflight-worker.log"),
              /^channel-direct-egress-guard-no-refusal$/m,
            );
          }
        }
        const api = await readPreflightPod(f, "api");
        const worker = await readPreflightPod(f, "worker");
        assert.ok(
          podVolumes(api.spec).some((volume) => volume.name === "upgrade-preflight-agent-drafts"),
        );
        const workerVolumes = podVolumes(worker.spec);
        assert.ok(
          !workerVolumes.some((volume) => volume.name === "upgrade-preflight-agent-drafts"),
        );
        const projection = workerVolumes.find(
          (volume) => volume.name === "upgrade-preflight-channel-targets",
        );
        assert.deepEqual(
          asRecord(projection?.secret)?.items,
          apiOnly
            ? undefined
            : [
                {
                  key: collision
                    ? "upgrade-preflight-channel-targets.json.gz"
                    : "channel-targets.json.gz",
                  path: "channel-targets.json.gz",
                },
              ],
        );
        assert.deepEqual(
          f.kubernetesReads.filter((path) => path.endsWith("/networkpolicies")),
          apiOnly || foreign || foreignExecution || missing || inactive || workerLog
            ? []
            : [`/apis/networking.k8s.io/v1/namespaces/${targetNamespace}/networkpolicies`],
        );
        if (scenario === "inactive-adopted") {
          assert.ok(f.kubernetesReads.includes("/api/v1/namespaces"));
        } else if (!apiOnly && !workerLog) {
          // Inactive execution placement fails before the Worker inspects the healthy Gateway.
          assert.equal(
            f.kubernetesReads.includes(`/api/v1/namespaces/${targetNamespace}`),
            !inactiveExecution && !foreignExecution,
          );
        }
      },
    );
  }

  // Deploy admission checks the model provider settings before the other stored-value rules
  // (finding 1549), so the preflight runs them too: a baseUrl the runtime cannot use stops the
  // rehearsal with deploy's message instead of the fleet deploy (finding 2816).
  test("preflight-only refuses a draft's model provider setting that deploy refuses", async (t) => {
    if (skipWithoutHelm(t, realHelm)) {
      return;
    }
    const f = await fixture(t, {
      agent: true,
      chart: { installation: (installation) => installation },
      configurationValues: {
        cfg_agt_test: { models: { providers: { openai: { baseUrl: "ftp://models.example/v1" } } } },
      },
    });
    await assert.rejects(f.run("--preflight-only"), (error) => {
      const stderr = commandStderr(error);
      assert.match(
        stderr,
        /refuses to deploy 1 recorded Agent draft\(s\):\n {2}- Agent agt_test "Mail triage" in Namespace ns_test: Configuration field \/models\/providers\/openai\/baseUrl must be an absolute http or https URL\.\n/,
      );
      return true;
    });
    await assertStoppedBeforeWriters(f);
  });

  // Run the generated API program with the real resolver. Catalog rows may use full refs or
  // remainders for primary and fallback models, including entry selections.
  test("the release checks saved model catalogs before stopping writers", async (t) => {
    if (skipWithoutHelm(t, realHelm)) {
      return;
    }
    for (const valid of [false, true]) {
      await t.test(valid ? "selected rows pass" : "an unselected row refuses", async (t) => {
        const values = {
          agents: {
            defaults: {
              model: {
                primary: "openai/synthetic-primary",
                fallbacks: ["openai/synthetic-fallback"],
              },
            },
            entries: {
              researcher: {
                model: {
                  primary: "openai/synthetic-primary",
                  fallbacks: ["openai/synthetic-entry"],
                },
              },
            },
          },
          models: {
            providers: {
              openai: {
                agentRuntime: { id: "openclaw" },
                models: [
                  { id: "synthetic-primary" },
                  { id: "openai/synthetic-fallback" },
                  { id: valid ? "synthetic-entry" : "synthetic-unselected-private-value" },
                ],
              },
            },
          },
        };
        const f = await fixture(t, {
          agent: true,
          chart: { installation: (installation) => installation },
          configurationValues: { cfg_agt_test: values },
        });
        if (valid) {
          await f.run();
          assert.equal((await f.state()).dispatches, 1);
          assert.match(await f.readEvidence("preflight-api.log"), /^agent-drafts-accepted$/m);
        } else {
          await assert.rejects(f.run(), (error) => {
            const stderr = commandStderr(error);
            assert.match(
              stderr,
              /Agent agt_test "Mail triage" in Namespace ns_test: Configuration setting models\.providers\.openai\.models may list only a primary, fallback, or selectable model configured for this provider\./,
            );
            assert.match(stderr, /No OCC writer was stopped; the old release keeps serving\./);
            assert.doesNotMatch(commandStdout(error) + stderr, /synthetic-/);
            return true;
          });
          const state = await assertStoppedBeforeWriters(f);
          assert.equal(state.dispatches, 0);
          assert.equal(existsSync(join(f.evidence, "prepared")), false);
          const log = await f.readEvidence("preflight-api.log");
          assert.doesNotMatch(log, /synthetic-|agent-drafts-accepted/);
        }
      });
    }
  });

  // The degraded draft-check paths. Each one either warns and lets OCC check the draft at deploy,
  // as before finding 2809, or stops before any writer stops; none reports drafts as checked
  // when they were not (finding 2815).

  // Shared rules are available, but the resolver capability is not callable.
  // Exercise the generated reporter and the ordinary release's log collector together.
  test("the release refuses an image with an unavailable draft resolver", async (t) => {
    if (skipWithoutHelm(t, realHelm)) {
      return;
    }
    const f = await fixture(t, {
      agent: true,
      chart: { installation: (installation) => installation },
      configurationValues: { cfg_agt_test: {} },
      unavailableDraftResolver: true,
    });
    await assert.rejects(f.run(), (error) => {
      const stderr = commandStderr(error);
      assert.match(
        stderr,
        /upgrade-production-images: the selected controller image could not check saved Agent drafts because its configured Harness resolver is unavailable\. No OCC writer was stopped; the old release keeps serving\. Select a corrected controller image and start again with a new evidence directory\./,
      );
      assert.doesNotMatch(
        commandStdout(error) + stderr,
        /correct the Installation|cannot start the api|refuses to deploy|cannot check Agent drafts before the upgrade|agent-drafts-accepted|installation-startup-ready/,
      );
      return true;
    });
    const log = await f.readEvidence("preflight-api.log");
    assert.match(log, /^Agent draft check could not load the configured Harness resolver\.$/m);
    assert.doesNotMatch(
      log,
      /agent-draft-check-unavailable|agent-drafts-accepted|Agent draft refused:|installation-startup-ready/,
    );
    assert.equal((await readStatus(f, "preflight-api-status.json")).phase, "Failed");
    assert.match(await f.readEvidence("preflight-worker.log"), /^installation-startup-ready$/m);
    const state = await assertStoppedBeforeWriters(f);
    assert.equal(state.dispatches, 0);
    assert.equal(state.controller, controller);
    assert.equal(state.helmStatus, "deployed");
    assert.equal(existsSync(join(f.evidence, "prepared")), false);
    assert.equal(existsSync(join(f.evidence, "startup-preflight-passed")), false);
  });

  // An image built before the shared rule cannot check drafts. Its preflight Pod runs and says
  // so; the helper warns and the upgrade deploys, so this draft, which a newer image would
  // refuse, is refused only by the deploy.
  test("an image without the draft rules warns, and the upgrade continues", async (t) => {
    if (skipWithoutHelm(t, realHelm)) {
      return;
    }
    const f = await fixture(t, {
      agent: true,
      chart: {
        installation: (installation) => {
          installation.drivers.compute.configuration.network.pluginStatusProxySourceCidrs = [];
          return installation;
        },
      },
      olderDraftRules: true,
      configurationValues: { cfg_agt_test: { security: { preset: "corporate" } } },
    });
    const result = await f.run();
    assert.match(result.stdout, /^Upgraded runtime image;/m);
    assert.match(result.stderr, privateStatusAdvisory);
    assert.equal(result.stderr.match(/pluginStatusProxySourceCidrs/g)?.length, 1);
    assert.ok(
      result.stderr.search(privateStatusAdvisory) <
        result.stderr.indexOf("Upgrade: Checking and stopping OCC writers."),
    );
    assert.match(
      result.stderr,
      /upgrade-production-images: the selected controller image cannot check Agent drafts before the upgrade; OCC checks each draft when the upgrade deploys it\./,
    );
    const log = await f.readEvidence("preflight-api.log");
    assert.match(log, /^agent-draft-check-unavailable$/m);
    assert.doesNotMatch(log, /^agent-drafts-accepted$/m);
    const state = await f.state();
    assert.equal(state.dispatches, 1);
    assert.deepEqual(requireRecoveryPreflight(state).secrets, {});
  });

  registerUpgradePreflightDraftBudgetTest(repository);

  // An API preflight that succeeds without either draft result, as an image that ignored the
  // drafts would, is not taken as a check: the helper stops before any writer stops.
  test("an API preflight that reports no draft result stops the upgrade", async (t) => {
    const f = await fixture(t, {
      agent: true,
      preflightResults: { api: { phase: "Succeeded", log: "installation-startup-ready\n" } },
    });
    await assert.rejects(
      f.run(),
      /the api startup preflight succeeded without checking the Agent drafts; no OCC writer was stopped\./,
    );
    const state = await assertStoppedBeforeWriters(f);
    assert.equal(state.dispatches, 0);
  });

  for (const slot of ["migration", "migration-pod"] as const) {
    test(`resume reports a missing ${slot} receipt after a partial writer stop`, async (t) => {
      const f = await fixture(t);
      // The API stop succeeds before the Worker stop fails.
      await runWithInjectedFault(f, "fail-scale-worker");
      const before = await f.state();
      assert.deepEqual([before.api, before.worker], [0, 1]);
      const apiStop = await f.readEvidence("quiescence-api-deployment.json");
      const priorDeletes = (await readDeleteRequests(f)).length;
      const uid = "private-resume-job-uid";
      before.preflightFault = { target: "migration", mode: `${slot}-ack-staging`, uid };
      await writeFile(join(f.directory, "state.json"), JSON.stringify(before));

      const failure = await runForFailure(f.run, "--resume");
      assert.equal(failure.code, 1);
      const after = await f.state();
      assert.deepEqual([after.api, after.worker, after.helmSubmissions ?? 0], [0, 1, 0]);
      assert.equal(await f.readEvidence("quiescence-api-deployment.json"), apiStop);
      assert.deepEqual(await f.events(), ["scale-api"]);

      // The live UID permits cleanup even though the local identity record was never published.
      const attempt = (await readdir(f.evidence)).find((name) =>
        name.startsWith("upgrade-preflight-resume."),
      );
      assert.ok(attempt);
      const identity = `preflight-${slot}-identity.json`;
      assert.equal(await f.readEvidence(attempt, `.${identity}.tmp`), uid + "\n");
      assert.equal(existsSync(join(f.evidence, attempt, identity)), false);
      const job = await readEvidenceObject(f, join(attempt, "preflight-migration-job.json"));
      const secret = await readEvidenceObject(f, join(attempt, "preflight-secret-identity.json"));
      const jobName = `job.batch/${field(job.metadata, "name")}`;
      const secretName = `secret/${secret.name}`;
      const deletes = (await readDeleteRequests(f)).slice(priorDeletes);
      assert.deepEqual(
        deletes.filter(({ resource }) => resource === jobName || resource === secretName),
        [
          { resource: jobName, uid, propagationPolicy: "Foreground" },
          { resource: secretName, uid: secret.uid, propagationPolicy: "Background" },
        ],
      );
      const preflight = requireRecoveryPreflight(after);
      assert.deepEqual(preflight.jobs, {});
      assert.deepEqual(preflight.pods, {});
      assert.deepEqual(preflight.secrets, {});

      const observed =
        slot === "migration" ? /preflight create acknowledged/ : /preflight child Pod observed/;
      assert.match(failure.stderr, observed);
      assert.doesNotMatch(failure.stderr, /no OCC writer was stopped|ownership unconfirmed/i);
      assert.ok(failure.stderr.includes(identity));
      assert.match(failure.stderr, /keep previously stopped writers offline/i);
      assert.match(failure.stderr, /Preserve the original evidence directory/);
      assert.match(failure.stderr, /Confirm cleanup of temporary preflight resources/);
      const output = commandStdout(failure.error) + failure.stderr;
      const privateValues = [f.evidence, uid, secret.uid];
      if (slot === "migration-pod") {
        const pod = await readEvidenceObject(f, join(attempt, "preflight-migration-status.json"));
        privateValues.push(field(pod.metadata, "uid"));
      }
      for (const value of privateValues) {
        assert.ok(typeof value === "string" && value.length > 0 && !output.includes(value));
      }
      assert.doesNotMatch(output, /Traceback|DeleteOptions|identity\.json\.tmp/);
    });
  }

  // Cleanup cases read the inventory after the script creates preflight state.
  registerPreflightCleanupTests(async (t, options) => {
    const f = await fixture(t, options);
    return {
      ...f,
      state: async () => {
        const state = await f.state();
        return { ...state, preflight: requireRecoveryPreflight(state) };
      },
    };
  });

  // The first observation establishes a Pod UID; a later same-name replacement must
  // not inherit permission to supply logs or the successful preflight result.
  for (const mode of ["replace-after-observation", "replace-during-logs"] as const) {
    test(`startup preflight discards unbound logs: ${mode}`, async (t) => {
      const f = await fixture(t, {
        controllerOnly: true,
        preflightFault: { target: "api", mode },
        preflightResults: { api: { status: unscheduledPod, log: "unbound-log-sentinel\n" } },
      });
      const flags = mode === "replace-during-logs" ? ["--timeout-seconds", "1"] : [];
      const failure = await runForFailure(f.run, "--preflight-only", ...flags);
      assert.equal(failure.code, 1);
      assert.match(
        failure.stderr,
        mode === "replace-during-logs"
          ? /cannot bind the api startup preflight logs to the original child Pod; discarded unconfirmed output/
          : /cannot establish the api startup preflight child Pod identity/,
      );
      assert.match(failure.stderr, /original Pod.*Unschedulable: .*Insufficient cpu/);
      assert.match(failure.stderr, /no OCC writer was stopped/i);
      const state = await f.state();
      assert.equal(
        list(requireRecoveryPreflight(state).logRequests ?? [], "preflight log requests").includes(
          "api",
        ),
        mode === "replace-during-logs",
      );
      const log = await f.readEvidence("preflight-api.log").catch((error: unknown) => {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
          throw error;
        }
        return "";
      });
      assert.doesNotMatch(log, /unbound-log-sentinel/);
      assert.doesNotMatch(commandStdout(failure.error) + failure.stderr, /unbound-log-sentinel/);
      assert.equal(existsSync(join(f.evidence, "startup-preflight-passed")), false);
      assert.deepEqual(await f.events(), []);
    });
  }

  test("startup preflight refuses a failed Job even when its retained child succeeded", async (t) => {
    const f = await fixture(t, {
      controllerOnly: true,
      preflightFault: { target: "api", mode: "job-deadline" },
    });
    const failure = await runForFailure(f.run, "--preflight-only");
    assert.equal(failure.code, 1);
    const jobStatus = await readStatus(f, "preflight-api-job-status.json");
    assert.deepEqual(jobStatus.conditions, [
      { type: "Failed", status: "True", reason: "DeadlineExceeded" },
    ]);
    assert.equal((await readStatus(f, "preflight-api-status.json")).phase, "Succeeded");
    assert.equal(existsSync(join(f.evidence, "startup-preflight-passed")), false);
    await assertStoppedBeforeWriters(f);
  });

  test("startup preflight without a child points to available timeout evidence", async (t) => {
    const f = await fixture(t, {
      controllerOnly: true,
      preflightFault: { target: "api", mode: "no-child" },
    });
    const failure = await runForFailure(f.run, "--preflight-only", "--timeout-seconds", "1");
    assert.equal(failure.code, 1);
    for (const file of ["preflight-api-job-status.json", "preflight-api-pods.json"]) {
      assert.ok(failure.stderr.includes(file));
      assert.doesNotThrow(() => {
        JSON.parse(readFileSync(join(f.evidence, file), "utf8"));
      });
    }
    assert.doesNotMatch(failure.stderr, /preflight-api-status\.json/);
    assert.equal(existsSync(join(f.evidence, "preflight-api-status.json")), false);
    assert.equal(existsSync(join(f.evidence, "startup-preflight-passed")), false);
    await assertStoppedBeforeWriters(f);
  });
}
